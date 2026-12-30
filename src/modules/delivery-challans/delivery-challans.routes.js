import { Router } from 'express'
import * as controller from './delivery-challans.controller.js'
import { authenticate } from '../../middlewares/auth.middleware.js'
import { pagePermission } from '../../middlewares/role.middleware.js'

const router = Router()

// Every logged-in user works with their own branch's challans (super admin:
// all branches), limited by the DELIVERY_CHALLANS page permission.
// Challans are documents only — no route here changes stock.
router.use(authenticate)
const can = (action) => pagePermission('DELIVERY_CHALLANS', action)

router.get('/', can('view'), controller.getAll)
router.get('/next-number', can('view'), controller.nextNumber)
router.get('/parties', can('view'), controller.parties)
router.get('/products', can('view'), controller.products)
router.get('/serials', can('view'), controller.serials)
router.get('/:id', can('view'), controller.getOne)
router.post('/', can('create'), controller.create)
router.put('/:id', can('edit'), controller.update)
router.patch('/:id/status', can('edit'), controller.setStatus)
router.delete('/:id', can('delete'), controller.remove)

export default router
