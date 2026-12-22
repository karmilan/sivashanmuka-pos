import { Router } from 'express'
import { z } from 'zod'
import { requireAuth, requireInventoryWrite, requireShopMembership } from '../middleware/authorization.js'
import {
  allocateExistingDealerPayment,
  applyLegacyCreditNotes,
  changeChequeStatus,
  createDealer,
  createPurchase,
  createPurchaseReturn,
  getDealerAccount,
  listCheques,
  listDealers,
  listPayments,
  listPurchaseReturns,
  listPurchases,
  receivePurchase,
  recordCheque,
  recordDealerPayment,
  reverseDealerPaymentAllocation,
  reviewDealerChequePayment,
  reviewReturnCash,
  setMissingPurchaseDueDate,
  updateDealer,
} from '../services/dealers.js'
import {
  dealerAllocationReversalSchema,
  dealerChequePaymentReviewSchema,
  chequeCreateSchema,
  chequeStatusSchema,
  dealerCreateSchema,
  dealerListSchema,
  dealerPaymentSchema,
  dealerPaymentAllocationSchema,
  dealerUpdateSchema,
  purchaseCreateSchema,
  purchaseListSchema,
  purchaseReceiveSchema,
  purchaseDueDateSchema,
  purchaseReturnSchema,
  returnCashReviewSchema,
} from '../validation/dealers.js'

const router = Router()
const idempotencyKey = (request: { get(name: string): string | undefined }) =>
  z.uuid().parse(request.get('Idempotency-Key'))

router.get('/:shopId/dealers', requireAuth, requireShopMembership, async (request, response) => {
  response.json(await listDealers(request, dealerListSchema.parse(request.query)))
})

router.post('/:shopId/dealers', requireAuth, requireShopMembership, requireInventoryWrite, async (request, response) => {
  response.status(201).json(await createDealer(request, dealerCreateSchema.parse(request.body)))
})

router.patch('/:shopId/dealers/:dealerId', requireAuth, requireShopMembership, requireInventoryWrite, async (request, response) => {
  response.json(await updateDealer(request, z.uuid().parse(request.params.dealerId), dealerUpdateSchema.parse(request.body)))
})

router.get('/:shopId/dealers/:dealerId/account', requireAuth, requireShopMembership, async (request, response) => {
  response.json(await getDealerAccount(request, z.uuid().parse(request.params.dealerId)))
})

router.post('/:shopId/dealers/:dealerId/apply-credit-notes', requireAuth, requireShopMembership, requireInventoryWrite, async (request, response) => {
  response.json(await applyLegacyCreditNotes(request, z.uuid().parse(request.params.dealerId)))
})

router.get('/:shopId/purchases', requireAuth, requireShopMembership, async (request, response) => {
  response.json(await listPurchases(request, purchaseListSchema.parse(request.query)))
})

router.post('/:shopId/purchases', requireAuth, requireShopMembership, requireInventoryWrite, async (request, response) => {
  response.status(201).json(await createPurchase(
    request,
    purchaseCreateSchema.parse(request.body),
    idempotencyKey(request),
  ))
})

router.post('/:shopId/purchases/:purchaseId/receive', requireAuth, requireShopMembership, requireInventoryWrite, async (request, response) => {
  response.json(await receivePurchase(request, z.uuid().parse(request.params.purchaseId), purchaseReceiveSchema.parse(request.body ?? {})))
})

router.post('/:shopId/purchases/:purchaseId/due-date', requireAuth, requireShopMembership, requireInventoryWrite, async (request, response) => {
  response.json(await setMissingPurchaseDueDate(request, z.uuid().parse(request.params.purchaseId), purchaseDueDateSchema.parse(request.body)))
})

router.get('/:shopId/dealer-payments', requireAuth, requireShopMembership, async (request, response) => {
  const q = typeof request.query.q === 'string' ? request.query.q : null
  const method = typeof request.query.method === 'string'
    ? z.enum(['CASH', 'BANK_TRANSFER', 'CHEQUE']).parse(request.query.method)
    : null
  response.json(await listPayments(request, {
    ...(q !== null && { q }),
    ...(method !== null && { method }),
  }))
})

router.post('/:shopId/dealer-payments', requireAuth, requireShopMembership, requireInventoryWrite, async (request, response) => {
  response.status(201).json(await recordDealerPayment(
    request,
    dealerPaymentSchema.parse(request.body),
    idempotencyKey(request),
  ))
})

router.post('/:shopId/dealer-payments/:paymentId/allocations', requireAuth, requireShopMembership, requireInventoryWrite, async (request, response) => {
  response.status(201).json(await allocateExistingDealerPayment(
    request, z.uuid().parse(request.params.paymentId), dealerPaymentAllocationSchema.parse(request.body), idempotencyKey(request),
  ))
})

router.post('/:shopId/dealer-payments/:paymentId/review-cheque', requireAuth, requireShopMembership, requireInventoryWrite, async (request, response) => {
  response.json(await reviewDealerChequePayment(
    request, z.uuid().parse(request.params.paymentId), dealerChequePaymentReviewSchema.parse(request.body),
  ))
})

router.post('/:shopId/dealer-allocations/:allocationId/reverse', requireAuth, requireShopMembership, requireInventoryWrite, async (request, response) => {
  response.json(await reverseDealerPaymentAllocation(
    request, z.uuid().parse(request.params.allocationId), dealerAllocationReversalSchema.parse(request.body),
  ))
})

router.get('/:shopId/dealer-cheques', requireAuth, requireShopMembership, async (request, response) => {
  const q = typeof request.query.q === 'string' ? request.query.q : null
  const status = typeof request.query.status === 'string'
    ? z.enum(['PENDING', 'CLEARED', 'BOUNCED', 'CANCELLED']).parse(request.query.status)
    : null
  response.json(await listCheques(request, {
    ...(q !== null && { q }),
    ...(status !== null && { status }),
  }))
})

router.post('/:shopId/dealer-cheques', requireAuth, requireShopMembership, requireInventoryWrite, async (request, response) => {
  response.status(201).json(await recordCheque(
    request,
    chequeCreateSchema.parse(request.body),
    idempotencyKey(request),
  ))
})

router.post('/:shopId/dealer-cheques/:chequeId/status', requireAuth, requireShopMembership, requireInventoryWrite, async (request, response) => {
  response.json(await changeChequeStatus(
    request,
    z.uuid().parse(request.params.chequeId),
    chequeStatusSchema.parse(request.body),
  ))
})

router.get('/:shopId/purchase-returns', requireAuth, requireShopMembership, async (request, response) => {
  const q = typeof request.query.q === 'string' ? request.query.q : null
  response.json(await listPurchaseReturns(request, q !== null ? { q } : {}))
})

router.post('/:shopId/purchase-returns', requireAuth, requireShopMembership, requireInventoryWrite, async (request, response) => {
  response.status(201).json(await createPurchaseReturn(
    request,
    purchaseReturnSchema.parse(request.body),
    idempotencyKey(request),
  ))
})

router.post('/:shopId/purchase-returns/:returnId/review-cash', requireAuth, requireShopMembership, requireInventoryWrite, async (request, response) => {
  response.json(await reviewReturnCash(
    request, z.uuid().parse(request.params.returnId), returnCashReviewSchema.parse(request.body),
  ))
})

export default router
