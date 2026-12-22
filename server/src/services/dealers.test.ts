import assert from 'node:assert/strict'
import test from 'node:test'
import { Prisma, Role } from '@prisma/client'
import type { Request } from 'express'
import { purchaseCreateSchema, purchaseDueDateSchema, purchaseReceiveSchema } from '../validation/dealers.js'
import { allocatePaymentOldestFirst, allocateReturnCredit, allocateReviewedChequePayments, isPurchaseOverdue, purchaseFinancialView, purchaseInitialPayment, purchaseReturnLineValue } from './dealers.js'

function allocationHarness() {
  const shopId = 'shop-1'
  const dealerId = 'dealer-1'
  const purchases = [
    { id: 'old', shopId, dealerId, status: 'RECEIVED', grandTotal: new Prisma.Decimal(70), amountPaid: new Prisma.Decimal(0), outstandingAmount: new Prisma.Decimal(70) },
    { id: 'new', shopId, dealerId, status: 'RECEIVED', grandTotal: new Prisma.Decimal(50), amountPaid: new Prisma.Decimal(0), outstandingAmount: new Prisma.Decimal(50) },
  ]
  const allocations: Array<{ id: string; purchaseId: string; paymentId?: string; returnId?: string; amount: Prisma.Decimal }> = []
  const audits: Array<Record<string, unknown>> = []
  const transaction = {
    purchase: {
      findMany: async ({ where, orderBy }: { where: { shopId: string; dealerId: string; outstandingAmount?: object }; orderBy: object[] }) => {
        assert.equal(where.shopId, shopId)
        assert.equal(where.dealerId, dealerId)
        assert.deepEqual(orderBy, [{ purchaseDate: 'asc' }, { createdAt: 'asc' }, { id: 'asc' }])
        return where.outstandingAmount ? purchases.filter((purchase) => purchase.outstandingAmount.gt(0)) : purchases
      },
      findUnique: async ({ where }: { where: { id: string } }) => purchases.find((purchase) => purchase.id === where.id),
      update: async ({ where, data }: { where: { id: string }; data: { amountPaid: Prisma.Decimal; outstandingAmount: Prisma.Decimal } }) => {
        const purchase = purchases.find((item) => item.id === where.id)
        assert.ok(purchase)
        purchase.amountPaid = data.amountPaid
        purchase.outstandingAmount = data.outstandingAmount
        return purchase
      },
    },
    dealerPayment: { aggregate: async () => ({ _sum: { amount: null } }) },
    purchaseReturn: { aggregate: async () => ({ _sum: { totalValue: null } }) },
    dealerCheque: { findMany: async () => [] },
    dealerAllocation: {
      aggregate: async ({ where }: { where: { purchaseId: string; paymentId?: object; returnId?: object } }) => ({
        _sum: { amount: allocations.filter((entry) => entry.purchaseId === where.purchaseId
          && (where.paymentId ? Boolean(entry.paymentId) : Boolean(entry.returnId)))
          .reduce((total, entry) => total.plus(entry.amount), new Prisma.Decimal(0)) },
      }),
      create: async ({ data }: { data: { purchaseId: string; paymentId?: string; returnId?: string; amount: Prisma.Decimal } }) => {
        const entry = { ...data, id: `allocation-${allocations.length + 1}` }
        allocations.push(entry)
        return entry
      },
    },
    auditLog: { create: async ({ data }: { data: Record<string, unknown> }) => { audits.push(data); return data } },
  }
  const request = {
    id: 'request-1',
    auth: { userId: 'owner-1', memberships: [{ shopId, role: Role.OWNER }] },
    shopMembership: { shopId, role: Role.OWNER },
  } as unknown as Request
  return { shopId, dealerId, purchases, allocations, audits, fake: transaction, transaction: transaction as never, request }
}

test('purchase payment choices require a due date only when money is owed', () => {
  const total = new Prisma.Decimal('120.00')
  const credit = purchaseInitialPayment(total, { paymentChoice: 'CREDIT', amountPaid: '0', dueDate: '2027-01-01' })
  assert.equal(credit.amountPaid.toString(), '0')
  assert.equal(credit.outstanding.toString(), '120')
  const partial = purchaseInitialPayment(total, { paymentChoice: 'PARTIALLY_PAID', amountPaid: '20.50', dueDate: '2027-01-01' })
  assert.equal(partial.outstanding.toString(), '99.5')
  assert.equal(purchaseInitialPayment(total, { paymentChoice: 'PAID_IN_FULL', amountPaid: '0' }).outstanding.toString(), '0')
  assert.throws(() => purchaseInitialPayment(total, { paymentChoice: 'CREDIT', amountPaid: '0' }), /due date/i)
  assert.throws(() => purchaseInitialPayment(total, { paymentChoice: 'PARTIALLY_PAID', amountPaid: '0', dueDate: '2027-01-01' }), /partial payment/i)
  assert.throws(() => purchaseInitialPayment(total, { paymentChoice: 'CREDIT', amountPaid: '1', dueDate: '2027-01-01' }), /cannot have an initial payment/i)
  assert.throws(() => purchaseInitialPayment(total, { paymentChoice: 'PAID_IN_FULL', amountPaid: '1' }), /must equal/i)
  assert.throws(() => purchaseInitialPayment(total, { amountPaid: '121', dueDate: '2027-01-01' }), /cannot exceed/i)
})

test('purchase dates must exist and due dates cannot precede the purchase', () => {
  const base = {
    dealerId: '00000000-0000-4000-8000-000000000001',
    invoiceNumber: 'INV-1',
    purchaseDate: '2026-12-21',
    lines: [{ productId: '00000000-0000-4000-8000-000000000002', quantity: '1', unitCost: '10' }],
  }
  assert.equal(purchaseCreateSchema.safeParse({ ...base, dueDate: '2026-12-21' }).success, true)
  assert.equal(purchaseCreateSchema.safeParse({ ...base, dueDate: '2026-12-20' }).success, false)
  assert.equal(purchaseCreateSchema.safeParse({ ...base, dueDate: '2026-02-29' }).success, false)
  assert.equal(purchaseReceiveSchema.safeParse({ dueDate: '2026-02-29' }).success, false)
  assert.equal(purchaseDueDateSchema.safeParse({ dueDate: '2026-02-29' }).success, false)
  assert.equal(purchaseReceiveSchema.safeParse({ amountPaid: '10' }).success, false)
})

test('overdue uses the Colombo calendar date and excludes paid or draft purchases', () => {
  const purchase = { status: 'RECEIVED' as const, outstandingAmount: new Prisma.Decimal('0.01'), dueDate: new Date('2026-12-21T00:00:00Z') }
  assert.equal(isPurchaseOverdue(purchase, new Date('2026-12-21T18:29:59Z')), false)
  assert.equal(isPurchaseOverdue(purchase, new Date('2026-12-21T18:30:00Z')), true)
  assert.equal(isPurchaseOverdue({ ...purchase, outstandingAmount: new Prisma.Decimal(0) }, new Date('2026-12-22T00:00:00Z')), false)
  assert.equal(isPurchaseOverdue({ ...purchase, status: 'DRAFT' }, new Date('2026-12-22T00:00:00Z')), false)
  assert.equal(isPurchaseOverdue({ ...purchase, dueDate: null }, new Date('2026-12-22T00:00:00Z')), false)
})

test('completed payments allocate oldest purchases first and retain an excess', async () => {
  const harness = allocationHarness()
  const remaining = await allocatePaymentOldestFirst(harness.transaction, harness.request, {
    id: 'payment-1', shopId: harness.shopId, dealerId: harness.dealerId,
  }, new Prisma.Decimal('130.25'))
  assert.deepEqual(harness.allocations.map((entry) => [entry.purchaseId, entry.amount.toString()]), [['old', '70'], ['new', '50']])
  assert.equal(remaining.toString(), '10.25')
  assert.equal(harness.purchases[0]?.outstandingAmount.toString(), '0')
  assert.equal(harness.purchases[1]?.outstandingAmount.toString(), '0')
  assert.equal(harness.audits.length, 2)
})

test('a purchase-linked cheque applies to that purchase before FIFO', async () => {
  const harness = allocationHarness()
  const remaining = await allocatePaymentOldestFirst(harness.transaction, harness.request, {
    id: 'cheque-payment', shopId: harness.shopId, dealerId: harness.dealerId,
  }, new Prisma.Decimal(60), 'new')
  assert.deepEqual(harness.allocations.map((entry) => [entry.purchaseId, entry.amount.toString()]), [['new', '50'], ['old', '10']])
  assert.equal(remaining.toString(), '0')
})

test('allocation refreshes cached purchase balances from financial records first', async () => {
  const harness = allocationHarness()
  harness.purchases[0]!.outstandingAmount = new Prisma.Decimal(0)
  await allocatePaymentOldestFirst(harness.transaction, harness.request, {
    id: 'payment-1', shopId: harness.shopId, dealerId: harness.dealerId,
  }, new Prisma.Decimal(10))
  assert.deepEqual(harness.allocations.map((entry) => [entry.purchaseId, entry.amount.toString()]), [['old', '10']])
  assert.equal(harness.purchases[0]!.outstandingAmount.toString(), '60')
})

test('reviewed historical cheques wait for unresolved records and allocate only once', async () => {
  const harness = allocationHarness()
  let pendingRefund = true
  let pendingCheque = true
  const payment = { id: 'legacy-cheque', shopId: harness.shopId, dealerId: harness.dealerId, amount: new Prisma.Decimal(30) }
  const transaction = {
    ...harness.fake,
    purchaseReturn: {
      ...harness.fake.purchaseReturn,
      findFirst: async () => pendingRefund ? { id: 'refund' } : null,
      findMany: async () => [],
    },
    dealerPayment: {
      ...harness.fake.dealerPayment,
      findMany: async ({ where }: { where: { chequeReview: unknown } }) => where.chequeReview === null
        ? pendingCheque ? [{ idempotencyKey: 'unreviewed' }] : []
        : [payment],
    },
    dealerAllocation: {
      ...harness.fake.dealerAllocation,
      aggregate: async ({ where }: { where: { purchaseId?: string; paymentId?: string | object } }) => ({
        _sum: { amount: harness.allocations.filter((entry) => where.purchaseId
          ? entry.purchaseId === where.purchaseId && (where.paymentId ? Boolean(entry.paymentId) : Boolean(entry.returnId))
          : entry.paymentId === where.paymentId).reduce((sum, entry) => sum.plus(entry.amount), new Prisma.Decimal(0)) },
      }),
    },
    auditLog: {
      ...harness.fake.auditLog,
      findFirst: async () => harness.audits.some((entry) => entry.action === 'DEALER_REVIEWED_CHEQUE_ALLOCATED') ? { id: 'processed' } : null,
    },
  }
  const run = () => allocateReviewedChequePayments(transaction as never, harness.request, harness.shopId, harness.dealerId)
  await run()
  pendingRefund = false
  await run()
  assert.equal(harness.allocations.length, 0)
  pendingCheque = false
  await run()
  await run()
  assert.deepEqual(harness.allocations.map((entry) => [entry.purchaseId, entry.amount.toString()]), [['old', '30']])
})

test('return credit applies to its original purchase before older purchases', async () => {
  const harness = allocationHarness()
  const remaining = await allocateReturnCredit(harness.transaction, harness.request, {
    id: 'return-1', purchaseId: 'new', shopId: harness.shopId, dealerId: harness.dealerId,
  }, new Prisma.Decimal('60.25'))
  assert.deepEqual(harness.allocations.map((entry) => [entry.purchaseId, entry.amount.toString()]), [['new', '50'], ['old', '10.25']])
  assert.equal(harness.purchases[0]?.outstandingAmount.toString(), '59.75')
  assert.equal(harness.purchases[1]?.outstandingAmount.toString(), '0')
  assert.equal(remaining.toString(), '0')
  assert.equal(harness.audits.length, 2)
})

test('purchase balances exclude unconfirmed cheques and cash refunds', () => {
  const purchase = {
    id: 'purchase-1', status: 'RECEIVED' as const, grandTotal: new Prisma.Decimal(100),
    amountPaid: new Prisma.Decimal(40), outstandingAmount: new Prisma.Decimal(30),
    paymentStatus: 'PARTIALLY_PAID' as const, dueDate: null,
  }
  const payment = {
    id: 'payment-1', purchaseId: purchase.id, amount: new Prisma.Decimal(40),
    method: 'CHEQUE', idempotencyKey: 'old-payment', chequeReview: null,
  }
  const refund = { purchaseId: purchase.id, totalValue: new Prisma.Decimal(30), disposition: 'CASH_REFUND', allocationManaged: false }
  const unconfirmed = purchaseFinancialView(purchase, [payment], [refund], [], new Map())
  assert.equal(unconfirmed.amountPaid.toString(), '0')
  assert.equal(unconfirmed.outstandingAmount.toString(), '100')
  assert.equal(unconfirmed.paymentStatus, 'UNPAID')

  const cleared = purchaseFinancialView(purchase, [{ ...payment, chequeReview: { status: 'CLEARED' } }], [refund], [], new Map())
  assert.equal(cleared.amountPaid.toString(), '40')
  assert.equal(cleared.outstandingAmount.toString(), '60')
  assert.equal(cleared.paymentStatus, 'PARTIALLY_PAID')
})

test('split returns cannot create extra credit through rounding', () => {
  const line = {
    quantity: new Prisma.Decimal(3), returnedQty: new Prisma.Decimal('0.5'),
    unitCost: new Prisma.Decimal('0.01'), lineTotal: new Prisma.Decimal('0.03'),
    returnLines: [{ lineTotal: new Prisma.Decimal('0.01') }],
  }
  assert.equal(purchaseReturnLineValue(new Prisma.Decimal('0.5'), line).toString(), '0')
  assert.equal(purchaseReturnLineValue(new Prisma.Decimal('2.5'), line).toString(), '0.02')
  assert.throws(() => purchaseReturnLineValue(new Prisma.Decimal('0.5'), {
    ...line, returnLines: [{ lineTotal: new Prisma.Decimal('0.02') }],
  }), /earlier returns need review/i)
})
