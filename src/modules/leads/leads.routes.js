import { Router } from 'express'
import * as leadsController from './leads.controller.js'
import { authenticate } from '../../middlewares/auth.middleware.js'
import { pagePermission } from '../../middlewares/role.middleware.js'

const router = Router()

// Every logged-in user works with their own branch's leads (super admin: all
// branches), limited by the LEADS page permission. Stage management stays admin-only.
router.use(authenticate)
const can = (action) => pagePermission('LEADS', action)

router.get('/', can('view'), leadsController.getAll)
router.get('/board', can('view'), leadsController.getBoard)
router.get('/stats', can('view'), leadsController.getStats)
router.get('/assignees', can('view'), leadsController.getAssignees)
router.post('/import', can('create'), leadsController.importRows)

// Pipeline stages (create / edit / delete / reorder: SUPER_ADMIN & BRANCH_ADMIN, checked in the service)
router.get('/stages', can('view'), leadsController.listStages)
router.post('/stages', leadsController.createStage)
router.put('/stages/reorder', leadsController.reorderStages)
router.put('/stages/:id', leadsController.updateStage)
router.delete('/stages/:id', leadsController.deleteStage)
router.get('/:id', can('view'), leadsController.getOne)
router.post('/', can('create'), leadsController.create)
router.put('/:id', can('edit'), leadsController.update)
router.patch('/:id/move', can('edit'), leadsController.move)
router.post('/:id/notes', can('edit'), leadsController.addNote)
router.delete('/:id', can('delete'), leadsController.remove)

export default router
