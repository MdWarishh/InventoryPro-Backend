// Packages, payments, renewals and WhatsApp reminders.
// sessions used/left come from session rows; paid/due come from payments.
import prisma from '../../config/db.js'
import { lockKey } from '../../utils/stockLedger.js'
import { toPaise, toDay, istToday, formatINR, normalisePhone, fillTemplate, whatsappLink } from '../../services/therapy/sessionMath.js'
import { httpError, isAdmin, branchScope, assertBranch, audit, getSettings } from './common.js'
import { usedCounts } from './sessions.service.js'
import { packagesWithMoney } from './profiles.service.js'

const str = (v) => (v === undefined || v === null ? null : String(v).trim() || null)
const MODES = ['CASH', 'UPI', 'CARD', 'BANK']
const DAY = 86400000

async function childFor(childId, user) {
  const c = await prisma.child.findUnique({ where: { id: childId } })
  if (!c) throw httpError(404, 'Child not found')
  assertBranch(user, c.branchId)
  return c
}
async function packageFor(id, user) {
  const p = await prisma.therapyPackage.findUnique({ where: { id } })
  if (!p || p.deletedAt) throw httpError(404, 'Package not found')
  assertBranch(user, p.branchId)
  return p
}
const one = async (id) => (await packagesWithMoney({ id }))[0]

function paymentInput(b) {
  const amountPaise = toPaise(b.amount)
  if (amountPaise <= 0) throw httpError(400, 'Enter the amount received')
  if (!MODES.includes(b.mode ?? 'CASH')) throw httpError(400, 'Choose the payment mode')
  return { amountPaise, mode: b.mode ?? 'CASH', paidOn: b.paidOn ? toDay(b.paidOn) : istToday(), reference: str(b.reference), note: str(b.note) }
}

async function assertNotOverpaid(tx, pkg, extraPaise, exceptPaymentId = null) {
  const paid = (await tx.therapyPayment.aggregate({ where: { packageId: pkg.id, deletedAt: null, ...(exceptPaymentId ? { id: { not: exceptPaymentId } } : {}) }, _sum: { amountPaise: true } }))._sum.amountPaise ?? 0
  if (paid + extraPaise > pkg.amountTotalPaise) throw httpError(400, `This is more than the balance due (${formatINR(Math.max(0, pkg.amountTotalPaise - paid))}).`)
}

export async function createPackage(b, user) {
  const child = await childFor(b.childId, user)
  if (!b.therapyTypeId) throw httpError(400, 'Choose the therapy')
  const totalSessions = Number(b.totalSessions)
  if (!Number.isInteger(totalSessions) || totalSessions < 1 || totalSessions > 500) throw httpError(400, 'Enter the number of sessions')
  const amountTotalPaise = toPaise(b.amountTotal)
  if (amountTotalPaise < 0) throw httpError(400, 'Invalid amount')
  const type = await prisma.therapyType.findUnique({ where: { id: b.therapyTypeId } })
  if (!type) throw httpError(400, 'Choose the therapy')
  const renewedFrom = b.renewedFromId ? await packageFor(b.renewedFromId, user) : null
  if (renewedFrom && renewedFrom.childId !== child.id) throw httpError(400, 'Renewal must be for the same child')
  const first = b.payment && toPaise(b.payment.amount) > 0 ? paymentInput(b.payment) : null
  if (first && first.amountPaise > amountTotalPaise) throw httpError(400, 'Payment is more than the package amount')

  const pkg = await prisma.$transaction(async (tx) => {
    await lockKey(tx, `therapy-child:${child.id}`)
    const p = await tx.therapyPackage.create({
      data: {
        childId: child.id, therapyTypeId: type.id, therapistId: str(b.therapistId), totalSessions, amountTotalPaise,
        startDate: b.startDate ? toDay(b.startDate) : istToday(), notes: str(b.notes), renewedFromId: renewedFrom?.id ?? null,
        branchId: child.branchId, createdById: user.id,
      },
    })
    if (first) await tx.therapyPayment.create({ data: { ...first, childId: child.id, packageId: p.id, branchId: child.branchId, receivedById: user.id } })
    // Sessions saved without a package ("unpaid sessions") of this therapy are
    // attached to the new package, oldest first, so none is lost.
    const loose = await tx.therapySession.findMany({
      where: { childId: child.id, therapyTypeId: type.id, unpaidSession: true, packageId: null, deletedAt: null },
      orderBy: [{ date: 'asc' }, { startTime: 'asc' }], take: totalSessions,
    })
    for (const s of loose) await tx.therapySession.update({ where: { id: s.id }, data: { packageId: p.id, countsForPackage: true, unpaidSession: false } })
    if (loose.length >= totalSessions) await tx.therapyPackage.update({ where: { id: p.id }, data: { status: 'FINISHED' } })
    await audit({ entity: 'PACKAGE', entityId: p.id, action: 'CREATE', user, newValue: { ...p, firstPayment: first, attachedUnpaidSessions: loose.map(s => s.id) } }, tx)
    return p
  })
  return one(pkg.id)
}

export async function renewPackage(id, b, user) {
  const old = await packageFor(id, user)
  return createPackage({
    childId: old.childId, therapyTypeId: old.therapyTypeId, therapistId: b.therapistId ?? old.therapistId,
    totalSessions: b.totalSessions ?? old.totalSessions, amountTotal: b.amountTotal ?? old.amountTotalPaise / 100,
    startDate: b.startDate, notes: b.notes, renewedFromId: old.id, payment: b.payment,
  }, user)
}

export async function updatePackage(id, b, user) {
  const old = await packageFor(id, user)
  const data = {}
  if (b.notes !== undefined) data.notes = str(b.notes)
  if (b.therapistId !== undefined) data.therapistId = str(b.therapistId)
  if (b.totalSessions !== undefined || b.amountTotal !== undefined) {
    if (!isAdmin(user)) throw httpError(403, 'Only an admin can change sessions or amount of a package')
    const used = (await usedCounts([id]))[id] ?? 0
    if (b.totalSessions !== undefined) {
      const n = Number(b.totalSessions)
      if (!Number.isInteger(n) || n < 1) throw httpError(400, 'Invalid number of sessions')
      if (n < used) throw httpError(400, `${used} sessions are already used`)
      data.totalSessions = n
      if (old.status !== 'CANCELLED') data.status = n > used ? 'ACTIVE' : 'FINISHED'
    }
    if (b.amountTotal !== undefined) {
      data.amountTotalPaise = toPaise(b.amountTotal)
      const paid = (await prisma.therapyPayment.aggregate({ where: { packageId: id, deletedAt: null }, _sum: { amountPaise: true } }))._sum.amountPaise ?? 0
      if (data.amountTotalPaise < paid) throw httpError(400, `${formatINR(paid)} is already paid`)
    }
  }
  const p = await prisma.therapyPackage.update({ where: { id }, data })
  await audit({ entity: 'PACKAGE', entityId: id, action: 'UPDATE', user, oldValue: old, newValue: p, reason: b.reason })
  return one(id)
}

export async function cancelPackage(id, b, user) {
  if (!isAdmin(user)) throw httpError(403, 'Only an admin can cancel a package')
  const old = await packageFor(id, user)
  if (!str(b.reason)) throw httpError(400, 'Please give a reason')
  const p = await prisma.therapyPackage.update({ where: { id }, data: { status: 'CANCELLED' } })
  await audit({ entity: 'PACKAGE', entityId: id, action: 'UPDATE', user, oldValue: old, newValue: p, reason: b.reason })
  return one(id)
}

// ── Payments ─────────────────────────────────────────────────────────────────
export async function recordPayment(b, user) {
  const child = await childFor(b.childId, user)
  const input = paymentInput(b)
  const pay = await prisma.$transaction(async (tx) => {
    let pkg = null
    if (b.packageId) {
      pkg = await tx.therapyPackage.findUnique({ where: { id: b.packageId } })
      if (!pkg || pkg.deletedAt || pkg.childId !== child.id) throw httpError(400, 'Package not found for this child')
      await lockKey(tx, `therapy-package-pay:${pkg.id}`)
      await assertNotOverpaid(tx, pkg, input.amountPaise)
    }
    const p = await tx.therapyPayment.create({ data: { ...input, childId: child.id, packageId: pkg?.id ?? null, branchId: child.branchId, receivedById: user.id } })
    await audit({ entity: 'PAYMENT', entityId: p.id, action: 'CREATE', user, newValue: p }, tx)
    return p
  })
  return pay
}

export async function deletePayment(id, b, user) {
  if (!isAdmin(user)) throw httpError(403, 'Only an admin can delete a payment')
  const old = await prisma.therapyPayment.findUnique({ where: { id } })
  if (!old || old.deletedAt) throw httpError(404, 'Payment not found')
  assertBranch(user, old.branchId)
  if (!str(b.reason)) throw httpError(400, 'Please give a reason')
  await prisma.therapyPayment.update({ where: { id }, data: { deletedAt: new Date() } })
  await audit({ entity: 'PAYMENT', entityId: id, action: 'DELETE', user, oldValue: old, reason: b.reason })
}

export async function listPayments(q = {}, user) {
  const branchId = branchScope(user, q.branchId)
  return prisma.therapyPayment.findMany({
    where: { deletedAt: null, ...(branchId ? { branchId } : {}), ...(q.childId ? { childId: q.childId } : {}), ...(q.packageId ? { packageId: q.packageId } : {}) },
    include: { child: { select: { id: true, code: true, name: true } }, package: { select: { id: true, totalSessions: true, therapyTypeId: true } } },
    orderBy: [{ paidOn: 'desc' }, { createdAt: 'desc' }], take: 500,
  })
}

// ── Renewals board ───────────────────────────────────────────────────────────
export async function renewals(q = {}, user) {
  const branchId = branchScope(user, q.branchId)
  const settings = await getSettings()
  const all = await packagesWithMoney({ ...(branchId ? { branchId } : {}), status: { in: ['ACTIVE', 'FINISHED'] } })
  // A finished package that already has a newer package for the same therapy is done.
  const renewedIds = new Set(all.map(p => p.renewedFromId).filter(Boolean))
  const newer = (p) => all.some(o => o.id !== p.id && o.childId === p.childId && o.therapyTypeId === p.therapyTypeId && new Date(o.startDate) > new Date(p.startDate))
  const live = all.filter(p => !(p.state === 'FINISHED' && (renewedIds.has(p.id) || newer(p)) && p.amountDuePaise === 0))
  const ids = live.map(p => p.id)
  const reminders = ids.length ? await prisma.remindersLog.findMany({ where: { packageId: { in: ids } }, orderBy: { sentAt: 'desc' } }) : []
  const today = istToday()
  const rows = live.map(p => {
    const since = p.lastPayment?.paidOn ?? p.startDate
    const dueDays = p.amountDuePaise > 0 ? Math.floor((today - new Date(since)) / DAY) : 0
    const lastReminder = reminders.find(r => r.packageId === p.id) ?? null
    const ending = p.state === 'ENDING' || p.state === 'FINISHED'
    const paymentDue = p.amountDuePaise > 0 && dueDays >= settings.paymentDueDays
    return { ...p, dueDays, lastReminder, ending, paymentDue, needsAction: (ending || paymentDue) && !lastReminder }
  })
  const f = q.filter ?? 'needs_action'
  const filtered = rows.filter(r =>
    f === 'all' ? true : f === 'payment_due' ? r.amountDuePaise > 0 : f === 'reminder_sent' ? !!r.lastReminder : (r.ending || r.paymentDue) && !r.lastReminder)
  const rank = (r) => (r.state === 'FINISHED' ? 0 : r.state === 'ENDING' ? 1 : r.paymentDue ? 2 : 3)
  filtered.sort((a, b) => rank(a) - rank(b) || a.left - b.left || b.amountDuePaise - a.amountDuePaise)
  const due = rows.filter(r => r.amountDuePaise > 0)
  return {
    kpis: {
      ending: rows.filter(r => r.state === 'ENDING').length,
      finished: rows.filter(r => r.state === 'FINISHED').length,
      duePaise: due.reduce((a, r) => a + r.amountDuePaise, 0),
      dueChildren: new Set(due.map(r => r.childId)).size,
      active: rows.filter(r => r.status === 'ACTIVE').length,
    },
    counts: {
      needs_action: rows.filter(r => (r.ending || r.paymentDue) && !r.lastReminder).length,
      payment_due: due.length,
      reminder_sent: rows.filter(r => r.lastReminder).length,
      all: rows.length,
    },
    rows: filtered,
    threshold: settings.packageAlertThreshold,
    paymentDueDays: settings.paymentDueDays,
  }
}

/** Badge number for the sidebar: packages ending/finished + payments overdue, not yet reminded. */
export async function renewalsBadge(user) {
  const r = await renewals({ filter: 'needs_action' }, user).catch(() => null)
  return { count: r?.counts.needs_action ?? 0 }
}

// ── WhatsApp ─────────────────────────────────────────────────────────────────
export async function whatsappMessage(q, user) {
  const settings = await getSettings()
  const template = q.template || 'PACKAGE_ENDING'
  const tpl = settings.whatsappTemplates[template]
  if (!tpl) throw httpError(400, 'Unknown template')
  let p = null, child
  if (q.packageId) { await packageFor(q.packageId, user); p = await one(q.packageId); child = p.child }
  else { child = await childFor(q.childId, user) }
  const therapy = p?.therapyType?.name ?? (q.therapyTypeId ? (await prisma.therapyType.findUnique({ where: { id: q.therapyTypeId } }))?.name : '') ?? ''
  const due = p?.amountDuePaise ?? 0
  const text = fillTemplate(tpl.text, {
    parent_name: child.parentName || 'Parent', child_name: child.name.split(' ')[0], therapy,
    sessions_left: p?.left ?? '', total_sessions: p?.totalSessions ?? '',
    amount_due: formatINR(due, { decimals: due % 100 !== 0 }).replace('₹', ''), amount_due_paise: due,
    clinic_name: settings.clinicName,
  })
  const phone = normalisePhone(child.whatsappPhone || child.phone)
  return { template, label: tpl.label, text, phone, phoneMissing: !phone, link: phone ? whatsappLink(phone, text) : null, childName: child.name }
}

export async function logReminder(b, user) {
  const msg = await whatsappMessage(b, user)
  if (msg.phoneMissing) throw httpError(400, 'Phone missing — add a valid mobile number to the child profile')
  const text = str(b.text) ?? msg.text
  const row = await prisma.remindersLog.create({
    data: { childId: b.childId ?? (await prisma.therapyPackage.findUnique({ where: { id: b.packageId } })).childId, packageId: b.packageId ?? null, template: msg.template, phone: msg.phone, messageText: text, sentById: user.id },
  })
  return { ...row, link: whatsappLink(msg.phone, text) }
}
