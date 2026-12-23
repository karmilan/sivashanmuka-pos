import { productSellingMethods } from '../../../shared/product-selling-method'

const unitLabelMap = new Map<string, string>(
  productSellingMethods.flatMap(({ units }) => units.map(({ value, label }) => [value, label] as const)),
)

const paymentLabelMap = new Map<string, string>([
  ['CASH', 'Cash'],
  ['CARD', 'Card'],
  ['BANK_TRANSFER', 'Bank transfer'],
  ['QR', 'QR'],
])

/**
 * Formats integer cents as Sri Lankan Rupees using the client display format:
 * e.g. 125000n -> "Rs. 1,250.00", -5000n -> "−Rs. 50.00".
 * Does not modify money.ts calculation or existing unit tests.
 */
export function formatRsCents(cents: bigint): string {
  const negative = cents < 0n
  const abs = negative ? -cents : cents
  const whole = (abs / 100n).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',')
  const fraction = (abs % 100n).toString().padStart(2, '0')
  return `${negative ? '−' : ''}Rs. ${whole}.${fraction}`
}

/**
 * Parses a decimal string (with optional leading minus sign and up to 2 decimals)
 * using integer bigint arithmetic and returns "Rs. 1,250.00".
 */
export function formatRs(value: string | null | undefined, fallback = '—'): string {
  if (value === null || value === undefined) return fallback
  const trimmed = value.trim()
  const match = /^(-?)(\d+)(?:\.(\d{1,2}))?$/.exec(trimmed)
  if (!match) return fallback
  const cents = BigInt(match[2]) * 100n + BigInt((match[3] ?? '').padEnd(2, '0') || '0')
  return formatRsCents(match[1] ? -cents : cents)
}

export function formatStockQty(value: string): string {
  return value.replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '')
}

export function getUnitLabel(unit: string): string {
  return unitLabelMap.get(unit) ?? unit
}

export function getPaymentMethodLabel(method: string): string {
  return paymentLabelMap.get(method) ?? formatEnumLabel(method)
}

export function formatEnumLabel(value: string): string {
  if (!value) return '—'
  const lower = value.toLowerCase().replace(/_/g, ' ')
  return lower.charAt(0).toUpperCase() + lower.slice(1)
}
