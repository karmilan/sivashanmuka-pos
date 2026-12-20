import { Router } from 'express'
import { requireAuth, requireCheckoutAccess, requireShopMembership } from '../middleware/authorization.js'
import { closeCashSession, createCashMovement, getCashSessionSummary, listCashiers, listOpenCashSessions, openCashSession } from '../services/cash-sessions.js'
import {
  cashSessionParamsSchema,
  cashSessionShopParamsSchema,
  closeCashSessionSchema,
  manualCashMovementSchema,
  openCashSessionSchema,
} from '../validation/cash-sessions.js'

const router = Router()

router.get('/:shopId/cash-sessions', requireAuth, requireShopMembership, requireCheckoutAccess, async (request, response) => {
  cashSessionShopParamsSchema.parse(request.params)
  response.json(await listOpenCashSessions(request))
})

router.get('/:shopId/cash-sessions/cashiers', requireAuth, requireShopMembership, requireCheckoutAccess, async (request, response) => {
  cashSessionShopParamsSchema.parse(request.params)
  response.json(await listCashiers(request))
})

router.get('/:shopId/cash-sessions/:sessionId', requireAuth, requireShopMembership, requireCheckoutAccess, async (request, response) => {
  const { sessionId } = cashSessionParamsSchema.parse(request.params)
  response.json(await getCashSessionSummary(request, sessionId))
})

router.post('/:shopId/cash-sessions', requireAuth, requireShopMembership, async (request, response) => {
  cashSessionShopParamsSchema.parse(request.params)
  const input = openCashSessionSchema.parse(request.body)
  response.status(201).json(await openCashSession(request, input))
})

router.post('/:shopId/cash-sessions/:sessionId/close', requireAuth, requireShopMembership, async (request, response) => {
  const { sessionId } = cashSessionParamsSchema.parse(request.params)
  const input = closeCashSessionSchema.parse(request.body)
  response.json(await closeCashSession(request, sessionId, input))
})

router.post('/:shopId/cash-sessions/:sessionId/movements', requireAuth, requireShopMembership, async (request, response) => {
  const { sessionId } = cashSessionParamsSchema.parse(request.params)
  const input = manualCashMovementSchema.parse(request.body)
  response.status(201).json(await createCashMovement(request, sessionId, input))
})

export default router
