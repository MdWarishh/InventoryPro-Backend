// Integration tests for therapy / payroll against a real PostgreSQL.
// SAFETY: refuses to run unless DATABASE_URL is a LOCAL *test* database (it wipes it).
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'

const url = process.env.DATABASE_URL || ''
if (!/@(localhost|127\.0\.0\.1)(:\d+)?\/[^/?]*test[^/?]*/i.test(url)) {
  console.error('Refusing to run: DATABASE_URL must be a local *test* database.')
  process.exit(1)
}

const { default: prisma } = await import('../src/config/db.js')
const masters = await import('../src/modules/therapy/masters.service.js')
const common = await import('../src/modules/therapy/common.js')

const ctx = {}
const expectReject = async (p, re) => {
  let err
  try { await p } catch (e) { err = e }
  assert.ok(err, 'expected rejection')
  if (re) assert.match(String(err.message ?? err), re)
  return err
}

before(async () => {
  const tables = await prisma.$queryRaw`SELECT tablename FROM pg_tables WHERE schemaname='public' AND tablename <> '_prisma_migrations'`
  await prisma.$executeRawUnsafe(`TRUNCATE ${tables.map(t => `"${t.tablename}"`).join(', ')} CASCADE`)
  ctx.delhi = await prisma.branch.create({ data: { name: 'Delhi', code: 'DL', isMainBranch: true } })
  ctx.lko = await prisma.branch.create({ data: { name: 'Lucknow', code: 'LK' } })
  const mk = (name, role, branchId) => prisma.user.create({ data: { name, email: `${name}@t.local`, password: 'x', role, branchId }, include: { permissions: true } })
  ctx.admin = await mk('super', 'SUPER_ADMIN', ctx.delhi.id)
  ctx.baDelhi = await mk('badelhi', 'BRANCH_ADMIN', ctx.delhi.id)
  ctx.baLko = await mk('balko', 'BRANCH_ADMIN', ctx.lko.id)
  ctx.reception = await mk('reception', 'STAFF', ctx.delhi.id)
})
after(async () => { await prisma.$disconnect() })

test('masters: default therapy types, therapists with aliases, codes, branch isolation', async () => {
  const types = await masters.listTherapyTypes()
  assert.equal(types.length, 9)
  assert.deepEqual(types.filter(t => t.isAssessment).map(t => t.name), ['Speech Assessment', 'OT Assessment', 'Special Education Assessment'])
  assert.equal(types.find(t => t.name === 'Group Activity').isGroup, true)
  ctx.speech = types.find(t => t.name === 'Speech Therapy')
  ctx.ot = types.find(t => t.name === 'Occupational Therapy')
  assert.equal((await masters.listTherapyTypes()).length, 9) // seeded once
  await expectReject(masters.createTherapyType({ name: 'Speech Therapy' }, ctx.admin), /already exists/)

  const wakas = await masters.createTherapist({
    name: 'Dr. Wakas', branchId: ctx.delhi.id, therapyTypeIds: [ctx.speech.id], aliases: ['Dr. Wakas ( Speech Therapist )'],
    payTerms: { model: 'PERCENTAGE', sharePercent: 70, effectiveFrom: '2026-08-01' },
  }, ctx.admin)
  assert.equal(wakas.code, 'TH-01')
  assert.deepEqual(wakas.aliases.map(a => a.alias).sort(), ['dr. wakas', 'dr. wakas ( speech therapist )'])
  assert.equal(wakas.payTerms[0].shareBp, 7000)
  const fizza = await masters.createTherapist({ name: 'Dr. Fizza', aliases: ['Dr. Fizza ( OT )'], therapyTypeIds: [ctx.ot.id] }, ctx.baDelhi)
  assert.equal(fizza.code, 'TH-02')
  assert.equal(fizza.branchId, ctx.delhi.id) // branch admin writes to own branch
  await expectReject(masters.createTherapist({ name: 'Someone', branchId: ctx.delhi.id, aliases: ['dr. fizza  ( ot )'] }, ctx.admin), /already used for another therapist/)
  await expectReject(masters.createTherapist({ name: 'X' }, ctx.reception), /Only an admin/)
  await expectReject(masters.getTherapist(wakas.id, ctx.baLko), /not found/i)
  assert.equal((await masters.listTherapists({}, ctx.baLko)).length, 0)
  assert.equal((await masters.listTherapists({}, ctx.admin)).length, 2)
  ctx.wakas = wakas; ctx.fizza = fizza
})

test('children: LMR codes, phone normalised, search by name / code / phone, duplicates hinted', async () => {
  const a = await masters.createChild({ name: 'Ayaan Khan', parentName: 'Mrs. Sana Khan', phone: '098765 43210', joinedOn: '2026-08-12' }, ctx.reception)
  const b = await masters.createChild({ name: 'Zara Siddiqui', phone: '+91 91234 56789' }, ctx.reception)
  assert.equal(a.code, 'LMR-0001')
  assert.equal(b.code, 'LMR-0002')
  assert.equal(a.phone, '+919876543210')
  assert.equal(a.branchId, ctx.delhi.id)
  await expectReject(masters.createChild({ name: 'Bad', phone: '12345' }, ctx.reception), /valid Indian mobile/)
  await expectReject(masters.createChild({ name: '' }, ctx.reception), /name is required/)
  await expectReject(masters.createChild({ name: 'No branch' }, ctx.admin), /choose the branch/)
  const lko = await masters.createChild({ name: 'Rehan Ali', branchId: ctx.lko.id }, ctx.admin)
  assert.equal(lko.code, 'LMR-0003') // one series across branches

  assert.deepEqual((await masters.listChildren({ search: 'ayaan' }, ctx.reception)).items.map(c => c.code), ['LMR-0001'])
  assert.deepEqual((await masters.listChildren({ search: 'LMR-0002' }, ctx.reception)).items.map(c => c.name), ['Zara Siddiqui'])
  assert.deepEqual((await masters.listChildren({ search: '98765 43210' }, ctx.reception)).items.map(c => c.name), ['Ayaan Khan'])
  assert.equal((await masters.listChildren({}, ctx.reception)).total, 2) // own branch only
  assert.equal((await masters.listChildren({}, ctx.admin)).total, 3)
  await expectReject(masters.getChildBasic(lko.id, ctx.reception), /not found/i)
  assert.deepEqual((await masters.findSimilarChildren('Ayan Khan', ctx.delhi.id)).map(c => c.code), ['LMR-0001'])
  ctx.ayaan = a; ctx.zara = b
})

test('schedule, effective-dated fees and pay terms; locked month refuses changes; audit trail', async () => {
  const s = await masters.addSchedule(ctx.ayaan.id, { therapyTypeId: ctx.speech.id, therapistId: ctx.wakas.id, weekday: 1, startTime: '16:30', endTime: '17:15', activeFrom: '2026-08-12' }, ctx.baDelhi)
  assert.equal(s.branchId, ctx.delhi.id)
  await expectReject(masters.addSchedule(ctx.ayaan.id, { therapyTypeId: ctx.speech.id, therapistId: ctx.wakas.id, weekday: 9, startTime: '16:30' }, ctx.baDelhi), /Weekday/)
  await expectReject(masters.addSchedule(ctx.ayaan.id, { therapyTypeId: ctx.speech.id, therapistId: ctx.wakas.id, weekday: 1, startTime: '4pm' }, ctx.baDelhi), /HH:MM/)
  assert.equal((await masters.listSchedule(ctx.ayaan.id, ctx.reception)).length, 1)

  await masters.addRate(ctx.zara.id, { therapyTypeId: ctx.speech.id, feePerSession: 416, effectiveFrom: '2026-08-01' }, ctx.admin)
  await masters.addRate(ctx.zara.id, { therapyTypeId: ctx.speech.id, feePerSession: 500, effectiveFrom: '2026-12-15', note: 'New fee' }, ctx.admin)
  const rates = await masters.listRates(ctx.zara.id, ctx.admin)
  assert.deepEqual(rates.map(r => r.feePerSessionPaise), [50000, 41600])
  await expectReject(masters.addRate(ctx.zara.id, { therapyTypeId: ctx.speech.id, feePerSession: 600, effectiveFrom: '2026-12-20' }, ctx.reception), /Only an admin/)

  await prisma.payrollRun.create({ data: { month: '2026-11', status: 'SENT' } })
  await expectReject(masters.addRate(ctx.zara.id, { therapyTypeId: ctx.speech.id, feePerSession: 450, effectiveFrom: '2026-11-10' }, ctx.admin), /locked/)
  await expectReject(masters.addPayTerm(ctx.wakas.id, { model: 'PERCENTAGE', sharePercent: 65, effectiveFrom: '2026-11-01' }, ctx.admin), /locked/)
  const t = await masters.addPayTerm(ctx.wakas.id, { model: 'FIXED', fixedMonthly: 30000, effectiveFrom: '2027-01-16' }, ctx.admin)
  assert.equal(t.fixedMonthlyPaise, 3000000)
  await expectReject(masters.addPayTerm(ctx.wakas.id, { model: 'PERCENTAGE', effectiveFrom: '2027-02-01' }, ctx.admin), /share %/)
  await expectReject(masters.addPayTerm(ctx.wakas.id, { model: 'PERCENTAGE', sharePercent: 60, effectiveFrom: '2027-02-01' }, ctx.baDelhi), /main admin/) // manager cannot change pay terms

  const trail = await prisma.auditLog.findMany({ where: { entity: 'RATE' } })
  assert.equal(trail.length, 2)
  assert.ok(trail.every(r => r.userId === ctx.admin.id && r.action === 'CREATE'))
})

test('settings: defaults, validated update, audit', async () => {
  const s = await common.getSettings()
  assert.equal(s.packageAlertThreshold, 3)
  assert.equal(s.perDayDivisor, 30)
  assert.equal(s.incentivePerAdmissionPaise, 20000)
  assert.equal(s.attendanceRules.ABSENT_NOT_INFORMED.package, true)
  assert.match(s.whatsappTemplates.PACKAGE_ENDING.text, /Only \{sessions_left\} of \{total_sessions\}/)
  const u = await common.updateSettings({ packageAlertThreshold: 4, attendanceRules: { ABSENT_NOT_INFORMED: { package: true, pay: true, session: false } }, junk: 1 }, ctx.admin)
  assert.equal(u.packageAlertThreshold, 4)
  assert.equal(u.attendanceRules.ABSENT_NOT_INFORMED.pay, true)
  assert.equal(u.attendanceRules.PRESENT.pay, true) // untouched rules keep defaults
  await expectReject(common.updateSettings({ perDayDivisor: 0 }, ctx.admin), /Invalid value/)
  await expectReject(common.updateSettings({ whatsappTemplates: { PAYMENT_DUE: { text: '  ' } } }, ctx.admin), /cannot be empty/)
  await expectReject(common.updateSettings({ perDayDivisor: 26 }, ctx.baDelhi), /main admin/) // manager cannot change pay rules
  assert.equal(await prisma.auditLog.count({ where: { entity: 'SETTINGS' } }), 1)
  await common.updateSettings({ packageAlertThreshold: 3, attendanceRules: { ABSENT_NOT_INFORMED: { package: true, pay: false, session: false } } }, ctx.admin)
})

// ── Phase 2–5 ────────────────────────────────────────────────────────────────
const sessions = await import('../src/modules/therapy/sessions.service.js')
const profiles = await import('../src/modules/therapy/profiles.service.js')
const packages = await import('../src/modules/therapy/packages.service.js')
const payroll = await import('../src/modules/therapy/payroll.service.js')
const { overview } = await import('../src/modules/therapy/overview.service.js')
const { istToday, monthOf } = await import('../src/services/therapy/sessionMath.js')

const day = (d) => d.toISOString().slice(0, 10)
const TODAY = istToday()
const YESTERDAY = new Date(TODAY.getTime() - 86400000)
const OLD = new Date(TODAY.getTime() - 5 * 86400000)

test('one session updates package left, child profile, therapist profile, overview and salary together', async () => {
  const pkg = await packages.createPackage({ childId: ctx.ayaan.id, therapyTypeId: ctx.speech.id, therapistId: ctx.wakas.id, totalSessions: 20, amountTotal: 10000, startDate: day(OLD), payment: { amount: 6000, mode: 'UPI' } }, ctx.reception)
  assert.equal(pkg.left, 20)
  assert.equal(pkg.amountDuePaise, 400000)
  const month = monthOf(TODAY)
  const before = {
    child: (await profiles.childProfile(ctx.ayaan.id, { month }, ctx.reception)).kpis.sessionsMonth,
    therapist: (await profiles.therapistProfile(ctx.wakas.id, { month }, ctx.admin)).kpis.sessionsMonth,
    overview: (await overview({ month, branchId: ctx.delhi.id }, ctx.admin)).kpis.totalSessions,
    salary: (await payroll.therapistSalary(ctx.wakas.id, { month }, ctx.admin)).line?.netPaise ?? 0,
  }
  const preview = await sessions.previewSession({ date: day(TODAY), childId: ctx.ayaan.id, therapyTypeId: ctx.speech.id, therapistId: ctx.wakas.id, startTime: '16:30' }, ctx.reception)
  assert.deepEqual([preview.packageBefore, preview.packageAfter, preview.therapistAfter - preview.therapistBefore], [20, 19, 1])

  const { session, impact } = await sessions.createSession({ date: day(TODAY), childId: ctx.ayaan.id, therapyTypeId: ctx.speech.id, therapistId: ctx.wakas.id, startTime: '16:30', endTime: '17:15', attendance: 'PRESENT', note: 'Practised /s/' }, ctx.reception)
  assert.equal(session.packageId, pkg.id)
  assert.equal(session.feePerSessionPaise, 50000)   // ₹10,000 / 20
  assert.equal(session.shareBp, 7000)
  assert.equal(session.therapistEarningPaise, 35000) // ₹350 locked on the row
  assert.equal(impact.packageLeft, 19)
  const after = {
    child: (await profiles.childProfile(ctx.ayaan.id, { month }, ctx.reception)).kpis.sessionsMonth,
    therapist: (await profiles.therapistProfile(ctx.wakas.id, { month }, ctx.admin)).kpis.sessionsMonth,
    overview: (await overview({ month, branchId: ctx.delhi.id }, ctx.admin)).kpis.totalSessions,
    salary: (await payroll.therapistSalary(ctx.wakas.id, { month }, ctx.admin)).line.netPaise,
  }
  assert.deepEqual(after, { child: before.child + 1, therapist: before.therapist + 1, overview: before.overview + 1, salary: before.salary + 35000 })
  const today = await sessions.todaySessions({ date: day(TODAY) }, ctx.reception)
  assert.equal(today.kpis.present, 1)
  assert.equal(today.rows.find(r => r.session?.id === session.id).package.left, 19)

  // same child + therapy + therapist + date + time → friendly "already marked"
  await expectReject(sessions.createSession({ date: day(TODAY), childId: ctx.ayaan.id, therapyTypeId: ctx.speech.id, therapistId: ctx.wakas.id, startTime: '16:30' }, ctx.reception), /Already marked/)
  // reception: today and yesterday only
  await expectReject(sessions.createSession({ date: day(OLD), childId: ctx.ayaan.id, therapyTypeId: ctx.speech.id, therapistId: ctx.wakas.id, startTime: '10:00' }, ctx.reception), /today and yesterday/)
  // admin: older than 2 days needs a reason
  await expectReject(sessions.createSession({ date: day(OLD), childId: ctx.ayaan.id, therapyTypeId: ctx.speech.id, therapistId: ctx.wakas.id, startTime: '10:00' }, ctx.admin), /reason/)
  // other branch cannot see or mark
  await expectReject(sessions.createSession({ date: day(TODAY), childId: ctx.ayaan.id, therapyTypeId: ctx.speech.id, therapistId: ctx.wakas.id, startTime: '18:00' }, ctx.baLko), /not found/i)

  // Absent informed: no package use; not informed: package used, no pay; edit keeps saved fee
  const a1 = (await sessions.createSession({ date: day(YESTERDAY), childId: ctx.ayaan.id, therapyTypeId: ctx.speech.id, therapistId: ctx.wakas.id, startTime: '16:30', attendance: 'ABSENT_INFORMED' }, ctx.reception)).session
  assert.equal(a1.countsForPackage, false)
  const a2 = (await sessions.updateSession(a1.id, { attendance: 'ABSENT_NOT_INFORMED' }, ctx.reception)).session
  assert.equal(a2.countsForPackage, true)
  assert.equal(a2.therapistEarningPaise, 0)
  assert.equal((await profiles.childProfile(ctx.ayaan.id, {}, ctx.reception)).packages[0].left, 18)
  await sessions.deleteSession(a2.id, { reason: 'wrong child' }, ctx.reception)
  assert.equal((await profiles.childProfile(ctx.ayaan.id, {}, ctx.reception)).packages[0].left, 19) // deleted rows never count
  assert.equal(await prisma.therapySession.count({ where: { id: a2.id } }), 1) // soft delete
  ctx.pkgAyaan = pkg
})

test('undo within 10 minutes by the same person; pay details hidden from users without salary access', async () => {
  const s1 = (await sessions.createSession({ date: day(TODAY), childId: ctx.ayaan.id, therapyTypeId: ctx.speech.id, therapistId: ctx.wakas.id, startTime: '19:00' }, ctx.reception)).session
  await expectReject(sessions.undoSession(s1.id, ctx.baDelhi), /10 minutes/)
  await sessions.undoSession(s1.id, ctx.reception)
  assert.ok((await prisma.therapySession.findUnique({ where: { id: s1.id } })).deletedAt)
  const again = (await sessions.createSession({ date: day(TODAY), childId: ctx.ayaan.id, therapyTypeId: ctx.speech.id, therapistId: ctx.wakas.id, startTime: '19:00' }, ctx.reception)).session // slot free again
  const old = await prisma.therapySession.create({ data: { ...(({ id, createdAt, updatedAt, ...r }) => r)(await prisma.therapySession.findUnique({ where: { id: s1.id } })), dedupeKey: null, deletedAt: null, createdAt: new Date(Date.now() - 11 * 60000) } })
  await expectReject(sessions.undoSession(old.id, ctx.reception), /10 minutes/)
  await prisma.therapySession.delete({ where: { id: old.id } })
  await sessions.undoSession(again.id, ctx.reception) // leave Ayaan's package as the next test expects

  const { stripPay } = await import('../src/modules/therapy/therapy.routes.js')
  const today = await sessions.todaySessions({ date: day(TODAY) }, ctx.reception)
  const text = JSON.stringify(stripPay(today))
  assert.ok(!/shareBp|therapistEarningPaise|payModel/.test(text))
  assert.ok(/feePerSessionPaise/.test(text)) // the child's fee stays visible
  const list = stripPay(await masters.listTherapists({}, ctx.admin))
  assert.ok(list.length && list.every(t => !('payTerms' in t)))
  assert.ok(stripPay({ d: new Date('2026-01-01') }).d instanceof Date)
})

test('package finishes at 0, extra session is kept as unpaid and attaches to the renewal', async () => {
  const p = await packages.createPackage({ childId: ctx.zara.id, therapyTypeId: ctx.ot.id, totalSessions: 2, amountTotal: 1000, startDate: day(OLD) }, ctx.reception)
  await masters.addSchedule(ctx.zara.id, { therapyTypeId: ctx.ot.id, therapistId: ctx.fizza.id, weekday: 1, startTime: '15:00', activeFrom: day(OLD) }, ctx.baDelhi)
  const mk = (t, d = TODAY) => sessions.createSession({ date: day(d), childId: ctx.zara.id, therapyTypeId: ctx.ot.id, therapistId: ctx.fizza.id, startTime: t }, ctx.reception)
  await mk('10:00'); await mk('11:00')
  const finished = (await packages.renewals({ filter: 'all' }, ctx.reception)).rows.find(r => r.id === p.id)
  assert.equal(finished.state, 'FINISHED')
  assert.equal(finished.status, 'FINISHED')
  const extra = (await mk('12:00')).session
  assert.equal(extra.packageId, null)
  assert.equal(extra.unpaidSession, true)
  const renewed = await packages.renewPackage(p.id, { payment: { amount: 1000, mode: 'CASH' } }, ctx.reception)
  assert.equal(renewed.renewedFromId, p.id)
  assert.equal(renewed.used, 1)   // the unpaid session was attached, not lost
  assert.equal(renewed.left, 1)
  assert.equal(renewed.amountDuePaise, 0)
  assert.equal((await prisma.therapyPackage.findUnique({ where: { id: p.id } })).status, 'FINISHED') // old kept in history
  await expectReject(packages.recordPayment({ childId: ctx.zara.id, packageId: renewed.id, amount: 1 }, ctx.reception), /more than the balance/)
})

test('renewals board, WhatsApp message and reminder log', async () => {
  // 18 of 20 used on Ayaan's package → Ending, ₹4,000 due
  for (let i = 0; i < 17; i++) {
    await sessions.createSession({ date: day(new Date(OLD.getTime() - i * 86400000)), childId: ctx.ayaan.id, therapyTypeId: ctx.speech.id, therapistId: ctx.wakas.id, startTime: '09:00', reason: 'backfill' }, ctx.admin)
  }
  let board = await packages.renewals({}, ctx.reception)
  const row = board.rows.find(r => r.id === ctx.pkgAyaan.id)
  assert.deepEqual([row.used, row.left, row.state, row.amountDuePaise], [18, 2, 'ENDING', 400000])
  assert.ok(board.kpis.ending >= 1)
  const msg = await packages.whatsappMessage({ packageId: ctx.pkgAyaan.id }, ctx.reception)
  assert.equal(msg.phone, '919876543210')
  assert.match(msg.text, /Hello Mrs\. Sana Khan/)
  assert.match(msg.text, /Only 2 of 20 sessions are left/)
  assert.match(msg.text, /Balance due: ₹4,000/)
  assert.ok(msg.link.startsWith('https://wa.me/919876543210?text='))
  await packages.logReminder({ packageId: ctx.pkgAyaan.id }, ctx.reception)
  board = await packages.renewals({}, ctx.reception)
  assert.equal(board.rows.find(r => r.id === ctx.pkgAyaan.id), undefined) // reminded → leaves "needs action"
  assert.ok((await packages.renewals({ filter: 'reminder_sent' }, ctx.reception)).rows.some(r => r.id === ctx.pkgAyaan.id))
  await packages.recordPayment({ childId: ctx.ayaan.id, packageId: ctx.pkgAyaan.id, amount: 4000, mode: 'CASH' }, ctx.reception)
  const paid = await packages.whatsappMessage({ packageId: ctx.pkgAyaan.id }, ctx.reception)
  assert.doesNotMatch(paid.text, /Balance due/) // line hidden when nothing is due
})

test('overview: grand totals equal row sums and a direct count; group activity is one row per child', async () => {
  const group = ctx.types ?? await masters.listTherapyTypes()
  const ga = group.find(t => t.isGroup)
  const limra = await masters.createTherapist({ name: 'Limra HO', branchId: ctx.delhi.id, therapyTypeIds: [ga.id], payTerms: { model: 'PER_SESSION_FLAT', flatPerSession: 100, effectiveFrom: '2026-01-01' } }, ctx.admin)
  const rows = await sessions.markGroup({ date: day(TODAY), therapyTypeId: ga.id, therapistId: limra.id, startTime: '19:30', children: [{ childId: ctx.ayaan.id }, { childId: ctx.zara.id, attendance: 'ABSENT_INFORMED' }] }, ctx.reception)
  assert.equal(rows.length, 2)
  assert.equal(rows[0].groupKey, rows[1].groupKey)
  assert.equal(rows[0].therapistEarningPaise, 10000)
  assert.equal(rows[1].therapistEarningPaise, 0)
  const o = await overview({ month: monthOf(TODAY), branchId: ctx.delhi.id }, ctx.admin)
  const direct = await prisma.therapySession.count({ where: { deletedAt: null, countsAsSession: true, branchId: ctx.delhi.id, payrollMonth: monthOf(TODAY) } })
  assert.equal(o.kpis.totalSessions, direct)
  assert.equal(o.totals.therapyMonth, direct)
  assert.equal(o.totals.therapistMonth, direct)
  assert.equal(o.totals.children, direct)
  const y = await overview({ month: monthOf(TODAY), period: 'year' }, ctx.admin)
  assert.equal(y.totals.therapyYear, y.kpis.totalSessions)
})

test('payroll November 2026: send to Expenses creates exactly 2 entries once, locks the month, undo reopens', async () => {
  const nov = '2026-11'
  // Dr. Wakas: 5 sessions of Zara at ₹416 × 70% (rate from Aug) → ₹1,456.00
  await prisma.payrollRun.deleteMany({ where: { month: nov } })
  for (let d = 2; d <= 6; d++) await sessions.createSession({ date: `2026-11-0${d}`, childId: ctx.zara.id, therapyTypeId: ctx.speech.id, therapistId: ctx.wakas.id, startTime: '15:00', reason: 'backfill' }, ctx.admin)
  const rec = await payroll.createStaff({ name: 'Reception Delhi', role: 'Receptionist', monthlySalary: 15000, effectiveFromMonth: '2026-08', branchId: ctx.delhi.id }, ctx.admin)
  await payroll.setAttendance({ staffId: rec.id, date: '2026-11-10', status: 'UNPAID_LEAVE' }, ctx.admin)
  const hk = await payroll.createStaff({ name: 'Housekeeping', role: 'Housekeeping', monthlySalary: 9000, effectiveFromMonth: '2026-08', branchId: ctx.delhi.id }, ctx.admin)
  await payroll.addAdvance(hk.id, { amount: 6000, monthlyRecovery: 2000, givenOn: '2026-10-05' }, ctx.admin)
  await expectReject(payroll.changeSalary(rec.id, { monthlySalary: 20000, effectiveFromMonth: '2027-01' }, ctx.baDelhi), /main admin/)
  await payroll.changeSalary(rec.id, { monthlySalary: 16500, effectiveFromMonth: '2027-01' }, ctx.admin)

  const dash = await payroll.dashboard({ month: nov }, ctx.admin)
  const w = dash.therapists.find(l => l.personId === ctx.wakas.id)
  assert.equal(w.netPaise, 145600)
  assert.equal(w.breakdown.paidSessions, 5)
  assert.equal(dash.staff.find(l => l.personId === rec.id).netPaise, 1450000) // ₹15,000 − ₹500 (Jan raise ignored)
  assert.equal(dash.staff.find(l => l.personId === hk.id).netPaise, 700000)   // ₹9,000 − ₹2,000 advance
  assert.equal(dash.totalPaise, dash.therapistsPaise + dash.staffPaise)
  assert.equal(dash.therapistsPaise, dash.therapists.reduce((a, l) => a + l.netPaise, 0))

  await payroll.markPaid({ month: nov, personType: 'THERAPIST', personId: ctx.wakas.id, mode: 'BANK', paidOn: '2026-12-05' }, ctx.admin)
  const before = await prisma.expense.count()
  await expectReject(payroll.sendToExpenses({ month: nov }, ctx.reception), /main admin/)
  await expectReject(payroll.sendToExpenses({ month: nov }, ctx.baDelhi), /main admin/) // covers all branches
  const run = await payroll.sendToExpenses({ month: nov }, ctx.admin)
  assert.equal(run.status, 'SENT')
  assert.equal(await prisma.expense.count(), before + 2)
  const exps = await prisma.expense.findMany({ where: { id: { in: run.expenseIds } }, orderBy: { title: 'asc' } })
  assert.deepEqual(exps.map(e => [e.title, e.amount, e.category]), [
    ['Salaries – Staff – Nov 2026', dash.staffPaise / 100, 'Salary'],
    ['Salaries – Therapists – Nov 2026', dash.therapistsPaise / 100, 'Salary'],
  ])
  await expectReject(payroll.sendToExpenses({ month: nov }, ctx.admin), /already sent/)
  assert.equal(await prisma.expense.count(), before + 2) // never twice

  // Locked: no session edits, fee or % changes, attendance changes in November
  const novSession = await prisma.therapySession.findFirst({ where: { payrollMonth: nov, therapistId: ctx.wakas.id } })
  await expectReject(sessions.updateSession(novSession.id, { attendance: 'ABSENT_INFORMED', reason: 'x' }, ctx.admin), /locked/)
  await expectReject(sessions.createSession({ date: '2026-11-20', childId: ctx.zara.id, therapyTypeId: ctx.speech.id, therapistId: ctx.wakas.id, startTime: '15:00', reason: 'x' }, ctx.admin), /locked/)
  await expectReject(payroll.setAttendance({ staffId: rec.id, date: '2026-11-11', status: 'UNPAID_LEAVE' }, ctx.admin), /locked/)
  await expectReject(masters.addPayTerm(ctx.wakas.id, { model: 'PERCENTAGE', sharePercent: 50, effectiveFrom: '2026-11-15' }, ctx.admin), /locked/)
  // A correction goes to the next open month
  await payroll.addAdjustment({ month: '2026-12', personType: 'THERAPIST', personId: ctx.wakas.id, amount: -291.2, reason: 'Nov 6 session marked in error' }, ctx.admin)
  const dec = await payroll.dashboard({ month: '2026-12' }, ctx.admin)
  assert.equal(dec.therapists.find(l => l.personId === ctx.wakas.id).breakdown.adjustmentsPaise, -29120)
  // Sent month shows the frozen copy, paid status kept
  const frozen = await payroll.dashboard({ month: nov }, ctx.admin)
  assert.equal(frozen.status, 'SENT')
  assert.equal(frozen.totalPaise, dash.totalPaise)
  assert.equal(frozen.therapists.find(l => l.personId === ctx.wakas.id).status, 'PAID')

  await expectReject(payroll.undoSend({ month: nov, reason: 'wrong' }, ctx.baDelhi), /super admin/)
  await payroll.undoSend({ month: nov, reason: 'Recheck attendance' }, ctx.admin)
  assert.equal(await prisma.expense.count(), before)
  assert.equal((await prisma.payrollRun.findUnique({ where: { month: nov } })).status, 'DRAFT')
  assert.equal(await prisma.auditLog.count({ where: { entity: 'PAYROLL_RUN' } }), 2)
  await expectReject(payroll.sendToExpenses({ month: monthOf(TODAY) }, ctx.admin), /not over yet/)
})

test('a fee change with an effective date leaves earlier saved sessions alone', async () => {
  const s14 = (await sessions.createSession({ date: '2026-12-14', childId: ctx.zara.id, therapyTypeId: ctx.speech.id, therapistId: ctx.wakas.id, startTime: '15:00', reason: 'backfill' }, ctx.admin)).session
  const s15 = (await sessions.createSession({ date: '2026-12-15', childId: ctx.zara.id, therapyTypeId: ctx.speech.id, therapistId: ctx.wakas.id, startTime: '15:00', reason: 'backfill' }, ctx.admin)).session
  assert.equal(s14.therapistEarningPaise, 29120)
  assert.equal(s15.therapistEarningPaise, 35000)
  await masters.addRate(ctx.zara.id, { therapyTypeId: ctx.speech.id, feePerSession: 600, effectiveFrom: '2026-12-01' }, ctx.admin)
  const again = await prisma.therapySession.findMany({ where: { id: { in: [s14.id, s15.id] } }, orderBy: { date: 'asc' } })
  assert.deepEqual(again.map(s => s.therapistEarningPaise), [29120, 35000]) // saved snapshots unchanged
  const edited = (await sessions.updateSession(s14.id, { note: 'late', reason: 'note' }, ctx.admin)).session
  assert.equal(edited.therapistEarningPaise, 29120) // editing the row keeps its saved fee
})

test('Google Sheet import: parsers, dry run with needs-mapping, batches skip duplicates, aliases remembered', async () => {
  const imp = await import('../src/modules/therapy/import.service.js')
  assert.equal(imp.parseSheetDate('05/12/2026'), '2026-12-05')            // day first (India)
  assert.equal(imp.parseSheetDate('12/05/2026', 'MDY'), '2026-12-05')
  assert.equal(imp.parseSheetDate('2026-12-05 10:00:00'), '2026-12-05')
  assert.equal(imp.parseSheetDate('5 Dec 2026'), '2026-12-05')
  assert.equal(imp.parseSheetDate(46361), '2026-12-05')                  // Excel serial
  assert.equal(imp.parseSheetDate('31/02/2026'), null)
  assert.equal(imp.parseSheetTime('4:30:00 PM'), '16:30')
  assert.equal(imp.parseSheetTime('12:05 am'), '00:05')
  assert.equal(imp.parseSheetTime('09:15'), '09:15')
  assert.equal(imp.parseAttendance(''), 'PRESENT')
  assert.equal(imp.parseAttendance('Absent (informed)'), 'ABSENT_INFORMED')
  assert.equal(imp.parseAttendance('Absent - not informed'), 'ABSENT_NOT_INFORMED')

  const rows = [
    { Timestamp: '05/12/2026 18:00:00', Date: '05/12/2026', Therapist: 'Dr. Wakas ( Speech Therapist )', 'Therapy Type': 'Speech Therapy', 'Patient Name': 'Ayaan  khan', 'In Time': '5:00:00 PM' },
    { Timestamp: '06/12/2026 18:00:00', Date: '06/12/2026', Therapist: 'Wakas Sir', 'Therapy Type': 'Speech Therapy', 'Patient Name': 'Ayaan Khan', 'In Time': '5:00:00 PM' },
    { Timestamp: '06/12/2026 18:00:00', Date: '06/12/2026', Therapist: 'Dr. Wakas ( Speech Therapist )', 'Therapy Type': 'Speech', 'Patient Name': 'New Kid', 'In Time': '6:00 PM' },
    { Date: 'bad date', Therapist: 'x', 'Therapy Type': 'y', 'Patient Name': 'z' },
  ]
  const before = await prisma.therapySession.count()
  const dry = await imp.analyseImport({ rows, branchId: ctx.delhi.id }, ctx.admin)
  assert.equal(await prisma.therapySession.count(), before)               // dry run writes nothing
  assert.equal(dry.total, 4)
  assert.equal(dry.ready, 1)
  assert.deepEqual(dry.unknownTherapists.map(t => t.name).sort(), ['Wakas Sir', 'x'])
  assert.ok(dry.unknownTherapies.some(t => t.name === 'Speech'))
  assert.ok(dry.unknownChildren.some(c => c.name === 'New Kid'))
  assert.equal(dry.badDateCount, 1)
  assert.equal(dry.perMonth[0].month, '2026-12')
  await expectReject(imp.analyseImport({ rows, branchId: ctx.delhi.id }, ctx.reception), /Only an admin/)

  const maps = { therapistMap: { 'Wakas Sir': ctx.wakas.id }, therapyMap: { Speech: ctx.speech.id }, childMap: { 'New Kid': 'NEW' } }
  const r1 = await imp.commitImport({ rows, branchId: ctx.delhi.id, ...maps }, ctx.admin)
  assert.equal(r1.imported, 3)
  assert.equal(r1.skipped, 1)
  assert.equal(r1.childrenCreated.length, 1)
  const r2 = await imp.commitImport({ rows, branchId: ctx.delhi.id, ...maps, childMap: { 'New Kid': r1.childrenCreated[0].id } }, ctx.admin)
  assert.equal(r2.imported, 0)
  assert.equal(r2.duplicates, 3)                                          // never doubled
  const s = await prisma.therapySession.findFirst({ where: { childId: ctx.ayaan.id, date: new Date('2026-12-05T00:00:00Z') } })
  assert.equal(s.startTime, '17:00')
  assert.equal(s.attendance, 'PRESENT')
  assert.ok(await prisma.therapistAlias.findUnique({ where: { alias: 'wakas sir' } }))   // remembered for next time
  assert.equal((await imp.analyseImport({ rows: rows.slice(1, 2), branchId: ctx.delhi.id }, ctx.admin)).unknownTherapists.length, 0)
})
