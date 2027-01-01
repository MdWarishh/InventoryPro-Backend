// Masters: therapy types, therapists (+ aliases, pay terms), children,
// weekly schedule and child-specific rates.
import prisma from '../../config/db.js'
import { toPaise, toBp, toDay, normalisePhone } from '../../services/therapy/sessionMath.js'
import { httpError, isAdmin, isSuperAdmin, branchScope, writeBranch, assertBranch, audit } from './common.js'

const str = (v) => (v === undefined || v === null ? null : String(v).trim() || null)
const optDay = (v) => (v ? toDay(v) : null)
const optInt = (v) => (v === '' || v === undefined || v === null ? null : Number.isInteger(Number(v)) ? Number(v) : (() => { throw httpError(400, `Invalid number: ${v}`) })())
export const normaliseAlias = (s) => String(s ?? '').toLowerCase().replace(/\s+/g, ' ').trim()
const TIME = /^([01]\d|2[0-3]):[0-5]\d$/
const time = (v, label) => { const t = str(v); if (t && !TIME.test(t)) throw httpError(400, `${label} must be HH:MM`); return t }

// ── Therapy types ────────────────────────────────────────────────────────────
export const DEFAULT_THERAPY_TYPES = [
  ['Speech Therapy', 'ST', false, false], ['Occupational Therapy', 'OT', false, false], ['Behaviour Therapy', 'BT', false, false],
  ['ABA Therapy', 'ABA', false, false], ['Special Education', 'SE', false, false], ['Group Activity', 'GA', false, true],
  ['Speech Assessment', 'SA', true, false], ['OT Assessment', 'OTA', true, false], ['Special Education Assessment', 'SEA', true, false],
]

export async function listTherapyTypes({ includeInactive } = {}) {
  if ((await prisma.therapyType.count()) === 0) {
    await prisma.therapyType.createMany({
      data: DEFAULT_THERAPY_TYPES.map(([name, shortName, isAssessment, isGroup], i) => ({
        name, shortName, isAssessment, isGroup, position: i, defaultPackageSessions: isAssessment || isGroup ? 0 : 20,
      })),
      skipDuplicates: true,
    })
  }
  return prisma.therapyType.findMany({ where: includeInactive ? {} : { active: true }, orderBy: [{ position: 'asc' }, { name: 'asc' }] })
}

function typeData(b) {
  const d = {}
  if (b.name !== undefined) { d.name = str(b.name); if (!d.name) throw httpError(400, 'Name is required') }
  if (b.shortName !== undefined) d.shortName = str(b.shortName)
  if (b.isAssessment !== undefined) d.isAssessment = !!b.isAssessment
  if (b.isGroup !== undefined) d.isGroup = !!b.isGroup
  if (b.defaultFee !== undefined) d.defaultFeePaise = toPaise(b.defaultFee)
  if (b.defaultPackageSessions !== undefined) d.defaultPackageSessions = optInt(b.defaultPackageSessions) ?? 0
  if (b.active !== undefined) d.active = !!b.active
  if (b.position !== undefined) d.position = optInt(b.position) ?? 0
  return d
}
const dup = (e, msg) => { if (e?.code === 'P2002') throw httpError(409, msg); throw e }

export async function createTherapyType(b, user) {
  const t = await prisma.therapyType.create({ data: typeData(b) }).catch(e => dup(e, 'A therapy with this name already exists'))
  await audit({ entity: 'THERAPY_TYPE', entityId: t.id, action: 'CREATE', user, newValue: t })
  return t
}
export async function updateTherapyType(id, b, user) {
  const old = await prisma.therapyType.findUnique({ where: { id } })
  if (!old) throw httpError(404, 'Therapy not found')
  const t = await prisma.therapyType.update({ where: { id }, data: typeData(b) }).catch(e => dup(e, 'A therapy with this name already exists'))
  await audit({ entity: 'THERAPY_TYPE', entityId: id, action: 'UPDATE', user, oldValue: old, newValue: t })
  return t
}

// ── Therapists ───────────────────────────────────────────────────────────────
const therapistInclude = {
  therapies: { include: { therapyType: { select: { id: true, name: true, shortName: true } } } },
  aliases: { select: { id: true, alias: true } },
  payTerms: { orderBy: [{ effectiveFrom: 'desc' }, { createdAt: 'desc' }] },
  branch: { select: { id: true, name: true } },
}

export async function listTherapists(q = {}, user) {
  const branchId = branchScope(user, q.branchId)
  return prisma.therapist.findMany({
    where: { ...(branchId ? { branchId } : {}), ...(q.status ? { status: q.status } : {}) },
    include: therapistInclude,
    orderBy: [{ status: 'asc' }, { name: 'asc' }],
  })
}

export async function getTherapist(id, user) {
  const t = await prisma.therapist.findUnique({ where: { id }, include: therapistInclude })
  if (!t) throw httpError(404, 'Therapist not found')
  assertBranch(user, t.branchId)
  return t
}

async function nextTherapistCode(db) {
  const rows = await db.therapist.findMany({ select: { code: true } })
  const max = rows.reduce((m, r) => Math.max(m, Number(/(\d+)$/.exec(r.code)?.[1] ?? 0)), 0)
  return `TH-${String(max + 1).padStart(2, '0')}`
}

function therapistData(b) {
  const d = {}
  if (b.name !== undefined) { d.name = str(b.name); if (!d.name) throw httpError(400, 'Name is required') }
  for (const k of ['phone', 'qualification', 'rciRegNo', 'workingHours', 'photoUrl']) if (b[k] !== undefined) d[k] = str(b[k])
  if (b.experienceYears !== undefined) d.experienceYears = optInt(b.experienceYears)
  if (b.joinedOn !== undefined) d.joinedOn = optDay(b.joinedOn)
  if (b.status !== undefined) { if (!['ACTIVE', 'INACTIVE'].includes(b.status)) throw httpError(400, 'Invalid status'); d.status = b.status }
  if (b.userId !== undefined) d.userId = str(b.userId)
  return d
}

async function setAliases(tx, therapistId, name, aliases = []) {
  const wanted = [...new Set([name, ...aliases].map(normaliseAlias).filter(Boolean))]
  for (const alias of wanted) {
    const other = await tx.therapistAlias.findUnique({ where: { alias } })
    if (other && other.therapistId !== therapistId) throw httpError(409, `"${alias}" is already used for another therapist`)
    if (!other) await tx.therapistAlias.create({ data: { alias, therapistId } })
  }
}

export async function createTherapist(b, user) {
  if (!isAdmin(user)) throw httpError(403, 'Only an admin can add therapists')
  const branchId = writeBranch(user, b.branchId)
  const data = therapistData(b)
  if (!data.name) throw httpError(400, 'Name is required')
  const t = await prisma.$transaction(async (tx) => {
    const created = await tx.therapist.create({ data: { ...data, code: str(b.code) || await nextTherapistCode(tx), branchId } })
    for (const therapyTypeId of b.therapyTypeIds ?? []) await tx.therapistTherapy.create({ data: { therapistId: created.id, therapyTypeId } })
    await setAliases(tx, created.id, created.name, b.aliases)
    if (b.payTerms && !isSuperAdmin(user)) throw httpError(403, 'Only the main admin can set pay terms')
    if (b.payTerms) await tx.therapistPayTerm.create({ data: { ...payTermData(b.payTerms), therapistId: created.id, createdById: user.id } })
    await audit({ entity: 'THERAPIST', entityId: created.id, action: 'CREATE', user, newValue: { ...created, therapyTypeIds: b.therapyTypeIds, payTerms: b.payTerms } }, tx)
    return created
  }).catch(e => dup(e, 'Therapist code or login is already used'))
  return getTherapist(t.id, user)
}

export async function updateTherapist(id, b, user) {
  if (!isAdmin(user)) throw httpError(403, 'Only an admin can edit therapists')
  const old = await getTherapist(id, user)
  await prisma.$transaction(async (tx) => {
    const data = therapistData(b)
    if (isAdmin(user) && b.branchId && user.role === 'SUPER_ADMIN') data.branchId = b.branchId
    const t = await tx.therapist.update({ where: { id }, data })
    if (Array.isArray(b.therapyTypeIds)) {
      await tx.therapistTherapy.deleteMany({ where: { therapistId: id } })
      for (const therapyTypeId of b.therapyTypeIds) await tx.therapistTherapy.create({ data: { therapistId: id, therapyTypeId } })
    }
    if (Array.isArray(b.aliases) || b.name !== undefined) await setAliases(tx, id, t.name, b.aliases)
    await audit({ entity: 'THERAPIST', entityId: id, action: 'UPDATE', user, oldValue: old, newValue: b }, tx)
  }).catch(e => dup(e, 'Therapist code or login is already used'))
  return getTherapist(id, user)
}

export async function removeAlias(therapistId, aliasId, user) {
  if (!isAdmin(user)) throw httpError(403, 'Only an admin can edit therapists')
  await getTherapist(therapistId, user)
  await prisma.therapistAlias.deleteMany({ where: { id: aliasId, therapistId } })
}

// ── Pay terms (effective-dated, never edited — a change is a new row) ────────
const MODELS = ['PERCENTAGE', 'FIXED', 'HYBRID', 'PER_SESSION_FLAT']
export function payTermData(b) {
  if (!MODELS.includes(b.model)) throw httpError(400, 'Choose a pay model')
  if (!b.effectiveFrom) throw httpError(400, 'Effective from date is required')
  const d = { model: b.model, effectiveFrom: toDay(b.effectiveFrom), note: str(b.note) }
  if (b.model === 'PERCENTAGE') { d.shareBp = toBp(b.sharePercent); if (!d.shareBp) throw httpError(400, 'Enter the share %') }
  if (b.model === 'FIXED') { d.fixedMonthlyPaise = toPaise(b.fixedMonthly); if (!d.fixedMonthlyPaise) throw httpError(400, 'Enter the monthly amount'); d.shareBp = toBp(b.sharePercent) }
  if (b.model === 'HYBRID') {
    d.hybridBasePaise = toPaise(b.hybridBase); d.hybridTargetSessions = optInt(b.hybridTargetSessions) ?? 0; d.hybridShareBp = toBp(b.hybridSharePercent)
    if (!d.hybridShareBp) throw httpError(400, 'Enter the % paid after the target')
  }
  if (b.model === 'PER_SESSION_FLAT') { d.flatPerSessionPaise = toPaise(b.flatPerSession); if (!d.flatPerSessionPaise) throw httpError(400, 'Enter the amount per session') }
  return d
}

export async function addPayTerm(therapistId, b, user) {
  if (!isSuperAdmin(user)) throw httpError(403, 'Only the main admin can change pay terms')
  await getTherapist(therapistId, user)
  const data = payTermData(b)
  await assertMonthOpen(data.effectiveFrom.toISOString().slice(0, 7), 'change pay terms from')
  const row = await prisma.therapistPayTerm.create({ data: { ...data, therapistId, createdById: user.id } })
  await audit({ entity: 'PAY_TERM', entityId: row.id, action: 'CREATE', user, newValue: row, reason: data.note })
  return row
}

/** A month sent to Expenses is locked. */
export async function assertMonthOpen(month, what = 'change') {
  const run = await prisma.payrollRun.findUnique({ where: { month } })
  if (run?.status === 'SENT') throw httpError(409, `${month} payroll is already sent to Expenses (locked). You cannot ${what} a locked month.`)
}

// ── Children ─────────────────────────────────────────────────────────────────
async function nextChildCode(db) {
  const rows = await db.child.findMany({ select: { code: true } })
  const max = rows.reduce((m, r) => Math.max(m, Number(/(\d+)$/.exec(r.code)?.[1] ?? 0)), 0)
  return `LMR-${String(max + 1).padStart(4, '0')}`
}

const STATUSES = ['ACTIVE', 'ON_HOLD', 'DISCHARGED']
function childData(b) {
  const d = {}
  if (b.name !== undefined) { d.name = str(b.name); if (!d.name) throw httpError(400, "Child's name is required") }
  for (const k of ['gender', 'parentName', 'parentRelation', 'address', 'mainConcern', 'referredBy', 'notes', 'leadId']) if (b[k] !== undefined) d[k] = str(b[k])
  for (const k of ['phone', 'whatsappPhone']) if (b[k] !== undefined) {
    const raw = str(b[k])
    if (raw && !normalisePhone(raw)) throw httpError(400, `${k === 'phone' ? 'Phone' : 'WhatsApp number'} is not a valid Indian mobile number`)
    d[k] = raw ? '+' + normalisePhone(raw) : null
  }
  if (b.dob !== undefined) d.dob = optDay(b.dob)
  if (b.joinedOn !== undefined) d.joinedOn = optDay(b.joinedOn)
  if (b.status !== undefined) { if (!STATUSES.includes(b.status)) throw httpError(400, 'Invalid status'); d.status = b.status }
  return d
}

export async function listChildren(q = {}, user) {
  const branchId = branchScope(user, q.branchId)
  const page = Math.max(1, Number(q.page) || 1)
  const limit = Math.min(200, Math.max(1, Number(q.limit) || 25))
  const s = str(q.search)
  const digits = s?.replace(/\D/g, '')
  const where = {
    ...(branchId ? { branchId } : {}),
    ...(q.status ? { status: q.status } : {}),
    ...(s ? { OR: [
      { name: { contains: s, mode: 'insensitive' } },
      { code: { contains: s, mode: 'insensitive' } },
      { parentName: { contains: s, mode: 'insensitive' } },
      ...(digits && digits.length >= 4 ? [{ phone: { contains: digits.slice(-10) } }, { whatsappPhone: { contains: digits.slice(-10) } }] : []),
    ] } : {}),
  }
  const [total, items] = await Promise.all([
    prisma.child.count({ where }),
    prisma.child.findMany({
      where, orderBy: [{ status: 'asc' }, { name: 'asc' }], skip: (page - 1) * limit, take: limit,
      include: { branch: { select: { id: true, name: true } } },
    }),
  ])
  return { items, total, page, pages: Math.max(1, Math.ceil(total / limit)) }
}

export async function getChildBasic(id, user) {
  const c = await prisma.child.findUnique({ where: { id }, include: { branch: { select: { id: true, name: true } } } })
  if (!c) throw httpError(404, 'Child not found')
  assertBranch(user, c.branchId)
  return c
}

export async function createChild(b, user) {
  const branchId = writeBranch(user, b.branchId)
  const data = childData(b)
  if (!data.name) throw httpError(400, "Child's name is required")
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      const c = await prisma.$transaction(async (tx) => {
        const row = await tx.child.create({ data: { ...data, joinedOn: data.joinedOn ?? toDay(new Date(Date.now() + 19800000)), code: await nextChildCode(tx), branchId, createdById: user.id } })
        await audit({ entity: 'CHILD', entityId: row.id, action: 'CREATE', user, newValue: row }, tx)
        return row
      })
      return c
    } catch (e) { if (e?.code !== 'P2002') throw e }
  }
  throw httpError(409, 'Could not give a child code, please try again')
}

export async function updateChild(id, b, user) {
  const old = await getChildBasic(id, user)
  const data = childData(b)
  if (isSuperAdmin_(user) && b.branchId) data.branchId = b.branchId
  const c = await prisma.child.update({ where: { id }, data })
  await audit({ entity: 'CHILD', entityId: id, action: 'UPDATE', user, oldValue: old, newValue: data })
  return c
}
const isSuperAdmin_ = (u) => u?.role === 'SUPER_ADMIN'

/** Children with the same / similar name (import + add-child duplicate hint). */
export async function findSimilarChildren(name, branchId) {
  const n = normaliseAlias(name)
  if (!n) return []
  const rows = await prisma.child.findMany({
    where: { ...(branchId ? { branchId } : {}), name: { startsWith: n[0], mode: 'insensitive' } },
    select: { id: true, code: true, name: true, parentName: true, phone: true }, take: 2000,
  })
  return rows.filter(r => similar(normaliseAlias(r.name), n)).slice(0, 20)
}
/** Same name, or one edit apart (Inaya / Inayah). */
export function similar(a, b) {
  if (a === b) return true
  if (Math.abs(a.length - b.length) > 2) return false
  const dp = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)])
  for (let j = 1; j <= b.length; j++) dp[0][j] = j
  for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++)
    dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1))
  return dp[a.length][b.length] <= 2
}

// ── Weekly schedule ──────────────────────────────────────────────────────────
function scheduleData(b) {
  const d = {}
  if (b.therapyTypeId !== undefined) d.therapyTypeId = b.therapyTypeId
  if (b.therapistId !== undefined) d.therapistId = b.therapistId
  if (b.weekday !== undefined) { d.weekday = Number(b.weekday); if (!(d.weekday >= 1 && d.weekday <= 7)) throw httpError(400, 'Weekday must be 1 (Mon) to 7 (Sun)') }
  if (b.startTime !== undefined) { d.startTime = time(b.startTime, 'Start time'); if (!d.startTime) throw httpError(400, 'Start time is required') }
  if (b.endTime !== undefined) d.endTime = time(b.endTime, 'End time')
  if (b.activeFrom !== undefined) d.activeFrom = toDay(b.activeFrom)
  if (b.activeTo !== undefined) d.activeTo = optDay(b.activeTo)
  return d
}

export async function listSchedule(childId, user) {
  await getChildBasic(childId, user)
  return prisma.weeklySchedule.findMany({
    where: { childId }, orderBy: [{ weekday: 'asc' }, { startTime: 'asc' }],
    include: { therapyType: { select: { id: true, name: true } }, therapist: { select: { id: true, name: true } } },
  })
}

export async function addSchedule(childId, b, user) {
  const child = await getChildBasic(childId, user)
  const d = scheduleData({ activeFrom: new Date(Date.now() + 19800000), ...b })
  if (!d.therapyTypeId || !d.therapistId || !d.weekday || !d.startTime) throw httpError(400, 'Therapy, therapist, day and time are required')
  const row = await prisma.weeklySchedule.create({ data: { ...d, childId, branchId: child.branchId } })
  await audit({ entity: 'SCHEDULE', entityId: row.id, action: 'CREATE', user, newValue: row })
  return row
}

export async function updateSchedule(id, b, user) {
  const old = await prisma.weeklySchedule.findUnique({ where: { id } })
  if (!old) throw httpError(404, 'Schedule not found')
  assertBranch(user, old.branchId)
  const row = await prisma.weeklySchedule.update({ where: { id }, data: scheduleData(b) })
  await audit({ entity: 'SCHEDULE', entityId: id, action: 'UPDATE', user, oldValue: old, newValue: row })
  return row
}

export async function deleteSchedule(id, user) {
  const old = await prisma.weeklySchedule.findUnique({ where: { id } })
  if (!old) throw httpError(404, 'Schedule not found')
  assertBranch(user, old.branchId)
  await prisma.weeklySchedule.delete({ where: { id } })
  await audit({ entity: 'SCHEDULE', entityId: id, action: 'DELETE', user, oldValue: old })
}

// ── Child-specific fee per session (effective-dated) ─────────────────────────
export async function listRates(childId, user) {
  await getChildBasic(childId, user)
  return prisma.childTherapistRate.findMany({ where: { childId }, orderBy: [{ effectiveFrom: 'desc' }, { createdAt: 'desc' }] })
}

export async function addRate(childId, b, user) {
  if (!isAdmin(user)) throw httpError(403, 'Only an admin can change fees')
  await getChildBasic(childId, user)
  if (!b.therapyTypeId) throw httpError(400, 'Choose the therapy')
  if (!b.effectiveFrom) throw httpError(400, 'Effective from date is required')
  const fee = toPaise(b.feePerSession)
  if (fee <= 0) throw httpError(400, 'Enter the fee per session')
  const effectiveFrom = toDay(b.effectiveFrom)
  await assertMonthOpen(effectiveFrom.toISOString().slice(0, 7), 'change a fee from')
  const row = await prisma.childTherapistRate.create({
    data: { childId, therapistId: str(b.therapistId), therapyTypeId: b.therapyTypeId, feePerSessionPaise: fee, effectiveFrom, note: str(b.note), createdById: user.id },
  })
  await audit({ entity: 'RATE', entityId: row.id, action: 'CREATE', user, newValue: row, reason: row.note })
  return row
}
