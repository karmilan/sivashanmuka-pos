import assert from 'node:assert/strict'
import test from 'node:test'
import { Prisma, Role } from '@prisma/client'
import type { Request } from 'express'
import { ApiError } from '../lib/errors.js'
import { checkoutPaymentMethods, checkoutRequestSchema } from '../validation/sales.js'
import type { CheckoutTransactionRunner } from './sales.js'
import { completeSale, reconcileSale } from './sales.js'

const shopId = '00000000-0000-4000-8000-000000000001'
const cashierId = '00000000-0000-4000-8000-000000000002'
const managerId = '00000000-0000-4000-8000-000000000003'
const sessionId = '00000000-0000-4000-8000-000000000004'
const productAId = '00000000-0000-4000-8000-000000000005'
const productBId = '00000000-0000-4000-8000-000000000006'
const createdAt = new Date('2026-12-18T12:00:00.000Z')

type TestProduct = {
  id: string
  sku: string | null
  name: string
  baseUnit: 'PIECE'
  quantityPrecision: number
  defaultSellingPrice: Prisma.Decimal
}

function makeRequest(role: Role, actorId: string): Request {
  return {
    auth: { userId: actorId, memberships: [{ shopId, role }] },
    shopMembership: { shopId, role },
    id: 'request-1',
    ip: '127.0.0.1',
  } as unknown as Request
}

function makeInput(
  payment: unknown = {
    method: checkoutPaymentMethods.CASH,
    cashReceived: '10.00',
  },
  lines: Array<{ productId: string; quantity: string }> = [{ productId: productAId, quantity: '1' }],
  idempotencyKey = 'checkout-1',
) {
  return checkoutRequestSchema.parse({ lines, payment, idempotencyKey })
}

function makeHarness(options: {
  products?: TestProduct[]
  session?: { id: string; shopId: string; cashierId: string } | null
  failAudit?: boolean
} = {}) {
  const products = options.products ?? [{
    id: productAId,
    sku: 'TEA-1',
    name: 'Tea',
    baseUnit: 'PIECE' as const,
    quantityPrecision: 3,
    defaultSellingPrice: new Prisma.Decimal('3.33'),
  }]
  const state: {
    sale: Record<string, unknown> | null
    lines: Array<Record<string, unknown>>
    payment: Record<string, unknown> | null
    cashMovements: Array<Record<string, unknown>>
    audits: Array<Record<string, unknown>>
    receiptCounter: number
    allocatedProducts: string[]
    executions: string[]
  } = {
    sale: null,
    lines: [],
    payment: null,
    cashMovements: [],
    audits: [],
    receiptCounter: 0,
    allocatedProducts: [],
    executions: [],
  }
  const session = options.session === undefined
    ? { id: sessionId, shopId, cashierId }
    : options.session
  const client = {
    $queryRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => {
      const query = strings.join(' ')
      state.executions.push(query)

      if (query.includes('pg_advisory_xact_lock')) return [{ lockAcquired: 1 }]
      if (query.includes('FROM "cash_sessions"')) {
        return session && session.shopId === shopId
          ? [{ id: session.id, cashierId: session.cashierId }]
          : []
      }
      if (query.includes('FROM "products"') && query.includes('FOR UPDATE')) {
        return products
      }
      if (query.includes('INSERT INTO "shop_receipt_counters"')) {
        state.receiptCounter += 1
        return [{ receiptNumber: state.receiptCounter }]
      }
      if (query.includes('INSERT INTO "sales"')) {
        state.sale = {
          id: String(values[0]),
          shopId: String(values[1]),
          createdById: String(values[2]),
          cashierId: values[3] == null ? null : String(values[3]),
          cashSessionId: values[4] == null ? null : String(values[4]),
          receiptNumber: Number(values[5]),
          idempotencyKey: String(values[6]),
          requestHash: String(values[7]),
          subtotal: String(values[8]),
          total: String(values[9]),
          status: 'PENDING',
          createdAt,
        }
        return [{ id: state.sale.id }]
      }
      if (query.includes('UPDATE "sales"')) {
        if (!state.sale) return []
        state.sale.status = 'COMPLETED'
        return [{ id: state.sale.id }]
      }
      if (query.includes('request_hash') && query.includes('idempotency_key')) {
        return state.sale ? [{
          ...state.sale,
          requestHash: state.sale.requestHash,
        }] : []
      }
      if (query.includes('FROM "sales"')) {
        return state.sale ? [state.sale] : []
      }
      if (query.includes('FROM "sale_lines"')) return state.lines
      if (query.includes('FROM "payments"')) return state.payment ? [state.payment] : []
      throw new Error(`Unexpected test query: ${query}`)
    },
    $executeRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => {
      const query = strings.join(' ')
      state.executions.push(query)
      if (query.includes('INSERT INTO "sale_lines"')) {
        const payload = JSON.parse(String(values[0])) as Array<Record<string, unknown>>
        state.lines = payload.map((line) => ({
          id: line.id,
          productId: line.product_id,
          productName: line.product_name,
          sku: line.sku,
          baseUnit: line.base_unit,
          quantityPrecision: line.quantity_precision,
          unitPrice: line.unit_price,
          quantity: line.quantity,
          lineTotal: line.line_total,
        }))
        return state.lines.length
      }
      if (query.includes('INSERT INTO "payments"')) {
        state.payment = {
          method: String(values[2]),
          paidAmount: String(values[3]),
          cashReceived: values[4] == null ? null : String(values[4]),
          changeGiven: values[5] == null ? null : String(values[5]),
          reference: values[6] == null ? null : String(values[6]),
          confirmedById: String(values[7]),
          confirmedAt: createdAt,
        }
        return 1
      }
      if (query.includes('INSERT INTO "cash_movements"')) {
        const payload = JSON.parse(String(values[0])) as Array<Record<string, unknown>>
        state.cashMovements.push(...payload)
        return payload.length
      }
      throw new Error(`Unexpected test execute: ${query}`)
    },
    product: {
      findMany: async ({ where }: { where: { id: { in: string[] } } }) =>
        products.filter((product) => where.id.in.includes(product.id)),
    },
    auditLog: {
      findFirst: async ({ where }: { where: { shopId: string; action: string; entity: string; entityId: string } }) =>
        state.audits.find((audit) => audit.shopId === where.shopId && audit.action === where.action
          && audit.entity === where.entity && audit.entityId === where.entityId) ?? null,
      create: async ({ data }: { data: Record<string, unknown> }) => {
        state.audits.push(data)
        if (options.failAudit) throw new Error('Audit write failed.')
        return { id: 'audit-1' }
      },
    },
  }
  const isolationLevels: Prisma.TransactionIsolationLevel[] = []
  const transactionTimeouts: number[] = []
  const transactionRunner: CheckoutTransactionRunner = async (operation, transactionOptions) => {
    isolationLevels.push(transactionOptions.isolationLevel)
    transactionTimeouts.push(transactionOptions.timeout)
    const snapshot = structuredClone(state)
    try {
      return await operation(client as unknown as Prisma.TransactionClient)
    } catch (error) {
      Object.assign(state, snapshot)
      throw error
    }
  }
  return { state, isolationLevels, transactionTimeouts, transactionRunner }
}

test('reconciliation preserves a completed sale and prevents a delayed unrecorded checkout', async () => {
  const request = makeRequest(Role.CASHIER, cashierId)
  const input = makeInput({ method: checkoutPaymentMethods.CARD, confirmed: true })
  const completed = makeHarness()
  const sale = await completeSale(request, input, completed.transactionRunner, async (_request, _transaction, allocation) => ({
    quantity: allocation.quantity, allocations: [], movementIds: [],
  }))
  const resolved = await reconcileSale(request, input, completed.transactionRunner)
  assert.equal(resolved.status, 'completed')
  if (resolved.status === 'completed') assert.equal(resolved.result.sale.id, sale.sale.id)
  assert.equal(completed.state.audits.filter((audit) => audit.action === 'CHECKOUT_NOT_RECORDED').length, 0)

  const missing = makeHarness()
  assert.deepEqual(await reconcileSale(request, input, missing.transactionRunner), { status: 'not-recorded' })
  assert.deepEqual(await reconcileSale(request, input, missing.transactionRunner), { status: 'not-recorded' })
  await assert.rejects(completeSale(request, input, missing.transactionRunner),
    (error: unknown) => error instanceof ApiError && error.code === 'CHECKOUT_NOT_RECORDED')
  const changed = makeInput({ method: checkoutPaymentMethods.CARD, confirmed: true }, [{ productId: productAId, quantity: '2' }])
  await assert.rejects(reconcileSale(request, changed, missing.transactionRunner),
    (error: unknown) => error instanceof ApiError && error.code === 'IDEMPOTENCY_KEY_REUSED')
  await assert.rejects(reconcileSale(makeRequest(Role.MANAGER, managerId), input, missing.transactionRunner),
    (error: unknown) => error instanceof ApiError && error.code === 'IDEMPOTENCY_KEY_REUSED')
  assert.equal(missing.state.sale, null)
  assert.equal(missing.state.audits.length, 1)
  assert.ok(missing.state.executions.some((query) => query.includes('pg_advisory_xact_lock')))
})

test('reconciliation does not confirm an absent sale when the durable marker fails', async () => {
  const harness = makeHarness({ failAudit: true })
  await assert.rejects(reconcileSale(makeRequest(Role.CASHIER, cashierId),
    makeInput({ method: checkoutPaymentMethods.CARD, confirmed: true }), harness.transactionRunner), /Audit write failed/)
  assert.equal(harness.state.audits.length, 0)
})

test('cash checkout separates creator and cashier, rounds exactly, and allocates stock in ID order', async () => {
  const harness = makeHarness({
    products: [
      {
        id: productAId,
        sku: 'TEA-1',
        name: 'Tea',
        baseUnit: 'PIECE',
        quantityPrecision: 3,
        defaultSellingPrice: new Prisma.Decimal('3.33'),
      },
      {
        id: productBId,
        sku: 'RICE-1',
        name: 'Rice',
        baseUnit: 'PIECE',
        quantityPrecision: 0,
        defaultSellingPrice: new Prisma.Decimal('2.00'),
      },
    ],
  })
  const result = await completeSale(
    makeRequest(Role.MANAGER, managerId),
    makeInput({
      method: checkoutPaymentMethods.CASH,
      cashReceived: '10.00',
      cashSessionId: sessionId,
    }, [
      { productId: productBId, quantity: '2' },
      { productId: productAId, quantity: '1.5' },
    ]),
    harness.transactionRunner,
    async (_request, _transaction, allocation) => {
      harness.state.allocatedProducts.push(allocation.productId)
      return { quantity: allocation.quantity, allocations: [], movementIds: [] }
    },
  )

  assert.equal(result.sale.status, 'COMPLETED')
  assert.equal(result.sale.createdById, managerId)
  assert.equal(result.sale.cashierId, cashierId)
  assert.equal(result.sale.cashSessionId, sessionId)
  assert.equal(result.sale.receiptNumber, 1)
  assert.equal(result.sale.subtotal, '9.00')
  assert.equal(result.sale.payment.paidAmount, '9.00')
  assert.equal(result.sale.payment.changeGiven, '1.00')
  assert.equal(result.receipt.items.length, 2)
  assert.deepEqual(harness.state.allocatedProducts, [productAId, productBId])
  assert.deepEqual(harness.isolationLevels, [Prisma.TransactionIsolationLevel.ReadCommitted])
  assert.ok(harness.transactionTimeouts[0] !== undefined && harness.transactionTimeouts[0] >= 30_000)
  assert.equal(harness.state.cashMovements.length, 2)
  assert.deepEqual(harness.state.cashMovements.map((movement) => movement.type), [
    'CASH_RECEIVED',
    'CHANGE_RETURNED',
  ])
  assert.ok(harness.state.cashMovements.every((movement) => movement.actor_id === managerId))
  assert.equal(harness.state.audits[0]?.actorId, managerId)
  assert.equal(harness.state.audits[0]?.entityId, result.sale.id)
})

test('cashier uses only their own session and non-cash sales need neither session nor movements', async () => {
  const otherSession = makeHarness({
    session: { id: sessionId, shopId, cashierId: managerId },
  })
  await assert.rejects(
    completeSale(
      makeRequest(Role.CASHIER, cashierId),
      makeInput({ method: checkoutPaymentMethods.CASH, cashReceived: '10.00', cashSessionId: sessionId }),
      otherSession.transactionRunner,
    ),
    (error: unknown) => error instanceof ApiError && error.code === 'CASH_SESSION_FORBIDDEN',
  )

  const nonCash = makeHarness({ session: null })
  const result = await completeSale(
    makeRequest(Role.CASHIER, cashierId),
    makeInput({
      method: checkoutPaymentMethods.BANK_TRANSFER,
      confirmed: true,
      reference: 'TRX-123',
    }),
    nonCash.transactionRunner,
    async (_request, _transaction, allocation) => ({
      quantity: allocation.quantity,
      allocations: [],
      movementIds: [],
    }),
  )
  assert.equal(result.sale.cashierId, null)
  assert.equal(result.sale.cashSessionId, null)
  assert.equal(result.sale.payment.confirmedById, cashierId)
  assert.equal(result.sale.payment.reference, 'TRX-123')
  assert.equal(nonCash.state.cashMovements.length, 0)
})

test('cash payment records a zero change movement when received cash equals the total', async () => {
  const harness = makeHarness()
  await completeSale(
    makeRequest(Role.CASHIER, cashierId),
    makeInput({ method: checkoutPaymentMethods.CASH, cashReceived: '3.33' }),
    harness.transactionRunner,
    async (_request, _transaction, allocation) => ({
      quantity: allocation.quantity,
      allocations: [],
      movementIds: [],
    }),
  )

  assert.equal(harness.state.cashMovements.length, 2)
  assert.equal(harness.state.cashMovements[1]?.type, 'CHANGE_RETURNED')
  assert.equal(harness.state.cashMovements[1]?.amount, '0.00')
})

test('matching idempotent retry returns the original sale without allocating stock again', async () => {
  const harness = makeHarness()
  let allocationCount = 0
  const allocator = async (_request: Request, _transaction: Prisma.TransactionClient, allocation: {
    quantity: string
    productId: string
  }) => {
    allocationCount += 1
    return { quantity: allocation.quantity, allocations: [], movementIds: [] }
  }
  const request = makeRequest(Role.CASHIER, cashierId)
  const input = makeInput()
  const first = await completeSale(request, input, harness.transactionRunner, allocator)
  const replay = await completeSale(request, input, harness.transactionRunner, allocator)

  assert.equal(replay.sale.id, first.sale.id)
  assert.equal(replay.sale.receiptNumber, first.sale.receiptNumber)
  assert.equal(allocationCount, 1)
  assert.equal(harness.state.receiptCounter, 1)
})

test('checkout rejects a changed total before creating a sale and keeps retries tied to the expected total', async () => {
  const harness = makeHarness()
  const request = makeRequest(Role.CASHIER, cashierId)
  const input = { ...makeInput(), expectedTotal: '3.33' }
  await assert.rejects(
    completeSale(request, { ...input, expectedTotal: '3.32' }, harness.transactionRunner),
    (error: unknown) => error instanceof ApiError && error.code === 'SALE_PRICE_CHANGED',
  )
  assert.equal(harness.state.sale, null)
  assert.equal(harness.state.receiptCounter, 0)
  const allocator = async (_request: Request, _transaction: Prisma.TransactionClient, allocation: {
    quantity: string
  }) => ({ quantity: allocation.quantity, allocations: [], movementIds: [] })
  const first = await completeSale(request, input, harness.transactionRunner, allocator)
  const replay = await completeSale(request, input, harness.transactionRunner, allocator)
  assert.equal(replay.sale.id, first.sale.id)
  await assert.rejects(
    completeSale(request, { ...input, expectedTotal: '3.34' }, harness.transactionRunner, allocator),
    (error: unknown) => error instanceof ApiError && error.code === 'IDEMPOTENCY_KEY_REUSED',
  )
})

test('idempotency mismatch and insufficient cash do not create or allocate a sale', async () => {
  const harness = makeHarness()
  const request = makeRequest(Role.CASHIER, cashierId)
  const input = makeInput()
  await completeSale(
    request,
    input,
    harness.transactionRunner,
    async (_request, _transaction, allocation) => ({
      quantity: allocation.quantity,
      allocations: [],
      movementIds: [],
    }),
  )
  await assert.rejects(
    completeSale(
      request,
      makeInput({ method: checkoutPaymentMethods.CASH, cashReceived: '10.00' }, [
        { productId: productAId, quantity: '2' },
      ]),
      harness.transactionRunner,
    ),
    (error: unknown) => error instanceof ApiError && error.code === 'IDEMPOTENCY_KEY_REUSED',
  )

  const insufficient = makeHarness()
  await assert.rejects(
    completeSale(
      request,
      makeInput({ method: checkoutPaymentMethods.CASH, cashReceived: '1.00' }),
      insufficient.transactionRunner,
    ),
    (error: unknown) => error instanceof ApiError && error.code === 'INSUFFICIENT_CASH_RECEIVED',
  )
  assert.equal(insufficient.state.sale, null)
  assert.equal(insufficient.state.receiptCounter, 0)
})

test('product precision and transactional audit failures prevent partial sales', async () => {
  const precision = makeHarness({
    products: [{
      id: productAId,
      sku: null,
      name: 'Tea',
      baseUnit: 'PIECE',
      quantityPrecision: 0,
      defaultSellingPrice: new Prisma.Decimal('3.33'),
    }],
  })
  await assert.rejects(
    completeSale(
      makeRequest(Role.CASHIER, cashierId),
      makeInput({ method: checkoutPaymentMethods.CASH, cashReceived: '10.00' }, [
        { productId: productAId, quantity: '1.5' },
      ]),
      precision.transactionRunner,
    ),
    (error: unknown) => error instanceof ApiError && error.code === 'INVALID_QUANTITY_PRECISION',
  )
  assert.equal(precision.state.receiptCounter, 0)

  const stockFailure = makeHarness()
  await assert.rejects(
    completeSale(
      makeRequest(Role.CASHIER, cashierId),
      makeInput(),
      stockFailure.transactionRunner,
      async () => {
        throw new Error('Stock allocation failed.')
      },
    ),
    /Stock allocation failed/,
  )
  assert.equal(stockFailure.state.sale, null)
  assert.equal(stockFailure.state.lines.length, 0)
  assert.equal(stockFailure.state.receiptCounter, 0)

  const auditFailure = makeHarness({ failAudit: true })
  await assert.rejects(
    completeSale(
      makeRequest(Role.CASHIER, cashierId),
      makeInput(),
      auditFailure.transactionRunner,
      async (_request, _transaction, allocation) => ({
        quantity: allocation.quantity,
        allocations: [],
        movementIds: [],
      }),
    ),
    /Audit write failed/,
  )
  assert.equal(auditFailure.state.sale, null)
  assert.equal(auditFailure.state.lines.length, 0)
  assert.equal(auditFailure.state.payment, null)
  assert.equal(auditFailure.state.cashMovements.length, 0)
  assert.equal(auditFailure.state.receiptCounter, 0)
})
