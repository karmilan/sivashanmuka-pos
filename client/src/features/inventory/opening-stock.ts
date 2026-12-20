import { parseQuantityUnits } from '../pos/money.ts'

export function isValidOpeningQuantity(value: string, precision: number): boolean {
  if (!/^\d{1,11}(?:\.\d{1,3})?$/.test(value)) return false
  const normalized = value.replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '')
  return parseQuantityUnits(normalized, precision) !== null
}

export function isValidReorderLevel(value: string, precision: number): boolean {
  if (!/^\d{1,11}(?:\.\d{1,3})?$/.test(value)) return false
  if (/^0+(?:\.0+)?$/.test(value)) return Number.isInteger(precision) && precision >= 0 && precision <= 3
  return isValidOpeningQuantity(value, precision)
}

export function isValidExpiryDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || value.startsWith('0000-')) return false
  const date = new Date(`${value}T00:00:00.000Z`)
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value
}
