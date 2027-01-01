// Google Form responses → sessions.  Two steps: analyse (dry run, no writes) and
// commit (in batches).  Columns: Timestamp, Date, Therapist, Therapy Type,
// Patient Name, In Time, Out Time (optional), Attendance (optional).
import prisma from '../../config/db.js'
import { httpError, isAdmin, writeBranch, audit } from './common.js'
import { normaliseAlias, similar, createChild } from './masters.service.js'
import { createSession } from './sessions.service.js'
import { monthOf } from '../../services/therapy/sessionMath.js'

const MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, sept: 9, oct: 10, nov: 11, dec: 12 }
const pad = (n) => String(n).padStart(2, '0')
const key = (s) => String(s ?? '').toLowerCase().replace(/[^a-z]/g, '')
const HEADERS = { timestamp: 'timestamp', date: 'date', sessiondate: 'date', therapist: 'therapist', therapistname: 'therapist', therapytype: 'therapy', therapy: 'therapy', patientname: 'patient', patient: 'patient', childname: 'patient', child: 'patient', intime: 'inTime', outtime: 'outTime', attendance: 'attendance', status: 'attendance' }

/** One sheet row → plain fields (keys matched loosely: "Patient Name" = "patient name"). */
export function normaliseRow(raw) {
  const out = {}
  for (const [k, v] of Object.entries(raw ?? {})) { const f = HEADERS[key(k)]; if (f && out[f] === undefined) out[f] = typeof v === 'string' ? v.trim() : v }
  return out
}

/** Date from the sheet → YYYY-MM-DD.  Numbers are Excel serials; a/b/yyyy is read as day/month unless order = 'MDY'. */
export function parseSheetDate(v, order = 'DMY') {
  if (v === null || v === undefined || v === '') return null
  if (typeof v === 'number' && v > 20000 && v < 80000) {
    const d = new Date(Date.UTC(1899, 11, 30) + Math.floor(v) * 86400000)
    return d.toISOString().slice(0, 10)
  }
  const s = String(v).trim()
  let y, m, d, mt
  if ((mt = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/))) [, y, m, d] = mt.map(Number)
  else if ((mt = s.match(/^(\d{1,2})[/.-](\d{1,2})[/.-](\d{2,4})/))) {
    const a = Number(mt[1]), b = Number(mt[2]); y = Number(mt[3]); if (y < 100) y += 2000
    if (order === 'MDY') { m = a; d = b } else { d = a; m = b }
  } else if ((mt = s.match(/^(\d{1,2})[ -]([A-Za-z]{3,9})[ -,]*(\d{4})/))) { d = Number(mt[1]); m = MONTHS[mt[2].slice(0, 4).toLowerCase()] ?? MONTHS[mt[2].slice(0, 3).toLowerCase()]; y = Number(mt[3]) }
  else if ((mt = s.match(/^([A-Za-z]{3,9})[ -](\d{1,2}),?[ -](\d{4})/))) { m = MONTHS[mt[1].slice(0, 4).toLowerCase()] ?? MONTHS[mt[1].slice(0, 3).toLowerCase()]; d = Number(mt[2]); y = Number(mt[3]) }
  if (!y || !m || !d || m > 12 || d > 31) return null
  const dt = new Date(Date.UTC(y, m - 1, d))
  if (dt.getUTCMonth() !== m - 1) return null
  return `${y}-${pad(m)}-${pad(d)}`
}

/** "4:30:00 PM" / "16:30" / 0.6875 (Excel) → "16:30". */
export function parseSheetTime(v) {
  if (v === null || v === undefined || v === '') return null
  if (typeof v === 'number') { const mins = Math.round((v % 1) * 1440); return `${pad(Math.floor(mins / 60) % 24)}:${pad(mins % 60)}` }
  const mt = String(v).trim().match(/(\d{1,2})[:.](\d{2})(?::\d{2})?\s*(am|pm|a\.m\.|p\.m\.)?/i)
  if (!mt) return null
  let h = Number(mt[1]); const min = Number(mt[2]); const ap = mt[3]?.toLowerCase()[0]
  if (ap === 'p' && h < 12) h += 12
  if (ap === 'a' && h === 12) h = 0
  if (h > 23 || min > 59) return null
  return `${pad(h)}:${pad(min)}`
}

export function parseAttendance(v) {
  const s = String(v ?? '').toLowerCase()
  if (!s.trim()) return 'PRESENT'
  if (s.includes('absent')) return /not\s*inform|uninform|without/.test(s) ? 'ABSENT_NOT_INFORMED' : s.includes('inform') ? 'ABSENT_INFORMED' : 'ABSENT_NOT_INFORMED'
  if (s.includes('make')) return 'MAKEUP'
  if (s.includes('cancel')) return 'CANCELLED_BY_CLINIC'
  if (s.includes('resched')) return 'RESCHEDULED'
  return 'PRESENT'
}
const personKey = (s) => normaliseAlias(s).replace(/[^a-z0-9 ]/g, '').replace(/\s+/g, ' ').trim()

async function lookups(branchId) {
  const [aliases, therapists, types, children] = await Promise.all([
    prisma.therapistAlias.findMany({ include: { therapist: { select: { id: true, name: true, branchId: true } } } }),
    prisma.therapist.findMany({ where: { branchId }, select: { id: true, name: true, code: true } }),
    prisma.therapyType.findMany({ select: { id: true, name: true, shortName: true } }),
    prisma.child.findMany({ where: { branchId }, select: { id: true, code: true, name: true, parentName: true } }),
  ])
  return { aliases, therapists, types, children }
}

function resolve(rows, L, maps = {}, order = 'DMY') {
  const aliasMap = new Map(L.aliases.map(a => [a.alias, a.therapist]))
  const typeBy = (raw) => {
    const k = personKey(raw)
    return maps.therapyMap?.[raw] ?? L.types.find(t => personKey(t.name) === k || (t.shortName && personKey(t.shortName) === k))?.id ?? null
  }
  const childBy = (raw) => {
    if (maps.childMap?.[raw]) return maps.childMap[raw]
    const hits = L.children.filter(c => personKey(c.name) === personKey(raw))
    return hits.length === 1 ? hits[0].id : null
  }
  return rows.map((raw, i) => {
    const r = normaliseRow(raw)
    const date = parseSheetDate(r.date ?? r.timestamp, order)
    const t = maps.therapistMap?.[r.therapist] ?? aliasMap.get(normaliseAlias(r.therapist))?.id ?? null
    return {
      line: i + 2, raw: r, date, therapistId: t, therapyTypeId: typeBy(r.therapy), childId: childBy(r.patient),
      startTime: parseSheetTime(r.inTime), endTime: parseSheetTime(r.outTime), attendance: parseAttendance(r.attendance),
    }
  })
}

/** Dry run: what maps, what needs mapping, counts per month per therapist.  No writes. */
export async function analyseImport(b, user) {
  if (!isAdmin(user)) throw httpError(403, 'Only an admin can import')
  const branchId = writeBranch(user, b.branchId)
  const rows = Array.isArray(b.rows) ? b.rows : []
  if (!rows.length) throw httpError(400, 'The file has no rows')
  if (rows.length > 20000) throw httpError(400, 'Too many rows in one file (max 20,000)')
  const L = await lookups(branchId)
  const out = resolve(rows, L, b, b.dateOrder)
  const group = (pick) => {
    const m = new Map()
    for (const r of out) { const k = pick(r); if (k) m.set(k, (m.get(k) ?? 0) + 1) }
    return [...m.entries()].map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count)
  }
  const unknownTherapists = group(r => (!r.therapistId && r.raw.therapist ? r.raw.therapist : null))
  const unknownTherapies = group(r => (!r.therapyTypeId && r.raw.therapy ? r.raw.therapy : null))
  const unknownChildren = group(r => (!r.childId && r.raw.patient ? r.raw.patient : null)).map(c => ({
    ...c, suggestions: L.children.filter(x => similar(personKey(x.name), personKey(c.name))).slice(0, 5),
  }))
  const badDates = out.filter(r => !r.date).slice(0, 50).map(r => ({ line: r.line, value: r.raw.date ?? r.raw.timestamp ?? '' }))
  const missing = out.filter(r => r.date && (!r.raw.therapist || !r.raw.patient || !r.raw.therapy)).length
  const ready = out.filter(r => r.date && r.therapistId && r.therapyTypeId && r.childId)
  const thName = Object.fromEntries([...L.therapists, ...L.aliases.map(a => a.therapist)].map(t => [t.id, t.name]))
  const perMonth = {}
  for (const r of out.filter(x => x.date && x.therapistId)) {
    const m = monthOf(r.date), n = thName[r.therapistId] ?? r.raw.therapist
    perMonth[m] ??= {}; perMonth[m][n] = (perMonth[m][n] ?? 0) + 1
  }
  const dates = out.map(r => r.date).filter(Boolean).sort()
  return {
    total: rows.length, ready: ready.length, badDates, badDateCount: out.filter(r => !r.date).length, missing,
    unknownTherapists, unknownTherapies, unknownChildren,
    from: dates[0] ?? null, to: dates[dates.length - 1] ?? null,
    perMonth: Object.entries(perMonth).sort(([a], [b]) => a.localeCompare(b)).map(([month, byTherapist]) => ({ month, byTherapist, total: Object.values(byTherapist).reduce((a, n) => a + n, 0) })),
    therapists: L.therapists, types: L.types,
    attendance: out.reduce((a, r) => ({ ...a, [r.attendance]: (a[r.attendance] ?? 0) + 1 }), {}),
  }
}

/**
 * Import one batch.  childMap values may be 'NEW' (create the child once).
 * Returns per-batch counts; duplicates and locked months are skipped, never overwritten.
 */
export async function commitImport(b, user) {
  if (!isAdmin(user)) throw httpError(403, 'Only an admin can import')
  const branchId = writeBranch(user, b.branchId)
  const rows = Array.isArray(b.rows) ? b.rows : []
  if (rows.length > 1000) throw httpError(400, 'Send at most 1,000 rows at a time')
  const childMap = { ...(b.childMap ?? {}) }
  const created = []
  // New children first (same raw name → one child)
  for (const [raw, v] of Object.entries(childMap)) {
    if (v !== 'NEW') continue
    if (!rows.some(r => normaliseRow(r).patient === raw)) continue
    const existing = await prisma.child.findFirst({ where: { branchId, name: { equals: raw.replace(/\s+/g, ' ').trim(), mode: 'insensitive' } } })
    const c = existing ?? await createChild({ name: raw.replace(/\s+/g, ' ').trim(), branchId, notes: 'Created by Google Sheet import' }, user)
    childMap[raw] = c.id
    if (!existing) created.push({ raw, id: c.id, code: c.code })
  }
  // Remember the therapist names used in the sheet
  if (b.saveAliases !== false) {
    for (const [raw, id] of Object.entries(b.therapistMap ?? {})) {
      const alias = normaliseAlias(raw)
      if (!alias || !id) continue
      const other = await prisma.therapistAlias.findUnique({ where: { alias } })
      if (!other) await prisma.therapistAlias.create({ data: { alias, therapistId: id } }).catch(() => {})
    }
  }
  const L = await lookups(branchId)
  const out = resolve(rows, L, { ...b, childMap }, b.dateOrder)
  const res = { imported: 0, duplicates: 0, locked: 0, skipped: 0, errors: [], childrenCreated: created }
  for (const r of out) {
    if (!r.date || !r.therapistId || !r.therapyTypeId || !r.childId) { res.skipped++; continue }
    try {
      await createSession({ date: r.date, childId: r.childId, therapyTypeId: r.therapyTypeId, therapistId: r.therapistId, startTime: r.startTime, endTime: r.endTime, attendance: r.attendance, reason: 'Imported from Google Sheet' }, user)
      res.imported++
    } catch (e) {
      const msg = String(e?.message ?? e)
      if (/Already marked/i.test(msg)) res.duplicates++
      else if (/locked|sent to Expenses/i.test(msg)) res.locked++
      else { res.skipped++; if (res.errors.length < 30) res.errors.push({ line: (b.offset ?? 0) + r.line, message: msg }) }
    }
  }
  if (b.final) await audit({ entity: 'IMPORT', entityId: branchId, action: 'IMPORT', user, newValue: { note: 'Google Sheet import finished', totals: b.totals ?? null } })
  return res
}
