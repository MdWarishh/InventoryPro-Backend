// Purchase cost of sold lines. A sale line carries its own cost snapshot
// (StockOut.purchasePrice); older lines without one fall back to the price that
// was in effect on the sale date (price history → purchase stock-in → product).

/** Batched, read-only purchase-price lookup for lines created before the snapshot column existed. */
export async function buildHistoricalCostResolver(db, lines) {
  const productIds = [...new Set(lines.filter(l => l.purchasePrice == null && l.productId).map(l => l.productId))]
  if (!productIds.length) return () => null
  const [history, purchases, products] = await Promise.all([
    db.productPriceHistory.findMany({ where: { productId: { in: productIds } }, orderBy: { effectiveFrom: 'asc' } }),
    db.stockIn.findMany({ where: { productId: { in: productIds }, origin: 'PURCHASE' }, select: { productId: true, date: true, purchasePrice: true }, orderBy: { date: 'asc' } }),
    db.product.findMany({ where: { id: { in: productIds } }, select: { id: true, purchasePrice: true } }),
  ])
  const group = (rows, dateKey) => {
    const m = new Map()
    for (const r of rows) (m.get(r.productId) || m.set(r.productId, []).get(r.productId)).push({ at: new Date(r[dateKey]), price: r.purchasePrice })
    return m
  }
  const histMap = group(history, 'effectiveFrom')
  const purchaseMap = group(purchases, 'date')
  const current = new Map(products.map(p => [p.id, p.purchasePrice]))
  const latestBefore = (arr, at) => {
    let found = null
    for (const r of arr || []) { if (r.at <= at) found = r.price; else break }
    return found
  }
  return (productId, at) => latestBefore(histMap.get(productId), at) ?? latestBefore(purchaseMap.get(productId), at) ?? current.get(productId) ?? null
}

/** Cost of one sale line: its snapshot, else the historical price. null = unknown. */
export const lineUnitCost = (resolve, line, at) =>
  line.purchasePrice ?? (line.productId ? resolve(line.productId, new Date(at ?? line.date)) : null)
