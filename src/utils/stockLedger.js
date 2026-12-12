// ─────────────────────────────────────────────────────────────────────────────
// Shared stock-accounting primitives.
//
// ProductStock.currentStock stays the single source of truth for branch stock.
// These helpers only make every mutation of it atomic and race-safe, so no code
// path can drive stock negative or double-apply a movement.
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Atomically decrement branch stock. Uses a conditional UPDATE
 * (`WHERE currentStock >= qty`), which Postgres re-evaluates after acquiring the
 * row lock — two concurrent sales of the last unit cannot both succeed.
 * Must be called inside a transaction (`tx`).
 */
export async function decrementBranchStock(tx, { productId, branchId, quantity, label }) {
  const qty = Number(quantity)
  if (!Number.isInteger(qty) || qty <= 0) {
    throw { statusCode: 400, message: `Invalid quantity for "${label || productId}".` }
  }
  const res = await tx.productStock.updateMany({
    where: { productId, branchId, currentStock: { gte: qty } },
    data: { currentStock: { decrement: qty } },
  })
  if (res.count !== 1) {
    const row = await tx.productStock.findUnique({
      where: { productId_branchId: { productId, branchId } },
      select: { currentStock: true },
    })
    throw {
      statusCode: 400,
      message: `Insufficient stock for "${label || productId}". Available: ${row?.currentStock ?? 0}, requested: ${qty}.`,
    }
  }
}

/** Increment branch stock, creating the ProductStock row if it does not exist. */
export async function incrementBranchStock(tx, { productId, branchId, quantity }) {
  const qty = Number(quantity)
  if (!qty) return
  await tx.productStock.upsert({
    where: { productId_branchId: { productId, branchId } },
    update: { currentStock: { increment: qty } },
    create: { productId, branchId, currentStock: qty },
  })
}

/**
 * Serialise concurrent writers on a logical key for the rest of the transaction
 * (Postgres transaction-scoped advisory lock). Used where availability is a
 * derived balance (dealer inventory) rather than a single lockable row.
 */
export async function lockKey(tx, key) {
  await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${key}))::text AS locked`
}

// Tables that may be row-locked. Whitelisted: the name is interpolated as SQL.
const LOCKABLE = { invoice: 'invoices', stockIn: 'stock_ins', stockOut: 'stock_outs' }

/**
 * Lock one row (SELECT … FOR UPDATE) for the rest of the transaction and report
 * whether it still exists. Edits that compute a stock difference from a row must
 * lock and re-read it first, or two concurrent edits both apply the same diff.
 */
export async function lockRow(tx, kind, id) {
  const table = LOCKABLE[kind]
  if (!table) throw new Error(`lockRow: unknown kind ${kind}`)
  const rows = await tx.$queryRawUnsafe(`SELECT id FROM "${table}" WHERE id = $1 FOR UPDATE`, id)
  return rows.length === 1
}

/**
 * Purchase price in effect for a product on a given date:
 *   1. latest ProductPriceHistory row with effectiveFrom <= date
 *   2. else latest PURCHASE stock-in on/before date
 *   3. else the product's current purchasePrice
 */
export async function getEffectivePurchasePrice(db, productId, date = new Date(), fallback = null) {
  if (!productId) return null
  const at = new Date(date)
  const hist = await db.productPriceHistory.findFirst({
    where: { productId, effectiveFrom: { lte: at } },
    orderBy: [{ effectiveFrom: 'desc' }, { createdAt: 'desc' }],
    select: { purchasePrice: true },
  })
  if (hist) return hist.purchasePrice
  const si = await db.stockIn.findFirst({
    where: { productId, origin: 'PURCHASE', date: { lte: at } },
    orderBy: { date: 'desc' },
    select: { purchasePrice: true },
  })
  if (si) return si.purchasePrice
  if (fallback != null) return fallback
  const p = await db.product.findUnique({ where: { id: productId }, select: { purchasePrice: true } })
  return p?.purchasePrice ?? null
}

/**
 * Record a purchase-price version and keep Product.purchasePrice equal to the
 * price that is currently in effect. A back-dated entry never overrides a newer
 * price. Old transactions are never touched.
 */
export async function recordPurchasePrice(tx, { productId, branchId = null, purchasePrice, mrp = null, effectiveFrom, source, stockInId = null, note = null, userId = null }) {
  const price = Number(purchasePrice)
  if (!Number.isFinite(price) || price < 0) return
  const eff = effectiveFrom ? new Date(effectiveFrom) : new Date()

  const current = await tx.productPriceHistory.findFirst({
    where: { productId, effectiveFrom: { lte: eff } },
    orderBy: [{ effectiveFrom: 'desc' }, { createdAt: 'desc' }],
    select: { purchasePrice: true, mrp: true },
  })
  const unchanged = current && current.purchasePrice === price && (mrp == null || current.mrp === Number(mrp))
  if (!unchanged || source === 'MANUAL_EDIT') {
    await tx.productPriceHistory.create({
      data: { productId, branchId, purchasePrice: price, mrp: mrp != null ? Number(mrp) : null, effectiveFrom: eff, source, stockInId, note, createdBy: userId },
    })
  }

  // Product.purchasePrice / mrp mirror the price in effect *now*.
  const now = new Date()
  const latest = await tx.productPriceHistory.findFirst({
    where: { productId, effectiveFrom: { lte: now } },
    orderBy: [{ effectiveFrom: 'desc' }, { createdAt: 'desc' }],
    select: { purchasePrice: true, mrp: true },
  })
  if (latest) {
    await tx.product.update({
      where: { id: productId },
      data: { purchasePrice: latest.purchasePrice, ...(latest.mrp != null && latest.mrp > 0 && { mrp: latest.mrp }) },
    })
  }
}

// Date-only values in this app (invoice date, expense date, due date) are stored as
// UTC midnight (that is what `new Date('YYYY-MM-DD')` produces), so these helpers
// work in UTC to stay consistent with stored values regardless of server TZ.

const toYMD = (value) => {
  if (/^\d{4}-\d{2}-\d{2}$/.test(String(value))) return String(value).split('-').map(Number)
  const d = new Date(value)
  return [d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate()]
}

/** Last calendar day of the month of `date` as a date-only value (UTC midnight). Leap-year safe. */
export function endOfMonthDate(date = new Date()) {
  const [y, m] = toYMD(date)
  return new Date(Date.UTC(y, m, 0)) // day 0 of next month = last day of this month
}

/** Normalise any date input to a date-only value (UTC midnight). */
export function dateOnly(value) {
  const [y, m, d] = toYMD(value)
  return new Date(Date.UTC(y, m - 1, d))
}

/** "From" filter bound — start of that day. */
export function startOfDayFromInput(value) {
  if (!value) return undefined
  return dateOnly(value)
}

/** "To" filter bound — end of that day, so `lte` includes the whole day. */
export function endOfDayFromInput(value) {
  if (!value) return undefined
  const [y, m, d] = toYMD(value)
  return new Date(Date.UTC(y, m - 1, d, 23, 59, 59, 999))
}

/** Stable ordering for invoice line items. */
export const STOCK_OUT_LINE_ORDER = [{ lineOrder: 'asc' }, { createdAt: 'asc' }, { id: 'asc' }]

/**
 * Today / this month / this year in the clinic's calendar (India, IST), as
 * date-only values (UTC midnight) — the same form invoice, expense and stock
 * dates are stored in. Independent of the server's time zone, so between
 * 00:00 and 05:30 IST "today" is already the new day, and the 1st of the month
 * belongs to the new month.
 */
export function istCalendar(now = new Date()) {
  const ist = new Date(now.getTime() + 5.5 * 60 * 60 * 1000)
  const y = ist.getUTCFullYear(), m = ist.getUTCMonth(), d = ist.getUTCDate()
  return {
    year: y,
    month: m,                                                   // 0-11
    todayStart: new Date(Date.UTC(y, m, d)),
    todayEnd:   new Date(Date.UTC(y, m, d, 23, 59, 59, 999)),
    monthStart: new Date(Date.UTC(y, m, 1)),
    monthEnd:   new Date(Date.UTC(y, m + 1, 0, 23, 59, 59, 999)),
    yearStart:  new Date(Date.UTC(y, 0, 1)),
  }
}

/**
 * One physical hearing aid must exist only once in the system. Finds given
 * serials that are already recorded under ANY product (case-insensitive; a pair
 * written as "A / B" matches "B/A", "A" or "B"). Returns ["A / B (Product)", ...].
 * Used before new serials are created, so the same unit cannot be in stock
 * under two product names (e.g. "Naida L30-PR" and "Kit Naida L30 PR").
 */
const serialParts = (s) => {
  const whole = String(s ?? '').toUpperCase().replace(/\s+/g, '')
  // the whole serial always counts; halves of a pair count when long enough to be real serials
  const parts = whole.split(/[\/,]/).filter(p => p.length >= 4)
  return [...new Set([whole, ...parts].filter(Boolean))]
}

export async function findExistingSerials(db, serials, { exceptIds = [] } = {}) {
  const wanted = new Set(serials.flatMap(serialParts))
  if (!wanted.size) return []
  const rows = await db.serialNumber.findMany({
    where: {
      OR: [...wanted].map(p => ({ serialNumber: { contains: p, mode: 'insensitive' } })),
      ...(exceptIds.length && { id: { notIn: exceptIds } }),
    },
    select: { serialNumber: true, product: { select: { name: true } } },
  })
  return rows
    .filter(r => serialParts(r.serialNumber).some(p => wanted.has(p)))
    .map(r => `${r.serialNumber} (${r.product?.name?.trim() ?? 'product'})`)
}
