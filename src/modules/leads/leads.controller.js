import * as leadsService from './leads.service.js'
import { sendSuccess } from '../../utils/response.js'

export const getAll = async (req, res) => sendSuccess(res, await leadsService.getLeads(req.query, req.user))
export const getBoard = async (req, res) => sendSuccess(res, await leadsService.getBoard(req.query, req.user))
export const getStats = async (req, res) => sendSuccess(res, await leadsService.getStats(req.query, req.user))
export const getAssignees = async (req, res) => sendSuccess(res, await leadsService.getAssignees(req.query, req.user))
export const getOne = async (req, res) => sendSuccess(res, await leadsService.getLeadById(req.params.id, req.user))

export const create = async (req, res) =>
  sendSuccess(res, await leadsService.createLead(req.body, req.user), 'Lead added successfully.', 201)

export const update = async (req, res) =>
  sendSuccess(res, await leadsService.updateLead(req.params.id, req.body, req.user), 'Lead updated successfully.')

export const move = async (req, res) =>
  sendSuccess(res, await leadsService.moveLead(req.params.id, req.body, req.user), 'Lead moved.')

export const addNote = async (req, res) =>
  sendSuccess(res, await leadsService.addNote(req.params.id, req.body, req.user), 'Note added.', 201)

export const remove = async (req, res) => {
  await leadsService.deleteLead(req.params.id, req.user)
  sendSuccess(res, null, 'Lead deleted successfully.')
}

export const importRows = async (req, res) => {
  const result = await leadsService.importLeads(req.body, req.user)
  sendSuccess(res, result, result.dryRun ? 'Checked.' : `${result.created} lead(s) imported.`)
}

// ─── Stages ───
export const listStages = async (req, res) => sendSuccess(res, await leadsService.listStages())
export const createStage = async (req, res) =>
  sendSuccess(res, await leadsService.createStage(req.body, req.user), 'Stage added.', 201)
export const updateStage = async (req, res) =>
  sendSuccess(res, await leadsService.updateStage(req.params.id, req.body, req.user), 'Stage updated.')
export const reorderStages = async (req, res) =>
  sendSuccess(res, await leadsService.reorderStages(req.body, req.user), 'Order saved.')
export const deleteStage = async (req, res) =>
  sendSuccess(res, await leadsService.deleteStage(req.params.id, { ...req.query, ...req.body }, req.user), 'Stage deleted.')
