import { Router } from 'express'
import { authenticate } from '../middlewares/auth.middleware.js'

class SSEManager {
  constructor() {
    this.clients = new Map()
    this.meta = new Map() // userId -> { role, branchId }
  }

  addClient(userId, res, meta = {}) {
    if (!this.clients.has(userId)) this.clients.set(userId, new Set())
    this.clients.get(userId).add(res)
    this.meta.set(userId, meta)
  }

  removeClient(userId, res) {
    if (this.clients.has(userId)) {
      this.clients.get(userId).delete(res)
      if (this.clients.get(userId).size === 0) {
        this.clients.delete(userId)
        this.meta.delete(userId)
      }
    }
  }

  /** Send to super admins and to users of the given branch only (no cross-branch leakage). */
  sendToBranch(branchId, data) {
    for (const [userId] of this.clients) {
      const m = this.meta.get(userId) || {}
      if (m.role === 'SUPER_ADMIN' || !branchId || m.branchId === branchId) this.sendToUser(userId, data)
    }
  }

  sendToUser(userId, data) {
    if (!this.clients.has(userId)) return
    const message = `data: ${JSON.stringify(data)}\n\n`
    for (const res of this.clients.get(userId)) {
      try {
        res.write(message)
      } catch {
        this.clients.get(userId).delete(res)
      }
    }
  }

  broadcast(data) {
    const message = `data: ${JSON.stringify(data)}\n\n`
    for (const [, clients] of this.clients) {
      for (const res of clients) {
        try { res.write(message) } catch { }
      }
    }
  }
}

export const sseManager = new SSEManager()

/**
 * Tell connected clients that stock / dealer inventory changed so open dashboards
 * refetch immediately (no manual refresh). Carries ids only — never figures.
 */
export const notifyInventoryChanged = ({ branchId = null, dealerId = null, reason = 'changed' } = {}) => {
  try {
    sseManager.sendToBranch(branchId, { type: 'inventory_changed', data: { branchId, dealerId, reason, at: Date.now() } })
  } catch { /* never let a notification failure affect the write */ }
}

export const sseRouter = Router()

sseRouter.get('/', authenticate, (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream')
  res.setHeader('Cache-Control', 'no-cache')
  res.setHeader('Connection', 'keep-alive')
  res.setHeader('Access-Control-Allow-Origin', process.env.CLIENT_URL || 'http://localhost:3000')
  res.flushHeaders()

  res.write(`data: ${JSON.stringify({ type: 'connected', message: 'SSE connected' })}\n\n`)

  sseManager.addClient(req.user.id, res, { role: req.user.role, branchId: req.user.branchId })

  const heartbeat = setInterval(() => {
    try { res.write(': heartbeat\n\n') } catch { clearInterval(heartbeat) }
  }, 30000)

  req.on('close', () => {
    clearInterval(heartbeat)
    sseManager.removeClient(req.user.id, res)
  })
})