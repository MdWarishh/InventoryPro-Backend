import { Router } from 'express'
import * as invoicesController from './invoices.controller.js'
import { authenticate } from '../../middlewares/auth.middleware.js'
import { isAdminOrAbove } from '../../middlewares/role.middleware.js'

const router = Router()
router.use(authenticate)

router.get('/',    invoicesController.getAll)
router.post('/',   invoicesController.create)
router.post('/reset-counter', isAdminOrAbove, invoicesController.resetCounter)
router.get('/next-number', invoicesController.getNextNumber)
router.get('/export', invoicesController.exportExcel)
router.get('/:id',    invoicesController.getById)
router.put('/:id',    isAdminOrAbove, invoicesController.update)
router.patch('/bulk-label', isAdminOrAbove, invoicesController.bulkAssignLabel)
// Paid / Due / finalise a draft. Anyone who can create invoices may record a payment;
// turning a paid invoice back to due is checked for admin in the service.
router.patch('/:id/status', invoicesController.setStatus)
router.delete('/:id', isAdminOrAbove, invoicesController.remove)
export default router