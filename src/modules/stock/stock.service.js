import prisma from '../../config/db.js'
import { sendLowStockNotification } from '../notifications/notifications.service.js'
import {
  decrementBranchStock, incrementBranchStock, recordPurchasePrice, getEffectivePurchasePrice,
  startOfDayFromInput, endOfDayFromInput, lockRow,
  istCalendar, findExistingSerials,
} from '../../utils/stockLedger.js'
import { assertProductWritable } from '../products/products.service.js'
import { notifyInventoryChanged } from '../../sse/sse.manager.js'

// ─── helpers ─────────────────────────────────────────────────────────────────
const checkBranchAccess = (user, branchId) => {
  if (user.role !== 'SUPER_ADMIN' && user.branchId !== branchId) {
    throw { statusCode: 403, message: 'Access denied to this branch.' }
  }
}

const normaliseSerials = (list) => {
  const out = (list || []).map(s => String(s).trim().toUpperCase()).filter(Boolean)
  const dup = out.find((s, i) => out.indexOf(s) !== i)
  if (dup) throw { statusCode: 400, message: `Serial number "${dup}" is entered more than once.` }
  return out
}

const canSeeCost = (user) => user?.role === 'SUPER_ADMIN' || user?.role === 'BRANCH_ADMIN'

// Lock a row and confirm it is unchanged since it was read outside the transaction.
// Otherwise two concurrent edits would both apply the same quantity difference.
async function lockUnchanged(tx, kind, id, readQty, freshQty) {
  if (!(await lockRow(tx, kind, id))) throw { statusCode: 404, message: 'Record not found. It may have been deleted.' }
  if ((await freshQty()) !== readQty) throw { statusCode: 409, message: 'This record was changed by someone else. Reload and try again.' }
}

const parsePositiveInt = (value, label = 'Quantity') => {
  const n = Number(value)
  if (!Number.isInteger(n) || n <= 0) throw { statusCode: 400, message: `${label} must be a positive whole number.` }
  return n
}

const parsePrice = (value, label) => {
  const n = Number(value)
  if (!Number.isFinite(n) || n < 0) throw { statusCode: 400, message: `${label} must be a valid amount.` }
  return n
}

const stockInInclude = {
  product: { select: { id: true, name: true, sku: true, brand: true, hasSerialNumbers: true } },
  branch: { select: { id: true, name: true } },
  dealer: { select: { id: true, name: true } },
  serialNumbers: true,
}

async function maybeNotifyLowStock(product, branchId, userId) {
  const updatedStock = await prisma.productStock.findUnique({
    where: { productId_branchId: { productId: product.id, branchId } },
  })
  if (updatedStock && updatedStock.currentStock <= product.minStockAlert) {
    const branch = await prisma.branch.findUnique({ where: { id: branchId }, select: { name: true } })
    sendLowStockNotification(product, branch?.name, updatedStock.currentStock, userId).catch(console.error)
  }
}

// ─── STOCK IN ─────────────────────────────────────────────────────────────────

// Stock cannot arrive on a date that has not happened yet (a typo like
// 31 Dec instead of 1 Dec would otherwise sit in history as a future entry).
const assertNotFutureDate = (d) => {
  if (Number.isNaN(d.getTime())) throw { statusCode: 400, message: 'Invalid date.' }
  if (d > istCalendar().todayEnd) throw { statusCode: 400, message: 'Stock-in date cannot be in the future.' }
}

export const stockIn = async (data, user) => {
  const { productId, branchId, purchasePrice, mrp, dealerId, sourceNote, referenceNo, date } = data
  checkBranchAccess(user, branchId)

  const quantity = parsePositiveInt(data.quantity)
  const price = parsePrice(purchasePrice, 'Purchase price')
  const serialNumbers = normaliseSerials(data.serialNumbers)

  const product = await prisma.product.findUnique({ where: { id: productId } })
  if (!product) throw { statusCode: 404, message: 'Product not found.' }

  if (product.hasSerialNumbers && serialNumbers.length === 0) {
    throw { statusCode: 400, message: 'Serial numbers are required for this product.' }
  }
  if (serialNumbers.length && serialNumbers.length !== quantity) {
    throw { statusCode: 400, message: `Number of serial numbers (${serialNumbers.length}) must match quantity (${quantity}).` }
  }

  const stockDate = date ? new Date(date) : new Date()
  assertNotFutureDate(stockDate)

  const result = await prisma.$transaction(async (tx) => {
    const stockInRecord = await tx.stockIn.create({
      data: {
        productId, branchId, quantity,
        purchasePrice: price,
        mrp: Number(mrp) || 0,
        dealerId: dealerId || null,
        sourceNote, referenceNo,
        date: stockDate,
        createdBy: user.id,
      },
    })

    if (serialNumbers.length) {
      const existing = await findExistingSerials(tx, serialNumbers)
      if (existing.length > 0) {
        throw { statusCode: 409, message: `Serial number already in the system: ${existing.join(', ')}` }
      }
      await tx.serialNumber.createMany({
        data: serialNumbers.map(sn => ({ serialNumber: sn, productId, branchId, status: 'AVAILABLE', stockInId: stockInRecord.id })),
      })
    }

    await incrementBranchStock(tx, { productId, branchId, quantity })

    // Version the purchase price instead of blindly overwriting it: a back-dated
    // stock-in never replaces a newer price, and past sales keep their snapshot.
    await recordPurchasePrice(tx, {
      productId, branchId, purchasePrice: price, mrp: Number(mrp) || null,
      effectiveFrom: stockDate, source: 'STOCK_IN', stockInId: stockInRecord.id, userId: user.id,
    })

    return stockInRecord
  })

  notifyInventoryChanged({ branchId, reason: 'stock_in' })
  return prisma.stockIn.findUnique({ where: { id: result.id }, include: stockInInclude })
}

// ─── STOCK IN: UPDATE ─────────────────────────────────────────────────────────
// Serial model for an edit:
//   • editable serials  = serials of this record that are still AVAILABLE
//   • fixed units       = quantity − editable serials (already sold, given to a
//                         dealer, returned, or legacy units without a serial)
// For serial-tracked records the quantity is derived: fixed units + the edited
// serial list. Price / date / reference edits never require re-entering serials.

export const updateStockIn = async (id, data, user) => {
  const { purchasePrice, mrp, dealerId, sourceNote, referenceNo, date } = data

  const existing = await prisma.stockIn.findUnique({ where: { id }, include: { serialNumbers: true } })
  if (!existing) throw { statusCode: 404, message: 'Stock-in record not found.' }
  checkBranchAccess(user, existing.branchId)

  if (existing.origin !== 'PURCHASE') {
    throw { statusCode: 400, message: 'This record was created by a dealer transaction. Edit it from the dealer page.' }
  }

  const product = await prisma.product.findUnique({ where: { id: existing.productId } })
  const editable = existing.serialNumbers.filter(s => s.status === 'AVAILABLE')
  const fixedUnits = existing.quantity - editable.length
  const serialsSent = Array.isArray(data.serialNumbers)
  const recordIsSerialised = existing.serialNumbers.length > 0 || (product.hasSerialNumbers && serialsSent && data.serialNumbers.length > 0)

  let newQty
  let newSerials = null
  if (recordIsSerialised) {
    newSerials = serialsSent ? normaliseSerials(data.serialNumbers) : editable.map(s => s.serialNumber)
    newQty = fixedUnits + newSerials.length
    if (data.quantity !== undefined && data.quantity !== null && data.quantity !== '' && Number(data.quantity) !== newQty) {
      throw {
        statusCode: 400,
        message: `Quantity for a serial-tracked record is ${fixedUnits} locked unit(s) + ${newSerials.length} serial(s) = ${newQty}. Add or remove serial numbers to change it.`,
      }
    }
    if (newQty <= 0) throw { statusCode: 400, message: 'A stock-in record must keep at least one unit. Delete it instead.' }
  } else {
    newQty = data.quantity !== undefined && data.quantity !== '' ? parsePositiveInt(data.quantity) : existing.quantity
  }

  const price = purchasePrice !== undefined && purchasePrice !== '' ? parsePrice(purchasePrice, 'Purchase price') : existing.purchasePrice
  const qtyDiff = newQty - existing.quantity
  const newDate = date ? new Date(date) : existing.date
  if (date) assertNotFutureDate(newDate)

  const result = await prisma.$transaction(async (tx) => {
    await lockUnchanged(tx, 'stockIn', id, existing.quantity, async () =>
      (await tx.stockIn.findUnique({ where: { id }, select: { quantity: true } }))?.quantity)
    if (qtyDiff > 0) await incrementBranchStock(tx, { productId: existing.productId, branchId: existing.branchId, quantity: qtyDiff })
    if (qtyDiff < 0) {
      await decrementBranchStock(tx, { productId: existing.productId, branchId: existing.branchId, quantity: -qtyDiff, label: product.name })
        .catch(() => { throw { statusCode: 400, message: `Cannot reduce quantity by ${-qtyDiff}: those units are no longer in branch stock.` } })
    }

    if (newSerials) {
      const keep = new Set(newSerials)
      const editableNames = new Set(editable.map(s => s.serialNumber))
      const toRemove = editable.filter(s => !keep.has(s.serialNumber))
      const toAdd = newSerials.filter(sn => !editableNames.has(sn))

      if (toRemove.length) {
        // Only ever deletes AVAILABLE serials of THIS record.
        const res = await tx.serialNumber.deleteMany({ where: { id: { in: toRemove.map(s => s.id) }, stockInId: id, status: 'AVAILABLE' } })
        if (res.count !== toRemove.length) throw { statusCode: 409, message: 'Some serial numbers were sold meanwhile. Reload and try again.' }
      }
      if (toAdd.length) {
        const dups = await findExistingSerials(tx, toAdd, { exceptIds: toRemove.map(r => r.id) })
        if (dups.length) throw { statusCode: 409, message: `Serial number already in the system: ${dups.join(', ')}` }
        await tx.serialNumber.createMany({
          data: toAdd.map(sn => ({ serialNumber: sn, productId: existing.productId, branchId: existing.branchId, status: 'AVAILABLE', stockInId: id })),
        })
      }
    }

    if (price !== existing.purchasePrice || (mrp !== undefined && Number(mrp) !== existing.mrp)) {
      await recordPurchasePrice(tx, {
        productId: existing.productId, branchId: existing.branchId, purchasePrice: price,
        mrp: mrp !== undefined ? Number(mrp) || null : null,
        effectiveFrom: newDate, source: 'STOCK_IN_EDIT', stockInId: id,
        note: `Stock-in record corrected (was ₹${existing.purchasePrice})`, userId: user.id,
      })
    }

    return tx.stockIn.update({
      where: { id },
      data: {
        quantity: newQty,
        purchasePrice: price,
        ...(mrp !== undefined && { mrp: Number(mrp) || 0 }),
        ...(dealerId !== undefined && { dealerId: dealerId || null }),
        ...(sourceNote !== undefined && { sourceNote }),
        ...(referenceNo !== undefined && { referenceNo }),
        date: newDate,
      },
    })
  })

  notifyInventoryChanged({ branchId: existing.branchId, reason: 'stock_in_updated' })
  return prisma.stockIn.findUnique({ where: { id: result.id }, include: stockInInclude })
}

// ─── STOCK IN: DELETE ─────────────────────────────────────────────────────────

export const deleteStockIn = async (id, user) => {
  const existing = await prisma.stockIn.findUnique({ where: { id }, include: { serialNumbers: true } })
  if (!existing) throw { statusCode: 404, message: 'Stock-in record not found.' }
  checkBranchAccess(user, existing.branchId)

  if (existing.origin !== 'PURCHASE') {
    throw { statusCode: 400, message: 'This record was created by a dealer transaction. Remove it from the dealer page.' }
  }
  const notAvailable = existing.serialNumbers.filter(s => s.status !== 'AVAILABLE')
  if (notAvailable.length) {
    // Deleting would erase serials that appear on invoices — keep history intact.
    throw {
      statusCode: 400,
      message: `Cannot delete: ${notAvailable.length} serial number(s) from this record are already sold/transferred. Use "Remove unsold" instead.`,
    }
  }
  if (existing.serialNumbers.length && existing.serialNumbers.length < existing.quantity) {
    throw { statusCode: 400, message: 'Cannot delete: some units of this record were already given to a dealer or sold. Use "Remove unsold" instead.' }
  }

  await prisma.$transaction(async (tx) => {
    await decrementBranchStock(tx, { productId: existing.productId, branchId: existing.branchId, quantity: existing.quantity, label: 'this product' })
      .catch(() => { throw { statusCode: 400, message: 'Cannot delete: part of this stock has already been sold or moved.' } })
    await tx.serialNumber.deleteMany({ where: { stockInId: id, status: 'AVAILABLE' } })
    await tx.stockIn.delete({ where: { id } })
  })

  notifyInventoryChanged({ branchId: existing.branchId, reason: 'stock_in_deleted' })
  return { message: 'Stock-in record and its serial numbers deleted successfully.' }
}

// ─── STOCK OUT (direct, without invoice) ─────────────────────────────────────

export const stockOut = async (data, user) => {
  const { productId, branchId, sellingPrice, customerName, customerPhone, customerEmail, customerAddress, serialNumberIds, invoiceId, notes, date } = data
  checkBranchAccess(user, branchId)
  const quantity = parsePositiveInt(data.quantity)

  const product = await prisma.product.findUnique({ where: { id: productId } })
  if (!product) throw { statusCode: 404, message: 'Product not found.' }

  if (product.hasSerialNumbers) {
    if (!serialNumberIds?.length) throw { statusCode: 400, message: 'Serial numbers must be selected for this product.' }
    if (serialNumberIds.length !== quantity) throw { statusCode: 400, message: `Select exactly ${quantity} serial number(s).` }
  }
  const saleDate = date ? new Date(date) : new Date()

  // A direct stock-out may only be attached to a normal invoice of the same branch.
  if (invoiceId) {
    const inv = await prisma.invoice.findUnique({ where: { id: invoiceId }, select: { branchId: true, dealerId: true } })
    if (!inv || inv.branchId !== branchId) throw { statusCode: 400, message: 'Invoice not found in this branch.' }
    if (inv.dealerId) throw { statusCode: 400, message: 'Lines cannot be added to a dealer invoice from here. Edit the invoice instead.' }
  }

  const result = await prisma.$transaction(async (tx) => {
    await decrementBranchStock(tx, { productId, branchId, quantity, label: product.name })
    const stockOutRecord = await tx.stockOut.create({
      data: {
        productId, branchId, quantity,
        sellingPrice: Number(sellingPrice),
        customerName, customerPhone, customerEmail, customerAddress,
        invoiceId: invoiceId || null,
        notes,
        date: saleDate,
        createdBy: user.id,
        purchasePrice: await getEffectivePurchasePrice(tx, productId, saleDate, product.purchasePrice),
      },
    })
    if (serialNumberIds?.length) {
      const res = await tx.serialNumber.updateMany({
        where: { id: { in: serialNumberIds }, status: 'AVAILABLE', branchId, productId },
        data: { status: 'SOLD', stockOutId: stockOutRecord.id },
      })
      if (res.count !== serialNumberIds.length) throw { statusCode: 400, message: 'Some serial numbers are not available.' }
    }
    return stockOutRecord
  })

  await maybeNotifyLowStock(product, branchId, user.id)
  notifyInventoryChanged({ branchId, reason: 'stock_out' })

  return prisma.stockOut.findUnique({
    where: { id: result.id },
    include: { product: { select: { id: true, name: true, sku: true, brand: true } }, branch: { select: { id: true, name: true } }, serialNumbers: true, invoice: true },
  })
}

/** Recalculate an invoice's totals from its remaining lines (after a line edit/delete). */
async function recalcInvoiceTotals(tx, invoiceId) {
  const inv = await tx.invoice.findUnique({ where: { id: invoiceId }, include: { stockOuts: true } })
  if (!inv) return
  const subtotal = inv.stockOuts.reduce((s, so) => s + so.sellingPrice * so.quantity, 0)
  const gstAmount = inv.stockOuts.reduce((s, so) => s + so.sellingPrice * so.quantity * ((so.gstRate || 0) / 100), 0)
  await tx.invoice.update({ where: { id: invoiceId }, data: { subtotal, gstAmount, totalAmount: subtotal + gstAmount - (inv.discount || 0) } })
}

async function assertEditableStockOut(existing) {
  if (!existing.invoiceId) return null
  const inv = await prisma.invoice.findUnique({ where: { id: existing.invoiceId }, select: { id: true, dealerId: true, _count: { select: { stockOuts: true } } } })
  if (inv?.dealerId) {
    throw { statusCode: 400, message: 'This line belongs to a dealer invoice. Edit or delete the invoice itself so dealer stock stays correct.' }
  }
  return inv
}

// ─── STOCK OUT: UPDATE ────────────────────────────────────────────────────────

export const updateStockOut = async (id, data, user) => {
  const { sellingPrice, customerName, customerPhone, customerEmail, customerAddress, serialNumberIds, notes, date } = data

  const existing = await prisma.stockOut.findUnique({ where: { id }, include: { serialNumbers: true } })
  if (!existing) throw { statusCode: 404, message: 'Stock-out record not found.' }
  checkBranchAccess(user, existing.branchId)
  if (!existing.productId) throw { statusCode: 400, message: 'Manual invoice lines can only be edited from the invoice.' }
  await assertEditableStockOut(existing)

  const product = await prisma.product.findUnique({ where: { id: existing.productId } })
  const newQty = parsePositiveInt(data.quantity)
  const qtyDiff = newQty - existing.quantity

  if (product.hasSerialNumbers && existing.serialNumbers.length) {
    if (!serialNumberIds?.length) throw { statusCode: 400, message: 'Serial numbers are required.' }
    if (serialNumberIds.length !== newQty) throw { statusCode: 400, message: `Select exactly ${newQty} serial number(s).` }
  }

  const result = await prisma.$transaction(async (tx) => {
    await lockUnchanged(tx, 'stockOut', id, existing.quantity, async () =>
      (await tx.stockOut.findUnique({ where: { id }, select: { quantity: true } }))?.quantity)
    if (existing.serialNumbers.length) {
      await tx.serialNumber.updateMany({ where: { stockOutId: id }, data: { status: 'AVAILABLE', stockOutId: null } })
    }
    if (serialNumberIds?.length) {
      const res = await tx.serialNumber.updateMany({
        where: { id: { in: serialNumberIds }, status: 'AVAILABLE', branchId: existing.branchId, productId: existing.productId },
        data: { status: 'SOLD', stockOutId: id },
      })
      if (res.count !== serialNumberIds.length) throw { statusCode: 400, message: 'Some selected serial numbers are not available.' }
    }

    if (qtyDiff > 0) await decrementBranchStock(tx, { productId: existing.productId, branchId: existing.branchId, quantity: qtyDiff, label: product.name })
    if (qtyDiff < 0) await incrementBranchStock(tx, { productId: existing.productId, branchId: existing.branchId, quantity: -qtyDiff })

    const updated = await tx.stockOut.update({
      where: { id },
      data: {
        quantity: newQty,
        sellingPrice: Number(sellingPrice),
        customerName, customerPhone, customerEmail, customerAddress,
        notes,
        date: date ? new Date(date) : existing.date,
      },
    })
    if (existing.invoiceId) await recalcInvoiceTotals(tx, existing.invoiceId)
    return updated
  })

  await maybeNotifyLowStock(product, existing.branchId, user.id)
  notifyInventoryChanged({ branchId: existing.branchId, reason: 'stock_out_updated' })

  return prisma.stockOut.findUnique({
    where: { id: result.id },
    include: { product: { select: { id: true, name: true, sku: true, brand: true } }, branch: { select: { id: true, name: true } }, serialNumbers: true, invoice: true },
  })
}

// ─── STOCK OUT: DELETE ────────────────────────────────────────────────────────

export const deleteStockOut = async (id, user) => {
  const existing = await prisma.stockOut.findUnique({ where: { id }, include: { serialNumbers: true } })
  if (!existing) throw { statusCode: 404, message: 'Stock-out record not found.' }
  checkBranchAccess(user, existing.branchId)
  const inv = await assertEditableStockOut(existing)
  if (inv && inv._count.stockOuts <= 1) {
    throw { statusCode: 400, message: 'This is the only line on its invoice. Delete the invoice instead.' }
  }

  await prisma.$transaction(async (tx) => {
    if (existing.serialNumbers?.length) {
      await tx.serialNumber.updateMany({ where: { stockOutId: id }, data: { status: 'AVAILABLE', stockOutId: null } })
    }
    if (existing.productId) {
      await incrementBranchStock(tx, { productId: existing.productId, branchId: existing.branchId, quantity: existing.quantity })
    }
    const res = await tx.stockOut.deleteMany({ where: { id } })
    if (res.count !== 1) throw { statusCode: 409, message: 'Record was already deleted.' }
    if (existing.invoiceId) await recalcInvoiceTotals(tx, existing.invoiceId)
  })

  notifyInventoryChanged({ branchId: existing.branchId, reason: 'stock_out_deleted' })
  return { message: 'Stock-out record deleted successfully.' }
}

// ─── GET HISTORY ──────────────────────────────────────────────────────────────

// A purchase stock-in owns the serials created with it, but giving a unit to a
// dealer (or a sales return / dealer-supply edit) re-points the serial's
// stockInId to the dealer record, so the purchase record's "View" lost those
// serials. Serials are created in the same transaction as their stock-in, so a
// serial created within a few seconds after a purchase stock-in of the same
// product, and no longer linked to another purchase record, belongs to it.
// Returned as movedSerialNumbers for display only - nothing is written.
const SERIAL_LINK_WINDOW_MS = 10_000
async function attachMovedPurchaseSerials(items) {
  const serialItems = items.filter(i => i.product?.hasSerialNumbers && i.createdAt)
  if (!serialItems.length) return
  const productIds = [...new Set(serialItems.map(i => i.productId))]
  const times = serialItems.map(i => new Date(i.createdAt).getTime())
  const from = new Date(Math.min(...times) - 1000)
  const to = new Date(Math.max(...times) + SERIAL_LINK_WINDOW_MS)

  const [moved, owners] = await Promise.all([
    prisma.serialNumber.findMany({
      where: {
        productId: { in: productIds },
        createdAt: { gte: from, lte: to },
        OR: [
          { stockInId: null, historicalStockId: null },
          { stockIn: { dealerId: { not: null }, origin: { in: ['DEALER_SUPPLY', 'SALES_RETURN'] } } },
        ],
      },
      select: { id: true, serialNumber: true, status: true, productId: true, createdAt: true },
    }),
    // Every purchase-type stock-in in the window (also those not on this page),
    // so a serial is only ever attributed to the record it was created with.
    prisma.stockIn.findMany({
      where: {
        productId: { in: productIds },
        origin: 'PURCHASE',
        createdAt: { gte: new Date(from.getTime() - SERIAL_LINK_WINDOW_MS), lte: to },
      },
      select: { id: true, productId: true, createdAt: true },
    }),
  ])
  if (!moved.length) return

  const byId = new Map(serialItems.map(i => [i.id, i]))
  for (const s of moved) {
    const t = new Date(s.createdAt).getTime()
    let owner = null
    for (const o of owners) {
      if (o.productId !== s.productId) continue
      const ot = new Date(o.createdAt).getTime()
      if (ot > t + 1000 || t - ot > SERIAL_LINK_WINDOW_MS) continue
      if (!owner || ot > new Date(owner.createdAt).getTime()) owner = o
    }
    const item = owner && byId.get(owner.id)
    if (!item) continue
    if (item.serialNumbers.some(x => x.id === s.id)) continue
    // Kept apart from serialNumbers: the edit form treats those as this record's
    // own editable serials.
    ;(item.movedSerialNumbers ||= []).push({ id: s.id, serialNumber: s.serialNumber, status: s.status })
  }
}

/**
 * Stock In / Out history search: by serial number or by model (product name / SKU).
 * Serials match anywhere in the number (so one half of a pair finds it).
 */
async function historySearchWhere(type, search) {
  const q = String(search ?? '').trim()
  if (!q) return null
  const ci = { contains: q, mode: 'insensitive' }
  const model = [{ product: { name: ci } }, { product: { sku: ci } }]
  if (type === 'in') {
    // Serials made with this purchase but no longer linked to it (moved to a dealer,
    // sold, …) belong to the purchase record created just before them.
    // Same rule as attachMovedPurchaseSerials (the Stock In "View").
    const loose = await prisma.serialNumber.findMany({
      where: {
        serialNumber: ci,
        OR: [
          { stockInId: null, historicalStockId: null },
          { stockIn: { dealerId: { not: null }, origin: { in: ['DEALER_SUPPLY', 'SALES_RETURN'] } } },
        ],
      },
      select: { productId: true, createdAt: true },
      take: 200,
    })
    return {
      OR: [
        ...model,
        { serialNumbers: { some: { serialNumber: ci } } },
        ...loose.map(sn => ({
          productId: sn.productId,
          origin: 'PURCHASE',
          createdAt: { gte: new Date(sn.createdAt.getTime() - SERIAL_LINK_WINDOW_MS), lte: new Date(sn.createdAt.getTime() + 1000) },
        })),
      ],
    }
  }
  // A dealer invoice keeps its serials on the invoice: match the line of that serial's product only.
  const dealerSold = await prisma.serialNumber.findMany({
    where: { serialNumber: ci, dealerInvoiceId: { not: null } },
    select: { dealerInvoiceId: true, productId: true },
    take: 200,
  })
  return {
    OR: [
      ...model,
      { productName: ci },
      { serialNumbers: { some: { serialNumber: ci } } },
      ...dealerSold.map(sn => ({ invoiceId: sn.dealerInvoiceId, productId: sn.productId })),
      { manualSerialNumbers: { hasSome: [...new Set([q, q.toUpperCase()])] } },
    ],
  }
}

export const getStockHistory = async (user, { type, page = 1, limit = 20, branchId, productId, startDate, endDate, paidOnly, search } = {}) => {
  const skip = (page - 1) * limit
  const branchFilter = user.role === 'SUPER_ADMIN' ? (branchId ? { branchId } : {}) : { branchId: user.branchId }
  const dateFilter = {}
  if (startDate || endDate) {
    dateFilter.date = {}
    if (startDate) dateFilter.date.gte = startOfDayFromInput(startDate)
    if (endDate) dateFilter.date.lte = endOfDayFromInput(endDate)
  }

  const searchWhere = await historySearchWhere(type, search)
  const baseWhere = { ...branchFilter, ...(productId && { productId }), ...dateFilter, ...(searchWhere && { AND: [searchWhere] }) }

  if (type === 'in') {
    const where = { ...baseWhere, origin: { not: 'DEALER_SUPPLY' } }
    const [items, total] = await Promise.all([
      prisma.stockIn.findMany({
        where, skip, take: Number(limit),
        include: {
          product: { select: { id: true, name: true, sku: true, brand: true, hasSerialNumbers: true } },
          branch: { select: { id: true, name: true } },
          dealer: { select: { id: true, name: true } },
          serialNumbers: { select: { id: true, serialNumber: true, status: true } },
        },
        orderBy: { date: 'desc' },
      }),
      prisma.stockIn.count({ where }),
    ])
    await attachMovedPurchaseSerials(items)
    return { items, pagination: { total, page: Number(page), limit: Number(limit), pages: Math.ceil(total / limit) } }
  }

  // type === 'out'
  // Sales page passes paidOnly: a DUE invoice has moved stock but is not a sale until paid.
  const where = { ...baseWhere, invoiceId: { not: null }, ...(String(paidOnly) === 'true' && { invoice: { status: 'PAID' } }) }
  const [rawItems, total] = await Promise.all([
    prisma.stockOut.findMany({
      where, skip, take: Number(limit),
      include: {
        product: { select: { id: true, name: true, sku: true, brand: true } },
        branch: { select: { id: true, name: true } },
        invoice: {
          select: {
            id: true,
            invoiceNumber: true,
            status: true,
            dealer: { select: { id: true, name: true, phone: true } },
            dealerSerials: { select: { id: true, serialNumber: true, productId: true } },
          },
        },
        serialNumbers: { select: { id: true, serialNumber: true, status: true } },
      },
      orderBy: { date: 'desc' },
    }),
    prisma.stockOut.count({ where }),
  ])

  const items = rawItems.map(so => {
    let serials = so.serialNumbers || []
    if (so.invoice?.dealer && so.invoice.dealerSerials?.length && serials.length === 0) {
      serials = so.invoice.dealerSerials
        .filter(s => s.productId === so.productId)
        .map(s => ({ id: s.id, serialNumber: s.serialNumber, status: 'SOLD' }))
    }
    // Serials typed by hand on the invoice (dealer past stock / untracked units).
    if (so.manualSerialNumbers?.length) {
      const seen = new Set(serials.map(s => String(s.serialNumber).trim().toUpperCase()))
      const typed = so.manualSerialNumbers
        .filter(sn => sn && !seen.has(String(sn).trim().toUpperCase()))
        .map((sn, i) => ({ id: `manual_${so.id}_${i}`, serialNumber: sn, status: 'SOLD' }))
      serials = [...serials, ...typed]
    }
    const { purchasePrice, ...rest } = so
    return {
      ...rest,
      ...((user.role === 'SUPER_ADMIN' || user.role === 'BRANCH_ADMIN') && { purchasePrice }),
      displayProductName: so.product?.name || so.productName || '-',
      dealer: so.invoice?.dealer || null,
      dealerName: so.invoice?.dealer?.name || null,
      serialNumbers: serials,
    }
  })

  return { items, pagination: { total, page: Number(page), limit: Number(limit), pages: Math.ceil(total / limit) } }
}

// ─── GET CURRENT STOCK ────────────────────────────────────────────────────────

export const getCurrentStock = async (user, { branchId, categoryId, lowStock } = {}) => {
  const branchFilter = user.role === 'SUPER_ADMIN' ? (branchId ? { branchId } : {}) : { branchId: user.branchId }

  const stocks = await prisma.productStock.findMany({
    where: {
      ...branchFilter,
      product: { isActive: true, ...(categoryId && { categoryId }) },
    },
    include: {
      product: { include: { category: { select: { id: true, name: true, color: true } } } },
      branch: { select: { id: true, name: true } },
    },
    orderBy: { product: { name: 'asc' } },
  })

  // Purchase (cost) price is admin-only.
  const filtered = stocks.filter(s => s.product).map(s => {
    if (canSeeCost(user)) return s
    const { purchasePrice, ...product } = s.product
    return { ...s, product }
  })
  return lowStock === 'true'
    ? filtered.filter(s => s.currentStock <= s.product.minStockAlert)
    : filtered
}

// ─── GET PRODUCTS WITH STOCK > 0 (invoice product picker) ────────────────────
// Only active products with available stock in the invoice's branch. Each row
// carries the available quantity so the UI can cap quantities.

export const getProductsWithStock = async (user, { branchId, categoryId, search } = {}) => {
  const branchFilter = user.role === 'SUPER_ADMIN'
    ? (branchId ? { branchId } : {})
    : { branchId: user.branchId }

  const stocks = await prisma.productStock.findMany({
    where: {
      ...branchFilter,
      currentStock: { gt: 0 },
      product: {
        isActive: true,
        ...(categoryId && { categoryId }),
        ...(search && {
          OR: [
            { name: { contains: search, mode: 'insensitive' } },
            { sku: { contains: search, mode: 'insensitive' } },
          ],
        }),
      },
    },
    select: {
      currentStock: true,
      branchId: true,
      product: {
        select: {
          id: true, name: true, sku: true, brand: true, description: true,
          ...((user.role === 'SUPER_ADMIN' || user.role === 'BRANCH_ADMIN') && { purchasePrice: true }),
          sellingPrice: true, mrp: true, hasSerialNumbers: true, minStockAlert: true,
          category: { select: { id: true, name: true, color: true } },
        },
      },
    },
    orderBy: { product: { name: 'asc' } },
    take: 200,
  })

  return stocks
    .filter(s => s.product)
    .map(s => ({ ...s.product, currentStock: s.currentStock, branchId: s.branchId }))
}

// ─── TRANSFER STOCK ───────────────────────────────────────────────────────────

export const transferStock = async (data, user) => {
  const { fromBranchId, toBranchId, items, notes } = data
  if (user.role !== 'SUPER_ADMIN') throw { statusCode: 403, message: 'Only SUPER_ADMIN can transfer stock.' }
  if (!fromBranchId || !toBranchId || fromBranchId === toBranchId) throw { statusCode: 400, message: 'Choose two different branches.' }
  if (!Array.isArray(items) || !items.length) throw { statusCode: 400, message: 'Nothing to transfer.' }

  const transfer = await prisma.$transaction(async (tx) => {
    const transferRecord = await tx.stockTransfer.create({
      data: { fromBranchId, toBranchId, notes, createdBy: user.id, status: 'COMPLETED' },
    })

    for (const item of items) {
      const quantity = parsePositiveInt(item.quantity)
      const product = await tx.product.findUnique({ where: { id: item.productId }, select: { name: true, hasSerialNumbers: true } })
      if (!product) throw { statusCode: 404, message: `Product not found: ${item.productId}` }

      await decrementBranchStock(tx, { productId: item.productId, branchId: fromBranchId, quantity, label: product.name })
      await incrementBranchStock(tx, { productId: item.productId, branchId: toBranchId, quantity })

      // Serial records must move with the units, or the source branch keeps
      // "available" serials it no longer has.
      if (item.serialNumberIds?.length) {
        if (item.serialNumberIds.length !== quantity) throw { statusCode: 400, message: `Select exactly ${quantity} serial(s) for ${product.name}.` }
        const res = await tx.serialNumber.updateMany({
          where: { id: { in: item.serialNumberIds }, productId: item.productId, branchId: fromBranchId, status: 'AVAILABLE' },
          data: { branchId: toBranchId },
        })
        if (res.count !== quantity) throw { statusCode: 400, message: `Some serials of ${product.name} are not available in the source branch.` }
      } else if (product.hasSerialNumbers) {
        const [row, serialised] = await Promise.all([
          tx.productStock.findUnique({ where: { productId_branchId: { productId: item.productId, branchId: fromBranchId } }, select: { currentStock: true } }),
          tx.serialNumber.count({ where: { productId: item.productId, branchId: fromBranchId, status: 'AVAILABLE' } }),
        ])
        // After the decrement, the remaining stock must still cover the serialised units.
        if ((row?.currentStock ?? 0) < serialised) throw { statusCode: 400, message: `Select the serial numbers to transfer for ${product.name}.` }
      }

      await tx.stockTransferItem.create({ data: { transferId: transferRecord.id, productId: item.productId, quantity } })
    }

    return transferRecord
  })

  notifyInventoryChanged({ branchId: fromBranchId, reason: 'transfer' })
  notifyInventoryChanged({ branchId: toBranchId, reason: 'transfer' })
  return transfer
}

// ─── STOCK IN: REMOVE ONLY UNSOLD SERIALS (PARTIAL DELETE) ───────────────────

export const removeUnsoldFromStockIn = async (id, user) => {
  const existing = await prisma.stockIn.findUnique({ where: { id }, include: { serialNumbers: true } })
  if (!existing) throw { statusCode: 404, message: 'Stock-in record not found.' }
  checkBranchAccess(user, existing.branchId)
  // Dealer supply / sales-return records feed the dealer balance; shrinking them
  // here would create phantom dealer stock.
  if (existing.origin !== 'PURCHASE') {
    throw { statusCode: 400, message: 'This record was created by a dealer transaction. Manage it from the dealer page.' }
  }

  const availableSerials = existing.serialNumbers.filter(s => s.status === 'AVAILABLE')
  if (availableSerials.length === 0) throw { statusCode: 400, message: 'No unsold serial numbers to remove.' }

  await prisma.$transaction(async (tx) => {
    const res = await tx.serialNumber.deleteMany({ where: { id: { in: availableSerials.map(s => s.id) }, status: 'AVAILABLE' } })
    if (res.count !== availableSerials.length) throw { statusCode: 409, message: 'Some serials were sold meanwhile. Reload and try again.' }
    await decrementBranchStock(tx, { productId: existing.productId, branchId: existing.branchId, quantity: availableSerials.length, label: 'this product' })
    // Remaining quantity = everything that already left this record (sold, given to a dealer, …).
    await tx.stockIn.update({ where: { id }, data: { quantity: { decrement: availableSerials.length } } })
  })

  notifyInventoryChanged({ branchId: existing.branchId, reason: 'stock_in_updated' })
  return prisma.stockIn.findUnique({ where: { id }, include: stockInInclude })
}

// ─── PURCHASE PRICE HISTORY ───────────────────────────────────────────────────

/** Set a new purchase price effective from a date. Never alters past transactions. */
export const setPurchasePrice = async (data, user) => {
  const { productId, purchasePrice, mrp, effectiveFrom, note, branchId } = data
  const price = parsePrice(purchasePrice, 'Purchase price')
  const product = await prisma.product.findUnique({ where: { id: productId }, select: { id: true } })
  if (!product) throw { statusCode: 404, message: 'Product not found.' }
  if (branchId) checkBranchAccess(user, branchId)
  // Price history is per product (shared by all branches), so it follows the
  // shared-product rule: a branch admin cannot change another branch's cost basis.
  await assertProductWritable(prisma, productId, user)

  const eff = effectiveFrom ? startOfDayFromInput(effectiveFrom) : new Date()
  if (Number.isNaN(eff.getTime())) throw { statusCode: 400, message: 'Invalid effective date.' }

  await prisma.$transaction(async (tx) => {
    await recordPurchasePrice(tx, {
      productId, branchId: branchId || null, purchasePrice: price,
      mrp: mrp !== undefined && mrp !== '' && mrp !== null ? Number(mrp) : null,
      effectiveFrom: eff, source: 'MANUAL_EDIT', note: note || null, userId: user.id,
    })
  })
  return getPriceHistory(productId)
}

export const getPriceHistory = async (productId) => {
  const [product, history] = await Promise.all([
    prisma.product.findUnique({ where: { id: productId }, select: { id: true, name: true, purchasePrice: true, mrp: true } }),
    prisma.productPriceHistory.findMany({ where: { productId }, orderBy: [{ effectiveFrom: 'desc' }, { createdAt: 'desc' }], take: 100 }),
  ])
  if (!product) throw { statusCode: 404, message: 'Product not found.' }
  return { product, history }
}
