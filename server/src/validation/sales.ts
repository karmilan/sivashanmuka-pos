import { z } from 'zod'

export const checkoutPaymentMethods = {
  CASH: 'CASH',
  CARD: 'CARD',
  BANK_TRANSFER: 'BANK_TRANSFER',
  QR: 'QR',
} as const

const productIdSchema = z.uuid()
const quantitySchema = z.string().regex(/^(?=.*[1-9])\d{1,11}(?:\.\d{1,3})?$/)
const cashReceivedSchema = z.string().regex(/^(?=.*[1-9])\d{1,10}(?:\.\d{1,2})?$/)
const idempotencyKeySchema = z.string().min(1).max(128).refine(
  (value) => value.trim().length > 0,
  'Idempotency key must contain a non-whitespace character.',
)

const cashPaymentSchema = z.object({
  method: z.literal(checkoutPaymentMethods.CASH),
  cashReceived: cashReceivedSchema,
  cashSessionId: z.uuid().optional(),
}).strict()

const cardPaymentSchema = z.object({
  method: z.literal(checkoutPaymentMethods.CARD),
  confirmed: z.literal(true),
  reference: z.string().trim().min(1).max(128).optional(),
}).strict()

const bankTransferPaymentSchema = z.object({
  method: z.literal(checkoutPaymentMethods.BANK_TRANSFER),
  confirmed: z.literal(true),
  reference: z.string().trim().min(1).max(128).optional(),
}).strict()

const qrPaymentSchema = z.object({
  method: z.literal(checkoutPaymentMethods.QR),
  confirmed: z.literal(true),
  reference: z.string().trim().min(1).max(128).optional(),
}).strict()

const paymentSchema = z.discriminatedUnion('method', [
  cashPaymentSchema,
  cardPaymentSchema,
  bankTransferPaymentSchema,
  qrPaymentSchema,
])

export const checkoutRequestSchema = z.object({
  lines: z.array(z.object({
    productId: productIdSchema,
    quantity: quantitySchema,
  }).strict()).min(1),
  payment: paymentSchema,
  idempotencyKey: idempotencyKeySchema,
  expectedTotal: z.string().regex(/^\d{1,10}(?:\.\d{1,2})?$/).optional(),
}).strict().superRefine(({ lines }, context) => {
  const productIds = new Set<string>()
  lines.forEach((line, index) => {
    const productId = line.productId.toLowerCase()
    if (productIds.has(productId)) {
      context.addIssue({
        code: 'custom',
        path: ['lines', index, 'productId'],
        message: 'A product can only appear once in a sale.',
      })
    }
    productIds.add(productId)
  })
})
