// READ-ONLY: full stock history of one product (nothing is changed).
//
//   node scripts/product-history.js "Kit Naida L30"      (name or SKU, part is enough)
//
// Prints, per branch: stock shown on All Products, serial numbers by status,
// and every movement in date order (stock in, invoices, dealer give/return,
// transfers, dealer past stock) with the running stock it implies.
import prisma from '../src/config/db.js'
import { loadClassifiedDealerStockIns } from '../src/modules/dealers/dealerInventory.js'

const q = process.argv.slice(2).join(' ').trim()
if (!q) { console.log('Usage: node scripts/product-history.js "<product name or SKU>"'); process.exit(1) }

const products = await prisma.product.findMany({
  where: { OR: [{ name: { contains: q, mode: 'insensitive' } }, { sku: { contains: q, mode: 'insensitive' } }] },
  select: { id: true, name: true, sku: true, hasSerialNumbers: true },
  take: 5,
})
if (!products.length) { console.log('No product found for', q); process.exit(0) }
const branches = new Map((await prisma.branch.findMany({ select: { id: true, name: true } })).map(b => [b.id, b.name]))
const d = (x) => x ? new Date(x).toISOString().slice(0, 10) : '—'

for (const p of products) {
  console.log(`\n████ ${p.name}  [${p.sku}]  serial-tracked: ${p.hasSerialNumbers ? 'yes' : 'no'}`)
  const [stocks, serials, ins, dealerRows, outs, transfers, hist] = await Promise.all([
    prisma.productStock.findMany({ where: { productId: p.id }, select: { branchId: true, currentStock: true } }),
    prisma.serialNumber.findMany({ where: { productId: p.id }, select: { serialNumber: true, branchId: true, status: true, stockInId: true, stockOutId: true, dealerInvoiceId: true, historicalStockId: true, dealerBillingStatus: true } }),
    prisma.stockIn.findMany({ where: { productId: p.id, dealerId: null }, select: { id: true, branchId: true, quantity: true, origin: true, date: true, createdAt: true, referenceNo: true } }),
    loadClassifiedDealerStockIns(prisma, { productId: p.id }, { createdAt: true, dealer: { select: { name: true } } }),
    prisma.stockOut.findMany({ where: { productId: p.id }, select: { id: true, branchId: true, quantity: true, date: true, createdAt: true, manualSerialNumbers: true, invoice: { select: { id: true, invoiceNumber: true, dealer: { select: { name: true } } } } } }),
    prisma.stockTransferItem.findMany({ where: { productId: p.id }, select: { quantity: true, transfer: { select: { fromBranchId: true, toBranchId: true, status: true, createdAt: true } } } }),
    prisma.dealerHistoricalStock.findMany({ where: { productId: p.id }, select: { type: true, quantity: true, serialNumbers: true, usedSerialNumbers: true, date: true, createdAt: true, dealer: { select: { name: true } } } }),
  ])

  const serialsOf = (pred) => serials.filter(pred).map(s => `${s.serialNumber}(${s.status})`).join(', ')
  const events = []
  for (const r of ins) events.push({ at: r.createdAt, date: r.date, branchId: r.branchId, delta: r.quantity, text: `STOCK IN ${r.origin}${r.referenceNo ? ' ref ' + r.referenceNo : ''}  serials: ${serialsOf(s => s.stockInId === r.id) || '—'}` })
  for (const r of dealerRows) {
    const delta = r.kind === 'GIVEN' ? -r.quantity : r.quantity
    const label = r.kind === 'GIVEN' ? 'GIVE STOCK to dealer' : r.kind === 'RETURN' ? 'RETURN from dealer' : 'BOUGHT from dealer'
    events.push({ at: r.createdAt, date: r.date, branchId: r.branchId, delta, text: `${label} "${r.dealer?.name}"  serials: ${serialsOf(s => s.stockInId === r.id) || '—'}` })
  }
  for (const r of outs) {
    const dealerInv = !!r.invoice?.dealer
    const sn = serialsOf(s => s.stockOutId === r.id || (dealerInv && s.dealerInvoiceId === r.invoice.id)) || (r.manualSerialNumbers || []).join(', ')
    events.push({ at: r.createdAt, date: r.date, branchId: r.branchId, delta: dealerInv ? 0 : -r.quantity,
      text: `${dealerInv ? `DEALER INVOICE (${r.invoice.dealer.name}) — not from branch` : 'SALE'} ${r.invoice?.invoiceNumber || '(no invoice)'} qty ${r.quantity}  serials: ${sn || '—'}` })
  }
  for (const t of transfers) {
    if (t.transfer.status !== 'COMPLETED') continue
    events.push({ at: t.transfer.createdAt, date: t.transfer.createdAt, branchId: t.transfer.fromBranchId, delta: -t.quantity, text: `TRANSFER OUT to ${branches.get(t.transfer.toBranchId)}` })
    events.push({ at: t.transfer.createdAt, date: t.transfer.createdAt, branchId: t.transfer.toBranchId, delta: t.quantity, text: `TRANSFER IN from ${branches.get(t.transfer.fromBranchId)}` })
  }
  for (const h of hist) events.push({ at: h.createdAt, date: h.date, branchId: null, delta: 0, text: `DEALER PAST STOCK ${h.type} "${h.dealer?.name}" qty ${h.serialNumbers?.length || h.quantity}  serials: ${(h.serialNumbers || []).join(', ') || '—'}  billed: ${(h.usedSerialNumbers || []).join(', ') || '—'}` })

  const branchIds = new Set([...stocks.map(s => s.branchId), ...events.map(e => e.branchId).filter(Boolean)])
  for (const bId of branchIds) {
    const shown = stocks.find(s => s.branchId === bId)?.currentStock ?? 0
    const byStatus = {}
    for (const s of serials.filter(s => s.branchId === bId)) byStatus[s.status] = (byStatus[s.status] || 0) + 1
    console.log(`\n  ── ${branches.get(bId)}: stock shown = ${shown}   serials: ${Object.entries(byStatus).map(([k, v]) => `${k} ${v}`).join(', ') || 'none'}`)
    let run = 0
    for (const e of events.filter(e => e.branchId === bId).sort((a, b) => new Date(a.at) - new Date(b.at))) {
      run += e.delta
      console.log(`     ${d(e.date)}  ${e.delta > 0 ? '+' : ''}${e.delta || ' 0'}  → ${String(run).padStart(3)}   ${e.text}`)
    }
    const damaged = serials.filter(s => s.branchId === bId && s.status === 'DAMAGED').length
    if (damaged) { run -= damaged; console.log(`     damaged serials −${damaged} → ${run}`) }
    console.log(`     By movements: ${run}   Shown: ${shown}   ${run === shown ? 'OK' : '⚠ DIFFERENT'}`)
    const avail = serials.filter(s => s.branchId === bId && s.status === 'AVAILABLE').map(s => s.serialNumber)
    if (p.hasSerialNumbers) console.log(`     AVAILABLE serials (${avail.length}): ${avail.join(', ') || '—'}`)
  }
  const pastOnly = events.filter(e => !e.branchId)
  if (pastOnly.length) { console.log('\n  ── Dealer past stock records'); for (const e of pastOnly) console.log(`     ${d(e.date)}  ${e.text}`) }
}
await prisma.$disconnect()
