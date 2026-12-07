import { Router } from 'express'
import { requireAuth, requireInventoryWrite, requireShopMembership } from '../middleware/authorization.js'
import {
  adjustStock,
  listInventory,
  listInventoryMovements,
  receiveStock,
  setOpeningStock,
} from '../services/inventory.js'
import {
  inventoryProductParamsSchema,
  listInventoryMovementsSchema,
  listInventorySchema,
  openingStockSchema,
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

router.post('/:shopId/inventory/:productId/receipts', requireAuth, requireShopMembership, requireInventoryWrite, async (request, response) => {
  const { shopId, productId } = inventoryProductParamsSchema.parse(request.params)
  const input = stockReceiptSchema.parse(request.body)
  response.status(201).json(await receiveStock(request, shopId, productId, input))
})

router.post('/:shopId/inventory/:productId/adjustments', requireAuth, requireShopMembership, requireInventoryWrite, async (request, response) => {
  const { shopId, productId } = inventoryProductParamsSchema.parse(request.params)
  const input = stockAdjustmentSchema.parse(request.body)
  response.json(await adjustStock(request, shopId, productId, input))
})

export default router
