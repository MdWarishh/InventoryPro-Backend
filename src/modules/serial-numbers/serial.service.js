import prisma from '../../config/db.js'
import { decrementBranchStock } from '../../utils/stockLedger.js'
import { assertDealerAccess } from '../dealers/dealers.service.js'
import { notifyInventoryChanged } from '../../sse/sse.manager.js'

// Read scope, same rule as the other read endpoints (getAvailableSerials,
// searchSerials, stock history): a non-super-admin always sees only their own
// branch — a branchId in the query cannot widen that.
const readBranch = (user, requestedBranchId) =>
  user.role === 'SUPER_ADMIN' ? (requestedBranchId || undefined) : (user.branchId ?? null)

export const getSerialsByProduct = async (productId, branchId, status, user) => {
  const where = { productId }
  const scope = readBranch(user, branchId)
  if (scope !== undefined) where.branchId = scope
  if (status) where.status = status

  return prisma.serialNumber.findMany({
    where,
    include: {
      branch: { select: { id: true, name: true } },
      stockIn: { select: { id: true, date: true, dealer: { select: { name: true } } } },
      stockOut: { select: { id: true, date: true, invoice: { select: { invoiceNumber: true } } } },
    },
    orderBy: { createdAt: 'desc' },
  })
}

export const getAvailableSerials = async (productId, branchId, user) => {
  const effectiveBranchId = user.role !== 'SUPER_ADMIN' ? user.branchId : branchId
  return prisma.serialNumber.findMany({
    where: { productId, branchId: effectiveBranchId, status: 'AVAILABLE' },
    orderBy: { serialNumber: 'asc' },
  })
}

export const markSerialDamaged = async (id, user) => {
  const serial = await prisma.serialNumber.findUnique({ where: { id } })
  if (!serial) throw { statusCode: 404, message: 'Serial number not found.' }
  if (user.role !== 'SUPER_ADMIN' && serial.branchId !== user.branchId) {
    throw { statusCode: 403, message: 'Access denied.' }
  }
  if (serial.status !== 'AVAILABLE') {
    throw { statusCode: 400, message: `Cannot mark as damaged. Current status: ${serial.status}` }
  }

  await prisma.$transaction(async (tx) => {
    // Conditional update: only one of several concurrent / double-clicked requests
    // can move the serial out of AVAILABLE, so stock is deducted exactly once.
    const res = await tx.serialNumber.updateMany({
      where: { id, status: 'AVAILABLE', branchId: serial.branchId },
      data: { status: 'DAMAGED' },
    })
    if (res.count !== 1) {
      throw { statusCode: 409, message: 'This serial number was already marked as damaged or sold.' }
    }
    // Shared race-safe deduction — never drives branch stock negative.
    await decrementBranchStock(tx, { productId: serial.productId, branchId: serial.branchId, quantity: 1, label: serial.serialNumber })
  })
  notifyInventoryChanged({ branchId: serial.branchId, reason: 'serial_damaged' })
}

export const searchSerials = async (query, user) => {
  const where = {
    serialNumber: { contains: query, mode: 'insensitive' },
    ...(user.role !== 'SUPER_ADMIN' && { branchId: user.branchId }),
  }
  return prisma.serialNumber.findMany({
    where,
    include: {
      product: { select: { id: true, name: true, sku: true } },
      branch: { select: { id: true, name: true } },
    },
    take: 30,
  })
}
export const getSerialsByDealer = async (dealerId, productId, requestedBranchId, user) => {
  // Same guard as every /dealers/:id route: 404 if missing, 403 if another branch's dealer.
  await assertDealerAccess(dealerId, user)
  const branchId = readBranch(user, requestedBranchId)

  // Dealer ko jo stockIns diye gaye unke IDs nikalo
  const stockInWhere = { dealerId }
  if (productId) stockInWhere.productId = productId
  if (branchId !== undefined) stockInWhere.branchId = branchId

  const stockIns = await prisma.stockIn.findMany({
    where: stockInWhere,
    select: { id: true },
  })
  const stockInIds = stockIns.map(s => s.id)
  if (!stockInIds.length) return []

  // Sirf TRANSFERRED serials jo abhi dealer ke paas hain (sold nahi hue)
  const serialWhere = { stockInId: { in: stockInIds }, status: 'TRANSFERRED' }
  if (productId) serialWhere.productId = productId
  if (branchId !== undefined) serialWhere.branchId = branchId

  return prisma.serialNumber.findMany({
    where: serialWhere,
    select: { id: true, serialNumber: true, status: true },
    orderBy: { serialNumber: 'asc' },
  })
}