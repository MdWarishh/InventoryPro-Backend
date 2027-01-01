// Sessions Overview: therapy-wise, therapist-wise, child-wise and per-day counts
// for a month or a year. Counted sessions = rows with countsAsSession
// (Present + Make-up by default). Totals are sums of the rows shown, and are
// checked against a direct count.
import prisma from '../../config/db.js'
import { istToday, monthOf, monthRange, toDay } from '../../services/therapy/sessionMath.js'
import { httpError, branchScope } from './common.js'
import { LIVE, withCounters } from './sessions.service.js'
import { attendancePercent } from './profiles.service.js'

export async function overview(q = {}, user) {
  const branchId = branchScope(user, q.branchId)
  const month = q.month || monthOf(istToday())
  const year = month.slice(0, 4)
  const period = q.period === 'year' ? 'year' : 'month'
  const inPeriod = (s) => (period === 'year' ? true : s.payrollMonth === month)
  const bWhere = branchId ? { branchId } : {}

  const rows = await prisma.therapySession.findMany({
    where: { ...LIVE, ...bWhere, payrollMonth: { startsWith: `${year}-` } },
    select: {
      id: true, date: true, payrollMonth: true, attendance: true, countsAsSession: true, childId: true, therapistId: true, therapyTypeId: true,
      child: { select: { id: true, code: true, name: true } },
      therapist: { select: { id: true, name: true } },
      therapyType: { select: { id: true, name: true, shortName: true, isAssessment: true, position: true } },
    },
  })
  const counted = rows.filter(s => s.countsAsSession)
  const periodRows = rows.filter(inPeriod)
  const periodCounted = counted.filter(inPeriod)
  const monthCounted = counted.filter(s => s.payrollMonth === month)

  // Therapy-wise (month + year columns)
  const types = await prisma.therapyType.findMany({ orderBy: [{ position: 'asc' }, { name: 'asc' }] })
  const therapyRows = types.map(t => ({
    id: t.id, name: t.name, isAssessment: t.isAssessment,
    month: monthCounted.filter(s => s.therapyTypeId === t.id).length,
    year: counted.filter(s => s.therapyTypeId === t.id).length,
  })).filter(r => r.month || r.year || types.find(t => t.id === r.id).active)

  // Therapist-wise
  const therapists = [...new Map(rows.map(s => [s.therapistId, s.therapist])).values()]
  const therapistRows = therapists.map(t => {
    const mine = counted.filter(s => s.therapistId === t.id)
    const mix = [...new Set(mine.map(s => s.therapyType.shortName || s.therapyType.name))]
    return {
      id: t.id, name: t.name, therapies: mix,
      month: mine.filter(s => s.payrollMonth === month).length, year: mine.length,
      children: new Set(mine.filter(inPeriod).map(s => s.childId)).size,
    }
  }).filter(r => r.month || r.year).sort((a, b) => (period === 'year' ? b.year - a.year : b.month - a.month || b.year - a.year))

  // Child-wise: who took how many with which therapist
  const childMap = new Map()
  for (const s of periodCounted) {
    const c = childMap.get(s.childId) ?? { child: s.child, total: 0, byTherapist: {} }
    c.total++
    c.byTherapist[s.therapist.name] = (c.byTherapist[s.therapist.name] ?? 0) + 1
    childMap.set(s.childId, c)
  }
  const childRows = [...childMap.values()].map(c => ({
    child: c.child, total: c.total,
    byTherapist: Object.entries(c.byTherapist).map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count),
  })).sort((a, b) => b.total - a.total || a.child.name.localeCompare(b.child.name))

  // Per day (month) or per month (year)
  let perDay = []
  if (period === 'month') {
    const { start, days } = monthRange(month)
    perDay = Array.from({ length: days }, (_, i) => {
      const d = new Date(start.getTime() + i * 86400000)
      return { date: d.toISOString().slice(0, 10), weekday: d.getUTCDay(), sessions: monthCounted.filter(s => s.date.getTime() === d.getTime()).length }
    })
  } else {
    perDay = Array.from({ length: 12 }, (_, i) => {
      const m = `${year}-${String(i + 1).padStart(2, '0')}`
      return { month: m, sessions: counted.filter(s => s.payrollMonth === m).length }
    })
  }

  // KPIs
  const range = period === 'year'
    ? { start: toDay(`${year}-01-01`), end: toDay(`${Number(year) + 1}-01-01`) }
    : monthRange(month)
  const [newAdmissions, renewed, directCount, pkgs] = await Promise.all([
    prisma.child.count({ where: { ...bWhere, joinedOn: { gte: range.start, lt: range.end } } }),
    prisma.therapyPackage.count({ where: { ...bWhere, deletedAt: null, renewedFromId: { not: null }, createdAt: { gte: new Date(range.start.getTime() - 19800000), lt: new Date(range.end.getTime() - 19800000) } } }),
    prisma.therapySession.count({ where: { ...LIVE, ...bWhere, countsAsSession: true, ...(period === 'year' ? { payrollMonth: { startsWith: `${year}-` } } : { payrollMonth: month }) } }),
    withCounters(await prisma.therapyPackage.findMany({ where: { ...bWhere, deletedAt: null, status: 'ACTIVE' } })),
  ])
  const total = therapyRows.reduce((a, r) => a + (period === 'year' ? r.year : r.month), 0)
  if (total !== directCount) throw httpError(500, `Overview totals do not match (${total} vs ${directCount}). Please report this.`)
  const assessments = periodCounted.filter(s => s.therapyType.isAssessment)
  const assessMix = {}
  for (const s of assessments) { const k = s.therapyType.shortName || s.therapyType.name; assessMix[k] = (assessMix[k] ?? 0) + 1 }

  return {
    period, month, year,
    kpis: {
      totalSessions: total, totalYear: counted.length,
      activeChildren: new Set(periodCounted.map(s => s.childId)).size, newAdmissions,
      assessments: assessments.length, assessmentMix: assessMix,
      attendancePercent: attendancePercent(periodRows),
      absences: periodRows.filter(s => s.attendance.startsWith('ABSENT')).length,
      packagesRenewed: renewed,
      needRenewal: pkgs.filter(p => p.state === 'ENDING' || p.state === 'FINISHED').length,
    },
    therapyRows, therapistRows, childRows, perDay,
    totals: {
      therapyMonth: therapyRows.reduce((a, r) => a + r.month, 0), therapyYear: therapyRows.reduce((a, r) => a + r.year, 0),
      therapistMonth: therapistRows.reduce((a, r) => a + r.month, 0), therapistYear: therapistRows.reduce((a, r) => a + r.year, 0),
      children: childRows.reduce((a, r) => a + r.total, 0),
    },
  }
}
