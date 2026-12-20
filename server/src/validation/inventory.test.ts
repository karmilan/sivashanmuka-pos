import assert from 'node:assert/strict'
import test from 'node:test'
import {
  inventoryProductParamsSchema,
  listInventoryMovementsSchema,
  listInventorySchema,
  openingStockSchema,
  reorderLevelSchema,
  stockAdjustmentSchema,
  stockReceiptSchema,
} from './inventory.js'

test('inventory listing validates search and bounded pagination', () => {
  assert.deepEqual(listInventorySchema.parse({ q: ' Tea ', page: '2', pageSize: '25' }), {
    q: 'Tea',
    page: 2,
    pageSize: 25,
  })
  assert.equal(listInventorySchema.safeParse({ pageSize: '101' }).success, false)
  assert.equal(listInventorySchema.safeParse({ q: 'x'.repeat(101) }).success, false)
  assert.equal(listInventorySchema.parse({ status: 'expiring' }).status, 'expiring')
  assert.equal(listInventorySchema.safeParse({ status: 'unknown' }).success, false)
  assert.equal(listInventorySchema.safeParse({ productId: 'not-a-uuid' }).success, false)
  assert.equal(
    listInventorySchema.parse({ productId: '00000000-0000-4000-8000-000000000002' }).productId,
    '00000000-0000-4000-8000-000000000002',
  )
  const id = '00000000-0000-4000-8000-000000000002'
  assert.deepEqual(listInventorySchema.parse({ productIds: `${id},${id}` }).productIds, [id, id])
  assert.equal(listInventorySchema.safeParse({ productIds: `${id},invalid` }).success, false)
  assert.equal(listInventorySchema.safeParse({ productIds: Array(41).fill(id).join(',') }).success, false)
})

test('inventory and movement paths require UUID identifiers', () => {
  assert.equal(
    inventoryProductParamsSchema.safeParse({
      shopId: '00000000-0000-4000-8000-000000000001',
      productId: '00000000-0000-4000-8000-000000000002',
    }).success,
    true,
  )
  assert.equal(inventoryProductParamsSchema.safeParse({ shopId: 'shop', productId: 'product' }).success, false)
  assert.deepEqual(listInventoryMovementsSchema.parse({}), { page: 1, pageSize: 50 })
})

test('stock inputs accept bounded decimal strings and valid date-only values', () => {
  assert.equal(openingStockSchema.safeParse({ quantity: '1.250', expiryDate: '2026-12-31' }).success, true)
  assert.equal(stockReceiptSchema.safeParse({ quantity: '1', expiryDate: '2026-02-29' }).success, false)
  assert.equal(stockReceiptSchema.safeParse({ quantity: 1, expiryDate: '2026-12-31' }).success, false)
  assert.equal(stockReceiptSchema.safeParse({ quantity: '1.1234' }).success, false)
  assert.equal(stockReceiptSchema.safeParse({ quantity: '100000000000' }).success, false)
  assert.equal(stockReceiptSchema.safeParse({ quantity: '-1' }).success, false)
  assert.equal(reorderLevelSchema.safeParse({ reorderLevel: '0' }).success, true)
  assert.equal(reorderLevelSchema.safeParse({ reorderLevel: '-1' }).success, false)
})

test('adjustments require a reason and only accept batch details for increases', () => {
  assert.equal(stockAdjustmentSchema.safeParse({ direction: 'DECREASE', quantity: '1', reason: 'Counted' }).success, true)
  assert.equal(stockAdjustmentSchema.safeParse({ direction: 'INCREASE', quantity: '1', reason: ' ' }).success, false)
  assert.equal(
    stockAdjustmentSchema.safeParse({
      direction: 'DECREASE',
      quantity: '1',
      reason: 'Counted',
      expiryDate: '2026-12-31',
    }).success,
    false,
  )
})

