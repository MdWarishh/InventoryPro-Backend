// Child and therapist profiles — every number is counted from session rows.
import prisma from '../../config/db.js'
import { istToday, monthOf, toDay } from '../../services/therapy/sessionMath.js'
import { httpError, branchScope, assertBranch, getSettings } from './common.js'
import { withCounters, LIVE, sessionInclude } from './sessions.service.js'

const ATTENDED = (s) => s.attendance === 'PRESENT' || s.attendance === 'MAKEUP'
const SCHEDULED = (s) => s.attendance !== 'CANCELLED_BY_CLINIC' && s.attendance !== 'RESCHEDULED'
const WEEKDAYS = ['', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']

/** Attendance % = (present + make-up) / (scheduled, excluding clinic cancellations). */
export function attendancePercent(rows) {
  const denom = rows.filter(SCHEDULED).length
  return denom ? Math.round((rows.filter(ATTENDED).length * 1000) / denom) / 10 : null
}

const yearOf = (month) => month.slice(0, 4)
/** The 12 months ending with `month` (so January still shows last year). */
const last12 = (month) => {
  const [y, m] = month.split('-').map(Number)
  return Array.from({ length: 12 }, (_, i) => new Date(Date.UTC(y, m - 12 + i, 1)).toISOString().slice(0, 7))
}

/** Package money: paid from payments, due = amount − paid. */
export async function packagesWithMoney(where) {
  const pkgs = await withCounters(await prisma.therapyPackage.findMany({
    where: { deletedAt: null, ...where },
    include: { therapyType: { select: { id: true, name: true } }, child: { select: { id: true, code: true, name: true, parentName: true, phone: true, whatsappPhone: true } } },
    orderBy: [{ startDate: 'desc' }, { createdAt: 'desc' }],
  }))
  if (!pkgs.length) return []
  const ids = pkgs.map(p => p.id)
  const [pays, therapists] = await Promise.all([
    prisma.therapyPayment.findMany({ where: { packageId: { in: ids }, deletedAt: null }, orderBy: { paidOn: 'desc' } }),
    prisma.therapist.findMany({ where: { id: { in: pkgs.map(p => p.therapistId).filter(Boolean) } }, select: { id: true, name: true } }),
  ])
  return pkgs.map(p => {
    const mine = pays.filter(x => x.packageId === p.id)
    const paid = mine.reduce((a, x) => a + x.amountPaise, 0)
    return {
      ...p, therapist: therapists.find(t => t.id === p.therapistId) ?? null,
      amountPaidPaise: paid, amountDuePaise: p.status === 'CANCELLED' ? 0 : Math.max(0, p.amountTotalPaise - paid),
      lastPayment: mine[0] ? { paidOn: mine[0].paidOn, amountPaise: mine[0].amountPaise, mode: mine[0].mode } : null,
    }
  })
}

// ── Child ────────────────────────────────────────────────────────────────────
export async function childProfile(id, q = {}, user) {
  const child = await prisma.child.findUnique({ where: { id }, include: { branch: { select: { id: true, name: true } } } })
  if (!child) throw httpError(404, 'Child not found')
  assertBranch(user, child.branchId)
  const month = q.month || monthOf(istToday())
  const year = yearOf(month)

  const [sessions, packages, schedule, goals, notes, reminders, unlinkedPayments] = await Promise.all([
    prisma.therapySession.findMany({ where: { childId: id, ...LIVE }, include: sessionInclude, orderBy: [{ date: 'desc' }, { startTime: 'desc' }] }),
    packagesWithMoney({ childId: id }),
    prisma.weeklySchedule.findMany({ where: { childId: id, OR: [{ activeTo: null }, { activeTo: { gte: istToday() } }] }, include: { therapyType: { select: { id: true, name: true } }, therapist: { select: { id: true, name: true } } }, orderBy: [{ weekday: 'asc' }, { startTime: 'asc' }] }),
    prisma.therapyGoal.findMany({ where: { childId: id }, orderBy: [{ createdAt: 'asc' }] }),
    prisma.progressNote.findMany({ where: { childId: id }, orderBy: { date: 'asc' } }),
    prisma.remindersLog.findMany({ where: { childId: id }, orderBy: { sentAt: 'desc' }, take: 20 }),
    prisma.therapyPayment.findMany({ where: { childId: id, packageId: null, deletedAt: null } }),
  ])

  const inMonth = sessions.filter(s => s.payrollMonth === month)
  const inYear = sessions.filter(s => s.payrollMonth.startsWith(`${year}-`))
  const perMonth = last12(month).map(m => ({ month: m, sessions: sessions.filter(s => s.payrollMonth === m && s.countsAsSession).length }))

  // Estimated end date of a running package: sessions left ÷ weekly plan.
  const today = istToday()
  const planFor = (therapyTypeId) => schedule.filter(s => s.therapyTypeId === therapyTypeId)
  const estEnd = (p) => {
    const plan = planFor(p.therapyTypeId)
    if (!plan.length || p.left <= 0 || p.status !== 'ACTIVE') return null
    let left = p.left, d = new Date(today.getTime())
    for (let i = 0; i < 400 && left > 0; i++) {
      d = new Date(d.getTime() + 86400000)
      const wd = d.getUTCDay() === 0 ? 7 : d.getUTCDay()
      left -= plan.filter(s => s.weekday === wd).length
    }
    return left <= 0 ? d.toISOString().slice(0, 10) : null
  }
  const settings = await getSettings()
  const packagesOut = packages.map(p => ({
    ...p,
    schedule: planFor(p.therapyTypeId).map(s => `${WEEKDAYS[s.weekday]} ${s.startTime}`).join(', '),
    scheduleTherapist: planFor(p.therapyTypeId)[0]?.therapist?.name ?? null,
    estimatedEnd: estEnd(p),
    lastReminder: reminders.find(r => r.packageId === p.id) ?? null,
    needsReminder: p.state === 'ENDING' || p.state === 'FINISHED' || p.amountDuePaise > 0,
  }))

  return {
    child, month, year, settings: { packageAlertThreshold: settings.packageAlertThreshold },
    kpis: {
      sessionsMonth: inMonth.filter(s => s.countsAsSession).length,
      sessionsYear: inYear.filter(s => s.countsAsSession).length,
      attendancePercent: attendancePercent(inYear),
      amountDuePaise: packagesOut.reduce((a, p) => a + p.amountDuePaise, 0),
      unlinkedPaidPaise: unlinkedPayments.reduce((a, x) => a + x.amountPaise, 0),
    },
    perMonth, packages: packagesOut, schedule, goals, notes, reminders,
    sessions,
  }
}

// ── Therapist ────────────────────────────────────────────────────────────────
export async function therapistProfile(id, q = {}, user) {
  const t = await prisma.therapist.findUnique({
    where: { id },
    include: { therapies: { include: { therapyType: { select: { id: true, name: true } } } }, branch: { select: { id: true, name: true } } },
  })
  if (!t) throw httpError(404, 'Therapist not found')
  assertBranch(user, t.branchId)
  const month = q.month || monthOf(istToday())
  const year = yearOf(month)
  const rows = await prisma.therapySession.findMany({
    where: { therapistId: id, payrollMonth: { startsWith: `${year}-` }, ...LIVE },
    include: { child: { select: { id: true, code: true, name: true } }, therapyType: { select: { id: true, name: true, isAssessment: true, isGroup: true } } },
    orderBy: [{ date: 'asc' }, { startTime: 'asc' }],
  })
  const counted = rows.filter(s => s.countsAsSession)
  const perMonthCounts = await prisma.therapySession.groupBy({ by: ['payrollMonth'], where: { therapistId: id, countsAsSession: true, payrollMonth: { in: last12(month) }, ...LIVE }, _count: { _all: true } })
  const inMonth = counted.filter(s => s.payrollMonth === month)
  const monthAll = rows.filter(s => s.payrollMonth === month)

  // First-ever session with this therapist → "new this month"
  const firsts = await prisma.therapySession.groupBy({ by: ['childId'], where: { therapistId: id, countsAsSession: true, ...LIVE }, _min: { date: true } })
  const firstById = Object.fromEntries(firsts.map(f => [f.childId, f._min.date]))
  const monthStart = toDay(`${month}-01`)

  const childIds = [...new Set(counted.map(s => s.childId))]
  const goals = childIds.length ? await prisma.therapyGoal.findMany({ where: { childId: { in: childIds } }, orderBy: { updatedAt: 'desc' } }) : []
  const children = childIds.map(cid => {
    const mine = counted.filter(s => s.childId === cid)
    const m = mine.filter(s => s.payrollMonth === month)
    const mix = {}
    for (const s of mine) mix[s.therapyType.name] = (mix[s.therapyType.name] ?? 0) + 1
    const goal = goals.find(g => g.childId === cid && (g.therapistId === id || !g.therapistId) && g.status !== 'DROPPED')
    return {
      child: mine[0].child,
      therapy: Object.entries(mix).sort((a, b) => b[1] - a[1])[0][0],
      sessionsMonth: m.length, sessionsYear: mine.length,
      lastSession: mine[mine.length - 1].date,
      goal: goal ? { title: goal.title, status: goal.status, progressPercent: goal.progressPercent } : null,
    }
  }).sort((a, b) => b.sessionsMonth - a.sessionsMonth || b.sessionsYear - a.sessionsYear)

  const mix = {}
  for (const s of inMonth) mix[s.therapyType.name] = (mix[s.therapyType.name] ?? 0) + 1
  const days = new Set(inMonth.map(s => s.date.toISOString())).size
  return {
    therapist: t, month, year,
    kpis: {
      sessionsMonth: inMonth.length, sessionsYear: counted.length,
      activeChildren: new Set(inMonth.map(s => s.childId)).size,
      newChildren: Object.entries(firstById).filter(([cid, d]) => d >= monthStart && monthOf(d) === month && inMonth.some(s => s.childId === cid)).length,
      assessmentsMonth: inMonth.filter(s => s.therapyType.isAssessment).length,
      assessmentsYear: counted.filter(s => s.therapyType.isAssessment).length,
      absencesMonth: monthAll.filter(s => s.attendance.startsWith('ABSENT')).length,
      avgPerDay: days ? Math.round((inMonth.length * 10) / days) / 10 : 0,
    },
    children,
    perMonth: last12(month).map(m => ({ month: m, sessions: perMonthCounts.find(c => c.payrollMonth === m)?._count._all ?? 0 })),
    mix: Object.entries(mix).map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count),
    assessments: inMonth.filter(s => s.therapyType.isAssessment).map(s => ({ date: s.date, child: s.child, therapy: s.therapyType.name })).reverse(),
  }
}

/** Therapist list with this month's counts (list page). */
export async function therapistList(q = {}, user) {
  const branchId = branchScope(user, q.branchId)
  const month = q.month || monthOf(istToday())
  const list = await prisma.therapist.findMany({
    where: branchId ? { branchId } : {},
    include: { therapies: { include: { therapyType: { select: { id: true, name: true, shortName: true } } } }, branch: { select: { id: true, name: true } }, payTerms: { orderBy: { effectiveFrom: 'desc' } } },
    orderBy: [{ status: 'asc' }, { name: 'asc' }],
  })
  const counts = await prisma.therapySession.groupBy({ by: ['therapistId'], where: { payrollMonth: month, countsAsSession: true, ...LIVE, ...(branchId ? { branchId } : {}) }, _count: { _all: true } })
  const kids = await prisma.therapySession.findMany({ where: { payrollMonth: month, countsAsSession: true, ...LIVE, ...(branchId ? { branchId } : {}) }, select: { therapistId: true, childId: true }, distinct: ['therapistId', 'childId'] })
  return list.map(t => ({
    ...t,
    sessionsMonth: counts.find(c => c.therapistId === t.id)?._count._all ?? 0,
    childrenMonth: kids.filter(k => k.therapistId === t.id).length,
  }))
}

// ── Goals & notes (child timeline) ───────────────────────────────────────────
const GOAL_STATUS = ['NOT_STARTED', 'IN_PROGRESS', 'ACHIEVED', 'DROPPED']
const NOTE_TYPES = ['ASSESSMENT', 'PROGRESS_REPORT', 'REASSESSMENT', 'NOTE']
const str = (v) => (v === undefined || v === null ? null : String(v).trim() || null)

function goalData(b) {
  const d = {}
  if (b.title !== undefined) { d.title = str(b.title); if (!d.title) throw httpError(400, 'Goal title is required') }
  for (const k of ['therapistId', 'therapyTypeId', 'notes']) if (b[k] !== undefined) d[k] = str(b[k])
  if (b.status !== undefined) { if (!GOAL_STATUS.includes(b.status)) throw httpError(400, 'Invalid goal status'); d.status = b.status }
  if (b.progressPercent !== undefined) { const n = Number(b.progressPercent); if (!(Number.isInteger(n) && n >= 0 && n <= 100)) throw httpError(400, 'Progress must be 0–100'); d.progressPercent = n }
  if (b.targetDate !== undefined) d.targetDate = b.targetDate ? toDay(b.targetDate) : null
  if (b.achievedOn !== undefined) d.achievedOn = b.achievedOn ? toDay(b.achievedOn) : null
  if (d.status === 'ACHIEVED') { d.progressPercent = 100; d.achievedOn = d.achievedOn ?? istToday() }
  return d
}
async function childFor(childId, user) {
  const c = await prisma.child.findUnique({ where: { id: childId } })
  if (!c) throw httpError(404, 'Child not found')
  assertBranch(user, c.branchId)
  return c
}
export async function addGoal(childId, b, user) { await childFor(childId, user); const d = goalData(b); if (!d.title) throw httpError(400, 'Goal title is required'); return prisma.therapyGoal.create({ data: { ...d, childId } }) }
export async function updateGoal(id, b, user) {
  const g = await prisma.therapyGoal.findUnique({ where: { id } }); if (!g) throw httpError(404, 'Goal not found')
  await childFor(g.childId, user)
  return prisma.therapyGoal.update({ where: { id }, data: goalData(b) })
}
export async function deleteGoal(id, user) {
  const g = await prisma.therapyGoal.findUnique({ where: { id } }); if (!g) throw httpError(404, 'Goal not found')
  await childFor(g.childId, user); await prisma.therapyGoal.delete({ where: { id } })
}
export async function addNote(childId, b, user) {
  await childFor(childId, user)
  if (!NOTE_TYPES.includes(b.type)) throw httpError(400, 'Choose the type')
  const title = str(b.title); if (!title) throw httpError(400, 'Title is required')
  return prisma.progressNote.create({ data: { childId, type: b.type, title, summary: str(b.summary), fileUrl: str(b.fileUrl), therapistId: str(b.therapistId), date: b.date ? toDay(b.date) : istToday() } })
}
export async function deleteNote(id, user) {
  const n = await prisma.progressNote.findUnique({ where: { id } }); if (!n) throw httpError(404, 'Not found')
  await childFor(n.childId, user); await prisma.progressNote.delete({ where: { id } })
}
