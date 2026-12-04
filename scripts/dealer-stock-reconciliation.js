// READ-ONLY reconciliation report — makes NO writes to the database.
//
// Lists stock-in rows that have a dealer and origin = PURCHASE but carry no
// dealer-supply fingerprint. The app treats them as purchases FROM the dealer
// (branch stock). If any of them were really stock GIVEN to the dealer (legacy,
// before the `origin` column existed), review and decide how to correct them.
//
// Usage:  node scripts/dealer-stock-reconciliation.js > dealer-review.csv
import prisma from '../src/config/db.js'
import { loadClassifiedDealerStockIns } from '../src/modules/dealers/dealerInventory.js'

const rows = await loadClassifiedDealerStockIns(prisma, { origin: 'PURCHASE' }, {
  referenceNo: true,
  dealer: { select: { name: true } },
  product: { select: { name: true, sku: true } },
  branch: { select: { name: true } },
})

const csv = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`
console.log(['stockInId', 'classifiedAs', 'date', 'dealer', 'product', 'sku', 'branch', 'quantity', 'purchasePrice', 'referenceNo', 'note'].join(','))
let ambiguous = 0
for (const r of rows.sort((a, b) => new Date(a.date) - new Date(b.date))) {
  if (r.kind === 'SUPPLIER') ambiguous++
  console.log([
    r.id, r.kind === 'SUPPLIER' ? 'SUPPLIER (review)' : r.kind, new Date(r.date).toISOString().slice(0, 10),
    r.dealer?.name, r.product?.name, r.product?.sku, r.branch?.name, r.quantity, r.purchasePrice, r.referenceNo, r.sourceNote,
  ].map(csv).join(','))
}
console.error(`${rows.length} dealer-linked PURCHASE rows; ${ambiguous} classified SUPPLIER need review.`)
await prisma.$disconnect()
