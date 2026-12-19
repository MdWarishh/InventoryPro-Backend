import prisma from '../../config/db.js'
import ExcelJS from 'exceljs'
import { decrementBranchStock, incrementBranchStock, lockKey, startOfDayFromInput, endOfDayFromInput, istCalendar, findExistingSerials } from '../../utils/stockLedger.js'
import { notifyInventoryChanged } from '../../sse/sse.manager.js'
import {
  loadClassifiedDealerStockIns, getDealerProductBalance, getDealerBalances, histOriginalQty, histUsedQty,
} from './dealerInventory.js'

// ─── DEALERS CRUD ────────────────────────────────────────────────────────────

export const getAllDealers = async ({ page = 1, limit = 20, search, branchId } = {}) => {
  const skip = (page - 1) * limit
  const where = {
    isActive: true,
    ...(branchId && { branchId }),
    ...(search && {
      OR: [
        { name:      { contains: search, mode: 'insensitive' } },
        { phone:     { contains: search, mode: 'insensitive' } },
        { email:     { contains: search, mode: 'insensitive' } },
        { gstNumber: { contains: search, mode: 'insensitive' } },
      ],
    }),
  }

  const [dealers, total] = await Promise.all([
    prisma.dealer.findMany({
      where, skip, take: Number(limit),
      include: { _count: { select: { stockIns: true, invoices: true } } },
      orderBy: { name: 'asc' },
    }),
    prisma.dealer.count({ where }),
  ])

  const dealerIds = dealers.map(d => d.id)

  const mainInvoiceCounts = await prisma.invoice.groupBy({
    by: ['dealerId'],
    where: { dealerId: { in: dealerIds } },
    _count: { id: true },
  })
  const mainInvoiceMap = Object.fromEntries(mainInvoiceCounts.map(r => [r.dealerId, r._count.id]))

  const invoicesWithStockOutCounts = await prisma.invoice.findMany({
    where: { dealerId: { in: dealerIds } },
    select: { dealerId: true, _count: { select: { stockOuts: true } } },
  })
  const invoiceStockOutMap = {}
  for (const inv of invoicesWithStockOutCounts) {
    invoiceStockOutMap[inv.dealerId] = (invoiceStockOutMap[inv.dealerId] || 0) + inv._count.stockOuts
  }

  // ✅ Sirf 2 source: (1) real StockIn — dealer ko diya gaya stock, (2) Invoice — actual sale
  const [dealerStockIns, dealerInvoiceStockOuts, dealerHistoricalIn] = await Promise.all([
    loadClassifiedDealerStockIns(prisma, { dealerId: { in: dealerIds } }),
    prisma.stockOut.findMany({
      where: { invoice: { dealerId: { in: dealerIds } } },
      select: { productId: true, productName: true, quantity: true, sellingPrice: true, invoice: { select: { dealerId: true, status: true } } },
    }),
    // ✅ Historical ab sirf type: IN — OUT concept hata diya gaya hai
    prisma.dealerHistoricalStock.findMany({
      where: { dealerId: { in: dealerIds }, type: 'IN' },
      select: { dealerId: true, productId: true, productName: true, quantity: true, purchasePrice: true, mrp: true, serialNumbers: true },
    }),
  ])

  const financeMap = {}
  const ensureFinance = (id) => {
    if (!financeMap[id]) financeMap[id] = { stockQty: 0, saleQty: 0, stockValueMrp: 0, cogs: 0, saleRevenue: 0 }
    return financeMap[id]
  }

  // ✅ NEW — dealer+product level weighted-average cost tracking (COGS fix)
 const productCostMap = {}
const costKey = (dealerId, productId, productName) => productId ? `${dealerId}::pid:${productId}` : `${dealerId}::name:${productName}`
const ensureProductCost = (key) => {
  if (!productCostMap[key]) productCostMap[key] = { qty: 0, cost: 0 }
  return productCostMap[key]
}

for (const si of dealerStockIns) {
  if (si.kind !== 'GIVEN') continue
  const f = ensureFinance(si.dealerId)
  f.stockQty += si.quantity
  f.stockValueMrp += (si.mrp || 0) * si.quantity
  const pc = ensureProductCost(costKey(si.dealerId, si.productId, null))
  pc.qty += si.quantity
  pc.cost += si.purchasePrice * si.quantity
}
for (const h of dealerHistoricalIn) {
  const f = ensureFinance(h.dealerId)
  const origQty = h.serialNumbers?.length || h.quantity
  f.stockQty += origQty
  f.stockValueMrp += (h.mrp || 0) * origQty
  const pc = ensureProductCost(costKey(h.dealerId, h.productId, h.productName)) // ✅ productName pass
  pc.qty += origQty
  pc.cost += (h.purchasePrice || 0) * origQty
}
for (const so of dealerInvoiceStockOuts) {
  const dId = so.invoice.dealerId
  if (!dId) continue
  const f = ensureFinance(dId)
  f.saleQty += so.quantity
  // DUE invoice: stock is out, but revenue/profit count only once it is marked PAID
  if (so.invoice.status && so.invoice.status !== 'PAID') continue
  f.saleRevenue += so.sellingPrice * so.quantity
  const pc = productCostMap[costKey(dId, so.productId, so.productName)] // ✅ productName fallback
  const avgCostPerUnit = pc && pc.qty > 0 ? pc.cost / pc.qty : 0
  f.cogs += avgCostPerUnit * so.quantity
}

  const dealersWithCount = dealers.map(d => {
    const fin = financeMap[d.id] || { stockQty: 0, saleQty: 0, stockValueMrp: 0, cogs: 0, saleRevenue: 0 }
    return {
      ...d,
      _count: {
        ...d._count,
        invoices: mainInvoiceMap[d.id] ?? 0,
        stockOuts: invoiceStockOutMap[d.id] ?? 0, // ✅ sirf invoice-based
      },
      stockIn: fin.stockQty,           // card: "Stock In"
      totalSale: fin.saleQty,          // card: "Sale" — invoice se
      stockValue: fin.stockValueMrp,   // card: "Stock Value" — MRP based
      allTimeProfit: Math.max(0, fin.saleRevenue - fin.cogs), // ✅ FIX: sirf sold units ka cost minus hota hai ab
    }
  })

  return {
    dealers: dealersWithCount,
    pagination: { total, page: Number(page), limit: Number(limit), pages: Math.ceil(total / limit) },
  }
}

// ─── BRANCH ISOLATION ────────────────────────────────────────────────────────
// A dealer belongs to one branch. Only SUPER_ADMIN may act on another branch's
// dealer. Dealers with no branch (legacy rows) stay reachable so existing data
// keeps working.
export const canAccessDealer = (user, dealer) =>
  user?.role === 'SUPER_ADMIN' || !dealer?.branchId || dealer.branchId === user?.branchId

export const assertDealerAccess = async (dealerId, user, db = prisma) => {
  const dealer = await db.dealer.findUnique({ where: { id: dealerId }, select: { id: true, branchId: true, isActive: true, name: true } })
  if (!dealer) throw { statusCode: 404, message: 'Dealer not found.' }
  if (!canAccessDealer(user, dealer)) throw { statusCode: 403, message: 'Access denied to this dealer.' }
  return dealer
}

// Stock given to / returned by a dealer moves in and out of a branch: a
// non-super-admin may only move stock of their own branch.
const assertStockBranch = (user, branchId) => {
  if (!branchId) throw { statusCode: 400, message: 'Branch is required.' }
  if (user && user.role !== 'SUPER_ADMIN' && user.branchId !== branchId) {
    throw { statusCode: 403, message: 'Access denied to this branch.' }
  }
}

export const getDealerById = async (id) => {
  const [dealer, mainInvoiceCount, invoiceStockOutCount] = await Promise.all([
    prisma.dealer.findUnique({
      where: { id },
      include: {
        stockIns: {
          take: 5, orderBy: { createdAt: 'desc' },
          include: {
            product: { select: { id: true, name: true, sku: true } },
            branch: { select: { id: true, name: true } },
          },
        },
        _count: { select: { stockIns: true, invoices: true } },
      },
    }),
    prisma.invoice.count({ where: { dealerId: id } }),
    prisma.stockOut.count({ where: { invoice: { dealerId: id } } }),
  ])
  if (!dealer) throw { statusCode: 404, message: 'Dealer not found.' }

  return {
    ...dealer,
    _count: {
      ...dealer._count,
      invoices: mainInvoiceCount,
      stockOuts: invoiceStockOutCount, // ✅ sirf invoice-based sale count
    },
  }
}

export const createDealer = async (data) => {
  const { branchId, ...rest } = data
  return prisma.dealer.create({
    data: { ...rest, ...(branchId && { branchId }) },
  })
}

export const updateDealer = async (id, data) => {
  const dealer = await prisma.dealer.findUnique({ where: { id } })
  if (!dealer) throw { statusCode: 404, message: 'Dealer not found.' }

  const { branchId, ...rest } = data
  if (branchId) {
    const branch = await prisma.branch.findUnique({ where: { id: branchId } })
    if (!branch) throw { statusCode: 400, message: 'Invalid branch selected.' }
    rest.branchId = branchId
  }

  return prisma.dealer.update({ where: { id }, data: rest })
}

export const deleteDealer = async (id) => {
  const dealer = await prisma.dealer.findUnique({ where: { id } })
  if (!dealer) throw { statusCode: 404, message: 'Dealer not found.' }

  // A dealer with any history is deactivated, never hard-deleted: deleting would
  // erase invoices, stock movements and serial history (financial records).
  const [stockIns, invoices, legacyInvoices, historical] = await Promise.all([
    prisma.stockIn.count({ where: { dealerId: id } }),
    prisma.invoice.count({ where: { dealerId: id } }),
    prisma.dealerInvoice.count({ where: { dealerId: id } }),
    prisma.dealerHistoricalStock.count({ where: { dealerId: id } }),
  ])
  if (stockIns + invoices + legacyInvoices + historical > 0) {
    await prisma.dealer.update({ where: { id }, data: { isActive: false } })
    return {
      message: 'Dealer has transaction history, so it was deactivated instead of deleted. All invoices and stock records are preserved.',
      deactivated: true,
    }
  }

  await prisma.dealer.delete({ where: { id } })
  return { message: 'Dealer deleted.', deactivated: false }
}

// ─── DEALER STOCK IN (Give Stock to Dealer) ──────────────────────────────────
// Ye sirf STOCK TRANSFER hai — koi sale/revenue nahi banti yahan.

export const createDealerStockIn = async (dealerId, data, createdBy, user = null) => {
  const {
    productId, branchId, quantity, costPrice,
    dealerPurchasePrice, mrp, lowStockThreshold,
    serialNumberIds, referenceNo, date, notes,
  } = data

  const dealer = await prisma.dealer.findUnique({ where: { id: dealerId } })
  if (!dealer) throw { statusCode: 404, message: 'Dealer not found.' }
  if (!dealer.isActive) throw { statusCode: 400, message: 'This dealer is deactivated. Stock cannot be given to it.' }
  if (user && !canAccessDealer(user, dealer)) throw { statusCode: 403, message: 'Access denied to this dealer.' }
  assertStockBranch(user, branchId)

  const product = await prisma.product.findUnique({ where: { id: productId } })
  if (!product) throw { statusCode: 404, message: 'Product not found.' }

  if (product.hasSerialNumbers) {
    if (!serialNumberIds?.length)
      throw { statusCode: 400, message: 'Serial numbers are required for this product.' }
    if (serialNumberIds.length !== Number(quantity))
      throw { statusCode: 400, message: `Select exactly ${quantity} serial number(s).` }
  }

  if (!Number.isInteger(Number(quantity)) || Number(quantity) <= 0)
    throw { statusCode: 400, message: 'Quantity must be a positive whole number.' }

  const result = await prisma.$transaction(async (tx) => {
    await lockKey(tx, `dealer:${dealerId}`)
    // Atomic: rejects if the branch does not have enough stock.
    await decrementBranchStock(tx, { productId, branchId, quantity: Number(quantity), label: product.name })

    const stockIn = await tx.stockIn.create({
      data: {
        productId, branchId,
        quantity: Number(quantity),
        purchasePrice: Number(costPrice),
        dealerPurchasePrice: Number(dealerPurchasePrice) || 0,
        mrp: Number(mrp) || 0,
        lowStockThreshold: lowStockThreshold != null ? Number(lowStockThreshold) : 10,
        dealerId,
        origin: 'DEALER_SUPPLY',
        sourceNote: notes || `Dealer supply: ${dealer.name}`,
        referenceNo,
        date: date ? new Date(date) : new Date(),
        createdBy,
      },
      include: {
        product: { select: { id: true, name: true, sku: true, hasSerialNumbers: true } },
        branch: { select: { id: true, name: true } },
      },
    })

    if (serialNumberIds?.length) {
      const res = await tx.serialNumber.updateMany({
        where: { id: { in: serialNumberIds }, status: 'AVAILABLE', branchId, productId },
        data: { status: 'TRANSFERRED', stockInId: stockIn.id, dealerBillingStatus: 'UNBILLED' },
      })
      if (res.count !== serialNumberIds.length)
        throw { statusCode: 400, message: 'Some serial numbers are not available.' }
    }

    return stockIn
  })
  notifyInventoryChanged({ branchId, dealerId, reason: 'dealer_supply' })

  return prisma.stockIn.findUnique({
    where: { id: result.id },
    include: {
      product: { select: { id: true, name: true, sku: true } },
      branch: { select: { id: true, name: true } },
      serialNumbers: { select: { id: true, serialNumber: true, status: true, dealerBillingStatus: true } },
    },
  })
}

export const getDealerStockInHistory = async (dealerId, { page = 1, limit = 20, startDate, endDate } = {}) => {
  const dealer = await prisma.dealer.findUnique({ where: { id: dealerId } })
  if (!dealer) throw { statusCode: 404, message: 'Dealer not found.' }

  const where = { dealerId }
  const histWhere = { dealerId, type: 'IN' }
  if (startDate || endDate) {
    where.date = {}
    histWhere.date = {}
    if (startDate) { where.date.gte = startOfDayFromInput(startDate); histWhere.date.gte = startOfDayFromInput(startDate) }
    if (endDate)   { where.date.lte = endOfDayFromInput(endDate);   histWhere.date.lte = endOfDayFromInput(endDate) }
  }

  const [realHistory, historicalIns, realTotal, histTotal] = await Promise.all([
    prisma.stockIn.findMany({
      where, include: {
        product: { select: { id: true, name: true, sku: true } },
        branch: { select: { id: true, name: true } },
        serialNumbers: { select: { id: true, serialNumber: true, status: true, dealerBillingStatus: true } },
      },
      orderBy: { date: 'desc' },
    }),
    prisma.dealerHistoricalStock.findMany({
      where: histWhere,
      include: { product: { select: { id: true, name: true, sku: true } } },
      orderBy: { date: 'desc' },
    }),
    prisma.stockIn.count({ where }),
    prisma.dealerHistoricalStock.count({ where: histWhere }),
  ])

  const normalizedHistorical = historicalIns.map(h => ({
    id: h.id,
    isHistorical: true,
    quantity: h.serialNumbers?.length || h.quantity,
    purchasePrice: h.purchasePrice,
    dealerPurchasePrice: h.dealerPurchasePrice,
    mrp: h.mrp || 0,
    lowStockThreshold: h.lowStockThreshold,
    sourceNote: h.notes || 'Manually added (Add Past Stock)',
    referenceNo: null,
    date: h.date,
    product: h.product || { id: null, name: h.productName, sku: null },
    branch: null,
    serialNumbers: (h.serialNumbers || []).map(sn => ({ serialNumber: sn })),
  }))

  const combined = [...realHistory, ...normalizedHistorical]
    .sort((a, b) => new Date(b.date) - new Date(a.date))

  const skip = (Number(page) - 1) * Number(limit)
  const history = combined.slice(skip, skip + Number(limit))
  const total = realTotal + histTotal

  const { monthStart, monthEnd } = istCalendar()

  // ✅ Sale ab sirf Invoice se
  const [allStockIns, allHistoricalIns, monthInvoiceStockOuts] = await Promise.all([
    loadClassifiedDealerStockIns(prisma, { dealerId }),
    prisma.dealerHistoricalStock.findMany({ where: { dealerId, type: 'IN' }, select: { quantity: true, mrp: true, serialNumbers: true, date: true } }),
    prisma.stockOut.findMany({ where: { invoice: { dealerId, status: 'PAID' }, date: { gte: monthStart, lte: monthEnd } }, select: { quantity: true, sellingPrice: true } }),
  ])

  const realStockIns = allStockIns.filter(si => si.kind === 'GIVEN')
  const kindById = new Map(allStockIns.map(si => [si.id, si.kind]))
  for (const h of history) if (!h.isHistorical) h.kind = kindById.get(h.id)

  const totalStockValue =
    realStockIns.reduce((sum, si) => sum + (si.mrp || 0) * si.quantity, 0) +
    allHistoricalIns.reduce((sum, h) => sum + (h.mrp || 0) * (h.serialNumbers?.length || h.quantity), 0)

  const totalSaleThisMonth = monthInvoiceStockOuts.reduce((sum, so) => sum + so.sellingPrice * so.quantity, 0)

  const unitsGivenThisMonth =
    realStockIns.filter(si => new Date(si.date) >= monthStart && new Date(si.date) <= monthEnd)
      .reduce((sum, si) => sum + si.quantity, 0) +
    allHistoricalIns.filter(h => new Date(h.date) >= monthStart && new Date(h.date) <= monthEnd)
      .reduce((sum, h) => sum + (h.serialNumbers?.length || h.quantity), 0)

  return {
    history,
    totalStockValue,
    totalSaleThisMonth,
    unitsGivenThisMonth,
    totalQuantity: combined.reduce((sum, s) => sum + (s.quantity || (s.serialNumbers?.length ?? 0)), 0),
    totalTransactions: total,
    pagination: { total, page: Number(page), limit: Number(limit), pages: Math.ceil(total / Number(limit)) },
  }
}

// ─── DEALER STOCK SUMMARY ─────────────────────────────────────────────────────

export const getDealerStockSummary = async (dealerId) => {
  const { monthStart, monthEnd, yearStart } = istCalendar()

  const [stockIns, historicalRecords, invoiceStockOuts, dealerInvoices] = await Promise.all([
    loadClassifiedDealerStockIns(prisma, { dealerId }, { product: { select: { id: true, name: true, sku: true, hasSerialNumbers: true } } }),
    // ✅ sirf type: IN
    prisma.dealerHistoricalStock.findMany({
      where: { dealerId, type: 'IN' },
      include: { product: { select: { id: true, name: true, sku: true, hasSerialNumbers: true } } },
    }),
    // ✅ Sale — sirf Invoice se
    prisma.stockOut.findMany({
      where: { invoice: { dealerId } },
      select: {
        productId: true, productName: true, quantity: true, sellingPrice: true, date: true,
        product: { select: { id: true, name: true, sku: true, hasSerialNumbers: true } },
        invoice: { select: { status: true } },
      },
    }),
    prisma.invoice.findMany({ where: { dealerId, status: 'PAID' }, select: { totalAmount: true } }),
  ])

  const map = new Map()
  const getKey = (productId, productName) => productId ? `pid:${productId}` : `name:${productName}`
  const ensureEntry = (key, product, productName) => {
    if (!map.has(key)) {
      map.set(key, {
        product: product || { id: null, name: productName, sku: null, hasSerialNumbers: false },
        given: 0, sold: 0, salesReturn: 0, soldInMonth: 0,
        historicalIn: 0,
        isHistoricalOnly: !product,
      })
    }
  }

  for (const si of stockIns) {
    if (si.kind === 'SUPPLIER') continue // bought FROM the dealer → branch stock, not dealer inventory
    const key = getKey(si.productId, si.product?.name)
    ensureEntry(key, si.product, si.product?.name)
    const entry = map.get(key)
    if (si.kind === 'RETURN') entry.salesReturn += si.quantity
    else if (si.kind === 'GIVEN') entry.given += si.quantity
  }

  for (const h of historicalRecords) {
    const key = getKey(h.productId, h.productName)
    ensureEntry(key, h.product || null, h.productName)
    map.get(key).historicalIn += histOriginalQty(h)
    if (!h.productId) map.get(key).manualUsed = (map.get(key).manualUsed || 0) + histUsedQty(h)
  }

  for (const so of invoiceStockOuts) {
    const productName = so.product?.name ?? so.productName
    const key = getKey(so.productId, productName)
    ensureEntry(key, so.product, productName)
    const entry = map.get(key)
    entry.sold += so.quantity
    if (so.date && new Date(so.date) >= monthStart && new Date(so.date) <= monthEnd) {
      entry.soldInMonth += so.quantity
    }
  }

  const summary = Array.from(map.values()).map((entry) => {
    // Manual (free-text) products: consumption is tracked on the historical record itself.
    const currentStock = entry.isHistoricalOnly && entry.product?.id == null
      ? entry.historicalIn - (entry.manualUsed || 0)
      : (entry.given + entry.historicalIn) - entry.sold - entry.salesReturn
    const totalStock = entry.given + entry.historicalIn
    const percentSold = totalStock > 0 ? Math.round((entry.sold / totalStock) * 100) : 0

    return {
      ...entry,
      currentStock,
      totalStock,
      totalSoldQty: entry.sold,
      totalPending: currentStock,
      percentSold,
      percentPending: 100 - percentSold,
    }
  })

  const monthlySaleAmount = invoiceStockOuts
    .filter(so => (so.invoice?.status ?? 'PAID') === 'PAID')
    .filter(so => so.date && new Date(so.date) >= monthStart && new Date(so.date) <= monthEnd)
    .reduce((sum, so) => sum + (so.sellingPrice || 0) * so.quantity, 0)

  const totalSaleThisYear = invoiceStockOuts
    .filter(so => so.date && new Date(so.date) >= yearStart)
    .reduce((s, so) => s + so.quantity, 0)

  const averageOrderValue = dealerInvoices.length
    ? dealerInvoices.reduce((s, i) => s + i.totalAmount, 0) / dealerInvoices.length
    : 0

  return { summary, monthlySaleAmount, totalSaleThisYear, averageOrderValue }
}

// ─── GET DEALER SERIALS ───────────────────────────────────────────────────────

export const getDealerSerials = async (dealerId, productId, branchId, productName) => {
  if (!productId) {
    if (!productName) return []

    const historicalStringRecords = await prisma.dealerHistoricalStock.findMany({
      where: { dealerId, productId: null, productName, type: 'IN', serialNumbers: { isEmpty: false } },
      select: { id: true, serialNumbers: true, usedSerialNumbers: true },
    })

    const manualSerials = []
    for (const hist of historicalStringRecords) {
      const usedSet = new Set(hist.usedSerialNumbers || [])
      for (const sn of hist.serialNumbers) {
        if (!usedSet.has(sn)) {
          manualSerials.push({
            id: `hist_${hist.id}_${sn}`,
            serialNumber: sn,
            status: 'DEALER_HISTORICAL',
            dealerBillingStatus: null,
            historicalStockId: hist.id,
            isManual: true,
          })
        }
      }
    }
    return manualSerials
  }

  const stockInWhere = { dealerId, productId }
  if (branchId) stockInWhere.branchId = branchId

  const stockIns = await prisma.stockIn.findMany({ where: stockInWhere, select: { id: true } })
  const stockInIds = stockIns.map(s => s.id)

  const [transferredSerials, historicalSerialRecords] = await Promise.all([
    stockInIds.length
      ? prisma.serialNumber.findMany({
          where: { stockInId: { in: stockInIds }, status: 'TRANSFERRED', productId },
          select: { id: true, serialNumber: true, status: true, dealerBillingStatus: true, historicalStockId: true },
          orderBy: { serialNumber: 'asc' },
        })
      : [],
    prisma.serialNumber.findMany({
      where: { productId, status: 'DEALER_HISTORICAL', historicalStock: { dealerId } },
      select: { id: true, serialNumber: true, status: true, dealerBillingStatus: true, historicalStockId: true },
      orderBy: { serialNumber: 'asc' },
    }),
  ])

  return [...transferredSerials, ...historicalSerialRecords]
}

// ─── GET DEALER UNBILLED STOCK (invoice generation ke liye) ─────────────────

export const getDealerUnbilledStock = async (dealerId) => {
  const dealer = await prisma.dealer.findUnique({ where: { id: dealerId } })
  if (!dealer) throw { statusCode: 404, message: 'Dealer not found.' }

  const stockIns = await prisma.stockIn.findMany({
    where: { dealerId },
    select: { id: true, productId: true, branchId: true },
  })
  const stockInIds = stockIns.map(s => s.id)

  const unbilledSerials = stockInIds.length
    ? await prisma.serialNumber.findMany({
        where: {
          stockInId: { in: stockInIds },
          status: 'TRANSFERRED',
          OR: [{ dealerBillingStatus: 'UNBILLED' }, { dealerBillingStatus: null }],
        },
        include: { product: { select: { id: true, name: true, sku: true, sellingPrice: true, gstRate: true, hasSerialNumbers: true } } },
        orderBy: { serialNumber: 'asc' },
      })
    : []

  const historicalLinkedSerials = await prisma.serialNumber.findMany({
    where: { status: 'DEALER_HISTORICAL', dealerBillingStatus: 'UNBILLED', historicalStock: { dealerId } },
    include: { product: { select: { id: true, name: true, sku: true, sellingPrice: true, gstRate: true, hasSerialNumbers: true } } },
    orderBy: { serialNumber: 'asc' },
  })

  // ✅ Manual/free-text products — ab sirf type: IN, balance = totalIn - usedSerialNumbers (serial wale)
  //    ya totalIn - invoice-consumed qty (non-serial wale — neeche note dekho)
  const manualHistoricals = await prisma.dealerHistoricalStock.findMany({
    where: { dealerId, productId: null, type: 'IN' },
    select: {
      id: true, productName: true, serialNumbers: true, usedSerialNumbers: true,
      purchasePrice: true, salePrice: true, quantity: true,
       usedQuantity: true, 
    },
  })

  const productMap = new Map()
  for (const serial of unbilledSerials) {
    const pid = serial.productId
    if (!productMap.has(pid)) {
      productMap.set(pid, {
        type: 'inventory', productId: pid, productName: serial.product.name, sku: serial.product.sku,
        sellingPrice: serial.product.sellingPrice, gstRate: serial.product.gstRate,
        hasSerialNumbers: serial.product.hasSerialNumbers, serials: [],
      })
    }
    productMap.get(pid).serials.push({ id: serial.id, serialNumber: serial.serialNumber, type: 'transferred' })
  }

  for (const serial of historicalLinkedSerials) {
    const pid = serial.productId
    const key = `hist_linked_${pid}`
    if (!productMap.has(key)) {
      productMap.set(key, {
        type: 'historical_linked', productId: pid, productName: serial.product.name, sku: serial.product.sku,
        sellingPrice: serial.product.sellingPrice, gstRate: serial.product.gstRate,
        hasSerialNumbers: true, serials: [],
      })
    }
    productMap.get(key).serials.push({
      id: serial.id, serialNumber: serial.serialNumber, type: 'dealer_historical', historicalStockId: serial.historicalStockId,
    })
  }

  const manualProductMap = new Map()
  for (const hist of manualHistoricals) {
    const pName = hist.productName
    if (!manualProductMap.has(pName)) {
      manualProductMap.set(pName, {
        type: 'manual', productId: null, productName: pName, sku: null,
        sellingPrice: hist.salePrice || 0, gstRate: 0, hasSerialNumbers: false,
        totalIn: 0, serials: [],
      })
    }
    const entry = manualProductMap.get(pName)
    entry.totalIn += hist.quantity
    entry.totalUsed = (entry.totalUsed || 0) + (hist.usedQuantity || 0) 

    const usedSet = new Set(hist.usedSerialNumbers || [])
    for (const sn of hist.serialNumbers) {
      if (!usedSet.has(sn)) {
        entry.serials.push({ id: `hist_${hist.id}_${sn}`, serialNumber: sn, type: 'manual' })
        entry.hasSerialNumbers = true
      }
    }
  }

  const inventoryProducts = Array.from(productMap.values()).map(p => ({ ...p, quantity: p.serials.length || 0 }))
  const manualProducts = Array.from(manualProductMap.values())
    .filter(p => (p.hasSerialNumbers ? p.serials.length > 0 : p.totalIn > 0))
    .map(p => {
      const { totalIn, ...rest } = p
      return { ...rest, quantity: p.hasSerialNumbers ? p.serials.length :  (p.totalIn - (p.totalUsed || 0))}
    })

  return { dealer, products: [...inventoryProducts, ...manualProducts] }
}

// ─── DEALER INVOICES (old DealerInvoice model — backward compat) ─────────────

const generateDealerInvoiceNumber = async () => {
  const datePart = new Date().toISOString().slice(0, 10).replace(/-/g, '')
  const count = await prisma.dealerInvoice.count()
  return `DINV-${datePart}-${String(count + 1).padStart(4, '0')}`
}

export const createDealerInvoice = async (dealerId, { items, notes, date }) => {
  const dealer = await prisma.dealer.findUnique({ where: { id: dealerId } })
  if (!dealer) throw { statusCode: 404, message: 'Dealer not found.' }
  if (!items?.length) throw { statusCode: 400, message: 'Invoice must have at least one item.' }

  const products = await prisma.product.findMany({
    where: { id: { in: items.map(i => i.productId) } },
    select: { id: true, name: true, sku: true },
  })
  const productMap = Object.fromEntries(products.map(p => [p.id, p]))

  const enrichedItems = items.map(item => {
    const product = productMap[item.productId]
    if (!product) throw { statusCode: 404, message: `Product not found: ${item.productId}` }
    return { productId: item.productId, productName: product.name, sku: product.sku, quantity: item.quantity, salePrice: item.salePrice, total: item.quantity * item.salePrice }
  })

  return prisma.dealerInvoice.create({
    data: {
      invoiceNumber: await generateDealerInvoiceNumber(),
      dealerId, items: enrichedItems,
      totalAmount: enrichedItems.reduce((s, i) => s + i.total, 0),
      notes,
      date: date ? new Date(date) : new Date(),
    },
    include: { dealer: { select: { id: true, name: true, phone: true, email: true, address: true, city: true, state: true, gstNumber: true } } },
  })
}

export const getDealerInvoices = async (dealerId, { page = 1, limit = 20, startDate, endDate } = {}) => {
  const dealer = await prisma.dealer.findUnique({ where: { id: dealerId } })
  if (!dealer) throw { statusCode: 404, message: 'Dealer not found.' }

  const where = { dealerId }
  if (startDate || endDate) {
    where.date = {}
    if (startDate) where.date.gte = startOfDayFromInput(startDate)
    if (endDate) where.date.lte = endOfDayFromInput(endDate)
  }

  const skip = (Number(page) - 1) * Number(limit)
  const [invoices, total] = await Promise.all([
    prisma.dealerInvoice.findMany({ where, skip, take: Number(limit), orderBy: { date: 'desc' } }),
    prisma.dealerInvoice.count({ where }),
  ])

  return {
    invoices,
    totalAmount: invoices.reduce((s, i) => s + i.totalAmount, 0),
    pagination: { total, page: Number(page), limit: Number(limit), pages: Math.ceil(total / Number(limit)) },
  }
}

export const getDealerInvoiceById = async (dealerId, invoiceId) => {
  const invoice = await prisma.dealerInvoice.findFirst({
    where: { id: invoiceId, dealerId },
    include: { dealer: { select: { id: true, name: true, phone: true, email: true, address: true, city: true, state: true, gstNumber: true } } },
  })
  if (!invoice) throw { statusCode: 404, message: 'Invoice not found.' }
  return invoice
}

// ─── MAIN INVOICES LINKED TO DEALER ───────────────────────────────────────────

export const getDealerMainInvoices = async (dealerId, { page = 1, limit = 20, startDate, endDate, status } = {}) => {
  const dealer = await prisma.dealer.findUnique({ where: { id: dealerId } })
  if (!dealer) throw { statusCode: 404, message: 'Dealer not found.' }

  const where = { dealerId }
  const st = String(status ?? '').toUpperCase()
  if (['PAID', 'DUE', 'DRAFT'].includes(st)) where.status = st
  if (startDate || endDate) {
    where.date = {}
    if (startDate) where.date.gte = startOfDayFromInput(startDate)
    if (endDate) where.date.lte = endOfDayFromInput(endDate)
  }

  const skip = (Number(page) - 1) * Number(limit)
  const [invoices, total] = await Promise.all([
    prisma.invoice.findMany({
      where, skip, take: Number(limit),
      include: {
        stockOuts: {
          select: {
            id: true, quantity: true, sellingPrice: true, productName: true,
            product: { select: { name: true } },
            serialNumbers: { select: { id: true, serialNumber: true } },
          },
        },
      },
      orderBy: { date: 'desc' },
    }),
    prisma.invoice.count({ where }),
  ])

  return {
    invoices,
    totalAmount: invoices.reduce((s, i) => s + i.totalAmount, 0),
    pagination: { total, page: Number(page), limit: Number(limit), pages: Math.ceil(total / Number(limit)) },
  }
}

// ─── SALES RETURN (dealer se product wapas — StockIn origin SALES_RETURN) ────

export const createDealerSalesReturn = async (dealerId, data, createdBy, user = null) => {
  const { productId, branchId, quantity, serialNumberIds, notes, date } = data

  const dealer = await prisma.dealer.findUnique({ where: { id: dealerId } })
  if (!dealer) throw { statusCode: 404, message: 'Dealer not found.' }
  if (user && !canAccessDealer(user, dealer)) throw { statusCode: 403, message: 'Access denied to this dealer.' }
  assertStockBranch(user, branchId)

  const product = await prisma.product.findUnique({ where: { id: productId } })
  if (!product) throw { statusCode: 404, message: 'Product not found.' }

  if (product.hasSerialNumbers) {
    if (!serialNumberIds?.length)
      throw { statusCode: 400, message: 'Serial numbers are required for this product.' }
    if (serialNumberIds.length !== Number(quantity))
      throw { statusCode: 400, message: `Select exactly ${quantity} serial number(s).` }
  }

  if (!Number.isInteger(Number(quantity)) || Number(quantity) <= 0)
    throw { statusCode: 400, message: 'Quantity must be a positive whole number.' }

  let stockInId
  await prisma.$transaction(async (tx) => {
    await lockKey(tx, `dealer:${dealerId}`)

    // Same balance definition as every dealer screen (see dealerInventory.js).
    const { balance } = await getDealerProductBalance(tx, dealerId, productId)
    if (Number(quantity) > balance)
      throw { statusCode: 400, message: `Dealer balance insufficient for return. Current balance: ${Math.max(0, balance)}` }

    const stockIn = await tx.stockIn.create({
      data: {
        productId, branchId,
        quantity: Number(quantity),
        purchasePrice: 0,
        dealerId,
        sourceNote: `SALES RETURN: ${dealer.name}${notes ? ' — ' + notes : ''}`,
        origin: 'SALES_RETURN',
        date: date ? new Date(date) : new Date(),
        createdBy,
      },
    })
    stockInId = stockIn.id

    if (product.hasSerialNumbers && serialNumberIds?.length) {
      const dealerStockInIds = await tx.stockIn.findMany({ where: { dealerId, productId }, select: { id: true } })
      const res = await tx.serialNumber.updateMany({
        where: {
          id: { in: serialNumberIds }, status: 'TRANSFERRED', productId,
          stockInId: { in: dealerStockInIds.map(s => s.id) },
          OR: [{ dealerBillingStatus: 'UNBILLED' }, { dealerBillingStatus: null }],
        },
        data: { status: 'AVAILABLE', dealerBillingStatus: null, dealerInvoiceId: null, stockInId: stockIn.id, branchId },
      })
      if (res.count !== serialNumberIds.length)
        throw { statusCode: 400, message: 'Some serial numbers are not valid / not with this dealer.' }
    }

    await incrementBranchStock(tx, { productId, branchId, quantity: Number(quantity) })
  }, { timeout: 15000 })

  notifyInventoryChanged({ branchId, dealerId, reason: 'sales_return' })

  return prisma.stockIn.findUnique({
    where: { id: stockInId },
    include: {
      product: { select: { id: true, name: true, sku: true } },
      branch: { select: { id: true, name: true } },
      serialNumbers: { select: { id: true, serialNumber: true, status: true } },
    },
  })
}

// ─── DEALERS OVERVIEW STATS ───────────────────────────────────────────────────

export const getDealersOverviewStats = async (branchId) => {
  const { monthStart, monthEnd } = istCalendar()
  const inMonth = (d) => d && new Date(d) >= monthStart && new Date(d) <= monthEnd

  const dealerCond = { isActive: true, ...(branchId && { branchId }) }

  // Single source of truth for dealer inventory (same as invoice validation).
  const { balances, stockIns, hist, stockOuts } = await getDealerBalances(prisma, dealerCond)

  // ── Revenue — PAID invoices only (a DUE invoice moved stock but is not income yet) ──
  const paidStockOuts = stockOuts.filter(so => (so.invoice?.status ?? 'PAID') === 'PAID')
  const totalWholesaleRevenue = paidStockOuts.reduce((sum, so) => sum + so.sellingPrice * so.quantity, 0)
  const totalSaleThisMonth = paidStockOuts.filter(so => inMonth(so.date)).reduce((sum, so) => sum + so.sellingPrice * so.quantity, 0)

  // ── COGS — weighted-average cost of units actually given to the dealer ──
  const productCostMap = new Map()
  const addCost = (dealerId, productId, qty, cost) => {
    if (!productId) return
    const key = `${dealerId}::${productId}`
    const pc = productCostMap.get(key) || { qty: 0, cost: 0 }
    pc.qty += qty
    pc.cost += cost
    productCostMap.set(key, pc)
  }
  for (const si of stockIns) if (si.kind === 'GIVEN') addCost(si.dealerId, si.productId, si.quantity, si.purchasePrice * si.quantity)
  for (const h of hist) {
    const qty = histOriginalQty(h)
    addCost(h.dealerId, h.productId, qty, (h.purchasePrice || 0) * qty)
  }
  let totalCOGS = 0
  for (const so of paidStockOuts) {
    const dId = so.invoice?.dealerId
    if (!dId || !so.productId) continue
    const pc = productCostMap.get(`${dId}::${so.productId}`)
    totalCOGS += (pc && pc.qty > 0 ? pc.cost / pc.qty : 0) * so.quantity
  }
  const allProfit = Math.max(0, totalWholesaleRevenue - totalCOGS)

  // ── Products in hand / low stock ──
  let productsInHand = 0
  let lowStockItems = 0
  for (const e of balances.values()) {
    if (e.balance > 0) {
      productsInHand += e.balance
      if (e.balance <= (e.threshold ?? 10)) lowStockItems++
    }
  }

  // ── Total due: unpaid (DUE) invoices of every dealer in scope, new dealers included ──
  const dueAgg = await prisma.invoice.aggregate({
    where: { status: 'DUE', dealerId: { not: null }, ...(branchId && { dealer: { branchId } }) },
    _sum: { totalAmount: true },
    _count: { id: true },
  })
  const totalDueAmount = dueAgg._sum.totalAmount ?? 0
  const dueInvoiceCount = dueAgg._count.id ?? 0

  return { totalWholesaleRevenue, totalSaleThisMonth, allProfit, productsInHand, lowStockItems, totalDueAmount, dueInvoiceCount }
}

// ─── DEALER HISTORICAL STOCK (Add Past Stock) — ab SIRF type: IN allowed ─────

const normaliseSerialList = (list) => {
  const out = (list || []).map(s => String(s).trim().toUpperCase()).filter(Boolean)
  const dup = out.find((s, i) => out.indexOf(s) !== i)
  if (dup) throw { statusCode: 400, message: `Serial number "${dup}" is entered more than once.` }
  return out
}

/**
 * Link past-stock serials of a real product to a historical record.
 * A serial that already exists and is still AVAILABLE in a branch is the same
 * physical unit: it moves to the dealer and leaves branch stock (otherwise it
 * keeps showing as available on "All Products" even after the dealer bills it).
 * A serial that is sold / with a dealer / damaged is rejected instead of being
 * silently skipped. Unknown serials are created as before.
 */
async function attachHistoricalSerials(tx, { serials, productId, branchId, historicalStockId }) {
  if (!serials.length || !productId) return
  const existing = await tx.serialNumber.findMany({
    where: { productId, OR: serials.map(sn => ({ serialNumber: { equals: sn, mode: 'insensitive' } })) },
    select: { id: true, serialNumber: true, status: true, branchId: true, historicalStockId: true },
  })
  const byNo = new Map(existing.map(s => [s.serialNumber.trim().toUpperCase(), s]))

  const toCreate = []
  for (const sn of serials) {
    const row = byNo.get(sn)
    if (!row) { toCreate.push(sn); continue }
    if (row.status === 'DEALER_HISTORICAL' && row.historicalStockId === historicalStockId) continue // already linked here
    if (row.status !== 'AVAILABLE') {
      const why = { SOLD: 'already sold', TRANSFERRED: 'already given to a dealer', DEALER_HISTORICAL: 'already in a dealer\'s past stock', DAMAGED: 'marked damaged' }[row.status] || row.status
      throw { statusCode: 400, message: `Serial ${sn} is ${why}.` }
    }
    const res = await tx.serialNumber.updateMany({
      where: { id: row.id, status: 'AVAILABLE' },
      data: { status: 'DEALER_HISTORICAL', historicalStockId, dealerBillingStatus: 'UNBILLED' },
    })
    if (res.count !== 1) throw { statusCode: 409, message: `Serial ${sn} changed meanwhile. Reload and try again.` }
    await decrementBranchStock(tx, { productId, branchId: row.branchId, quantity: 1, label: sn })
  }

  if (toCreate.length && branchId) {
    // a new serial must not already exist under another product name
    const elsewhere = await findExistingSerials(tx, toCreate)
    if (elsewhere.length) throw { statusCode: 400, message: `Serial number already in the system: ${elsewhere.join(', ')}` }
    await tx.serialNumber.createMany({
      data: toCreate.map(sn => ({
        serialNumber: sn, productId, branchId,
        status: 'DEALER_HISTORICAL', historicalStockId, dealerBillingStatus: 'UNBILLED',
      })),
    })
  }
}

/**
 * Inverse of attachHistoricalSerials for serials leaving a historical record
 * (record deleted / serial removed). Units that came from branch stock go back
 * to the branch; serial rows that only existed for the past-stock entry are deleted.
 */
async function detachHistoricalSerials(tx, { historicalStockId, histCreatedAt, serialNumbers = null }) {
  const rows = await tx.serialNumber.findMany({
    where: {
      historicalStockId, status: 'DEALER_HISTORICAL',
      ...(serialNumbers && { serialNumber: { in: serialNumbers } }),
    },
    select: { id: true, productId: true, branchId: true, stockInId: true, createdAt: true },
  })
  const fromBranch = rows.filter(r => r.stockInId || r.createdAt < histCreatedAt)
  const pastOnly = rows.filter(r => !fromBranch.includes(r))

  if (fromBranch.length) {
    await tx.serialNumber.updateMany({
      where: { id: { in: fromBranch.map(r => r.id) }, status: 'DEALER_HISTORICAL' },
      data: { status: 'AVAILABLE', historicalStockId: null, dealerBillingStatus: null },
    })
    for (const r of fromBranch) await incrementBranchStock(tx, { productId: r.productId, branchId: r.branchId, quantity: 1 })
  }
  if (pastOnly.length) await tx.serialNumber.deleteMany({ where: { id: { in: pastOnly.map(r => r.id) } } })
}

export const addDealerHistoricalStock = async (dealerId, data) => {
  const {
    productId, productName, serialNumbers, type, quantity,
    purchasePrice, dealerPurchasePrice, mrp, lowStockThreshold,
    date, notes,
  } = data

  // ✅ "Record Sale" concept hat gaya — Add Past Stock sirf IN allow karega
  if (type !== 'IN') {
    throw { statusCode: 400, message: 'Only stock-in (past supply) entries are allowed here. Record sales through Invoice.' }
  }

  const dealer = await prisma.dealer.findUnique({ where: { id: dealerId } })
  if (!dealer) throw { statusCode: 404, message: 'Dealer not found.' }

  if (productId) {
    const product = await prisma.product.findUnique({ where: { id: productId } })
    if (!product) throw { statusCode: 404, message: 'Product not found.' }
  }

  const branch = await prisma.branch.findFirst({
    where: productId ? { productStocks: { some: { productId } } } : {},
    select: { id: true },
  })
  const branchId = dealer.branchId || branch?.id
  const cleanSerials = normaliseSerialList(serialNumbers)

  const record = await prisma.$transaction(async (tx) => {
    if (cleanSerials.length && productId) await lockKey(tx, `dealer:${dealerId}`)
    const hist = await tx.dealerHistoricalStock.create({
      data: {
        dealerId,
        productId: productId || null,
        productName,
        serialNumbers: cleanSerials,
        type: 'IN',
        quantity: Number(quantity),
        purchasePrice: Number(purchasePrice) || 0,
        dealerPurchasePrice: Number(dealerPurchasePrice) || 0,
        mrp: Number(mrp) || 0,
        salePrice: 0,
        lowStockThreshold: lowStockThreshold != null ? Number(lowStockThreshold) : 10,
        date: date ? new Date(date) : new Date(),
        notes: notes || null,
      },
    })

    if (cleanSerials.length && productId) {
      await attachHistoricalSerials(tx, { serials: cleanSerials, productId, branchId, historicalStockId: hist.id })
    }

    return hist
  })
  notifyInventoryChanged({ branchId, dealerId, reason: 'dealer_history_added' })

  return prisma.dealerHistoricalStock.findUnique({
    where: { id: record.id },
    include: {
      dealer: { select: { id: true, name: true } },
      product: { select: { id: true, name: true, sku: true } },
      serialNumberRecords: { select: { id: true, serialNumber: true, status: true } },
    },
  })
}

export const getDealerHistoricalStock = async (dealerId, { page = 1, limit = 20 } = {}) => {
  const dealer = await prisma.dealer.findUnique({ where: { id: dealerId } })
  if (!dealer) throw { statusCode: 404, message: 'Dealer not found.' }

  // ✅ type filter hata diya — ab sirf IN records exist karenge
  const where = { dealerId, type: 'IN' }

  const skip = (Number(page) - 1) * Number(limit)
  const [records, total] = await Promise.all([
    prisma.dealerHistoricalStock.findMany({
      where, skip, take: Number(limit),
      include: { product: { select: { id: true, name: true, sku: true } } },
      orderBy: { date: 'desc' },
    }),
    prisma.dealerHistoricalStock.count({ where }),
  ])

  return { records, pagination: { total, page: Number(page), limit: Number(limit), pages: Math.ceil(total / Number(limit)) } }
}

export const deleteDealerHistoricalStock = async (dealerId, recordId) => {
  const record = await prisma.dealerHistoricalStock.findFirst({ where: { id: recordId, dealerId } })
  if (!record) throw { statusCode: 404, message: 'Record not found.' }

  const billedSerials = await prisma.serialNumber.count({
    where: { historicalStockId: recordId, OR: [{ status: 'SOLD' }, { dealerBillingStatus: 'BILLED' }] },
  })
  if ((record.usedQuantity || 0) > 0 || (record.usedSerialNumbers?.length || 0) > 0 || billedSerials > 0) {
    throw { statusCode: 400, message: 'Cannot delete: units from this record are already on invoices. Edit the quantity instead.' }
  }

  await prisma.$transaction(async (tx) => {
    await lockKey(tx, `dealer:${dealerId}`)
    await detachHistoricalSerials(tx, { historicalStockId: recordId, histCreatedAt: record.createdAt })
    await tx.dealerHistoricalStock.delete({ where: { id: recordId } })
  })
  notifyInventoryChanged({ branchId: (await prisma.dealer.findUnique({ where: { id: dealerId }, select: { branchId: true } }))?.branchId, dealerId, reason: 'dealer_history_deleted' })
}

// ─── GET DEALER ASSIGNED PRODUCTS (ALL — billed + unbilled) ──────────────────

export const getDealerAssignedProducts = async (dealerId) => {
  const dealer = await prisma.dealer.findUnique({ where: { id: dealerId } })
  if (!dealer) throw { statusCode: 404, message: 'Dealer not found.' }

  // Balances come from the shared definition, so the picker always agrees with
  // the dashboard and with invoice validation.
  const { balances, stockIns, hist } = await getDealerBalances(prisma, { id: dealerId })
  const givenIds = stockIns.filter(si => si.kind === 'GIVEN').map(si => si.id)
  const productIds = [...new Set([
    ...stockIns.filter(si => si.kind === 'GIVEN').map(si => si.productId),
    ...hist.filter(h => h.productId).map(h => h.productId),
  ])]

  const [products, givenSerials, historicalLinkedSerials] = await Promise.all([
    productIds.length
      ? prisma.product.findMany({
          where: { id: { in: productIds } },
          select: { id: true, name: true, sku: true, sellingPrice: true, gstRate: true, mrp: true, hasSerialNumbers: true },
        })
      : [],
    // Serials still linked to a "given" record. Returned serials were re-linked to
    // the return record (and are AVAILABLE in the branch), so they drop out here.
    givenIds.length
      ? prisma.serialNumber.findMany({
          where: { stockInId: { in: givenIds }, status: { in: ['TRANSFERRED', 'SOLD'] } },
          select: { id: true, serialNumber: true, status: true, dealerBillingStatus: true, productId: true },
          orderBy: { serialNumber: 'asc' },
        })
      : [],
    prisma.serialNumber.findMany({
      where: { historicalStock: { dealerId } },
      select: { id: true, serialNumber: true, status: true, dealerBillingStatus: true, productId: true, historicalStockId: true },
      orderBy: { serialNumber: 'asc' },
    }),
  ])
  const productMap = Object.fromEntries(products.map(p => [p.id, p]))

  const inventoryMap = new Map()
  const ensureInventory = (key, p, type) => {
    if (!inventoryMap.has(key)) {
      inventoryMap.set(key, {
        type, productId: p.id, productName: p.name, sku: p.sku,
        sellingPrice: p.sellingPrice, gstRate: p.gstRate, mrp: p.mrp, hasSerialNumbers: p.hasSerialNumbers, serials: [],
      })
    }
    return inventoryMap.get(key)
  }
  for (const pid of productIds) if (productMap[pid]) ensureInventory(pid, productMap[pid], 'inventory')

  for (const s of givenSerials) {
    const p = productMap[s.productId]
    if (!p) continue
    ensureInventory(s.productId, p, 'inventory').serials.push({
      id: s.id, serialNumber: s.serialNumber, type: 'transferred',
      billed: s.status === 'SOLD' || s.dealerBillingStatus === 'BILLED',
    })
  }
  for (const s of historicalLinkedSerials) {
    const p = productMap[s.productId]
    if (!p) continue
    const entry = ensureInventory(`hist_${s.productId}`, { ...p, hasSerialNumbers: true }, 'historical_linked')
    entry.serials.push({
      id: s.id, serialNumber: s.serialNumber, type: 'dealer_historical',
      historicalStockId: s.historicalStockId, billed: s.status === 'SOLD' || s.dealerBillingStatus === 'BILLED',
    })
  }

  const inventoryProducts = Array.from(inventoryMap.values()).map(p => {
    const unbilledSerials = p.serials.filter(s => !s.billed).length
    const balance = Math.max(0, balances.get(`${dealerId}::pid:${p.productId}`)?.balance ?? 0)
    const usesSerials = p.serials.length > 0
    return {
      ...p,
      // Without dealer serials (e.g. legacy non-serial supply) the row is sold by quantity.
      hasSerialNumbers: usesSerials,
      // Serial products: what can be selected. Others: dealer balance.
      quantity: p.type === 'historical_linked' || usesSerials ? unbilledSerials : balance,
    }
  })

  // Manual (free-text) products from Add Past Stock
  const manualMap = new Map()
  for (const r of hist.filter(h => !h.productId)) {
    if (!manualMap.has(r.productName)) {
      manualMap.set(r.productName, {
        type: 'manual', productId: null, productName: r.productName, sku: null,
        sellingPrice: r.salePrice || 0, gstRate: 0, hasSerialNumbers: false, serials: [], quantity: 0,
      })
    }
    const entry = manualMap.get(r.productName)
    const usedSet = new Set(r.usedSerialNumbers || [])
    if (r.serialNumbers?.length) {
      entry.hasSerialNumbers = true
      for (const sn of r.serialNumbers) {
        // historical record id is needed by the invoice (hist_<id>_<sn>)
        entry.serials.push({ id: `hist_${r.id}_${sn}`, serialNumber: sn, type: 'manual', billed: usedSet.has(sn) })
      }
    }
    entry.quantity += histOriginalQty(r) - histUsedQty(r)
  }

  return { dealer, products: [...inventoryProducts, ...Array.from(manualMap.values())] }
}

// ─── DEALER STOCK IN: UPDATE ──────────────────────────────────────────────────

// Under the dealer lock, confirm the record still matches what was read before
// the transaction — otherwise a concurrent edit would apply the same diff twice.
const assertDealerStockInUnchanged = async (tx, stockInId, existing) => {
  const fresh = await tx.stockIn.findUnique({ where: { id: stockInId }, select: { quantity: true, productId: true, branchId: true } })
  if (!fresh) throw { statusCode: 404, message: 'Stock-in record not found.' }
  if (fresh.quantity !== existing.quantity || fresh.productId !== existing.productId || fresh.branchId !== existing.branchId) {
    throw { statusCode: 409, message: 'This record was changed by someone else. Reload and try again.' }
  }
}

export const updateDealerStockIn = async (dealerId, stockInId, data, user) => {
  const { productId, branchId, quantity, costPrice, dealerPurchasePrice, mrp, lowStockThreshold, serialNumberIds, notes, referenceNo, date } = data

  const existing = await prisma.stockIn.findFirst({
    where: { id: stockInId, dealerId },
    include: { serialNumbers: true },
  })
  if (!existing) throw { statusCode: 404, message: 'Stock-in record not found.' }

  const soldOrBilled = existing.serialNumbers.filter(s => s.status === 'SOLD' || s.dealerBillingStatus === 'BILLED')
  const unsoldSerials = existing.serialNumbers.filter(s => s.status === 'TRANSFERRED' && s.dealerBillingStatus !== 'BILLED')

  if (soldOrBilled.length > 0) {
    if (productId && productId !== existing.productId) {
      throw { statusCode: 400, message: `Cannot change product: ${soldOrBilled.length} serial number(s) already sold/billed.` }
    }
    if (branchId && branchId !== existing.branchId) {
      throw { statusCode: 400, message: `Cannot change branch: ${soldOrBilled.length} serial number(s) already sold/billed.` }
    }
  }

  const finalProductId = productId || existing.productId
  const finalBranchId  = branchId  || existing.branchId
  // Branch isolation: both the branch the units came from and the branch they
  // would now come from must belong to the user (super admin: any branch).
  assertStockBranch(user, existing.branchId)
  assertStockBranch(user, finalBranchId)
  const product = await prisma.product.findUnique({ where: { id: finalProductId } })
  if (!product) throw { statusCode: 404, message: 'Product not found.' }

  const newQty = Number(quantity)
  if (newQty < soldOrBilled.length) {
    throw { statusCode: 400, message: `Quantity cannot be less than ${soldOrBilled.length} (already sold/billed units).` }
  }

  if (product.hasSerialNumbers) {
    if ((serialNumberIds || []).length !== newQty) {
      throw { statusCode: 400, message: `Serial numbers count (${(serialNumberIds || []).length}) must match quantity (${newQty}).` }
    }
    const soldIds = new Set(soldOrBilled.map(s => s.id))
    const missingSold = [...soldIds].filter(id => !(serialNumberIds || []).includes(id))
    if (missingSold.length > 0) {
      throw { statusCode: 400, message: 'Already sold/billed serial numbers cannot be removed from selection.' }
    }
  }

  const productChanged = productId && productId !== existing.productId
  const branchChanged  = branchId && branchId !== existing.branchId

  const result = await prisma.$transaction(async (tx) => {
    if (!productChanged && !branchChanged) {
      const oldQty = existing.quantity
      const qtyDiff = newQty - oldQty

      await lockKey(tx, `dealer:${dealerId}`)
      await assertDealerStockInUnchanged(tx, stockInId, existing)
      if (qtyDiff > 0) await decrementBranchStock(tx, { productId: finalProductId, branchId: finalBranchId, quantity: qtyDiff, label: product.name })
      if (qtyDiff < 0) await incrementBranchStock(tx, { productId: finalProductId, branchId: finalBranchId, quantity: -qtyDiff })

      if (product.hasSerialNumbers && serialNumberIds?.length) {
        await tx.serialNumber.updateMany({
          where: { stockInId: stockInId, status: 'TRANSFERRED', dealerBillingStatus: { not: 'BILLED' } },
          data: { status: 'AVAILABLE', stockInId: null, dealerBillingStatus: null },
        })

        const toLink = serialNumberIds.filter(id => !soldOrBilled.some(s => s.id === id))
        if (toLink.length) {
          const avail = await tx.serialNumber.findMany({ where: { id: { in: toLink }, status: 'AVAILABLE', branchId: finalBranchId } })
          if (avail.length !== toLink.length) {
            throw { statusCode: 400, message: 'Some selected serial numbers are not available.' }
          }
          await tx.serialNumber.updateMany({
            where: { id: { in: toLink } },
            data: { status: 'TRANSFERRED', stockInId: stockInId, dealerBillingStatus: 'UNBILLED' },
          })
        }
      }

      const updatedRow = await tx.stockIn.update({
        where: { id: stockInId },
        data: {
          quantity: newQty,
          purchasePrice: Number(costPrice),
          dealerPurchasePrice: dealerPurchasePrice != null ? Number(dealerPurchasePrice) : existing.dealerPurchasePrice,
          mrp: mrp != null ? Number(mrp) : existing.mrp,
          lowStockThreshold: lowStockThreshold != null ? Number(lowStockThreshold) : existing.lowStockThreshold,
          referenceNo,
          sourceNote: notes || existing.sourceNote,
          date: date ? new Date(date) : existing.date,
        },
      })
      const { balance } = await getDealerProductBalance(tx, dealerId, finalProductId)
      if (balance < 0) throw { statusCode: 400, message: `Cannot reduce: the dealer has already sold ${-balance} more unit(s) than this would leave.` }
      return updatedRow
    }

    await lockKey(tx, `dealer:${dealerId}`)
    await assertDealerStockInUnchanged(tx, stockInId, existing)
    await incrementBranchStock(tx, { productId: existing.productId, branchId: existing.branchId, quantity: existing.quantity })
    await tx.serialNumber.updateMany({
      where: { stockInId: stockInId },
      data: { status: 'AVAILABLE', stockInId: null, dealerBillingStatus: null },
    })

    await decrementBranchStock(tx, { productId: finalProductId, branchId: finalBranchId, quantity: newQty, label: product.name })

    if (product.hasSerialNumbers && serialNumberIds?.length) {
      const avail = await tx.serialNumber.findMany({ where: { id: { in: serialNumberIds }, status: 'AVAILABLE', branchId: finalBranchId } })
      if (avail.length !== serialNumberIds.length) {
        throw { statusCode: 400, message: 'Some selected serial numbers are not available.' }
      }
      await tx.serialNumber.updateMany({
        where: { id: { in: serialNumberIds } },
        data: { status: 'TRANSFERRED', stockInId: stockInId, dealerBillingStatus: 'UNBILLED' },
      })
    }

    const moved = await tx.stockIn.update({
      where: { id: stockInId },
      data: {
        productId: finalProductId,
        branchId: finalBranchId,
        quantity: newQty,
        purchasePrice: Number(costPrice),
        dealerPurchasePrice: dealerPurchasePrice != null ? Number(dealerPurchasePrice) : existing.dealerPurchasePrice,
        mrp: mrp != null ? Number(mrp) : existing.mrp,
        lowStockThreshold: lowStockThreshold != null ? Number(lowStockThreshold) : existing.lowStockThreshold,
        referenceNo,
        sourceNote: notes || existing.sourceNote,
        date: date ? new Date(date) : existing.date,
      },
    })
    for (const pid of new Set([existing.productId, finalProductId])) {
      const { balance } = await getDealerProductBalance(tx, dealerId, pid)
      if (balance < 0) throw { statusCode: 400, message: 'Cannot change: the dealer has already sold units from this stock.' }
    }
    return moved
  })

  notifyInventoryChanged({ branchId: finalBranchId, dealerId, reason: 'dealer_supply_updated' })
  if (finalBranchId !== existing.branchId) notifyInventoryChanged({ branchId: existing.branchId, dealerId, reason: 'dealer_supply_updated' })

  return prisma.stockIn.findUnique({
    where: { id: result.id },
    include: {
      product: { select: { id: true, name: true, sku: true, hasSerialNumbers: true } },
      branch: { select: { id: true, name: true } },
      serialNumbers: { select: { id: true, serialNumber: true, status: true, dealerBillingStatus: true } },
    },
  })
}

// ─── DEALER STOCK IN: DELETE ──────────────────────────────────────────────────

export const deleteDealerStockIn = async (dealerId, stockInId, user = null) => {
  const [classified] = await loadClassifiedDealerStockIns(prisma, { id: stockInId, dealerId })
  if (!classified) throw { statusCode: 404, message: 'Stock-in record not found.' }
  if (classified.kind !== 'GIVEN') {
    throw {
      statusCode: 400,
      message: classified.kind === 'RETURN'
        ? 'Sales-return records cannot be deleted here.'
        : 'This is a purchase from the dealer (branch stock). Manage it from Stock Management.',
    }
  }
  const existing = await prisma.stockIn.findUnique({ where: { id: stockInId }, include: { serialNumbers: true } })
  if (user) assertStockBranch(user, existing.branchId)

  const soldOrBilled = existing.serialNumbers.filter(s => s.status === 'SOLD' || s.dealerBillingStatus === 'BILLED')
  const unsoldSerials = existing.serialNumbers.filter(s => s.status === 'TRANSFERRED' && s.dealerBillingStatus !== 'BILLED')

  if (existing.serialNumbers.length && unsoldSerials.length === 0) {
    throw { statusCode: 400, message: 'Cannot delete: all serial numbers from this record have already been sold/billed.' }
  }

  // Units going back to the branch: all of it (non-serial) or the unsold serials.
  const returnQty = existing.serialNumbers.length ? unsoldSerials.length : existing.quantity
  const remainingQty = existing.quantity - returnQty

  await prisma.$transaction(async (tx) => {
    await lockKey(tx, `dealer:${dealerId}`)
    await assertDealerStockInUnchanged(tx, stockInId, existing)

    if (unsoldSerials.length) {
      // Physical units come back to the branch — keep the serial records.
      const res = await tx.serialNumber.updateMany({
        where: { id: { in: unsoldSerials.map(s => s.id) }, status: 'TRANSFERRED' },
        data: { status: 'AVAILABLE', stockInId: null, dealerBillingStatus: null },
      })
      if (res.count !== unsoldSerials.length) throw { statusCode: 409, message: 'Some serials were billed meanwhile. Reload and try again.' }
    }

    await incrementBranchStock(tx, { productId: existing.productId, branchId: existing.branchId, quantity: returnQty })

    if (remainingQty <= 0 && soldOrBilled.length === 0) await tx.stockIn.delete({ where: { id: stockInId } })
    else await tx.stockIn.update({ where: { id: stockInId }, data: { quantity: remainingQty } })

    // The dealer must not end up having sold more than they were given.
    const { balance } = await getDealerProductBalance(tx, dealerId, existing.productId)
    if (balance < 0) {
      throw { statusCode: 400, message: "Cannot delete: part of this stock has already been sold to the dealer's customers." }
    }
  })

  notifyInventoryChanged({ branchId: existing.branchId, dealerId, reason: 'dealer_supply_deleted' })
  return {
    message: soldOrBilled.length > 0
      ? `Removed ${returnQty} unsold unit(s) back to branch. ${soldOrBilled.length} already-sold unit(s) kept intact.`
      : 'Stock-in record deleted and stock returned to branch.',
  }
}

// ─── DEALER DETAIL PAGE — GRAPH ───────────────────────────────────────────────

export const getDealerGraphData = async (dealerId) => {
  const dealer = await prisma.dealer.findUnique({ where: { id: dealerId } })
  if (!dealer) throw { statusCode: 404, message: 'Dealer not found.' }

  const [stockIns, invoiceStockOuts, historical] = await Promise.all([
    loadClassifiedDealerStockIns(prisma, { dealerId }),
    prisma.stockOut.findMany({
      where: { invoice: { dealerId, status: 'PAID' } }, // revenue/profit: only PAID invoices
      select: { productId: true, productName: true, quantity: true, sellingPrice: true, date: true }, // ✅ productName add kiya
    }),
    prisma.dealerHistoricalStock.findMany({
      where: { dealerId, type: 'IN' },
      select: { productId: true, productName: true, quantity: true, purchasePrice: true, date: true, mrp: true, serialNumbers: true }, // ✅ productName add kiya
    }),
  ])

  const realStockIns = stockIns.filter(si => si.kind === 'GIVEN')
  const allTimeSalesPrice = invoiceStockOuts.reduce((s, so) => s + so.sellingPrice * so.quantity, 0)

  // ✅ FIX — key productId ya productName dono se ban sakti hai
  const costKey = (productId, productName) => productId ? `pid:${productId}` : `name:${productName}`

  const productCostMap = new Map()
  const addCost = (key, qty, cost) => {
    if (!key) return
    if (!productCostMap.has(key)) productCostMap.set(key, { qty: 0, cost: 0 })
    const pc = productCostMap.get(key)
    pc.qty += qty
    pc.cost += cost
  }

  realStockIns.forEach(si => addCost(costKey(si.productId, null), si.quantity, si.purchasePrice * si.quantity))
  historical.forEach(h => addCost(
    costKey(h.productId, h.productName),
    h.serialNumbers?.length || h.quantity,
    (h.purchasePrice || 0) * (h.serialNumbers?.length || h.quantity)
  ))

  const allTimeCOGS = invoiceStockOuts.reduce((sum, so) => {
    const pc = productCostMap.get(costKey(so.productId, so.productName))
    const avgCostPerUnit = pc && pc.qty > 0 ? pc.cost / pc.qty : 0
    return sum + avgCostPerUnit * so.quantity
  }, 0)

  const allTimePurchasePrice = allTimeCOGS
  const allTimeProfit = Math.max(0, allTimeSalesPrice - allTimeCOGS)

  const stockValueMrp =
    realStockIns.reduce((s, si) => s + (si.mrp || 0) * si.quantity, 0) +
    historical.reduce((s, h) => s + (h.mrp || 0) * (h.serialNumbers?.length || h.quantity), 0)

  const { yearStart } = istCalendar()
  const monthlySales = Array(12).fill(0)
  invoiceStockOuts.forEach(so => {
    const d = new Date(so.date)
    if (d >= yearStart) monthlySales[d.getUTCMonth()] += so.sellingPrice * so.quantity
  })

  return { allTimePurchasePrice, allTimeSalesPrice, allTimeProfit, stockValueMrp, monthlySales, allTimeCOGS }
}

// ─── EXCEL EXPORT ──────────────────────────────────────────────────────────────

export const exportDealerStockReportExcel = async (dealerId, startDate, endDate) => {
  const dealer = await prisma.dealer.findUnique({ where: { id: dealerId } })
  if (!dealer) throw { statusCode: 404, message: 'Dealer not found.' }

  const dateFilter = {}
  if (startDate) dateFilter.gte = startOfDayFromInput(startDate)
  if (endDate) dateFilter.lte = endOfDayFromInput(endDate)

  const [stockIns, invoiceStockOuts, historical] = await Promise.all([
    prisma.stockIn.findMany({
      where: { dealerId, ...(Object.keys(dateFilter).length && { date: dateFilter }) },
      include: { product: { select: { name: true, sku: true } } },
      orderBy: { date: 'asc' },
    }),
    // ✅ Sale — sirf Invoice se
    prisma.stockOut.findMany({
      where: { invoice: { dealerId }, ...(Object.keys(dateFilter).length && { date: dateFilter }) },
      select: { date: true, quantity: true, sellingPrice: true, productName: true, product: { select: { name: true } } },
      orderBy: { date: 'asc' },
    }),
    // ✅ sirf type: IN
    prisma.dealerHistoricalStock.findMany({
      where: { dealerId, type: 'IN', ...(Object.keys(dateFilter).length && { date: dateFilter }) },
      orderBy: { date: 'asc' },
    }),
  ])

  const workbook = new ExcelJS.Workbook()

  const sIn = workbook.addWorksheet('Stock Given')
  sIn.columns = [
    { header: 'Date', key: 'date', width: 15 },
    { header: 'Product', key: 'product', width: 25 },
    { header: 'Qty', key: 'qty', width: 10 },
    { header: 'Company Purchase Price', key: 'purchasePrice', width: 20 },
    { header: 'Dealer Purchase Price', key: 'dealerPurchasePrice', width: 20 },
    { header: 'MRP', key: 'mrp', width: 12 },
  ]
  stockIns.forEach(si => sIn.addRow({
    date: si.date.toISOString().slice(0, 10),
    product: si.product?.name || '-',
    qty: si.quantity,
    purchasePrice: si.purchasePrice,
    dealerPurchasePrice: si.dealerPurchasePrice,
    mrp: si.mrp,
  }))

  const sOut = workbook.addWorksheet('Sales (Invoiced)')
  sOut.columns = [
    { header: 'Date', key: 'date', width: 15 },
    { header: 'Product', key: 'product', width: 25 },
    { header: 'Qty', key: 'qty', width: 10 },
    { header: 'Sale Price', key: 'salePrice', width: 15 },
    { header: 'Total', key: 'total', width: 15 },
  ]
  invoiceStockOuts.forEach(so => sOut.addRow({
    date: so.date.toISOString().slice(0, 10),
    product: so.product?.name || so.productName || '-',
    qty: so.quantity,
    salePrice: so.sellingPrice,
    total: so.sellingPrice * so.quantity,
  }))

  const sHist = workbook.addWorksheet('Historical (Past Stock)')
  sHist.columns = [
    { header: 'Date', key: 'date', width: 15 },
    { header: 'Product', key: 'product', width: 25 },
    { header: 'Qty', key: 'qty', width: 10 },
    { header: 'Purchase Price (Company)', key: 'purchasePrice', width: 22 },
    { header: 'Purchase Price (Dealer)', key: 'dealerPurchasePrice', width: 22 },
  ]
  historical.forEach(h => sHist.addRow({
    date: h.date.toISOString().slice(0, 10),
    product: h.productName,
    qty: h.quantity,
    purchasePrice: h.purchasePrice,
    dealerPurchasePrice: h.dealerPurchasePrice,
  }))

  return { workbook, dealerName: dealer.name }
}

// ─── SALES STATS (Dealer detail page ke "Sales" section ke liye) ────────────

export const getDealerSalesStats = async (dealerId) => {
  const dealer = await prisma.dealer.findUnique({ where: { id: dealerId } })
  if (!dealer) throw { statusCode: 404, message: 'Dealer not found.' }

  const { monthStart, monthEnd } = istCalendar()

  const [monthInvoices, monthInvoiceStockOuts] = await Promise.all([
    prisma.invoice.findMany({ where: { dealerId, status: 'PAID', date: { gte: monthStart, lte: monthEnd } }, select: { totalAmount: true } }),
    prisma.stockOut.findMany({
      where: { invoice: { dealerId, status: 'PAID' }, date: { gte: monthStart, lte: monthEnd } },
      select: { quantity: true, sellingPrice: true },
    }),
  ])

  const totalRevenueThisMonth = monthInvoiceStockOuts.reduce((sum, so) => sum + so.sellingPrice * so.quantity, 0)

  const averageOrderValueThisMonth = monthInvoices.length
    ? monthInvoices.reduce((s, i) => s + i.totalAmount, 0) / monthInvoices.length
    : 0

  const unitsSoldThisMonth = monthInvoiceStockOuts.reduce((s, so) => s + so.quantity, 0)

  return { totalRevenueThisMonth, averageOrderValueThisMonth, unitsSoldThisMonth }
}


export const updateDealerHistoricalStock = async (dealerId, recordId, data) => {
  const {
    productName, serialNumbers, quantity,
    purchasePrice, dealerPurchasePrice, mrp, lowStockThreshold,
    date, notes,
  } = data

  const existing = await prisma.dealerHistoricalStock.findFirst({
    where: { id: recordId, dealerId },
    include: { serialNumberRecords: true },
  })
  if (!existing) throw { statusCode: 404, message: 'Historical stock record not found.' }

  const hasSerials = (existing.serialNumbers?.length || 0) > 0
  const up = (sn) => String(sn).trim().toUpperCase()
  const usedSet = new Set((existing.usedSerialNumbers || []).map(up))

  if (hasSerials) {
    const newSerials = normaliseSerialList(serialNumbers)

    // ✅ Already-used (invoice se consume ho chuke) serials remove nahi ho sakte
    const missingUsed = [...usedSet].filter(sn => !newSerials.includes(sn))
    if (missingUsed.length > 0) {
      throw { statusCode: 400, message: `Already billed/used serial number(s) cannot be removed: ${missingUsed.join(', ')}` }
    }

    const oldSerials = (existing.serialNumbers || []).map(up)
    const toRemove = oldSerials.filter(sn => !newSerials.includes(sn) && !usedSet.has(sn))
    const toAdd = newSerials.filter(sn => !oldSerials.includes(sn))

    await prisma.$transaction(async (tx) => {
      if (existing.productId) await lockKey(tx, `dealer:${dealerId}`)
      if (toRemove.length) {
        await detachHistoricalSerials(tx, { historicalStockId: recordId, histCreatedAt: existing.createdAt, serialNumbers: toRemove })
      }
      if (toAdd.length && existing.productId) {
        let branchId = existing.serialNumberRecords[0]?.branchId
        if (!branchId) {
          const dealer = await tx.dealer.findUnique({ where: { id: dealerId }, select: { branchId: true } })
          const carrying = await tx.branch.findFirst({ where: { productStocks: { some: { productId: existing.productId } } }, select: { id: true } })
          branchId = dealer?.branchId || carrying?.id
        }
        await attachHistoricalSerials(tx, { serials: toAdd, productId: existing.productId, branchId, historicalStockId: recordId })
      }
      await tx.dealerHistoricalStock.update({
        where: { id: recordId },
        data: {
          productName: productName ?? existing.productName,
          serialNumbers: newSerials,
          usedSerialNumbers: [...usedSet],
          quantity: newSerials.length,
          purchasePrice: purchasePrice != null ? Number(purchasePrice) : existing.purchasePrice,
          dealerPurchasePrice: dealerPurchasePrice != null ? Number(dealerPurchasePrice) : existing.dealerPurchasePrice,
          mrp: mrp != null ? Number(mrp) : existing.mrp,
          lowStockThreshold: lowStockThreshold != null ? Number(lowStockThreshold) : existing.lowStockThreshold,
          date: date ? new Date(date) : existing.date,
          notes: notes !== undefined ? notes : existing.notes,
        },
      })
    })
  } else {
    // ✅ Non-serial — quantity usedQuantity se kam nahi ho sakti
    const newQty = quantity != null ? Number(quantity) : existing.quantity
    if (newQty < (existing.usedQuantity || 0)) {
      throw { statusCode: 400, message: `Quantity cannot be less than ${existing.usedQuantity} (already used/invoiced units).` }
    }
    await prisma.dealerHistoricalStock.update({
      where: { id: recordId },
      data: {
        productName: productName ?? existing.productName,
        quantity: newQty,
        purchasePrice: purchasePrice != null ? Number(purchasePrice) : existing.purchasePrice,
        dealerPurchasePrice: dealerPurchasePrice != null ? Number(dealerPurchasePrice) : existing.dealerPurchasePrice,
        mrp: mrp != null ? Number(mrp) : existing.mrp,
        lowStockThreshold: lowStockThreshold != null ? Number(lowStockThreshold) : existing.lowStockThreshold,
        date: date ? new Date(date) : existing.date,
        notes: notes !== undefined ? notes : existing.notes,
      },
    })
  }

  return prisma.dealerHistoricalStock.findUnique({
    where: { id: recordId },
    include: {
      product: { select: { id: true, name: true, sku: true } },
      serialNumberRecords: { select: { id: true, serialNumber: true, status: true, dealerBillingStatus: true } },
    },
  })
}