import prisma from '../../config/db.js'
import { startOfMonth, endOfMonth, startOfDay, endOfDay } from 'date-fns'
import { startOfDayFromInput, endOfDayFromInput } from '../../utils/stockLedger.js'

// "To" dates are inclusive of the whole day (previously `lte <date>` = midnight,
// which silently dropped every expense recorded on the last day of a range).
const parseDateRange = (startDate, endDate) => ({
  gte: startOfDayFromInput(startDate),
  lte: endOfDayFromInput(endDate),
})

// Branch scope for reads. A non-super-admin always sees exactly their own branch;
// one with no branch sees only branch-less records — never every branch.
const branchScope = (user, requestedBranchId) =>
  user.role === 'SUPER_ADMIN' ? (requestedBranchId || undefined) : (user.branchId ?? null)

// Expense dates are stored as date-only values (UTC midnight), so month / year
// bounds are computed in UTC to match regardless of the server timezone.
const utcMonthRange = (y, m) => ({
  gte: new Date(Date.UTC(y, m, 1)),
  lte: new Date(Date.UTC(y, m + 1, 1) - 1),
})

const currentMonthRange = () => {
  const now = new Date()
  return { gte: startOfMonth(now), lte: endOfMonth(now) }
}

// ─── Flexible date filter, shared by getExpenses() and getExpenseStats() ───
// Priority (highest first):
//   1. startDate / endDate  → any explicit custom range (history filters,
//      "last month", month-to-month range picked in the UI, etc.)
//   2. month + year         → a single selected month
//   3. year only            → the whole year
//   4. nothing supplied     → current month (so as soon as the 1st of a new
//      month arrives, "current" stats/list naturally reset to that month's
//      — empty — data instead of showing last month's numbers)
const resolveDateFilter = ({ startDate, endDate, month, year, all }) => {
  if (startDate || endDate) return parseDateRange(startDate, endDate)
  // History view: no date restriction at all (paginated).
  if (all === 'true' || all === true) return undefined

  if (month && year) return utcMonthRange(Number(year), Number(month) - 1)

  if (year) {
    return {
      gte: new Date(Date.UTC(Number(year), 0, 1)),
      lte: new Date(Date.UTC(Number(year) + 1, 0, 1) - 1),
    }
  }

  return currentMonthRange()
}

// Can this user modify (edit/delete) this particular expense?
// - SUPER_ADMIN / BRANCH_ADMIN: always
// - The person who created it: always
// - Anyone else (STAFF): only if their Permission row for EXPENSES has
//   canEdit / canDelete set to true
const canModifyExpense = (user, expense, action) => {
  if (user.role === 'SUPER_ADMIN' || user.role === 'BRANCH_ADMIN') return true
  if (expense.createdBy === user.id) return true

  const perms = user.permissions || []
  const perm = perms.find((p) => p.module === 'EXPENSES')
  if (action === 'edit') return Boolean(perm?.canEdit)
  if (action === 'delete') return Boolean(perm?.canDelete)
  return false
}

export const createExpense = async (data, user) => {
  if (!data.amount || isNaN(data.amount) || Number(data.amount) <= 0) {
    throw { statusCode: 400, message: 'Amount is required and must be a positive number.' }
  }
  return prisma.expense.create({
    data: {
      title: data.title || null,
      amount: Number(data.amount),
      category: data.category || null,
      paymentMethod: data.paymentMethod || 'CASH',
      notes: data.notes || null,
      // Date not sent from the frontend? Default to "today" (the day it's actually added)
      date: data.date ? new Date(data.date) : new Date(),
      branchId: user.branchId || null,
      createdBy: user.id,
    },
  })
}

export const getExpenses = async (query, user) => {
  const {
    startDate,
    endDate,
    month,
    year,
    category,
    paymentMethod,
    page = 1,
    limit = 50,
    all,
    search,
    branchId, // SUPER_ADMIN selected branch
  } = query

  const take = Math.min(Math.max(Number(limit) || 50, 1), 200)
  const dateFilter = resolveDateFilter({ startDate, endDate, month, year, all })
  const where = {
    branchId: branchScope(user, branchId),
    ...(dateFilter && { date: dateFilter }),
    ...(search && {
      OR: [
        { title: { contains: search, mode: 'insensitive' } },
        { notes: { contains: search, mode: 'insensitive' } },
        { category: { contains: search, mode: 'insensitive' } },
      ],
    }),
    ...(category && { category }),
    ...(paymentMethod && { paymentMethod }),
  }

  const [expenses, total] = await Promise.all([
    prisma.expense.findMany({
      where,
      orderBy: [{ date: 'desc' }, { createdAt: 'desc' }],
      skip: (Number(page) - 1) * take,
      take,
      include: {
        createdByUser: { select: { id: true, name: true } },
        branch: { select: { id: true, name: true } },
      },
    }),
    prisma.expense.count({ where }),
  ])

  return { expenses, total, page: Number(page), limit: take, pages: Math.ceil(total / take) }
}

export const getExpenseById = async (id, user) => {
  const expense = await prisma.expense.findUnique({
    where: { id },
    include: { createdByUser: { select: { id: true, name: true } } },
  })
  if (!expense) throw { statusCode: 404, message: 'Expense not found.' }
  if (user.role !== 'SUPER_ADMIN' && expense.branchId !== (user.branchId ?? null)) {
    throw { statusCode: 403, message: 'Access denied.' }
  }
  return expense
}

export const updateExpense = async (id, data, user) => {
  const expense = await prisma.expense.findUnique({ where: { id } })
  if (!expense) throw { statusCode: 404, message: 'Expense not found.' }
  if (!canModifyExpense(user, expense, 'edit'))
    throw { statusCode: 403, message: 'Access denied.' }
  if (user.role !== 'SUPER_ADMIN' && expense.branchId !== (user.branchId ?? null))
    throw { statusCode: 403, message: 'Access denied.' }
  if (data.amount !== undefined && (isNaN(data.amount) || Number(data.amount) <= 0))
    throw { statusCode: 400, message: 'Amount must be a positive number.' }

  // `undefined` keeps the stored value; an explicit empty string clears an optional field.
  const opt = (v, cur) => (v === undefined ? cur : (v === '' ? null : v))
  return prisma.$transaction(async (tx) => {
    const updated = await tx.expense.update({
      where: { id },
      data: {
        title: opt(data.title, expense.title),
        amount: data.amount !== undefined ? Number(data.amount) : expense.amount,
        category: opt(data.category, expense.category),
        paymentMethod: data.paymentMethod || expense.paymentMethod,
        notes: opt(data.notes, expense.notes),
        date: data.date ? new Date(data.date) : expense.date,
      },
    })
    // Audit trail for edits, mirroring EXPENSE_DELETED.
    await tx.activityLog.create({
      data: {
        userId: user.id,
        branchId: expense.branchId,
        action: 'EXPENSE_UPDATED',
        module: 'EXPENSES',
        details: JSON.parse(JSON.stringify({ id, before: expense, after: updated })),
      },
    })
    return updated
  })
}

export const deleteExpense = async (id, user) => {
  const expense = await prisma.expense.findUnique({ where: { id } })
  if (!expense) throw { statusCode: 404, message: 'Expense not found.' }
  if (!canModifyExpense(user, expense, 'delete'))
    throw { statusCode: 403, message: 'Access denied.' }
  // Branch isolation — a branch user can never delete another branch's expense
  // via a direct API call, even with the delete permission.
  if (user.role !== 'SUPER_ADMIN' && expense.branchId !== (user.branchId ?? null))
    throw { statusCode: 403, message: 'Access denied.' }

  await prisma.$transaction([
    // Audit trail: full snapshot of what was deleted, by whom.
    prisma.activityLog.create({
      data: {
        userId: user.id,
        branchId: expense.branchId,
        action: 'EXPENSE_DELETED',
        module: 'EXPENSES',
        details: JSON.parse(JSON.stringify(expense)),
      },
    }),
    prisma.expense.delete({ where: { id } }),
  ])
}

export const getExpenseStats = async (query, user) => {
  const {
    month,
    year,
    startDate,
    endDate,
    branchId, // SUPER_ADMIN selected branch
  } = query

  const dateFilter = resolveDateFilter({ startDate, endDate, month, year, all: query.all })

  const where = {
    branchId: branchScope(user, branchId),
    ...(dateFilter && { date: dateFilter }),
  }

  const expenses = await prisma.expense.findMany({
    where,
    select: { amount: true, category: true, paymentMethod: true, date: true },
  })

  if (expenses.length === 0) {
    return {
      total: 0,
      count: 0,
      todayTotal: 0,
      averageDaily: 0,
      highestDay: null,
      categoryBreakdown: [],
      paymentMethodBreakdown: [],
      dailyBreakdown: [],
    }
  }

  const total = expenses.reduce((sum, e) => sum + e.amount, 0)

  const todayStart = startOfDay(new Date())
  const todayEnd = endOfDay(new Date())
  const todayTotal = expenses
    .filter((e) => e.date >= todayStart && e.date <= todayEnd)
    .reduce((sum, e) => sum + e.amount, 0)

  const dailyMap = {}
  for (const e of expenses) {
    const key = e.date.toISOString().split('T')[0]
    dailyMap[key] = (dailyMap[key] || 0) + e.amount
  }
  const dailyBreakdown = Object.entries(dailyMap)
    .map(([date, amount]) => ({ date, amount }))
    .sort((a, b) => a.date.localeCompare(b.date))

  const uniqueDays = dailyBreakdown.length
  const averageDaily = uniqueDays > 0 ? total / uniqueDays : 0
  const highestDay = dailyBreakdown.reduce(
    (max, d) => (d.amount > (max?.amount || 0) ? d : max),
    null
  )

  const categoryMap = {}
  for (const e of expenses) {
    const key = e.category || 'Uncategorized'
    categoryMap[key] = (categoryMap[key] || 0) + e.amount
  }
  const categoryBreakdown = Object.entries(categoryMap)
    .map(([category, amount]) => ({ category, amount }))
    .sort((a, b) => b.amount - a.amount)

  const pmMap = {}
  for (const e of expenses) {
    pmMap[e.paymentMethod] = (pmMap[e.paymentMethod] || 0) + e.amount
  }
  const paymentMethodBreakdown = Object.entries(pmMap)
    .map(([method, amount]) => ({ method, amount }))
    .sort((a, b) => b.amount - a.amount)

  return {
    total: Math.round(total * 100) / 100,
    count: expenses.length,
    todayTotal: Math.round(todayTotal * 100) / 100,
    averageDaily: Math.round(averageDaily * 100) / 100,
    highestDay,
    categoryBreakdown,
    paymentMethodBreakdown,
    dailyBreakdown,
  }
}