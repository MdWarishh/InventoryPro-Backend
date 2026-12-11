import prisma from '../config/db.js'

// Invoice numbers follow the clinic's calendar (India time), not the server's
// clock: a VPS running in UTC would otherwise still be in the previous month
// between 00:00 and 05:30 IST on the 1st.
const IST_OFFSET_MS = 330 * 60 * 1000
const currentMonthYear = () => {
  const ist = new Date(Date.now() + IST_OFFSET_MS)
  return { month: ist.getUTCMonth() + 1, year: ist.getUTCFullYear() }
}

const counterSetup = async (db, branchId) => {
  const { month, year } = currentMonthYear()
  const settings = await db.settings.findUnique({ where: { branchId } })
  const prefix = settings?.invoicePrefix || 'INV'
  const shouldReset = settings?.resetInvoiceMonthly ?? true
  const counterKey = shouldReset ? { branchId, month, year } : { branchId, month: 0, year: 0 }
  const format = (n) => {
    const padded = n.toString().padStart(3, '0')
    return shouldReset
      ? `${prefix}-${year}${month.toString().padStart(2, '0')}-${padded}`
      : `${prefix}-${padded}`
  }
  return { counterKey, format }
}

// Pass the invoice transaction as `db` so that a failed invoice does not use up
// a number (the counter increment rolls back with it). Numbers that already
// exist (e.g. after a counter reset or a typed number) are skipped, so the
// generated number never collides with an existing invoice.
export const generateInvoiceNumber = async (branchId, db = prisma) => {
  const { counterKey, format } = await counterSetup(db, branchId)
  for (let attempt = 0; attempt < 1000; attempt++) {
    const counter = await db.invoiceCounter.upsert({
      where: { branchId_month_year: counterKey },
      update: { lastNumber: { increment: 1 } },
      create: { ...counterKey, lastNumber: 1 },
    })
    const candidate = format(counter.lastNumber)
    const taken = await db.invoice.findFirst({ where: { invoiceNumber: candidate }, select: { id: true } })
    if (!taken) return candidate
  }
  throw { statusCode: 500, message: 'Could not generate a free invoice number.' }
}

export const resetInvoiceCounter = async (branchId) => {
  const { month, year } = currentMonthYear()

  await prisma.invoiceCounter.deleteMany({
    where: { branchId, month, year }
  })

  return { message: 'Invoice counter reset successfully' }
}

export const previewInvoiceNumber = async (branchId) => {
  const { counterKey, format } = await counterSetup(prisma, branchId)

  // ⚠️ read only — counter ko touch/increment NAHI karta
  const counter = await prisma.invoiceCounter.findUnique({ where: { branchId_month_year: counterKey } })
  let next = (counter?.lastNumber ?? 0) + 1
  // Show the number the next invoice will really get (skip ones already used).
  for (let i = 0; i < 1000; i++) {
    const taken = await prisma.invoice.findFirst({ where: { invoiceNumber: format(next) }, select: { id: true } })
    if (!taken) break
    next++
  }
  return format(next)
}
