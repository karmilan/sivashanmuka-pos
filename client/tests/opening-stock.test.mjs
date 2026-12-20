import assert from 'node:assert/strict'
import test from 'node:test'
import { isValidExpiryDate, isValidOpeningQuantity, isValidReorderLevel } from '../src/features/inventory/opening-stock.ts'

test('opening quantities follow the backend precision and range rules', () => {
  assert.equal(isValidOpeningQuantity('1.000', 0), true)
  assert.equal(isValidOpeningQuantity('1.001', 0), false)
  assert.equal(isValidOpeningQuantity('1.250', 2), true)
  assert.equal(isValidOpeningQuantity('1.251', 2), false)
  assert.equal(isValidOpeningQuantity('0', 3), false)
  assert.equal(isValidOpeningQuantity('100000000000', 0), false)
  assert.equal(isValidOpeningQuantity('1.0000', 3), false)
})

test('expiry dates must be valid calendar dates', () => {
  assert.equal(isValidExpiryDate('2028-02-29'), true)
  assert.equal(isValidExpiryDate('2027-02-29'), false)
  assert.equal(isValidExpiryDate('0000-01-01'), false)
  assert.equal(isValidExpiryDate(''), false)
})

test('reorder levels permit zero and respect product precision', () => {
  assert.equal(isValidReorderLevel('0.000', 0), true)
  assert.equal(isValidReorderLevel('2.500', 1), true)
  assert.equal(isValidReorderLevel('2.51', 1), false)
  assert.equal(isValidReorderLevel('-1', 0), false)
})
