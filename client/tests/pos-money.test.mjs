import assert from 'node:assert/strict'
import test from 'node:test'
import {
  addOneBaseUnit,
  calculateLineTotalCents,
  centsToDecimal,
  formatLkrCents,
  parseMoneyCents,
  parseQuantityUnits,
  subtractOneBaseUnit,
} from '../src/features/pos/money.ts'

test('calculates weighted line totals using integer cents and configured precision', () => {
  assert.equal(calculateLineTotalCents('12.50', '1.234', 3), 1543n)
})

test('validates cash and converts cents without floating point', () => {
  assert.equal(parseMoneyCents('123.4'), 12340n)
  assert.equal(parseMoneyCents('1.001'), null)
  assert.equal(centsToDecimal(12340n), '123.40')
})

test('rounds each positive line total half up to the nearest cent', () => {
  assert.equal(calculateLineTotalCents('0.05', '1.1', 1), 6n)
})

test('rejects quantities with unsupported precision or zero quantity', () => {
  assert.equal(parseQuantityUnits('1.234', 2), null)
  assert.equal(parseQuantityUnits('0', 3), null)
})

test('increments one base unit without floating-point quantity arithmetic', () => {
  assert.equal(addOneBaseUnit('1.234', 3), '2.234')
  assert.equal(addOneBaseUnit('1', 0), '2')
})

test('decreases a quantity by one without removing an item or losing its fraction', () => {
  assert.equal(subtractOneBaseUnit('2.25', 2), '1.25')
  assert.equal(subtractOneBaseUnit('1.25', 2), '0.25')
  assert.equal(subtractOneBaseUnit('1', 0), null)
  assert.equal(subtractOneBaseUnit('0.5', 1), null)
})

test('formats large LKR cent totals without converting to floating point', () => {
  assert.equal(formatLkrCents(123456n), 'LKR 1,234.56')
})
