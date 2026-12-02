import type { ProductDto, ProductUnit } from './api.js'

export type ProductSellingMethod = 'UNIT' | 'WEIGHT' | 'VOLUME'

export const productSellingMethods = [
  {
    value: 'UNIT',
    label: 'By unit',
    isWeighted: false,
    quantityPrecision: 0,
    units: [
      { value: 'PIECE', label: 'Piece' },
      { value: 'PACKET', label: 'Packet' },
      { value: 'BOX', label: 'Box' },
    ],
  },
  {
    value: 'WEIGHT',
    label: 'By weight',
    isWeighted: true,
    quantityPrecision: 3,
    units: [
      { value: 'KILOGRAM', label: 'Kilogram (kg)' },
      { value: 'GRAM', label: 'Gram (g)' },
    ],
  },
  {
    value: 'VOLUME',
    label: 'By volume',
    isWeighted: false,
    quantityPrecision: 3,
    units: [
      { value: 'LITRE', label: 'Litre (L)' },
      { value: 'MILLILITRE', label: 'Millilitre (ml)' },
    ],
  },
] as const satisfies ReadonlyArray<{
  value: ProductSellingMethod
  label: string
  isWeighted: boolean
  quantityPrecision: number
  units: ReadonlyArray<{ value: ProductUnit; label: string }>
}>

export const barcodeTypeOptions = [
  { value: 'PRODUCT', label: 'Product barcode' },
  { value: 'INTERNAL', label: 'Shop barcode' },
] as const

export const defaultBarcodeType = 'PRODUCT'

export function getSellingMethodForUnit(baseUnit: ProductUnit): ProductSellingMethod {
  const method = productSellingMethods.find(({ units }) =>
    units.some(({ value }) => value === baseUnit),
  )
  if (!method) throw new Error(`No selling method is configured for ${baseUnit}.`)
  return method.value
}

export function resolveProductSellingFields(
  methodValue: ProductSellingMethod,
  baseUnit: ProductUnit,
  existingProduct: Pick<ProductDto, 'isWeighted' | 'quantityPrecision'> | null,
  sellingMethodChanged: boolean,
): Pick<ProductDto, 'baseUnit' | 'isWeighted' | 'quantityPrecision'> | null {
  const method = productSellingMethods.find(({ value }) => value === methodValue)
  if (!method || !method.units.some((unit) => unit.value === baseUnit)) return null

  if (existingProduct && !sellingMethodChanged) {
    return {
      baseUnit,
      isWeighted: existingProduct.isWeighted,
      quantityPrecision: existingProduct.quantityPrecision,
    }
  }

  return {
    baseUnit,
    isWeighted: method.isWeighted,
    quantityPrecision: method.quantityPrecision,
  }
}
