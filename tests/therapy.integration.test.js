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
  assert.equal(await prisma.auditLog.count({ where: { entity: 'SETTINGS' } }), 1)
  await common.updateSettings({ packageAlertThreshold: 3, attendanceRules: { ABSENT_NOT_INFORMED: { package: true, pay: false, session: false } } }, ctx.admin)
})
