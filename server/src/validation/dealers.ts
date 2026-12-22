import { z } from 'zod'

const uuid = z.uuid()
const decimal = z.string().regex(/^\d{1,11}(?:\.\d{1,3})?$/)
const money = z.string().regex(/^\d{1,10}(?:\.\d{1,2})?$/)
const dateOnly = z.string().regex(/^\d{4}-\d{2}-\d{2}$/)
const purchaseDateOnly = dateOnly.refine((value) => {
  const parsed = new Date(`${value}T00:00:00.000Z`)
  return !value.startsWith('0000-') && !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value
}, 'Enter a valid date.')

export const dealerCreateSchema = z.object({
  name: z.string().trim().min(1).max(160),
  contactPerson: z.string().trim().max(160).optional(),
  phone: z.string().trim().min(1).max(40),
  address: z.string().trim().max(300).optional(),
  email: z.string().trim().email().max(160).optional(),
  notes: z.string().trim().max(1000).optional(),
  active: z.boolean().default(true),
})

export const dealerUpdateSchema = dealerCreateSchema.partial().extend({
  email: z.union([z.string().trim().email().max(160), z.literal('')]).optional(),
})

export const dealerListSchema = z.object({
  q: z.string().trim().max(100).optional(),
  active: z.enum(['true', 'false']).optional(),
})

export const purchaseLineSchema = z.object({
  productId: uuid,
  quantity: decimal,
  unitCost: money,
  expiryDate: dateOnly.optional(),
  batchCode: z.string().trim().min(1).max(100).optional(),
})

export const purchaseCreateSchema = z.object({
  dealerId: uuid,
  invoiceNumber: z.string().trim().min(1).max(100),
  purchaseDate: purchaseDateOnly,
  dueDate: purchaseDateOnly.optional(),
  lines: z.array(purchaseLineSchema).min(1).max(100),
  amountPaid: money.default('0'),
  paymentChoice: z.enum(['PAID_IN_FULL', 'PARTIALLY_PAID', 'CREDIT']).optional(),
  notes: z.string().trim().max(1000).optional(),
}).refine((value) => !value.dueDate || value.dueDate >= value.purchaseDate, {
  message: 'Due date cannot be before the purchase date.',
  path: ['dueDate'],
})

export const purchaseReceiveSchema = z.object({
  dueDate: purchaseDateOnly.optional(),
  paymentChoice: z.enum(['PAID_IN_FULL', 'PARTIALLY_PAID', 'CREDIT']).optional(),
  amountPaid: money.optional(),
  paymentMethod: z.enum(['CASH', 'BANK_TRANSFER']).optional(),
}).refine((value) => value.amountPaid === undefined || value.paymentChoice !== undefined, {
  path: ['paymentChoice'], message: 'Choose a payment option.',
})

export const purchaseDueDateSchema = z.object({
  dueDate: purchaseDateOnly,
})

export const purchaseListSchema = z.object({
  q: z.string().trim().max(100).optional(),
  dealerId: uuid.optional(),
  status: z.enum(['DRAFT', 'RECEIVED', 'CANCELLED']).optional(),
  paymentStatus: z.enum(['UNPAID', 'PARTIALLY_PAID', 'PAID']).optional(),
  from: dateOnly.optional(),
  to: dateOnly.optional(),
})

export const dealerPaymentSchema = z.object({
  dealerId: uuid,
  purchaseId: uuid.optional(),
  paymentDate: dateOnly,
  amount: money,
  method: z.enum(['CASH', 'BANK_TRANSFER', 'CHEQUE']),
  reference: z.string().trim().max(160).optional(),
  notes: z.string().trim().max(1000).optional(),
})

export const dealerPaymentAllocationSchema = z.object({
  allocations: z.array(z.object({ purchaseId: uuid, amount: money })).min(1).max(100),
}).refine((value) => new Set(value.allocations.map((item) => item.purchaseId)).size === value.allocations.length, {
  message: 'Choose each purchase only once.',
  path: ['allocations'],
})

export const dealerAllocationReversalSchema = z.object({
  reason: z.string().trim().min(1).max(500),
})

export const returnCashReviewSchema = z.object({
  cashReceived: money,
})

export const dealerChequePaymentReviewSchema = z.object({
  status: z.enum(['CLEARED', 'BOUNCED', 'CANCELLED']),
})

export const chequeCreateSchema = z.object({
  dealerId: uuid,
  purchaseId: uuid.optional(),
  chequeNumber: z.string().trim().min(1).max(100),
  bankName: z.string().trim().min(1).max(160),
  chequeDate: dateOnly,
  recordedDate: dateOnly,
  amount: money,
  notes: z.string().trim().max(1000).optional(),
})

export const chequeStatusSchema = z.object({
  status: z.enum(['CLEARED', 'BOUNCED', 'CANCELLED']),
  notes: z.string().trim().max(1000).optional(),
})

export const purchaseReturnLineSchema = z.object({
  purchaseLineId: uuid,
  quantity: decimal,
})

export const purchaseReturnSchema = z.object({
  purchaseId: uuid,
  returnDate: dateOnly,
  reason: z.string().trim().min(1).max(500),
  disposition: z.enum(['CASH_REFUND', 'CREDIT_NOTE']),
  cashReceived: money.optional(),
  creditNoteNumber: z.string().trim().max(100).optional(),
  lines: z.array(purchaseReturnLineSchema).min(1).max(100),
}).refine((value) => value.disposition !== 'CASH_REFUND' || value.cashReceived !== undefined, {
  path: ['cashReceived'],
  message: 'Enter the cash received.',
}).refine((value) => value.disposition !== 'CREDIT_NOTE' || value.cashReceived === undefined, {
  path: ['cashReceived'],
  message: 'Cash received is only used for cash refunds.',
})
