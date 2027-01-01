// Shared helpers for the therapy / payroll modules: errors, branch scope,
// audit log and the editable settings (with defaults).
import prisma from '../../config/db.js'
import { DEFAULT_ATTENDANCE_RULES } from '../../services/therapy/sessionMath.js'

export const httpError = (statusCode, message) => Object.assign(new Error(message), { statusCode })
export const isAdmin = (user) => user?.role === 'SUPER_ADMIN' || user?.role === 'BRANCH_ADMIN'
export const isSuperAdmin = (user) => user?.role === 'SUPER_ADMIN'

/** Branch a user may read: super admin → requested (or all = undefined); others → own. */
export const branchScope = (user, requested) =>
  isSuperAdmin(user) ? (requested && requested !== 'all' ? requested : undefined) : user.branchId

/** Branch a user may write to. */
export function writeBranch(user, requested) {
  if (isSuperAdmin(user)) {
    if (!requested) throw httpError(400, 'Please choose the branch')
    return requested
  }
  if (!user.branchId) throw httpError(400, 'Your user has no branch')
  return user.branchId
}

export function assertBranch(user, branchId) {
  if (!isSuperAdmin(user) && branchId !== user.branchId) throw httpError(404, 'Not found')
}

const clean = (v) => (v === undefined ? null : JSON.parse(JSON.stringify(v)))

/** Append-only audit trail. Pass `tx` to write inside a transaction. */
export async function audit({ entity, entityId, action, user, oldValue, newValue, reason }, tx = prisma) {
  await tx.auditLog.create({
    data: { entity, entityId, action, userId: user?.id ?? null, oldValue: clean(oldValue), newValue: clean(newValue), reason: reason || null },
  })
}

// ── Settings ─────────────────────────────────────────────────────────────────
export const DEFAULT_TEMPLATES = {
  PACKAGE_ENDING: {
    label: 'Package ending / renewal',
    text: `Hello {parent_name} 👋
Greetings from {clinic_name} 🌸

This is a gentle reminder that {child_name}'s {therapy} package is almost complete. Only {sessions_left} of {total_sessions} sessions are left 🗓️
Balance due: ₹{amount_due}

To keep {child_name}'s progress going without a break, please renew the package at your earliest convenience 🙏 You can pay at the reception or reply here for UPI details.

Thank you for trusting us 💙
— Limra Accounts Team`,
  },
  PAYMENT_DUE: {
    label: 'Payment due',
    text: `Hello {parent_name} 👋
Greetings from {clinic_name} 🌸

This is a gentle reminder that a balance of ₹{amount_due} is pending for {child_name}'s {therapy} package.
Balance due: ₹{amount_due}

You can pay at the reception or reply here for UPI details 🙏

Thank you 💙
— Limra Accounts Team`,
  },
  MISSED_SESSION: {
    label: 'Missed session follow-up',
    text: `Hello {parent_name} 👋
We missed {child_name} at today's {therapy} session. We hope all is well 🙏
Please let us know when {child_name} can come next so we can keep the progress going.

— {clinic_name}`,
  },
  REASSESSMENT_DUE: {
    label: 'Re-assessment due',
    text: `Hello {parent_name} 👋
{child_name}'s {therapy} re-assessment is now due. It helps us measure progress and plan the next goals 🌱
Please reply here to book a convenient time.

— {clinic_name}`,
  },
}

export const DEFAULT_SETTINGS = {
  clinicName: 'Limra Speech & Hearing Clinic',
  packageAlertThreshold: 3,
  paymentDueDays: 7,
  paidLeavesPerMonth: 2,
  perDayDivisor: 30,
  incentivePerAdmissionPaise: 20000,
  attendanceRules: DEFAULT_ATTENDANCE_RULES,
  whatsappTemplates: DEFAULT_TEMPLATES,
  timeFormat: '12h',
  staffEditDays: 1, // staff may add/edit sessions for today and yesterday
}

export async function getSettings(db = prisma) {
  const rows = await db.therapySetting.findMany()
  const out = structuredClone(DEFAULT_SETTINGS)
  for (const r of rows) {
    if (!(r.key in DEFAULT_SETTINGS)) continue
    if (r.key === 'attendanceRules' || r.key === 'whatsappTemplates') out[r.key] = { ...out[r.key], ...r.value }
    else out[r.key] = r.value
  }
  return out
}

/** Pay / attendance rules change salaries: main admin only. */
const ADMIN_ONLY_SETTINGS = ['paidLeavesPerMonth', 'perDayDivisor', 'incentivePerAdmissionPaise', 'attendanceRules']
const NUMERIC = { packageAlertThreshold: [0, 50], paymentDueDays: [0, 365], paidLeavesPerMonth: [0, 31], perDayDivisor: [1, 31], incentivePerAdmissionPaise: [0, 100000000], staffEditDays: [0, 31] }

export async function updateSettings(body = {}, user) {
  const before = await getSettings()
  const changes = {}
  for (const [k, v] of Object.entries(body)) {
    if (!(k in DEFAULT_SETTINGS)) continue
    if (ADMIN_ONLY_SETTINGS.includes(k) && !isSuperAdmin(user)) throw httpError(403, 'Only the main admin can change pay and attendance rules')
    if (k in NUMERIC) {
      const n = Number(v); const [lo, hi] = NUMERIC[k]
      if (!Number.isInteger(n) || n < lo || n > hi) throw httpError(400, `Invalid value for ${k}`)
      changes[k] = n
    } else if (k === 'attendanceRules') {
      const rules = {}
      for (const [a, r] of Object.entries(v || {})) {
        if (!(a in DEFAULT_ATTENDANCE_RULES)) continue
        rules[a] = { package: !!r.package, pay: !!r.pay, session: !!r.session }
      }
      changes[k] = rules
    } else if (k === 'whatsappTemplates') {
      const t = {}
      for (const [key, val] of Object.entries(v || {})) {
        if (!(key in DEFAULT_TEMPLATES)) continue
        const text = String(val?.text ?? '').trim()
        if (!text) throw httpError(400, 'A WhatsApp template cannot be empty')
        t[key] = { label: DEFAULT_TEMPLATES[key].label, text }
      }
      changes[k] = t
    } else if (k === 'timeFormat') {
      if (!['12h', '24h'].includes(v)) throw httpError(400, 'Invalid time format')
      changes[k] = v
    } else if (k === 'clinicName') {
      changes[k] = String(v || '').trim() || DEFAULT_SETTINGS.clinicName
    }
  }
  await prisma.$transaction(async (tx) => {
    for (const [key, value] of Object.entries(changes)) {
      await tx.therapySetting.upsert({ where: { key }, create: { key, value }, update: { value } })
    }
    await audit({ entity: 'SETTINGS', entityId: 'therapy', action: 'UPDATE', user, oldValue: before, newValue: changes }, tx)
  })
  return getSettings()
}
