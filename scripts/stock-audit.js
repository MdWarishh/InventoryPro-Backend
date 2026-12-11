// READ-ONLY stock audit — makes NO writes to the database (only SELECT queries).
//
// Finds products whose branch stock (product_stocks.currentStock, the number on
// "All Products") does not match what the stock movements say it should be,
// and serial numbers that are still AVAILABLE in a branch although the same
// unit is with a dealer / already billed.
//
// Usage (on the server, inside the backend folder):
//   node scripts/stock-audit.js
// It prints a summary and writes stock-audit-report.json in the current folder.
import fs from 'node:fs'
import prisma from '../src/config/db.js'
import { loadClassifiedDealerStockIns } from '../src/modules/dealers/dealerInventory.js'

const norm = (s) => String(s ?? '').trim().toUpperCase()
const k = (productId, branchId) => `${productId}::${branchId}`

const [products, branches, productStocks, serials, classifiedDealerRows, plainStockIns, stockOuts, transferItems, hist] = await Promise.all([
  prisma.product.findMany({ select: { id: true, name: true, sku: true, hasSerialNumbers: true, isActive: true, mrp: true, purchasePrice: true } }),
  prisma.branch.findMany({ select: { id: true, name: true } }),
  prisma.productStock.findMany({ select: { productId: true, branchId: true, currentStock: true } }),
  prisma.serialNumber.findMany({ select: { id: true, serialNumber: true, productId: true, branchId: true, status: true, stockInId: true, stockOutId: true, dealerInvoiceId: true, historicalStockId: true, createdAt: true } }),
  loadClassifiedDealerStockIns(prisma, {}, { referenceNo: true }),
  prisma.stockIn.findMany({ where: { dealerId: null }, select: { id: true, productId: true, branchId: true, quantity: true, origin: true } }),
  prisma.stockOut.findMany({ select: { id: true, productId: true, branchId: true, quantity: true, invoiceId: true, manualSerialNumbers: true, description: true, invoice: { select: { invoiceNumber: true, dealerId: true } } } }),
  prisma.stockTransferItem.findMany({ select: { productId: true, quantity: true, transfer: { select: { fromBranchId: true, toBranchId: true, status: true } } } }),
  prisma.dealerHistoricalStock.findMany({ where: { type: 'IN' }, select: { id: true, createdAt: true, dealerId: true, productId: true, productName: true, quantity: true, serialNumbers: true, usedSerialNumbers: true, dealer: { select: { name: true } } } }),
])

const productById = new Map(products.map(p => [p.id, p]))
const branchById = new Map(branches.map(b => [b.id, b.name]))
const label = (productId, branchId) => ({
  product: productById.get(productId)?.name, sku: productById.get(productId)?.sku, branch: branchById.get(branchId),
})

// ── 1. Ledger: what branch stock SHOULD be from recorded movements ──────────
const exp = new Map()
const add = (productId, branchId, field, qty) => {
  if (!productId || !branchId) return
  const key = k(productId, branchId)
  if (!exp.has(key)) exp.set(key, { productId, branchId, stockIn: 0, purchasedFromDealer: 0, dealerReturn: 0, givenToDealer: 0, sold: 0, transferIn: 0, transferOut: 0, damaged: 0, movedToDealerPastStock: 0 })
  exp.get(key)[field] += qty
}
for (const si of plainStockIns) add(si.productId, si.branchId, 'stockIn', si.quantity)
for (const si of classifiedDealerRows) {
  if (si.kind === 'SUPPLIER') add(si.productId, si.branchId, 'purchasedFromDealer', si.quantity)
  else if (si.kind === 'RETURN') add(si.productId, si.branchId, 'dealerReturn', si.quantity)
  else add(si.productId, si.branchId, 'givenToDealer', si.quantity)
}
for (const so of stockOuts) {
  if (!so.productId) continue
  if (so.invoice?.dealerId) continue // dealer invoices never touch branch stock
  add(so.productId, so.branchId, 'sold', so.quantity)
}
for (const t of transferItems) {
  if (t.transfer.status !== 'COMPLETED') continue
  add(t.productId, t.transfer.fromBranchId, 'transferOut', t.quantity)
  add(t.productId, t.transfer.toBranchId, 'transferIn', t.quantity)
}
for (const s of serials) if (s.status === 'DAMAGED') add(s.productId, s.branchId, 'damaged', 1)
// Branch serials that were moved into a dealer's "Add Past Stock" record left branch stock.
const histCreated = new Map(hist.map(h => [h.id, h.createdAt]))
for (const s of serials) {
  if (!s.historicalStockId || !histCreated.has(s.historicalStockId)) continue
  if (s.stockInId || s.createdAt < histCreated.get(s.historicalStockId)) add(s.productId, s.branchId, 'movedToDealerPastStock', 1)
}

const ledgerMismatch = []
const allKeys = new Set([...exp.keys(), ...productStocks.map(ps => k(ps.productId, ps.branchId))])
const psByKey = new Map(productStocks.map(ps => [k(ps.productId, ps.branchId), ps.currentStock]))
for (const key of allKeys) {
  const [productId, branchId] = key.split('::')
  const e = exp.get(key) || { stockIn: 0, purchasedFromDealer: 0, dealerReturn: 0, givenToDealer: 0, sold: 0, transferIn: 0, transferOut: 0, damaged: 0, movedToDealerPastStock: 0 }
  const expected = e.stockIn + e.purchasedFromDealer + e.dealerReturn - e.givenToDealer - e.sold + e.transferIn - e.transferOut - e.damaged - e.movedToDealerPastStock
  const actual = psByKey.get(key) ?? 0
  if (expected !== actual) ledgerMismatch.push({ ...label(productId, branchId), productId, branchId, actualStock: actual, expectedStock: expected, difference: actual - expected, ...e })
}

// ── 2. Serial products: AVAILABLE serial count vs stock number ──────────────
const availCount = new Map()
for (const s of serials) if (s.status === 'AVAILABLE') availCount.set(k(s.productId, s.branchId), (availCount.get(k(s.productId, s.branchId)) || 0) + 1)
const serialCountMismatch = []
for (const ps of productStocks) {
  const p = productById.get(ps.productId)
  if (!p?.hasSerialNumbers) continue
  const avail = availCount.get(k(ps.productId, ps.branchId)) || 0
  if (avail !== ps.currentStock) serialCountMismatch.push({ ...label(ps.productId, ps.branchId), productId: ps.productId, branchId: ps.branchId, stockShown: ps.currentStock, availableSerials: avail })
}

// ── 3. AVAILABLE serials whose unit is already with a dealer / billed ───────
const histSerials = new Map() // SERIAL -> [{dealer, histId, used}]
for (const h of hist) {
  const used = new Set((h.usedSerialNumbers || []).map(norm))
  for (const sn of h.serialNumbers || []) {
    const n = norm(sn)
    if (!histSerials.has(n)) histSerials.set(n, [])
    histSerials.get(n).push({ dealer: h.dealer?.name, historicalStockId: h.id, productName: h.productName, billed: used.has(n) })
  }
}
const manualBilled = new Map() // SERIAL -> invoice numbers
for (const so of stockOuts) {
  for (const sn of so.manualSerialNumbers || []) {
    const n = norm(sn)
    if (!manualBilled.has(n)) manualBilled.set(n, [])
    manualBilled.get(n).push(so.invoice?.invoiceNumber || so.id)
  }
}
const otherRows = new Map() // SERIAL -> non-AVAILABLE serial rows
for (const s of serials) {
  if (s.status === 'AVAILABLE') continue
  const n = norm(s.serialNumber)
  if (!otherRows.has(n)) otherRows.set(n, [])
  otherRows.get(n).push({ status: s.status, productId: s.productId, productName: productById.get(s.productId)?.name })
}
const conflictingSerials = []
for (const s of serials) {
  if (s.status !== 'AVAILABLE') continue
  const n = norm(s.serialNumber)
  const reasons = []
  for (const h of histSerials.get(n) || []) reasons.push(`In dealer past stock (${h.dealer})${h.billed ? ' — already billed' : ''}`)
  for (const inv of manualBilled.get(n) || []) reasons.push(`Billed as typed serial on invoice ${inv}`)
  for (const o of otherRows.get(n) || []) reasons.push(`Same serial also ${o.status} under "${o.productName}"`)
  if (reasons.length) conflictingSerials.push({ serialNumber: s.serialNumber, ...label(s.productId, s.branchId), serialId: s.id, reasons })
}

// ── 4. Dealer balances that went negative (sold more than given) ────────────
const dealerSold = new Map()
for (const so of stockOuts) {
  if (!so.productId || !so.invoice?.dealerId) continue
  const key = `${so.invoice.dealerId}::${so.productId}`
  dealerSold.set(key, (dealerSold.get(key) || 0) + so.quantity)
}
const dealerIn = new Map()
for (const si of classifiedDealerRows) {
  if (si.kind === 'SUPPLIER') continue
  const key = `${si.dealerId}::${si.productId}`
  dealerIn.set(key, (dealerIn.get(key) || 0) + (si.kind === 'GIVEN' ? si.quantity : -si.quantity))
}
const dealerHistIn = new Map()
for (const h of hist) {
  if (!h.productId) continue
  const key = `${h.dealerId}::${h.productId}`
  dealerHistIn.set(key, (dealerHistIn.get(key) || 0) + (h.serialNumbers?.length || h.quantity))
}
const dealers = new Map((await prisma.dealer.findMany({ select: { id: true, name: true } })).map(d => [d.id, d.name]))
const dealerBalances = []
for (const key of new Set([...dealerSold.keys(), ...dealerIn.keys(), ...dealerHistIn.keys()])) {
  const [dealerId, productId] = key.split('::')
  const given = dealerIn.get(key) || 0, pastStock = dealerHistIn.get(key) || 0, sold = dealerSold.get(key) || 0
  dealerBalances.push({ dealer: dealers.get(dealerId), product: productById.get(productId)?.name, given, pastStock, invoiced: sold, inHand: given + pastStock - sold })
}

// ── 5. Dashboard numbers as they are today ─────────────────────────────────
let mrpValue = 0, purchaseValue = 0
for (const ps of productStocks) {
  const p = productById.get(ps.productId)
  if (!p || ps.currentStock <= 0) continue
  mrpValue += ps.currentStock * (p.mrp || 0)
  purchaseValue += ps.currentStock * (p.purchasePrice || 0)
}

const report = {
  generatedAt: new Date().toISOString(),
  counts: {
    products: products.length, branchStockRows: productStocks.length, serials: serials.length,
    ledgerMismatch: ledgerMismatch.length, serialCountMismatch: serialCountMismatch.length,
    conflictingSerials: conflictingSerials.length, negativeDealerBalances: dealerBalances.filter(d => d.inHand < 0).length,
  },
  roughStockValueNow: { mrp: Math.round(mrpValue), purchase: Math.round(purchaseValue) },
  ledgerMismatch, serialCountMismatch, conflictingSerials,
  negativeDealerBalances: dealerBalances.filter(d => d.inHand < 0),
  dealerBalances,
}
fs.writeFileSync('stock-audit-report.json', JSON.stringify(report, null, 2))

console.log('==== STOCK AUDIT (read-only, nothing was changed) ====')
console.log(report.counts)
const show = (title, rows, cols) => {
  console.log(`\n── ${title}: ${rows.length}`)
  for (const r of rows.slice(0, 40)) console.log('  ' + cols.map(c => `${c}=${Array.isArray(r[c]) ? r[c].join(' | ') : r[c]}`).join('  '))
  if (rows.length > 40) console.log(`  … ${rows.length - 40} more in stock-audit-report.json`)
}
show('Stock number != movements', ledgerMismatch, ['product', 'sku', 'branch', 'actualStock', 'expectedStock', 'givenToDealer', 'sold'])
show('Serial products: stock != available serials', serialCountMismatch, ['product', 'branch', 'stockShown', 'availableSerials'])
show('AVAILABLE serials that are already with dealer / billed', conflictingSerials, ['serialNumber', 'product', 'branch', 'reasons'])
show('Dealer sold more than given', report.negativeDealerBalances, ['dealer', 'product', 'given', 'pastStock', 'invoiced', 'inHand'])
console.log('\nFull details saved to stock-audit-report.json')
await prisma.$disconnect()
