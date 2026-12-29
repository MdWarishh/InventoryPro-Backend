import { Router } from 'express'
import * as leadsController from './leads.controller.js'
import { authenticate } from '../../middlewares/auth.middleware.js'

const router = Router()

// Every logged-in user works with their own branch's leads (super admin: all
// branches). Only SUPER_ADMIN / BRANCH_ADMIN can delete (checked in the service).
router.use(authenticate)

router.get('/', leadsController.getAll)
router.get('/board', leadsController.getBoard)
router.get('/stats', leadsController.getStats)
router.get('/assignees', leadsController.getAssignees)
router.post('/import', leadsController.importRows)

// Pipeline stages (create / edit / delete / reorder: SUPER_ADMIN & BRANCH_ADMIN, checked in the service)
router.get('/stages', leadsController.listStages)
router.post('/stages', leadsController.createStage)
router.put('/stages/reorder', leadsController.reorderStages)
router.put('/stages/:id', leadsController.updateStage)
router.delete('/stages/:id', leadsController.deleteStage)
router.get('/:id', leadsController.getOne)
router.post('/', leadsController.create)
router.put('/:id', leadsController.update)
router.patch('/:id/move', leadsController.move)
router.post('/:id/notes', leadsController.addNote)
router.delete('/:id', leadsController.remove)

export default router
