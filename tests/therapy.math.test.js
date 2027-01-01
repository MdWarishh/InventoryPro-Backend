// Unit tests for the therapy & payroll maths (no database).
// Figures come from the clinic's real November 2026 sheet.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  divRoundHalfUp, toPaise, toBp, formatINR, attendanceEffect, resolveFee, sessionSnapshot,
  packageCounters, pickPackage, packageFeePaise, normalisePhone, fillTemplate, whatsappLink, monthOf, weekdayOf, toDay,
} from '../src/services/therapy/sessionMath.js'
import { therapistMonthPay, staffMonthPay, advanceCut, sumPaise, salaryForMonth } from '../src/services/therapy/payroll.js'

const R = (rupees) => toPaise(rupees)
const pct = (p) => ({ model: 'PERCENTAGE', shareBp: toBp(p), effectiveFrom: new Date('2026-08-01') })

// Build N saved session rows for a therapist at a fee, as the save path would.
let t0 = 0
function rows(fee, count, terms, { attendance = 'PRESENT', day = '2026-11-10' } = {}) {
  return Array.from({ length: count }, () => ({
    date: toDay(day), startTime: '15:00', createdAt: new Date(++t0),
    ...sessionSnapshot({ attendance, feePaise: R(fee), terms }),
  }))
}
const monthPay = (terms, sessions, month = '2026-11', adjustments) =>
  therapistMonthPay({ terms: [terms].flat(), sessions, month, adjustments })

test('money helpers: paise, percent, rounding, Indian format', () => {
  assert.equal(toPaise('291.20'), 29120)
  assert.equal(toPaise('₹1,50,121.2'), 15012120)
  assert.equal(toPaise(416), 41600)
  assert.throws(() => toPaise('1.234'))
  assert.equal(toBp(70), 7000)
  assert.equal(toBp('62.5'), 6250)
  assert.throws(() => toBp(101))
  assert.equal(divRoundHalfUp(1, 2), 1)   // 0.5 → 1
  assert.equal(divRoundHalfUp(3, 2), 2)   // 1.5 → 2
  assert.equal(divRoundHalfUp(5, 4), 1)   // 1.25 → 1
  assert.equal(formatINR(15012120), '₹1,50,121.20')
  assert.equal(formatINR(28562120), '₹2,85,621.20')
  assert.equal(formatINR(145600), '₹1,456.00')
  assert.equal(formatINR(50000), '₹500.00')
  assert.equal(formatINR(-250000), '−₹2,500.00')
  assert.equal(formatINR(1234567890), '₹1,23,45,678.90')
})

test('per-session therapist amounts (PERCENTAGE)', () => {
  const at = (fee, p) => sessionSnapshot({ attendance: 'PRESENT', feePaise: R(fee), terms: pct(p) }).therapistEarningPaise
  assert.equal(at(416, 70), R('291.20'))
  assert.equal(at(500, 70), R(350))
  assert.equal(at(600, 70), R(420))
  assert.equal(at(400, 70), R(280))
  assert.equal(at(333, 60), R('199.80'))
  assert.equal(at(450, 60), R(270))
  assert.equal(at(700, 60), R(420)) // assessment
  assert.equal(sumPaise(rows(416, 5, pct(70)), 'therapistEarningPaise'), R('1456.00'))
  assert.equal(sumPaise(rows(416, 6, pct(70)), 'therapistEarningPaise'), R('1747.20'))
})

test('attendance rules decide package use and pay', () => {
  assert.deepEqual(attendanceEffect('PRESENT'), { countsForPackage: true, countsForPay: true, countsAsSession: true })
  assert.deepEqual(attendanceEffect('MAKEUP'), { countsForPackage: true, countsForPay: true, countsAsSession: true })
  assert.deepEqual(attendanceEffect('ABSENT_NOT_INFORMED'), { countsForPackage: true, countsForPay: false, countsAsSession: false })
  for (const a of ['ABSENT_INFORMED', 'CANCELLED_BY_CLINIC', 'RESCHEDULED'])
    assert.deepEqual(attendanceEffect(a), { countsForPackage: false, countsForPay: false, countsAsSession: false })
  // editable: pay the therapist for a not-informed absence
  assert.equal(attendanceEffect('ABSENT_NOT_INFORMED', { ABSENT_NOT_INFORMED: { pay: true } }).countsForPay, true)
  const s = sessionSnapshot({ attendance: 'ABSENT_NOT_INFORMED', feePaise: R(500), terms: pct(70) })
  assert.equal(s.therapistEarningPaise, 0)
  assert.equal(s.feePerSessionPaise, R(500))
  assert.throws(() => attendanceEffect('LATE'))
})

test('package counter: 20 sessions ₹10,000 — present, informed and not-informed absences', () => {
  const pkg = { id: 'p1', totalSessions: 20, amountTotalPaise: R(10000), status: 'ACTIVE' }
  assert.equal(packageFeePaise(pkg), R(500))
  let used = 0
  const mark = (a) => { if (attendanceEffect(a).countsForPackage) used++ }
  for (let i = 0; i < 18; i++) mark('PRESENT')
  assert.deepEqual(packageCounters(pkg, used), { used: 18, left: 2, state: 'ENDING' })
  mark('ABSENT_INFORMED')
  assert.equal(packageCounters(pkg, used).left, 2)
  mark('ABSENT_NOT_INFORMED')
  assert.deepEqual(packageCounters(pkg, used), { used: 19, left: 1, state: 'ENDING' })
  mark('PRESENT')
  assert.deepEqual(packageCounters(pkg, used), { used: 20, left: 0, state: 'FINISHED' })
  assert.equal(packageCounters(pkg, 10).state, 'ACTIVE')
  // oldest active package with sessions left is used first
  const a = { id: 'a', status: 'ACTIVE', totalSessions: 12, startDate: '2026-10-01' }
  const b = { id: 'b', status: 'ACTIVE', totalSessions: 12, startDate: '2026-11-01' }
  assert.equal(pickPackage([b, a], {}).id, 'a')
  assert.equal(pickPackage([b, a], { a: 12 }).id, 'b')
  assert.equal(pickPackage([b, a], { a: 12, b: 12 }), null)
})

test('fee resolution: child rate (effective-dated) → package → therapy default', () => {
  const rates = [
    { id: 'r1', therapistId: null, feePerSessionPaise: R(416), effectiveFrom: toDay('2026-08-01') },
    { id: 'r2', therapistId: null, feePerSessionPaise: R(500), effectiveFrom: toDay('2026-12-15') },
  ]
  assert.equal(resolveFee({ date: toDay('2026-12-14'), rates }).feePaise, R(416))
  assert.equal(resolveFee({ date: toDay('2026-12-15'), rates }).feePaise, R(500))
  const pkg = { totalSessions: 20, amountTotalPaise: R(10000) }
  assert.deepEqual(resolveFee({ date: toDay('2026-07-01'), rates, pkg }), { feePaise: R(500), source: 'PACKAGE' })
  assert.deepEqual(resolveFee({ date: toDay('2026-07-01'), therapyType: { defaultFeePaise: R(700) } }), { feePaise: R(700), source: 'THERAPY_DEFAULT' })
  // a therapist-specific rate beats "any therapist"
  const both = [...rates, { id: 'r3', therapistId: 'T1', feePerSessionPaise: R(600), effectiveFrom: toDay('2026-08-01') }]
  assert.equal(resolveFee({ date: toDay('2026-12-20'), therapistId: 'T1', rates: both }).feePaise, R(600))
  assert.equal(resolveFee({ date: toDay('2026-12-20'), therapistId: 'T2', rates: both }).feePaise, R(500))
})

test('mid-month fee change: Zara ₹416 → ₹500 from 15 Dec at 70%; November untouched', () => {
  const rates = [
    { id: 'r1', feePerSessionPaise: R(416), effectiveFrom: toDay('2026-08-01') },
    { id: 'r2', feePerSessionPaise: R(500), effectiveFrom: toDay('2026-12-15') },
  ]
  const save = (day) => sessionSnapshot({ attendance: 'PRESENT', feePaise: resolveFee({ date: toDay(day), rates }).feePaise, terms: pct(70) })
  const nov = save('2026-11-20')
  assert.equal(save('2026-12-14').therapistEarningPaise, R('291.20'))
  assert.equal(save('2026-12-15').therapistEarningPaise, R(350))
  assert.equal(nov.therapistEarningPaise, R('291.20')) // saved rows keep their snapshot
})

// ── November 2026 payroll ────────────────────────────────────────────────────
const W = pct(70), P60 = pct(60)
const wakas = [
  ...rows(416, 5, W), ...rows(416, 6, W), ...rows(500, 11, W), ...rows(500, 4, W), ...rows(500, 13, W),
  ...rows(500, 13, W), ...rows(500, 17, W), ...rows(600, 10, W), ...rows(500, 7, W), ...rows(500, 15, W),
  ...rows(500, 19, W), ...rows(500, 8, W), ...rows(500, 3, W), ...rows(400, 10, W), ...rows(500, 5, W),
]
const moshina = [...rows(500, 69, P60), ...rows(450, 11, P60)]
const farheen = [...rows(500, 45, P60), ...rows(450, 20, P60), ...rows(333, 2, P60)]
const iqra = [...rows(500, 34, P60), ...rows(333, 6, P60)]
const shamsh = [...rows(500, 33, P60), ...rows(333, 2, P60)]
const fizzaTerms = { model: 'FIXED', fixedMonthlyPaise: R(35000), effectiveFrom: new Date('2026-08-01') }
const fizza = rows(500, 90, fizzaTerms)

const novTherapists = () => [
  monthPay(W, wakas), monthPay(P60, moshina), monthPay(P60, farheen),
  monthPay(P60, iqra), monthPay(P60, shamsh), monthPay(fizzaTerms, fizza),
]

test('Dr. Wakas, November 2026: 146 paid sessions = ₹50,453.20', () => {
  const p = monthPay(W, [...wakas, ...rows(500, 3, W, { attendance: 'ABSENT_NOT_INFORMED' }), ...rows(500, 2, W, { attendance: 'ABSENT_INFORMED' })])
  assert.equal(p.paidSessions, 146)
  assert.equal(p.earnedPaise, R('50453.20'))
  assert.equal(formatINR(p.netPaise), '₹50,453.20')
  assert.equal(p.billedPaise, R(72076))
})

test('November 2026 therapist total = ₹1,50,121.20 (not ₹1,73,791.20), each counted once', () => {
  const lines = novTherapists()
  assert.deepEqual(lines.map(l => l.netPaise), [R('50453.20'), R(23670), R('19299.60'), R('11398.80'), R('10299.60'), R(35000)])
  assert.deepEqual(lines.map(l => l.paidSessions), [146, 80, 67, 40, 35, 90])
  const total = sumPaise(lines)
  assert.equal(total, R('150121.20'))
  assert.notEqual(total, R('173791.20'))
  // % therapists: billed vs paid vs what the clinic keeps. The design card said
  // "paid ₹1,14,121 · keeps ₹65,735 (36.5%)", but the five % lines add up to
  // ₹1,15,121.20 (= ₹1,50,121.20 − Fizza's fixed ₹35,000), so it keeps ₹64,734.80 (36.0%).
  const pctLines = lines.slice(0, 5)
  const billed = sumPaise(pctLines, 'billedPaise'), paid = sumPaise(pctLines)
  assert.equal(billed, R(179856))
  assert.equal(paid, R('115121.20'))
  assert.equal(paid, total - R(35000))
  assert.equal(billed - paid, R('64734.80'))
  assert.equal(divRoundHalfUp((billed - paid) * 1000, billed), 360) // 36.0%
})

test('FIXED pay ignores sessions and shows what the % would have paid', () => {
  const t = { ...fizzaTerms, shareBp: 6000 }
  const p = monthPay(t, rows(500, 10, t))
  assert.equal(p.netPaise, R(35000))
  assert.equal(p.segments[0].percentWouldPay, R(3000))
})

test('HYBRID: base + share of each paid session beyond the target', () => {
  const t = { model: 'HYBRID', hybridBasePaise: R(20000), hybridTargetSessions: 50, hybridShareBp: 5000, effectiveFrom: new Date('2026-08-01') }
  assert.equal(monthPay(t, rows(500, 60, t)).netPaise, R(22500)) // 20,000 + 10 × 250
  assert.equal(monthPay(t, rows(500, 40, t)).netPaise, R(20000)) // below target → base only
})

test('PER_SESSION_FLAT: flat ₹ × paid sessions', () => {
  const t = { model: 'PER_SESSION_FLAT', flatPerSessionPaise: R(300), effectiveFrom: new Date('2026-08-01') }
  assert.equal(monthPay(t, [...rows(500, 40, t), ...rows(500, 5, t, { attendance: 'ABSENT_INFORMED' })]).netPaise, R(12000))
})

test('mid-month model change: % until 15 Nov, then ₹30,000 fixed prorated for 15 of 30 days', () => {
  const before = pct(70)
  const after = { model: 'FIXED', fixedMonthlyPaise: R(30000), effectiveFrom: toDay('2026-11-16') }
  const sessions = [...rows(500, 20, before, { day: '2026-11-10' }), ...rows(500, 12, after, { day: '2026-11-20' })]
  const p = monthPay([before, after], sessions)
  assert.equal(p.segments.length, 2)
  assert.deepEqual(p.segments.map(s => [s.model, s.from, s.to, s.days, s.payPaise]), [
    ['PERCENTAGE', '2026-11-01', '2026-11-15', 15, R(7000)],
    ['FIXED', '2026-11-16', '2026-11-30', 15, R(15000)],
  ])
  assert.equal(p.netPaise, R(22000))
})

test('adjustments carried into a month change that month only', () => {
  const p = monthPay(W, rows(500, 2, W, { day: '2026-12-05' }), '2026-12', [{ amountPaise: -R(350), reason: 'Nov session marked in error' }])
  assert.equal(p.earnedPaise, R(700))
  assert.equal(p.netPaise, R(350))
})

// ── Staff (fixed salary) ─────────────────────────────────────────────────────
const S = { perDayDivisor: 30, paidLeavesPerMonth: 2, incentivePerAdmissionPaise: R(200) }
const term = (rupees, from = '2026-08') => [{ monthlySalaryPaise: R(rupees), effectiveFromMonth: from }]
const housekeepingAdvance = { id: 'adv1', amountPaise: R(6000), givenOn: toDay('2026-10-05'), monthlyRecoveryPaise: R(2000) }

function novStaff() {
  const m = '2026-11'
  return [
    staffMonthPay({ salaryTerms: term(50000), month: m, days: { present: 25 }, settings: S }),                       // Director
    staffMonthPay({ salaryTerms: term(25000), month: m, days: { present: 24, paidLeave: 1 }, settings: S }),         // Clinic Manager
    staffMonthPay({ salaryTerms: term(16000), month: m, days: { present: 25 }, extra: { admissions: 5 }, settings: S }), // Patient Coordinator
    staffMonthPay({ salaryTerms: term(15000), month: m, days: { present: 24, unpaidLeave: 1 }, settings: S }),       // Receptionist Delhi
    staffMonthPay({ salaryTerms: term(14000), month: m, days: { present: 25 }, settings: S }),                       // Receptionist Lucknow
    staffMonthPay({ salaryTerms: term(9000), month: m, days: { present: 25 }, advances: [housekeepingAdvance], settings: S }), // Housekeeping
    staffMonthPay({ salaryTerms: term(8000), month: m, days: { present: 23, paidLeave: 2 }, settings: S }),          // Office Assistant
  ]
}

test('staff salary, November 2026: leave cut, advance, incentive → ₹1,35,500', () => {
  const l = novStaff()
  assert.equal(l[3].leaveCutPaise, R(500))
  assert.equal(l[3].netPaise, R(14500))
  assert.equal(l[5].advanceCutPaise, R(2000))
  assert.equal(l[5].netPaise, R(7000))
  assert.equal(l[5].advanceCuts[0].remainingAfter, R(2000))
  assert.equal(l[5].advanceCuts[0].instalment, 2)
  assert.equal(l[5].advanceCuts[0].instalments, 3)
  assert.equal(l[2].incentivePaise, R(1000))
  assert.equal(l[2].netPaise, R(17000))
  assert.equal(l[6].leaveCutPaise, 0) // 2 paid leaves are allowed
  assert.equal(sumPaise(l, 'salaryPaise'), R(137000))
  assert.equal(sumPaise(l, 'deductionsPaise'), R(2500))
  assert.equal(sumPaise(l, 'additionsPaise'), R(1000))
  assert.equal(sumPaise(l), R(135500))
})

test('total payroll November 2026 = ₹2,85,621.20', () => {
  const total = sumPaise(novTherapists()) + sumPaise(novStaff())
  assert.equal(total, R('285621.20'))
  assert.equal(formatINR(total), '₹2,85,621.20')
})

test('paid leave above the allowance becomes unpaid; advance schedule ends cleanly', () => {
  const p = staffMonthPay({ salaryTerms: term(15000), month: '2026-11', days: { paidLeave: 3 }, settings: S })
  assert.equal(p.unpaidDays, 1)
  assert.equal(p.leaveCutPaise, R(500))
  assert.equal(advanceCut(housekeepingAdvance, '2026-09').cut, 0)
  assert.equal(advanceCut(housekeepingAdvance, '2026-10').cut, R(2000))
  assert.equal(advanceCut(housekeepingAdvance, '2026-12').remainingAfter, 0)
  assert.equal(advanceCut(housekeepingAdvance, '2027-01').cut, 0)
  assert.equal(advanceCut({ ...housekeepingAdvance, amountPaise: R(5000) }, '2026-12').cut, R(1000)) // last instalment is what is left
})

test('salary change from January 2027 does not change November or December', () => {
  const terms = [...term(15000), { monthlySalaryPaise: R(16500), effectiveFromMonth: '2027-01' }]
  assert.equal(salaryForMonth(terms, '2026-11'), R(15000))
  assert.equal(salaryForMonth(terms, '2026-12'), R(15000))
  assert.equal(salaryForMonth(terms, '2027-01'), R(16500))
})

test('dates, phones and WhatsApp message', () => {
  assert.equal(monthOf('2026-12-31'), '2026-12')
  assert.equal(weekdayOf('2026-12-31'), 4) // Thursday
  assert.equal(weekdayOf('2027-01-03'), 7) // Sunday
  assert.throws(() => toDay('2026-02-30'))
  assert.equal(normalisePhone('+91 98765 43210'), '919876543210')
  assert.equal(normalisePhone('098765 43210'), '919876543210')
  assert.equal(normalisePhone('9876543210'), '919876543210')
  assert.equal(normalisePhone('12345'), null)
  assert.equal(normalisePhone(''), null)
  const tpl = 'Hello {parent_name}\nOnly {sessions_left} of {total_sessions} left\nBalance due: ₹{amount_due}\nThanks'
  const v = { parent_name: 'Mrs. Sana Khan', sessions_left: 2, total_sessions: 20, amount_due: '4,000', amount_due_paise: R(4000) }
  assert.equal(fillTemplate(tpl, v), 'Hello Mrs. Sana Khan\nOnly 2 of 20 left\nBalance due: ₹4,000\nThanks')
  assert.equal(fillTemplate(tpl, { ...v, amount_due: '0', amount_due_paise: 0 }), 'Hello Mrs. Sana Khan\nOnly 2 of 20 left\nThanks')
  assert.equal(fillTemplate(tpl, { ...v, sessions_left: 0 }), 'Hello Mrs. Sana Khan\nOnly 0 of 20 left\nBalance due: ₹4,000\nThanks') // 0 is filled in, not left as {sessions_left}
  assert.equal(whatsappLink('919876543210', 'Hi 👋 & bye'), 'https://wa.me/919876543210?text=Hi%20%F0%9F%91%8B%20%26%20bye')
})
