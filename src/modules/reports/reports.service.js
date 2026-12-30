import prisma from '../../config/db.js'
import { startOfDayFromInput, endOfDayFromInput, istCalendar } from '../../utils/stockLedger.js'
import { generateExcelReport } from '../../utils/excelParser.js'
import { loadClassifiedDealerStockIns } from '../dealers/dealerInventory.js'
import { buildHistoricalCostResolver, lineUnitCost } from '../../utils/costResolver.js'

// Expense categories that are payments to suppliers for stock (not running costs).
const SUPPLIER_PAYMENT_CATEGORIES = new Set(['supplierpayment', 'supplierpayments', 'productcost', 'companypayment', 'companypayments', 'stockpurchase'])
export const isSupplierPaymentCategory = (c) => SUPPLIER_PAYMENT_CATEGORIES.has(String(c ?? '').toLowerCase().replace(/[^a-z]/g, ''))

// Old "Give Stock" rows (saved before the origin column existed) are stored as
// origin PURCHASE although they are stock moved TO a dealer, not a purchase.
// Uses the same classification as every dealer screen; real purchases from a
// dealer (SUPPLIER) stay in.
const withoutDealerTransfers = async (rows) => {
  const ids = rows.filter(r => r.dealerId).map(r => r.id)
  if (!ids.length) return rows
  const classified = await loadClassifiedDealerStockIns(prisma, { id: { in: ids } })
  const transfers = new Set(classified.filter(c => c.kind !== 'SUPPLIER').map(c => c.id))
  return transfers.size ? rows.filter(r => !transfers.has(r.id)) : rows
}

const getBranchFilter = (user, branchId) => {
  const resolvedBranchId = typeof branchId === 'object' && branchId !== null
    ? branchId.branchId
    : branchId

  if (user.role === 'SUPER_ADMIN') return resolvedBranchId ? { branchId: resolvedBranchId } : {}

  const userBranchId = typeof user.branchId === 'object' && user.branchId !== null
    ? user.branchId.branchId
    : user.branchId

  return userBranchId ? { branchId: userBranchId } : {}
}

// ✅ NEW — DealerHistoricalStock ke liye branch filter (branchId directly nahi hai, dealer.branchId se)
const getDealerHistFilter = (user, branchId) => {
  const bf = getBranchFilter(user, branchId)
  return bf.branchId ? { dealer: { branchId: bf.branchId } } : {}
}

export const getDashboardStats = async (user, branchId) => {
  const filter = getBranchFilter(user, branchId)
  // Revenue/profit count only PAID invoices (a DUE invoice moves stock but is not income yet).
  const invoiceFilter = { ...filter, invoiceId: { not: null }, invoice: { status: 'PAID' } }
  // Clinic calendar (IST), independent of the server's time zone.
  const { todayStart: startOfToday, monthStart: startOfMonth } = istCalendar()

  const [
    totalStockValue,
    lowStockCount,
    todaySales,
    monthSales,
    totalProducts,
    recentStockIns,
    recentStockOuts,
    allStockOuts,
    totalExpenseAgg,
    monthExpenseAgg,
    productStocksForMrp,
    mrpStockIns,
    productsInStock,
  ] = await Promise.all([
    prisma.productStock.aggregate({ where: filter, _sum: { currentStock: true } }),
    prisma.productStock.findMany({
      where: { ...filter, product: { isActive: true } },
      include: { product: { select: { minStockAlert: true } } },
    // Same rule as the Stock page: low = 1..minStockAlert; 0 is "out of stock".
    }).then(stocks => ({
      low: stocks.filter(s => s.currentStock > 0 && s.currentStock <= s.product.minStockAlert).length,
      out: stocks.filter(s => s.currentStock <= 0).length,
    })),
 prisma.stockOut.findMany({ where: { ...invoiceFilter, date: { gte: startOfToday } }, select: { sellingPrice: true, quantity: true, invoiceId: true } }),
prisma.stockOut.findMany({ where: { ...invoiceFilter, date: { gte: startOfMonth } }, select: { sellingPrice: true, quantity: true, invoiceId: true, productId: true, purchasePrice: true, date: true } }),
    // Catalog count: active products carried by this branch (all active products
    // when no branch is selected). Previously this ignored the branch entirely.
    prisma.product.count({
      where: { isActive: true, ...(filter.branchId && { productStocks: { some: { branchId: filter.branchId } } }) },
    }),
    prisma.stockIn.findMany({
      where: filter,
      take: 5,
      orderBy: { date: 'desc' },
      include: { product: { select: { name: true, sku: true } }, branch: { select: { name: true } } },
    }),
    prisma.stockOut.findMany({
      where: filter,   // recent activity — as-is chhoda hai, chaho toh invoiceFilter kar do
      take: 5,
      orderBy: { date: 'desc' },
      include: {
        product: { select: { name: true, sku: true } },
        branch: { select: { name: true } },
      },
    }),
   prisma.stockOut.findMany({ where: invoiceFilter, select: { sellingPrice: true, quantity: true, invoiceId: true, productId: true, purchasePrice: true, date: true } }), 
    prisma.expense.groupBy({
      by: ['category'],
      where: filter.branchId ? { branchId: filter.branchId } : {},
      _sum: { amount: true },
    }),
    prisma.expense.groupBy({
      by: ['category'],
      where: {
        ...(filter.branchId ? { branchId: filter.branchId } : {}),
        date: { gte: startOfMonth },
      },
      _sum: { amount: true },
    }),
    prisma.productStock.findMany({
      where: { ...filter, currentStock: { gt: 0 } },
      select: { productId: true, branchId: true, currentStock: true, product: { select: { mrp: true, purchasePrice: true } } },
    }),
    // MRP comes from purchase stock-ins of ANY branch (stock moved by a branch
    // transfer has no stock-in in the receiving branch); same-branch MRP wins below.
    prisma.stockIn.findMany({
      where: { origin: 'PURCHASE', mrp: { gt: 0 } },
      select: { productId: true, branchId: true, mrp: true, date: true },
      orderBy: { date: 'desc' },
    }),
    // Available-stock count: distinct active products with stock > 0 in scope.
    prisma.product.count({
      where: { isActive: true, productStocks: { some: { ...filter, currentStock: { gt: 0 } } } },
    }),
  ])

  const todayInvoiceIds = [...new Set(todaySales.map(s => s.invoiceId))]
const monthInvoiceIds = [...new Set(monthSales.map(s => s.invoiceId))]
const allInvoiceIds   = [...new Set(allStockOuts.map(s => s.invoiceId))]

const [todayInvoices, monthInvoices, allInvoices] = await Promise.all([
  todayInvoiceIds.length ? prisma.invoice.findMany({ where: { id: { in: todayInvoiceIds } }, select: { totalAmount: true } }) : [],
  monthInvoiceIds.length ? prisma.invoice.findMany({ where: { id: { in: monthInvoiceIds } }, select: { totalAmount: true, gstAmount: true } }) : [],
  allInvoiceIds.length ? prisma.invoice.findMany({ where: { id: { in: allInvoiceIds } }, select: { totalAmount: true, gstAmount: true } }) : [],
])

const todaySalesAmount = todayInvoices.reduce((sum, inv) => sum + inv.totalAmount, 0)
const monthSalesAmount = monthInvoices.reduce((sum, inv) => sum + inv.totalAmount, 0)
const totalRevenue = allInvoices.reduce((sum, inv) => sum + inv.totalAmount, 0)

  // Payments to the hearing-aid companies for stock are not an expense of the
  // month: that money is the purchase cost of the stock, which is already
  // subtracted as the units are sold. Counting it again would show a loss.
  const splitExpenses = (groups) => groups.reduce((acc, g) => {
    acc[isSupplierPaymentCategory(g.category) ? 'supplier' : 'operating'] += g._sum.amount || 0
    return acc
  }, { operating: 0, supplier: 0 })
  const totalExp = splitExpenses(totalExpenseAgg)
  const monthExp = splitExpenses(monthExpenseAgg)
  const totalExpense = totalExp.operating
  const monthExpense  = monthExp.operating
  // Profit = sales (without GST, after discount) − purchase cost of the units
  // sold − expenses. The cost of each sold unit is the purchase price saved on
  // the sale line (or the price in effect on the sale date for old lines).
  // Product lines whose cost is unknown (no purchase price, or a ₹1 placeholder)
  // are counted in profitCostMissing so the number is never silently high.
  const resolveCost = await buildHistoricalCostResolver(prisma, allStockOuts)
  const costOf = (lines) => lines.reduce((acc, l) => {
    const unit = lineUnitCost(resolveCost, l)
    // Typed-in lines (therapy, assessment, services) have no purchase cost — 0 is right.
    // A stock product at ₹0/₹1 is a placeholder price, not a real cost → flag it.
    if (l.productId && (unit == null || unit <= 1)) acc.missing += 1
    acc.cogs += (unit || 0) * l.quantity
    return acc
  }, { cogs: 0, missing: 0 })
  const allCost = costOf(allStockOuts)
  const monthCost = costOf(monthSales)
  // Profit, as the owner wants it: revenue − expenses (every expense, supplier
  // payments included). Revenue = PAID invoice totals, same as Total Revenue.
  //   All time:   total revenue − total expenses
  //   This month: this month's revenue − this month's expenses
  const allExpenses = totalExp.operating + totalExp.supplier
  const totalProfit = totalRevenue - allExpenses
  const monthAllExpenses = monthExp.operating + monthExp.supplier
  const monthProfit  = monthSalesAmount - monthAllExpenses

  // Both stock values are computed from the live branch stock (currentStock), so
  // they go down automatically when stock goes out and up when stock comes in.
  // MRP: latest purchase stock-in MRP of that branch → of any branch → product MRP.
  const mrpMap = new Map()
  const mrpAnyBranch = new Map()
  for (const si of mrpStockIns) {
    const key = `${si.productId}::${si.branchId}`
    if (!mrpMap.has(key)) mrpMap.set(key, si.mrp)
    if (!mrpAnyBranch.has(si.productId)) mrpAnyBranch.set(si.productId, si.mrp)
  }
  let totalStockValueMrp = 0
  let totalStockValuePurchase = 0
  for (const ps of productStocksForMrp) {
    const mrp = mrpMap.get(`${ps.productId}::${ps.branchId}`) || mrpAnyBranch.get(ps.productId) || ps.product?.mrp || 0
    totalStockValueMrp += mrp * ps.currentStock
    // Company purchase price currently in effect (kept up to date by price history).
    totalStockValuePurchase += (ps.product?.purchasePrice || 0) * ps.currentStock
  }
  const canSeeCost = user.role === 'SUPER_ADMIN' || user.role === 'BRANCH_ADMIN'

  const todaySalesInvoiceIds = new Set(todaySales.map(s => s.invoiceId))
const monthSalesInvoiceIds = new Set(monthSales.map(s => s.invoiceId))

  return {
    totalStock: totalStockValue._sum.currentStock || 0,
    lowStockCount: lowStockCount.low,
    outOfStockCount: lowStockCount.out,
 todaySales: { amount: todaySalesAmount, count: todaySalesInvoiceIds.size },
monthSales: { amount: monthSalesAmount, count: monthSalesInvoiceIds.size },
  totalProducts,
    productsInStock,
    recentStockIns,
    recentStockOuts,
    totalRevenue,
    totalStockValueMrp,
    // Cost and profit values are admin-only (same rule as purchase prices
    // everywhere else) — they are not even sent to staff.
    ...(canSeeCost && {
      totalStockValuePurchase,
      totalExpense: allExpenses,
      monthExpense,
      totalProfit,
      monthProfit,
      monthRevenue: monthSalesAmount,
      monthTotalExpense: monthAllExpenses,
      totalSupplierPayments: totalExp.supplier,
      monthSupplierPayments: monthExp.supplier,
      totalCogs: allCost.cogs,
      monthCogs: monthCost.cogs,
      profitCostMissing: { allTime: allCost.missing, month: monthCost.missing },
    }),
  }
}

export const getSalesReport = async (user, { branchId, startDate, endDate, groupBy = 'day' } = {}) => {
  const filter = getBranchFilter(user, branchId)
  filter.invoiceId = { not: null }
  filter.invoice = { status: 'PAID' } // due/draft invoices are not sales until paid
  const dateFilter = {}
  if (startDate) dateFilter.gte = startOfDayFromInput(startDate)
  if (endDate) dateFilter.lte = endOfDayFromInput(endDate)
  if (Object.keys(dateFilter).length) filter.date = dateFilter

  // Line-items — table/product breakdown ke liye, quantity ke liye bhi
  const sales = await prisma.stockOut.findMany({
    where: filter,
    include: {
      product: { select: { id: true, name: true, sku: true, category: { select: { name: true } } } },
      branch: { select: { id: true, name: true } },
      invoice: { select: { invoiceNumber: true, totalAmount: true, date: true } },
    },
    orderBy: { date: 'desc' },
  })

  // ✅ FIX — summary/chart ab distinct invoices se aata hai, stockOut rows se nahi
  const invoiceIds = [...new Set(sales.map(s => s.invoiceId))]
  const invoices = invoiceIds.length
    ? await prisma.invoice.findMany({
        where: { id: { in: invoiceIds } },
        select: { id: true, totalAmount: true, date: true },
      })
    : []

  const totalRevenue = invoices.reduce((sum, inv) => sum + inv.totalAmount, 0)
  const totalTransactions = invoices.length   // 👈 80, not 86
  const totalQuantity = sales.reduce((sum, s) => sum + s.quantity, 0)

  const grouped = {}
  for (const inv of invoices) {
    const key = groupBy === 'month'
      ? `${inv.date.getUTCFullYear()}-${String(inv.date.getUTCMonth() + 1).padStart(2, '0')}`
      : inv.date.toISOString().split('T')[0]
    if (!grouped[key]) grouped[key] = { date: key, revenue: 0, quantity: 0, count: 0 }
    grouped[key].revenue += inv.totalAmount
    grouped[key].count++
  }
  for (const sale of sales) {
    const key = groupBy === 'month'
      ? `${sale.date.getUTCFullYear()}-${String(sale.date.getUTCMonth() + 1).padStart(2, '0')}`
      : sale.date.toISOString().split('T')[0]
    if (grouped[key]) grouped[key].quantity += sale.quantity
  }

  return {
    summary: { totalRevenue, totalQuantity, totalTransactions },
    chart: Object.values(grouped).sort((a, b) => a.date.localeCompare(b.date)),
    items: sales,   // line-item table ke liye as-is theek hai
  }
}

export const getPurchaseReport = async (user, { branchId, startDate, endDate } = {}) => {
  const filter = getBranchFilter(user, { ...(branchId && { branchId }), origin: 'PURCHASE' }) // ✅ FIX — origin filter
  filter.origin = 'PURCHASE' // ✅ explicit (getBranchFilter na uda de isliye direct bhi set kar diya)
  const histFilter = getDealerHistFilter(user, branchId)

  if (startDate || endDate) {
    filter.date = {}
    if (startDate) filter.date.gte = startOfDayFromInput(startDate)
    if (endDate) filter.date.lte = endOfDayFromInput(endDate)
  }

  const histDateFilter = { ...histFilter, type: 'IN' }
  if (startDate || endDate) {
    histDateFilter.date = {}
    if (startDate) histDateFilter.date.gte = startOfDayFromInput(startDate)
    if (endDate) histDateFilter.date.lte = endOfDayFromInput(endDate)
  }

  const [purchasesRaw, historicalIn] = await Promise.all([
    prisma.stockIn.findMany({
      where: filter,
      include: {
        product: { select: { id: true, name: true, sku: true } },
        branch: { select: { id: true, name: true } },
        dealer: { select: { id: true, name: true } },
      },
      orderBy: { date: 'desc' },
    }),
    // ✅ NEW — backdated/manual dealer purchase entries bhi purchase report mein
    prisma.dealerHistoricalStock.findMany({
      where: histDateFilter,
      include: {
        product: { select: { id: true, name: true, sku: true } },
        dealer: { select: { id: true, name: true, branch: { select: { id: true, name: true } } } },
      },
      orderBy: { date: 'desc' },
    }),
  ])

  const purchases = await withoutDealerTransfers(purchasesRaw)

  // ✅ Historical ko StockIn jaisi shape mein normalize karo taaki downloadReport/UI same rahe
  const normalizedHistorical = historicalIn.map(h => ({
    id: h.id,
    isHistorical: true,
    quantity: h.serialNumbers?.length || h.quantity,
    purchasePrice: h.purchasePrice,
    referenceNo: null,
    date: h.date,
    product: h.product || { id: null, name: h.productName, sku: '—' },
    branch: h.dealer?.branch || { id: null, name: 'Dealer (Historical)' },
    dealer: h.dealer,
  }))

  const combined = [...purchases, ...normalizedHistorical].sort((a, b) => new Date(b.date) - new Date(a.date))

  const totalPurchase = combined.reduce((sum, p) => sum + p.purchasePrice * p.quantity, 0)
  return { summary: { totalPurchase, totalTransactions: combined.length }, items: combined }
}

export const getStockValuationReport = async (user, branchId) => {
  // ✅ Unaffected — ye purely ProductStock (branch physical stock) pe based hai, dealer se koi lena-dena nahi
  const filter = getBranchFilter(user, branchId)

  const stocks = await prisma.productStock.findMany({
    where: { ...filter, currentStock: { gt: 0 } },
    include: {
      product: { include: { category: { select: { name: true } } } },
      branch: { select: { name: true } },
    },
  })

  const items = stocks
    .filter(s => s.product && s.product.isActive)
    .map(s => ({
      productName: s.product.name,
      sku: s.product.sku,
      category: s.product.category?.name || 'Uncategorized',
      branch: s.branch.name,
      currentStock: s.currentStock,
      purchasePrice: s.product.purchasePrice,
      sellingPrice: s.product.sellingPrice,
      purchaseValue: s.currentStock * s.product.purchasePrice,
      sellingValue: s.currentStock * s.product.sellingPrice,
    }))

  const totalPurchaseValue = items.reduce((sum, i) => sum + i.purchaseValue, 0)
  const totalSellingValue = items.reduce((sum, i) => sum + i.sellingValue, 0)

  return { summary: { totalPurchaseValue, totalSellingValue, potentialProfit: totalSellingValue - totalPurchaseValue }, items }
}

export const getAllBranchesReport = async (user, { startDate, endDate } = {}) => {
  if (user.role !== 'SUPER_ADMIN') throw { statusCode: 403, message: 'Access denied.' }

  const dateFilter = {}
  if (startDate || endDate) {
    dateFilter.date = {}
    if (startDate) dateFilter.date.gte = startOfDayFromInput(startDate)
    if (endDate) dateFilter.date.lte = endOfDayFromInput(endDate)
  }

  const branches = await prisma.branch.findMany({ where: { isActive: true } })

  const branchReports = await Promise.all(
    branches.map(async (branch) => {
      // ✅ FIX — aggregate hataya, findMany + reduce (quantity × price sahi calculate karne ke liye)
      const [salesRows, purchaseRowsRaw, historicalIn, stockData] = await Promise.all([
       prisma.stockOut.findMany({ where: { branchId: branch.id, invoiceId: { not: null }, invoice: { status: 'PAID' }, ...dateFilter }, select: { sellingPrice: true, quantity: true, invoiceId: true } }),
        prisma.stockIn.findMany({ where: { branchId: branch.id, origin: 'PURCHASE', ...dateFilter }, select: { id: true, dealerId: true, purchasePrice: true, quantity: true } }), // ✅ origin filter
        prisma.dealerHistoricalStock.findMany({
          where: { type: 'IN', dealer: { branchId: branch.id }, ...dateFilter },
          select: { purchasePrice: true, quantity: true, serialNumbers: true },
        }),
        prisma.productStock.aggregate({ where: { branchId: branch.id }, _sum: { currentStock: true } }),
      ])
      const purchaseRows = await withoutDealerTransfers(purchaseRowsRaw)

    const salesInvoiceIds = [...new Set(salesRows.map(s => s.invoiceId))]
const salesInvoices = salesInvoiceIds.length
  ? await prisma.invoice.findMany({ where: { id: { in: salesInvoiceIds } }, select: { totalAmount: true } })
  : []
const revenue = salesInvoices.reduce((sum, inv) => sum + inv.totalAmount, 0)
const totalSalesCount = salesInvoiceIds.length
      const purchase =
        purchaseRows.reduce((sum, p) => sum + p.purchasePrice * p.quantity, 0) +
        historicalIn.reduce((sum, h) => sum + (h.purchasePrice || 0) * (h.serialNumbers?.length || h.quantity), 0)

      return {
        branchId: branch.id,
        branchName: branch.name,
        isMainBranch: branch.isMainBranch,
        totalSales: revenue,
      totalSalesCount,
        totalPurchase: purchase,
        totalPurchaseCount: purchaseRows.length + historicalIn.length,
        currentStock: stockData._sum.currentStock || 0,
        grossProfit: revenue - purchase,
      }
    })
  )

  const totals = branchReports.reduce((acc, b) => ({
    totalSales: acc.totalSales + b.totalSales,
    totalPurchase: acc.totalPurchase + b.totalPurchase,
    totalStock: acc.totalStock + b.currentStock,
    grossProfit: acc.grossProfit + b.grossProfit,
  }), { totalSales: 0, totalPurchase: 0, totalStock: 0, grossProfit: 0 })

  return { branches: branchReports, totals }
}

// ✅ GST report — origin: PURCHASE filter add kiya (dealer-supply/return GST claim mein nahi aana chahiye,
//    kyunki wo real supplier se GST-invoiced purchase nahi hai — internal stock movement hai)
// GST is taken from what each invoice line actually charged (StockOut.gstRate),
// not from the product master — a hearing aid billed at 0% must not show 18%.
// Only invoice lines are sales (manual stock-outs are not). Inter-state supply
// (place of supply / buyer GSTIN state ≠ branch state) is IGST, else CGST+SGST.
const stateOf = (gstin) => (/^\d\d/.test(String(gstin ?? '').trim()) ? String(gstin).trim().slice(0, 2) : null)

const loadGstSales = async (filter) => {
  const sales = await prisma.stockOut.findMany({
    where: { ...filter, invoiceId: { not: null } },
    include: {
      product: { select: { name: true, sku: true, hsnCode: true } },
      invoice: { select: { invoiceNumber: true, customerGST: true, customerName: true, placeOfSupplyCode: true } },
    },
    orderBy: { date: 'asc' },
  })
  const branchIds = [...new Set(sales.map(s => s.branchId))]
  const settings = branchIds.length
    ? await prisma.settings.findMany({ where: { branchId: { in: branchIds } }, select: { branchId: true, stateCode: true, gstin: true, placeOfSupplyCode: true } })
    : []
  const code = (v) => (/^\d{1,2}$/.test(String(v ?? '').trim()) ? String(v).trim().padStart(2, '0') : null)
  const sellerState = new Map(settings.map(st => [st.branchId, {
    seller: stateOf(st.gstin) || code(st.stateCode),
    defaultPos: code(st.placeOfSupplyCode),
  }]))
  return sales.map(s => {
    const rate = Number(s.gstRate) || 0
    const taxable = s.sellingPrice * s.quantity
    const tax = (taxable * rate) / 100
    const st = sellerState.get(s.branchId) || {}
    const seller = st.seller || null
    const buyer = s.invoice?.placeOfSupplyCode || stateOf(s.invoice?.customerGST) || st.defaultPos || seller
    const inter = !!(seller && buyer && buyer !== seller)
    return {
      s, rate, taxable, tax,
      cgst: inter ? 0 : tax / 2,
      sgst: inter ? 0 : tax / 2,
      igst: inter ? tax : 0,
    }
  })
}

export const getGSTReport = async (user, { branchId, month, year, type = 'summary' } = {}) => {
  const filter = getBranchFilter(user, branchId)

  // Dates are stored as calendar dates (UTC midnight), so the month is a UTC range.
  const startDate = new Date(Date.UTC(year, month - 1, 1))
  const endDate = new Date(Date.UTC(year, month, 0, 23, 59, 59, 999))
  filter.date = { gte: startDate, lte: endDate }

  const purchaseFilter = { ...filter, origin: 'PURCHASE' } // ✅ FIX

  if (type === 'gstr1') {
    const lines = await loadGstSales(filter)
    return lines.map(({ s, rate, taxable, tax, cgst, sgst, igst }) => ({
      invoiceNumber: s.invoice?.invoiceNumber || 'N/A',
      invoiceDate: s.date,
      customerName: s.invoice?.customerName || s.customerName || 'Consumer',
      customerGST: s.invoice?.customerGST || 'N/A',
      hsnCode: s.product?.hsnCode || 'N/A',
      productName: s.product?.name || s.productName || 'Item',
      quantity: s.quantity,
      taxableValue: taxable,
      gstRate: rate,
      cgst, sgst, igst,
      totalTax: tax,
      invoiceValue: taxable + tax,
    }))
  }

  if (type === 'gstr2') {
    const purchases = await prisma.stockIn.findMany({
      where: purchaseFilter, // ✅ FIX
      include: {
        product: { select: { name: true, sku: true, gstRate: true, hsnCode: true } },
        branch: { select: { name: true } },
        dealer: { select: { name: true, gstNumber: true } },
      },
      orderBy: { date: 'asc' },
    })

  return (await withoutDealerTransfers(purchases))
  .filter(p => p.product) // ✅ null product wale skip
  .map(p => ({
    date: p.date,
    dealerName: p.dealer?.name || 'Unknown',
    dealerGST: p.dealer?.gstNumber || 'N/A',
    hsnCode: p.product.hsnCode || 'N/A',
    productName: p.product.name,
    quantity: p.quantity,
    taxableValue: p.purchasePrice * p.quantity,
    gstRate: p.product.gstRate,
    cgst: (p.purchasePrice * p.quantity * p.product.gstRate) / 200,
    sgst: (p.purchasePrice * p.quantity * p.product.gstRate) / 200,
    igst: 0,
    totalTax: (p.purchasePrice * p.quantity * p.product.gstRate) / 100,
  }))
  }

  const [salesLines, purchaseDataRaw] = await Promise.all([
    loadGstSales(filter),
    prisma.stockIn.findMany({ where: purchaseFilter, include: { product: { select: { gstRate: true } } } }), // ✅ FIX
  ])
  const purchaseData = await withoutDealerTransfers(purchaseDataRaw)

  const salesByRate = {}
  for (const l of salesLines) {
    const r = (salesByRate[l.rate] ||= { rate: l.rate, taxableValue: 0, cgst: 0, sgst: 0, igst: 0, totalTax: 0 })
    r.taxableValue += l.taxable
    r.cgst += l.cgst
    r.sgst += l.sgst
    r.igst += l.igst
    r.totalTax += l.tax
  }

  const totalOutputTax = salesLines.reduce((sum, l) => sum + l.tax, 0)
  // Input tax is an estimate: stock-ins carry no GST column, so the product's rate is used.
  const totalInputTax = purchaseData.reduce((sum, p) => p.product ? sum + (p.purchasePrice * p.quantity * p.product.gstRate) / 100 : sum, 0)

  return {
    month, year,
    outputTax: totalOutputTax,
    inputTax: totalInputTax,
    netPayable: totalOutputTax - totalInputTax,
    byRate: Object.values(salesByRate).sort((x, y) => x.rate - y.rate),
  }
}

export const getLowStockReport = async (user, branchId) => {
  // ✅ Unaffected — branch physical stock (ProductStock) based hai, sahi hai as-is
  const filter = getBranchFilter(user, branchId)
  const stocks = await prisma.productStock.findMany({
    where: filter,
    include: {
      product: { include: { category: { select: { name: true } } } },
      branch: { select: { name: true } },
    },
  })

  return stocks
    .filter(s => s.product && s.product.isActive && s.currentStock <= s.product.minStockAlert)
    .map(s => ({
      productId: s.product.id,
      productName: s.product.name,
      sku: s.product.sku,
      category: s.product.category?.name || 'Uncategorized',
      branch: s.branch.name,
      currentStock: s.currentStock,
      minStockAlert: s.product.minStockAlert,
      shortage: s.product.minStockAlert - s.currentStock,
    }))
    .sort((a, b) => a.currentStock - b.currentStock)
}

export const downloadReport = async (user, reportType, filters) => {
  let data = []
  let headers = []

  if (reportType === 'sales') {
    const result = await getSalesReport(user, filters)
    data = result.items.map(s => ({
      Date: s.date.toLocaleDateString(),
      Product: s.product.name,
      SKU: s.product.sku,
      Category: s.product.category?.name || '',
      Branch: s.branch.name,
      Quantity: s.quantity,
      'Selling Price': s.sellingPrice,
      'Total Amount': s.sellingPrice * s.quantity,
      Customer: s.customerName || '',
      'Customer Phone': s.customerPhone || '',
    }))
    headers = ['Date', 'Product', 'SKU', 'Category', 'Branch', 'Quantity', 'Selling Price', 'Total Amount', 'Customer', 'Customer Phone']
  } else if (reportType === 'purchase') {
    const result = await getPurchaseReport(user, filters)
    data = result.items.map(p => ({
      Date: p.date.toLocaleDateString(),
      Product: p.product?.name || '-',
      SKU: p.product?.sku || '-',
      Branch: p.branch?.name || '-',
      Quantity: p.quantity,
      'Purchase Price': p.purchasePrice,
      'Total Amount': p.purchasePrice * p.quantity,
      Dealer: p.dealer?.name || '',
      'Reference No': p.referenceNo || '',
      Source: p.isHistorical ? 'Historical (Manual)' : 'Regular', // ✅ NEW — batane ke liye ye row kaha se aayi
    }))
    headers = ['Date', 'Product', 'SKU', 'Branch', 'Quantity', 'Purchase Price', 'Total Amount', 'Dealer', 'Reference No', 'Source']
  } else if (reportType === 'stock-valuation') {
    const result = await getStockValuationReport(user, filters.branchId)
    data = result.items
    headers = ['productName', 'sku', 'category', 'branch', 'currentStock', 'purchasePrice', 'sellingPrice', 'purchaseValue', 'sellingValue']
  } else if (reportType === 'low-stock') {
    data = await getLowStockReport(user, filters.branchId)
    headers = ['productName', 'sku', 'category', 'branch', 'currentStock', 'minStockAlert', 'shortage']
  } else if (reportType === 'gst') {
    const result = await getGSTReport(user, filters)
    data = Array.isArray(result) ? result : [result]
    headers = Object.keys(data[0] || {})
  }

  return generateExcelReport(data, headers, reportType)
}