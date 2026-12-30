import prisma from '../../config/db.js'
import { canUse } from '../../middlewares/role.middleware.js'
import { dateOnly, istCalendar } from '../../utils/stockLedger.js'

const isAdmin = (user) => user.role === 'SUPER_ADMIN' || user.role === 'BRANCH_ADMIN'
const bad = (message, statusCode = 400) => ({ statusCode, message })

// ─── Pipeline stages (editable; order = board columns) ────────────────────
// Lead.stage stores a stage KEY. Keys never change, so renaming a stage or
// changing its colour never touches lead rows.
const DEFAULT_STAGES = [
  { key: 'NEW',         name: 'New',         color: '#0ea5e9', type: 'OPEN' },
  { key: 'CONTACTED',   name: 'Contacted',   color: '#6366f1', type: 'OPEN' },
  { key: 'FOLLOW_UP',   name: 'Follow-up',   color: '#f59e0b', type: 'OPEN' },
  { key: 'TEST_BOOKED', name: 'Test Booked', color: '#8b5cf6', type: 'OPEN' },
  { key: 'TRIAL',       name: 'Trial',       color: '#d946ef', type: 'OPEN' },
  { key: 'CONVERTED',   name: 'Converted',   color: '#10b981', type: 'WON' },
  { key: 'LOST',        name: 'Lost',        color: '#f43f5e', type: 'LOST' },
]
const STAGE_TYPES = ['OPEN', 'WON', 'LOST']
const COLOR_RE = /^#[0-9a-f]{6}$/i

// Stage list in board order; the first call on a fresh database creates the defaults.
export const getStages = async () => {
  let stages = await prisma.leadStage.findMany({ orderBy: [{ position: 'asc' }, { createdAt: 'asc' }] })
  if (!stages.length) {
    await prisma.leadStage.createMany({
      data: DEFAULT_STAGES.map((st, i) => ({ ...st, position: i })),
      skipDuplicates: true,
    })
    stages = await prisma.leadStage.findMany({ orderBy: [{ position: 'asc' }, { createdAt: 'asc' }] })
  }
  return stages
}

const keysOfType = (stages, type) => stages.filter(st => st.type === type).map(st => st.key)
const closedKeys = (stages) => stages.filter(st => st.type !== 'OPEN').map(st => st.key)
const stageName = (stages, key) => stages.find(st => st.key === key)?.name || key
const isWon = (stages, key) => stages.some(st => st.key === key && st.type === 'WON')
const isLost = (stages, key) => stages.some(st => st.key === key && st.type === 'LOST')

// A non-super-admin always works inside their own branch.
const branchScope = (user, requestedBranchId) =>
  user.role === 'SUPER_ADMIN' ? (requestedBranchId || undefined) : (user.branchId ?? null)

// Indian numbers: keep digits; "+91 98765 43210" / "098765 43210" → "9876543210".
export const normalizeMobile = (value) => {
  let d = String(value ?? '').replace(/\D/g, '')
  if (d.length === 12 && d.startsWith('91')) d = d.slice(2)
  if (d.length === 11 && d.startsWith('0')) d = d.slice(1)
  return d
}

const clean = (v) => {
  if (v === undefined) return undefined
  if (v === null) return null
  const s = String(v).trim()
  return s === '' ? null : s
}

const toInt = (v) => {
  if (v === undefined) return undefined
  if (v === null || v === '') return null
  const n = parseInt(v, 10)
  return Number.isFinite(n) && n >= 0 && n < 150 ? n : null
}

const toAmount = (v) => {
  if (v === undefined) return undefined
  if (v === null || v === '') return null
  const n = Number(String(v).replace(/[₹,\s]/g, ''))
  return Number.isFinite(n) && n >= 0 ? n : null
}

const toDate = (v) => {
  if (v === undefined) return undefined
  if (v === null || v === '') return null
  const d = new Date(v)
  return isNaN(d.getTime()) ? null : dateOnly(d)
}

// Stage key from a key, a stage name ("Follow up") or a common word used in Excel sheets.
const normStage = (v, stages) => {
  const raw = String(v ?? '').trim()
  if (!raw) return null
  const flat = (x) => String(x).toUpperCase().replace(/[^A-Z0-9]/g, '')
  const byKey = stages.find(st => st.key === raw)
  if (byKey) return byKey.key
  const f = flat(raw)
  const byName = stages.find(st => flat(st.name) === f || flat(st.key) === f)
  if (byName) return byName.key
  const alias = { TEST: 'TESTBOOKED', APPOINTMENT: 'TESTBOOKED', WON: 'CONVERTED', SOLD: 'CONVERTED', DECLINED: 'LOST', PENDING: 'NEW' }
  if (alias[f]) {
    const a = stages.find(st => flat(st.key) === alias[f])
    if (a) return a.key
  }
  if (['WON', 'SOLD', 'CONVERTED'].includes(f)) return keysOfType(stages, 'WON')[0] || null
  if (['LOST', 'DECLINED'].includes(f)) return keysOfType(stages, 'LOST')[0] || null
  return null
}

const leadInclude = {
  assignedTo: { select: { id: true, name: true } },
  createdBy: { select: { id: true, name: true } },
  branch: { select: { id: true, name: true } },
}

// Load a lead and make sure the user may touch it.
const getAccessibleLead = async (id, user) => {
  const lead = await prisma.lead.findUnique({ where: { id } })
  if (!lead) throw bad('Lead not found.', 404)
  if (user.role !== 'SUPER_ADMIN' && lead.branchId !== (user.branchId ?? null)) {
    throw bad('You do not have access to this lead.', 403)
  }
  return lead
}

// Same mobile already in this branch? (one person = one lead per branch)
const findDuplicate = (mobile, branchId, excludeId) =>
  prisma.lead.findFirst({
    where: { mobile, branchId: branchId ?? null, ...(excludeId && { id: { not: excludeId } }) },
    select: { id: true, name: true, stage: true },
  })

// New cards go on top of their column.
const topPosition = async (branchId, stage) => {
  const first = await prisma.lead.findFirst({
    where: { branchId: branchId ?? null, stage },
    orderBy: { position: 'asc' },
    select: { position: true },
  })
  return first ? first.position - 1 : 0
}

// Shared fields from a create/update body (undefined = not sent).
const pickFields = (data) => ({
  name: clean(data.name),
  mobile: data.mobile === undefined ? undefined : normalizeMobile(data.mobile),
  altMobile: data.altMobile === undefined ? undefined : (normalizeMobile(data.altMobile) || null),
  gender: clean(data.gender),
  age: toInt(data.age),
  city: clean(data.city),
  address: clean(data.address),
  source: clean(data.source),
  interest: clean(data.interest),
  referredBy: clean(data.referredBy),
  budget: toAmount(data.budget),
  notes: clean(data.notes),
  lostReason: clean(data.lostReason),
  followUpDate: toDate(data.followUpDate),
  assignedToId: data.assignedToId === undefined ? undefined : (clean(data.assignedToId)),
})

const checkAssignee = async (assignedToId, branchId) => {
  if (!assignedToId) return
  const u = await prisma.user.findUnique({ where: { id: assignedToId }, select: { id: true, branchId: true, role: true, isActive: true } })
  if (!u || !u.isActive) throw bad('Assigned staff not found.')
  if (branchId && u.role !== 'SUPER_ADMIN' && u.branchId !== branchId) throw bad('Assigned staff belongs to another branch.')
}

// ─── Filters (list, board, export) ────────────────────────────────────────
const buildWhere = (query, user, stages) => {
  const { search, stage, source, interest, assignedToId, branchId, from, to, followUp } = query
  const where = {}
  const scope = branchScope(user, branchId)
  if (scope !== undefined) where.branchId = scope

  if (stage && stages.some(st => st.key === stage)) where.stage = stage
  if (source) where.source = source
  if (interest) where.interest = interest
  if (assignedToId) where.assignedToId = assignedToId === 'none' ? null : assignedToId

  if (from || to) {
    where.createdAt = {}
    if (from) where.createdAt.gte = new Date(new Date(dateOnly(from)).getTime() - 5.5 * 3600 * 1000)
    if (to) where.createdAt.lte = new Date(new Date(dateOnly(to)).getTime() + (24 - 5.5) * 3600 * 1000 - 1)
  }

  if (followUp) {
    const { todayStart } = istCalendar()
    const open = { notIn: closedKeys(stages) }
    if (followUp === 'today') { where.followUpDate = todayStart; where.stage = where.stage || open }
    if (followUp === 'overdue') { where.followUpDate = { lt: todayStart }; where.stage = where.stage || open }
    if (followUp === 'upcoming') { where.followUpDate = { gt: todayStart }; where.stage = where.stage || open }
  }

  const q = String(search ?? '').trim()
  if (q) {
    const digits = q.replace(/\D/g, '')
    where.OR = [
      { name: { contains: q, mode: 'insensitive' } },
      { city: { contains: q, mode: 'insensitive' } },
      { referredBy: { contains: q, mode: 'insensitive' } },
      ...(digits.length >= 3 ? [{ mobile: { contains: digits } }, { altMobile: { contains: digits } }] : []),
    ]
  }
  return where
}

// ─── Queries ──────────────────────────────────────────────────────────────
export const getLeads = async (query, user) => {
  const stages = await getStages()
  const where = buildWhere(query, user, stages)
  const all = query.all === 'true'
  const page = Math.max(1, parseInt(query.page) || 1)
  const limit = all ? 10000 : Math.min(200, Math.max(1, parseInt(query.limit) || 25))

  const [leads, total] = await Promise.all([
    prisma.lead.findMany({
      where, include: leadInclude, orderBy: { createdAt: 'desc' },
      skip: all ? 0 : (page - 1) * limit, take: limit,
    }),
    prisma.lead.count({ where }),
  ])
  return { leads, pagination: { total, page, limit, pages: Math.ceil(total / limit) || 1 } }
}

// Board: every stage with its count and its top cards.
export const getBoard = async (query, user) => {
  const stages = await getStages()
  const base = buildWhere({ ...query, stage: undefined }, user, stages)
  const perStage = Math.min(500, Math.max(10, parseInt(query.perStage) || 200))
  const closed = closedKeys(stages)

  const columns = await Promise.all(stages.map(async ({ key: stage }) => {
    const where = { ...base, stage }
    // follow-up filters set stage to "open stages"; a closed column then stays empty
    if (base.stage && typeof base.stage === 'object') {
      if (closed.includes(stage)) return { stage, count: 0, leads: [] }
    }
    const [leads, count] = await Promise.all([
      prisma.lead.findMany({
        where, include: leadInclude,
        orderBy: [{ position: 'asc' }, { updatedAt: 'desc' }], take: perStage,
      }),
      prisma.lead.count({ where }),
    ])
    return { stage, count, leads }
  }))
  return { stages, columns }
}

export const getStats = async (query, user) => {
  const where = {}
  const scope = branchScope(user, query.branchId)
  if (scope !== undefined) where.branchId = scope
  const { todayStart, monthStart, monthEnd } = istCalendar()
  const stages = await getStages()
  const won = keysOfType(stages, 'WON')
  const open = { notIn: closedKeys(stages) }
  const monthStartUtc = new Date(monthStart.getTime() - 5.5 * 3600 * 1000)
  const monthEndUtc = new Date(monthEnd.getTime() - 5.5 * 3600 * 1000)

  const [byStage, total, todayFollowUps, overdue, newThisMonth, convertedThisMonth] = await Promise.all([
    prisma.lead.groupBy({ by: ['stage'], where, _count: { id: true } }),
    prisma.lead.count({ where }),
    prisma.lead.count({ where: { ...where, stage: open, followUpDate: todayStart } }),
    prisma.lead.count({ where: { ...where, stage: open, followUpDate: { lt: todayStart } } }),
    prisma.lead.count({ where: { ...where, createdAt: { gte: monthStartUtc, lte: monthEndUtc } } }),
    prisma.lead.count({ where: { ...where, stage: { in: won }, convertedAt: { gte: monthStartUtc, lte: monthEndUtc } } }),
  ])
  const stageCounts = Object.fromEntries(stages.map(st => [st.key, 0]))
  byStage.forEach(r => { stageCounts[r.stage] = r._count.id })
  const sumOf = (keys) => keys.reduce((n, k) => n + (stageCounts[k] || 0), 0)
  const converted = sumOf(won)
  const closed = converted + sumOf(keysOfType(stages, 'LOST'))
  return {
    total, stageCounts, todayFollowUps, overdue, newThisMonth, convertedThisMonth,
    open: total - closed,
    conversionRate: total ? Math.round((converted / total) * 1000) / 10 : 0,
  }
}

export const getLeadById = async (id, user) => {
  await getAccessibleLead(id, user)
  return prisma.lead.findUnique({
    where: { id },
    include: {
      ...leadInclude,
      activities: { orderBy: { createdAt: 'desc' }, take: 100, include: { user: { select: { id: true, name: true } } } },
    },
  })
}

// Staff list for the "Assigned to" dropdown (same branch).
export const getAssignees = async (query, user) => {
  const scope = branchScope(user, query.branchId)
  return prisma.user.findMany({
    where: { isActive: true, ...(scope !== undefined && scope !== null ? { OR: [{ branchId: scope }, { role: 'SUPER_ADMIN' }] } : {}) },
    select: { id: true, name: true, role: true },
    orderBy: { name: 'asc' },
  })
}

// ─── Mutations ────────────────────────────────────────────────────────────
const resolveBranchForCreate = (data, user) =>
  user.role === 'SUPER_ADMIN' ? (clean(data.branchId) || user.branchId || null) : (user.branchId ?? null)

export const createLead = async (data, user) => {
  const f = pickFields(data)
  if (!f.name) throw bad('Name is required.')
  if (!f.mobile || f.mobile.length < 10 || f.mobile.length > 13) throw bad('Enter a valid mobile number (10 digits).')
  const stages = await getStages()
  const stage = normStage(data.stage, stages) || stages[0].key
  const branchId = resolveBranchForCreate(data, user)

  const dup = await findDuplicate(f.mobile, branchId)
  if (dup) throw bad(`This mobile number is already a lead: ${dup.name} (${stageName(stages, dup.stage)}).`, 409)
  await checkAssignee(f.assignedToId, branchId)

  const position = await topPosition(branchId, stage)
  return prisma.lead.create({
    data: {
      ...f, stage, position, branchId, createdById: user.id,
      ...(isWon(stages, stage) && { convertedAt: new Date() }),
      activities: { create: { type: 'CREATED', toStage: stage, userId: user.id, message: 'Lead created' } },
    },
    include: leadInclude,
  })
}

export const updateLead = async (id, data, user) => {
  const lead = await getAccessibleLead(id, user)
  const stages = await getStages()
  const f = pickFields(data)
  if (f.name === null) throw bad('Name is required.')
  if (f.mobile !== undefined) {
    if (!f.mobile || f.mobile.length < 10 || f.mobile.length > 13) throw bad('Enter a valid mobile number (10 digits).')
    const dup = await findDuplicate(f.mobile, lead.branchId, id)
    if (dup) throw bad(`This mobile number is already a lead: ${dup.name} (${stageName(stages, dup.stage)}).`, 409)
  }
  if (f.assignedToId) await checkAssignee(f.assignedToId, lead.branchId)

  const stage = data.stage !== undefined ? normStage(data.stage, stages) : undefined
  if (data.stage !== undefined && !stage) throw bad('Invalid stage.')
  const stageChanged = stage && stage !== lead.stage

  return prisma.lead.update({
    where: { id },
    data: {
      ...f,
      ...(stageChanged && {
        stage,
        position: await topPosition(lead.branchId, stage),
        convertedAt: isWon(stages, stage) ? new Date() : null,
      }),
      activities: {
        create: stageChanged
          ? { type: 'STAGE_CHANGE', fromStage: lead.stage, toStage: stage, userId: user.id }
          : { type: 'UPDATED', message: 'Details updated', userId: user.id },
      },
    },
    include: leadInclude,
  })
}

// Drag & drop: move to a stage, placed between two neighbour cards.
export const moveLead = async (id, data, user) => {
  const lead = await getAccessibleLead(id, user)
  const stages = await getStages()
  const stage = normStage(data.stage, stages)
  if (!stage) throw bad('Invalid stage.')

  const neighbour = async (nid) => {
    if (!nid) return null
    const n = await prisma.lead.findUnique({ where: { id: nid }, select: { position: true, stage: true, branchId: true } })
    return n && n.stage === stage && n.branchId === lead.branchId ? n : null
  }
  const [before, after] = await Promise.all([neighbour(data.beforeId), neighbour(data.afterId)])
  let position
  if (before && after) position = (before.position + after.position) / 2
  else if (before) position = before.position + 1
  else if (after) position = after.position - 1
  else position = await topPosition(lead.branchId, stage)

  const stageChanged = stage !== lead.stage
  return prisma.lead.update({
    where: { id },
    data: {
      stage, position,
      ...(stageChanged && {
        convertedAt: isWon(stages, stage) ? new Date() : null,
        ...(isLost(stages, stage) && data.lostReason !== undefined && { lostReason: clean(data.lostReason) }),
        activities: { create: { type: 'STAGE_CHANGE', fromStage: lead.stage, toStage: stage, userId: user.id, message: clean(data.lostReason) } },
      }),
    },
    include: leadInclude,
  })
}

export const addNote = async (id, data, user) => {
  await getAccessibleLead(id, user)
  const message = clean(data.message)
  if (!message) throw bad('Note cannot be empty.')
  const type = ['CALL', 'WHATSAPP', 'VISIT', 'NOTE'].includes(data.type) ? data.type : 'NOTE'
  const followUpDate = toDate(data.followUpDate)
  const [activity] = await prisma.$transaction([
    prisma.leadActivity.create({
      data: { leadId: id, type, message, userId: user.id },
      include: { user: { select: { id: true, name: true } } },
    }),
    prisma.lead.update({ where: { id }, data: { updatedAt: new Date(), ...(followUpDate !== undefined && { followUpDate }) } }),
  ])
  return activity
}

export const deleteLead = async (id, user) => {
  if (!canUse(user, 'LEADS', 'delete')) throw bad('You do not have permission to delete leads.', 403)
  await getAccessibleLead(id, user)
  await prisma.lead.delete({ where: { id } })
}

// ─── Excel bulk import ────────────────────────────────────────────────────
// rows: [{ name, mobile, ... }] already read from the sheet by the browser.
// dryRun=true only checks and reports; nothing is saved.
export const importLeads = async (body, user) => {
  const rows = Array.isArray(body.rows) ? body.rows : []
  if (!rows.length) throw bad('No rows to import.')
  if (rows.length > 5000) throw bad('Maximum 5000 rows per import.')
  const branchId = resolveBranchForCreate(body, user)
  const stages = await getStages()

  const staff = await getAssignees({ branchId }, user)
  const staffByName = new Map(staff.map(s => [s.name.trim().toLowerCase(), s.id]))

  const mobiles = rows.map(r => normalizeMobile(r.mobile)).filter(Boolean)
  const existing = await prisma.lead.findMany({
    where: { branchId: branchId ?? null, mobile: { in: mobiles } },
    select: { mobile: true, name: true },
  })
  const existingSet = new Map(existing.map(e => [e.mobile, e.name]))
  const seen = new Set()

  const valid = []
  const skipped = []
  rows.forEach((r, i) => {
    const rowNo = Number(r.__row) || i + 2
    const f = pickFields({ ...r, assignedToId: undefined })
    if (!f.name) return skipped.push({ row: rowNo, name: '', mobile: r.mobile ?? '', reason: 'Name missing' })
    if (!f.mobile || f.mobile.length < 10 || f.mobile.length > 13) return skipped.push({ row: rowNo, name: f.name, mobile: r.mobile ?? '', reason: 'Invalid mobile' })
    if (existingSet.has(f.mobile)) return skipped.push({ row: rowNo, name: f.name, mobile: f.mobile, reason: `Already a lead (${existingSet.get(f.mobile)})` })
    if (seen.has(f.mobile)) return skipped.push({ row: rowNo, name: f.name, mobile: f.mobile, reason: 'Duplicate in file' })
    seen.add(f.mobile)
    const stage = r.stage ? normStage(r.stage, stages) : stages[0].key
    if (!stage) return skipped.push({ row: rowNo, name: f.name, mobile: f.mobile, reason: `Unknown stage "${r.stage}"` })
    const assignedToId = r.assignedTo ? staffByName.get(String(r.assignedTo).trim().toLowerCase()) || null : null
    Object.keys(f).forEach(k => f[k] === undefined && delete f[k])
    valid.push({ ...f, stage, assignedToId, branchId, createdById: user.id })
  })

  if (body.dryRun) return { dryRun: true, total: rows.length, willImport: valid.length, created: 0, skipped }

  if (valid.length) {
    const base = await prisma.lead.aggregate({ where: { branchId: branchId ?? null }, _min: { position: true } })
    let pos = (base._min.position ?? 0) - valid.length - 1
    await prisma.$transaction(async (tx) => {
      for (const v of valid) {
        await tx.lead.create({
          data: {
            ...v, position: pos++,
            ...(isWon(stages, v.stage) && { convertedAt: new Date() }),
            activities: { create: { type: 'CREATED', toStage: v.stage, userId: user.id, message: 'Imported from Excel' } },
          },
        })
      }
    }, { timeout: 120000, maxWait: 20000 })
  }
  return { dryRun: false, total: rows.length, willImport: valid.length, created: valid.length, skipped }
}

// ─── Stage management (admins) ────────────────────────────────────────────
const needAdmin = (user) => { if (!isAdmin(user)) throw bad('Only admins can change stages.', 403) }

const cleanStageInput = (data, partial) => {
  const out = {}
  if (!partial || data.name !== undefined) {
    const name = String(data.name ?? '').trim()
    if (!name) throw bad('Stage name is required.')
    if (name.length > 40) throw bad('Stage name is too long (max 40).')
    out.name = name
  }
  if (data.color !== undefined) {
    if (!COLOR_RE.test(String(data.color))) throw bad('Invalid colour.')
    out.color = String(data.color).toLowerCase()
  }
  if (data.type !== undefined) {
    if (!STAGE_TYPES.includes(data.type)) throw bad('Invalid stage type.')
    out.type = data.type
  }
  return out
}

const assertUniqueName = async (name, excludeId) => {
  const all = await prisma.leadStage.findMany({ select: { id: true, name: true } })
  if (all.some(st => st.id !== excludeId && st.name.trim().toLowerCase() === name.toLowerCase())) {
    throw bad(`A stage named "${name}" already exists.`)
  }
}

// Stages with how many leads sit in each (all branches — stages are shared).
export const listStages = async () => {
  const stages = await getStages()
  const counts = await prisma.lead.groupBy({ by: ['stage'], _count: { id: true } })
  const byKey = Object.fromEntries(counts.map(c => [c.stage, c._count.id]))
  return stages.map(st => ({ ...st, leadCount: byKey[st.key] || 0 }))
}

export const createStage = async (data, user) => {
  needAdmin(user)
  const stages = await getStages()
  if (stages.length >= 20) throw bad('Maximum 20 stages.')
  const input = cleanStageInput(data, false)
  await assertUniqueName(input.name)
  const base = input.name.toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_|_$/g, '').slice(0, 24) || 'STAGE'
  let key = base, n = 2
  while (await prisma.leadStage.findUnique({ where: { key } })) key = `${base}_${n++}`
  const position = data.position === 'first' ? (stages[0]?.position ?? 0) - 1 : (stages.at(-1)?.position ?? -1) + 1
  return prisma.leadStage.create({ data: { color: '#6366f1', type: 'OPEN', ...input, key, position } })
}

export const updateStage = async (id, data, user) => {
  needAdmin(user)
  const current = await prisma.leadStage.findUnique({ where: { id } })
  if (!current) throw bad('Stage not found.', 404)
  const input = cleanStageInput(data, true)
  if (input.name) await assertUniqueName(input.name, id)
  return prisma.leadStage.update({ where: { id }, data: input })
}

// ids: every stage id in the new order
export const reorderStages = async (data, user) => {
  needAdmin(user)
  const ids = Array.isArray(data.ids) ? data.ids.map(String) : []
  const stages = await getStages()
  if (ids.length !== stages.length || new Set(ids).size !== ids.length || !stages.every(st => ids.includes(st.id))) {
    throw bad('Stage list changed. Please refresh and try again.')
  }
  await prisma.$transaction(ids.map((sid, i) => prisma.leadStage.update({ where: { id: sid }, data: { position: i } })))
  return listStages()
}

// Leads in a deleted stage are moved to `moveTo` first, so no lead is ever lost.
export const deleteStage = async (id, data, user) => {
  needAdmin(user)
  const stages = await getStages()
  const st = stages.find(x => x.id === id)
  if (!st) throw bad('Stage not found.', 404)
  if (stages.length <= 1) throw bad('At least one stage is needed.')

  const count = await prisma.lead.count({ where: { stage: st.key } })
  let target = null
  if (count) {
    target = stages.find(x => x.id === data.moveTo || x.key === data.moveTo)
    if (!target || target.id === id) throw bad(`This stage has ${count} lead(s). Choose a stage to move them to.`)
  }

  await prisma.$transaction(async (tx) => {
    if (target) {
      const leads = await tx.lead.findMany({ where: { stage: st.key }, select: { id: true } })
      await tx.lead.updateMany({
        where: { stage: st.key },
        data: {
          stage: target.key,
          ...(target.type === 'WON' ? {} : { convertedAt: null }),
        },
      })
      if (target.type === 'WON') {
        await tx.lead.updateMany({ where: { id: { in: leads.map(l => l.id) }, convertedAt: null }, data: { convertedAt: new Date() } })
      }
      await tx.leadActivity.createMany({
        data: leads.map(l => ({
          leadId: l.id, type: 'STAGE_CHANGE', fromStage: st.key, toStage: target.key, userId: user.id,
          message: `Stage "${st.name}" was deleted`,
        })),
      })
    }
    await tx.leadStage.delete({ where: { id } })
  }, { timeout: 60000 })
  return { moved: count, movedTo: target?.name ?? null }
}
