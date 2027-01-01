import { Router } from 'express'
import { authenticate } from '../../middlewares/auth.middleware.js'
import { canUse } from '../../middlewares/role.middleware.js'
import { sendSuccess, sendError } from '../../utils/response.js'
import * as masters from './masters.service.js'
import { getSettings, updateSettings } from './common.js'
import prisma from '../../config/db.js'

// Therapy, packages & payroll. Admins always pass; staff need the page
// permission (Users → Permissions). Services enforce branch scope.
const router = Router()
router.use(authenticate)

/** Passes when the user has `action` on ANY of the modules. */
const need = (modules, action = 'view') => (req, res, next) =>
  [modules].flat().some(m => canUse(req.user, m, action)) ? next() : sendError(res, 'You do not have permission to perform this action.', 403)
const h = (fn, message, code) => async (req, res) => sendSuccess(res, await fn(req), message, code)

const ANY = ['THERAPY_SESSIONS', 'CHILDREN', 'THERAPISTS', 'THERAPY_PACKAGES', 'PAYROLL', 'THERAPY_SETTINGS']

// Settings
router.get('/settings', need(ANY), h(() => getSettings()))
router.put('/settings', need('THERAPY_SETTINGS', 'edit'), h(req => updateSettings(req.body, req.user), 'Settings saved.'))

// Therapy types
router.get('/therapy-types', need(ANY), h(req => masters.listTherapyTypes({ includeInactive: req.query.all === '1' })))
router.post('/therapy-types', need('THERAPY_SETTINGS', 'create'), h(req => masters.createTherapyType(req.body, req.user), 'Therapy added.', 201))
router.put('/therapy-types/:id', need('THERAPY_SETTINGS', 'edit'), h(req => masters.updateTherapyType(req.params.id, req.body, req.user), 'Therapy updated.'))

// Therapists
router.get('/therapists', need(ANY), h(req => masters.listTherapists(req.query, req.user)))
router.get('/therapists/:id', need(['THERAPISTS', 'PAYROLL', 'THERAPY_SETTINGS']), h(req => masters.getTherapist(req.params.id, req.user)))
router.post('/therapists', need(['THERAPISTS', 'THERAPY_SETTINGS'], 'create'), h(req => masters.createTherapist(req.body, req.user), 'Therapist added.', 201))
router.put('/therapists/:id', need(['THERAPISTS', 'THERAPY_SETTINGS'], 'edit'), h(req => masters.updateTherapist(req.params.id, req.body, req.user), 'Therapist updated.'))
router.delete('/therapists/:id/aliases/:aliasId', need(['THERAPISTS', 'THERAPY_SETTINGS'], 'edit'), h(req => masters.removeAlias(req.params.id, req.params.aliasId, req.user), 'Alias removed.'))
router.post('/therapists/:id/pay-terms', need('PAYROLL', 'edit'), h(req => masters.addPayTerm(req.params.id, req.body, req.user), 'Pay terms saved.', 201))

// Children
router.get('/children', need(['CHILDREN', 'THERAPY_SESSIONS', 'THERAPY_PACKAGES']), h(req => masters.listChildren(req.query, req.user)))
router.get('/children/similar', need(['CHILDREN', 'THERAPY_SESSIONS']), h(req => masters.findSimilarChildren(req.query.name, req.user.role === 'SUPER_ADMIN' ? req.query.branchId : req.user.branchId)))
router.post('/children', need(['CHILDREN', 'THERAPY_SESSIONS'], 'create'), h(req => masters.createChild(req.body, req.user), 'Child added.', 201))
router.put('/children/:id', need('CHILDREN', 'edit'), h(req => masters.updateChild(req.params.id, req.body, req.user), 'Child updated.'))
router.get('/children/:id/schedule', need(['CHILDREN', 'THERAPY_SESSIONS']), h(req => masters.listSchedule(req.params.id, req.user)))
router.post('/children/:id/schedule', need('CHILDREN', 'edit'), h(req => masters.addSchedule(req.params.id, req.body, req.user), 'Schedule added.', 201))
router.put('/schedule/:id', need('CHILDREN', 'edit'), h(req => masters.updateSchedule(req.params.id, req.body, req.user), 'Schedule updated.'))
router.delete('/schedule/:id', need('CHILDREN', 'edit'), h(req => masters.deleteSchedule(req.params.id, req.user), 'Schedule removed.'))
router.get('/children/:id/rates', need(['CHILDREN', 'PAYROLL']), h(req => masters.listRates(req.params.id, req.user)))
router.post('/children/:id/rates', need('PAYROLL', 'edit'), h(req => masters.addRate(req.params.id, req.body, req.user), 'Fee saved.', 201))

// Audit trail of one record (admins)
router.get('/audit/:entity/:entityId', need('THERAPY_SETTINGS'), h(req => prisma.auditLog.findMany({
  where: { entity: req.params.entity, entityId: req.params.entityId }, orderBy: { createdAt: 'desc' }, take: 100,
})))

export default router
