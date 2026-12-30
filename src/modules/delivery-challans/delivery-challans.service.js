import prisma from '../../config/db.js'
import { canUse } from '../../middlewares/role.middleware.js'
import { printSettingsFor } from '../../utils/displaySettings.js'
import { dateOnly, istCalendar, startOfDayFromInput, endOfDayFromInput } from '../../utils/stockLedger.js'

// Delivery challans are documents only: creating, editing, cancelling or
// deleting one never changes stock, serial numbers, invoices or dealers.

const bad = (message, statusCode = 400) => ({ statusCode, message })

export const CHALLAN_STATUSES = ['DRAFT', 'IN_TRANSIT', 'AT_SERVICE_CENTRE', 'RECEIVED', 'RETURNED', 'CANCELLED']
// Goods that are out of the clinic and expected back (or still on the way).
const OUT_STATUSES = ['IN_TRANSIT', 'AT_SERVICE_CENTRE']
const NUMBER_PREFIX = 'DC-'

// A non-super-admin always works inside their own branch.
const branchScope = (user, requestedBranchId) =>
  user.role === 'SUPER_ADMIN' ? (requestedBranchId || undefined) : (user.branchId ?? null)

const clean = (v) => {
  if (v === undefined || v === null) return null
  const s = String(v).trim()
  return s === '' ? null : s
}
const money = (v) => {
  const n = Number(v)
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : NaN
}
const round2 = (n) => Math.round(n * 100) / 100

const includeAll = {
  items: { orderBy: { position: 'asc' } },
  branch: { select: { id: true, name: true, code: true, address: true, phone: true, email: true, settings: true } },
}

const todayStart = () => istCalendar().todayStart

// "Overdue" is not stored: it is an out challan whose return date has passed.
const decorate = (c) => {
  const overdue = OUT_STATUSES.includes(c.status) && !!c.expectedReturnDate && c.expectedReturnDate < todayStart()
  const overdueDays = overdue ? Math.round((todayStart() - c.expectedReturnDate) / 86400e3) : 0
  return { ...c, overdue, overdueDays }
}

// ─── Numbering: DC-00001, DC-00002 … (one series for all branches) ───────
export const getNextNumber = async () => {
  const rows = await prisma.deliveryChallan.findMany({
    where: { challanNumber: { startsWith: NUMBER_PREFIX } },
    select: { challanNumber: true },
  })
  let max = 0
  for (const r of rows) {
    const m = r.challanNumber.slice(NUMBER_PREFIX.length).match(/^(\d+)$/)
    if (m) max = Math.max(max, Number(m[1]))
  }
  return NUMBER_PREFIX + String(max + 1).padStart(5, '0')
}

// ─── Validate and normalise the form body ────────────────────────────────
const buildData = (body, user, { existing } = {}) => {
  const branchId = user.role === 'SUPER_ADMIN'
    ? (clean(body.branchId) || existing?.branchId || null)
    : (existing?.branchId ?? user.branchId)
  if (!branchId) throw bad('Please choose the branch the challan goes from.')
  if (user.role !== 'SUPER_ADMIN' && existing && existing.branchId !== user.branchId) throw bad('Challan not found.', 404)

  const consigneeName = clean(body.consigneeName)
  if (!consigneeName) throw bad('Consignee (party) name is required.')
  if (!body.date) throw bad('Date of challan is required.')
  const date = dateOnly(body.date)
  if (Number.isNaN(date.getTime())) throw bad('Date of challan is not a valid date.')
  let expectedReturnDate = null
  if (clean(body.expectedReturnDate)) {
    expectedReturnDate = dateOnly(body.expectedReturnDate)
    if (Number.isNaN(expectedReturnDate.getTime())) throw bad('Expected return date is not a valid date.')
    if (expectedReturnDate < date) throw bad('Expected return date cannot be before the challan date.')
  }

  const status = clean(body.status) || existing?.status || 'DRAFT'
  if (!CHALLAN_STATUSES.includes(status)) throw bad('Invalid status.')

  const rawItems = Array.isArray(body.items) ? body.items : []
  const items = rawItems
    .filter(it => clean(it?.productName))
    .map((it, i) => {
      const quantity = Math.trunc(Number(it.quantity ?? 1))
      const unitPrice = money(it.unitPrice ?? 0)
      const discount = money(it.discount ?? 0)
      const name = clean(it.productName)
      if (!Number.isFinite(quantity) || quantity < 1) throw bad(`Item ${i + 1} (${name}): quantity must be 1 or more.`)
      if (!Number.isFinite(unitPrice) || unitPrice < 0) throw bad(`Item ${i + 1} (${name}): unit price is not valid.`)
      if (!Number.isFinite(discount) || discount < 0) throw bad(`Item ${i + 1} (${name}): discount is not valid.`)
      const gross = round2(quantity * unitPrice)
      if (discount > gross) throw bad(`Item ${i + 1} (${name}): discount is more than the amount.`)
      return {
        productId: clean(it.productId),
        productName: name,
        serialNumbers: clean(it.serialNumbers),
        hsnCode: clean(it.hsnCode),
        quantity,
        unitPrice,
        discount,
        amount: round2(gross - discount),
        position: i,
      }
    })
  if (!items.length) throw bad('Add at least one item.')

  const same = body.sameAsConsignee !== false
  const consignee = {
    consigneeName,
    consigneeAddress: clean(body.consigneeAddress),
    consigneeMobile: clean(body.consigneeMobile),
    consigneeState: clean(body.consigneeState),
    consigneeGstin: clean(body.consigneeGstin)?.toUpperCase() ?? null,
  }

  return {
    data: {
      date,
      type: clean(body.type) || 'Hearing Aid & Repair',
      status,
      branchId,
      placeOfSupplyCode: clean(body.placeOfSupplyCode),
      transporter: clean(body.transporter),
      trackingNumber: clean(body.trackingNumber),
      expectedReturnDate,
      dealerId: clean(body.dealerId),
      ...consignee,
      sameAsConsignee: same,
      shipName: same ? consignee.consigneeName : (clean(body.shipName) || consignee.consigneeName),
      shipAddress: same ? consignee.consigneeAddress : clean(body.shipAddress),
      shipMobile: same ? consignee.consigneeMobile : clean(body.shipMobile),
      shipState: same ? consignee.consigneeState : clean(body.shipState),
      shipGstin: same ? consignee.consigneeGstin : (clean(body.shipGstin)?.toUpperCase() ?? null),
      remarks: clean(body.remarks),
      signatory: clean(body.signatory),
      totalQty: items.reduce((s, it) => s + it.quantity, 0),
      totalDiscount: round2(items.reduce((s, it) => s + it.discount, 0)),
      totalValue: round2(items.reduce((s, it) => s + it.amount, 0)),
    },
    items,
  }
}

const findOwn = async (id, user) => {
  const c = await prisma.deliveryChallan.findUnique({ where: { id }, include: includeAll })
  if (!c) throw bad('Challan not found.', 404)
  if (user.role !== 'SUPER_ADMIN' && c.branchId !== user.branchId) throw bad('Challan not found.', 404)
  return c
}

const isUniqueNumberError = (e) => e?.code === 'P2002'

// ─── Create / update / status / delete ───────────────────────────────────
export const createChallan = async (body, user) => {
  const { data, items } = buildData(body, user)
  const manual = clean(body.challanNumber)
  // A typed number is kept as typed; a blank one gets the next DC number.
  for (let attempt = 0; attempt < 5; attempt++) {
    const challanNumber = manual ? manual.toUpperCase() : await getNextNumber()
    try {
      const c = await prisma.deliveryChallan.create({
        data: {
          ...data,
          challanNumber,
          statusChangedAt: new Date(),
          createdById: user.id ?? null,
          items: { create: items },
        },
        include: includeAll,
      })
      return decorate(c)
    } catch (e) {
      if (!isUniqueNumberError(e)) throw e
      if (manual) throw bad(`Challan number ${challanNumber} is already used. Please use another number.`, 409)
      // two challans saved at the same moment took the same number: try the next one
    }
  }
  throw bad('Could not give this challan a number. Please try again.', 409)
}

export const updateChallan = async (id, body, user) => {
  const existing = await findOwn(id, user)
  const { data, items } = buildData(body, user, { existing })
  const typed = clean(body.challanNumber)?.toUpperCase()
  const challanNumber = typed || existing.challanNumber
  if (data.status !== existing.status) data.statusChangedAt = new Date()
  try {
    const c = await prisma.$transaction(async (tx) => {
      await tx.deliveryChallanItem.deleteMany({ where: { challanId: id } })
      return tx.deliveryChallan.update({
        where: { id },
        data: { ...data, challanNumber, items: { create: items } },
        include: includeAll,
      })
    })
    return decorate(c)
  } catch (e) {
    if (isUniqueNumberError(e)) throw bad(`Challan number ${challanNumber} is already used. Please use another number.`, 409)
    throw e
  }
}

export const setStatus = async (id, status, user) => {
  if (!CHALLAN_STATUSES.includes(status)) throw bad('Invalid status.')
  const existing = await findOwn(id, user)
  if (existing.status === status) return decorate(existing)
  const c = await prisma.deliveryChallan.update({
    where: { id },
    data: { status, statusChangedAt: new Date() },
    include: includeAll,
  })
  return decorate(c)
}

export const deleteChallan = async (id, user) => {
  if (!canUse(user, 'DELIVERY_CHALLANS', 'delete')) throw bad('You do not have permission to delete a challan. You can cancel it instead.', 403)
  await findOwn(id, user)
  await prisma.deliveryChallan.delete({ where: { id } })
}

// Print format = the challan branch's settings (main branch's if never filled in).
const withPrintSettings = async (c) => {
  if (c?.branch) c.branch = { ...c.branch, settings: await printSettingsFor(c.branchId, c.branch.settings) }
  return c
}

export const getChallanById = async (id, user) => decorate(await withPrintSettings(await findOwn(id, user)))

// ─── List + summary cards ────────────────────────────────────────────────
const listWhere = (query, user) => {
  const where = {}
  const branchId = branchScope(user, query.branchId)
  if (branchId !== undefined) where.branchId = branchId
  if (clean(query.type)) where.type = clean(query.type)
  const from = startOfDayFromInput(clean(query.from))
  const to = endOfDayFromInput(clean(query.to))
  if (from || to) where.date = { ...(from && { gte: from }), ...(to && { lte: to }) }
  const q = clean(query.search)
  if (q) {
    where.OR = [
      { challanNumber: { contains: q, mode: 'insensitive' } },
      { consigneeName: { contains: q, mode: 'insensitive' } },
      { shipName: { contains: q, mode: 'insensitive' } },
      { consigneeMobile: { contains: q } },
      { trackingNumber: { contains: q, mode: 'insensitive' } },
      { transporter: { contains: q, mode: 'insensitive' } },
      { items: { some: { productName: { contains: q, mode: 'insensitive' } } } },
      { items: { some: { serialNumbers: { contains: q, mode: 'insensitive' } } } },
    ]
  }
  return where
}

const statusWhere = (status) => {
  if (status === 'OVERDUE') return { status: { in: OUT_STATUSES }, expectedReturnDate: { lt: todayStart() } }
  if (status === 'OUT') return { status: { in: OUT_STATUSES } }
  if (CHALLAN_STATUSES.includes(status)) return { status }
  return {}
}

export const getChallans = async (query, user) => {
  const base = listWhere(query, user)
  const where = { ...base, ...statusWhere(clean(query.status)) }
  const all = query.all === 'true' || query.all === true
  const limit = all ? 10000 : Math.min(Math.max(parseInt(query.limit) || 50, 1), 200)
  const page = all ? 1 : Math.max(parseInt(query.page) || 1, 1)

  // Summary cards follow branch + date + type + search, but not the status filter.
  const [total, rows, inRange, outNow] = await Promise.all([
    prisma.deliveryChallan.count({ where }),
    prisma.deliveryChallan.findMany({
      where,
      include: { items: { orderBy: { position: 'asc' } }, branch: { select: { id: true, name: true, code: true } } },
      orderBy: [{ date: 'desc' }, { createdAt: 'desc' }],
      skip: (page - 1) * limit,
      take: limit,
    }),
    prisma.deliveryChallan.findMany({ where: base, select: { status: true, totalValue: true } }),
    // Goods outside the clinic right now, whatever the date filter.
    prisma.deliveryChallan.findMany({
      where: { ...base, date: undefined, status: { in: OUT_STATUSES } },
      select: { totalValue: true, expectedReturnDate: true },
    }),
  ])
  const today = todayStart()
  const live = inRange.filter(c => c.status !== 'CANCELLED')
  const summary = {
    total: inRange.length,
    totalValue: round2(live.reduce((s, c) => s + c.totalValue, 0)),
    cancelled: inRange.length - live.length,
    outCount: outNow.length,
    outValue: round2(outNow.reduce((s, c) => s + c.totalValue, 0)),
    overdue: outNow.filter(c => c.expectedReturnDate && c.expectedReturnDate < today).length,
    closed: inRange.filter(c => c.status === 'RETURNED' || c.status === 'RECEIVED').length,
    drafts: inRange.filter(c => c.status === 'DRAFT').length,
  }
  return {
    challans: rows.map(decorate),
    summary,
    pagination: { total, page, limit, totalPages: Math.max(Math.ceil(total / limit), 1) },
  }
}

// ─── Form helpers: parties, products, serials ────────────────────────────
// Saved parties = consignees of earlier challans + dealers + own branches.
export const getParties = async (query, user) => {
  const branchId = branchScope(user, query.branchId)
  const [past, dealers, branches] = await Promise.all([
    prisma.deliveryChallan.findMany({
      where: branchId !== undefined ? { branchId } : {},
      orderBy: { createdAt: 'desc' },
      take: 500,
      select: { consigneeName: true, consigneeAddress: true, consigneeMobile: true, consigneeState: true, consigneeGstin: true, dealerId: true },
    }),
    prisma.dealer.findMany({
      where: { isActive: true, ...(branchId !== undefined && branchId !== null ? { OR: [{ branchId }, { branchId: null }] } : {}) },
      select: { id: true, name: true, phone: true, address: true, city: true, state: true, gstNumber: true },
      orderBy: { name: 'asc' },
    }),
    prisma.branch.findMany({
      where: { isActive: true },
      select: { id: true, name: true, address: true, phone: true, settings: { select: { address: true, phone: true, state: true, gstin: true } } },
      orderBy: { name: 'asc' },
    }),
  ])
  const seen = new Set()
  const out = []
  const add = (p) => {
    const key = p.name.trim().toLowerCase()
    if (!key || seen.has(key)) return
    seen.add(key)
    out.push(p)
  }
  for (const c of past) {
    add({ source: 'PAST', name: c.consigneeName, address: c.consigneeAddress, mobile: c.consigneeMobile, state: c.consigneeState, gstin: c.consigneeGstin, dealerId: c.dealerId })
  }
  for (const d of dealers) {
    add({ source: 'DEALER', name: d.name, address: [d.address, d.city].filter(Boolean).join(', ') || null, mobile: d.phone, state: d.state, gstin: d.gstNumber, dealerId: d.id })
  }
  for (const b of branches) {
    add({ source: 'BRANCH', name: `Limra – ${b.name} Branch`, address: b.settings?.address || b.address, mobile: b.settings?.phone || b.phone, state: b.settings?.state || null, gstin: b.settings?.gstin || null, dealerId: null })
  }
  return out
}

export const searchProducts = async (query, user) => {
  const q = clean(query.search)
  const branchId = branchScope(user, query.branchId)
  const products = await prisma.product.findMany({
    where: {
      isActive: true,
      ...(q && { OR: [{ name: { contains: q, mode: 'insensitive' } }, { sku: { contains: q, mode: 'insensitive' } }, { brand: { contains: q, mode: 'insensitive' } }] }),
    },
    select: {
      id: true, name: true, sku: true, hsnCode: true, mrp: true, sellingPrice: true, hasSerialNumbers: true,
      productStocks: { where: branchId ? { branchId } : {}, select: { currentStock: true } },
    },
    orderBy: { name: 'asc' },
    take: 30,
  })
  return products.map(({ productStocks, ...p }) => ({
    ...p,
    stock: productStocks.reduce((s, x) => s + (x.currentStock || 0), 0),
  }))
}

export const getSerials = async (query, user) => {
  const productId = clean(query.productId)
  if (!productId) return []
  const branchId = branchScope(user, query.branchId)
  const q = clean(query.search)
  return prisma.serialNumber.findMany({
    where: {
      productId,
      ...(branchId && { branchId }),
      ...(q && { serialNumber: { contains: q, mode: 'insensitive' } }),
    },
    select: { id: true, serialNumber: true, status: true },
    orderBy: [{ status: 'asc' }, { serialNumber: 'asc' }],
    take: 200,
  })
}
