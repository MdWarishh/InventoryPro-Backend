// Stock repair for data saved by older versions. DELETES NOTHING.
//
//   node scripts/stock-repair.js                  → DRY RUN: only shows what it would fix
//   node scripts/stock-repair.js --apply          → makes the fixes, writes a log file
//   node scripts/stock-repair.js --detail         → dry run + numbers for every product to check
//   node scripts/stock-repair.js --rollback FILE  → undoes a run using its log file
//
// What it fixes:
//  1. A serial number that is in a dealer's "Add Past Stock" record (same
//     product) but is still AVAILABLE in a branch. The unit is with the dealer
//     (or already billed by the dealer), so it is moved out of branch stock:
//     serial → DEALER_HISTORICAL (or SOLD if billed) and branch stock − 1.
//  2. A serial typed on a dealer invoice for a free-text past-stock item while
//     the same serial is still AVAILABLE in a branch → SOLD, branch stock − 1.
//  3. Serial-tracked products whose stock number differs from the number of
//     AVAILABLE serials, where the stock movements (stock in / sales / dealer /
//     transfers) agree with the serial count → stock number set to that count.
//     (Only when both independent sources agree; everything else is listed for
//     manual checking.)
//  4. --sync-to-serials: for serial-tracked products whose stock number is HIGHER
//     than the serial numbers still AVAILABLE (sold units still counted), the stock
//     number is set to the available-serial count. The serials are printed so the
//     shelf can be checked first. --skip SKU1,SKU2 leaves products out.
//  5. --set "SKU=N,SKU=N" sets the stock of products you counted by hand
//     (add @Branch Name after the SKU if the product is in more than one branch).
//
//     --sold-out-only: only products whose every serial is sold / with a dealer
//     (stock becomes 0); products with serials left are listed for a shelf check.
//
//   e.g. node scripts/stock-repair.js --sync-to-serials            (dry run)
//        node scripts/stock-repair.js --sync-to-serials --apply
import fs from 'node:fs'
import prisma from '../src/config/db.js'
import { loadClassifiedDealerStockIns } from '../src/modules/dealers/dealerInventory.js'

const args = process.argv.slice(2)
const APPLY = args.includes('--apply')
const rbIdx = args.indexOf('--rollback')
const norm = (s) => String(s ?? '').trim().toUpperCase()
const k = (a, b) => `${a}::${b}`

// ── Rollback ────────────────────────────────────────────────────────────────
if (rbIdx !== -1) {
  const file = args[rbIdx + 1]
  if (!file || !fs.existsSync(file)) { console.error('Give the log file: --rollback stock-repair-log-XXXX.json'); process.exit(1) }
  const log = JSON.parse(fs.readFileSync(file, 'utf8'))
  await prisma.$transaction(async (tx) => {
    for (const c of [...log.changes].reverse()) {
      if (c.kind === 'serial') await tx.serialNumber.update({ where: { id: c.serialId }, data: c.before })
      if (c.kind === 'stock') {
        await tx.productStock.update({
          where: { productId_branchId: { productId: c.productId, branchId: c.branchId } },
          data: { currentStock: { increment: c.before - c.after } },
        })
      }
    }
  }, { timeout: 120000 })
  console.log(`Rolled back ${log.changes.length} change(s) from ${file}`)
  await prisma.$disconnect()
  process.exit(0)
}

// ── Load ────────────────────────────────────────────────────────────────────
const [products, branches, productStocks, serials, classifiedDealerRows, plainStockIns, stockOuts, transferItems, hist] = await Promise.all([
  prisma.product.findMany({ select: { id: true, name: true, sku: true, hasSerialNumbers: true } }),
  prisma.branch.findMany({ select: { id: true, name: true } }),
  prisma.productStock.findMany({ select: { productId: true, branchId: true, currentStock: true } }),
  prisma.serialNumber.findMany({ select: { id: true, serialNumber: true, productId: true, branchId: true, status: true, stockInId: true, dealerInvoiceId: true, dealerBillingStatus: true, historicalStockId: true, createdAt: true } }),
  loadClassifiedDealerStockIns(prisma, {}),
  prisma.stockIn.findMany({ where: { dealerId: null }, select: { productId: true, branchId: true, quantity: true } }),
  prisma.stockOut.findMany({ select: { id: true, productId: true, branchId: true, quantity: true, manualSerialNumbers: true, invoiceId: true, invoice: { select: { invoiceNumber: true, dealerId: true } } } }),
  prisma.stockTransferItem.findMany({ select: { productId: true, quantity: true, transfer: { select: { fromBranchId: true, toBranchId: true, status: true } } } }),
  prisma.dealerHistoricalStock.findMany({ where: { type: 'IN' }, select: { id: true, createdAt: true, dealerId: true, productId: true, productName: true, serialNumbers: true, usedSerialNumbers: true, dealer: { select: { name: true } } } }),
])
const productById = new Map(products.map(p => [p.id, p]))
const branchName = new Map(branches.map(b => [b.id, b.name]))
const stockByKey = new Map(productStocks.map(ps => [k(ps.productId, ps.branchId), ps.currentStock]))
const histById = new Map(hist.map(h => [h.id, h]))

const planSerial = []   // { serial, data, reason }
const stockDelta = new Map()
const manualReview = []

// Serial → past-stock records / dealer invoices that typed it
const histBySerial = new Map()
for (const h of hist) for (const sn of h.serialNumbers || []) {
  const n = norm(sn)
  if (!histBySerial.has(n)) histBySerial.set(n, [])
  histBySerial.get(n).push(h)
}
const typedOnDealerInvoice = new Map()
for (const so of stockOuts) {
  if (!so.invoice?.dealerId) continue
  for (const sn of so.manualSerialNumbers || []) {
    const n = norm(sn)
    if (!typedOnDealerInvoice.has(n)) typedOnDealerInvoice.set(n, [])
    typedOnDealerInvoice.get(n).push(so)
  }
}
const rowsBySerial = new Map()
for (const s of serials) {
  const n = norm(s.serialNumber)
  if (!rowsBySerial.has(n)) rowsBySerial.set(n, [])
  rowsBySerial.get(n).push(s)
}

// ── 1 + 2. AVAILABLE serials that are already with a dealer / billed ─────────
for (const s of serials) {
  if (s.status !== 'AVAILABLE') continue
  const n = norm(s.serialNumber)
  const hs = histBySerial.get(n) || []
  if (!hs.length) continue
  const where = { serialNumber: s.serialNumber, product: productById.get(s.productId)?.name, branch: branchName.get(s.branchId) }

  // Another serial row (other product / other spelling) already stands for this unit.
  const others = (rowsBySerial.get(n) || []).filter(o => o.id !== s.id)
  if (others.length) { manualReview.push({ ...where, why: `Same serial has another record (${others.map(o => o.status).join(', ')})` }); continue }

  const same = hs.filter(h => h.productId === s.productId)
  const manual = hs.filter(h => !h.productId)
  if (same.length > 1 || (!same.length && manual.length > 1)) { manualReview.push({ ...where, why: 'Serial is in more than one dealer past-stock record' }); continue }

  if (same.length === 1) {
    const h = same[0]
    const billed = (h.usedSerialNumbers || []).some(u => norm(u) === n)
    let dealerInvoiceId = null
    if (billed) {
      const so = (typedOnDealerInvoice.get(n) || []).find(x => x.invoice.dealerId === h.dealerId)
      dealerInvoiceId = so?.invoiceId || null
    }
    planSerial.push({
      serial: s,
      data: billed
        ? { status: 'SOLD', dealerBillingStatus: 'BILLED', historicalStockId: h.id, dealerInvoiceId }
        : { status: 'DEALER_HISTORICAL', dealerBillingStatus: 'UNBILLED', historicalStockId: h.id },
      reason: `In past stock of dealer "${h.dealer?.name}"${billed ? ' and already billed' : ''}`,
    })
  } else if (manual.length === 1) {
    const h = manual[0]
    const billed = (h.usedSerialNumbers || []).some(u => norm(u) === n)
    if (!billed) {
      manualReview.push({ ...where, why: `With dealer "${h.dealer?.name}" as free-text item "${h.productName}" (not billed yet). Edit that past-stock record and pick the product so the serial is linked.` })
      continue
    }
    planSerial.push({ serial: s, data: { status: 'SOLD' }, reason: `Billed by dealer "${h.dealer?.name}" as free-text item "${h.productName}"` })
  } else {
    manualReview.push({ ...where, why: `In dealer past stock under a different product (${hs.map(h => h.productName || productById.get(h.productId)?.name).join(', ')})` })
    continue
  }
  const key = k(s.productId, s.branchId)
  stockDelta.set(key, (stockDelta.get(key) || 0) - 1)
}

// Apply the serial plan in memory to compute the projected state for step 3.
const projected = serials.map(s => {
  const p = planSerial.find(x => x.serial.id === s.id)
  return p ? { ...s, ...p.data } : s
})
const projectedStock = new Map(stockByKey)
for (const [key, d] of stockDelta) projectedStock.set(key, Math.max(0, (projectedStock.get(key) ?? 0) + d))

// ── 3. Serial products: stock number vs AVAILABLE serials vs movements ──────
const exp = new Map()
const parts = new Map() // breakdown per product/branch, for the manual-review list
const add = (productId, branchId, qty, field) => {
  if (!productId || !branchId) return
  const key = k(productId, branchId)
  exp.set(key, (exp.get(key) || 0) + qty)
  if (!parts.has(key)) parts.set(key, { in: 0, sold: 0, givenDealer: 0, dealerReturn: 0, boughtFromDealer: 0, transferIn: 0, transferOut: 0, damaged: 0, toPastStock: 0 })
  parts.get(key)[field] += Math.abs(qty)
}
for (const si of plainStockIns) add(si.productId, si.branchId, si.quantity, 'in')
for (const si of classifiedDealerRows) {
  if (si.kind === 'GIVEN') add(si.productId, si.branchId, -si.quantity, 'givenDealer')
  else if (si.kind === 'RETURN') add(si.productId, si.branchId, si.quantity, 'dealerReturn')
  else add(si.productId, si.branchId, si.quantity, 'boughtFromDealer')
}
for (const so of stockOuts) if (so.productId && !so.invoice?.dealerId) add(so.productId, so.branchId, -so.quantity, 'sold')
for (const t of transferItems) {
  if (t.transfer.status !== 'COMPLETED') continue
  add(t.productId, t.transfer.fromBranchId, -t.quantity, 'transferOut')
  add(t.productId, t.transfer.toBranchId, t.quantity, 'transferIn')
}
for (const s of projected) {
  if (s.status === 'DAMAGED') add(s.productId, s.branchId, -1, 'damaged')
  const h = s.historicalStockId && histById.get(s.historicalStockId)
  if (h && (s.stockInId || s.createdAt < h.createdAt)) add(s.productId, s.branchId, -1, 'toPastStock')
}
// serial status counts per product/branch (what the serial records say)
const serialStatus = new Map()
for (const s of projected) {
  const key = k(s.productId, s.branchId)
  if (!serialStatus.has(key)) serialStatus.set(key, {})
  const o = serialStatus.get(key)
  o[s.status] = (o[s.status] || 0) + 1
}
const avail = new Map()
for (const s of projected) if (s.status === 'AVAILABLE') avail.set(k(s.productId, s.branchId), (avail.get(k(s.productId, s.branchId)) || 0) + 1)

const SOLD_OUT_ONLY = args.includes('--sold-out-only')
const SYNC = args.includes('--sync-to-serials') || SOLD_OUT_ONLY
const argVal = (name) => { const i = args.indexOf(name); return i !== -1 ? (args[i + 1] || '') : '' }
const skip = new Set(argVal('--skip').split(',').map(x => x.trim().toUpperCase()).filter(Boolean))
const hasSerialRows = new Set(projected.map(s => k(s.productId, s.branchId)))
const availList = new Map()
for (const s of projected) if (s.status === 'AVAILABLE') {
  const key = k(s.productId, s.branchId)
  if (!availList.has(key)) availList.set(key, [])
  availList.get(key).push(s.serialNumber)
}

const stockSet = [] // { productId, branchId, before, after }
for (const ps of productStocks) {
  const p = productById.get(ps.productId)
  if (!p?.hasSerialNumbers) continue
  const key = k(ps.productId, ps.branchId)
  const now = projectedStock.get(key) ?? 0
  const a = avail.get(key) || 0
  if (now === a) continue
  const expected = exp.get(key) ?? 0
  const row = { product: p.name, sku: p.sku, branch: branchName.get(ps.branchId), stockShown: now, availableSerials: a, byMovements: expected }
  if (skip.has(String(p.sku).trim().toUpperCase())) { manualReview.push({ ...row, why: 'skipped (--skip)' }); continue }
  if (!hasSerialRows.has(key)) { manualReview.push({ ...row, why: 'no serial numbers recorded at all — count it on the shelf and use --set' }); continue }
  if (expected === a) stockSet.push({ productId: ps.productId, branchId: ps.branchId, after: a, serialsLeft: availList.get(key) || [], ...row })
  else if (SYNC && now > a && (!SOLD_OUT_ONLY || a === 0)) stockSet.push({ productId: ps.productId, branchId: ps.branchId, after: a, sync: true, serialsLeft: availList.get(key) || [], ...row })
  else manualReview.push({ ...row, movements: parts.get(key) || {}, serials: serialStatus.get(key) || {}, why: 'Stock number, serial count and movements do not agree — check this product by hand' })
}

// ── 5. Hand-counted stock (--set) ───────────────────────────────────────────
const setArg = argVal('--set')
if (setArg) {
  for (const part of setArg.split(',').map(x => x.trim()).filter(Boolean)) {
    const m = part.match(/^(.+?)(?:@(.+))?=(\d+)$/)
    if (!m) { console.error(`--set: cannot read "${part}" (use SKU=N or SKU@Branch=N)`); process.exit(1) }
    const [, skuIn, branchIn, n] = m
    const prods = products.filter(p => String(p.sku).trim().toUpperCase() === skuIn.trim().toUpperCase())
    if (prods.length !== 1) { console.error(`--set: SKU "${skuIn}" matches ${prods.length} products`); process.exit(1) }
    let rows = productStocks.filter(ps => ps.productId === prods[0].id)
    if (branchIn) rows = rows.filter(ps => norm(branchName.get(ps.branchId)) === norm(branchIn))
    else if (rows.length > 1) rows = rows.filter(ps => (projectedStock.get(k(ps.productId, ps.branchId)) ?? 0) !== 0)
    if (rows.length !== 1) { console.error(`--set: "${part}" — say which branch, e.g. ${skuIn}@Delhi Branch=${n}`); process.exit(1) }
    const ps = rows[0], key = k(ps.productId, ps.branchId)
    for (let i = stockSet.length - 1; i >= 0; i--) if (k(stockSet[i].productId, stockSet[i].branchId) === key) stockSet.splice(i, 1)
    for (let i = manualReview.length - 1; i >= 0; i--) if (manualReview[i].sku === prods[0].sku && manualReview[i].branch === branchName.get(ps.branchId)) manualReview.splice(i, 1)
    stockSet.push({ productId: ps.productId, branchId: ps.branchId, after: Number(n), product: prods[0].name, sku: prods[0].sku, branch: branchName.get(ps.branchId), stockShown: projectedStock.get(key) ?? 0, byHand: true })
  }
}

// ── Report ──────────────────────────────────────────────────────────────────
console.log(APPLY ? '==== STOCK REPAIR — APPLYING ====' : '==== STOCK REPAIR — DRY RUN (nothing is changed) ====')
console.log(`\n1/2. Serials to move out of branch stock: ${planSerial.length}`)
for (const p of planSerial) console.log(`  ${p.serial.serialNumber}  [${productById.get(p.serial.productId)?.name} @ ${branchName.get(p.serial.branchId)}]  → ${p.data.status}   (${p.reason})`)
console.log(`\n3. Serial products whose stock number will be corrected: ${stockSet.length}`)
for (const r of stockSet) {
  console.log(`  ${r.product} [${r.sku}] @ ${r.branch}: ${r.stockShown} → ${r.after}${r.byHand ? '   (counted by hand, --set)' : r.sync ? '   (= serials still available)' : ''}`)
  if (r.serialsLeft) console.log(`      serials on shelf: ${r.serialsLeft.join(', ') || 'none — every serial of this product is sold / with a dealer'}`)
}
console.log(`\nNeeds a manual look (NOT changed): ${manualReview.length}`)
const DETAIL = args.includes('--detail')
const fmtObj = (o) => Object.entries(o || {}).filter(([, v]) => v).map(([f, v]) => `${f}=${v}`).join(' ')
for (const r of manualReview.slice(0, DETAIL ? 1000 : 60)) {
  if (r.serialNumber || !DETAIL) { console.log(`  ${r.serialNumber ? r.serialNumber + '  ' : ''}${r.product ?? ''} @ ${r.branch ?? ''}: ${r.why}`); continue }
  console.log(`  ${r.product} [${r.sku}] @ ${r.branch}: shown=${r.stockShown} availableSerials=${r.availableSerials ?? '—'} byMovements=${r.byMovements ?? '—'}   ${r.why.startsWith('Stock number') ? '' : r.why}`)
  console.log(`      movements: ${fmtObj(r.movements) || 'none'}   serials: ${fmtObj(r.serials) || 'none'}`)
}
if (!DETAIL && manualReview.length) console.log('  (run with --detail to see the numbers for each product)')
if (!SYNC && manualReview.some(r => r.availableSerials !== undefined && r.stockShown > r.availableSerials && !r.serialNumber))
  console.log('  Tip: --sync-to-serials sets these to the serial numbers still available (dry run first).')
if (manualReview.length > (DETAIL ? 1000 : 60)) console.log(`  … more in the report file`)

const stamp = new Date().toISOString().replace(/[:.]/g, '-')
fs.writeFileSync(`stock-repair-plan-${stamp}.json`, JSON.stringify({ planSerial: planSerial.map(p => ({ serialId: p.serial.id, serialNumber: p.serial.serialNumber, set: p.data, reason: p.reason })), stockSet, manualReview }, null, 2))

if (!APPLY) {
  console.log(`\nPlan saved to stock-repair-plan-${stamp}.json`)
  console.log('Nothing was changed. Run again with --apply to make these fixes.')
  await prisma.$disconnect()
  process.exit(0)
}

// ── Apply (one transaction: all or nothing) ─────────────────────────────────
const changes = []
await prisma.$transaction(async (tx) => {
  for (const p of planSerial) {
    const cur = await tx.serialNumber.findUnique({ where: { id: p.serial.id } })
    if (!cur || cur.status !== 'AVAILABLE') continue // changed meanwhile → skip
    const before = Object.fromEntries(Object.keys(p.data).map(f => [f, cur[f]]))
    before.status = cur.status
    await tx.serialNumber.update({ where: { id: cur.id }, data: p.data })
    changes.push({ kind: 'serial', serialId: cur.id, serialNumber: cur.serialNumber, before, after: p.data })
    const ps = await tx.productStock.findUnique({ where: { productId_branchId: { productId: cur.productId, branchId: cur.branchId } } })
    if (ps && ps.currentStock > 0) {
      await tx.productStock.update({ where: { id: ps.id }, data: { currentStock: { decrement: 1 } } })
      changes.push({ kind: 'stock', productId: cur.productId, branchId: cur.branchId, before: ps.currentStock, after: ps.currentStock - 1 })
    }
  }
  for (const r of stockSet) {
    const ps = await tx.productStock.findUnique({ where: { productId_branchId: { productId: r.productId, branchId: r.branchId } } })
    if (!ps || ps.currentStock === r.after) continue
    await tx.productStock.update({ where: { id: ps.id }, data: { currentStock: r.after } })
    changes.push({ kind: 'stock', productId: r.productId, branchId: r.branchId, product: r.product, branch: r.branch, before: ps.currentStock, after: r.after })
  }
}, { timeout: 120000 })

const logFile = `stock-repair-log-${stamp}.json`
fs.writeFileSync(logFile, JSON.stringify({ appliedAt: new Date().toISOString(), changes }, null, 2))
console.log(`\nApplied ${changes.length} change(s). Log: ${logFile}`)
console.log(`To undo: node scripts/stock-repair.js --rollback ${logFile}`)
await prisma.$disconnect()
