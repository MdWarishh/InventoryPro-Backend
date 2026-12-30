import { Router } from 'express'
import * as invoicesController from './invoices.controller.js'
import { authenticate } from '../../middlewares/auth.middleware.js'
import { isAdminOrAbove, pagePermission } from '../../middlewares/role.middleware.js'

const router = Router()
router.use(authenticate)

// Page permission INVOICES (admins always; staff by their saved permission).
const can = (action) => pagePermission('INVOICES', action)

router.get('/',    can('view'), invoicesController.getAll)
router.post('/',   can('create'), invoicesController.create)
router.post('/reset-counter', isAdminOrAbove, invoicesController.resetCounter)
router.get('/next-number', can('create'), invoicesController.getNextNumber)
router.get('/export', can('view'), invoicesController.exportExcel)
router.get('/:id',    can('view'), invoicesController.getById)
router.put('/:id',    can('edit'), invoicesController.update)
router.patch('/bulk-label', isAdminOrAbove, invoicesController.bulkAssignLabel)
// Paid / Due / finalise a draft. Anyone who can create invoices may record a payment;
// turning a paid invoice back to due is checked for admin in the service.
router.patch('/:id/status', can('create'), invoicesController.setStatus)
router.delete('/:id', can('delete'), invoicesController.remove)
export default router