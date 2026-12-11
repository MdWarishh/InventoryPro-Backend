import { Router } from 'express'
import * as settingsController from './settings.controller.js'
import { authenticate } from '../../middlewares/auth.middleware.js'
import { isSuperAdmin, hasPermission } from '../../middlewares/role.middleware.js'
import multer from 'multer'

const router = Router()
router.use(authenticate)

// Separate multer instance per field name — avoids MulterError: Unexpected field
const memStorage = multer.memoryStorage()
const uploadLogo      = multer({ storage: memStorage }).single('logo')
const uploadQR        = multer({ storage: memStorage }).single('qrCode')
const uploadSignature = multer({ storage: memStorage }).single('signature')

router.get('/', settingsController.get)
router.get('/all', isSuperAdmin, settingsController.getAll)
// Admins always; a branch STAFF user too when given Settings → Edit permission.
// The service limits every non-super-admin to their own branch's settings.
const canEditSettings = hasPermission('SETTINGS', 'edit')
router.put('/', canEditSettings, settingsController.update)
router.post('/logo',      canEditSettings, uploadLogo,      settingsController.uploadLogo)
router.post('/qr-code',   canEditSettings, uploadQR,        settingsController.uploadQRCode)
router.post('/signature', canEditSettings, uploadSignature, settingsController.uploadAuthorizedSignature)

export default router