// Finds products that were SOLD on an invoice but are still counted in branch
// stock ("invoice ban gaya, Products page pe abhi bhi 1 dikh raha"), and fixes
// them. Deletes nothing (only --rollback removes the records this script added).
//
//   node scripts/fix-sold-stock.js                  → DRY RUN: lists every case with its invoice number
//   node scripts/fix-sold-stock.js --apply          → fixes the cases listed under "WILL FIX"
//   node scripts/fix-sold-stock.js --serial "INV-808=2630N3K3C"  → tell which serial was sold on a bill
//   node scripts/fix-sold-stock.js --rollback FILE  → undoes an --apply run
//
// Cases it finds:
//  A. Invoice line typed as free text (no product picked) whose name is exactly a
//     product's name → the sale never left stock. Fix: link the line to the
//     product, stock − qty, and mark a serial SOLD if its number is written on
//     the line.
//  B. Normal invoice line of a serial product, a serial number of that product is
//     written in the description, but the serial is still AVAILABLE → serial SOLD
//     (stock was already deducted by the invoice; only the serial is corrected).
//  C. Dealer invoices: the dealer billed more units of a product than he was ever
//     given (Give Stock + Add Past Stock − returns). Those extra units came out of
//     branch stock without "Give Stock" → a "Give Stock" record is added for them
//     (dated on the invoice day, note "auto-fix"), stock − extra units, and
//     serials written on the invoice line are marked SOLD for that invoice.
//  Anything unclear (similar names, not enough stock) is only listed, not changed.
import fs from 'node:fs'
import prisma from '../src/config/db.js'
import { loadClassifiedDealerStockIns } from '../src/modules/dealers/dealerInventory.js'

const args = process.argv.slice(2)
const APPLY = args.includes('--apply')
const rbIdx = args.indexOf('--rollback')

if (rbIdx !== -1) {
  const file = args[rbIdx + 1]
  if (!file || !fs.existsSync(file)) { console.error('Give the log file: --rollback fix-sold-stock-log-XXXX.json'); process.exit(1) }
  const log = JSON.parse(fs.readFileSync(file, 'utf8'))
  await prisma.$transaction(async (tx) => {
    for (const c of [...log.changes].reverse()) {
      if (c.kind === 'serial') await tx.serialNumber.update({ where: { id: c.id }, data: c.before })
      if (c.kind === 'stockOut') await tx.stockOut.update({ where: { id: c.id }, data: c.before })
      if (c.kind === 'stockIn') await tx.stockIn.delete({ where: { id: c.id } }) // only records this script created
      if (c.kind === 'stock') await tx.productStock.update({ where: { productId_branchId: { productId: c.productId, branchId: c.branchId } }, data: { currentStock: { increment: c.qty } } })
    }
  }, { timeout: 120000 })
  console.log(`Rolled back ${log.changes.length} change(s) from ${file}`)
  await prisma.$disconnect(); process.exit(0)
}

const normName = (s) => String(s ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '')
const k = (a, b) => `${a}::${b}`

const [products, branches, productStocks, serials, stockOuts, dealerRows, hist, dealers] = await Promise.all([
  prisma.product.findMany({ select: { id: true, name: true, sku: true, hasSerialNumbers: true, purchasePrice: true } }),
  prisma.branch.findMany({ select: { id: true, name: true } }),
  prisma.productStock.findMany({ select: { productId: true, branchId: true, currentStock: true } }),
  prisma.serialNumber.findMany({ select: { id: true, serialNumber: true, productId: true, branchId: true, status: true, stockOutId: true, dealerInvoiceId: true } }),
  prisma.stockOut.findMany({
    where: { invoiceId: { not: null } },
    select: { id: true, productId: true, productName: true, description: true, notes: true, quantity: true, branchId: true, date: true, createdBy: true, manualSerialNumbers: true,
      invoice: { select: { id: true, invoiceNumber: true, dealerId: true, customerName: true } } },
    orderBy: { date: 'asc' },
  }),
  loadClassifiedDealerStockIns(prisma, {}),
  prisma.dealerHistoricalStock.findMany({ where: { type: 'IN', productId: { not: null } }, select: { dealerId: true, productId: true, quantity: true, serialNumbers: true } }),
  prisma.dealer.findMany({ select: { id: true, name: true, branchId: true } }),
])
const productById = new Map(products.map(p => [p.id, p]))
const branchName = new Map(branches.map(b => [b.id, b.name]))
const dealerById = new Map(dealers.map(d => [d.id, d]))
const stock = new Map(productStocks.map(ps => [k(ps.productId, ps.branchId), ps.currentStock]))
const byNorm = new Map()
for (const p of products) {
  const n = normName(p.name)
  if (!byNorm.has(n)) byNorm.set(n, [])
  byNorm.get(n).push(p)
}
const availSerials = new Map() // productId::branchId -> serial rows AVAILABLE
for (const s of serials) if (s.status === 'AVAILABLE') {
  const key = k(s.productId, s.branchId)
  if (!availSerials.has(key)) availSerials.set(key, [])
  availSerials.get(key).push(s)
}
const usedSerialIds = new Set()
// A serial record can hold a pair ("2630N3K3C / 2630N3K3A"): any part written counts.
const serialParts = (sn) => String(sn).toUpperCase().split(/[\/,|]+/).map(x => x.trim()).filter(x => x.length >= 4)
const esc = (x) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const serialsWritten = (productId, branchId, text) => {
  const t = String(text || '').toUpperCase()
  return (availSerials.get(k(productId, branchId)) || []).filter(s =>
    !usedSerialIds.has(s.id) &&
    serialParts(s.serialNumber).some(part => new RegExp(`(^|[^A-Z0-9])${esc(part)}([^A-Z0-9]|$)`).test(t)))
}
// --serial "INV-808=2630N3K3C,INV-806=XYZ" : which serial was sold on that invoice
const serialArgIdx = args.indexOf('--serial')
const givenSerial = new Map()
if (serialArgIdx !== -1) for (const part of (args[serialArgIdx + 1] || '').split(',').map(x => x.trim()).filter(Boolean)) {
  const [inv, sn] = part.split('=').map(x => x?.trim())
  if (!inv || !sn) { console.error(`--serial: cannot read "${part}" (use INV-808=SERIAL)`); process.exit(1) }
  givenSerial.set(inv.toUpperCase(), `${givenSerial.get(inv.toUpperCase()) || ''} ${sn}`)
}
const lineTextWithGiven = (so) => [so.productName, so.description, so.notes, ...(so.manualSerialNumbers || []), givenSerial.get(String(so.invoice.invoiceNumber).toUpperCase()) || ''].join(' ')
const lineText = (so) => lineTextWithGiven(so)

const fixes = []    // { case, invoice, line, productId, branchId, qty, linkLine, serials[] , label }
const manual = []
const takeStock = (productId, branchId, want) => {
  const have = stock.get(k(productId, branchId)) ?? 0
  const q = Math.min(have, want)
  stock.set(k(productId, branchId), have - q)
  return q
}

// ── A + B ────────────────────────────────────────────────────────────────────
for (const so of stockOuts) {
  if (so.invoice.dealerId) continue
  const inv = so.invoice.invoiceNumber
  if (!so.productId) {
    const matches = byNorm.get(normName(so.productName)) || []
    if (!matches.length) continue // a service / item that is not a product
    if (matches.length > 1) { manual.push({ invoice: inv, line: so.productName, why: `matches ${matches.length} products with the same name` }); continue }
    const p = matches[0]
    const sns = p.hasSerialNumbers ? serialsWritten(p.id, so.branchId, lineText(so)).slice(0, so.quantity) : []
    const q = takeStock(p.id, so.branchId, so.quantity)
    if (q === 0 && !sns.length) continue // not in stock any more → nothing to fix
    sns.forEach(s => usedSerialIds.add(s.id))
    if (p.hasSerialNumbers && sns.length < q) manual.push({ invoice: inv, line: p.name, why: `serial number not written on the invoice — after checking the bill, add --serial "${inv}=SERIAL" so that serial is marked sold too (available: ${(availSerials.get(k(p.id, so.branchId)) || []).map(x => x.serialNumber).join(', ') || 'none'})` })
    fixes.push({ case: 'A free-text line = product', invoice: inv, customer: so.invoice.customerName, stockOutId: so.id, linkProductId: p.id, productId: p.id, branchId: so.branchId, qty: q, serials: sns, label: p.name })
    if (q < so.quantity) manual.push({ invoice: inv, line: p.name, why: `sold ${so.quantity}, only ${q} was still in stock` })
  } else {
    const p = productById.get(so.productId)
    if (!p?.hasSerialNumbers) continue
    const linked = serials.filter(s => s.stockOutId === so.id).length
    if (linked >= so.quantity) continue
    const sns = serialsWritten(p.id, so.branchId, lineText(so)).slice(0, so.quantity - linked)
    if (!sns.length) continue
    sns.forEach(s => usedSerialIds.add(s.id))
    fixes.push({ case: 'B serial written on invoice but still AVAILABLE', invoice: inv, customer: so.invoice.customerName, stockOutId: so.id, productId: p.id, branchId: so.branchId, qty: 0, serials: sns, label: p.name })
  }
}

// ── C. dealer billed more than he received ──────────────────────────────────
const recv = new Map()
for (const r of dealerRows) {
  if (r.kind === 'SUPPLIER') continue
  const key = k(r.dealerId, r.productId)
  recv.set(key, (recv.get(key) || 0) + (r.kind === 'GIVEN' ? r.quantity : -r.quantity))
}
for (const h of hist) recv.set(k(h.dealerId, h.productId), (recv.get(k(h.dealerId, h.productId)) || 0) + (h.serialNumbers?.length || h.quantity))
const billedSoFar = new Map()
for (const so of stockOuts) {
  if (!so.invoice.dealerId || !so.productId) continue
  const key = k(so.invoice.dealerId, so.productId)
  const before = billedSoFar.get(key) || 0
  billedSoFar.set(key, before + so.quantity)
  const allowed = recv.get(key) || 0
  const extra = Math.min(so.quantity, Math.max(0, before + so.quantity - allowed))
  if (!extra) continue
  const p = productById.get(so.productId)
  const branchId = so.branchId
  const sns = p?.hasSerialNumbers ? serialsWritten(p.id, branchId, lineText(so)).slice(0, extra) : []
  sns.forEach(s => usedSerialIds.add(s.id))
  const q = takeStock(so.productId, branchId, extra)
  const dealer = dealerById.get(so.invoice.dealerId)?.name
  if (q === 0 && !sns.length) { manual.push({ invoice: so.invoice.invoiceNumber, line: p?.name, why: `dealer "${dealer}" billed ${extra} more than he was given, but branch stock is already 0` }); continue }
  recv.set(key, allowed + q) // the Give Stock record added below covers these units
  fixes.push({ case: `C dealer "${dealer}" billed more than given`, invoice: so.invoice.invoiceNumber, customer: so.invoice.customerName, stockOutId: so.id, productId: so.productId, branchId, qty: q, serials: sns, label: p?.name,
    dealerSupply: { dealerId: so.invoice.dealerId, invoiceId: so.invoice.id, date: so.date, createdBy: so.createdBy, purchasePrice: p?.purchasePrice || 0 } })
}

// ── Report ──────────────────────────────────────────────────────────────────
console.log(APPLY ? '==== FIX SOLD STOCK — APPLYING ====' : '==== FIX SOLD STOCK — DRY RUN (nothing is changed) ====')
console.log(`\nWILL FIX: ${fixes.length}`)
for (const f of fixes) {
  console.log(`  ${f.invoice}  ${f.label} @ ${branchName.get(f.branchId)}  stock −${f.qty}${f.serials.length ? `  serial SOLD: ${f.serials.map(s => s.serialNumber).join(', ')}` : ''}   [${f.case}]`)
}
const perProduct = new Map()
for (const f of fixes) if (f.qty) perProduct.set(`${f.label} @ ${branchName.get(f.branchId)}`, (perProduct.get(`${f.label} @ ${branchName.get(f.branchId)}`) || 0) + f.qty)
if (perProduct.size) {
  console.log('\nStock after fix:')
  for (const ps of productStocks) {
    const key = `${productById.get(ps.productId)?.name} @ ${branchName.get(ps.branchId)}`
    if (perProduct.has(key)) console.log(`  ${key}: ${ps.currentStock} → ${ps.currentStock - perProduct.get(key)}`)
  }
}
console.log(`\nNEEDS A LOOK (not changed): ${manual.length}`)
for (const m of manual) console.log(`  ${m.invoice}  ${m.line}: ${m.why}`)

if (!APPLY) {
  console.log('\nNothing was changed. Run with --apply to make the fixes listed under WILL FIX.')
  await prisma.$disconnect(); process.exit(0)
}

const changes = []
await prisma.$transaction(async (tx) => {
  for (const f of fixes) {
    if (f.linkProductId) {
      const cur = await tx.stockOut.findUnique({ where: { id: f.stockOutId }, select: { productId: true, productName: true } })
      if (cur.productId) continue // changed meanwhile
      await tx.stockOut.update({ where: { id: f.stockOutId }, data: { productId: f.linkProductId, productName: null } })
      changes.push({ kind: 'stockOut', id: f.stockOutId, before: cur })
    }
    let supplyId = null
    if (f.qty > 0) {
      const res = await tx.productStock.updateMany({ where: { productId: f.productId, branchId: f.branchId, currentStock: { gte: f.qty } }, data: { currentStock: { decrement: f.qty } } })
      if (!res.count) continue
      changes.push({ kind: 'stock', productId: f.productId, branchId: f.branchId, qty: f.qty, invoice: f.invoice })
      if (f.dealerSupply) {
        const ds = f.dealerSupply
        const si = await tx.stockIn.create({ data: {
          productId: f.productId, branchId: f.branchId, quantity: f.qty, purchasePrice: ds.purchasePrice, dealerId: ds.dealerId,
          origin: 'DEALER_SUPPLY', sourceNote: `Dealer supply: auto-fix — billed on ${f.invoice} without Give Stock`,
          date: ds.date, createdBy: ds.createdBy,
        } })
        supplyId = si.id
        changes.push({ kind: 'stockIn', id: si.id, invoice: f.invoice })
      }
    }
    for (const s of f.serials) {
      const cur = await tx.serialNumber.findUnique({ where: { id: s.id }, select: { status: true, stockOutId: true, stockInId: true, dealerBillingStatus: true, dealerInvoiceId: true } })
      if (cur.status !== 'AVAILABLE') continue
      const data = f.dealerSupply
        ? { status: 'SOLD', dealerBillingStatus: 'BILLED', dealerInvoiceId: f.dealerSupply.invoiceId, ...(supplyId && { stockInId: supplyId }) }
        : { status: 'SOLD', stockOutId: f.stockOutId }
      await tx.serialNumber.update({ where: { id: s.id }, data })
      changes.push({ kind: 'serial', id: s.id, serialNumber: s.serialNumber, before: cur })
    }
  }
}, { timeout: 120000 })
const file = `fix-sold-stock-log-${new Date().toISOString().replace(/[:.]/g, '-')}.json`
fs.writeFileSync(file, JSON.stringify({ appliedAt: new Date().toISOString(), changes }, null, 2))
console.log(`\nApplied ${changes.length} change(s). Log: ${file}`)
console.log(`To undo: node scripts/fix-sold-stock.js --rollback ${file}`)
await prisma.$disconnect()
