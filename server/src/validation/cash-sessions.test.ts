import assert from 'node:assert/strict'
import test from 'node:test'
import {
  cashSessionParamsSchema,
  cashSessionShopParamsSchema,
  closeCashSessionSchema,
  manualCashMovementSchema,
  openCashSessionSchema,
} from './cash-sessions.js'

test('opening cash-session validation requires a non-negative decimal float and accepts zero', () => {
  assert.deepEqual(openCashSessionSchema.parse({ openingFloat: '0' }), { openingFloat: '0' })
  assert.equal(openCashSessionSchema.safeParse({ openingFloat: '0.00' }).success, true)
  for (const openingFloat of ['', '-1', '+1', '1.001', '10000000000']) {
    assert.equal(openCashSessionSchema.safeParse({ openingFloat }).success, false)
  }
  assert.equal(openCashSessionSchema.safeParse({}).success, false)
})

test('opening validation accepts optional target and a non-blank reason only', () => {
  assert.equal(
    openCashSessionSchema.safeParse({
      openingFloat: '25.50',
      targetCashierId: '00000000-0000-4000-8000-000000000001',
      reason: 'Opening for cashier',
    }).success,
    true,
  )
  assert.equal(openCashSessionSchema.safeParse({ openingFloat: '0', reason: ' \t ' }).success, false)
  assert.equal(openCashSessionSchema.safeParse({ openingFloat: '0', shopId: 'client-shop' }).success, false)
})

test('closing validation requires a non-negative counted amount and validates optional reasons', () => {
  assert.deepEqual(closeCashSessionSchema.parse({ countedCash: '0' }), { countedCash: '0' })
  assert.equal(closeCashSessionSchema.safeParse({ countedCash: '123.45' }).success, true)
  for (const countedCash of ['', '-1', '1.001', '10000000000']) {
    assert.equal(closeCashSessionSchema.safeParse({ countedCash }).success, false)
  }
  assert.equal(closeCashSessionSchema.safeParse({}).success, false)
  assert.equal(closeCashSessionSchema.safeParse({ countedCash: '0', varianceReason: ' ' }).success, false)
  assert.equal(closeCashSessionSchema.safeParse({ countedCash: '0', actorId: 'client-actor' }).success, false)
})

test('cash-session route parameters require UUID identifiers', () => {
  assert.equal(
    cashSessionShopParamsSchema.safeParse({ shopId: '00000000-0000-4000-8000-000000000001' }).success,
    true,
  )
  assert.equal(
    cashSessionParamsSchema.safeParse({
      shopId: '00000000-0000-4000-8000-000000000001',
      sessionId: '00000000-0000-4000-8000-000000000002',
    }).success,
    true,
  )
  assert.equal(cashSessionParamsSchema.safeParse({ shopId: 'not-a-uuid', sessionId: 'also-not' }).success, false)
})

test('manual cash movement validation accepts only positive precise amounts and supported types', () => {
  for (const type of ['CASH_ADDITION', 'CASH_REMOVAL', 'CASH_EXPENSE']) {
    assert.equal(
      manualCashMovementSchema.safeParse({ type, amount: '0.01', reason: 'Cash drawer adjustment' }).success,
      true,
    )
  }
  for (const amount of ['0', '0.00', '-1', '+1', '', '1.001', '10000000000']) {
    assert.equal(
      manualCashMovementSchema.safeParse({ type: 'CASH_ADDITION', amount, reason: 'Reason' }).success,
      false,
      `expected ${amount} to be rejected`,
    )
  }
  assert.equal(
    manualCashMovementSchema.safeParse({ type: 'CASH_RECEIVED', amount: '1.00', reason: 'Reason' }).success,
    false,
  )
})

test('manual cash movement validation requires a reason and rejects client identity fields', () => {
  assert.equal(
    manualCashMovementSchema.safeParse({ type: 'CASH_EXPENSE', amount: '1.20', reason: ' ' }).success,
    false,
  )
  assert.equal(
    manualCashMovementSchema.safeParse({ type: 'CASH_EXPENSE', amount: '1.20' }).success,
    false,
  )
  for (const field of ['actorId', 'shopId', 'saleId', 'cashierId']) {
    assert.equal(
      manualCashMovementSchema.safeParse({
        type: 'CASH_EXPENSE',
        amount: '1.20',
        reason: 'Reason',
        [field]: 'client-value',
      }).success,
      false,
      `expected ${field} to be rejected`,
    )
  }
})
