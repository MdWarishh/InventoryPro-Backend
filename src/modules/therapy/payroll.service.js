// Payroll: therapist pay from session rows + fixed-salary staff, payroll runs,
// Mark paid, Send to Expenses (locks the month) and Undo send.
import prisma from '../../config/db.js'
import { lockKey } from '../../utils/stockLedger.js'
import { toPaise, toDay, istToday, monthOf, monthRange, nextMonth, formatINR, termsOn, shareOf } from '../../services/therapy/sessionMath.js'
import { therapistMonthPay, staffMonthPay, advanceCut, salaryForMonth, sumPaise } from '../../services/therapy/payroll.js'
import { httpError, isAdmin, isSuperAdmin, branchScope, writeBranch, assertBranch, audit, getSettings } from './common.js'
import { LIVE } from './sessions.service.js'

const str = (v) => (v === undefined || v === null ? null : String(v).trim() || null)
const MONTH = /^\d{4}-\d{2}$/
const checkMonth = (m) => { if (!MONTH.test(m ?? '')) throw httpError(400, 'Choose a month'); return m }
const MODES = ['CASH', 'UPI', 'BANK', 'CARD']
const STAFF_ROLES = ['Director', 'Clinic Manager', 'Receptionist', 'Patient Coordinator', 'Housekeeping', 'Office Assistant', 'Other']
const ATT = ['PRESENT', 'PAID_LEAVE', 'UNPAID_LEAVE', 'HOLIDAY', 'WEEK_OFF']
const monthLabel = (m) => new Date(`${m}-01T00:00:00Z`).toLocaleDateString('en-GB', { month: 'short', year: 'numeric', timeZone: 'UTC' })

const adminOnly = (user, what = 'do this') => { if (!isAdmin(user)) throw httpError(403, `Only an admin can ${what}`) }
async function runFor(month, db = prisma) { return db.payrollRun.findUnique({ where: { month }, include: { lines: true } }) }
export async function assertOpen(month, what = 'change') {
  const r = await runFor(month)
  if (r?.status === 'SENT') throw httpError(409, `${month} payroll is sent to Expenses (locked). You cannot ${what} it; add a correction in the next open month.`)
}

// ── Staff masters ────────────────────────────────────────────────────────────
export async function listStaff(q = {}, user) {
  const branchId = branchScope(user, q.branchId)
  return prisma.payrollStaff.findMany({
    where: { ...(branchId ? { branchId } : {}), ...(q.all === '1' ? {} : { status: 'ACTIVE' }) },
    include: { branch: { select: { id: true, name: true } }, salaries: { orderBy: { effectiveFromMonth: 'desc' } }, advances: { where: { deletedAt: null }, orderBy: { givenOn: 'desc' } } },
    orderBy: [{ status: 'asc' }, { name: 'asc' }],
  })
}

function staffData(b) {
  const d = {}
  if (b.name !== undefined) { d.name = str(b.name); if (!d.name) throw httpError(400, 'Name is required') }
  if (b.role !== undefined) { if (!STAFF_ROLES.includes(b.role)) throw httpError(400, 'Choose the role'); d.role = b.role }
  if (b.phone !== undefined) d.phone = str(b.phone)
  if (b.joinedOn !== undefined) d.joinedOn = b.joinedOn ? toDay(b.joinedOn) : null
  if (b.status !== undefined) { if (!['ACTIVE', 'INACTIVE'].includes(b.status)) throw httpError(400, 'Invalid status'); d.status = b.status }
  if (b.userId !== undefined) d.userId = str(b.userId)
  return d
}

export async function createStaff(b, user) {
  adminOnly(user, 'add staff')
  const branchId = writeBranch(user, b.branchId)
  const d = staffData(b)
  if (!d.name || !d.role) throw httpError(400, 'Name and role are required')
  const salary = toPaise(b.monthlySalary)
  if (salary <= 0) throw httpError(400, 'Enter the monthly salary')
  const from = checkMonth(b.effectiveFromMonth ?? monthOf(istToday()))
  const s = await prisma.$transaction(async (tx) => {
    const row = await tx.payrollStaff.create({ data: { ...d, branchId } })
    await tx.staffSalaryTerm.create({ data: { staffId: row.id, monthlySalaryPaise: salary, effectiveFromMonth: from, createdById: user.id } })
    await audit({ entity: 'STAFF', entityId: row.id, action: 'CREATE', user, newValue: { ...row, monthlySalaryPaise: salary, from } }, tx)
    return row
  })
  return s
}

export async function updateStaff(id, b, user) {
  adminOnly(user, 'edit staff')
  const old = await prisma.payrollStaff.findUnique({ where: { id } })
  if (!old) throw httpError(404, 'Staff not found')
  assertBranch(user, old.branchId)
  const row = await prisma.payrollStaff.update({ where: { id }, data: staffData(b) })
  await audit({ entity: 'STAFF', entityId: id, action: 'UPDATE', user, oldValue: old, newValue: row })
  return row
}

export async function changeSalary(staffId, b, user) {
  if (user?.role !== 'SUPER_ADMIN') throw httpError(403, 'Only the main admin can change a salary')
  const staff = await prisma.payrollStaff.findUnique({ where: { id: staffId } })
  if (!staff) throw httpError(404, 'Staff not found')
  assertBranch(user, staff.branchId)
  const from = checkMonth(b.effectiveFromMonth)
  await assertOpen(from, 'change salary from')
  const salary = toPaise(b.monthlySalary)
  if (salary <= 0) throw httpError(400, 'Enter the new salary')
  const row = await prisma.staffSalaryTerm.upsert({
    where: { staffId_effectiveFromMonth: { staffId, effectiveFromMonth: from } },
    create: { staffId, monthlySalaryPaise: salary, effectiveFromMonth: from, note: str(b.note), createdById: user.id },
    update: { monthlySalaryPaise: salary, note: str(b.note) },
  })
  await audit({ entity: 'SALARY', entityId: row.id, action: 'CREATE', user, newValue: row, reason: b.note })
  return row
}

export async function addAdvance(staffId, b, user) {
  adminOnly(user, 'give an advance')
  const staff = await prisma.payrollStaff.findUnique({ where: { id: staffId } })
  if (!staff) throw httpError(404, 'Staff not found')
  assertBranch(user, staff.branchId)
  const amountPaise = toPaise(b.amount), monthlyRecoveryPaise = toPaise(b.monthlyRecovery)
  if (amountPaise <= 0 || monthlyRecoveryPaise <= 0) throw httpError(400, 'Enter the advance and the monthly cut')
  if (monthlyRecoveryPaise > amountPaise) throw httpError(400, 'Monthly cut cannot be more than the advance')
  const givenOn = b.givenOn ? toDay(b.givenOn) : istToday()
  await assertOpen(monthOf(givenOn), 'add an advance to')
  const row = await prisma.staffAdvance.create({ data: { staffId, amountPaise, monthlyRecoveryPaise, givenOn, note: str(b.note), createdById: user.id } })
  await audit({ entity: 'ADVANCE', entityId: row.id, action: 'CREATE', user, newValue: row })
  return row
}

export async function deleteAdvance(id, b, user) {
  adminOnly(user, 'delete an advance')
  const a = await prisma.staffAdvance.findUnique({ where: { id }, include: { staff: true } })
  if (!a || a.deletedAt) throw httpError(404, 'Advance not found')
  assertBranch(user, a.staff.branchId)
  // Deleting would change the cut of months already sent.
  const sent = await prisma.payrollRun.findMany({ where: { status: 'SENT', month: { gte: monthOf(a.givenOn) } } })
  if (sent.some(r => advanceCut(a, r.month).cut > 0)) throw httpError(409, 'This advance was already cut in a locked month and cannot be deleted')
  await prisma.staffAdvance.update({ where: { id }, data: { deletedAt: new Date() } })
  await audit({ entity: 'ADVANCE', entityId: id, action: 'DELETE', user, oldValue: a, reason: b?.reason })
}

export async function setAttendance(b, user) {
  const staff = await prisma.payrollStaff.findUnique({ where: { id: b.staffId } })
  if (!staff) throw httpError(404, 'Staff not found')
  assertBranch(user, staff.branchId)
  const date = toDay(b.date)
  await assertOpen(monthOf(date), 'change attendance of')
  if (b.status === null || b.status === '') { await prisma.staffAttendanceDay.deleteMany({ where: { staffId: staff.id, date } }); return null }
  if (!ATT.includes(b.status)) throw httpError(400, 'Invalid attendance')
  return prisma.staffAttendanceDay.upsert({
    where: { staffId_date: { staffId: staff.id, date } },
    create: { staffId: staff.id, date, status: b.status }, update: { status: b.status },
  })
}

export async function attendanceMonth(q, user) {
  const month = checkMonth(q.month)
  const { start, end } = monthRange(month)
  const staff = await listStaff(q, user)
  const days = await prisma.staffAttendanceDay.findMany({ where: { staffId: { in: staff.map(s => s.id) }, date: { gte: start, lt: end } } })
  return { month, staff: staff.map(s => ({ id: s.id, name: s.name, role: s.role, branch: s.branch, days: Object.fromEntries(days.filter(d => d.staffId === s.id).map(d => [d.date.toISOString().slice(0, 10), d.status])) })) }
}

export async function setExtra(b, user) {
  adminOnly(user, 'change incentives')
  const staff = await prisma.payrollStaff.findUnique({ where: { id: b.staffId } })
  if (!staff) throw httpError(404, 'Staff not found')
  assertBranch(user, staff.branchId)
  const month = checkMonth(b.month)
  await assertOpen(month, 'change')
  const admissions = Number(b.admissions ?? 0)
  if (!Number.isInteger(admissions) || admissions < 0) throw httpError(400, 'Invalid admissions')
  const data = { admissions, bonusPaise: toPaise(b.bonus ?? 0), note: str(b.note) }
  return prisma.staffMonthExtra.upsert({ where: { staffId_month: { staffId: staff.id, month } }, create: { staffId: staff.id, month, ...data }, update: data })
}

export async function addAdjustment(b, user) {
  adminOnly(user, 'add a correction')
  const month = checkMonth(b.month)
  await assertOpen(month, 'add a correction to')
  if (!['THERAPIST', 'STAFF'].includes(b.personType)) throw httpError(400, 'Invalid person')
  const reason = str(b.reason); if (!reason) throw httpError(400, 'Please give a reason')
  const amountPaise = toPaise(b.amount); if (!amountPaise) throw httpError(400, 'Enter the amount (use − for a deduction)')
  const row = await prisma.payrollAdjustment.create({ data: { month, personType: b.personType, personId: b.personId, amountPaise, reason, sourceSessionId: str(b.sourceSessionId), createdById: user.id } })
  await audit({ entity: 'ADJUSTMENT', entityId: row.id, action: 'CREATE', user, newValue: row, reason })
  return row
}

// ── Computing a month ────────────────────────────────────────────────────────
async function therapistLines(month, branchId) {
  const therapists = await prisma.therapist.findMany({ where: branchId ? { branchId } : {}, include: { payTerms: true, therapies: { include: { therapyType: { select: { name: true, shortName: true } } } } } })
  const [sessions, adjustments] = await Promise.all([
    prisma.therapySession.findMany({ where: { payrollMonth: month, ...LIVE, therapistId: { in: therapists.map(t => t.id) } } }),
    prisma.payrollAdjustment.findMany({ where: { month, personType: 'THERAPIST' } }),
  ])
  const { end } = monthRange(month)
  return therapists.map(t => {
    const mine = sessions.filter(s => s.therapistId === t.id)
    const adj = adjustments.filter(a => a.personId === t.id)
    const terms = termsOn(t.payTerms, new Date(end.getTime() - 86400000))
    const pay = therapistMonthPay({ terms: t.payTerms, sessions: mine, month, adjustments: adj })
    return {
      personType: 'THERAPIST', personId: t.id, name: t.name, branchId: t.branchId, status: t.status,
      therapies: t.therapies.map(x => x.therapyType.shortName || x.therapyType.name),
      model: terms?.model ?? null, shareBp: terms?.shareBp ?? null, fixedMonthlyPaise: terms?.fixedMonthlyPaise ?? null,
      grossPaise: pay.earnedPaise, deductionsPaise: 0, additionsPaise: pay.adjustmentsPaise, netPaise: pay.netPaise,
      breakdown: { ...pay, adjustments: adj.map(a => ({ amountPaise: a.amountPaise, reason: a.reason })) },
    }
  }).filter(l => l.status === 'ACTIVE' || l.netPaise !== 0 || l.breakdown.paidSessions > 0)
}

async function staffLines(month, branchId) {
  const settings = await getSettings()
  const { start, end } = monthRange(month)
  const staff = await prisma.payrollStaff.findMany({ where: branchId ? { branchId } : {}, include: { salaries: true, advances: { where: { deletedAt: null } }, branch: { select: { name: true } } } })
  const ids = staff.map(s => s.id)
  const [days, extras, adjustments] = await Promise.all([
    prisma.staffAttendanceDay.findMany({ where: { staffId: { in: ids }, date: { gte: start, lt: end } } }),
    prisma.staffMonthExtra.findMany({ where: { staffId: { in: ids }, month } }),
    prisma.payrollAdjustment.findMany({ where: { month, personType: 'STAFF' } }),
  ])
  return staff.map(s => {
    const mine = days.filter(d => d.staffId === s.id)
    const count = (st) => mine.filter(d => d.status === st).length
    const pay = staffMonthPay({
      salaryTerms: s.salaries, month,
      days: { present: count('PRESENT'), paidLeave: count('PAID_LEAVE'), unpaidLeave: count('UNPAID_LEAVE') },
      advances: s.advances, extra: extras.find(e => e.staffId === s.id) ?? {},
      adjustments: adjustments.filter(a => a.personId === s.id),
      settings: { perDayDivisor: settings.perDayDivisor, paidLeavesPerMonth: settings.paidLeavesPerMonth, incentivePerAdmissionPaise: settings.incentivePerAdmissionPaise },
    })
    return {
      personType: 'STAFF', personId: s.id, name: s.name, role: s.role, branchId: s.branchId, branchName: s.branch.name, status: s.status,
      grossPaise: pay.salaryPaise, deductionsPaise: pay.deductionsPaise, additionsPaise: pay.additionsPaise + pay.adjustmentsPaise, netPaise: pay.netPaise,
      breakdown: pay,
    }
  }).filter(l => l.grossPaise > 0 && (l.status === 'ACTIVE' || l.netPaise !== 0))
}

/** Lines for a month: frozen copy once sent, otherwise live. Paid status merged in. */
export async function monthLines(month, branchId) {
  const run = await runFor(month)
  if (run?.status === 'SENT') {
    const lines = run.lines.map(l => ({ ...l, ...(l.breakdown?.meta ?? {}) }))
    return { run, therapists: lines.filter(l => l.personType === 'THERAPIST' && (!branchId || l.branchId === branchId)), staff: lines.filter(l => l.personType === 'STAFF' && (!branchId || l.branchId === branchId)) }
  }
  const [therapists, staff] = await Promise.all([therapistLines(month, branchId), staffLines(month, branchId)])
  const merge = (l) => {
    const saved = run?.lines.find(x => x.personType === l.personType && x.personId === l.personId)
    return { ...l, status: saved?.status ?? 'PENDING', paidOn: saved?.paidOn ?? null, mode: saved?.mode ?? null }
  }
  return { run, therapists: therapists.map(merge), staff: staff.map(merge) }
}

const frozen = (l) => ({
  personType: l.personType, personId: l.personId, grossPaise: l.grossPaise, deductionsPaise: l.deductionsPaise,
  additionsPaise: l.additionsPaise, netPaise: l.netPaise,
  breakdown: { ...l.breakdown, meta: { name: l.name, role: l.role ?? null, branchId: l.branchId, branchName: l.branchName ?? null, model: l.model ?? null, shareBp: l.shareBp ?? null, therapies: l.therapies ?? null, fixedMonthlyPaise: l.fixedMonthlyPaise ?? null } },
})

export async function markPaid(b, user) {
  adminOnly(user, 'mark salary paid')
  const month = checkMonth(b.month)
  if (!['THERAPIST', 'STAFF'].includes(b.personType)) throw httpError(400, 'Invalid person')
  const paid = b.status !== 'PENDING'
  if (paid && !MODES.includes(b.mode)) throw httpError(400, 'Choose how it was paid')
  const { therapists, staff } = await monthLines(month)
  const line = [...therapists, ...staff].find(l => l.personType === b.personType && l.personId === b.personId)
  if (!line) throw httpError(404, 'Not on this payroll')
  assertBranch(user, line.branchId)
  return prisma.$transaction(async (tx) => {
    await lockKey(tx, `payroll:${month}`)
    const run = await tx.payrollRun.upsert({ where: { month }, create: { month }, update: {} })
    const data = { status: paid ? 'PAID' : 'PENDING', paidOn: paid ? (b.paidOn ? toDay(b.paidOn) : istToday()) : null, mode: paid ? b.mode : null }
    const existing = await tx.payrollLine.findUnique({ where: { runId_personType_personId: { runId: run.id, personType: b.personType, personId: b.personId } } })
    const row = existing
      ? await tx.payrollLine.update({ where: { id: existing.id }, data: run.status === 'SENT' ? data : { ...frozen(line), ...data } })
      : await tx.payrollLine.create({ data: { runId: run.id, ...frozen(line), ...data } })
    await audit({ entity: 'PAYROLL_LINE', entityId: row.id, action: 'UPDATE', user, oldValue: existing, newValue: row }, tx)
    return row
  })
}

export async function sendToExpenses(b, user) {
  if (user?.role !== 'SUPER_ADMIN') throw httpError(403, 'Only the main admin can send payroll to Expenses (it covers all branches)')
  const month = checkMonth(b.month)
  if (month >= monthOf(istToday()) && !b.force) throw httpError(400, `${monthLabel(month)} is not over yet. Send it after the month ends.`)
  return prisma.$transaction(async (tx) => {
    await lockKey(tx, `payroll:${month}`)
    const existing = await tx.payrollRun.findUnique({ where: { month }, include: { lines: true } })
    if (existing?.status === 'SENT') throw httpError(409, `${monthLabel(month)} payroll is already sent to Expenses.`)
    const [therapists, staff] = await Promise.all([therapistLines(month), staffLines(month)])
    const tTotal = sumPaise(therapists), sTotal = sumPaise(staff)
    const run = existing ?? await tx.payrollRun.create({ data: { month } })
    const date = new Date(monthRange(month).end.getTime() - 86400000)
    const mk = (title, paise) => tx.expense.create({ data: {
      title, amount: paise / 100, category: 'Salary', paymentMethod: 'BANK', date, branchId: null, createdBy: user.id,
      notes: `Payroll ${month} (run ${run.id}). Created by Staff Salary → Send to Expenses.`,
    } })
    const e1 = await mk(`Salaries – Therapists – ${monthLabel(month)}`, tTotal)
    const e2 = await mk(`Salaries – Staff – ${monthLabel(month)}`, sTotal)
    for (const l of [...therapists, ...staff]) {
      const saved = existing?.lines.find(x => x.personType === l.personType && x.personId === l.personId)
      const data = frozen(l)
      if (saved) await tx.payrollLine.update({ where: { id: saved.id }, data })
      else await tx.payrollLine.create({ data: { runId: run.id, ...data } })
    }
    // Lines of people no longer on the payroll are removed (keeps totals = Σ lines).
    const keep = new Set([...therapists, ...staff].map(l => `${l.personType}|${l.personId}`))
    for (const l of existing?.lines ?? []) if (!keep.has(`${l.personType}|${l.personId}`)) await tx.payrollLine.delete({ where: { id: l.id } })
    const updated = await tx.payrollRun.update({
      where: { id: run.id },
      data: { status: 'SENT', therapistTotalPaise: tTotal, staffTotalPaise: sTotal, sentAt: new Date(), sentById: user.id, finalisedAt: new Date(), expenseIds: [e1.id, e2.id] },
    })
    await audit({ entity: 'PAYROLL_RUN', entityId: run.id, action: 'SEND', user, newValue: { month, therapistTotalPaise: tTotal, staffTotalPaise: sTotal, expenseIds: [e1.id, e2.id] } }, tx)
    return updated
  })
}

export async function undoSend(b, user) {
  if (!isSuperAdmin(user)) throw httpError(403, 'Only the super admin can undo a sent payroll')
  const month = checkMonth(b.month)
  const reason = str(b.reason); if (!reason) throw httpError(400, 'Please give a reason')
  return prisma.$transaction(async (tx) => {
    await lockKey(tx, `payroll:${month}`)
    const run = await tx.payrollRun.findUnique({ where: { month } })
    if (run?.status !== 'SENT') throw httpError(409, 'This month is not sent')
    if (run.expenseIds.length) await tx.expense.deleteMany({ where: { id: { in: run.expenseIds } } })
    const updated = await tx.payrollRun.update({ where: { id: run.id }, data: { status: 'DRAFT', sentAt: null, sentById: null, expenseIds: [] } })
    await audit({ entity: 'PAYROLL_RUN', entityId: run.id, action: 'UNDO_SEND', user, oldValue: run, newValue: updated, reason }, tx)
    return updated
  })
}

// ── Screens ──────────────────────────────────────────────────────────────────
async function monthTotals(month, branchId) {
  const { therapists, staff } = await monthLines(month, branchId)
  return { month, therapistsPaise: sumPaise(therapists), staffPaise: sumPaise(staff) }
}

export async function dashboard(q = {}, user) {
  const month = checkMonth(q.month || monthOf(istToday()))
  const branchId = branchScope(user, q.branchId)
  const { run, therapists, staff } = await monthLines(month, branchId)
  const t = sumPaise(therapists), s = sumPaise(staff)
  const lines = [...therapists, ...staff]
  const paid = lines.filter(l => l.status === 'PAID')
  // Year so far (from the first month that has any payroll data)
  const year = month.slice(0, 4)
  const months = []
  for (let m = `${year}-01`; m <= month; m = nextMonth(m)) months.push(m)
  const series = []
  for (const m of months) series.push(await monthTotals(m, branchId))
  const active = series.filter(x => x.therapistsPaise || x.staffPaise)
  const prev = series.length > 1 ? series[series.length - 2] : null
  const pct = therapists.filter(l => l.model && l.model !== 'FIXED')
  const billed = pct.reduce((a, l) => a + (l.breakdown.billedPaise ?? 0), 0)
  const paidPct = sumPaise(pct)
  return {
    month, status: run?.status ?? 'DRAFT', sentAt: run?.sentAt ?? null,
    totalPaise: t + s, therapistsPaise: t, staffPaise: s,
    previous: prev ? { month: prev.month, totalPaise: prev.therapistsPaise + prev.staffPaise } : null,
    paidPaise: sumPaise(paid), pendingPaise: t + s - sumPaise(paid), pendingCount: lines.length - paid.length,
    paidSessions: therapists.reduce((a, l) => a + (l.breakdown.paidSessions ?? 0), 0),
    yearSoFar: {
      from: active[0]?.month ?? month, to: month,
      therapistsPaise: sumPaise(active, 'therapistsPaise'), staffPaise: sumPaise(active, 'staffPaise'),
    },
    series: active,
    clinicKeeps: { billedPaise: billed, paidPaise: paidPct, keepsPaise: billed - paidPct, percent: billed ? Math.round(((billed - paidPct) * 1000) / billed) / 10 : null, sessions: pct.reduce((a, l) => a + (l.breakdown.paidSessions ?? 0), 0) },
    therapists, staff,
  }
}

/** Therapist salary page: per-child rows grouped by the saved fee and share. */
export async function therapistSalary(therapistId, q = {}, user) {
  const month = checkMonth(q.month || monthOf(istToday()))
  const t = await prisma.therapist.findUnique({ where: { id: therapistId }, include: { payTerms: { orderBy: [{ effectiveFrom: 'desc' }, { createdAt: 'desc' }] } } })
  if (!t) throw httpError(404, 'Therapist not found')
  assertBranch(user, t.branchId)
  const { run, therapists } = await monthLines(month)
  const line = therapists.find(l => l.personId === therapistId) ?? null
  const sessions = await prisma.therapySession.findMany({
    where: { therapistId, payrollMonth: month, ...LIVE },
    include: { child: { select: { id: true, code: true, name: true } }, therapyType: { select: { name: true, isAssessment: true } } },
    orderBy: [{ date: 'asc' }, { startTime: 'asc' }],
  })
  const groups = new Map()
  for (const s of sessions) {
    const k = `${s.childId}|${s.therapyTypeId}|${s.feePerSessionPaise}|${s.shareBp}|${s.payModel}`
    const g = groups.get(k) ?? { child: s.child, therapy: s.therapyType.name, isAssessment: s.therapyType.isAssessment, feePaise: s.feePerSessionPaise, shareBp: s.shareBp, payModel: s.payModel, perSessionPaise: s.shareBp ? shareOf(s.feePerSessionPaise, s.shareBp) : null, sessions: 0, unpaid: 0, earningPaise: 0, from: s.date, to: s.date }
    if (s.countsForPay) { g.sessions++; g.earningPaise += s.therapistEarningPaise } else g.unpaid++
    g.to = s.date
    groups.set(k, g)
  }
  const rows = [...groups.values()].sort((a, b) => a.child.name.localeCompare(b.child.name) || new Date(a.from) - new Date(b.from))
  const childIds = [...new Set(sessions.map(s => s.childId))]
  const rateChanges = childIds.length ? await prisma.childTherapistRate.findMany({ where: { childId: { in: childIds }, OR: [{ therapistId }, { therapistId: null }] }, include: { child: { select: { name: true } } }, orderBy: { effectiveFrom: 'desc' }, take: 30 }) : []
  const year = month.slice(0, 4)
  let yearEarned = 0
  for (let m = `${year}-01`; m <= month; m = nextMonth(m)) {
    const l = (await monthLines(m)).therapists.find(x => x.personId === therapistId)
    yearEarned += l?.netPaise ?? 0
  }
  const saved = run?.lines.find(l => l.personType === 'THERAPIST' && l.personId === therapistId)
  return {
    therapist: t, month, runStatus: run?.status ?? 'DRAFT', line, rows,
    totals: { sessions: rows.reduce((a, r) => a + r.sessions, 0), billedPaise: rows.reduce((a, r) => a + (r.sessions ? r.feePaise * r.sessions : 0), 0), earningPaise: rows.reduce((a, r) => a + r.earningPaise, 0), children: new Set(rows.map(r => r.child.id)).size },
    payment: { status: saved?.status ?? 'PENDING', paidOn: saved?.paidOn ?? null, mode: saved?.mode ?? null },
    yearEarnedPaise: yearEarned, rateChanges, payTerms: t.payTerms,
  }
}

export async function staffSalary(q = {}, user) {
  const month = checkMonth(q.month || monthOf(istToday()))
  const branchId = branchScope(user, q.branchId)
  const { run, staff } = await monthLines(month, branchId)
  const list = await listStaff({ branchId: q.branchId, all: '1' }, user)
  const settings = await getSettings()
  const { start, end } = monthRange(month)
  let sundays = 0
  for (let d = start.getTime(); d < end.getTime(); d += 86400000) if (new Date(d).getUTCDay() === 0) sundays++
  return {
    month, runStatus: run?.status ?? 'DRAFT', workingDays: monthRange(month).days - sundays,
    lines: staff, totals: {
      grossPaise: sumPaise(staff, 'grossPaise'), deductionsPaise: sumPaise(staff, 'deductionsPaise'),
      additionsPaise: sumPaise(staff, 'additionsPaise'), netPaise: sumPaise(staff),
    },
    staff: list.map(s => ({
      ...s, currentSalaryPaise: salaryForMonth(s.salaries, month),
      advances: s.advances.map(a => ({ ...a, ...advanceCut(a, month) })),
    })),
    rules: { perDayDivisor: settings.perDayDivisor, paidLeavesPerMonth: settings.paidLeavesPerMonth, incentivePerAdmissionPaise: settings.incentivePerAdmissionPaise },
  }
}

export { STAFF_ROLES, formatINR }
