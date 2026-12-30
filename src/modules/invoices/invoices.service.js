import ExcelJS from 'exceljs'
import prisma from '../../config/db.js'
import { printSettingsFor } from '../../utils/displaySettings.js'
import { Prisma } from '@prisma/client'
import { generateInvoiceNumber, resetInvoiceCounter } from '../../utils/generateInvoiceNo.js'
import {
  decrementBranchStock, incrementBranchStock, lockKey, lockRow, getEffectivePurchasePrice,
  endOfMonthDate, dateOnly, startOfDayFromInput, endOfDayFromInput, STOCK_OUT_LINE_ORDER,
} from '../../utils/stockLedger.js'
import { getDealerProductBalance } from '../dealers/dealerInventory.js'
import { resolvePlaceOfSupply } from '../../utils/gstStates.js'
import { buildHistoricalCostResolver } from '../../utils/costResolver.js'
import { notifyInventoryChanged } from '../../sse/sse.manager.js'

// ────────────────────────────────────────────────────────────────────────────
// Validation / normalisation shared by create + update
// ────────────────────────────────────────────────────────────────────────────

const assertBranchAccess = (user, branchId) => {
  if (user.role !== 'SUPER_ADMIN' && user.branchId !== branchId) {
    throw { statusCode: 403, message: 'Access denied to this branch.' }
  }
}

async function validateLabel(labelId, branchId) {
  if (!labelId) return
  const label = await prisma.label.findUnique({ where: { id: labelId } })
  if (!label) throw { statusCode: 404, message: 'Label not found.' }
  if (label.branchId && label.branchId !== branchId) {
    throw { statusCode: 400, message: 'Label does not belong to this branch.' }
  }
}

async function validatePaymentMode(branchId, paymentMode) {
  const branchSettings = await prisma.settings.findUnique({ where: { branchId } })
  const customModes = branchSettings?.customPaymentModes ?? []
  if (customModes.length > 0 && !customModes.includes(paymentMode)) {
    throw { statusCode: 400, message: `Payment mode "${paymentMode}" is not configured for this branch.` }
  }
}

/** Resolve invoice date + due date. Default due date = last day of the invoice's month. */
function resolveDates(date, dueDate, fallbackDate) {
  const invoiceDate = date ? new Date(date) : (fallbackDate ? new Date(fallbackDate) : new Date())
  if (Number.isNaN(invoiceDate.getTime())) throw { statusCode: 400, message: 'Invalid invoice date.' }
  const due = dueDate ? dateOnly(dueDate) : endOfMonthDate(invoiceDate)
  if (Number.isNaN(due.getTime())) throw { statusCode: 400, message: 'Invalid due date.' }
  if (due < dateOnly(invoiceDate)) {
    throw { statusCode: 400, message: 'Due date cannot be earlier than the invoice date.' }
  }
  return { invoiceDate, dueDate: due }
}

const normaliseProductName = (s) => String(s ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '')

/** Validate items and compute totals. Products are looked up once (no N+1). */
async function buildProcessedItems(items, { billOfSupply = false } = {}) {
  if (!Array.isArray(items) || items.length === 0) {
    throw { statusCode: 400, message: 'Invoice must have at least one item.' }
  }

  const productIds = [...new Set(items.map(i => i.productId).filter(Boolean))]
  const products = productIds.length
    ? await prisma.product.findMany({ where: { id: { in: productIds } } })
    : []
  const productMap = new Map(products.map(p => [p.id, p]))

  const seenSerials = new Set()
  let subtotal = 0
  let gstAmount = 0
  const processedItems = items.map((item, index) => {
    const quantity = Number(item.quantity)
    const sellingPrice = Number(item.sellingPrice)
    if (!Number.isInteger(quantity) || quantity <= 0) {
      throw { statusCode: 400, message: `Row ${index + 1}: quantity must be a positive whole number.` }
    }
    if (!Number.isFinite(sellingPrice) || sellingPrice < 0) {
      throw { statusCode: 400, message: `Row ${index + 1}: invalid rate.` }
    }
    for (const sid of item.serialNumberIds || []) {
      if (seenSerials.has(sid)) throw { statusCode: 400, message: 'The same serial number is selected on more than one row.' }
      seenSerials.add(sid)
    }

    let product = null
    if (item.productId) {
      product = productMap.get(item.productId)
      if (!product) throw { statusCode: 404, message: `Product not found: ${item.productId}` }
    } else if (!item.productName?.trim()) {
      throw { statusCode: 400, message: `Row ${index + 1}: product name is required.` }
    }

    // A bill of supply carries no GST at all, whatever the product's rate.
    const gstRate = billOfSupply ? 0
      : item.gstRate !== undefined && item.gstRate !== null
        ? Number(item.gstRate)
        : (product ? product.gstRate : 0)
    if (!Number.isFinite(gstRate) || gstRate < 0) throw { statusCode: 400, message: `Row ${index + 1}: invalid GST rate.` }
    const itemTotal = sellingPrice * quantity
    subtotal += itemTotal
    gstAmount += itemTotal * (gstRate / 100)
    return { ...item, quantity, sellingPrice, product, gstRate, lineOrder: index }
  })

  return { processedItems, subtotal, gstAmount }
}

// ── Invoice type and payment status ─────────────────────────────────────────
// PAID  → stock out, counted in revenue/profit (every invoice before this feature).
// DUE   → stock out, NOT counted in revenue until it is marked paid.
// DRAFT → nothing happens to stock; items are kept in draftItems until finalised.
const INVOICE_TYPES = ['TAX_INVOICE', 'BILL_OF_SUPPLY']
const INVOICE_STATUSES = ['PAID', 'DUE', 'DRAFT']
const resolveType = (v, fallback = 'TAX_INVOICE') => {
  if (v === undefined || v === null || v === '') return fallback
  const t = String(v).trim().toUpperCase()
  if (!INVOICE_TYPES.includes(t)) throw { statusCode: 400, message: 'Invoice type must be Tax Invoice or Bill of Supply.' }
  return t
}
const resolveStatus = (v, fallback = 'PAID') => {
  if (v === undefined || v === null || v === '') return fallback
  const st = String(v).trim().toUpperCase()
  if (!INVOICE_STATUSES.includes(st)) throw { statusCode: 400, message: 'Status must be Paid, Due or Draft.' }
  return st
}
const draftNumber = () => `DRAFT-${Date.now().toString(36).toUpperCase()}${Math.random().toString(36).slice(2, 5).toUpperCase()}`

/** Items as saved on a draft (only what is needed to finalise it later). */
const toDraftItems = (items) => items.map(it => ({
  productId: it.productId || null,
  productName: it.productName ?? null,
  description: it.description ?? null,
  mrp: it.mrp ?? null,
  quantity: it.quantity,
  sellingPrice: it.sellingPrice,
  gstRate: it.gstRate ?? null,
  serialNumberIds: Array.isArray(it.serialNumberIds) ? it.serialNumberIds : [],
}))

// ────────────────────────────────────────────────────────────────────────────
// CREATE
// ────────────────────────────────────────────────────────────────────────────

export const createInvoice = async (data, user) => {
  const {
    branchId, customerName, customerPhone, customerEmail,
    customerAddress, customerGST, items, discount = 0, notes, terms, date, dueDate,
    paymentMode = 'Cash',
    dealerId = null,
    labelId = null,
    invoiceNumber: customInvoiceNumber,
    clientRequestId = null,
  } = data

  assertBranchAccess(user, branchId)
  const placeOfSupply = resolvePlaceOfSupply(data.placeOfSupplyCode)
  const invoiceType = resolveType(data.invoiceType)
  const status = resolveStatus(data.status)

  // Idempotency — a retried submit with the same key returns the original invoice
  // instead of creating a second one (and deducting stock twice).
  if (clientRequestId) {
    const existing = await prisma.invoice.findUnique({ where: { clientRequestId }, select: { id: true } })
    if (existing) return getInvoiceById(existing.id, user)
  }

  if (dealerId) {
    const dealer = await prisma.dealer.findUnique({ where: { id: dealerId } })
    if (!dealer) throw { statusCode: 404, message: 'Dealer not found.' }
    // Branch isolation: a dealer invoice must use a dealer of the invoice's branch.
    if (user.role !== 'SUPER_ADMIN' && dealer.branchId && dealer.branchId !== branchId)
      throw { statusCode: 403, message: 'This dealer belongs to a different branch.' }
    if (!dealer.isActive)
      throw { statusCode: 400, message: 'This dealer is deactivated. New invoices cannot be created for it.' }
  }
  await validateLabel(labelId, branchId)
  await validatePaymentMode(branchId, paymentMode)

  const { invoiceDate, dueDate: resolvedDueDate } = resolveDates(date, dueDate)
  const { processedItems, subtotal, gstAmount } = await buildProcessedItems(items, { billOfSupply: invoiceType === 'BILL_OF_SUPPLY' })
  const totalAmount = subtotal + gstAmount - Number(discount)

  if (customInvoiceNumber?.trim()) {
    const dup = await prisma.invoice.findFirst({ where: { invoiceNumber: customInvoiceNumber.trim() } })
    if (dup) throw { statusCode: 400, message: `Invoice number "${customInvoiceNumber}" already exists.` }
  }

  // DRAFT: saved for later — no invoice number used, no stock or serial touched.
  if (status === 'DRAFT') {
    let draft
    try {
      draft = await prisma.invoice.create({
        data: {
          invoiceNumber: draftNumber(), branchId,
          customerName, customerPhone, customerEmail,
          customerAddress, customerGST,
          subtotal, gstAmount,
          discount: Number(discount),
          totalAmount,
          notes, terms,
          paymentMode,
          date: invoiceDate,
          dueDate: resolvedDueDate,
          createdBy: user.id,
          invoiceType, status: 'DRAFT',
          draftItems: { items: toDraftItems(processedItems), invoiceNumber: customInvoiceNumber?.trim() || null },
          ...(clientRequestId && { clientRequestId }),
          ...(dealerId && { dealerId }),
          ...(labelId && { labelId }),
          ...(placeOfSupply?.placeOfSupplyCode && placeOfSupply),
        },
      })
    } catch (err) {
      if (err?.code === 'P2002' && clientRequestId) {
        const existing = await prisma.invoice.findUnique({ where: { clientRequestId }, select: { id: true } })
        if (existing) return getInvoiceById(existing.id, user)
      }
      throw err
    }
    return getInvoiceById(draft.id, user)
  }

  let invoice
  try {
    invoice = await prisma.$transaction(async (tx) => {
      // Counter always advances once so the "next number" preview stays correct.
      // It runs inside the transaction, so a failed invoice does not burn a number.
      const generatedNumber = await generateInvoiceNumber(branchId, tx)
      const invoiceNumber = customInvoiceNumber?.trim() || generatedNumber
      const inv = await tx.invoice.create({
        data: {
          invoiceNumber, branchId,
          customerName, customerPhone, customerEmail,
          customerAddress, customerGST,
          subtotal, gstAmount,
          discount: Number(discount),
          totalAmount,
          notes, terms,
          paymentMode,
          date: invoiceDate,
          dueDate: resolvedDueDate,
          createdBy: user.id,
          ...(clientRequestId && { clientRequestId }),
          ...(dealerId && { dealerId }),
          ...(labelId && { labelId }),
          ...(placeOfSupply?.placeOfSupplyCode && placeOfSupply),
          invoiceType, status,
          paidAt: status === 'PAID' ? new Date() : null,
        },
      })

      await processInvoiceItems(tx, {
        inv, processedItems, dealerId, branchId,
        customerName, customerPhone, customerEmail, customerAddress,
        notes, date: invoiceDate, user,
      })

      return inv
    }, { timeout: 30000, maxWait: 10000 })
  } catch (err) {
    // Two identical submits racing: the loser hits the unique key → return the winner.
    if (err?.code === 'P2002' && clientRequestId && String(err?.meta?.target ?? '').includes('clientRequestId')) {
      const existing = await prisma.invoice.findUnique({ where: { clientRequestId }, select: { id: true } })
      if (existing) return getInvoiceById(existing.id, user)
    }
    throw err
  }

  notifyInventoryChanged({ branchId, dealerId, reason: 'invoice_created' })
  return getInvoiceById(invoice.id, user)
}

// ────────────────────────────────────────────────────────────────────────────
// Shared item-processing logic — used by BOTH createInvoice and updateInvoice.
// Runs inside the invoice transaction, so any failure rolls back the invoice
// and every stock/serial change together.
// ────────────────────────────────────────────────────────────────────────────
async function processInvoiceItems(tx, ctx) {
  const { inv, processedItems, dealerId, branchId, customerName, customerPhone, customerEmail, customerAddress, notes, date, user } = ctx
  const saleDate = date ? new Date(date) : new Date()

  // Dealer inventory is a derived balance (no single row to lock), so serialise
  // all invoice writes for this dealer for the duration of the transaction.
  if (dealerId) await lockKey(tx, `dealer:${dealerId}`)

  let productNames = null // loaded on the first typed (free-text) line
  for (const item of processedItems) {
    const label = item.product?.name || item.productName || 'item'
    const purchasePrice = item.productId
      ? await getEffectivePurchasePrice(tx, item.productId, saleDate, item.product?.purchasePrice ?? null)
      : null

    const baseStockOut = {
      productId: item.productId || null,
      productName: item.productId ? null : item.productName,
      description: item.description || null,
      mrp: item.mrp !== undefined && item.mrp !== null && item.mrp !== '' ? Number(item.mrp) : null,
      branchId,
      quantity: item.quantity,
      sellingPrice: item.sellingPrice,
      gstRate: item.gstRate,
      customerName, customerPhone, customerEmail, customerAddress,
      invoiceId: inv.id,
      notes,
      date: saleDate,
      createdBy: user.id,
      lineOrder: item.lineOrder ?? 0,
      purchasePrice,
    }

    // ── DEALER INVOICE PATH ────────────────────────────────────────────────
    if (dealerId) {
      const allSerialIds = item.serialNumberIds || []

      const transferredIds = []
      const historicalIds  = []
      const manualEntries  = [] // { histId, sn }

      for (const sid of allSerialIds) {
        if (sid.startsWith('hist_')) {
          const parts = sid.split('_')
          manualEntries.push({ histId: parts[1], sn: parts.slice(2).join('_') })
        } else {
          transferredIds.push(sid)
        }
      }

      if (item.productId && allSerialIds.length && allSerialIds.length !== item.quantity) {
        throw { statusCode: 400, message: `"${label}": ${allSerialIds.length} serial(s) selected but quantity is ${item.quantity}.` }
      }

      if (transferredIds.length) {
        const realSerials = await tx.serialNumber.findMany({
          where: { id: { in: transferredIds } },
          select: { id: true, status: true },
        })
        for (const s of realSerials) {
          if (s.status === 'DEALER_HISTORICAL') {
            historicalIds.push(s.id)
            transferredIds.splice(transferredIds.indexOf(s.id), 1)
          }
        }
      }

      // ── 1. TRANSFERRED serials (given to this dealer, not yet billed) ─────
      if (transferredIds.length) {
        const dealerStockIns = await tx.stockIn.findMany({ where: { dealerId }, select: { id: true } })
        const res = await tx.serialNumber.updateMany({
          where: {
            id: { in: transferredIds },
            status: 'TRANSFERRED',
            stockInId: { in: dealerStockIns.map(s => s.id) },
            ...(item.productId && { productId: item.productId }),
            OR: [{ dealerBillingStatus: 'UNBILLED' }, { dealerBillingStatus: null }],
          },
          data: { status: 'SOLD', dealerBillingStatus: 'BILLED', dealerInvoiceId: inv.id },
        })
        if (res.count !== transferredIds.length) {
          throw { statusCode: 400, message: `Some serial numbers for "${label}" are already billed, not with this dealer, or not available.` }
        }
      }

      // ── 2. DEALER_HISTORICAL serials (linked past stock) ──────────────────
      if (historicalIds.length) {
        const historicalSerials = await tx.serialNumber.findMany({
          where: { id: { in: historicalIds }, status: 'DEALER_HISTORICAL', historicalStock: { dealerId } },
          select: { id: true, serialNumber: true, historicalStockId: true },
        })
        const res = await tx.serialNumber.updateMany({
          where: {
            id: { in: historicalIds },
            status: 'DEALER_HISTORICAL',
            historicalStock: { dealerId },
            OR: [{ dealerBillingStatus: 'UNBILLED' }, { dealerBillingStatus: null }],
          },
          data: { status: 'SOLD', dealerBillingStatus: 'BILLED', dealerInvoiceId: inv.id },
        })
        if (res.count !== historicalIds.length || historicalSerials.length !== historicalIds.length) {
          throw { statusCode: 400, message: 'Some historical serial numbers are already billed or not available.' }
        }

        const grouped = {}
        for (const s of historicalSerials) {
          if (!s.historicalStockId) continue
          ;(grouped[s.historicalStockId] ||= []).push(s.serialNumber)
        }
        for (const [histId, sns] of Object.entries(grouped)) {
          await tx.dealerHistoricalStock.update({ where: { id: histId }, data: { usedSerialNumbers: { push: sns } } })
        }
      }

      // ── 3. Manual free-text serials (hist_ prefix) ──────────────────────
      if (manualEntries.length) {
        const groupedManual = {}
        for (const { histId, sn } of manualEntries) (groupedManual[histId] ||= []).push(sn)

        for (const [histId, sns] of Object.entries(groupedManual)) {
          const sourceHist = await tx.dealerHistoricalStock.findFirst({
            where: { id: histId, dealerId },
            select: { id: true, serialNumbers: true, usedSerialNumbers: true },
          })
          if (!sourceHist) throw { statusCode: 400, message: 'Historical record not found.' }
          const usedSet = new Set(sourceHist.usedSerialNumbers || [])
          for (const sn of sns) {
            if (!sourceHist.serialNumbers.includes(sn)) throw { statusCode: 400, message: `Serial ${sn} not found in historical record.` }
            if (usedSet.has(sn)) throw { statusCode: 400, message: `Serial ${sn} already billed/used.` }
          }
          await tx.dealerHistoricalStock.update({ where: { id: histId }, data: { usedSerialNumbers: { push: sns } } })
        }
      }

      // ── 3B. Real product sold without serials — dealer balance check ──────
      if (item.productId && allSerialIds.length === 0) {
        const { balance } = await getDealerProductBalance(tx, dealerId, item.productId)
        // Serial-tracked units the dealer holds must be billed by serial, otherwise
        // the unit stays "unbilled" in the dealer's serial list while the quantity
        // balance already counts it as sold. Only units without a serial record
        // (old / quantity-only stock) may be billed by quantity.
        if (item.product?.hasSerialNumbers) {
          const dealerStockIns = await tx.stockIn.findMany({ where: { dealerId }, select: { id: true } })
          const heldSerials = await tx.serialNumber.count({
            where: {
              productId: item.productId,
              OR: [
                { status: 'TRANSFERRED', stockInId: { in: dealerStockIns.map(s => s.id) } },
                { status: 'DEALER_HISTORICAL', historicalStock: { dealerId } },
              ],
              AND: [{ OR: [{ dealerBillingStatus: 'UNBILLED' }, { dealerBillingStatus: null }] }],
            },
          })
          if (item.quantity > Math.max(0, balance - heldSerials)) {
            throw { statusCode: 400, message: `Select serial numbers for "${label}".` }
          }
        }
        if (item.quantity > balance) {
          throw {
            statusCode: 400,
            message: `Insufficient dealer stock for "${label}". Available: ${Math.max(0, balance)}, requested: ${item.quantity}.`,
          }
        }
      }

      // ── 4. Manual product WITHOUT serials — consume historical quantity ──
      let historicalConsumption = []
      if (!item.productId && allSerialIds.length === 0) {
        const histRecords = await tx.dealerHistoricalStock.findMany({
          where: { dealerId, productId: null, productName: item.productName, type: 'IN' },
          orderBy: { date: 'asc' },
        })
        let remaining = item.quantity
        for (const hist of histRecords) {
          if (remaining <= 0) break
          if (hist.serialNumbers?.length) continue // serial-tracked records are consumed by serial only
          const available = hist.quantity - (hist.usedQuantity || 0)
          if (available <= 0) continue
          const deduct = Math.min(available, remaining)
          await tx.dealerHistoricalStock.update({ where: { id: hist.id }, data: { usedQuantity: { increment: deduct } } })
          historicalConsumption.push({ histId: hist.id, qty: deduct })
          remaining -= deduct
        }
        if (remaining > 0) {
          throw { statusCode: 400, message: `Insufficient dealer stock for "${item.productName}".` }
        }
      }

      await tx.stockOut.create({
        data: {
          ...baseStockOut,
          manualSerialNumbers: manualEntries.map(e => e.sn),
          manualConsumption: manualEntries,
          historicalConsumption,
        },
      })
      // NOTE: branch productStock is NOT decremented here — it was decremented when
      // the stock was given to the dealer (createDealerStockIn).
      continue
    }

    // ── NORMAL INVOICE PATH (branch stock) ─────────────────────────────────
    if (!item.productId) {
      // Free-text service/manual line — no stock involved. A typed line carrying
      // the exact name of a stocked product would sell it without deducting its
      // stock or serial number, so such a line must be picked from the list.
      productNames ??= new Map((await tx.product.findMany({ where: { isActive: true }, select: { name: true } }))
        .map(p => [normaliseProductName(p.name), p.name]))
      const clash = productNames.get(normaliseProductName(item.productName))
      if (clash) {
        throw { statusCode: 400, message: `"${item.productName}" is a product in your stock list. Select "${clash}" from the product list (do not type it) so its stock and serial number are deducted.` }
      }
      await tx.stockOut.create({ data: baseStockOut })
      continue
    }

    const serialIds = item.serialNumberIds || []
    if (serialIds.length) {
      if (serialIds.length !== item.quantity) {
        throw { statusCode: 400, message: `"${label}": ${serialIds.length} serial(s) selected but quantity is ${item.quantity}.` }
      }
    } else if (item.product?.hasSerialNumbers) {
      // Selling without serials is only allowed for units that have no serial
      // record (legacy / bulk-uploaded stock).
      const [stockRow, serialisedAvailable] = await Promise.all([
        tx.productStock.findUnique({ where: { productId_branchId: { productId: item.productId, branchId } }, select: { currentStock: true } }),
        tx.serialNumber.count({ where: { productId: item.productId, branchId, status: 'AVAILABLE' } }),
      ])
      const unserialised = Math.max(0, (stockRow?.currentStock ?? 0) - serialisedAvailable)
      if (item.quantity > unserialised) {
        throw { statusCode: 400, message: `Select serial numbers for "${label}".` }
      }
    }

    // Atomic, race-safe deduction — rejects if stock is insufficient.
    await decrementBranchStock(tx, { productId: item.productId, branchId, quantity: item.quantity, label })

    const stockOut = await tx.stockOut.create({ data: baseStockOut })

    if (serialIds.length) {
      const res = await tx.serialNumber.updateMany({
        where: { id: { in: serialIds }, status: 'AVAILABLE', branchId, productId: item.productId },
        data: { status: 'SOLD', stockOutId: stockOut.id },
      })
      if (res.count !== serialIds.length) {
        throw { statusCode: 400, message: `Some serial numbers for "${label}" are already sold or not in this branch.` }
      }
    }
  }
}

// ────────────────────────────────────────────────────────────────────────────
// Reverses everything an invoice's items did — exact inverse of
// processInvoiceItems. Used by update (before re-applying) and delete.
// ────────────────────────────────────────────────────────────────────────────
async function reverseInvoiceItems(tx, existing) {
  const isDealerInvoice = !!existing.dealerId

  if (isDealerInvoice) {
    await lockKey(tx, `dealer:${existing.dealerId}`)

    const dealerSerials = await tx.serialNumber.findMany({
      where: { dealerInvoiceId: existing.id },
      select: { id: true, serialNumber: true, historicalStockId: true },
    })
    const transferredOrigin = dealerSerials.filter(s => !s.historicalStockId)
    const historicalOrigin  = dealerSerials.filter(s => !!s.historicalStockId)

    if (transferredOrigin.length) {
      await tx.serialNumber.updateMany({
        where: { id: { in: transferredOrigin.map(s => s.id) } },
        data: { status: 'TRANSFERRED', dealerBillingStatus: 'UNBILLED', dealerInvoiceId: null },
      })
    }

    const removeUsedSerials = async (histId, sns) => {
      const hist = await tx.dealerHistoricalStock.findUnique({ where: { id: histId }, select: { usedSerialNumbers: true } })
      if (!hist) return
      const remaining = (hist.usedSerialNumbers || []).filter(sn => !sns.includes(sn))
      await tx.dealerHistoricalStock.update({ where: { id: histId }, data: { usedSerialNumbers: { set: remaining } } })
    }

    if (historicalOrigin.length) {
      await tx.serialNumber.updateMany({
        where: { id: { in: historicalOrigin.map(s => s.id) } },
        data: { status: 'DEALER_HISTORICAL', dealerBillingStatus: 'UNBILLED', dealerInvoiceId: null },
      })
      const grouped = {}
      for (const s of historicalOrigin) (grouped[s.historicalStockId] ||= []).push(s.serialNumber)
      for (const [histId, sns] of Object.entries(grouped)) await removeUsedSerials(histId, sns)
    }

    const stockOuts = await tx.stockOut.findMany({
      where: { invoiceId: existing.id },
      select: { id: true, manualConsumption: true, historicalConsumption: true },
    })
    for (const so of stockOuts) {
      const manual = Array.isArray(so.manualConsumption) ? so.manualConsumption : []
      const grouped = {}
      for (const { histId, sn } of manual) (grouped[histId] ||= []).push(sn)
      for (const [histId, sns] of Object.entries(grouped)) await removeUsedSerials(histId, sns)

      const hist = Array.isArray(so.historicalConsumption) ? so.historicalConsumption : []
      for (const { histId, qty } of hist) {
        await tx.dealerHistoricalStock.updateMany({ where: { id: histId }, data: { usedQuantity: { decrement: qty } } })
      }
    }
  } else {
    for (const stockOut of existing.stockOuts) {
      if (stockOut.serialNumbers.length > 0) {
        await tx.serialNumber.updateMany({
          where: { stockOutId: stockOut.id },
          data: { status: 'AVAILABLE', stockOutId: null },
        })
      }
      if (stockOut.productId) {
        await incrementBranchStock(tx, { productId: stockOut.productId, branchId: existing.branchId, quantity: stockOut.quantity })
      }
    }
  }

  await tx.stockOut.deleteMany({ where: { invoiceId: existing.id } })
}

/**
 * Lock the invoice row and re-read it inside the transaction. Reversal must use
 * this fresh copy: with a copy read before the transaction, two concurrent edits
 * would both reverse the same original lines and restore stock twice.
 */
async function lockAndLoadInvoice(tx, id) {
  if (!(await lockRow(tx, 'invoice', id))) return null
  return tx.invoice.findUnique({ where: { id }, include: { stockOuts: { include: { serialNumbers: true } } } })
}

// ────────────────────────────────────────────────────────────────────────────
// READ
// ────────────────────────────────────────────────────────────────────────────

/**
 * A draft has no stock-out rows yet. For viewing, printing and editing it is
 * shown with lines built from its saved items, in the same shape as real lines
 * (serials of a normal invoice on the line, of a dealer invoice in dealerSerials).
 */
async function withDraftLines(invoices) {
  const drafts = invoices.filter(i => i.status === 'DRAFT')
  if (!drafts.length) return invoices
  const all = drafts.flatMap(d => d.draftItems?.items ?? [])
  const productIds = [...new Set(all.map(i => i.productId).filter(Boolean))]
  const serialIds = [...new Set(all.flatMap(i => i.serialNumberIds ?? []).filter(id => !String(id).startsWith('hist_')))]
  const [products, serials] = await Promise.all([
    productIds.length ? prisma.product.findMany({ where: { id: { in: productIds } }, include: { category: true } }) : [],
    serialIds.length ? prisma.serialNumber.findMany({ where: { id: { in: serialIds } }, select: { id: true, serialNumber: true, productId: true, historicalStockId: true } }) : [],
  ])
  const productById = new Map(products.map(p => [p.id, p]))
  const serialById = new Map(serials.map(sn => [sn.id, sn]))
  for (const d of drafts) {
    const items = d.draftItems?.items ?? []
    const dealerSerials = []
    d.stockOuts = items.map((it, i) => {
      const ids = it.serialNumberIds ?? []
      const real = ids.map(id => serialById.get(id)).filter(Boolean)
      if (d.dealerId) dealerSerials.push(...real)
      return {
        id: `draft-${i}`,
        invoiceId: d.id,
        productId: it.productId,
        product: it.productId ? (productById.get(it.productId) ?? null) : null,
        productName: it.productName,
        description: it.description,
        mrp: it.mrp,
        quantity: it.quantity,
        sellingPrice: it.sellingPrice,
        gstRate: it.gstRate ?? 0,
        lineOrder: i,
        serialNumbers: d.dealerId ? [] : real.map(sn => ({ id: sn.id, serialNumber: sn.serialNumber })),
        // typed-in dealer lines pick past-stock serials as "hist_<recordId>_<serial>"
        manualConsumption: ids.filter(id => String(id).startsWith('hist_')).map(id => {
          const rest = String(id).slice(5)
          const cut = rest.indexOf('_')
          return { histId: rest.slice(0, cut), sn: rest.slice(cut + 1) }
        }),
      }
    })
    if (d.dealerId) d.dealerSerials = dealerSerials
  }
  return invoices
}

export const getInvoiceById = async (id, user) => {
  const invoice = await prisma.invoice.findUnique({
    where: { id },
    include: {
      stockOuts: {
        orderBy: STOCK_OUT_LINE_ORDER,
        include: {
          product: { include: { category: true } },
          serialNumbers: { select: { id: true, serialNumber: true } },
        },
      },
      dealer: {
        select: { id: true, name: true, phone: true, email: true, address: true, city: true, state: true, gstNumber: true },
      },
      dealerSerials: {
        select: { id: true, serialNumber: true, productId: true, historicalStockId: true },
      },
      label: { select: { id: true, name: true, color: true } },
    },
  })
  if (!invoice) throw { statusCode: 404, message: 'Invoice not found.' }
  assertBranchAccess(user, invoice.branchId)
  if (invoice.status === 'DRAFT') await withDraftLines([invoice])

  const branch = await prisma.branch.findUnique({
    where: { id: invoice.branchId },
    include: { settings: true },
  })
  // Print format = the invoice branch's settings (main branch's if never filled in).
  if (branch) branch.settings = await printSettingsFor(branch.id, branch.settings)

  return stripCostForUser({ ...invoice, branch }, user)
}

/** Purchase (cost) prices are visible to admins only. */
const canSeeCost = (user) => user.role === 'SUPER_ADMIN' || user.role === 'BRANCH_ADMIN'
function stripCostForUser(invoice, user) {
  if (canSeeCost(user)) return invoice
  return {
    ...invoice,
    stockOuts: invoice.stockOuts.map(({ purchasePrice, product, ...so }) => ({
      ...so,
      product: product ? (({ purchasePrice: _pp, ...p }) => p)(product) : product,
    })),
  }
}

function buildInvoiceWhere(user, { branchId, startDate, endDate, search, dealerId, labelId, status, invoiceType } = {}) {
  const where = {}
  if (user.role !== 'SUPER_ADMIN') where.branchId = user.branchId
  else if (branchId) where.branchId = branchId

  if (dealerId) where.dealerId = dealerId
  if (labelId) where.labelId = labelId
  if (status && INVOICE_STATUSES.includes(String(status).toUpperCase())) where.status = String(status).toUpperCase()
  if (invoiceType && INVOICE_TYPES.includes(String(invoiceType).toUpperCase())) where.invoiceType = String(invoiceType).toUpperCase()

  if (search) where.OR = [
    { invoiceNumber: { contains: search, mode: 'insensitive' } },
    { customerName: { contains: search, mode: 'insensitive' } },
    { customerPhone: { contains: search } },
  ]
  if (startDate || endDate) {
    where.date = {}
    if (startDate) where.date.gte = startOfDayFromInput(startDate)
    if (endDate) where.date.lte = endOfDayFromInput(endDate)
  }
  return where
}

export const getAllInvoices = async (user, { page = 1, limit = 20, ...filters } = {}) => {
  const skip = (page - 1) * limit
  const where = buildInvoiceWhere(user, filters)

  const [invoices, total] = await Promise.all([
    prisma.invoice.findMany({
      where, skip, take: Number(limit),
      include: {
        stockOuts: {
          orderBy: STOCK_OUT_LINE_ORDER,
          select: {
            id: true, quantity: true, productName: true, description: true, mrp: true,
            sellingPrice: true, product: { select: { name: true } },
          },
        },
        dealer: { select: { id: true, name: true } },
        label: { select: { id: true, name: true, color: true } },
      },
      orderBy: { date: 'desc' },
    }),
    prisma.invoice.count({ where }),
  ])

  await withDraftLines(invoices)
  return { invoices, pagination: { total, page: Number(page), limit: Number(limit), pages: Math.ceil(total / limit) } }
}

// ────────────────────────────────────────────────────────────────────────────
// UPDATE
// ────────────────────────────────────────────────────────────────────────────

export const updateInvoice = async (id, data, user) => {
  const existing = await prisma.invoice.findUnique({
    where: { id },
    include: { stockOuts: { include: { serialNumbers: true } } },
  })
  if (!existing) throw { statusCode: 404, message: 'Invoice not found.' }
  assertBranchAccess(user, existing.branchId)

  const invoiceType = resolveType(data.invoiceType, existing.invoiceType)
  const newStatus = resolveStatus(data.status, existing.status)
  if (existing.status === 'DRAFT') return updateDraft(existing, data, user, { invoiceType, newStatus })
  if (newStatus === 'DRAFT') {
    throw { statusCode: 400, message: 'A saved invoice cannot go back to draft (its stock is already out). Delete it instead.' }
  }

  const {
    customerName, customerPhone, customerEmail,
    customerAddress, customerGST, items, discount = 0,
    notes, terms, date, dueDate, paymentMode = 'Cash',
    invoiceNumber: newInvoiceNumber,
  } = data

  const branchId = existing.branchId
  const placeOfSupply = resolvePlaceOfSupply(data.placeOfSupplyCode)
  const dealerId = data.dealerId !== undefined ? (data.dealerId || null) : (existing.dealerId || null)
  const labelId  = data.labelId !== undefined ? (data.labelId || null) : (existing.labelId || null)

  await validateLabel(labelId, branchId)
  // A normal invoice sells from branch stock, a dealer invoice from the dealer's
  // stock. Converting one into the other on edit would put the units back into
  // branch stock (or take them out twice), so it is not allowed.
  if (!!existing.dealerId !== !!dealerId) {
    throw {
      statusCode: 400,
      message: existing.dealerId
        ? 'A dealer invoice cannot be changed into a normal invoice. Delete it and create a new one.'
        : 'A normal invoice cannot be changed into a dealer invoice. Delete it and create a new one.',
    }
  }
  if (dealerId) {
    const dealer = await prisma.dealer.findUnique({ where: { id: dealerId } })
    if (!dealer) throw { statusCode: 404, message: 'Dealer not found.' }
    // Branch isolation: a dealer invoice must use a dealer of the invoice's branch.
    if (user.role !== 'SUPER_ADMIN' && dealer.branchId && dealer.branchId !== branchId)
      throw { statusCode: 403, message: 'This dealer belongs to a different branch.' }
  }
  await validatePaymentMode(branchId, paymentMode)

  let invoiceNumberToSave = existing.invoiceNumber
  if (newInvoiceNumber?.trim() && newInvoiceNumber.trim() !== existing.invoiceNumber) {
    const dup = await prisma.invoice.findFirst({ where: { invoiceNumber: newInvoiceNumber.trim(), NOT: { id } } })
    if (dup) throw { statusCode: 400, message: `Invoice number "${newInvoiceNumber}" already exists.` }
    invoiceNumberToSave = newInvoiceNumber.trim()
  }

  // Keep an existing due date unless a new one is sent; old invoices without a
  // due date get the default only if the caller sends nothing and we must validate.
  const { invoiceDate, dueDate: resolvedDueDate } = resolveDates(
    date, dueDate ?? (existing.dueDate ? existing.dueDate.toISOString() : null), existing.date,
  )
  const { processedItems, subtotal, gstAmount } = await buildProcessedItems(items, { billOfSupply: invoiceType === 'BILL_OF_SUPPLY' })
  const totalAmount = subtotal + gstAmount - Number(discount)

  await prisma.$transaction(async (tx) => {
    // STEP 1: undo whatever the old items did (stock/serials/historical qty),
    // from a locked, fresh copy of the invoice.
    const current = await lockAndLoadInvoice(tx, id)
    if (!current) throw { statusCode: 404, message: 'Invoice not found.' }
    await reverseInvoiceItems(tx, current)

    // STEP 2: update the invoice row
    await tx.invoice.update({
      where: { id },
      data: {
        invoiceNumber: invoiceNumberToSave,
        customerName, customerPhone, customerEmail,
        customerAddress,
        customerGST: customerGST || null,
        subtotal, gstAmount,
        discount: Number(discount),
        totalAmount,
        notes: notes || null,
        terms: terms || null,
        paymentMode,
        date: invoiceDate,
        dueDate: resolvedDueDate,
        dealerId,
        labelId,
        ...(placeOfSupply || {}),
        invoiceType,
        status: newStatus,
        ...(newStatus !== existing.status && { paidAt: newStatus === 'PAID' ? new Date() : null }),
      },
    })

    // STEP 3: re-apply new items with full create-parity logic
    await processInvoiceItems(tx, {
      inv: { id },
      processedItems,
      dealerId,
      branchId,
      customerName, customerPhone, customerEmail, customerAddress,
      notes: notes || null,
      date: invoiceDate,
      user,
    })
  }, { timeout: 30000, maxWait: 10000 })

  notifyInventoryChanged({ branchId, dealerId: dealerId || existing.dealerId, reason: 'invoice_updated' })
  if (existing.dealerId && existing.dealerId !== dealerId) {
    notifyInventoryChanged({ branchId, dealerId: existing.dealerId, reason: 'invoice_updated' })
  }
  return getInvoiceById(id, user)
}

// ────────────────────────────────────────────────────────────────────────────
// DRAFTS AND PAYMENT STATUS
// ────────────────────────────────────────────────────────────────────────────

/** Edit a draft: only the saved row changes (no stock). Finalises it if a non-draft status is sent. */
async function updateDraft(existing, data, user, { invoiceType, newStatus }) {
  const {
    customerName, customerPhone, customerEmail,
    customerAddress, customerGST, items, discount = 0,
    notes, terms, date, dueDate, paymentMode = 'Cash',
  } = data
  const branchId = existing.branchId
  const placeOfSupply = resolvePlaceOfSupply(data.placeOfSupplyCode)
  const dealerId = data.dealerId !== undefined ? (data.dealerId || null) : (existing.dealerId || null)
  const labelId  = data.labelId !== undefined ? (data.labelId || null) : (existing.labelId || null)
  await validateLabel(labelId, branchId)
  if (dealerId) {
    const dealer = await prisma.dealer.findUnique({ where: { id: dealerId } })
    if (!dealer) throw { statusCode: 404, message: 'Dealer not found.' }
    if (user.role !== 'SUPER_ADMIN' && dealer.branchId && dealer.branchId !== branchId)
      throw { statusCode: 403, message: 'This dealer belongs to a different branch.' }
  }
  await validatePaymentMode(branchId, paymentMode)
  // The temporary DRAFT-… number is not a real invoice number.
  const wanted = String(data.invoiceNumber ?? '').trim()
  const customNumber = wanted && !wanted.startsWith('DRAFT-') ? wanted : (data.invoiceNumber === undefined ? existing.draftItems?.invoiceNumber ?? null : null)
  if (customNumber) {
    const dup = await prisma.invoice.findFirst({ where: { invoiceNumber: customNumber, NOT: { id: existing.id } } })
    if (dup) throw { statusCode: 400, message: `Invoice number "${customNumber}" already exists.` }
  }
  const { invoiceDate, dueDate: resolvedDueDate } = resolveDates(
    date, dueDate ?? (existing.dueDate ? existing.dueDate.toISOString() : null), existing.date,
  )
  const { processedItems, subtotal, gstAmount } = await buildProcessedItems(items, { billOfSupply: invoiceType === 'BILL_OF_SUPPLY' })
  const res = await prisma.invoice.updateMany({
    where: { id: existing.id, status: 'DRAFT' },
    data: {
      customerName, customerPhone, customerEmail, customerAddress,
      customerGST: customerGST || null,
      subtotal, gstAmount,
      discount: Number(discount),
      totalAmount: subtotal + gstAmount - Number(discount),
      notes: notes || null,
      terms: terms || null,
      paymentMode,
      date: invoiceDate,
      dueDate: resolvedDueDate,
      dealerId, labelId,
      ...(placeOfSupply || {}),
      invoiceType,
      draftItems: { items: toDraftItems(processedItems), invoiceNumber: customNumber },
    },
  })
  if (res.count !== 1) throw { statusCode: 409, message: 'This draft was finalised meanwhile. Reload and try again.' }
  if (newStatus !== 'DRAFT') return finalizeDraft(existing.id, newStatus, user)
  return getInvoiceById(existing.id, user)
}

/** Turn a draft into a real invoice (DUE or PAID): number, stock and serials happen now. */
async function finalizeDraft(id, newStatus, user) {
  const inv = await prisma.invoice.findUnique({ where: { id } })
  if (!inv) throw { statusCode: 404, message: 'Invoice not found.' }
  assertBranchAccess(user, inv.branchId)
  if (inv.status !== 'DRAFT') throw { statusCode: 409, message: 'This invoice is not a draft any more.' }
  const saved = inv.draftItems ?? {}
  const { processedItems } = await buildProcessedItems(saved.items ?? [], { billOfSupply: inv.invoiceType === 'BILL_OF_SUPPLY' })
  if (inv.dealerId) {
    const dealer = await prisma.dealer.findUnique({ where: { id: inv.dealerId } })
    if (!dealer?.isActive) throw { statusCode: 400, message: 'This dealer is deactivated. The draft cannot be finalised.' }
  }
  if (saved.invoiceNumber) {
    const dup = await prisma.invoice.findFirst({ where: { invoiceNumber: saved.invoiceNumber, NOT: { id } } })
    if (dup) throw { statusCode: 400, message: `Invoice number "${saved.invoiceNumber}" already exists.` }
  }
  await prisma.$transaction(async (tx) => {
    const current = await lockAndLoadInvoice(tx, id)
    if (!current || current.status !== 'DRAFT') throw { statusCode: 409, message: 'This draft was finalised meanwhile.' }
    const generatedNumber = await generateInvoiceNumber(inv.branchId, tx)
    await tx.invoice.update({
      where: { id },
      data: {
        invoiceNumber: saved.invoiceNumber || generatedNumber,
        status: newStatus,
        paidAt: newStatus === 'PAID' ? new Date() : null,
        draftItems: Prisma.DbNull,
      },
    })
    await processInvoiceItems(tx, {
      inv: { id }, processedItems, dealerId: inv.dealerId, branchId: inv.branchId,
      customerName: inv.customerName, customerPhone: inv.customerPhone,
      customerEmail: inv.customerEmail, customerAddress: inv.customerAddress,
      notes: inv.notes, date: inv.date, user,
    })
  }, { timeout: 30000, maxWait: 10000 })
  notifyInventoryChanged({ branchId: inv.branchId, dealerId: inv.dealerId, reason: 'invoice_created' })
  return getInvoiceById(id, user)
}

/**
 * Change only the payment status:
 *   DRAFT → DUE / PAID  finalises the draft (stock goes out now)
 *   DUE   → PAID        payment received: from now on it counts in revenue
 *   PAID  → DUE         admins only (to correct a mistake)
 * A saved invoice never goes back to DRAFT.
 */
export const setInvoiceStatus = async (id, status, user) => {
  const newStatus = resolveStatus(status, null)
  if (!newStatus) throw { statusCode: 400, message: 'Status is required.' }
  const inv = await prisma.invoice.findUnique({ where: { id }, select: { id: true, branchId: true, status: true } })
  if (!inv) throw { statusCode: 404, message: 'Invoice not found.' }
  assertBranchAccess(user, inv.branchId)
  if (inv.status === 'DRAFT') {
    if (newStatus === 'DRAFT') return getInvoiceById(id, user)
    return finalizeDraft(id, newStatus, user)
  }
  if (newStatus === 'DRAFT') throw { statusCode: 400, message: 'A saved invoice cannot go back to draft (its stock is already out). Delete it instead.' }
  if (newStatus === inv.status) return getInvoiceById(id, user)
  if (newStatus === 'DUE' && !canSeeCost(user)) throw { statusCode: 403, message: 'Only an admin can change a paid invoice back to due.' }
  const res = await prisma.invoice.updateMany({
    where: { id, status: inv.status },
    data: { status: newStatus, paidAt: newStatus === 'PAID' ? new Date() : null },
  })
  if (res.count !== 1) throw { statusCode: 409, message: 'The invoice changed meanwhile. Reload and try again.' }
  notifyInventoryChanged({ branchId: inv.branchId, reason: 'invoice_updated' })
  return getInvoiceById(id, user)
}

// ────────────────────────────────────────────────────────────────────────────
// DELETE (= cancellation: reverses the stock effect exactly once)
// ────────────────────────────────────────────────────────────────────────────

export const deleteInvoice = async (id, user) => {
  const existing = await prisma.invoice.findUnique({
    where: { id },
    include: { stockOuts: { include: { serialNumbers: true } } },
  })
  if (!existing) throw { statusCode: 404, message: 'Invoice not found.' }
  assertBranchAccess(user, existing.branchId)

  await prisma.$transaction(async (tx) => {
    // Lock + fresh read: a concurrent edit or delete is serialised behind us.
    const current = await lockAndLoadInvoice(tx, id)
    if (!current) throw { statusCode: 409, message: 'Invoice was already deleted.' }
    // Audit trail — the invoice row is removed, so keep a full snapshot.
    await tx.activityLog.create({
      data: {
        userId: user.id,
        branchId: current.branchId,
        action: 'INVOICE_DELETED',
        module: 'INVOICES',
        details: JSON.parse(JSON.stringify(current)),
      },
    })
    await reverseInvoiceItems(tx, current)
    // deleteMany + count check: if two delete requests race, only one reverses stock.
    const res = await tx.invoice.deleteMany({ where: { id } })
    if (res.count !== 1) throw { statusCode: 409, message: 'Invoice was already deleted.' }
  }, { timeout: 30000, maxWait: 10000 })

  notifyInventoryChanged({ branchId: existing.branchId, dealerId: existing.dealerId, reason: 'invoice_deleted' })
  return { message: 'Invoice deleted successfully.' }
}

export const resetCounter = async (branchId, user) => {
  if (user.role !== 'SUPER_ADMIN' && user.branchId !== branchId) {
    throw { statusCode: 403, message: 'Access denied.' }
  }
  return resetInvoiceCounter(branchId)
}

export const bulkAssignLabel = async (invoiceIds, labelId, user) => {
  if (!Array.isArray(invoiceIds) || invoiceIds.length === 0) {
    throw { statusCode: 400, message: 'No invoices selected.' }
  }

  const invoices = await prisma.invoice.findMany({
    where: { id: { in: invoiceIds } },
    select: { id: true, branchId: true },
  })
  if (invoices.length !== invoiceIds.length) {
    throw { statusCode: 404, message: 'Some invoices not found.' }
  }
  if (user.role !== 'SUPER_ADMIN') {
    const unauthorized = invoices.some(inv => inv.branchId !== user.branchId)
    if (unauthorized) throw { statusCode: 403, message: 'Access denied to some invoices.' }
  }

  if (labelId) {
    const label = await prisma.label.findUnique({ where: { id: labelId } })
    if (!label) throw { statusCode: 404, message: 'Label not found.' }
    if (label.branchId) {
      const mismatched = invoices.some(inv => inv.branchId !== label.branchId)
      if (mismatched) throw { statusCode: 400, message: 'Label does not belong to one or more invoice branches.' }
    }
  }

  await prisma.invoice.updateMany({
    where: { id: { in: invoiceIds } },
    data: { labelId: labelId || null },
  })

  return {
    message: labelId ? 'Label assigned successfully.' : 'Label removed successfully.',
    count: invoiceIds.length,
  }
}

// ────────────────────────────────────────────────────────────────────────────
// EXCEL EXPORT — same filters + branch scoping as the invoice list
// ────────────────────────────────────────────────────────────────────────────

const EXPORT_MAX_INVOICES = 20000

export const exportInvoicesExcel = async (user, filters = {}) => {
  const where = buildInvoiceWhere(user, filters)
  const showCost = canSeeCost(user)

  const invoices = await prisma.invoice.findMany({
    where,
    take: EXPORT_MAX_INVOICES,
    orderBy: { date: 'desc' },
    include: {
      stockOuts: {
        orderBy: STOCK_OUT_LINE_ORDER,
        select: {
          productId: true, productName: true, description: true, quantity: true, mrp: true,
          sellingPrice: true, gstRate: true, purchasePrice: true,
          product: { select: { name: true, sku: true } },
        },
      },
      dealer: { select: { name: true } },
      label: { select: { name: true } },
    },
  })
  const branchIds = [...new Set(invoices.map(i => i.branchId))]
  const branches = await prisma.branch.findMany({ where: { id: { in: branchIds } }, select: { id: true, name: true } })
  const branchName = new Map(branches.map(b => [b.id, b.name]))

  const allLines = invoices.flatMap(inv => inv.stockOuts)
  const resolveCost = showCost ? await buildHistoricalCostResolver(prisma, allLines) : () => null

  const wb = new ExcelJS.Workbook()
  wb.creator = 'Inventory Management System'
  wb.created = new Date()
  const TYPE_LABEL = { TAX_INVOICE: 'Tax Invoice', BILL_OF_SUPPLY: 'Bill of Supply' }
  const STATUS_LABEL = { PAID: 'Paid', DUE: 'Due', DRAFT: 'Draft' }
  const money = '#,##0.00'
  const dateFmt = 'dd-mm-yyyy'

  const styleSheet = (ws) => {
    ws.getRow(1).font = { bold: true, color: { argb: 'FFFFFFFF' } }
    ws.getRow(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF4F46E5' } }
    ws.getRow(1).alignment = { vertical: 'middle' }
    ws.views = [{ state: 'frozen', ySplit: 1 }]
    ws.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: ws.columns.length } }
  }

  // Sheet 1 — one row per invoice
  const s1 = wb.addWorksheet('Invoices')
  s1.columns = [
    { header: 'Invoice Number', key: 'no', width: 20 },
    { header: 'Invoice Date', key: 'date', width: 13, style: { numFmt: dateFmt } },
    { header: 'Due Date', key: 'due', width: 13, style: { numFmt: dateFmt } },
    { header: 'Customer', key: 'customer', width: 26 },
    { header: 'Dealer Name', key: 'dealer', width: 22 },
    { header: 'Branch', key: 'branch', width: 18 },
    { header: 'Invoice Type', key: 'type', width: 15 },
    { header: 'Items', key: 'items', width: 8 },
    { header: 'Subtotal', key: 'subtotal', width: 13, style: { numFmt: money } },
    { header: 'GST', key: 'gst', width: 12, style: { numFmt: money } },
    { header: 'Discount', key: 'discount', width: 12, style: { numFmt: money } },
    { header: 'Total Amount', key: 'total', width: 14, style: { numFmt: money } },
    { header: 'Paid Amount', key: 'paid', width: 13 },
    { header: 'Remaining Balance', key: 'balance', width: 17 },
    { header: 'Payment Status', key: 'status', width: 15 },
    { header: 'Payment Mode', key: 'mode', width: 14 },
    { header: 'Label', key: 'label', width: 14 },
  ]
  for (const inv of invoices) {
    s1.addRow({
      no: inv.invoiceNumber, date: inv.date, due: inv.dueDate ?? null,
      customer: inv.customerName ?? '', dealer: inv.dealer?.name ?? '', branch: branchName.get(inv.branchId) ?? '',
      items: inv.status === 'DRAFT' ? (inv.draftItems?.items?.length ?? 0) : inv.stockOuts.length, subtotal: inv.subtotal, gst: inv.gstAmount, discount: inv.discount, total: inv.totalAmount,
      type: TYPE_LABEL[inv.invoiceType] ?? 'Tax Invoice',
      paid: inv.status === 'PAID' ? inv.totalAmount : 0,
      balance: inv.status === 'PAID' ? 0 : inv.totalAmount,
      status: STATUS_LABEL[inv.status] ?? 'Paid',
      mode: inv.paymentMode ?? '', label: inv.label?.name ?? '',
    })
  }
  styleSheet(s1)

  // Sheet 2 — one row per invoice line
  const s2 = wb.addWorksheet('Line Items')
  s2.columns = [
    { header: 'Invoice Number', key: 'no', width: 20 },
    { header: 'Invoice Date', key: 'date', width: 13, style: { numFmt: dateFmt } },
    { header: 'Due Date', key: 'due', width: 13, style: { numFmt: dateFmt } },
    { header: 'Dealer Name', key: 'dealer', width: 22 },
    { header: 'Branch', key: 'branch', width: 18 },
    { header: 'Product Name', key: 'product', width: 30 },
    { header: 'Quantity', key: 'qty', width: 10 },
    { header: 'MRP', key: 'mrp', width: 12, style: { numFmt: money } },
    ...(showCost ? [{ header: 'Purchase Price', key: 'cost', width: 14, style: { numFmt: money } }] : []),
    { header: 'Selling Price', key: 'rate', width: 13, style: { numFmt: money } },
    { header: 'Line Amount', key: 'amount', width: 13, style: { numFmt: money } },
    { header: 'GST %', key: 'gstRate', width: 8 },
    { header: 'GST Amount', key: 'gst', width: 12, style: { numFmt: money } },
    { header: 'Line Total (incl. GST)', key: 'lineTotal', width: 20, style: { numFmt: money } },
    { header: 'Invoice Discount', key: 'discount', width: 15, style: { numFmt: money } },
    { header: 'Invoice Total', key: 'total', width: 14, style: { numFmt: money } },
    { header: 'Payment Status', key: 'status', width: 15 },
  ]
  for (const inv of invoices) {
    inv.stockOuts.forEach((so, i) => {
      const amount = so.sellingPrice * so.quantity
      const gst = amount * ((so.gstRate || 0) / 100)
      s2.addRow({
        no: inv.invoiceNumber, date: inv.date, due: inv.dueDate ?? null,
        dealer: inv.dealer?.name ?? '', branch: branchName.get(inv.branchId) ?? '',
        product: so.product?.name ?? so.productName ?? '', qty: so.quantity,
        mrp: so.mrp ?? null,
        ...(showCost && { cost: so.purchasePrice ?? (so.productId ? resolveCost(so.productId, new Date(inv.date)) : null) }),
        rate: so.sellingPrice, amount, gstRate: so.gstRate || 0, gst, lineTotal: amount + gst,
        // Invoice-level values only on the first line to avoid double-counting in sums.
        discount: i === 0 ? inv.discount : null,
        total: i === 0 ? inv.totalAmount : null,
        status: STATUS_LABEL[inv.status] ?? 'Paid',
      })
    })
  }
  styleSheet(s2)

  return { workbook: wb, count: invoices.length, truncated: invoices.length === EXPORT_MAX_INVOICES }
}
