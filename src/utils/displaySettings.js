import prisma from '../config/db.js'

// Printed invoices / challans use the settings of the invoice's own branch.
// A branch whose Invoice Settings were never filled in would print a plain
// document, so in that case the main branch's format is used instead.
// Only what is printed changes: invoice numbering (prefix / counter) and the
// stored settings row are never touched.

const isConfigured = (s) => !!(s && (s.companyName || s.legalName || s.logo))

const mainSettings = async () => {
  let s = await prisma.settings.findFirst({ where: { branch: { isMainBranch: true } } })
  if (!isConfigured(s)) {
    s = await prisma.settings.findFirst({
      where: { OR: [{ companyName: { not: null } }, { legalName: { not: null } }] },
      orderBy: { updatedAt: 'desc' },
    })
  }
  return isConfigured(s) ? s : null
}

/** Settings to print with, for a branch object that may carry `settings`. */
export const printSettingsFor = async (branchId, own) => {
  if (isConfigured(own)) return own
  const main = await mainSettings()
  if (!main) return own ?? null
  return {
    ...main,
    id: own?.id ?? main.id,
    branchId,
    invoicePrefix: own?.invoicePrefix ?? main.invoicePrefix,
    usesMainBranchFormat: true,
  }
}
