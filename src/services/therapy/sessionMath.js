// ─────────────────────────────────────────────────────────────────────────────
// Therapy session maths — the ONLY place these rules live.
// Money: integer paise. Percent: basis points (70% = 7000). No floats.
// Rounding happens once, per session, round-half-up to the paisa.
// ─────────────────────────────────────────────────────────────────────────────

export const ATTENDANCE = ['PRESENT', 'MAKEUP', 'ABSENT_NOT_INFORMED', 'ABSENT_INFORMED', 'CANCELLED_BY_CLINIC', 'RESCHEDULED']

export const ATTENDANCE_LABEL = {
  PRESENT: 'Present',
  MAKEUP: 'Make-up',
  ABSENT_NOT_INFORMED: 'Absent · not informed',
  ABSENT_INFORMED: 'Absent · informed',
  CANCELLED_BY_CLINIC: 'Cancelled by clinic',
  RESCHEDULED: 'Rescheduled',
}

// Defaults (editable in Settings → attendanceRules).
export const DEFAULT_ATTENDANCE_RULES = {
  PRESENT:             { package: true,  pay: true,  session: true },
  MAKEUP:              { package: true,  pay: true,  session: true },
  ABSENT_NOT_INFORMED: { package: true,  pay: false, session: false },
  ABSENT_INFORMED:     { package: false, pay: false, session: false },
  CANCELLED_BY_CLINIC: { package: false, pay: false, session: false },
  RESCHEDULED:         { package: false, pay: false, session: false },
}

const isInt = (n) => Number.isSafeInteger(n)

/** a / b rounded half-up, for integers a ≥ 0, b > 0. */
export function divRoundHalfUp(a, b) {
  if (!isInt(a) || !isInt(b) || b <= 0) throw new Error(`divRoundHalfUp needs integers (got ${a}/${b})`)
  if (a < 0) return -divRoundHalfUp(-a, b)
  return Math.floor((2 * a + b) / (2 * b))
}

/** "416" | 416 | "291.20" → paise (integer). Rejects more than 2 decimals. */
export function toPaise(rupees) {
  if (rupees === null || rupees === undefined || rupees === '') return 0
  const s = String(rupees).replace(/[₹,\s]/g, '')
  if (!/^-?\d+(\.\d{1,2})?$/.test(s)) throw Object.assign(new Error(`Invalid amount: ${rupees}`), { statusCode: 400 })
  const neg = s.startsWith('-')
  const [r, p = ''] = s.replace('-', '').split('.')
  const v = Number(r) * 100 + Number((p + '00').slice(0, 2))
  return neg ? -v : v
}

/** 70 | "62.5" → basis points. */
export function toBp(percent) {
  if (percent === null || percent === undefined || percent === '') return null
  const s = String(percent).trim()
  if (!/^\d+(\.\d{1,2})?$/.test(s)) throw Object.assign(new Error(`Invalid percent: ${percent}`), { statusCode: 400 })
  const [a, b = ''] = s.split('.')
  const bp = Number(a) * 100 + Number((b + '00').slice(0, 2))
  if (bp > 10000) throw Object.assign(new Error('Percent cannot be above 100'), { statusCode: 400 })
  return bp
}

export const paiseToRupees = (p) => p / 100 // display / Expense bridge only

/** 15012120 → "₹1,50,121.20" (Indian grouping). */
export function formatINR(paise, { decimals = true } = {}) {
  const neg = paise < 0
  const abs = Math.abs(paise)
  const rupees = Math.floor(abs / 100)
  const p = String(abs % 100).padStart(2, '0')
  const s = String(rupees)
  const last3 = s.slice(-3)
  const rest = s.slice(0, -3).replace(/\B(?=(\d{2})+(?!\d))/g, ',')
  const grouped = rest ? `${rest},${last3}` : last3
  return `${neg ? '−' : ''}₹${grouped}${decimals ? `.${p}` : ''}`
}

/** What an attendance value does, from the (editable) rules. */
export function attendanceEffect(attendance, rules = DEFAULT_ATTENDANCE_RULES) {
  if (!ATTENDANCE.includes(attendance)) throw Object.assign(new Error(`Unknown attendance: ${attendance}`), { statusCode: 400 })
  const r = { ...DEFAULT_ATTENDANCE_RULES[attendance], ...(rules?.[attendance] ?? {}) }
  return { countsForPackage: !!r.package, countsForPay: !!r.pay, countsAsSession: !!r.session }
}

/** Fee per session of a package: amount / sessions (₹10,000 / 20 = ₹500). */
export function packageFeePaise(pkg) {
  if (!pkg || !pkg.totalSessions) return null
  return divRoundHalfUp(pkg.amountTotalPaise, pkg.totalSessions)
}

/**
 * Fee for one session: child-specific rate (latest effective on that date) →
 * package amount / sessions → therapy type default fee.
 * `rates` must already be filtered to this child + therapy (+ therapist or any).
 */
export function resolveFee({ date, therapistId, rates = [], pkg = null, therapyType = null }) {
  const d = new Date(date).getTime()
  const usable = rates
    .filter(r => new Date(r.effectiveFrom).getTime() <= d && (!r.therapistId || r.therapistId === therapistId))
    .sort((a, b) =>
      // a therapist-specific rate beats an "any therapist" rate; then the latest date
      (b.therapistId ? 1 : 0) - (a.therapistId ? 1 : 0) ||
      new Date(b.effectiveFrom) - new Date(a.effectiveFrom) ||
      new Date(b.createdAt ?? 0) - new Date(a.createdAt ?? 0))
  if (usable[0]) return { feePaise: usable[0].feePerSessionPaise, source: 'CHILD_RATE', rateId: usable[0].id }
  const pf = packageFeePaise(pkg)
  if (pf !== null) return { feePaise: pf, source: 'PACKAGE' }
  return { feePaise: therapyType?.defaultFeePaise ?? 0, source: 'THERAPY_DEFAULT' }
}

/** Pay terms in force on a date (latest effectiveFrom ≤ date). */
export function termsOn(terms = [], date) {
  const d = new Date(date).getTime()
  return [...terms]
    .filter(t => new Date(t.effectiveFrom).getTime() <= d)
    .sort((a, b) => new Date(b.effectiveFrom) - new Date(a.effectiveFrom) || new Date(b.createdAt ?? 0) - new Date(a.createdAt ?? 0))[0] ?? null
}

/** fee × share, round-half-up to the paisa. ₹416 × 70% = ₹291.20. */
export const shareOf = (feePaise, shareBp) => divRoundHalfUp(feePaise * shareBp, 10000)

/**
 * The snapshot stored on a session row when it is saved.
 * PERCENTAGE: fee × share · PER_SESSION_FLAT: flat · HYBRID: fee × hybrid share
 * (only sessions past the target are paid — decided monthly) · FIXED: 0.
 */
export function sessionSnapshot({ attendance, rules, feePaise, terms }) {
  const eff = attendanceEffect(attendance, rules)
  const model = terms?.model ?? null
  let shareBp = null, perSession = 0
  if (model === 'PERCENTAGE') { shareBp = terms.shareBp ?? 0; perSession = shareOf(feePaise, shareBp) }
  else if (model === 'HYBRID') { shareBp = terms.hybridShareBp ?? 0; perSession = shareOf(feePaise, shareBp) }
  else if (model === 'PER_SESSION_FLAT') perSession = terms.flatPerSessionPaise ?? 0
  else if (model === 'FIXED') shareBp = terms.shareBp ?? null // comparison only
  return {
    feePerSessionPaise: feePaise,
    shareBp,
    payModel: model,
    therapistEarningPaise: eff.countsForPay && model !== 'FIXED' ? perSession : 0,
    ...eff,
  }
}

/** Package counters — computed from session rows, never stored. */
export function packageCounters(pkg, usedCount, threshold = 3) {
  const used = usedCount
  const left = Math.max(0, pkg.totalSessions - used)
  let state = 'ACTIVE'
  if (pkg.status === 'CANCELLED') state = 'CANCELLED'
  else if (left === 0) state = 'FINISHED'
  else if (left <= threshold) state = 'ENDING'
  return { used, left, state }
}

/** Oldest Active package of this child + therapy with sessions left. */
export function pickPackage(packages, usedById) {
  return [...packages]
    .filter(p => p.status === 'ACTIVE' && !p.deletedAt && (p.totalSessions - (usedById[p.id] ?? 0)) > 0)
    .sort((a, b) => new Date(a.startDate) - new Date(b.startDate) || new Date(a.createdAt ?? 0) - new Date(b.createdAt ?? 0))[0] ?? null
}

// ── Dates (Asia/Kolkata) ─────────────────────────────────────────────────────
/** Today's IST calendar day as UTC midnight (how dates are stored). */
export function istToday(now = new Date()) {
  const ist = new Date(now.getTime() + 5.5 * 3600 * 1000)
  return new Date(Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), ist.getUTCDate()))
}
/** "2026-12-31" | Date → UTC midnight of that calendar day. */
export function toDay(value) {
  if (value instanceof Date) return new Date(Date.UTC(value.getUTCFullYear(), value.getUTCMonth(), value.getUTCDate()))
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(value ?? ''))
  if (!m) throw Object.assign(new Error(`Invalid date: ${value}`), { statusCode: 400 })
  const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]))
  if (d.getUTCDate() !== +m[3]) throw Object.assign(new Error(`Invalid date: ${value}`), { statusCode: 400 })
  return d
}
export const monthOf = (day) => toDay(day).toISOString().slice(0, 7)
export function monthRange(month) {
  if (!/^\d{4}-\d{2}$/.test(month ?? '')) throw Object.assign(new Error(`Invalid month: ${month}`), { statusCode: 400 })
  const [y, m] = month.split('-').map(Number)
  const start = new Date(Date.UTC(y, m - 1, 1))
  const end = new Date(Date.UTC(y, m, 1)) // exclusive
  return { start, end, days: Math.round((end - start) / 86400000) }
}
export const nextMonth = (month) => { const { end } = monthRange(month); return end.toISOString().slice(0, 7) }
export const weekdayOf = (day) => { const w = toDay(day).getUTCDay(); return w === 0 ? 7 : w } // 1 Mon … 7 Sun
/** Whole months from a to b ("2026-10" → "2026-12" = 2). */
export const monthsBetween = (a, b) => { const [y1, m1] = a.split('-').map(Number); const [y2, m2] = b.split('-').map(Number); return (y2 - y1) * 12 + (m2 - m1) }

// ── Phones & WhatsApp ────────────────────────────────────────────────────────
/** "+91 98765 43210" | "098765 43210" | "9876543210" → "919876543210"; null if invalid. */
export function normalisePhone(raw) {
  let d = String(raw ?? '').replace(/\D/g, '')
  if (!d) return null
  d = d.replace(/^0+/, '')
  if (d.length === 10) d = '91' + d
  if (d.length === 12 && d.startsWith('91') && /^[6-9]/.test(d.slice(2))) return d
  return null
}

export function fillTemplate(text, values) {
  let out = String(text ?? '')
  // Drop the whole "Balance due" line when nothing is due.
  if (!values.amount_due_paise) out = out.split('\n').filter(l => !l.includes('{amount_due}')).join('\n')
  return out.replace(/\{(\w+)\}/g, (m, k) => (values[k] !== undefined && values[k] !== null ? String(values[k]) : m))
}

export const whatsappLink = (phoneDigits, message) =>
  `https://wa.me/${phoneDigits}?text=${encodeURIComponent(message)}`
