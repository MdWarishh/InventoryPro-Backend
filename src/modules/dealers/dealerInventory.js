// ─────────────────────────────────────────────────────────────────────────────
// Dealer inventory — ONE definition, used by every dealer screen and by every
// validation (invoice, sales return). Dealer inventory is a derived balance:
//
//   in hand = given to dealer − returned by dealer + past stock (historical IN)
//             − invoiced to the dealer's customers
//
// Classification of dealer-linked StockIn rows (no stored data is modified):
//   • RETURN          origin SALES_RETURN, or legacy note "SALES RETURN…"
//   • GIVEN           origin DEALER_SUPPLY
//   • GIVEN (legacy)  origin PURCHASE (rows from before the `origin` column existed)
//                     that carry dealer-supply fingerprints: note "Dealer supply: …",
//                     or serials that were TRANSFERRED / billed to the dealer.
//   • SUPPLIER        any other PURCHASE row with a dealer = stock bought FROM that
//                     dealer → branch stock, NOT dealer inventory.
// ─────────────────────────────────────────────────────────────────────────────

const isReturnNote = (note) => !!note && note.toUpperCase().includes('SALES RETURN')
const isSupplyNote = (note) => !!note && note.trim().toUpperCase().startsWith('DEALER SUPPLY')

/**
 * Loads dealer-linked stock-ins and tags each with `kind`: GIVEN | RETURN | SUPPLIER.
 * `where` is merged into the stockIn query (must constrain dealerId).
 */
export async function loadClassifiedDealerStockIns(db, where, select = {}) {
  const rows = await db.stockIn.findMany({
    where: { dealerId: { not: null }, ...where },
    select: {
      id: true, dealerId: true, productId: true, branchId: true, quantity: true,
      purchasePrice: true, mrp: true, origin: true, sourceNote: true, date: true,
      lowStockThreshold: true, ...select,
    },
  })

  // Only legacy PURCHASE rows need the serial fingerprint lookup.
  const legacyIds = rows
    .filter(r => r.origin === 'PURCHASE' && !isReturnNote(r.sourceNote) && !isSupplyNote(r.sourceNote))
    .map(r => r.id)
  const fingerprinted = new Set()
  if (legacyIds.length) {
    const marks = await db.serialNumber.findMany({
      where: {
        stockInId: { in: legacyIds },
        OR: [{ status: 'TRANSFERRED' }, { dealerBillingStatus: { not: null } }, { dealerInvoiceId: { not: null } }],
      },
      select: { stockInId: true },
      distinct: ['stockInId'],
    })
    for (const m of marks) fingerprinted.add(m.stockInId)
  }

  return rows.map(r => {
    let kind
    if (r.origin === 'SALES_RETURN' || isReturnNote(r.sourceNote)) kind = 'RETURN'
    else if (r.origin === 'DEALER_SUPPLY') kind = 'GIVEN'
    else if (isSupplyNote(r.sourceNote) || fingerprinted.has(r.id)) kind = 'GIVEN'
    else kind = 'SUPPLIER'
    return { ...r, kind }
  })
}

/** Historical (Add Past Stock) units originally received. */
export const histOriginalQty = (h) => (h.serialNumbers?.length ? h.serialNumbers.length : h.quantity)

/**
 * Units of a historical record already consumed by invoices. Only manual
 * (productId = null) records track consumption on the record itself; for real
 * products consumption is counted through the invoice stock-outs.
 */
export const histUsedQty = (h) => (h.serialNumbers?.length ? (h.usedSerialNumbers?.length || 0) : (h.usedQuantity || 0))

/**
 * Current in-hand balance of one real product for one dealer.
 * Used for validation inside transactions (pass `tx`).
 */
export async function getDealerProductBalance(db, dealerId, productId) {
  const [stockIns, hist, sold] = await Promise.all([
    loadClassifiedDealerStockIns(db, { dealerId, productId }),
    db.dealerHistoricalStock.findMany({
      where: { dealerId, productId, type: 'IN' },
      select: { quantity: true, serialNumbers: true },
    }),
    db.stockOut.aggregate({ where: { invoice: { dealerId }, productId }, _sum: { quantity: true } }),
  ])
  let given = 0, returned = 0
  for (const si of stockIns) {
    if (si.kind === 'GIVEN') given += si.quantity
    else if (si.kind === 'RETURN') returned += si.quantity
  }
  const histIn = hist.reduce((s, h) => s + histOriginalQty(h), 0)
  const invoiced = sold._sum.quantity || 0
  return { given, returned, histIn, invoiced, balance: given - returned + histIn - invoiced }
}

/**
 * Aggregated per-(dealer, product) balances for a set of dealers.
 * Returns Map key `${dealerId}::pid:${productId}` or `${dealerId}::name:${productName}`.
 */
export async function getDealerBalances(db, dealerWhere) {
  const [stockIns, hist, stockOuts] = await Promise.all([
    loadClassifiedDealerStockIns(db, { dealer: dealerWhere }),
    db.dealerHistoricalStock.findMany({
      where: { dealer: dealerWhere, type: 'IN' },
      select: {
        id: true, dealerId: true, productId: true, productName: true, quantity: true, usedQuantity: true, salePrice: true,
        serialNumbers: true, usedSerialNumbers: true, purchasePrice: true, mrp: true,
        date: true, lowStockThreshold: true,
      },
    }),
    db.stockOut.findMany({
      where: { invoice: { dealer: dealerWhere } },
      select: { productId: true, productName: true, quantity: true, sellingPrice: true, date: true, invoice: { select: { dealerId: true, status: true } } },
    }),
  ])

  const map = new Map()
  const key = (dealerId, productId, productName) => productId ? `${dealerId}::pid:${productId}` : `${dealerId}::name:${productName}`
  const ensure = (k, dealerId, productId, productName) => {
    if (!map.has(k)) map.set(k, { dealerId, productId, productName, given: 0, returned: 0, histIn: 0, histUsed: 0, invoiced: 0, threshold: 10, thresholdDate: null })
    return map.get(k)
  }
  const trackThreshold = (e, threshold, date) => {
    if (!e.thresholdDate || new Date(date) >= e.thresholdDate) { e.threshold = threshold ?? 10; e.thresholdDate = new Date(date) }
  }

  for (const si of stockIns) {
    if (si.kind === 'SUPPLIER') continue
    const e = ensure(key(si.dealerId, si.productId), si.dealerId, si.productId, null)
    if (si.kind === 'GIVEN') { e.given += si.quantity; trackThreshold(e, si.lowStockThreshold, si.date) }
    else e.returned += si.quantity
  }
  for (const h of hist) {
    const e = ensure(key(h.dealerId, h.productId, h.productName), h.dealerId, h.productId, h.productName)
    e.histIn += histOriginalQty(h)
    if (!h.productId) e.histUsed += histUsedQty(h)
    trackThreshold(e, h.lowStockThreshold, h.date)
  }
  for (const so of stockOuts) {
    const dId = so.invoice?.dealerId
    if (!dId) continue
    // Manual (productId null) sales are already reflected in histUsed.
    if (!so.productId) continue
    const e = ensure(key(dId, so.productId), dId, so.productId, null)
    e.invoiced += so.quantity
  }
  for (const e of map.values()) {
    e.balance = e.productId
      ? e.given - e.returned + e.histIn - e.invoiced
      : e.histIn - e.histUsed
  }
  return { balances: map, stockIns, hist, stockOuts }
}
