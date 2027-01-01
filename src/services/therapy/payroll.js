// ─────────────────────────────────────────────────────────────────────────────
// Payroll maths — therapists (from session rows) and fixed-salary staff.
// Pure functions: callers load rows, these only compute. Integer paise.
// ─────────────────────────────────────────────────────────────────────────────
import { divRoundHalfUp, monthRange, monthsBetween, termsOn, shareOf } from './sessionMath.js'

const dayKey = (d) => new Date(d).toISOString().slice(0, 10)

/**
 * Split a month into segments by pay terms changing inside it.
 * Returns [{ terms, start, end, days }] with end exclusive.
 */
export function termSegments(terms, month) {
  const { start, end } = monthRange(month)
  const inside = [...terms]
    .filter(t => new Date(t.effectiveFrom) > start && new Date(t.effectiveFrom) < end)
    .map(t => new Date(t.effectiveFrom).getTime())
  const cuts = [...new Set([start.getTime(), ...inside, end.getTime()])].sort((a, b) => a - b)
  const segs = []
  for (let i = 0; i < cuts.length - 1; i++) {
    const s = new Date(cuts[i]), e = new Date(cuts[i + 1])
    segs.push({ terms: termsOn(terms, s), start: s, end: e, days: Math.round((e - s) / 86400000) })
  }
  return segs
}

const byTime = (a, b) =>
  new Date(a.date) - new Date(b.date) || String(a.startTime ?? '').localeCompare(String(b.startTime ?? '')) ||
  new Date(a.createdAt ?? 0) - new Date(b.createdAt ?? 0)

/**
 * One therapist's pay for a month.
 * sessions: this therapist's non-deleted rows for the month (with snapshot fields).
 * adjustments: [{ amountPaise, reason }] carried into this month.
 */
export function therapistMonthPay({ terms, sessions, month, adjustments = [] }) {
  const { days: monthDays } = monthRange(month)
  const paid = sessions.filter(s => s.countsForPay && !s.deletedAt).sort(byTime)
  const segments = termSegments(terms, month).map(seg => {
    const inSeg = paid.filter(s => new Date(s.date) >= seg.start && new Date(s.date) < seg.end)
    const sessionEarnings = inSeg.reduce((a, s) => a + s.therapistEarningPaise, 0)
    const billed = inSeg.reduce((a, s) => a + s.feePerSessionPaise, 0)
    const t = seg.terms
    let pay = 0, detail = {}
    if (!t) {
      detail = { note: 'No pay terms set' }
    } else if (t.model === 'PERCENTAGE' || t.model === 'PER_SESSION_FLAT') {
      pay = sessionEarnings
    } else if (t.model === 'FIXED') {
      pay = seg.days === monthDays ? (t.fixedMonthlyPaise ?? 0) : divRoundHalfUp((t.fixedMonthlyPaise ?? 0) * seg.days, monthDays)
      // "What the % would have paid" hint
      if (t.shareBp) detail.percentWouldPay = inSeg.reduce((a, s) => a + shareOf(s.feePerSessionPaise, t.shareBp), 0)
    } else if (t.model === 'HYBRID') {
      const base = seg.days === monthDays ? (t.hybridBasePaise ?? 0) : divRoundHalfUp((t.hybridBasePaise ?? 0) * seg.days, monthDays)
      const target = t.hybridTargetSessions ?? 0
      const over = inSeg.slice(target)
      const extra = over.reduce((a, s) => a + s.therapistEarningPaise, 0)
      pay = base + extra
      detail = { base, target, sessionsOverTarget: over.length, extra }
    }
    return {
      model: t?.model ?? null, from: dayKey(seg.start), to: dayKey(new Date(seg.end - 86400000)), days: seg.days,
      sessions: inSeg.length, billedPaise: billed, payPaise: pay, ...detail,
    }
  })
  const earned = segments.reduce((a, s) => a + s.payPaise, 0)
  const adj = adjustments.reduce((a, x) => a + x.amountPaise, 0)
  return {
    paidSessions: paid.length,
    billedPaise: paid.reduce((a, s) => a + s.feePerSessionPaise, 0),
    earnedPaise: earned,
    adjustmentsPaise: adj,
    netPaise: earned + adj,
    segments,
  }
}

/** Salary term for a month: latest effectiveFromMonth ≤ month. */
export function salaryForMonth(terms, month) {
  return [...terms].filter(t => t.effectiveFromMonth <= month)
    .sort((a, b) => b.effectiveFromMonth.localeCompare(a.effectiveFromMonth))[0]?.monthlySalaryPaise ?? 0
}

/**
 * Advance recovered in a month: cuts start in the month it was given,
 * min(monthly, what is left). A pure schedule — no stored balance to drift.
 */
export function advanceCut(advance, month) {
  if (advance.deletedAt) return { cut: 0, recoveredBefore: 0, remainingAfter: 0, instalment: 0, instalments: 0 }
  const given = new Date(advance.givenOn).toISOString().slice(0, 7)
  const n = monthsBetween(given, month)
  const per = advance.monthlyRecoveryPaise
  const instalments = per > 0 ? Math.ceil(advance.amountPaise / per) : 0
  if (n < 0 || per <= 0) return { cut: 0, recoveredBefore: 0, remainingAfter: advance.amountPaise, instalment: 0, instalments }
  const recoveredBefore = Math.min(advance.amountPaise, per * n)
  const cut = Math.min(per, advance.amountPaise - recoveredBefore)
  return { cut, recoveredBefore, remainingAfter: advance.amountPaise - recoveredBefore - cut, instalment: cut > 0 ? n + 1 : 0, instalments }
}

/**
 * Fixed-salary staff for one month.
 * days: { present, paidLeave, unpaidLeave } counts from the attendance register.
 */
export function staffMonthPay({ salaryTerms, month, days = {}, advances = [], extra = {}, settings = {}, adjustments = [] }) {
  const divisor = settings.perDayDivisor ?? 30
  const allowed = settings.paidLeavesPerMonth ?? 2
  const incentivePer = settings.incentivePerAdmissionPaise ?? 0
  const salary = salaryForMonth(salaryTerms, month)
  const paidLeave = days.paidLeave ?? 0
  const excessPaid = Math.max(0, paidLeave - allowed)
  const unpaidDays = (days.unpaidLeave ?? 0) + excessPaid
  const leaveCut = divRoundHalfUp(salary * unpaidDays, divisor)
  const cuts = advances.map(a => ({ id: a.id, ...advanceCut(a, month) })).filter(c => c.cut > 0)
  const advanceTotal = cuts.reduce((a, c) => a + c.cut, 0)
  const incentive = incentivePer * (extra.admissions ?? 0)
  const bonus = extra.bonusPaise ?? 0
  const adj = adjustments.reduce((a, x) => a + x.amountPaise, 0)
  const deductions = leaveCut + advanceTotal
  const additions = incentive + bonus
  return {
    salaryPaise: salary,
    perDayPaise: divRoundHalfUp(salary, divisor),
    present: days.present ?? 0, paidLeave, unpaidLeave: days.unpaidLeave ?? 0, excessPaidLeave: excessPaid, unpaidDays,
    leaveCutPaise: leaveCut, advanceCuts: cuts, advanceCutPaise: advanceTotal,
    admissions: extra.admissions ?? 0, incentivePaise: incentive, bonusPaise: bonus,
    adjustmentsPaise: adj,
    deductionsPaise: deductions, additionsPaise: additions,
    netPaise: salary - deductions + additions + adj,
  }
}

/** Σ of rows — the only way a total is ever produced. */
export const sumPaise = (rows, key = 'netPaise') => rows.reduce((a, r) => a + r[key], 0)
