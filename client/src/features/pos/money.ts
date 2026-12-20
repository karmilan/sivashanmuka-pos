const pricePattern = /^(\d{1,10})(?:\.(\d{1,2}))?$/
const quantityPattern = /^(\d{1,11})(?:\.(\d+))?$/

function scaleForPrecision(precision: number): bigint | null {
  if (!Number.isInteger(precision) || precision < 0 || precision > 3) return null
  return 10n ** BigInt(precision)
}

export function parseMoneyCents(value: string): bigint | null {
  const match = pricePattern.exec(value)
  if (!match) return null
  return BigInt(match[1]) * 100n + BigInt((match[2] ?? '').padEnd(2, '0') || '0')
}

export function parseQuantityUnits(value: string, precision: number): bigint | null {
  const scale = scaleForPrecision(precision)
  const match = quantityPattern.exec(value)
  if (!scale || !match) return null

  const fraction = match[2] ?? ''
  if (fraction.length > precision) return null

  const quantity = BigInt(match[1]) * scale + BigInt(fraction.padEnd(precision, '0') || '0')
  return quantity > 0n ? quantity : null
}

export function addOneBaseUnit(value: string, precision: number): string | null {
  const scale = scaleForPrecision(precision)
  const quantity = parseQuantityUnits(value, precision)
  if (!scale || quantity === null) return null

  const updated = quantity + scale
  const whole = (updated / scale).toString()
  if (precision === 0) return whole

  const fraction = (updated % scale).toString().padStart(precision, '0').replace(/0+$/, '')
  return fraction ? `${whole}.${fraction}` : whole
}

export function subtractOneBaseUnit(value: string, precision: number): string | null {
  const scale = scaleForPrecision(precision)
  const quantity = parseQuantityUnits(value, precision)
  if (!scale || quantity === null || quantity <= scale) return null
  const updated = quantity - scale
  const whole = (updated / scale).toString()
  const fraction = (updated % scale).toString().padStart(precision, '0').replace(/0+$/, '')
  return fraction ? `${whole}.${fraction}` : whole
}

export function calculateLineTotalCents(
  unitPrice: string,
  quantity: string,
  precision: number,
): bigint | null {
  const scale = scaleForPrecision(precision)
  const priceCents = parseMoneyCents(unitPrice)
  const quantityUnits = parseQuantityUnits(quantity, precision)
  if (!scale || priceCents === null || quantityUnits === null) return null

  return (priceCents * quantityUnits + scale / 2n) / scale
}

export function centsToDecimal(cents: bigint): string {
  return `${cents / 100n}.${(cents % 100n).toString().padStart(2, '0')}`
}

export function formatLkrCents(cents: bigint): string {
  const whole = (cents / 100n).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',')
  const fraction = (cents % 100n).toString().padStart(2, '0')
  return `LKR ${whole}.${fraction}`
}
