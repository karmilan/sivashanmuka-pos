import { Router } from 'express'
import { requireAuth, requireCheckoutAccess, requireShopMembership } from '../middleware/authorization.js'
import { completeSale, reconcileSale } from '../services/sales.js'
import { checkoutRequestSchema } from '../validation/sales.js'
import { shopIdParamsSchema } from '../validation/inventory.js'

const router = Router()

router.post('/:shopId/sales/reconcile', requireAuth, requireShopMembership, requireCheckoutAccess, async (request, response) => {
  shopIdParamsSchema.parse(request.params)
  const input = checkoutRequestSchema.parse(request.body)
  response.json(await reconcileSale(request, input))
})

router.post('/:shopId/sales', requireAuth, requireShopMembership, requireCheckoutAccess, async (request, response) => {
  shopIdParamsSchema.parse(request.params)
  const input = checkoutRequestSchema.parse(request.body)
  response.status(201).json(await completeSale(request, input))
})

export default router
