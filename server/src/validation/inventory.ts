import { z } from 'zod'

const uuidSchema = z.uuid()
const quantitySchema = z.string().regex(/^\d{1,11}(?:\.\d{1,3})?$/)
const batchCodeSchema = z.string().trim().min(1).max(100).optional()
const expiryDateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine((value) => {
  if (value.startsWith('0000-')) return false
  const parsed = new Date(`${value}T00:00:00.000Z`)
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value
}, 'Expiry date must be a valid calendar date.')
const maxListOffset = 100_000
const pageSchema = z.coerce.number().int().min(1).max(maxListOffset + 1).default(1)
const pageSizeSchema = z.coerce.number().int().min(1).max(100).default(50)

function isWithinListOffset({ page, pageSize }: { page: number; pageSize: number }): boolean {
  return (page - 1) * pageSize <= maxListOffset
}

export const shopIdParamsSchema = z.object({ shopId: uuidSchema })

export const inventoryProductParamsSchema = z.object({
  shopId: uuidSchema,
  productId: uuidSchema,
})

export const listInventorySchema = z.object({
  q: z.string().trim().max(100).optional(),
  productId: uuidSchema.optional(),
  productIds: z.string().max(1479).transform((value) => value.split(','))
    .pipe(z.array(uuidSchema).min(1).max(40)).optional(),
  status: z.enum(['low', 'out', 'expiring', 'expired']).optional(),
  page: pageSchema,
  pageSize: pageSizeSchema,
}).refine(isWithinListOffset, {
  message: 'The requested inventory page exceeds the maximum offset.',
  path: ['page'],
})

export const listInventoryMovementsSchema = z.object({
  page: pageSchema,
  pageSize: pageSizeSchema,
}).refine(isWithinListOffset, {
  message: 'The requested movement page exceeds the maximum offset.',
  path: ['page'],
})

export const openingStockSchema = z.object({
  quantity: quantitySchema,
  expiryDate: expiryDateSchema.optional(),
  batchCode: batchCodeSchema,
})

export const reorderLevelSchema = z.object({
  reorderLevel: quantitySchema,
})

export const stockReceiptSchema = z.object({
  quantity: quantitySchema,
  expiryDate: expiryDateSchema.optional(),
  batchCode: batchCodeSchema,
})

export const stockAdjustmentSchema = z.object({
  direction: z.enum(['INCREASE', 'DECREASE']),
  quantity: quantitySchema,
  reason: z.string().trim().min(1).max(500),
  expiryDate: expiryDateSchema.optional(),
  batchCode: batchCodeSchema,
}).refine(
  (value) => value.direction === 'INCREASE' || (value.expiryDate === undefined && value.batchCode === undefined),
  {
    message: 'Batch details are only valid for an increase adjustment.',
    path: ['direction'],
  },
)
