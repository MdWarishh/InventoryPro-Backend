import { Router } from 'express'
import { authenticate } from '../../middlewares/auth.middleware.js'
import { canUse } from '../../middlewares/role.middleware.js'
import { sendSuccess, sendError } from '../../utils/response.js'
import * as masters from './masters.service.js'
import * as sessions from './sessions.service.js'
import * as profiles from './profiles.service.js'
import * as packages from './packages.service.js'
import * as payroll from './payroll.service.js'
import { overview } from './overview.service.js'
import { analyseImport, commitImport } from './import.service.js'
import { getSettings, updateSettings } from './common.js'
import prisma from '../../config/db.js'

// Therapy, packages & payroll. Admins always pass; staff need the page
// permission (Users → Permissions). Services enforce branch scope.
const router = Router()
router.use(authenticate)

/** Passes when the user has `action` on ANY of the modules. */
const need = (modules, action = 'view') => (req, res, next) =>
  [modules].flat().some(m => canUse(req.user, m, action)) ? next() : sendError(res, 'You do not have permission to perform this action.', 403)

/** Pay details (share %, earnings, pay terms) only for people with salary access. */
const PAY_KEYS = new Set(['payTerms', 'shareBp', 'payModel', 'therapistEarningPaise', 'hybridShareBp'])
const seesPay = (user) => canUse(user, 'PAYROLL', 'view')
export function stripPay(v) {
  if (Array.isArray(v)) return v.map(stripPay)
  if (!v || typeof v !== 'object' || Object.getPrototypeOf(v) !== Object.prototype) return v
  const out = {}
  for (const [k, x] of Object.entries(v)) if (!PAY_KEYS.has(k)) out[k] = stripPay(x)
  return out
}
const h = (fn, message, code) => async (req, res) => {
  const data = await fn(req)
  sendSuccess(res, seesPay(req.user) ? data : stripPay(data), message, code)
}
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

// Sessions (single source of truth)
router.get('/today', need('THERAPY_SESSIONS'), h(req => sessions.todaySessions(req.query, req.user)))
router.get('/sessions', need(['THERAPY_SESSIONS', 'CHILDREN', 'THERAPISTS']), h(req => sessions.listSessions(req.query, req.user)))
router.post('/sessions/preview', need('THERAPY_SESSIONS', 'create'), h(req => sessions.previewSession(req.body, req.user)))
router.post('/sessions', need('THERAPY_SESSIONS', 'create'), h(req => sessions.createSession(req.body, req.user), 'Session saved.', 201))
router.post('/sessions/group', need('THERAPY_SESSIONS', 'create'), h(req => sessions.markGroup(req.body, req.user), 'Group attendance saved.'))
router.post('/sessions/:id/undo', need('THERAPY_SESSIONS', 'create'), h(req => sessions.undoSession(req.params.id, req.user), 'Undone.'))
router.put('/sessions/:id', need('THERAPY_SESSIONS', 'edit'), h(req => sessions.updateSession(req.params.id, req.body, req.user), 'Session updated.'))
router.delete('/sessions/:id', need('THERAPY_SESSIONS', 'delete'), h(req => sessions.deleteSession(req.params.id, req.body, req.user), 'Session deleted.'))

// Profiles, goals and notes
router.get('/children/:id/profile', need('CHILDREN'), h(req => profiles.childProfile(req.params.id, req.query, req.user)))
router.post('/children/:id/goals', need('CHILDREN', 'edit'), h(req => profiles.addGoal(req.params.id, req.body, req.user), 'Goal added.', 201))
router.put('/goals/:id', need('CHILDREN', 'edit'), h(req => profiles.updateGoal(req.params.id, req.body, req.user), 'Goal updated.'))
router.delete('/goals/:id', need('CHILDREN', 'edit'), h(req => profiles.deleteGoal(req.params.id, req.user), 'Goal removed.'))
router.post('/children/:id/notes', need('CHILDREN', 'edit'), h(req => profiles.addNote(req.params.id, req.body, req.user), 'Added to timeline.', 201))
router.delete('/notes/:id', need('CHILDREN', 'edit'), h(req => profiles.deleteNote(req.params.id, req.user), 'Removed.'))
router.get('/therapist-list', need(['THERAPISTS', 'THERAPY_SESSIONS']), h(req => profiles.therapistList(req.query, req.user)))
router.get('/therapists/:id/profile', need('THERAPISTS'), h(req => profiles.therapistProfile(req.params.id, req.query, req.user)))

// Packages, payments, renewals, WhatsApp
router.get('/renewals', need('THERAPY_PACKAGES'), h(req => packages.renewals(req.query, req.user)))
router.get('/renewals/badge', need(ANY), h(req => packages.renewalsBadge(req.user)))
router.post('/packages', need('THERAPY_PACKAGES', 'create'), h(req => packages.createPackage(req.body, req.user), 'Package created.', 201))
router.post('/packages/:id/renew', need('THERAPY_PACKAGES', 'create'), h(req => packages.renewPackage(req.params.id, req.body, req.user), 'Package renewed.', 201))
router.put('/packages/:id', need('THERAPY_PACKAGES', 'edit'), h(req => packages.updatePackage(req.params.id, req.body, req.user), 'Package updated.'))
router.post('/packages/:id/cancel', need('THERAPY_PACKAGES', 'delete'), h(req => packages.cancelPackage(req.params.id, req.body, req.user), 'Package cancelled.'))
router.get('/payments', need(['THERAPY_PACKAGES', 'CHILDREN']), h(req => packages.listPayments(req.query, req.user)))
router.post('/payments', need('THERAPY_PACKAGES', 'create'), h(req => packages.recordPayment(req.body, req.user), 'Payment recorded.', 201))
router.delete('/payments/:id', need('THERAPY_PACKAGES', 'delete'), h(req => packages.deletePayment(req.params.id, req.body, req.user), 'Payment deleted.'))
router.get('/whatsapp', need(['THERAPY_PACKAGES', 'CHILDREN', 'THERAPY_SESSIONS']), h(req => packages.whatsappMessage(req.query, req.user)))
router.post('/reminders', need(['THERAPY_PACKAGES', 'CHILDREN', 'THERAPY_SESSIONS']), h(req => packages.logReminder(req.body, req.user), 'Reminder logged.', 201))

// Sessions Overview
// Google Sheet import (admin): dry run, then batches
router.post('/import/analyse', need('THERAPY_SETTINGS', 'edit'), h(req => analyseImport(req.body, req.user)))
router.post('/import/commit', need('THERAPY_SETTINGS', 'edit'), h(req => commitImport(req.body, req.user), 'Batch imported.'))
router.get('/overview', need(['THERAPY_SESSIONS', 'THERAPISTS', 'CHILDREN']), h(req => overview(req.query, req.user)))

// Payroll (Staff Salary)
const P = (a = 'view') => need('PAYROLL', a)
router.get('/payroll', P(), h(req => payroll.dashboard(req.query, req.user)))
router.get('/payroll/therapists/:id', P(), h(req => payroll.therapistSalary(req.params.id, req.query, req.user)))
router.get('/payroll/staff', P(), h(req => payroll.staffSalary(req.query, req.user)))
router.get('/payroll/staff-list', P(), h(req => payroll.listStaff(req.query, req.user)))
router.post('/payroll/staff', P('create'), h(req => payroll.createStaff(req.body, req.user), 'Staff added.', 201))
router.put('/payroll/staff/:id', P('edit'), h(req => payroll.updateStaff(req.params.id, req.body, req.user), 'Staff updated.'))
router.post('/payroll/staff/:id/salary', P('edit'), h(req => payroll.changeSalary(req.params.id, req.body, req.user), 'Salary change saved.', 201))
router.post('/payroll/staff/:id/advances', P('edit'), h(req => payroll.addAdvance(req.params.id, req.body, req.user), 'Advance saved.', 201))
router.delete('/payroll/advances/:id', P('edit'), h(req => payroll.deleteAdvance(req.params.id, req.body, req.user), 'Advance deleted.'))
router.get('/payroll/attendance', P(), h(req => payroll.attendanceMonth(req.query, req.user)))
router.put('/payroll/attendance', P('edit'), h(req => payroll.setAttendance(req.body, req.user)))
router.put('/payroll/extras', P('edit'), h(req => payroll.setExtra(req.body, req.user), 'Saved.'))
router.post('/payroll/adjustments', P('edit'), h(req => payroll.addAdjustment(req.body, req.user), 'Correction added.', 201))
router.post('/payroll/mark-paid', P('edit'), h(req => payroll.markPaid(req.body, req.user), 'Saved.'))
router.post('/payroll/send', P('edit'), h(req => payroll.sendToExpenses(req.body, req.user), 'Sent to Expenses. The month is now locked.'))
router.post('/payroll/undo-send', P('delete'), h(req => payroll.undoSend(req.body, req.user), 'Send undone. The month is open again.'))

// Audit trail of one record (admins)
router.get('/audit/:entity/:entityId', need('THERAPY_SETTINGS'), h(req => prisma.auditLog.findMany({
  where: { entity: req.params.entity, entityId: req.params.entityId }, orderBy: { createdAt: 'desc' }, take: 100,
})))

export default router
