import * as service from './delivery-challans.service.js'
import { sendSuccess } from '../../utils/response.js'

export const getAll = async (req, res) => sendSuccess(res, await service.getChallans(req.query, req.user))
export const getOne = async (req, res) => sendSuccess(res, await service.getChallanById(req.params.id, req.user))
export const nextNumber = async (req, res) => sendSuccess(res, { challanNumber: await service.getNextNumber() })
export const parties = async (req, res) => sendSuccess(res, await service.getParties(req.query, req.user))
export const products = async (req, res) => sendSuccess(res, await service.searchProducts(req.query, req.user))
export const serials = async (req, res) => sendSuccess(res, await service.getSerials(req.query, req.user))

export const create = async (req, res) =>
  sendSuccess(res, await service.createChallan(req.body, req.user), 'Delivery challan saved.', 201)

export const update = async (req, res) =>
  sendSuccess(res, await service.updateChallan(req.params.id, req.body, req.user), 'Delivery challan updated.')

export const setStatus = async (req, res) =>
  sendSuccess(res, await service.setStatus(req.params.id, req.body?.status, req.user), 'Status updated.')

export const remove = async (req, res) => {
  await service.deleteChallan(req.params.id, req.user)
  sendSuccess(res, null, 'Delivery challan deleted.')
}
