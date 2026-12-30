import { sendError } from '../utils/response.js'

export const authorize = (...roles) => {
  return (req, res, next) => {
    if (!req.user) return sendError(res, 'Unauthorized', 401)
    if (!roles.includes(req.user.role)) {
      return sendError(res, 'You do not have permission to perform this action.', 403)
    }
    next()
  }
}

export const isSuperAdmin = authorize('SUPER_ADMIN')
export const isAdminOrAbove = authorize('SUPER_ADMIN', 'BRANCH_ADMIN')
export const isAnyRole = authorize('SUPER_ADMIN', 'BRANCH_ADMIN', 'STAFF')

export const hasPermission = (module, action) => {
  const key = `can${action.charAt(0).toUpperCase()}${action.slice(1)}`

  return (req, res, next) => {
    if (!req.user) return sendError(res, 'Unauthorized', 401)

    if (req.user.role === 'SUPER_ADMIN' || req.user.role === 'BRANCH_ADMIN') {
      return next()
    }

    const perms = req.user.permissions || []
    const modulePerm = perms.find((p) => p.module === module)

    if (modulePerm && modulePerm[key]) {
      return next()
    }

    return sendError(res, 'You do not have permission to perform this action.', 403)
  }
}

// ─── Page permissions for Invoices, Leads and Delivery Challans ─────────────
// These pages were open to every user before they had a permission row. A
// STAFF user with no row for the module keeps exactly that old access, so
// nobody loses access on the day this ships. Once an admin saves the user's
// permissions, the saved row (even all-off) decides.
export const LEGACY_PAGE_ACCESS = {
  INVOICES:          { canView: true, canCreate: true, canEdit: false, canDelete: false },
  LEADS:             { canView: true, canCreate: true, canEdit: true,  canDelete: false },
  DELIVERY_CHALLANS: { canView: true, canCreate: true, canEdit: true,  canDelete: false },
}

const actionKey = (action) => `can${action.charAt(0).toUpperCase()}${action.slice(1)}`

/** true when the user may do `action` (view/create/edit/delete) on `module`. */
export const canUse = (user, module, action) => {
  if (!user) return false
  if (user.role === 'SUPER_ADMIN' || user.role === 'BRANCH_ADMIN') return true
  const key = actionKey(action)
  const row = (user.permissions || []).find((p) => p.module === module)
  if (row) return Boolean(row[key])
  return Boolean(LEGACY_PAGE_ACCESS[module]?.[key])
}

export const pagePermission = (module, action) => (req, res, next) => {
  if (!req.user) return sendError(res, 'Unauthorized', 401)
  if (canUse(req.user, module, action)) return next()
  return sendError(res, 'You do not have permission to perform this action.', 403)
}
