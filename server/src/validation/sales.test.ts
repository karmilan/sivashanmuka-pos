import assert from 'node:assert/strict'
import test from 'node:test'
import { checkoutPaymentMethods, checkoutRequestSchema } from './sales.js'

const productId = '00000000-0000-4000-8000-000000000001'

function request(payment: unknown = {
  method: checkoutPaymentMethods.CASH,
  cashReceived: '10.00',
}) {
  return {
    lines: [{ productId, quantity: '1' }],
    payment,
    idempotencyKey: 'checkout-1',
  }
}

test('checkout validation accepts cash and manually confirmed non-cash payments', () => {
  assert.equal(checkoutRequestSchema.safeParse(request()).success, true)
  assert.equal(checkoutRequestSchema.safeParse(request({
    method: checkoutPaymentMethods.CASH,
    cashReceived: '10.00',
    cashSessionId: '00000000-0000-4000-8000-000000000002',
  })).success, true)
  for (const method of [
    checkoutPaymentMethods.CARD,
    checkoutPaymentMethods.BANK_TRANSFER,
    checkoutPaymentMethods.QR,
  ]) {
    assert.equal(checkoutRequestSchema.safeParse(request({ method, confirmed: true })).success, true)
    assert.equal(checkoutRequestSchema.safeParse(request({
      method,
      confirmed: true,
      reference: 'Payment ref 1',
    })).success, true)
  }
})

test('checkout accepts an optional expected total only as a valid money string', () => {
  assert.equal(checkoutRequestSchema.safeParse({ ...request(), expectedTotal: '10.00' }).success, true)
  for (const expectedTotal of ['-1', '1.001', '10000000000', 10]) {
    assert.equal(checkoutRequestSchema.safeParse({ ...request(), expectedTotal }).success, false)
  }
})

test('checkout lines require product UUIDs and positive decimal-string quantities', () => {
  assert.equal(checkoutRequestSchema.safeParse(request()).success, true)
  for (const quantity of ['0', '0.000', '-1', '+1', '1e2', '1.0001', '100000000000']) {
    assert.equal(
      checkoutRequestSchema.safeParse({
        ...request(),
        lines: [{ productId, quantity }],
      }).success,
      false,
      `Expected quantity ${quantity} to be rejected`,
    )
  }
  assert.equal(
    checkoutRequestSchema.safeParse({
      ...request(),
      lines: [{ productId: 'not-a-uuid', quantity: '1' }],
    }).success,
    false,
  )
  assert.equal(
    checkoutRequestSchema.safeParse({
      ...request(),
      lines: [{ productId, quantity: '1.001' }],
    }).success,
    true,
  )
  assert.equal(
    checkoutRequestSchema.safeParse({
      ...request(),
      lines: [{ productId, quantity: 1 }],
    }).success,
    false,
  )
})

test('checkout payment method must match a persisted method and confirmation rules', () => {
  for (const method of ['BANK_QR', 'CASHIER', 'UNKNOWN']) {
    assert.equal(checkoutRequestSchema.safeParse(request({ method, confirmed: true })).success, false)
  }
  for (const method of [
    checkoutPaymentMethods.CARD,
    checkoutPaymentMethods.BANK_TRANSFER,
    checkoutPaymentMethods.QR,
  ]) {
    assert.equal(checkoutRequestSchema.safeParse(request({ method })).success, false)
    assert.equal(checkoutRequestSchema.safeParse(request({ method, confirmed: false })).success, false)
  }
  assert.equal(
    checkoutRequestSchema.safeParse(request({ method: checkoutPaymentMethods.CASH, cashReceived: '0' })).success,
    false,
  )
  assert.equal(
    checkoutRequestSchema.safeParse(request({ method: checkoutPaymentMethods.CASH, cashReceived: '1.001' })).success,
    false,
  )
})

test('idempotency keys reject blank and whitespace-only values and enforce the database limit', () => {
  for (const idempotencyKey of ['', '   ', '\t\n\r']) {
    assert.equal(checkoutRequestSchema.safeParse({ ...request(), idempotencyKey }).success, false)
  }
  assert.equal(
    checkoutRequestSchema.safeParse({ ...request(), idempotencyKey: 'x'.repeat(129) }).success,
    false,
  )
  assert.equal(
    checkoutRequestSchema.safeParse({ ...request(), idempotencyKey: ' valid-key ' }).success,
    true,
  )
})

test('checkout validation rejects unexpected fields and client-supplied authority or totals', () => {
  for (const field of [
    'shopId',
    'cashierId',
    'actorId',
    'userId',
    'createdById',
    'price',
    'total',
    'discount',
    'tax',
  ]) {
    assert.equal(checkoutRequestSchema.safeParse({ ...request(), [field]: 'client-value' }).success, false)
  }
  assert.equal(
    checkoutRequestSchema.safeParse({
      ...request(),
      lines: [{ productId, quantity: '1', price: '1.00' }],
    }).success,
    false,
  )
  assert.equal(
    checkoutRequestSchema.safeParse(request({
      method: checkoutPaymentMethods.CARD,
      confirmed: true,
      total: '1.00',
    })).success,
    false,
  )
  assert.equal(
    checkoutRequestSchema.safeParse(request({
      method: checkoutPaymentMethods.CARD,
      confirmed: true,
      cashierId: '00000000-0000-4000-8000-000000000002',
    })).success,
    false,
  )
  assert.equal(
    checkoutRequestSchema.safeParse(request({
      method: checkoutPaymentMethods.CARD,
      confirmed: true,
      cashSessionId: '00000000-0000-4000-8000-000000000002',
    })).success,
    false,
  )
})

test('checkout rejects duplicate products and invalid optional payment references', () => {
  assert.equal(
    checkoutRequestSchema.safeParse({
      ...request(),
      lines: [
        { productId, quantity: '1' },
        { productId, quantity: '2' },
      ],
    }).success,
    false,
  )
  assert.equal(
    checkoutRequestSchema.safeParse(request({
      method: checkoutPaymentMethods.CARD,
      confirmed: true,
      reference: '   ',
    })).success,
    false,
  )
})
