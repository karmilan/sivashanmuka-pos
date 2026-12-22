import { Prisma, Role } from '@prisma/client'
import type { Request } from 'express'
import type { z } from 'zod'
import { writeAudit } from '../lib/audit.js'
import { ApiError } from '../lib/errors.js'
import { prisma } from '../lib/prisma.js'
import { colomboDate, receiveStock, returnPurchasedStock } from './inventory.js'
import type {
  chequeCreateSchema,
  chequeStatusSchema,
  dealerCreateSchema,
  dealerListSchema,
  dealerPaymentSchema,
  dealerPaymentAllocationSchema,
  dealerAllocationReversalSchema,
  dealerChequePaymentReviewSchema,
  dealerUpdateSchema,
  purchaseCreateSchema,
  purchaseListSchema,
  purchaseReceiveSchema,
  purchaseReturnSchema,
  returnCashReviewSchema,
} from '../validation/dealers.js'

type DealerCreate = z.infer<typeof dealerCreateSchema>
type DealerUpdate = z.infer<typeof dealerUpdateSchema>
type DealerList = z.infer<typeof dealerListSchema>
type PurchaseCreate = z.infer<typeof purchaseCreateSchema>
type PurchaseList = z.infer<typeof purchaseListSchema>
type PurchaseReceive = z.infer<typeof purchaseReceiveSchema>
type DealerPayment = z.infer<typeof dealerPaymentSchema>
type DealerPaymentAllocation = z.infer<typeof dealerPaymentAllocationSchema>
type DealerAllocationReversal = z.infer<typeof dealerAllocationReversalSchema>
type DealerChequePaymentReview = z.infer<typeof dealerChequePaymentReviewSchema>
type ChequeCreate = z.infer<typeof chequeCreateSchema>
type ChequeStatus = z.infer<typeof chequeStatusSchema>
type PurchaseReturn = z.infer<typeof purchaseReturnSchema>
type ReturnCashReviewInput = z.infer<typeof returnCashReviewSchema>

function actor(request: Request) {
  if (!request.auth) throw new ApiError(401, 'UNAUTHENTICATED', 'Sign in is required.')
  if (!request.shopMembership) throw new ApiError(403, 'SHOP_FORBIDDEN', 'An active shop membership is required.')
  if (request.shopMembership.role !== Role.OWNER && request.shopMembership.role !== Role.MANAGER) {
    throw new ApiError(403, 'DEALER_FINANCIAL_FORBIDDEN', 'Owner or shop manager access is required.')
  }
  return { actorId: request.auth.userId, shopId: request.shopMembership.shopId }
}

function decimal(value: string, name = 'Amount') {
  try {
    const result = new Prisma.Decimal(value)
    if (!result.isFinite() || result.lt(0)) throw new Error()
    return result
  } catch {
    throw new ApiError(400, 'INVALID_AMOUNT', `${name} must be a valid amount.`)
  }
}

function parseDate(value: string) {
  return new Date(`${value}T00:00:00.000Z`)
}

function chequePaymentOutcome(
  payment: { method: string; idempotencyKey: string; chequeReview: { status: string } | null },
  statuses: Map<string, string>,
) {
  if (payment.method !== 'CHEQUE') return null
  const prefix = 'cleared-cheque-'
  const linked = payment.idempotencyKey.startsWith(prefix)
    ? statuses.get(payment.idempotencyKey.slice(prefix.length))
    : undefined
  return linked ?? payment.chequeReview?.status ?? 'NEEDS_REVIEW'
}

export function purchaseFinancialView<T extends {
  id: string
  status: 'DRAFT' | 'RECEIVED' | 'CANCELLED'
  grandTotal: Prisma.Decimal
  amountPaid: Prisma.Decimal
  outstandingAmount: Prisma.Decimal
  paymentStatus: 'UNPAID' | 'PARTIALLY_PAID' | 'PAID'
  dueDate: Date | null
}>(
  purchase: T,
  payments: Array<{ id: string; purchaseId: string | null; amount: Prisma.Decimal; method: string; idempotencyKey: string; chequeReview: { status: string } | null }>,
  returns: Array<{ purchaseId: string; totalValue: Prisma.Decimal; disposition: string; allocationManaged: boolean }>,
  allocations: Array<{ purchaseId: string; paymentId: string | null; returnId: string | null; amount: Prisma.Decimal; reversedAt: Date | null }>,
  statuses: Map<string, string>,
) {
  if (purchase.status !== 'RECEIVED') return { ...purchase, isOverdue: false }
  const completed = (payment: typeof payments[number]) => {
    const outcome = chequePaymentOutcome(payment, statuses)
    return outcome === null || outcome === 'CLEARED'
  }
  const paymentMap = new Map(payments.map((payment) => [payment.id, payment]))
  let paid = payments.filter((payment) => payment.purchaseId === purchase.id && completed(payment))
    .reduce((total, payment) => total.plus(payment.amount), new Prisma.Decimal(0))
  let credited = returns.filter((entry) => entry.purchaseId === purchase.id
    && !entry.allocationManaged && entry.disposition === 'CREDIT_NOTE')
    .reduce((total, entry) => total.plus(entry.totalValue), new Prisma.Decimal(0))
  for (const allocation of allocations) {
    if (allocation.purchaseId !== purchase.id || allocation.reversedAt) continue
    if (allocation.paymentId) {
      const payment = paymentMap.get(allocation.paymentId)
      if (!payment) throw new ApiError(409, 'ALLOCATION_INCONSISTENT', 'A payment allocation needs account review.')
      if (completed(payment)) paid = paid.plus(allocation.amount)
    } else if (allocation.returnId) {
      credited = credited.plus(allocation.amount)
    }
  }
  const remaining = purchase.grandTotal.minus(paid).minus(credited)
  const outstandingAmount = Prisma.Decimal.max(remaining, 0)
  const paymentStatus = outstandingAmount.isZero() ? 'PAID' : paid.gt(0) ? 'PARTIALLY_PAID' : 'UNPAID'
  const financial = { ...purchase, amountPaid: paid, outstandingAmount, paymentStatus }
  return { ...financial, isOverdue: isPurchaseOverdue(financial) }
}

export function purchaseReturnLineValue(
  quantity: Prisma.Decimal,
  line: { quantity: Prisma.Decimal; returnedQty: Prisma.Decimal; unitCost: Prisma.Decimal; lineTotal: Prisma.Decimal; returnLines: Array<{ lineTotal: Prisma.Decimal }> },
) {
  const alreadyCredited = line.returnLines.reduce((total, entry) => total.plus(entry.lineTotal), new Prisma.Decimal(0))
  const totalReturnedValue = Prisma.Decimal.min(
    line.returnedQty.plus(quantity).times(line.unitCost).toDecimalPlaces(2),
    line.lineTotal,
  )
  const result = totalReturnedValue.minus(alreadyCredited)
  if (result.lt(0)) {
    throw new ApiError(409, 'RETURN_VALUE_INCONSISTENT', 'Earlier returns need review before another return can be recorded.')
  }
  return result
}

export function purchaseInitialPayment(
  subtotal: Prisma.Decimal,
  input: Pick<PurchaseCreate, 'amountPaid' | 'paymentChoice' | 'dueDate'>,
) {
  const enteredAmount = decimal(input.amountPaid, 'Amount paid')
  if (input.paymentChoice === 'CREDIT' && !enteredAmount.isZero()) {
    throw new ApiError(400, 'INVALID_AMOUNT_PAID', 'A credit purchase cannot have an initial payment.')
  }
  if (input.paymentChoice === 'PAID_IN_FULL' && !enteredAmount.isZero() && !enteredAmount.eq(subtotal)) {
    throw new ApiError(400, 'INVALID_AMOUNT_PAID', 'The payment must equal the purchase total.')
  }
  const amountPaid = input.paymentChoice === 'PAID_IN_FULL'
    ? subtotal
    : input.paymentChoice === 'CREDIT'
      ? new Prisma.Decimal(0)
      : enteredAmount
  if (amountPaid.gt(subtotal)) throw new ApiError(400, 'INVALID_AMOUNT_PAID', 'Amount paid cannot exceed the purchase total.')
  const outstanding = subtotal.minus(amountPaid)
  if (input.paymentChoice === 'PARTIALLY_PAID' && (amountPaid.lte(0) || outstanding.lte(0))) {
    throw new ApiError(400, 'INVALID_AMOUNT_PAID', 'Enter a partial payment greater than zero and less than the purchase total.')
  }
  if (outstanding.gt(0) && !input.dueDate) {
    throw new ApiError(400, 'DUE_DATE_REQUIRED', 'Enter a due date for the remaining balance.')
  }
  return { amountPaid, outstanding }
}

export function isPurchaseOverdue(
  purchase: { status: 'DRAFT' | 'RECEIVED' | 'CANCELLED'; outstandingAmount: Prisma.Decimal; dueDate: Date | null },
  now = new Date(),
) {
  return purchase.status === 'RECEIVED'
    && purchase.outstandingAmount.gt(0)
    && purchase.dueDate !== null
    && purchase.dueDate.toISOString().slice(0, 10) < colomboDate(now)
}

async function ledgerBalance(transaction: Prisma.TransactionClient, dealerId: string, shopId: string) {
  const totals = await transaction.dealerLedgerEntry.aggregate({
    where: { dealerId, shopId },
    _sum: { debit: true, credit: true },
  })
  return (totals._sum.debit ?? new Prisma.Decimal(0)).minus(totals._sum.credit ?? new Prisma.Decimal(0))
}

async function lockDealer(transaction: Prisma.TransactionClient, dealerId: string) {
  await transaction.$queryRaw`SELECT "id" FROM "dealers" WHERE "id" = ${dealerId} FOR UPDATE`
}

async function requireReviewedCashRefunds(transaction: Prisma.TransactionClient, shopId: string, dealerId: string) {
  const pending = await transaction.purchaseReturn.findFirst({
    where: { shopId, dealerId, disposition: 'CASH_REFUND', allocationManaged: false, cashReview: null },
    select: { id: true },
  })
  if (pending) {
    throw new ApiError(409, 'CASH_REFUND_REVIEW_REQUIRED', 'Confirm cash received for older refunds before allocating dealer balances.')
  }
}

async function requireReviewedChequePayments(transaction: Prisma.TransactionClient, shopId: string, dealerId: string) {
  const payments = await transaction.dealerPayment.findMany({
    where: { shopId, dealerId, method: 'CHEQUE', chequeReview: null },
    select: { idempotencyKey: true },
  })
  const prefix = 'cleared-cheque-'
  const ids = payments.filter((payment) => payment.idempotencyKey.startsWith(prefix))
    .map((payment) => payment.idempotencyKey.slice(prefix.length))
  const cheques = await transaction.dealerCheque.findMany({
    where: { id: { in: ids }, shopId, dealerId }, select: { id: true },
  })
  const known = new Set(cheques.map((cheque) => cheque.id))
  if (payments.some((payment) => !payment.idempotencyKey.startsWith(prefix) || !known.has(payment.idempotencyKey.slice(prefix.length)))) {
    throw new ApiError(409, 'CHEQUE_REVIEW_REQUIRED', 'Confirm the outcome of older cheque payments before allocating dealer balances.')
  }
}

async function addLedger(
  transaction: Prisma.TransactionClient,
  data: {
    shopId: string
    dealerId: string
    entryType: 'PURCHASE' | 'PAYMENT' | 'CHEQUE_CLEAR' | 'CHEQUE_BOUNCE' | 'CHEQUE_CANCEL' | 'PURCHASE_RETURN' | 'CREDIT_NOTE' | 'ADJUSTMENT'
    referenceId: string
    referenceNo: string
    description: string
    debit?: Prisma.Decimal
    credit?: Prisma.Decimal
  },
) {
  await lockDealer(transaction, data.dealerId)
  const current = await ledgerBalance(transaction, data.dealerId, data.shopId)
  const debit = data.debit ?? new Prisma.Decimal(0)
  const credit = data.credit ?? new Prisma.Decimal(0)
  const runningBalance = current.plus(debit).minus(credit)
  return transaction.dealerLedgerEntry.create({
    data: {
      shopId: data.shopId,
      dealerId: data.dealerId,
      entryType: data.entryType,
      referenceId: data.referenceId,
      referenceNo: data.referenceNo,
      description: data.description,
      debit,
      credit,
      runningBalance,
    },
  })
}

export async function listDealers(request: Request, query: DealerList) {
  const { shopId } = actor(request)
  const where: Prisma.DealerWhereInput = {
    ...(query.active && { active: query.active === 'true' }),
    ...(query.q && {
      OR: [
        { name: { contains: query.q, mode: 'insensitive' } },
        { phone: { contains: query.q, mode: 'insensitive' } },
      ],
    }),
  }
  const dealers = await prisma.dealer.findMany({
    where,
    orderBy: [{ active: 'desc' }, { name: 'asc' }],
  })
  const [unreviewedRefunds, unreviewedCheques, cheques] = await Promise.all([
    prisma.purchaseReturn.findMany({
      where: { shopId, disposition: 'CASH_REFUND', allocationManaged: false, cashReview: null },
      select: { dealerId: true },
    }),
    prisma.dealerPayment.findMany({
      where: { shopId, method: 'CHEQUE', chequeReview: null },
      select: { dealerId: true, idempotencyKey: true },
    }),
    prisma.dealerCheque.findMany({ where: { shopId }, select: { id: true } }),
  ])
  const chequeIds = new Set(cheques.map((cheque) => cheque.id))
  const reviewDealerIds = new Set(unreviewedRefunds.map((entry) => entry.dealerId))
  for (const payment of unreviewedCheques) {
    const prefix = 'cleared-cheque-'
    if (!payment.idempotencyKey.startsWith(prefix) || !chequeIds.has(payment.idempotencyKey.slice(prefix.length))) {
      reviewDealerIds.add(payment.dealerId)
    }
  }
  const balances = await Promise.all(dealers.map(async (dealer) => ({
    dealer,
    balance: await ledgerBalance(prisma, dealer.id, shopId),
  })))
  return { dealers: balances.map(({ dealer, balance }) => ({
    ...dealer,
    outstandingBalance: reviewDealerIds.has(dealer.id) ? null : (balance.lt(0) ? new Prisma.Decimal(0) : balance).toString(),
    balanceNeedsReview: reviewDealerIds.has(dealer.id),
  })) }
}

export async function createDealer(request: Request, input: DealerCreate) {
  const { actorId, shopId } = actor(request)
  const dealer = await prisma.$transaction(async (transaction) => {
    const created = await transaction.dealer.create({
      data: {
        name: input.name,
        phone: input.phone,
        active: input.active,
        contactPerson: input.contactPerson ?? null,
        address: input.address ?? null,
        email: input.email ?? null,
        notes: input.notes ?? null,
      },
    })
    await writeAudit(request, {
      action: 'DEALER_CREATED',
      entity: 'Dealer',
      entityId: created.id,
      shopId,
      metadata: { name: created.name },
    }, transaction)
    return created
  }, { maxWait: 10_000, timeout: 60_000 })
  void actorId
  return { dealer }
}

export async function updateDealer(request: Request, dealerId: string, input: DealerUpdate) {
  const { shopId } = actor(request)
  return prisma.$transaction(async (transaction) => {
    const existing = await transaction.dealer.findUnique({ where: { id: dealerId } })
    if (!existing) throw new ApiError(404, 'DEALER_NOT_FOUND', 'The dealer was not found.')
    const dealer = await transaction.dealer.update({
      where: { id: dealerId },
      data: {
        ...(input.name !== undefined && { name: input.name }),
        ...(input.phone !== undefined && { phone: input.phone }),
        ...(input.active !== undefined && { active: input.active }),
        ...(input.contactPerson !== undefined && { contactPerson: input.contactPerson || null }),
        ...(input.address !== undefined && { address: input.address || null }),
        ...(input.email !== undefined && { email: input.email || null }),
        ...(input.notes !== undefined && { notes: input.notes || null }),
      },
    })
    await writeAudit(request, {
      action: 'DEALER_UPDATED',
      entity: 'Dealer',
      entityId: dealer.id,
      shopId,
      metadata: { name: dealer.name, active: dealer.active },
    }, transaction)
    return { dealer }
  }, { maxWait: 10_000, timeout: 60_000 })
}

export async function listPurchases(request: Request, query: PurchaseList) {
  const { shopId } = actor(request)
  const where: Prisma.PurchaseWhereInput = {
    shopId,
    ...(query.dealerId && { dealerId: query.dealerId }),
    ...(query.status && { status: query.status }),
    ...((query.from || query.to) && {
      purchaseDate: {
        ...(query.from && { gte: parseDate(query.from) }),
        ...(query.to && { lte: parseDate(query.to) }),
      },
    }),
    ...(query.q && {
      OR: [
        { invoiceNumber: { contains: query.q, mode: 'insensitive' } },
        { dealer: { name: { contains: query.q, mode: 'insensitive' } } },
      ],
    }),
  }
  const purchases = await prisma.purchase.findMany({
    where,
    include: {
      dealer: true, lines: true, payments: { include: { chequeReview: true } }, returns: true,
      allocations: { include: { payment: { include: { chequeReview: true } } } },
    },
    orderBy: [{ purchaseDate: 'desc' }, { createdAt: 'desc' }],
  })
  const cheques = await prisma.dealerCheque.findMany({ where: { shopId }, select: { id: true, status: true } })
  const statuses = new Map<string, string>(cheques.map((cheque) => [cheque.id, cheque.status]))
  const result = purchases.map(({ payments, returns, allocations, ...purchase }) => {
    const sources = new Map(payments.map((payment) => [payment.id, payment]))
    for (const allocation of allocations) if (allocation.payment) sources.set(allocation.payment.id, allocation.payment)
    return purchaseFinancialView(purchase, [...sources.values()], returns, allocations, statuses)
  })
  return { purchases: query.paymentStatus ? result.filter((purchase) => purchase.paymentStatus === query.paymentStatus) : result }
}

export async function createPurchase(request: Request, input: PurchaseCreate, idempotencyKey: string) {
  const { actorId, shopId } = actor(request)
  return prisma.$transaction(async (transaction) => {
    const dealer = await transaction.dealer.findFirst({ where: { id: input.dealerId, active: true } })
    if (!dealer) throw new ApiError(404, 'DEALER_NOT_FOUND', 'A valid active dealer is required.')
    const existing = await transaction.purchase.findUnique({
      where: { shopId_idempotencyKey: { shopId, idempotencyKey } },
      include: { lines: true },
    })
    if (existing) {
      const initialPayment = existing.status === 'RECEIVED'
        ? await transaction.dealerPayment.findUnique({
          where: { shopId_idempotencyKey: { shopId, idempotencyKey: `purchase-paid-${existing.id}` } },
        })
        : null
      const originalAmountPaid = existing.status === 'RECEIVED'
        ? initialPayment?.amount ?? new Prisma.Decimal(0)
        : existing.amountPaid
      const requestedAmountPaid = purchaseInitialPayment(existing.grandTotal, input).amountPaid
      const matches = existing.createdById === actorId && existing.dealerId === input.dealerId
        && existing.invoiceNumber === input.invoiceNumber && existing.purchaseDate.toISOString().slice(0, 10) === input.purchaseDate
        && existing.notes === (input.notes ?? null) && originalAmountPaid.eq(requestedAmountPaid)
        && (input.dueDate !== undefined
          ? existing.dueDate?.toISOString().slice(0, 10) === input.dueDate
          : existing.dueDate === null || existing.status === 'RECEIVED')
        && existing.lines.length === input.lines.length
        && existing.lines.every((line) => input.lines.some((item) =>
          line.productId === item.productId && line.quantity.eq(item.quantity) && line.unitCost.eq(item.unitCost)
          && (line.expiryDate?.toISOString().slice(0, 10) ?? null) === (item.expiryDate ?? null)
          && line.batchCode === (item.batchCode ?? null)))
      if (!matches) throw new ApiError(409, 'IDEMPOTENCY_KEY_REUSED', 'This purchase request was already used for different details.')
      return { purchase: existing }
    }

    const productIds = input.lines.map((line) => line.productId)
    const products = await transaction.product.findMany({
      where: { id: { in: productIds }, active: true },
    })
    if (products.length !== productIds.length) throw new ApiError(409, 'PRODUCT_UNAVAILABLE', 'One or more products are unavailable.')
    const productMap = new Map(products.map((product) => [product.id, product]))
    let subtotal = new Prisma.Decimal(0)
    const lines = input.lines.map((line) => {
      const product = productMap.get(line.productId)!
      const quantity = decimal(line.quantity, 'Quantity')
      const unitCost = decimal(line.unitCost, 'Unit cost')
      if (quantity.lte(0)) throw new ApiError(400, 'INVALID_QUANTITY', 'Quantity must be greater than zero.')
      if (!quantity.eq(quantity.toDecimalPlaces(product.quantityPrecision))) {
        throw new ApiError(400, 'INVALID_QUANTITY_PRECISION', `Quantity supports at most ${product.quantityPrecision} decimal places.`)
      }
      const lineTotal = quantity.times(unitCost).toDecimalPlaces(2)
      subtotal = subtotal.plus(lineTotal)
      return { product, quantity, unitCost, lineTotal, expiryDate: line.expiryDate, batchCode: line.batchCode }
    })
    const { amountPaid, outstanding } = purchaseInitialPayment(subtotal, input)
    const purchase = await transaction.purchase.create({
      data: {
        shopId,
        dealerId: dealer.id,
        createdById: actorId,
        invoiceNumber: input.invoiceNumber,
        purchaseDate: parseDate(input.purchaseDate),
        dueDate: input.dueDate ? parseDate(input.dueDate) : null,
        subtotal,
        grandTotal: subtotal,
        amountPaid,
        outstandingAmount: outstanding,
        ...(input.notes !== undefined && { notes: input.notes }),
        idempotencyKey,
        lines: {
          create: lines.map((line) => ({
            productId: line.product.id,
            productName: line.product.name,
            sku: line.product.sku,
            baseUnit: line.product.baseUnit,
            quantity: line.quantity,
            unitCost: line.unitCost,
            lineTotal: line.lineTotal,
            expiryDate: line.expiryDate ? parseDate(line.expiryDate) : null,
            batchCode: line.batchCode ?? null,
          })),
        },
      },
      include: { dealer: true, lines: true },
    })
    await writeAudit(request, {
      action: 'PURCHASE_DRAFT_CREATED',
      entity: 'Purchase',
      entityId: purchase.id,
      shopId,
      metadata: { dealerId: dealer.id, invoiceNumber: purchase.invoiceNumber, grandTotal: subtotal.toString() },
    }, transaction)
    return { purchase }
  }, { maxWait: 10_000, timeout: 60_000 })
}

export async function receivePurchase(request: Request, purchaseId: string, input: PurchaseReceive = {}) {
  const { actorId, shopId } = actor(request)
  return prisma.$transaction(async (transaction) => {
    let purchase = await transaction.purchase.findFirst({
      where: { id: purchaseId, shopId },
      include: { lines: true, dealer: true },
    })
    if (!purchase) throw new ApiError(404, 'PURCHASE_NOT_FOUND', 'The purchase was not found.')
    await lockDealer(transaction, purchase.dealerId)
    if (purchase.status === 'RECEIVED') return { purchase }
    if (purchase.status !== 'DRAFT') throw new ApiError(409, 'PURCHASE_NOT_RECEIVABLE', 'This purchase cannot be received.')
    const dueDate = input.dueDate ? parseDate(input.dueDate) : purchase.dueDate
    if (dueDate && dueDate < purchase.purchaseDate) {
      throw new ApiError(400, 'INVALID_DUE_DATE', 'Due date cannot be before the purchase date.')
    }
    const payment = input.paymentChoice
      ? purchaseInitialPayment(purchase.grandTotal, {
        paymentChoice: input.paymentChoice, amountPaid: input.amountPaid ?? '0',
        ...(dueDate && { dueDate: dueDate.toISOString().slice(0, 10) }),
      })
      : { amountPaid: purchase.amountPaid, outstanding: purchase.outstandingAmount }
    if (payment.outstanding.gt(0) && !dueDate) {
      throw new ApiError(400, 'DUE_DATE_REQUIRED', 'Enter a due date for the remaining balance.')
    }

    const claimed = await transaction.purchase.updateMany({
      where: { id: purchase.id, shopId, status: 'DRAFT' },
      data: { status: 'RECEIVED', receivedAt: new Date(), dueDate, amountPaid: payment.amountPaid, outstandingAmount: payment.outstanding },
    })
    if (claimed.count !== 1) {
      purchase = await transaction.purchase.findFirst({
        where: { id: purchaseId, shopId },
        include: { lines: true, dealer: true },
      })
      if (purchase?.status === 'RECEIVED') return { purchase }
      throw new ApiError(409, 'PURCHASE_RECEIPT_CONFLICT', 'This purchase is no longer available to receive.')
    }

    for (const line of [...purchase.lines].sort((a, b) => a.productId.localeCompare(b.productId))) {
      const receipt = await receiveStock(
        request,
        shopId,
        line.productId,
        {
          quantity: line.quantity.toString(),
          expiryDate: line.expiryDate ? line.expiryDate.toISOString().slice(0, 10) : undefined,
          batchCode: line.batchCode ?? undefined,
        },
        (operation) => operation(transaction),
      )
      const movementId = receipt.movementIds[0]
      if (movementId) {
        const movement = await transaction.stockMovement.findUnique({
          where: { id: movementId },
          select: { batchId: true },
        })
        if (movement?.batchId) {
          await transaction.purchaseLine.update({
            where: { id: line.id },
            data: { batchId: movement.batchId },
          })
        }
      }
    }
    await addLedger(transaction, {
      shopId,
      dealerId: purchase.dealerId,
      entryType: 'PURCHASE',
      referenceId: purchase.id,
      referenceNo: purchase.invoiceNumber,
      description: `Purchase invoice ${purchase.invoiceNumber}`,
      debit: purchase.grandTotal,
    })
    if (payment.amountPaid.gt(0)) {
      await transaction.dealerPayment.create({
        data: {
          shopId,
          dealerId: purchase.dealerId,
          purchaseId: purchase.id,
          createdById: actorId,
          paymentDate: purchase.purchaseDate,
          amount: payment.amountPaid,
          method: input.paymentMethod ?? 'CASH',
          reference: purchase.invoiceNumber,
          idempotencyKey: `purchase-paid-${purchase.id}`,
        },
      })
      await addLedger(transaction, {
        shopId,
        dealerId: purchase.dealerId,
        entryType: 'PAYMENT',
        referenceId: purchase.id,
        referenceNo: purchase.invoiceNumber,
        description: `Payment recorded for purchase ${purchase.invoiceNumber}`,
        credit: payment.amountPaid,
      })
      await reconcilePurchasePaymentStatus(transaction, purchase.id)
    } else {
      await reconcilePurchasePaymentStatus(transaction, purchase.id)
    }
    const received = await transaction.purchase.findUnique({
      where: { id: purchase.id },
      include: { dealer: true, lines: true },
    })
    if (!received) throw new ApiError(404, 'PURCHASE_NOT_FOUND', 'The purchase was not found after receiving goods.')
    await writeAudit(request, {
      action: 'PURCHASE_RECEIVED',
      entity: 'Purchase',
      entityId: purchase.id,
      shopId,
      metadata: { invoiceNumber: purchase.invoiceNumber, lineCount: purchase.lines.length },
    }, transaction)
    return { purchase: received }
  }, { maxWait: 10_000, timeout: 60_000 })
}

export async function setMissingPurchaseDueDate(request: Request, purchaseId: string, input: { dueDate: string }) {
  const { shopId } = actor(request)
  return prisma.$transaction(async (transaction) => {
    let purchase = await transaction.purchase.findFirst({ where: { id: purchaseId, shopId } })
    if (!purchase) throw new ApiError(404, 'PURCHASE_NOT_FOUND', 'The purchase was not found.')
    await lockDealer(transaction, purchase.dealerId)
    purchase = await transaction.purchase.findFirst({ where: { id: purchaseId, shopId } })
    if (!purchase) throw new ApiError(404, 'PURCHASE_NOT_FOUND', 'The purchase was not found.')
    const dueDate = parseDate(input.dueDate)
    if (dueDate < purchase.purchaseDate) throw new ApiError(400, 'INVALID_DUE_DATE', 'Due date cannot be before the purchase date.')
    if (purchase.dueDate) {
      if (purchase.dueDate.getTime() === dueDate.getTime()) return { purchase }
      throw new ApiError(409, 'DUE_DATE_ALREADY_SET', 'This purchase already has a due date.')
    }
    if (purchase.status !== 'RECEIVED') {
      throw new ApiError(409, 'DUE_DATE_NOT_REQUIRED', 'Only received purchases can be updated here.')
    }
    const updated = await transaction.purchase.update({ where: { id: purchase.id }, data: { dueDate } })
    await writeAudit(request, {
      action: 'PURCHASE_DUE_DATE_SET', entity: 'Purchase', entityId: purchase.id, shopId,
      metadata: { dueDate: input.dueDate },
    }, transaction)
    return { purchase: updated }
  }, { maxWait: 10_000, timeout: 60_000 })
}

export async function recordDealerPayment(request: Request, input: DealerPayment, idempotencyKey: string) {
  const { actorId, shopId } = actor(request)
  return prisma.$transaction(async (transaction) => {
    const dealer = await transaction.dealer.findUnique({ where: { id: input.dealerId } })
    if (!dealer || !dealer.active) throw new ApiError(404, 'DEALER_NOT_FOUND', 'The dealer was not found.')
    await lockDealer(transaction, dealer.id)
    const existing = await transaction.dealerPayment.findUnique({
      where: { shopId_idempotencyKey: { shopId, idempotencyKey } },
    })
    const amount = decimal(input.amount)
    if (existing) {
      if (existing.createdById !== actorId || existing.dealerId !== input.dealerId || existing.purchaseId !== null || !existing.amount.eq(amount)
        || existing.method !== input.method || existing.paymentDate.toISOString().slice(0, 10) !== input.paymentDate
        || existing.reference !== (input.reference ?? null) || existing.notes !== (input.notes ?? null)) {
        throw new ApiError(409, 'IDEMPOTENCY_KEY_REUSED', 'This payment request was already used for different details.')
      }
      return { payment: existing }
    }
    if (amount.lte(0)) throw new ApiError(400, 'INVALID_AMOUNT', 'Payment amount must be greater than zero.')
    if (input.method === 'CHEQUE') {
      throw new ApiError(400, 'USE_CHEQUE_RECORD', 'Record a cheque as pending before clearing it.')
    }
    if (input.purchaseId) {
      throw new ApiError(400, 'PAYMENT_USES_OLDEST_PURCHASE', 'Dealer payments are applied to the oldest outstanding purchases.')
    }
    await requireReviewedCashRefunds(transaction, shopId, dealer.id)
    await requireReviewedChequePayments(transaction, shopId, dealer.id)
    await allocateLegacyCreditNotes(transaction, request, shopId, dealer.id)
    const payment = await transaction.dealerPayment.create({
      data: {
        shopId, dealerId: dealer.id,
        createdById: actorId, paymentDate: parseDate(input.paymentDate),
        amount, method: input.method,
        reference: input.reference ?? null,
        notes: input.notes ?? null,
        idempotencyKey,
      },
    })
    await addLedger(transaction, {
      shopId, dealerId: dealer.id, entryType: 'PAYMENT',
      referenceId: payment.id, referenceNo: input.reference ?? payment.id,
      description: `Dealer payment by ${input.method === 'BANK_TRANSFER' ? 'bank transfer' : 'cash'}`,
      credit: amount,
    })
    await allocatePaymentOldestFirst(transaction, request, payment, amount)
    await writeAudit(request, {
      action: 'DEALER_PAYMENT_RECORDED',
      entity: 'DealerPayment',
      entityId: payment.id,
      shopId,
      metadata: { dealerId: dealer.id, amount: amount.toString(), method: input.method },
    }, transaction)
    return { payment }
  }, { maxWait: 10_000, timeout: 60_000 })
}

async function reconcilePurchasePaymentStatus(transaction: Prisma.TransactionClient, purchaseId: string) {
  const purchase = await transaction.purchase.findUnique({ where: { id: purchaseId } })
  if (!purchase) return
  const clearedCheques = await transaction.dealerCheque.findMany({
    where: { shopId: purchase.shopId, dealerId: purchase.dealerId, status: 'CLEARED' },
    select: { id: true },
  })
  const payments = await transaction.dealerPayment.aggregate({
    where: {
      purchaseId,
      OR: [
        { method: { not: 'CHEQUE' } },
        { method: 'CHEQUE', idempotencyKey: { in: clearedCheques.map((cheque) => `cleared-cheque-${cheque.id}`) } },
        { method: 'CHEQUE', chequeReview: { is: { status: 'CLEARED' } } },
      ],
    },
    _sum: { amount: true },
  })
  const returns = await transaction.purchaseReturn.aggregate({
    where: { purchaseId, allocationManaged: false, disposition: 'CREDIT_NOTE' },
    _sum: { totalValue: true },
  })
  const allocatedPayments = await transaction.dealerAllocation.aggregate({
    where: { purchaseId, paymentId: { not: null }, reversedAt: null },
    _sum: { amount: true },
  })
  const paid = (payments._sum.amount ?? new Prisma.Decimal(0)).plus(allocatedPayments._sum.amount ?? 0)
  const allocatedReturns = await transaction.dealerAllocation.aggregate({
    where: { purchaseId, returnId: { not: null }, reversedAt: null },
    _sum: { amount: true },
  })
  const returned = (returns._sum.totalValue ?? new Prisma.Decimal(0)).plus(allocatedReturns._sum.amount ?? 0)
  const outstanding = purchase.grandTotal.minus(paid).minus(returned)
  const paymentStatus = outstanding.lte(0) ? 'PAID' : paid.gt(0) ? 'PARTIALLY_PAID' : 'UNPAID'
  await transaction.purchase.update({
    where: { id: purchaseId },
    data: { amountPaid: paid, outstandingAmount: outstanding.gt(0) ? outstanding : new Prisma.Decimal(0), paymentStatus },
  })
}

async function refreshDealerPurchaseBalances(transaction: Prisma.TransactionClient, shopId: string, dealerId: string) {
  const purchases = await transaction.purchase.findMany({
    where: { shopId, dealerId, status: 'RECEIVED' },
    select: { id: true },
    orderBy: [{ purchaseDate: 'asc' }, { createdAt: 'asc' }, { id: 'asc' }],
  })
  for (const purchase of purchases) await reconcilePurchasePaymentStatus(transaction, purchase.id)
}

export async function allocatePaymentOldestFirst(
  transaction: Prisma.TransactionClient,
  request: Request,
  payment: { id: string; shopId: string; dealerId: string },
  amount: Prisma.Decimal,
  preferredPurchaseId?: string | null,
) {
  const { actorId } = actor(request)
  await refreshDealerPurchaseBalances(transaction, payment.shopId, payment.dealerId)
  const purchases = await transaction.purchase.findMany({
    where: { shopId: payment.shopId, dealerId: payment.dealerId, status: 'RECEIVED', outstandingAmount: { gt: 0 } },
    orderBy: [{ purchaseDate: 'asc' }, { createdAt: 'asc' }, { id: 'asc' }],
  })
  const preferred = purchases.find((purchase) => purchase.id === preferredPurchaseId)
  const ordered = preferred ? [preferred, ...purchases.filter((purchase) => purchase.id !== preferred.id)] : purchases
  let remaining = amount
  for (const purchase of ordered) {
    if (remaining.isZero()) break
    const allocated = Prisma.Decimal.min(remaining, purchase.outstandingAmount)
    const allocation = await transaction.dealerAllocation.create({
      data: {
        shopId: payment.shopId, dealerId: payment.dealerId, purchaseId: purchase.id,
        paymentId: payment.id, amount: allocated, createdById: actorId,
        requestKey: `payment-${payment.id}`,
      },
    })
    await reconcilePurchasePaymentStatus(transaction, purchase.id)
    await writeAudit(request, {
      action: 'DEALER_PAYMENT_ALLOCATED', entity: 'DealerAllocation', entityId: allocation.id,
      shopId: payment.shopId, metadata: { paymentId: payment.id, purchaseId: purchase.id, amount: allocated.toString() },
    }, transaction)
    remaining = remaining.minus(allocated)
  }
  return remaining
}

export async function allocateReturnCredit(
  transaction: Prisma.TransactionClient,
  request: Request,
  purchaseReturn: { id: string; shopId: string; dealerId: string; purchaseId: string },
  credit: Prisma.Decimal,
) {
  const { actorId } = actor(request)
  await refreshDealerPurchaseBalances(transaction, purchaseReturn.shopId, purchaseReturn.dealerId)
  const purchases = await transaction.purchase.findMany({
    where: { shopId: purchaseReturn.shopId, dealerId: purchaseReturn.dealerId, status: 'RECEIVED', outstandingAmount: { gt: 0 } },
    orderBy: [{ purchaseDate: 'asc' }, { createdAt: 'asc' }, { id: 'asc' }],
  })
  const original = purchases.find((purchase) => purchase.id === purchaseReturn.purchaseId)
  const ordered = original ? [original, ...purchases.filter((purchase) => purchase.id !== original.id)] : purchases
  let remaining = credit
  for (const purchase of ordered) {
    if (remaining.isZero()) break
    const amount = Prisma.Decimal.min(remaining, purchase.outstandingAmount)
    const allocation = await transaction.dealerAllocation.create({
      data: {
        shopId: purchaseReturn.shopId, dealerId: purchaseReturn.dealerId, purchaseId: purchase.id,
        returnId: purchaseReturn.id, amount, createdById: actorId, requestKey: `return-${purchaseReturn.id}`,
      },
    })
    await reconcilePurchasePaymentStatus(transaction, purchase.id)
    await writeAudit(request, {
      action: 'DEALER_CREDIT_ALLOCATED', entity: 'DealerAllocation', entityId: allocation.id,
      shopId: purchaseReturn.shopId,
      metadata: { returnId: purchaseReturn.id, purchaseId: purchase.id, amount: amount.toString() },
    }, transaction)
    remaining = remaining.minus(amount)
  }
  return remaining
}

async function allocateLegacyCreditNotes(
  transaction: Prisma.TransactionClient,
  request: Request,
  shopId: string,
  dealerId: string,
) {
  const entries = await transaction.purchaseReturn.findMany({
    where: { shopId, dealerId, disposition: 'CREDIT_NOTE', allocationManaged: false },
    orderBy: [{ returnDate: 'asc' }, { createdAt: 'asc' }, { id: 'asc' }],
  })
  if (!entries.length) return 0
  await transaction.purchaseReturn.updateMany({
    where: { id: { in: entries.map((entry) => entry.id) }, shopId, dealerId, allocationManaged: false },
    data: { allocationManaged: true },
  })
  for (const purchaseId of new Set(entries.map((entry) => entry.purchaseId))) {
    await reconcilePurchasePaymentStatus(transaction, purchaseId)
  }
  for (const entry of entries) {
    await allocateReturnCredit(transaction, request, entry, entry.totalValue)
    await writeAudit(request, {
      action: 'DEALER_LEGACY_CREDIT_ALLOCATED', entity: 'PurchaseReturn', entityId: entry.id, shopId,
      metadata: { totalValue: entry.totalValue.toString() },
    }, transaction)
  }
  return entries.length
}

export async function allocateReviewedChequePayments(
  transaction: Prisma.TransactionClient,
  request: Request,
  shopId: string,
  dealerId: string,
) {
  const pendingRefund = await transaction.purchaseReturn.findFirst({
    where: { shopId, dealerId, disposition: 'CASH_REFUND', allocationManaged: false }, select: { id: true },
  })
  if (pendingRefund) return
  const unreviewed = await transaction.dealerPayment.findMany({
    where: { shopId, dealerId, method: 'CHEQUE', chequeReview: null }, select: { idempotencyKey: true },
  })
  const prefix = 'cleared-cheque-'
  const chequeIds = unreviewed.filter((payment) => payment.idempotencyKey.startsWith(prefix))
    .map((payment) => payment.idempotencyKey.slice(prefix.length))
  const linked = await transaction.dealerCheque.findMany({ where: { shopId, dealerId, id: { in: chequeIds } }, select: { id: true } })
  const known = new Set(linked.map((cheque) => cheque.id))
  if (unreviewed.some((payment) => !payment.idempotencyKey.startsWith(prefix) || !known.has(payment.idempotencyKey.slice(prefix.length)))) return

  await allocateLegacyCreditNotes(transaction, request, shopId, dealerId)
  const payments = await transaction.dealerPayment.findMany({
    where: { shopId, dealerId, method: 'CHEQUE', purchaseId: null, chequeReview: { is: { status: 'CLEARED' } } },
    orderBy: [{ paymentDate: 'asc' }, { createdAt: 'asc' }, { id: 'asc' }],
  })
  for (const payment of payments) {
    const processed = await transaction.auditLog.findFirst({
      where: { shopId, entity: 'DealerPayment', entityId: payment.id, action: 'DEALER_REVIEWED_CHEQUE_ALLOCATED' },
      select: { id: true },
    })
    if (processed) continue
    const allocated = await transaction.dealerAllocation.aggregate({
      where: { shopId, paymentId: payment.id, reversedAt: null }, _sum: { amount: true },
    })
    const remaining = payment.amount.minus(allocated._sum.amount ?? 0)
    if (remaining.lt(0)) throw new ApiError(409, 'ALLOCATION_INCONSISTENT', 'A cheque allocation needs account review.')
    await allocatePaymentOldestFirst(transaction, request, payment, remaining)
    await writeAudit(request, {
      action: 'DEALER_REVIEWED_CHEQUE_ALLOCATED', entity: 'DealerPayment', entityId: payment.id, shopId,
    }, transaction)
  }
}

export async function applyLegacyCreditNotes(request: Request, dealerId: string) {
  const { shopId } = actor(request)
  return prisma.$transaction(async (transaction) => {
    const dealer = await transaction.dealer.findUnique({ where: { id: dealerId }, select: { id: true } })
    if (!dealer) throw new ApiError(404, 'DEALER_NOT_FOUND', 'The dealer was not found.')
    await lockDealer(transaction, dealerId)
    await requireReviewedCashRefunds(transaction, shopId, dealerId)
    await requireReviewedChequePayments(transaction, shopId, dealerId)
    const count = await allocateLegacyCreditNotes(transaction, request, shopId, dealerId)
    return { count }
  }, { maxWait: 10_000, timeout: 60_000 })
}

export async function allocateExistingDealerPayment(
  request: Request,
  paymentId: string,
  input: DealerPaymentAllocation,
  idempotencyKey: string,
) {
  const { actorId, shopId } = actor(request)
  return prisma.$transaction(async (transaction) => {
    const payment = await transaction.dealerPayment.findFirst({ where: { id: paymentId, shopId } })
    if (!payment) throw new ApiError(404, 'PAYMENT_NOT_FOUND', 'The payment was not found.')
    await transaction.$queryRaw`
      SELECT 1 AS "lockAcquired"
      FROM (SELECT pg_advisory_xact_lock(hashtext(${`dealer-allocation:${shopId}`}), hashtext(${idempotencyKey}))) AS "advisoryLock"
    `
    await lockDealer(transaction, payment.dealerId)
    const prior = await transaction.dealerAllocation.findMany({ where: { shopId, requestKey: idempotencyKey } })
    if (prior.length) {
      const matches = prior.length === input.allocations.length && prior.every((entry) =>
        entry.paymentId === payment.id && entry.createdById === actorId
        && input.allocations.some((item) => item.purchaseId === entry.purchaseId && entry.amount.eq(item.amount)))
      if (!matches) throw new ApiError(409, 'IDEMPOTENCY_KEY_REUSED', 'This allocation request was already used for different details.')
      return { allocations: prior }
    }
    if (payment.purchaseId) throw new ApiError(409, 'PAYMENT_ALREADY_LINKED', 'This payment is already linked to a purchase.')
    await requireReviewedCashRefunds(transaction, shopId, payment.dealerId)
    await requireReviewedChequePayments(transaction, shopId, payment.dealerId)
    await allocateLegacyCreditNotes(transaction, request, shopId, payment.dealerId)
    await refreshDealerPurchaseBalances(transaction, shopId, payment.dealerId)
    if (payment.method === 'CHEQUE' && payment.idempotencyKey.startsWith('cleared-cheque-')) {
      const chequeId = payment.idempotencyKey.slice('cleared-cheque-'.length)
      const cheque = await transaction.dealerCheque.findFirst({ where: { id: chequeId, shopId, dealerId: payment.dealerId } })
      if (cheque && cheque.status !== 'CLEARED') throw new ApiError(409, 'CHEQUE_NOT_CLEARED', 'This cheque is not a completed payment.')
      if (!cheque) {
        const review = await transaction.dealerPaymentChequeReview.findUnique({ where: { paymentId } })
        if (!review || review.status !== 'CLEARED') throw new ApiError(409, 'CHEQUE_NOT_CLEARED', 'This cheque is not a completed payment.')
      }
    } else if (payment.method === 'CHEQUE') {
      const review = await transaction.dealerPaymentChequeReview.findUnique({ where: { paymentId } })
      if (!review || review.status !== 'CLEARED') throw new ApiError(409, 'CHEQUE_NOT_CLEARED', 'This cheque is not a completed payment.')
    }
    const allocated = await transaction.dealerAllocation.aggregate({
      where: { paymentId, shopId, reversedAt: null }, _sum: { amount: true },
    })
    let remaining = payment.amount.minus(allocated._sum.amount ?? 0)
    const result = []
    for (const item of input.allocations) {
      const amount = decimal(item.amount)
      if (amount.lte(0) || amount.gt(remaining)) {
        throw new ApiError(409, 'ALLOCATION_EXCEEDS_PAYMENT', 'The allocation must be greater than zero and no more than the remaining payment.')
      }
      const purchase = await transaction.purchase.findFirst({
        where: { id: item.purchaseId, shopId, dealerId: payment.dealerId, status: 'RECEIVED' },
      })
      if (!purchase) throw new ApiError(404, 'PURCHASE_NOT_FOUND', 'The purchase was not found for this dealer and shop.')
      if (amount.gt(purchase.outstandingAmount)) {
        throw new ApiError(409, 'ALLOCATION_EXCEEDS_PURCHASE', 'The allocation is more than the purchase balance.')
      }
      const allocation = await transaction.dealerAllocation.create({
        data: { shopId, dealerId: payment.dealerId, paymentId, purchaseId: purchase.id, amount, createdById: actorId, requestKey: idempotencyKey },
      })
      await reconcilePurchasePaymentStatus(transaction, purchase.id)
      await writeAudit(request, {
        action: 'DEALER_PAYMENT_ALLOCATED', entity: 'DealerAllocation', entityId: allocation.id, shopId,
        metadata: { paymentId, purchaseId: purchase.id, amount: amount.toString() },
      }, transaction)
      result.push(allocation)
      remaining = remaining.minus(amount)
    }
    return { allocations: result }
  }, { maxWait: 10_000, timeout: 60_000 })
}

export async function reverseDealerPaymentAllocation(request: Request, allocationId: string, input: DealerAllocationReversal) {
  const { actorId, shopId } = actor(request)
  return prisma.$transaction(async (transaction) => {
    let allocation = await transaction.dealerAllocation.findFirst({ where: { id: allocationId, shopId } })
    if (!allocation) throw new ApiError(404, 'ALLOCATION_NOT_FOUND', 'The allocation was not found.')
    await lockDealer(transaction, allocation.dealerId)
    allocation = await transaction.dealerAllocation.findFirst({ where: { id: allocationId, shopId } })
    if (!allocation) throw new ApiError(404, 'ALLOCATION_NOT_FOUND', 'The allocation was not found.')
    if (!allocation.paymentId) throw new ApiError(409, 'ALLOCATION_NOT_REVERSIBLE', 'This is not a payment allocation.')
    if (allocation.reversedAt) {
      if (allocation.reversedById !== actorId || allocation.reversalReason !== input.reason) {
        throw new ApiError(409, 'ALLOCATION_ALREADY_REVERSED', 'This allocation has already been reversed.')
      }
      return { allocation }
    }
    const reversed = await transaction.dealerAllocation.update({
      where: { id: allocation.id },
      data: { reversedAt: new Date(), reversedById: actorId, reversalReason: input.reason },
    })
    await reconcilePurchasePaymentStatus(transaction, allocation.purchaseId)
    await writeAudit(request, {
      action: 'DEALER_ALLOCATION_REVERSED', entity: 'DealerAllocation', entityId: allocation.id, shopId,
      metadata: { paymentId: allocation.paymentId, purchaseId: allocation.purchaseId, amount: allocation.amount.toString(), reason: input.reason },
    }, transaction)
    return { allocation: reversed }
  }, { maxWait: 10_000, timeout: 60_000 })
}

export async function listCheques(request: Request, query: { status?: 'PENDING' | 'CLEARED' | 'BOUNCED' | 'CANCELLED'; q?: string }) {
  const { shopId } = actor(request)
  return {
    cheques: await prisma.dealerCheque.findMany({
      where: {
        shopId,
        ...(query.status && { status: query.status }),
        ...(query.q && {
          OR: [
            { chequeNumber: { contains: query.q, mode: 'insensitive' } },
            { bankName: { contains: query.q, mode: 'insensitive' } },
            { dealer: { name: { contains: query.q, mode: 'insensitive' } } },
          ],
        }),
      },
      include: { dealer: true },
      orderBy: [{ recordedDate: 'desc' }, { createdAt: 'desc' }],
    }),
  }
}

export async function recordCheque(request: Request, input: ChequeCreate, idempotencyKey: string) {
  const { actorId, shopId } = actor(request)
  return prisma.$transaction(async (transaction) => {
    const dealer = await transaction.dealer.findUnique({ where: { id: input.dealerId } })
    if (!dealer || !dealer.active) throw new ApiError(404, 'DEALER_NOT_FOUND', 'The dealer was not found.')
    await lockDealer(transaction, dealer.id)
    const amount = decimal(input.amount)
    const existing = await transaction.dealerCheque.findUnique({
      where: { shopId_idempotencyKey: { shopId, idempotencyKey } },
    })
    if (existing) {
      if (existing.createdById !== actorId || existing.dealerId !== input.dealerId
        || existing.purchaseId !== (input.purchaseId ?? null) || existing.chequeNumber !== input.chequeNumber
        || existing.bankName !== input.bankName || !existing.amount.eq(amount)
        || existing.chequeDate.toISOString().slice(0, 10) !== input.chequeDate
        || existing.recordedDate.toISOString().slice(0, 10) !== input.recordedDate
        || existing.notes !== (input.notes ?? null)) {
        throw new ApiError(409, 'IDEMPOTENCY_KEY_REUSED', 'This cheque request was already used for different details.')
      }
      return { cheque: existing }
    }
    if (amount.lte(0)) throw new ApiError(400, 'INVALID_AMOUNT', 'Cheque amount must be greater than zero.')
    if (input.purchaseId) {
      await refreshDealerPurchaseBalances(transaction, shopId, dealer.id)
      await transaction.$queryRaw`
        SELECT "id"
        FROM "purchases"
        WHERE "id" = ${input.purchaseId}
          AND "shop_id" = ${shopId}
        FOR UPDATE
      `
      const purchase = await transaction.purchase.findFirst({
        where: { id: input.purchaseId, shopId, dealerId: dealer.id, status: 'RECEIVED' },
      })
      if (!purchase) throw new ApiError(404, 'PURCHASE_NOT_FOUND', 'The purchase was not found for this dealer.')
      const pending = await transaction.dealerCheque.aggregate({
        where: { purchaseId: purchase.id, status: 'PENDING' },
        _sum: { amount: true },
      })
      const pendingAmount = pending._sum.amount ?? new Prisma.Decimal(0)
      if (pendingAmount.plus(amount).gt(purchase.outstandingAmount)) {
        throw new ApiError(409, 'CHEQUE_EXCEEDS_BALANCE', 'Cheque amount exceeds the purchase outstanding balance.')
      }
    }
    const cheque = await transaction.dealerCheque.create({
      data: {
        shopId,
        dealerId: dealer.id,
        purchaseId: input.purchaseId ?? null,
        createdById: actorId,
        chequeNumber: input.chequeNumber,
        bankName: input.bankName,
        chequeDate: parseDate(input.chequeDate),
        recordedDate: parseDate(input.recordedDate),
        amount,
        idempotencyKey,
        notes: input.notes ?? null,
      },
    })
    await writeAudit(request, {
      action: 'DEALER_CHEQUE_RECORDED',
      entity: 'DealerCheque',
      entityId: cheque.id,
      shopId,
      metadata: { dealerId: dealer.id, chequeNumber: cheque.chequeNumber, amount: amount.toString() },
    }, transaction)
    return { cheque }
  }, { maxWait: 10_000, timeout: 60_000 })
}

export async function changeChequeStatus(request: Request, chequeId: string, input: ChequeStatus) {
  const { actorId, shopId } = actor(request)
  return prisma.$transaction(async (transaction) => {
    let cheque = await transaction.dealerCheque.findFirst({ where: { id: chequeId, shopId } })
    if (!cheque) throw new ApiError(404, 'CHEQUE_NOT_FOUND', 'The cheque was not found.')
    await lockDealer(transaction, cheque.dealerId)
    cheque = await transaction.dealerCheque.findFirst({ where: { id: chequeId, shopId } })
    if (!cheque) throw new ApiError(404, 'CHEQUE_NOT_FOUND', 'The cheque was not found.')
    if (cheque.status === input.status) return { cheque }
    if (cheque.status !== 'PENDING' && !(cheque.status === 'CLEARED' && input.status !== 'CLEARED')) {
      throw new ApiError(409, 'CHEQUE_STATUS_CONFLICT', 'This cheque status cannot be changed.')
    }
    const previousStatus = cheque.status

    const claimed = await transaction.dealerCheque.updateMany({
      where: { id: cheque.id, shopId, status: previousStatus },
      data: {
        status: input.status,
        statusChangedAt: new Date(),
        statusChangedById: actorId,
        ...(input.notes !== undefined && { notes: input.notes }),
      },
    })
    if (claimed.count !== 1) {
      throw new ApiError(409, 'CHEQUE_STATUS_CONFLICT', 'This cheque status changed; please retry.')
    }

    if (input.status === 'CLEARED') {
      await requireReviewedCashRefunds(transaction, shopId, cheque.dealerId)
      await requireReviewedChequePayments(transaction, shopId, cheque.dealerId)
      await allocateLegacyCreditNotes(transaction, request, shopId, cheque.dealerId)
      const payment = await transaction.dealerPayment.create({
        data: {
          shopId,
          dealerId: cheque.dealerId,
          createdById: actorId,
          paymentDate: cheque.recordedDate,
          amount: cheque.amount,
          method: 'CHEQUE',
          reference: cheque.chequeNumber,
          notes: input.notes ?? cheque.notes,
          idempotencyKey: `cleared-cheque-${cheque.id}`,
        },
      })
      await addLedger(transaction, {
        shopId,
        dealerId: cheque.dealerId,
        entryType: 'CHEQUE_CLEAR',
        referenceId: cheque.id,
        referenceNo: cheque.chequeNumber,
        description: `Cheque cleared: ${cheque.chequeNumber}`,
        credit: cheque.amount,
      })
      await allocatePaymentOldestFirst(transaction, request, payment, cheque.amount, cheque.purchaseId)
    }
    if (previousStatus === 'CLEARED') {
      const payment = await transaction.dealerPayment.findUnique({
        where: { shopId_idempotencyKey: { shopId, idempotencyKey: `cleared-cheque-${cheque.id}` } },
      })
      if (!payment || payment.dealerId !== cheque.dealerId || !payment.amount.eq(cheque.amount)) {
        throw new ApiError(409, 'CHEQUE_PAYMENT_MISSING', 'The cleared cheque payment could not be reconciled.')
      }
      const allocations = await transaction.dealerAllocation.findMany({ where: { paymentId: payment.id, shopId, reversedAt: null } })
      for (const allocation of allocations) {
        await transaction.dealerAllocation.update({
          where: { id: allocation.id },
          data: { reversedAt: new Date(), reversedById: actorId, reversalReason: `Cheque ${input.status.toLowerCase()}` },
        })
        await reconcilePurchasePaymentStatus(transaction, allocation.purchaseId)
        await writeAudit(request, {
          action: 'DEALER_ALLOCATION_REVERSED', entity: 'DealerAllocation', entityId: allocation.id, shopId,
          metadata: { paymentId: payment.id, purchaseId: allocation.purchaseId, amount: allocation.amount.toString(), reason: `Cheque ${input.status.toLowerCase()}` },
        }, transaction)
      }
      if (payment.purchaseId) await reconcilePurchasePaymentStatus(transaction, payment.purchaseId)
      await addLedger(transaction, {
        shopId,
        dealerId: cheque.dealerId,
        entryType: input.status === 'BOUNCED' ? 'CHEQUE_BOUNCE' : 'CHEQUE_CANCEL',
        referenceId: cheque.id,
        referenceNo: cheque.chequeNumber,
        description: `Cheque ${input.status.toLowerCase()}: ${cheque.chequeNumber}`,
        debit: cheque.amount,
      })
    } else if (input.status === 'BOUNCED') {
      await addLedger(transaction, {
        shopId, dealerId: cheque.dealerId, entryType: 'CHEQUE_BOUNCE',
        referenceId: cheque.id, referenceNo: cheque.chequeNumber,
        description: `Cheque bounced: ${cheque.chequeNumber}`,
      })
    }
    const updated = await transaction.dealerCheque.findUnique({ where: { id: cheque.id } })
    if (!updated) throw new ApiError(404, 'CHEQUE_NOT_FOUND', 'The cheque was not found after status update.')
    await writeAudit(request, {
      action: `DEALER_CHEQUE_${input.status}`,
      entity: 'DealerCheque',
      entityId: cheque.id,
      shopId,
      metadata: { chequeNumber: cheque.chequeNumber, amount: cheque.amount.toString(), status: input.status },
    }, transaction)
    return { cheque: updated }
  }, { maxWait: 10_000, timeout: 60_000 })
}

export async function reviewDealerChequePayment(
  request: Request,
  paymentId: string,
  input: DealerChequePaymentReview,
) {
  const { actorId, shopId } = actor(request)
  return prisma.$transaction(async (transaction) => {
    let payment = await transaction.dealerPayment.findFirst({
      where: { id: paymentId, shopId, method: 'CHEQUE' }, include: { chequeReview: true },
    })
    if (!payment) throw new ApiError(404, 'PAYMENT_NOT_FOUND', 'The cheque payment was not found.')
    await lockDealer(transaction, payment.dealerId)
    payment = await transaction.dealerPayment.findFirst({
      where: { id: paymentId, shopId, method: 'CHEQUE' }, include: { chequeReview: true },
    })
    if (!payment) throw new ApiError(404, 'PAYMENT_NOT_FOUND', 'The cheque payment was not found.')
    const prefix = 'cleared-cheque-'
    const linkedChequeId = payment.idempotencyKey.startsWith(prefix) ? payment.idempotencyKey.slice(prefix.length) : null
    if (linkedChequeId && await transaction.dealerCheque.findFirst({ where: { id: linkedChequeId, shopId, dealerId: payment.dealerId }, select: { id: true } })) {
      throw new ApiError(409, 'CHEQUE_HAS_RECORD', 'Use the cheque record to update this payment.')
    }
    if (payment.chequeReview?.status === input.status) return { review: payment.chequeReview }
    if (payment.chequeReview && payment.chequeReview.status !== 'CLEARED') {
      throw new ApiError(409, 'CHEQUE_STATUS_CONFLICT', 'This cheque outcome cannot be changed.')
    }
    const previousStatus = payment.chequeReview?.status ?? null
    const review = payment.chequeReview
      ? await transaction.dealerPaymentChequeReview.update({
        where: { paymentId }, data: { status: input.status, reviewedById: actorId, reviewedAt: new Date() },
      })
      : await transaction.dealerPaymentChequeReview.create({
        data: { paymentId, status: input.status, reviewedById: actorId },
      })
    if (input.status !== 'CLEARED') {
      const entries = await transaction.dealerLedgerEntry.aggregate({
        where: {
          shopId, dealerId: payment.dealerId,
          referenceId: { in: linkedChequeId ? [payment.id, linkedChequeId] : [payment.id] },
          entryType: { in: ['PAYMENT', 'CHEQUE_CLEAR'] },
        },
        _sum: { credit: true },
      })
      if (!(entries._sum.credit ?? new Prisma.Decimal(0)).eq(payment.amount)) {
        throw new ApiError(409, 'CHEQUE_PAYMENT_INCONSISTENT', 'The earlier cheque payment needs account review before it can be changed.')
      }
      const allocations = await transaction.dealerAllocation.findMany({ where: { shopId, paymentId, reversedAt: null } })
      for (const allocation of allocations) {
        await transaction.dealerAllocation.update({
          where: { id: allocation.id },
          data: { reversedAt: new Date(), reversedById: actorId, reversalReason: `Cheque ${input.status.toLowerCase()}` },
        })
        await reconcilePurchasePaymentStatus(transaction, allocation.purchaseId)
        await writeAudit(request, {
          action: 'DEALER_ALLOCATION_REVERSED', entity: 'DealerAllocation', entityId: allocation.id, shopId,
          metadata: { paymentId, purchaseId: allocation.purchaseId, amount: allocation.amount.toString(), reason: `Cheque ${input.status.toLowerCase()}` },
        }, transaction)
      }
      await addLedger(transaction, {
        shopId, dealerId: payment.dealerId, entryType: input.status === 'BOUNCED' ? 'CHEQUE_BOUNCE' : 'CHEQUE_CANCEL',
        referenceId: payment.id, referenceNo: payment.reference ?? payment.id,
        description: `Earlier cheque ${input.status.toLowerCase()}`, debit: payment.amount,
      })
    }
    if (payment.purchaseId) await reconcilePurchasePaymentStatus(transaction, payment.purchaseId)
    await writeAudit(request, {
      action: 'DEALER_CHEQUE_PAYMENT_REVIEWED', entity: 'DealerPayment', entityId: payment.id, shopId,
      metadata: { previousStatus, status: input.status, amount: payment.amount.toString() },
    }, transaction)
    await allocateReviewedChequePayments(transaction, request, shopId, payment.dealerId)
    return { review }
  }, { maxWait: 10_000, timeout: 60_000 })
}

export async function listPayments(request: Request, query: { q?: string; method?: 'CASH' | 'BANK_TRANSFER' | 'CHEQUE' }) {
  const { shopId } = actor(request)
  const payments = await prisma.dealerPayment.findMany({
    where: {
      shopId,
      ...(query.method && { method: query.method }),
      ...(query.q && {
        OR: [
          { reference: { contains: query.q, mode: 'insensitive' } },
          { dealer: { name: { contains: query.q, mode: 'insensitive' } } },
        ],
      }),
    },
    include: { dealer: true, purchase: true, chequeReview: true },
    orderBy: [{ paymentDate: 'desc' }, { createdAt: 'desc' }],
  })
  const prefix = 'cleared-cheque-'
  const chequeIds = payments.filter((payment) => payment.idempotencyKey.startsWith(prefix))
    .map((payment) => payment.idempotencyKey.slice(prefix.length))
  const cheques = await prisma.dealerCheque.findMany({
    where: { shopId, id: { in: chequeIds } }, select: { id: true, status: true },
  })
  const statuses = new Map<string, string>(cheques.map((cheque) => [cheque.id, cheque.status]))
  return {
    payments: payments.map((payment) => ({ ...payment, chequeOutcome: chequePaymentOutcome(payment, statuses) })),
  }
}

export async function getDealerAccount(request: Request, dealerId: string) {
  const { shopId } = actor(request)
  const dealer = await prisma.dealer.findUnique({ where: { id: dealerId } })
  if (!dealer) throw new ApiError(404, 'DEALER_NOT_FOUND', 'The dealer was not found.')
  const [purchases, payments, cheques, returns, ledger, allocations] = await Promise.all([
    prisma.purchase.findMany({ where: { dealerId, shopId }, include: { lines: true }, orderBy: { purchaseDate: 'desc' } }),
    prisma.dealerPayment.findMany({ where: { dealerId, shopId }, include: { chequeReview: true }, orderBy: { paymentDate: 'desc' } }),
    prisma.dealerCheque.findMany({ where: { dealerId, shopId }, orderBy: { recordedDate: 'desc' } }),
    prisma.purchaseReturn.findMany({ where: { dealerId, shopId }, include: { lines: true, cashReview: true }, orderBy: { returnDate: 'desc' } }),
    prisma.dealerLedgerEntry.findMany({ where: { dealerId, shopId }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] }),
    prisma.dealerAllocation.findMany({
      where: { dealerId, shopId },
      include: { purchase: { select: { invoiceNumber: true } }, createdBy: { select: { name: true } }, reversedBy: { select: { name: true } } },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    }),
  ])
  const pendingCheques = cheques
    .filter((cheque) => cheque.status === 'PENDING')
    .reduce((total, cheque) => total.plus(cheque.amount), new Prisma.Decimal(0))
  const outstanding = await ledgerBalance(prisma, dealerId, shopId)
  const statuses = new Map<string, string>(cheques.map((cheque) => [cheque.id, cheque.status]))
  const paymentDetails = payments.map((payment) => {
    const chequeOutcome = chequePaymentOutcome(payment, statuses)
    const completed = chequeOutcome === null || chequeOutcome === 'CLEARED'
    const prefix = 'cleared-cheque-'
    const isUnlinkedCheque = payment.method === 'CHEQUE' && (!payment.idempotencyKey.startsWith(prefix)
      || !statuses.has(payment.idempotencyKey.slice(prefix.length)))
    const allocated = allocations.filter((entry) => entry.paymentId === payment.id && entry.reversedAt === null)
      .reduce((total, entry) => total.plus(entry.amount), new Prisma.Decimal(0))
    const available = !completed || payment.purchaseId ? new Prisma.Decimal(0) : payment.amount.minus(allocated)
    if (available.lt(0)) throw new ApiError(409, 'ALLOCATION_INCONSISTENT', 'A payment allocation needs review before this account can be shown.')
    return { ...payment, completed, chequeOutcome, isUnlinkedCheque, availableAmount: available.toString() }
  })
  const purchaseDetails = purchases.map((purchase) => purchaseFinancialView(purchase, payments, returns, allocations, statuses))
  const received = purchaseDetails.filter((purchase) => purchase.status === 'RECEIVED')
  const outstandingPurchases = received.reduce((total, purchase) => total.plus(purchase.outstandingAmount), new Prisma.Decimal(0))
  const overdue = received.filter((purchase) => isPurchaseOverdue(purchase))
    .reduce((total, purchase) => total.plus(purchase.outstandingAmount), new Prisma.Decimal(0))
  const paymentCredit = paymentDetails.reduce((total, payment) => total.plus(payment.availableAmount), new Prisma.Decimal(0))
  const returnCredit = returns.filter((entry) => entry.allocationManaged).reduce((total, entry) => {
    if (entry.disposition === 'CASH_REFUND' && !entry.cashReview) {
      throw new ApiError(409, 'REFUND_REVIEW_CONFLICT', 'A cash refund needs confirmation before this account can be shown.')
    }
    const allocated = allocations.filter((allocation) => allocation.returnId === entry.id && allocation.reversedAt === null)
      .reduce((sum, allocation) => sum.plus(allocation.amount), new Prisma.Decimal(0))
    const available = entry.totalValue.minus(entry.cashReview?.cashAmount ?? 0).minus(allocated)
    if (available.lt(0)) throw new ApiError(409, 'ALLOCATION_INCONSISTENT', 'A return allocation needs review before this account can be shown.')
    return total.plus(available)
  }, new Prisma.Decimal(0))
  const unreviewedRefundCount = returns.filter((entry) => entry.disposition === 'CASH_REFUND' && !entry.allocationManaged && !entry.cashReview).length
  const unreviewedChequeCount = paymentDetails.filter((payment) => payment.chequeOutcome === 'NEEDS_REVIEW').length
  return {
    dealer,
    purchases: purchaseDetails,
    payments: paymentDetails,
    cheques,
    returns,
    ledger,
    allocations,
    totalPurchases: received.reduce((total, purchase) => total.plus(purchase.grandTotal), new Prisma.Decimal(0)).toString(),
    totalPayments: paymentDetails.filter((payment) => payment.completed)
      .reduce((total, payment) => total.plus(payment.amount), new Prisma.Decimal(0)).toString(),
    outstandingPurchaseAmount: outstandingPurchases.toString(),
    overdueAmount: overdue.toString(),
    availableCredit: paymentCredit.plus(returnCredit).toString(),
    unreviewedRefundCount,
    unreviewedChequeCount,
    legacyCreditNoteCount: returns.filter((entry) => entry.disposition === 'CREDIT_NOTE' && !entry.allocationManaged).length,
    pendingChequeAmount: pendingCheques.toString(),
    outstandingBalance: unreviewedRefundCount || unreviewedChequeCount
      ? null : (outstanding.lt(0) ? new Prisma.Decimal(0) : outstanding).toString(),
  }
}

export async function createPurchaseReturn(request: Request, input: PurchaseReturn, idempotencyKey: string) {
  const { actorId, shopId } = actor(request)
  return prisma.$transaction(async (transaction) => {
    const source = await transaction.purchase.findFirst({
      where: { id: input.purchaseId, shopId, status: 'RECEIVED' },
      select: { dealerId: true },
    })
    if (!source) throw new ApiError(404, 'PURCHASE_NOT_FOUND', 'The received purchase was not found.')
    await lockDealer(transaction, source.dealerId)
    const retry = await transaction.purchaseReturn.findUnique({
      where: { shopId_idempotencyKey: { shopId, idempotencyKey } },
      include: { lines: true, cashReview: true },
    })
    if (retry) {
      const matches = retry.purchaseId === input.purchaseId && retry.createdById === actorId
        && retry.reason === input.reason && retry.disposition === input.disposition
        && retry.returnDate.toISOString().slice(0, 10) === input.returnDate
        && retry.creditNoteNumber === (input.creditNoteNumber ?? null)
        && (input.disposition !== 'CASH_REFUND' || (input.cashReceived !== undefined && retry.cashReview?.cashAmount.eq(input.cashReceived)))
        && retry.lines.length === input.lines.length
        && retry.lines.every((line) => input.lines.some((item) =>
          line.purchaseLineId === item.purchaseLineId && line.quantity.eq(item.quantity)))
      if (!matches) throw new ApiError(409, 'IDEMPOTENCY_KEY_REUSED', 'This return request was already used for different details.')
      return { purchaseReturn: retry }
    }
    await requireReviewedCashRefunds(transaction, shopId, source.dealerId)
    await requireReviewedChequePayments(transaction, shopId, source.dealerId)
    await allocateLegacyCreditNotes(transaction, request, shopId, source.dealerId)
    await transaction.$queryRaw`
      SELECT "id"
      FROM "purchases"
      WHERE "id" = ${input.purchaseId}
        AND "shop_id" = ${shopId}
      FOR UPDATE
    `
    const purchase = await transaction.purchase.findFirst({
      where: { id: input.purchaseId, shopId, status: 'RECEIVED' },
      include: { lines: { include: { returnLines: { select: { lineTotal: true } } } } },
    })
    if (!purchase) throw new ApiError(404, 'PURCHASE_NOT_FOUND', 'The received purchase was not found.')
    if (new Set(input.lines.map((line) => line.purchaseLineId)).size !== input.lines.length) {
      throw new ApiError(400, 'DUPLICATE_RETURN_LINE', 'Combine quantities for the same purchase item.')
    }
    const lineMap = new Map(purchase.lines.map((line) => [line.id, line]))
    let totalValue = new Prisma.Decimal(0)
    const prepared = input.lines.map((inputLine) => {
      const purchaseLine = lineMap.get(inputLine.purchaseLineId)
      if (!purchaseLine) throw new ApiError(404, 'PURCHASE_LINE_NOT_FOUND', 'One purchase line was not found.')
      const quantity = decimal(inputLine.quantity, 'Return quantity')
      if (quantity.lte(0)) throw new ApiError(400, 'INVALID_QUANTITY', 'Return quantity must be greater than zero.')
      if (quantity.gt(purchaseLine.quantity.minus(purchaseLine.returnedQty))) {
        throw new ApiError(409, 'RETURN_QUANTITY_EXCEEDED', 'Return quantity exceeds the remaining quantity.')
      }
      const lineTotal = purchaseReturnLineValue(quantity, purchaseLine)
      totalValue = totalValue.plus(lineTotal)
      return { purchaseLine, quantity, lineTotal }
    })
    if (input.disposition === 'CASH_REFUND' && input.cashReceived === undefined) {
      throw new ApiError(400, 'CASH_RECEIVED_REQUIRED', 'Enter the cash received.')
    }
    const cashReceived = input.cashReceived === undefined ? new Prisma.Decimal(0) : decimal(input.cashReceived, 'Cash received')
    if (cashReceived.gt(totalValue)) throw new ApiError(400, 'REFUND_EXCEEDS_RETURN', 'Cash received cannot exceed the value of the return.')
    const purchaseReturn = await transaction.purchaseReturn.create({
      data: {
        shopId,
        dealerId: purchase.dealerId,
        purchaseId: purchase.id,
        createdById: actorId,
        returnDate: parseDate(input.returnDate),
        reason: input.reason,
        disposition: input.disposition,
        allocationManaged: true,
        creditNoteNumber: input.creditNoteNumber ?? null,
        totalValue,
        idempotencyKey,
      },
    })
    if (input.disposition === 'CASH_REFUND') {
      await transaction.returnCashReview.create({
        data: { returnId: purchaseReturn.id, cashAmount: cashReceived, reviewedById: actorId },
      })
    }
    for (const preparedLine of prepared.sort((a, b) => a.purchaseLine.productId.localeCompare(b.purchaseLine.productId))) {
      const { purchaseLine, quantity, lineTotal } = preparedLine
      await returnPurchasedStock(request, shopId, purchaseLine.productId, {
        quantity: quantity.toString(),
        batchId: purchaseLine.batchId,
        returnId: purchaseReturn.id,
        reason: input.reason,
      }, transaction)
      await transaction.purchaseLine.update({
        where: { id: purchaseLine.id },
        data: { returnedQty: { increment: quantity } },
      })
      await transaction.purchaseReturnLine.create({
        data: {
          returnId: purchaseReturn.id,
          purchaseLineId: purchaseLine.id,
          productId: purchaseLine.productId,
          batchId: purchaseLine.batchId ?? null,
          quantity,
          unitCost: purchaseLine.unitCost,
          lineTotal,
        },
      })
    }
    await addLedger(transaction, {
      shopId,
      dealerId: purchase.dealerId,
      entryType: input.disposition === 'CREDIT_NOTE' ? 'CREDIT_NOTE' : 'PURCHASE_RETURN',
      referenceId: purchaseReturn.id,
      referenceNo: input.creditNoteNumber ?? purchaseReturn.id,
      description: input.disposition === 'CREDIT_NOTE'
        ? `Dealer credit note ${input.creditNoteNumber ?? purchaseReturn.id}`
        : `Purchase return ${purchaseReturn.id}`,
      credit: totalValue.minus(cashReceived),
    })
    await allocateReturnCredit(transaction, request, purchaseReturn, totalValue.minus(cashReceived))
    await writeAudit(request, {
      action: 'PURCHASE_RETURN_RECORDED',
      entity: 'PurchaseReturn',
      entityId: purchaseReturn.id,
      shopId,
      metadata: { purchaseId: purchase.id, totalValue: totalValue.toString(), cashReceived: cashReceived.toString(), disposition: input.disposition },
    }, transaction)
    return { purchaseReturn }
  }, { maxWait: 10_000, timeout: 60_000 })
}

export async function reviewReturnCash(request: Request, returnId: string, input: ReturnCashReviewInput) {
  const { actorId, shopId } = actor(request)
  return prisma.$transaction(async (transaction) => {
    let purchaseReturn = await transaction.purchaseReturn.findFirst({
      where: { id: returnId, shopId, disposition: 'CASH_REFUND' }, include: { cashReview: true },
    })
    if (!purchaseReturn) throw new ApiError(404, 'REFUND_NOT_FOUND', 'The cash refund was not found.')
    await lockDealer(transaction, purchaseReturn.dealerId)
    purchaseReturn = await transaction.purchaseReturn.findFirst({
      where: { id: returnId, shopId, disposition: 'CASH_REFUND' }, include: { cashReview: true },
    })
    if (!purchaseReturn) throw new ApiError(404, 'REFUND_NOT_FOUND', 'The cash refund was not found.')
    const cashReceived = decimal(input.cashReceived, 'Cash received')
    if (cashReceived.gt(purchaseReturn.totalValue)) {
      throw new ApiError(400, 'REFUND_EXCEEDS_RETURN', 'Cash received cannot exceed the value of the return.')
    }
    if (purchaseReturn.cashReview) {
      if (!purchaseReturn.cashReview.cashAmount.eq(cashReceived)) {
        throw new ApiError(409, 'REFUND_ALREADY_REVIEWED', 'Cash received was already confirmed for this refund.')
      }
      return { review: purchaseReturn.cashReview }
    }
    if (purchaseReturn.allocationManaged) throw new ApiError(409, 'REFUND_REVIEW_CONFLICT', 'This refund has already been processed.')
    await requireReviewedChequePayments(transaction, shopId, purchaseReturn.dealerId)
    const review = await transaction.returnCashReview.create({
      data: { returnId, cashAmount: cashReceived, reviewedById: actorId },
    })
    await writeAudit(request, {
      action: 'DEALER_REFUND_CASH_REVIEWED', entity: 'PurchaseReturn', entityId: returnId, shopId,
      metadata: { cashReceived: cashReceived.toString() },
    }, transaction)
    const pending = await transaction.purchaseReturn.findFirst({
      where: { shopId, dealerId: purchaseReturn.dealerId, disposition: 'CASH_REFUND', allocationManaged: false, cashReview: null },
      select: { id: true },
    })
    if (pending) return { review }

    const reviewed = await transaction.purchaseReturn.findMany({
      where: { shopId, dealerId: purchaseReturn.dealerId, disposition: 'CASH_REFUND', allocationManaged: false, cashReview: { isNot: null } },
      include: { cashReview: true },
      orderBy: [{ returnDate: 'asc' }, { createdAt: 'asc' }, { id: 'asc' }],
    })
    await transaction.purchaseReturn.updateMany({
      where: { id: { in: reviewed.map((entry) => entry.id) }, shopId, dealerId: purchaseReturn.dealerId, allocationManaged: false },
      data: { allocationManaged: true },
    })
    for (const purchaseId of new Set(reviewed.map((entry) => entry.purchaseId))) {
      await reconcilePurchasePaymentStatus(transaction, purchaseId)
    }
    for (const entry of reviewed) {
      if (!entry.cashReview) throw new ApiError(409, 'REFUND_REVIEW_CONFLICT', 'A cash refund needs confirmation before allocation.')
      await addLedger(transaction, {
        shopId, dealerId: entry.dealerId, entryType: 'ADJUSTMENT', referenceId: entry.id,
        referenceNo: entry.creditNoteNumber ?? entry.id, description: 'Cash received for a previously recorded refund',
        debit: entry.cashReview.cashAmount,
      })
      await allocateReturnCredit(transaction, request, entry, entry.totalValue.minus(entry.cashReview.cashAmount))
    }
    await allocateLegacyCreditNotes(transaction, request, shopId, purchaseReturn.dealerId)
    await allocateReviewedChequePayments(transaction, request, shopId, purchaseReturn.dealerId)
    return { review }
  }, { maxWait: 10_000, timeout: 60_000 })
}

export async function listPurchaseReturns(request: Request, query: { q?: string }) {
  const { shopId } = actor(request)
  return {
    returns: await prisma.purchaseReturn.findMany({
      where: {
        shopId,
        ...(query.q && {
          OR: [
            { reason: { contains: query.q, mode: 'insensitive' } },
            { creditNoteNumber: { contains: query.q, mode: 'insensitive' } },
            { dealer: { name: { contains: query.q, mode: 'insensitive' } } },
          ],
        }),
      },
      include: { dealer: true, purchase: true, lines: true },
      orderBy: [{ returnDate: 'desc' }, { createdAt: 'desc' }],
    }),
  }
}
