import { z } from 'zod'

const moneyAmountSchema = z.string().regex(/^\d{1,10}(?:\.\d{1,2})?$/)
const positiveMoneyAmountSchema = moneyAmountSchema.refine((amount) => /[1-9]/.test(amount))
const reasonSchema = z.string().trim().min(1).max(500)

export const cashSessionShopParamsSchema = z.object({
  shopId: z.uuid(),
})

export const cashSessionParamsSchema = z.object({
  shopId: z.uuid(),
  sessionId: z.uuid(),
})

export const openCashSessionSchema = z.object({
  targetCashierId: z.uuid().optional(),
  openingFloat: moneyAmountSchema,
  reason: reasonSchema.optional(),
}).strict()

export const closeCashSessionSchema = z.object({
  countedCash: moneyAmountSchema,
  reason: reasonSchema.optional(),
  varianceReason: reasonSchema.optional(),
}).strict()

export const manualCashMovementSchema = z.object({
  type: z.enum(['CASH_ADDITION', 'CASH_REMOVAL', 'CASH_EXPENSE']),
  amount: positiveMoneyAmountSchema,
  reason: reasonSchema,
}).strict()
