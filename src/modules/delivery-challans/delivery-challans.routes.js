import { Router } from 'express'
import * as controller from './delivery-challans.controller.js'
import { authenticate } from '../../middlewares/auth.middleware.js'

const router = Router()

// Every logged-in user works with their own branch's challans (super admin:
// all branches). Only SUPER_ADMIN / BRANCH_ADMIN can delete (checked in the service).
// Challans are documents only — no route here changes stock.
router.use(authenticate)

router.get('/', controller.getAll)
router.get('/next-number', controller.nextNumber)
router.get('/parties', controller.parties)
router.get('/products', controller.products)
router.get('/serials', controller.serials)
router.get('/:id', controller.getOne)
router.post('/', controller.create)
router.put('/:id', controller.update)
router.patch('/:id/status', controller.setStatus)
router.delete('/:id', controller.remove)

export default router
