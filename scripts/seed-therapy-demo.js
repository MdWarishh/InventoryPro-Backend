// Demo data for the therapy module: 2 branches, 8 therapists, 30 children, 3 months.
// SAFETY: runs ONLY against a database on localhost (never the live server) and only
// when the therapy tables are empty.  Usage:  node scripts/seed-therapy-demo.js
import prisma from '../src/config/db.js'
import * as masters from '../src/modules/therapy/masters.service.js'
import * as sessions from '../src/modules/therapy/sessions.service.js'
import * as packages from '../src/modules/therapy/packages.service.js'
import * as payroll from '../src/modules/therapy/payroll.service.js'
import { istToday, monthOf, weekdayOf } from '../src/services/therapy/sessionMath.js'

const url = process.env.DATABASE_URL || ''
if (!/@(localhost|127\.0\.0\.1)(:\d+)?\//.test(url)) {
  console.error('Refusing to run: the demo seed only runs on a local database (localhost).')
  process.exit(1)
}
if (await prisma.therapySession.count() || await prisma.child.count()) {
  console.error('Refusing to run: therapy data already exists in this database.')
  process.exit(1)
}

const DAY = 86400000
const iso = (d) => d.toISOString().slice(0, 10)
let seed = 7
const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647)
const pick = (a) => a[Math.floor(rnd() * a.length)]

const admin = await prisma.user.findFirst({ where: { role: 'SUPER_ADMIN', isActive: true } })
if (!admin) { console.error('Create a super admin user first.'); process.exit(1) }
const user = { ...admin, permissions: [] }

let branches = await prisma.branch.findMany({ orderBy: { createdAt: 'asc' }, take: 2 })
if (branches.length < 2) {
  branches.push(await prisma.branch.create({ data: { name: 'Demo Branch 2', code: `D${Date.now() % 1000}` } }))
}
const types = await masters.listTherapyTypes()
const T = Object.fromEntries(types.map(t => [t.name, t]))

const therapistDefs = [
  ['Dr. Moshina', 'Speech Therapy', { model: 'PERCENTAGE', sharePercent: 60 }],
  ['Dr. Farheen', 'Speech Therapy', { model: 'PERCENTAGE', sharePercent: 60 }],
  ['Dr. Iqra', 'Occupational Therapy', { model: 'PERCENTAGE', sharePercent: 60 }],
  ['Dr. Shamsh', 'Special Education', { model: 'PERCENTAGE', sharePercent: 60 }],
  ['Dr. Fizza', 'Occupational Therapy', { model: 'FIXED', fixedMonthly: 35000, sharePercent: 60 }],
  ['Dr. Wakas', 'Speech Therapy', { model: 'PERCENTAGE', sharePercent: 70 }],
  ['Dr. Ayesha', 'Behaviour Therapy', { model: 'HYBRID', hybridBase: 15000, hybridTargetSessions: 40, hybridSharePercent: 50 }],
  ['Dr. Sameer', 'Physiotherapy', { model: 'PER_SESSION_FLAT', flatPerSession: 250 }],
]
const today = istToday()
const start = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth() - 2, 1))
const therapists = []
for (const [i, [name, therapy, pay]] of therapistDefs.entries()) {
  const tt = T[therapy] ?? types[0]
  therapists.push(await masters.createTherapist({
    name, branchId: branches[i % 2].id, therapyTypeIds: [tt.id, ...(tt.name === 'Speech Therapy' ? [T['Speech Assessment']?.id].filter(Boolean) : [])],
    qualification: tt.name === 'Speech Therapy' ? 'BASLP' : 'MOT', aliases: [`${name} ( ${therapy} )`],
    payTerms: { ...pay, effectiveFrom: iso(start) },
  }, user))
}

const first = ['Ayaan', 'Zara', 'Rehan', 'Inaya', 'Arham', 'Aliza', 'Kabir', 'Sara', 'Hamza', 'Anaya', 'Ibrahim', 'Maryam', 'Vihaan', 'Fatima', 'Reyansh', 'Aisha', 'Arjun', 'Hiba', 'Yusuf', 'Myra', 'Zayan', 'Noor', 'Aarav', 'Sana', 'Rayyan', 'Amaira', 'Ahil', 'Diya', 'Umar', 'Kiara']
const last = ['Khan', 'Sharma', 'Ansari', 'Verma', 'Siddiqui', 'Gupta', 'Qureshi', 'Singh']
let made = 0
for (const [i, name] of first.entries()) {
  const b = branches[i % 2]
  const mine = therapists.filter(t => t.branchId === b.id)
  const th = mine[i % mine.length]
  const tt = th.therapies[0].therapyType
  const child = await masters.createChild({
    name: `${name} ${pick(last)}`, branchId: b.id, dob: iso(new Date(Date.UTC(2018 + (i % 5), i % 12, 1 + (i % 27)))),
    parentName: `Mrs. ${pick(['Sana', 'Neha', 'Rukhsar', 'Pooja', 'Shabana', 'Ritu'])} ${pick(last)}`, parentRelation: 'mother',
    phone: `98${String(10000000 + i * 1234567).slice(0, 8)}`, mainConcern: pick(['Speech delay', 'Sensory needs', 'Autism support', 'Fine motor', 'Attention']),
    referredBy: pick(['Meta ad', 'Doctor', 'Walk-in', 'Friend / family']), joinedOn: iso(new Date(start.getTime() + (i % 20) * DAY)),
  }, user)
  const days = i % 3 === 0 ? [1, 3, 5] : [2, 4, 6]
  const time = `${String(10 + (i % 8)).padStart(2, '0')}:${i % 2 ? '30' : '00'}`
  for (const w of days) await masters.addSchedule(child.id, { therapyTypeId: tt.id, therapistId: th.id, weekday: w, startTime: time, activeFrom: iso(start) }, user)
  // Packages: 12 sessions each, renewed as they run out
  const fee = 500 + (i % 3) * 50
  let pkg = await packages.createPackage({ childId: child.id, therapyTypeId: tt.id, therapistId: th.id, totalSessions: 12, amountTotal: fee * 12, startDate: iso(start), payment: { amount: fee * 12, mode: 'UPI' } }, user)
  for (let d = new Date(start); d <= today; d = new Date(d.getTime() + DAY)) {
    if (!days.includes(weekdayOf(d))) continue
    if (iso(d) === iso(today)) continue // leave today for reception to mark
    const r = rnd()
    const attendance = r < 0.82 ? 'PRESENT' : r < 0.9 ? 'ABSENT_INFORMED' : r < 0.95 ? 'ABSENT_NOT_INFORMED' : 'MAKEUP'
    const res = await sessions.createSession({ date: iso(d), childId: child.id, therapyTypeId: tt.id, therapistId: th.id, startTime: time, attendance, reason: 'demo data' }, user)
    made++
    if (res.impact?.packageLeft === 0 && i % 4 !== 0) {
      pkg = await packages.renewPackage(pkg.id, { totalSessions: 12, amountTotal: fee * 12, startDate: iso(new Date(d.getTime() + DAY)), payment: i % 5 === 0 ? { amount: fee * 6, mode: 'CASH' } : { amount: fee * 12, mode: 'UPI' } }, user)
    }
  }
}

// Fixed staff with attendance
const roles = [['Reception Delhi', 'Receptionist', 15000], ['Coordinator', 'Patient Coordinator', 18000], ['Housekeeping', 'Housekeeping', 9000], ['Office Assistant', 'Office Assistant', 12000]]
for (const [i, [name, role, salary]] of roles.entries()) {
  const s = await payroll.createStaff({ name, role, monthlySalary: salary, effectiveFromMonth: monthOf(start), branchId: branches[i % 2].id, phone: `97${String(20000000 + i * 7654321).slice(0, 8)}` }, user)
  for (let d = new Date(start); d < today; d = new Date(d.getTime() + DAY)) {
    const status = weekdayOf(d) === 7 ? 'WEEK_OFF' : rnd() < 0.05 ? 'UNPAID_LEAVE' : rnd() < 0.06 ? 'PAID_LEAVE' : 'PRESENT'
    await payroll.setAttendance({ staffId: s.id, date: iso(d), status }, user)
  }
  if (i === 0) await payroll.addAdvance(s.id, { amount: 6000, monthlyRecovery: 2000, givenOn: iso(start) }, user)
}
console.log(`Demo data ready: ${therapists.length} therapists, ${first.length} children, ${made} sessions, ${roles.length} staff.`)
await prisma.$disconnect()
