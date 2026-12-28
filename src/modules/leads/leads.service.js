import prisma from '../../config/db.js'
import { dateOnly, istCalendar } from '../../utils/stockLedger.js'

// ─── Pipeline stages (order = board columns) ──────────────────────────────
export const LEAD_STAGES = ['NEW', 'CONTACTED', 'FOLLOW_UP', 'TEST_BOOKED', 'TRIAL', 'CONVERTED', 'LOST']

const STAGE_LABEL = {
  NEW: 'New', CONTACTED: 'Contacted', FOLLOW_UP: 'Follow-up', TEST_BOOKED: 'Test Booked',
  TRIAL: 'Trial', CONVERTED: 'Converted', LOST: 'Lost',
}

const isAdmin = (user) => user.role === 'SUPER_ADMIN' || user.role === 'BRANCH_ADMIN'
const bad = (message, statusCode = 400) => ({ statusCode, message })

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

const normStage = (v) => {
  const s = String(v ?? '').trim().toUpperCase().replace(/[\s-]+/g, '_')
  if (LEAD_STAGES.includes(s)) return s
  // friendly names used in Excel sheets
  const alias = { FOLLOWUP: 'FOLLOW_UP', TEST: 'TEST_BOOKED', APPOINTMENT: 'TEST_BOOKED', WON: 'CONVERTED', SOLD: 'CONVERTED', DECLINED: 'LOST', PENDING: 'NEW' }
  return alias[s.replace(/_/g, '')] || alias[s] || null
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
const buildWhere = (query, user) => {
  const { search, stage, source, interest, assignedToId, branchId, from, to, followUp } = query
  const where = {}
  const scope = branchScope(user, branchId)
  if (scope !== undefined) where.branchId = scope

  if (stage && LEAD_STAGES.includes(stage)) where.stage = stage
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
    const open = { notIn: ['CONVERTED', 'LOST'] }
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
  const where = buildWhere(query, user)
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
  const base = buildWhere({ ...query, stage: undefined }, user)
  const perStage = Math.min(500, Math.max(10, parseInt(query.perStage) || 200))

  const columns = await Promise.all(LEAD_STAGES.map(async (stage) => {
    const where = { ...base, stage }
    // follow-up filters set stage to "open stages"; a closed column then stays empty
    if (base.stage && typeof base.stage === 'object') {
      if (['CONVERTED', 'LOST'].includes(stage)) return { stage, count: 0, leads: [] }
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
  return { stages: LEAD_STAGES, columns }
}

export const getStats = async (query, user) => {
  const where = {}
  const scope = branchScope(user, query.branchId)
  if (scope !== undefined) where.branchId = scope
  const { todayStart, monthStart, monthEnd } = istCalendar()
  const open = { notIn: ['CONVERTED', 'LOST'] }
  const monthStartUtc = new Date(monthStart.getTime() - 5.5 * 3600 * 1000)
  const monthEndUtc = new Date(monthEnd.getTime() - 5.5 * 3600 * 1000)

  const [byStage, total, todayFollowUps, overdue, newThisMonth, convertedThisMonth] = await Promise.all([
    prisma.lead.groupBy({ by: ['stage'], where, _count: { id: true } }),
    prisma.lead.count({ where }),
    prisma.lead.count({ where: { ...where, stage: open, followUpDate: todayStart } }),
    prisma.lead.count({ where: { ...where, stage: open, followUpDate: { lt: todayStart } } }),
    prisma.lead.count({ where: { ...where, createdAt: { gte: monthStartUtc, lte: monthEndUtc } } }),
    prisma.lead.count({ where: { ...where, stage: 'CONVERTED', convertedAt: { gte: monthStartUtc, lte: monthEndUtc } } }),
  ])
  const stageCounts = Object.fromEntries(LEAD_STAGES.map(s => [s, 0]))
  byStage.forEach(r => { stageCounts[r.stage] = r._count.id })
  const converted = stageCounts.CONVERTED
  const closed = converted + stageCounts.LOST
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
  const stage = normStage(data.stage) || 'NEW'
  const branchId = resolveBranchForCreate(data, user)

  const dup = await findDuplicate(f.mobile, branchId)
  if (dup) throw bad(`This mobile number is already a lead: ${dup.name} (${STAGE_LABEL[dup.stage] || dup.stage}).`, 409)
  await checkAssignee(f.assignedToId, branchId)

  const position = await topPosition(branchId, stage)
  return prisma.lead.create({
    data: {
      ...f, stage, position, branchId, createdById: user.id,
      ...(stage === 'CONVERTED' && { convertedAt: new Date() }),
      activities: { create: { type: 'CREATED', toStage: stage, userId: user.id, message: 'Lead created' } },
    },
    include: leadInclude,
  })
}

export const updateLead = async (id, data, user) => {
  const lead = await getAccessibleLead(id, user)
  const f = pickFields(data)
  if (f.name === null) throw bad('Name is required.')
  if (f.mobile !== undefined) {
    if (!f.mobile || f.mobile.length < 10 || f.mobile.length > 13) throw bad('Enter a valid mobile number (10 digits).')
    const dup = await findDuplicate(f.mobile, lead.branchId, id)
    if (dup) throw bad(`This mobile number is already a lead: ${dup.name} (${STAGE_LABEL[dup.stage] || dup.stage}).`, 409)
  }
  if (f.assignedToId) await checkAssignee(f.assignedToId, lead.branchId)

  const stage = data.stage !== undefined ? normStage(data.stage) : undefined
  if (data.stage !== undefined && !stage) throw bad('Invalid stage.')
  const stageChanged = stage && stage !== lead.stage

  return prisma.lead.update({
    where: { id },
    data: {
      ...f,
      ...(stageChanged && {
        stage,
        position: await topPosition(lead.branchId, stage),
        convertedAt: stage === 'CONVERTED' ? new Date() : null,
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
  const stage = normStage(data.stage)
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
        convertedAt: stage === 'CONVERTED' ? new Date() : null,
        ...(stage === 'LOST' && data.lostReason !== undefined && { lostReason: clean(data.lostReason) }),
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
  if (!isAdmin(user)) throw bad('Only admins can delete leads.', 403)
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
    const stage = r.stage ? normStage(r.stage) : 'NEW'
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
            ...(v.stage === 'CONVERTED' && { convertedAt: new Date() }),
            activities: { create: { type: 'CREATED', toStage: v.stage, userId: user.id, message: 'Imported from Excel' } },
          },
        })
      }
    }, { timeout: 120000, maxWait: 20000 })
  }
  return { dryRun: false, total: rows.length, willImport: valid.length, created: valid.length, skipped }
}
