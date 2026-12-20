import { Router } from 'express'
import { z } from 'zod'
import { requireAuth, requireInventoryWrite, requireShopMembership } from '../middleware/authorization.js'
import {
  executeInventoryChange,
  listInventory,
  listInventoryMovements,
  reconcileInventoryChange,
  setReorderLevel,
  setOpeningStock,
} from '../services/inventory.js'
import {
  inventoryProductParamsSchema,
  listInventoryMovementsSchema,
  listInventorySchema,
  openingStockSchema,
  reorderLevelSchema,
  shopIdParamsSchema,
  stockAdjustmentSchema,
  stockReceiptSchema,
} from '../validation/inventory.js'

const router = Router()

router.get('/:shopId/inventory', requireAuth, requireShopMembership, async (request, response) => {
  const { shopId } = shopIdParamsSchema.parse(request.params)
  const query = listInventorySchema.parse(request.query)
  response.json(await listInventory(shopId, query))
})

router.get('/:shopId/inventory/:productId/movements', requireAuth, requireShopMembership, async (request, response) => {
  const { shopId, productId } = inventoryProductParamsSchema.parse(request.params)
  const query = listInventoryMovementsSchema.parse(request.query)
  response.json(await listInventoryMovements(shopId, productId, query))
})

router.post('/:shopId/inventory/:productId/opening-stock', requireAuth, requireShopMembership, requireInventoryWrite, async (request, response) => {
  const { shopId, productId } = inventoryProductParamsSchema.parse(request.params)
  const input = openingStockSchema.parse(request.body)
  response.status(201).json(await setOpeningStock(request, shopId, productId, input))
})

router.patch('/:shopId/inventory/:productId/reorder-level', requireAuth, requireShopMembership, requireInventoryWrite, async (request, response) => {
  const { shopId, productId } = inventoryProductParamsSchema.parse(request.params)
  const input = reorderLevelSchema.parse(request.body)
  response.json(await setReorderLevel(request, shopId, productId, input.reorderLevel))
})

router.post('/:shopId/inventory/:productId/receipts', requireAuth, requireShopMembership, requireInventoryWrite, async (request, response) => {
  const { shopId, productId } = inventoryProductParamsSchema.parse(request.params)
  const input = stockReceiptSchema.parse(request.body)
  const key = z.uuid().parse(request.get('Idempotency-Key'))
  response.status(201).json(await executeInventoryChange(request, shopId, productId, key, { action: 'receive', input }))
})

router.post('/:shopId/inventory/:productId/adjustments', requireAuth, requireShopMembership, requireInventoryWrite, async (request, response) => {
  const { shopId, productId } = inventoryProductParamsSchema.parse(request.params)
  const input = stockAdjustmentSchema.parse(request.body)
  const key = z.uuid().parse(request.get('Idempotency-Key'))
  response.json(await executeInventoryChange(request, shopId, productId, key, { action: 'adjust', input }))
})

router.post('/:shopId/inventory/:productId/change-reconcile', requireAuth, requireShopMembership, requireInventoryWrite, async (request, response) => {
  const { shopId, productId } = inventoryProductParamsSchema.parse(request.params)
  const { action, input } = z.object({ action: z.enum(['receive', 'adjust']), input: z.unknown() }).strict().parse(request.body)
  const key = z.uuid().parse(request.get('Idempotency-Key'))
  const change = action === 'receive'
    ? { action, input: stockReceiptSchema.parse(input) }
    : { action, input: stockAdjustmentSchema.parse(input) }
  response.json(await reconcileInventoryChange(request, shopId, productId, key, change))
})

export default router
