// Therapy sessions: the single source of truth. Saving a row snapshots the fee,
// share and earning in force that day; every counter elsewhere reads these rows.
import prisma from '../../config/db.js'
import { lockKey } from '../../utils/stockLedger.js'
import {
  ATTENDANCE, attendanceEffect, resolveFee, termsOn, sessionSnapshot, shareOf, pickPackage, packageCounters,
  toDay, istToday, monthOf, weekdayOf,
} from '../../services/therapy/sessionMath.js'
import { httpError, isAdmin, branchScope, assertBranch, audit, getSettings } from './common.js'

const TIME = /^([01]\d|2[0-3]):[0-5]\d$/
const str = (v) => (v === undefined || v === null ? null : String(v).trim() || null)
const DAY = 86400000
const dedupeKey = (s) => [s.childId, s.therapyTypeId, s.therapistId, s.date.toISOString().slice(0, 10), s.startTime ?? '-'].join('|')
export const LIVE = { deletedAt: null }

// ── Package counters (computed from rows) ────────────────────────────────────
/** { packageId: usedCount } for the given packages. */
export async function usedCounts(packageIds, db = prisma) {
  if (!packageIds.length) return {}
  const rows = await db.therapySession.groupBy({
    by: ['packageId'], where: { packageId: { in: packageIds }, countsForPackage: true, ...LIVE }, _count: { _all: true },
  })
  return Object.fromEntries(rows.map(r => [r.packageId, r._count._all]))
}

/** Packages decorated with used / left / state. */
export async function withCounters(packages, db = prisma) {
  const settings = await getSettings(db)
  const used = await usedCounts(packages.map(p => p.id), db)
  return packages.map(p => ({ ...p, ...packageCounters(p, used[p.id] ?? 0, settings.packageAlertThreshold) }))
}

/** Keep ACTIVE ↔ FINISHED in step with the rows (never touches CANCELLED). */
async function refreshPackageStatus(tx, packageIds) {
  const ids = [...new Set(packageIds.filter(Boolean))]
  if (!ids.length) return
  const pkgs = await tx.therapyPackage.findMany({ where: { id: { in: ids } } })
  const used = await usedCounts(ids, tx)
  for (const p of pkgs) {
    if (p.status === 'CANCELLED') continue
    const next = (used[p.id] ?? 0) >= p.totalSessions ? 'FINISHED' : 'ACTIVE'
    if (next !== p.status) await tx.therapyPackage.update({ where: { id: p.id }, data: { status: next } })
  }
}

// ── Rules for who may write which day ────────────────────────────────────────
async function assertCanWrite(user, date, { reason, settings, action = 'save' }) {
  const today = istToday()
  const ageDays = Math.round((today - date) / DAY)
  if (date > new Date(today.getTime() + 60 * DAY)) throw httpError(400, 'Date is too far in the future')
  if (!isAdmin(user)) {
    if (ageDays > settings.staffEditDays) throw httpError(403, `You can ${action} sessions for today and yesterday only. Please ask an admin.`)
  } else if (ageDays > 2 && !str(reason)) {
    throw httpError(400, 'This session is more than 2 days old. Please give a reason.')
  }
  const run = await prisma.payrollRun.findUnique({ where: { month: monthOf(date) } })
  if (run?.status === 'SENT') throw httpError(409, `${monthOf(date)} payroll is sent to Expenses (locked). Add a correction in the next open month instead.`)
}

// ── Build the row (fee, package, snapshot) ───────────────────────────────────
async function buildRow(tx, { child, date, therapyTypeId, therapistId, attendance, existingId = null, keep = null }, settings) {
  const [type, therapist] = await Promise.all([
    tx.therapyType.findUnique({ where: { id: therapyTypeId } }),
    tx.therapist.findUnique({ where: { id: therapistId }, include: { payTerms: true } }),
  ])
  if (!type) throw httpError(400, 'Choose the therapy')
  if (!therapist) throw httpError(400, 'Choose the therapist')
  if (therapist.branchId !== child.branchId) throw httpError(400, `${therapist.name} works at another branch`)
  const effect = attendanceEffect(attendance, settings.attendanceRules)

  // Package: oldest ACTIVE package of this child + therapy with sessions left.
  const packages = await tx.therapyPackage.findMany({ where: { childId: child.id, therapyTypeId, deletedAt: null, status: { in: ['ACTIVE', 'FINISHED'] } } })
  const used = await usedCounts(packages.map(p => p.id), tx)
  if (existingId && keep?.packageId && keep.countsForPackage) used[keep.packageId] = Math.max(0, (used[keep.packageId] ?? 1) - 1) // its own slot
  let pkg = keep?.packageId && packages.find(p => p.id === keep.packageId && (p.totalSessions - (used[p.id] ?? 0)) > 0) || null
  if (!pkg) pkg = pickPackage(packages, used)
  const lastPkg = [...packages].sort((a, b) => new Date(b.startDate) - new Date(a.startDate))[0] ?? null
  const unpaidSession = effect.countsForPackage && !pkg && !type.isAssessment && !type.isGroup

  let feePaise, terms
  if (keep) {
    // Editing the same child/therapy/therapist/date: the saved fee and share stay.
    feePaise = keep.feePerSessionPaise
    terms = keep.payModel ? { ...termsOn(therapist.payTerms, date), model: keep.payModel, shareBp: keep.shareBp, hybridShareBp: keep.shareBp } : termsOn(therapist.payTerms, date)
  } else {
    const rates = await tx.childTherapistRate.findMany({ where: { childId: child.id, therapyTypeId } })
    feePaise = resolveFee({ date, therapistId, rates, pkg: pkg ?? lastPkg, therapyType: type }).feePaise
    terms = termsOn(therapist.payTerms, date)
  }
  const snap = sessionSnapshot({ attendance, rules: settings.attendanceRules, feePaise, terms })
  return {
    type, therapist,
    data: {
      ...snap,
      packageId: pkg?.id ?? null,
      countsForPackage: effect.countsForPackage && !!pkg, // only a package slot can be used
      unpaidSession,
      payrollMonth: monthOf(date),
    },
  }
}

function inputs(b) {
  const attendance = b.attendance ?? 'PRESENT'
  if (!ATTENDANCE.includes(attendance)) throw httpError(400, 'Choose attendance')
  const startTime = str(b.startTime), endTime = str(b.endTime)
  if (startTime && !TIME.test(startTime)) throw httpError(400, 'In time must be HH:MM')
  if (endTime && !TIME.test(endTime)) throw httpError(400, 'Out time must be HH:MM')
  if (startTime && endTime && endTime <= startTime) throw httpError(400, 'Out time must be after in time')
  if (!b.childId) throw httpError(400, 'Choose the child')
  if (!b.therapyTypeId) throw httpError(400, 'Choose the therapy')
  if (!b.therapistId) throw httpError(400, 'Choose the therapist')
  return { date: toDay(b.date ?? istToday()), childId: b.childId, therapyTypeId: b.therapyTypeId, therapistId: b.therapistId, attendance, startTime, endTime, note: str(b.note), groupKey: str(b.groupKey) }
}

const sessionInclude = {
  child: { select: { id: true, code: true, name: true } },
  therapyType: { select: { id: true, name: true, isAssessment: true, isGroup: true } },
  therapist: { select: { id: true, name: true } },
  package: { select: { id: true, totalSessions: true, status: true } },
}

/** Counts shown in the "on save" preview and returned after saving. */
export async function impactCounts({ childId, therapyTypeId, therapistId, date, packageId }, db = prisma) {
  const month = monthOf(date)
  const child = await db.child.findUnique({ where: { id: childId }, select: { branchId: true } })
  const [therapistMonth, therapyMonth, pkg] = await Promise.all([
    db.therapySession.count({ where: { therapistId, payrollMonth: month, countsAsSession: true, ...LIVE } }),
    db.therapySession.count({ where: { therapyTypeId, payrollMonth: month, countsAsSession: true, branchId: child?.branchId, ...LIVE } }),
    packageId ? db.therapyPackage.findUnique({ where: { id: packageId } }) : null,
  ])
  let packageLeft = null
  if (pkg) packageLeft = Math.max(0, pkg.totalSessions - ((await usedCounts([pkg.id], db))[pkg.id] ?? 0))
  return { month, therapistMonth, therapyMonth, packageLeft, packageTotal: pkg?.totalSessions ?? null }
}

/** What saving would change (no write). */
export async function previewSession(b, user) {
  const inp = inputs(b)
  const child = await prisma.child.findUnique({ where: { id: inp.childId } })
  if (!child) throw httpError(404, 'Child not found')
  assertBranch(user, child.branchId)
  const settings = await getSettings()
  const { data, type, therapist } = await buildRow(prisma, { ...inp, child }, settings)
  const now = await impactCounts({ ...inp, packageId: data.packageId })
  return {
    packageBefore: now.packageLeft, packageAfter: now.packageLeft === null ? null : now.packageLeft - (data.countsForPackage ? 1 : 0),
    packageTotal: now.packageTotal, unpaidSession: data.unpaidSession,
    therapist: therapist.name, therapistBefore: now.therapistMonth, therapistAfter: now.therapistMonth + (data.countsAsSession ? 1 : 0),
    therapy: type.name, therapyBefore: now.therapyMonth, therapyAfter: now.therapyMonth + (data.countsAsSession ? 1 : 0),
    month: now.month, countsForPackage: data.countsForPackage, countsForPay: data.countsForPay,
  }
}

export async function createSession(b, user) {
  const inp = inputs(b)
  const settings = await getSettings()
  await assertCanWrite(user, inp.date, { reason: b.reason, settings })
  const child = await prisma.child.findUnique({ where: { id: inp.childId } })
  if (!child) throw httpError(404, 'Child not found')
  assertBranch(user, child.branchId)
  try {
    const row = await prisma.$transaction(async (tx) => {
      await lockKey(tx, `therapy-child:${child.id}`)
      const { data } = await buildRow(tx, { ...inp, child }, settings)
      const created = await tx.therapySession.create({
        data: {
          ...inp, ...data, branchId: child.branchId, createdById: user.id,
          dedupeKey: dedupeKey(inp),
        },
        include: sessionInclude,
      })
      await refreshPackageStatus(tx, [created.packageId])
      await audit({ entity: 'SESSION', entityId: created.id, action: 'CREATE', user, newValue: created, reason: b.reason }, tx)
      return created
    })
    return { session: row, impact: await impactCounts({ ...inp, packageId: row.packageId }) }
  } catch (e) {
    if (e?.code === 'P2002') throw httpError(409, 'Already marked: this child already has this session at this time.')
    throw e
  }
}

export async function updateSession(id, b, user) {
  const old = await prisma.therapySession.findUnique({ where: { id } })
  if (!old || old.deletedAt) throw httpError(404, 'Session not found')
  assertBranch(user, old.branchId)
  const settings = await getSettings()
  await assertCanWrite(user, old.date, { reason: b.reason, settings, action: 'edit' })
  const inp = inputs({
    date: old.date.toISOString().slice(0, 10), childId: old.childId, therapyTypeId: old.therapyTypeId, therapistId: old.therapistId,
    attendance: old.attendance, startTime: old.startTime, endTime: old.endTime, note: old.note, groupKey: old.groupKey, ...b,
  })
  if (inp.date.getTime() !== old.date.getTime()) await assertCanWrite(user, inp.date, { reason: b.reason, settings, action: 'move' })
  const child = await prisma.child.findUnique({ where: { id: inp.childId } })
  if (!child) throw httpError(404, 'Child not found')
  assertBranch(user, child.branchId)
  const same = inp.childId === old.childId && inp.therapyTypeId === old.therapyTypeId && inp.therapistId === old.therapistId && inp.date.getTime() === old.date.getTime()
  try {
    const row = await prisma.$transaction(async (tx) => {
      await lockKey(tx, `therapy-child:${child.id}`)
      if (old.childId !== child.id) await lockKey(tx, `therapy-child:${old.childId}`)
      const { data } = await buildRow(tx, { ...inp, child, existingId: id, keep: same ? old : null }, settings)
      const updated = await tx.therapySession.update({
        where: { id },
        data: { ...inp, ...data, branchId: child.branchId, updatedById: user.id, dedupeKey: dedupeKey(inp) },
        include: sessionInclude,
      })
      await refreshPackageStatus(tx, [old.packageId, updated.packageId])
      await audit({ entity: 'SESSION', entityId: id, action: 'UPDATE', user, oldValue: old, newValue: updated, reason: b.reason }, tx)
      return updated
    })
    return { session: row, impact: await impactCounts({ ...inp, packageId: row.packageId }) }
  } catch (e) {
    if (e?.code === 'P2002') throw httpError(409, 'Already marked: this child already has this session at this time.')
    throw e
  }
}

export async function deleteSession(id, b = {}, user) {
  const old = await prisma.therapySession.findUnique({ where: { id } })
  if (!old || old.deletedAt) throw httpError(404, 'Session not found')
  assertBranch(user, old.branchId)
  const settings = await getSettings()
  await assertCanWrite(user, old.date, { reason: b.reason, settings, action: 'delete' })
  await prisma.$transaction(async (tx) => {
    await lockKey(tx, `therapy-child:${old.childId}`)
    await tx.therapySession.update({ where: { id }, data: { deletedAt: new Date(), deletedById: user.id, deleteReason: str(b.reason), dedupeKey: null } })
    await refreshPackageStatus(tx, [old.packageId])
    await audit({ entity: 'SESSION', entityId: id, action: 'DELETE', user, oldValue: old, reason: b.reason }, tx)
  })
}

/** Undo a session the same user just marked (within 10 minutes). */
export async function undoSession(id, user) {
  const old = await prisma.therapySession.findUnique({ where: { id } })
  if (!old || old.deletedAt) throw httpError(404, 'Session not found')
  assertBranch(user, old.branchId)
  if (old.createdById !== user.id || Date.now() - new Date(old.createdAt).getTime() > 10 * 60000) throw httpError(403, 'Undo is only possible for 10 minutes after marking')
  await deleteSession(id, { reason: 'Undo' }, { ...user, role: user.role })
}

/** Group activity: one row per child present (keeps one-row-per-session true). */
export async function markGroup(b, user) {
  const date = toDay(b.date ?? istToday())
  const groupKey = str(b.groupKey) || `G-${b.therapistId}-${date.toISOString().slice(0, 10)}-${b.startTime ?? ''}`
  const results = []
  for (const entry of b.children ?? []) {
    const existing = await prisma.therapySession.findFirst({ where: { groupKey, childId: entry.childId, ...LIVE } })
    const body = { ...b, date: date.toISOString().slice(0, 10), childId: entry.childId, attendance: entry.attendance ?? 'PRESENT', groupKey }
    results.push(existing ? (await updateSession(existing.id, body, user)).session : (await createSession(body, user)).session)
  }
  return results
}

// ── Today's Sessions ─────────────────────────────────────────────────────────
export async function todaySessions(q = {}, user) {
  const date = toDay(q.date ?? istToday())
  const branchId = branchScope(user, q.branchId)
  if (!branchId) throw httpError(400, 'Choose a branch')
  const settings = await getSettings()
  const weekday = weekdayOf(date)
  const [schedules, sessions] = await Promise.all([
    prisma.weeklySchedule.findMany({
      where: { branchId, weekday, activeFrom: { lte: date }, OR: [{ activeTo: null }, { activeTo: { gte: date } }], child: { status: 'ACTIVE' } },
      include: { child: { select: { id: true, code: true, name: true, dob: true, phone: true, whatsappPhone: true, parentName: true } }, therapyType: true, therapist: { select: { id: true, name: true } } },
      orderBy: [{ startTime: 'asc' }],
    }),
    prisma.therapySession.findMany({ where: { branchId, date, ...LIVE }, include: sessionInclude, orderBy: [{ startTime: 'asc' }, { createdAt: 'asc' }] }),
  ])

  // Package left for every child + therapy on the list.
  const pairs = [...schedules.map(s => [s.childId, s.therapyTypeId]), ...sessions.map(s => [s.childId, s.therapyTypeId])]
  const childIds = [...new Set(pairs.map(p => p[0]))]
  const pkgs = childIds.length ? await withCounters(await prisma.therapyPackage.findMany({ where: { childId: { in: childIds }, deletedAt: null, status: { in: ['ACTIVE', 'FINISHED'] } }, orderBy: { startDate: 'asc' } })) : []
  const pkgFor = (childId, therapyTypeId) => {
    const list = pkgs.filter(p => p.childId === childId && p.therapyTypeId === therapyTypeId)
    return list.find(p => p.status === 'ACTIVE' && p.left > 0) ?? list[list.length - 1] ?? null
  }
  const pkgView = (p) => p && { id: p.id, used: p.used, left: p.left, total: p.totalSessions, state: p.state }

  const used = new Set()
  const rows = []
  const groups = new Map()
  for (const s of schedules) {
    if (s.therapyType.isGroup) {
      const k = `${s.therapistId}|${s.therapyTypeId}|${s.startTime}`
      const g = groups.get(k) ?? { kind: 'GROUP', key: `G-${s.therapistId}-${date.toISOString().slice(0, 10)}-${s.startTime}`, startTime: s.startTime, endTime: s.endTime, therapyType: s.therapyType, therapist: s.therapist, children: [] }
      const sess = sessions.find(x => x.groupKey === g.key && x.childId === s.childId)
      if (sess) used.add(sess.id)
      g.children.push({ child: s.child, session: sess ?? null })
      groups.set(k, g)
      continue
    }
    const sess = sessions.find(x => !used.has(x.id) && x.childId === s.childId && x.therapyTypeId === s.therapyTypeId && (x.startTime === s.startTime || !x.startTime))
      ?? sessions.find(x => !used.has(x.id) && x.childId === s.childId && x.therapyTypeId === s.therapyTypeId)
    if (sess) used.add(sess.id)
    rows.push({ kind: 'SCHEDULED', scheduleId: s.id, startTime: s.startTime, endTime: s.endTime, child: s.child, therapyType: s.therapyType, therapist: sess?.therapist ?? s.therapist, session: sess ?? null, package: pkgView(pkgFor(s.childId, s.therapyTypeId)) })
  }
  for (const g of groups.values()) rows.push(g)
  // Sessions saved for a group that is not on today's plan, or walk-ins / extras.
  for (const s of sessions) {
    if (used.has(s.id)) continue
    if (s.groupKey) {
      let g = [...groups.values()].find(x => x.key === s.groupKey)
      if (!g) { g = { kind: 'GROUP', key: s.groupKey, startTime: s.startTime, endTime: s.endTime, therapyType: s.therapyType, therapist: s.therapist, children: [] }; groups.set(s.groupKey, g); rows.push(g) }
      g.children.push({ child: s.child, session: s })
      continue
    }
    rows.push({ kind: 'EXTRA', startTime: s.startTime, endTime: s.endTime, child: s.child, therapyType: s.therapyType, therapist: s.therapist, session: s, package: pkgView(pkgFor(s.childId, s.therapyTypeId)) })
  }
  rows.sort((a, b) => String(a.startTime ?? '99').localeCompare(String(b.startTime ?? '99')))

  const marked = sessions
  const present = marked.filter(s => s.attendance === 'PRESENT' || s.attendance === 'MAKEUP').length
  const absent = marked.filter(s => s.attendance.startsWith('ABSENT')).length
  const toMark = rows.reduce((a, r) => a + (r.kind === 'GROUP' ? (r.children.some(c => c.session) ? 0 : 1) : r.session ? 0 : 1), 0)
  const ending = (await withCounters(await prisma.therapyPackage.findMany({ where: { branchId, status: 'ACTIVE', deletedAt: null } })))
    .filter(p => p.state === 'ENDING' || p.state === 'FINISHED').length
  return {
    date: date.toISOString().slice(0, 10),
    kpis: { scheduled: rows.filter(r => r.kind !== 'EXTRA').length, present, absent, toMark, packagesEnding: ending },
    rows,
  }
}

/** Sessions list for a child / therapist / filters (history tables). */
export async function listSessions(q = {}, user) {
  const branchId = branchScope(user, q.branchId)
  const where = { ...LIVE, ...(branchId ? { branchId } : {}) }
  if (q.childId) where.childId = q.childId
  if (q.therapistId) where.therapistId = q.therapistId
  if (q.therapyTypeId) where.therapyTypeId = q.therapyTypeId
  if (q.month) where.payrollMonth = q.month
  else if (q.year) where.payrollMonth = { startsWith: `${q.year}-` }
  const take = Math.min(2000, Number(q.limit) || 500)
  return prisma.therapySession.findMany({ where, include: sessionInclude, orderBy: [{ date: 'desc' }, { startTime: 'desc' }], take })
}

export { sessionInclude, shareOf }
