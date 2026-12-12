// Invoice number check / counter fix. DELETES NOTHING, never renames an invoice.
//
//   node scripts/invoice-numbers.js              → shows each branch's prefix, counter,
//                                                  last number really used and missing numbers
//   node scripts/invoice-numbers.js --fix-counter → sets each branch's counter to the
//                                                  last number really used, so the next
//                                                  invoice continues right after it
//   (old counter values are saved in invoice-counter-log-*.json)
import fs from 'node:fs'
import prisma from '../src/config/db.js'

const FIX = process.argv.includes('--fix-counter')
const IST_OFFSET_MS = 330 * 60 * 1000
const ist = new Date(Date.now() + IST_OFFSET_MS)
const month = ist.getUTCMonth() + 1
const year = ist.getUTCFullYear()
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

const branches = await prisma.branch.findMany({ select: { id: true, name: true } })
const changes = []

for (const b of branches) {
  const settings = await prisma.settings.findUnique({ where: { branchId: b.id } })
  const prefix = settings?.invoicePrefix || 'INV'
  const monthly = settings?.resetInvoiceMonthly ?? true
  const key = monthly ? { branchId: b.id, month, year } : { branchId: b.id, month: 0, year: 0 }
  const head = monthly ? `${prefix}-${year}${String(month).padStart(2, '0')}-` : `${prefix}-`
  const re = new RegExp(`^${esc(head)}(\\d+)$`)

  const invoices = await prisma.invoice.findMany({
    where: { branchId: b.id, invoiceNumber: { startsWith: head } },
    select: { invoiceNumber: true },
  })
  const used = invoices.map(i => i.invoiceNumber.match(re)).filter(Boolean).map(m => Number(m[1])).sort((a, c) => a - c)
  const highest = used.length ? used[used.length - 1] : 0
  const counter = await prisma.invoiceCounter.findUnique({ where: { branchId_month_year: key } })
  const usedSet = new Set(used)
  const missing = []
  for (let n = 1; n <= highest; n++) if (!usedSet.has(n)) missing.push(n)

  const ranges = []
  for (const n of used) {
    const last = ranges[ranges.length - 1]
    if (last && n === last[1] + 1) last[1] = n
    else ranges.push([n, n])
  }
  const [allCount, recent] = await Promise.all([
    prisma.invoice.count({ where: { branchId: b.id } }),
    prisma.invoice.findMany({ where: { branchId: b.id }, orderBy: { createdAt: 'desc' }, take: 10, select: { invoiceNumber: true, createdAt: true, date: true } }),
  ])

  console.log(`\n── ${b.name}`)
  console.log(`   All invoices of this branch: ${allCount}   (other formats: ${allCount - used.length})`)
  console.log(`   Numbers used (ranges): ${ranges.map(([a, c]) => a === c ? a : `${a}-${c}`).slice(-30).join(', ') || '—'}`)
  console.log(`   Last 10 invoices created: ${recent.map(r => `${r.invoiceNumber} (${r.createdAt.toISOString().slice(0, 10)})`).join(', ')}`)
  console.log(`   Format: ${head}NNN   (${monthly ? 'restarts every month' : 'never restarts'})`)
  console.log(`   Invoices with this format: ${used.length}   last number used: ${highest || '—'}`)
  console.log(`   Counter now: ${counter?.lastNumber ?? 0}  → next invoice would be ${head}${String((counter?.lastNumber ?? 0) + 1).padStart(3, '0')}`)
  if (missing.length && missing.length <= 100) console.log(`   Missing numbers (deleted / failed invoices): ${missing.join(', ')}`)

  if ((counter?.lastNumber ?? 0) !== highest) {
    console.log(`   ⚠ Counter is ${counter?.lastNumber ?? 0} but last used is ${highest}.`)
    if (FIX) {
      await prisma.invoiceCounter.upsert({
        where: { branchId_month_year: key },
        update: { lastNumber: highest },
        create: { ...key, lastNumber: highest },
      })
      changes.push({ branch: b.name, key, before: counter?.lastNumber ?? null, after: highest })
      console.log(`   ✔ Counter set to ${highest}; next invoice will be ${head}${String(highest + 1).padStart(3, '0')}`)
    }
  }
}

if (FIX) {
  const file = `invoice-counter-log-${new Date().toISOString().replace(/[:.]/g, '-')}.json`
  fs.writeFileSync(file, JSON.stringify(changes, null, 2))
  console.log(`\n${changes.length} counter(s) changed. Old values saved in ${file}`)
} else {
  console.log('\nNothing was changed. Run with --fix-counter to fix the counters.')
}
await prisma.$disconnect()
