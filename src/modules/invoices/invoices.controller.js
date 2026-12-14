import * as invoicesService from './invoices.service.js'
import { sendSuccess, sendPaginated } from '../../utils/response.js'

export const getAll = async (req, res) => {
  const result = await invoicesService.getAllInvoices(req.user, req.query)
  sendPaginated(res, result.invoices, result.pagination)
}

export const getById = async (req, res) => {
  const invoice = await invoicesService.getInvoiceById(req.params.id, req.user)
  sendSuccess(res, invoice)
}

export const create = async (req, res) => {
  const invoice = await invoicesService.createInvoice(req.body, req.user)
  sendSuccess(res, invoice, 'Invoice created successfully.', 201)
}

export const resetCounter = async (req, res) => {
  const result = await invoicesService.resetCounter(req.body.branchId, req.user)
  sendSuccess(res, result)
}

export const update = async (req, res) => {
  const invoice = await invoicesService.updateInvoice(req.params.id, req.body, req.user)
  sendSuccess(res, invoice, 'Invoice updated successfully.')
}

export const remove = async (req, res) => {
  const result = await invoicesService.deleteInvoice(req.params.id, req.user)
  sendSuccess(res, result, 'Invoice deleted successfully.')
}

export const getNextNumber = async (req, res) => {
  const branchId = req.user.role === 'SUPER_ADMIN' ? req.query.branchId : req.user.branchId
  if (!branchId) return res.json({ data: null })
  const { previewInvoiceNumber } = await import('../../utils/generateInvoiceNo.js')
  const invoiceNumber = await previewInvoiceNumber(branchId)
  res.json({ data: { invoiceNumber } })
}

export const bulkAssignLabel = async (req, res) => {
  const { invoiceIds, labelId } = req.body
  const result = await invoicesService.bulkAssignLabel(invoiceIds, labelId || null, req.user)
  sendSuccess(res, result, result.message)
}
export const exportExcel = async (req, res) => {
  const { workbook, count, truncated } = await invoicesService.exportInvoicesExcel(req.user, req.query)
  const stamp = new Date().toISOString().slice(0, 10)
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
  res.setHeader('Content-Disposition', `attachment; filename="invoices-${stamp}.xlsx"`)
  res.setHeader('X-Export-Count', String(count))
  res.setHeader('X-Export-Truncated', String(truncated))
  res.setHeader('Access-Control-Expose-Headers', 'Content-Disposition, X-Export-Count, X-Export-Truncated')
  await workbook.xlsx.write(res)
  res.end()
}

export const setStatus = async (req, res) => {
  const invoice = await invoicesService.setInvoiceStatus(req.params.id, req.body?.status, req.user)
  sendSuccess(res, invoice, 'Invoice status updated.')
}
