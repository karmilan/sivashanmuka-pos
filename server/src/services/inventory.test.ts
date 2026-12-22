import assert from 'node:assert/strict'
import test from 'node:test'
import { Prisma, Role, StockMovementType } from '@prisma/client'
import type { Request } from 'express'
import { ApiError } from '../lib/errors.js'
import {
  adjustStock,
  allocateSaleStock,
  buildInventoryListQuery,
  executeInventoryChange,
  isExpiredOnColomboDate,
  matchesInventoryStatus,
  planSaleStockAllocations,
  reconcileInventoryChange,
  receiveStock,
  returnPurchasedStock,
  setReorderLevel,
  setOpeningStock,
} from './inventory.js'
import {
  listInventorySchema,
  openingStockSchema,
  stockAdjustmentSchema,
  stockReceiptSchema,
} from '../validation/inventory.js'

type TestProduct = {
  id: string
  sku: string | null
  name: string
  baseUnit: 'PIECE'
  quantityPrecision: number
  active: boolean
  tracksExpiry: boolean
}

type TestBalance = {
  id: string
  shopId: string
  productId: string
  quantityOnHand: Prisma.Decimal
  reorderLevel: Prisma.Decimal
  openingStockCompleted: boolean
}

type TestBatch = {
  id: string
  shopId: string
  productId: string
  batchCode: string
  expiryDate: Date
  receivedQty: Prisma.Decimal
  remainingQty: Prisma.Decimal
}

function makeHarness(options: {
  tracksExpiry?: boolean
  active?: boolean
  precision?: number
  quantityOnHand?: string
  openingStockCompleted?: boolean
  batches?: Array<{ id: string; expiryDate: string; remainingQty: string; batchCode?: string }>
  movements?: StockMovementType[]
  failStockMovement?: boolean
  failAudit?: boolean
  failRequestAudit?: boolean
} = {}) {
  const shopId = '00000000-0000-4000-8000-000000000001'
  const productId = '00000000-0000-4000-8000-000000000002'
  const product: TestProduct = {
    id: productId,
    sku: null,
    name: 'Tea',
    baseUnit: 'PIECE',
    quantityPrecision: options.precision ?? 3,
    active: options.active ?? true,
    tracksExpiry: options.tracksExpiry ?? false,
  }
  const state: {
    balance?: TestBalance
    batches: TestBatch[]
    movements: Array<Record<string, unknown>>
    audits: Array<Record<string, unknown>>
  } = {
    ...(options.quantityOnHand !== undefined && {
      balance: {
        id: 'balance-1',
        shopId,
        productId,
        quantityOnHand: new Prisma.Decimal(options.quantityOnHand),
        reorderLevel: new Prisma.Decimal(5),
        openingStockCompleted: options.openingStockCompleted ?? false,
      },
    }),
    batches: (options.batches ?? []).map((batch) => ({
      id: batch.id,
      shopId,
      productId,
      batchCode: batch.batchCode ?? batch.id,
      expiryDate: new Date(`${batch.expiryDate}T00:00:00.000Z`),
      receivedQty: new Prisma.Decimal(batch.remainingQty),
      remainingQty: new Prisma.Decimal(batch.remainingQty),
    })),
    movements: (options.movements ?? []).map((movementType, index) => ({
      id: `existing-movement-${index}`,
      movementType,
    })),
    audits: [],
  }
  const lockOrder: string[] = []
  let nextId = 0
  const client = {
    product: {
      findUnique: async () => product,
    },
    inventoryBalance: {
      createMany: async () => {
        if (!state.balance) {
          state.balance = {
            id: 'balance-1',
            shopId,
            productId,
            quantityOnHand: new Prisma.Decimal(0),
            reorderLevel: new Prisma.Decimal(5),
            openingStockCompleted: false,
          }
        }
        return { count: 1 }
      },
      findUnique: async () => state.balance ?? null,
      updateMany: async ({ where, data }: {
        where: {
          openingStockCompleted?: boolean
          quantityOnHand?: { gte: Prisma.Decimal }
        }
        data: {
          openingStockCompleted?: boolean
          quantityOnHand?: { increment?: Prisma.Decimal; decrement?: Prisma.Decimal }
        }
      }) => {
        const balance = state.balance
        if (!balance) return { count: 0 }
        if (
          where.openingStockCompleted !== undefined
          && balance.openingStockCompleted !== where.openingStockCompleted
        ) return { count: 0 }
        if (where.quantityOnHand?.gte && balance.quantityOnHand.lt(where.quantityOnHand.gte)) return { count: 0 }
        if (data.openingStockCompleted !== undefined) balance.openingStockCompleted = data.openingStockCompleted
        if (data.quantityOnHand?.increment) {
          balance.quantityOnHand = balance.quantityOnHand.plus(data.quantityOnHand.increment)
        }
        if (data.quantityOnHand?.decrement) {
          balance.quantityOnHand = balance.quantityOnHand.minus(data.quantityOnHand.decrement)
        }
        return { count: 1 }
      },
      update: async ({ data }: { data: { quantityOnHand?: { increment: Prisma.Decimal }; reorderLevel?: Prisma.Decimal } }) => {
        if (!state.balance) throw new Error('Missing test balance.')
        if (data.quantityOnHand) state.balance.quantityOnHand = state.balance.quantityOnHand.plus(data.quantityOnHand.increment)
        if (data.reorderLevel) state.balance.reorderLevel = data.reorderLevel
        return state.balance
      },
    },
    $queryRaw: async (strings: TemplateStringsArray) => {
      const query = strings.join(' ')
      if (query.includes('pg_advisory_xact_lock')) return [{ lockAcquired: 1 }]
      if (query.includes('"products"')) {
        lockOrder.push('product')
        return [{ id: productId }]
      }
      if (query.includes('"inventory_balances"')) {
        lockOrder.push('balance')
        return state.balance ? [{ id: state.balance.id }] : []
      }
      if (query.includes('"batches"')) {
        lockOrder.push('batch')
        return state.batches.map(({ id }) => ({ id }))
      }
      throw new Error('Unexpected lock query.')
    },
    batch: {
      findMany: async ({ where }: { where: { shopId: string; productId: string } }) =>
        state.batches
          .filter((batch) => batch.shopId === where.shopId && batch.productId === where.productId)
          .sort((left, right) => left.expiryDate.getTime() - right.expiryDate.getTime() || left.id.localeCompare(right.id)),
      create: async ({ data }: {
        data: {
          shopId: string
          productId: string
          batchCode: string
          expiryDate: Date
          receivedQty: Prisma.Decimal
          remainingQty: Prisma.Decimal
        }
      }) => {
        if (state.batches.some((batch) => batch.batchCode === data.batchCode)) {
          const error = new Prisma.PrismaClientKnownRequestError('Unique conflict', {
            code: 'P2002',
            clientVersion: 'test',
            meta: { target: ['shop_id', 'product_id', 'batch_code'] },
          })
          throw error
        }
        const batch = { id: `batch-${++nextId}`, ...data }
        state.batches.push(batch)
        return batch
      },
      updateMany: async ({ where, data }: {
        where: { id: string; remainingQty: { gte: Prisma.Decimal } }
        data: { remainingQty: { decrement: Prisma.Decimal } }
      }) => {
        const batch = state.batches.find((item) => item.id === where.id)
        if (!batch || batch.remainingQty.lt(where.remainingQty.gte)) return { count: 0 }
        batch.remainingQty = batch.remainingQty.minus(data.remainingQty.decrement)
        return { count: 1 }
      },
    },
    stockMovement: {
      findFirst: async () => state.movements[0] ?? null,
      create: async ({ data }: { data: Record<string, unknown> }) => {
        if (options.failStockMovement) throw new Error('Stock movement write failed.')
        const movement = { id: `movement-${++nextId}`, ...data }
        state.movements.push(movement)
        return movement
      },
    },
    auditLog: {
      findFirst: async ({ where }: { where: { shopId: string; action: string; entity: string; entityId: string } }) =>
        state.audits.find((audit) => audit.shopId === where.shopId && audit.action === where.action
          && audit.entity === where.entity && audit.entityId === where.entityId) ?? null,
      create: async ({ data }: { data: Record<string, unknown> }) => {
        state.audits.push(data)
        if (options.failAudit || (options.failRequestAudit && data.action === 'INVENTORY_REQUEST_COMPLETED')) {
          throw new Error('Audit write failed.')
        }
        return data
      },
    },
  }
  const transactionRunner = async <T>(operation: (transaction: never) => Promise<T>): Promise<T> => {
    const savedBalance = state.balance && {
      ...state.balance,
      quantityOnHand: new Prisma.Decimal(state.balance.quantityOnHand),
    }
    const savedBatches = state.batches.map((batch) => ({
      ...batch,
      remainingQty: new Prisma.Decimal(batch.remainingQty),
    }))
    const movementCount = state.movements.length
    const auditCount = state.audits.length
    try {
      return await operation(client as never)
    } catch (error) {
      if (savedBalance) state.balance = savedBalance
      else delete state.balance
      state.batches = savedBatches
      state.movements.splice(movementCount)
      state.audits.splice(auditCount)
      throw error
    }
  }
  const request = {
    id: 'request-1',
    auth: { userId: 'owner-1', memberships: [{ shopId, role: Role.OWNER }] },
    ip: '127.0.0.1',
  } as unknown as Request

  return { shopId, productId, state, request, lockOrder, transactionRunner, client }
}

test('stock request keys replay the original result without another adjustment or receipt', async () => {
  for (const action of ['receive', 'adjust'] as const) {
    const harness = makeHarness({ quantityOnHand: '10', openingStockCompleted: true })
    const change = action === 'receive'
      ? { action, input: stockReceiptSchema.parse({ quantity: '2' }) }
      : { action, input: stockAdjustmentSchema.parse({ direction: 'DECREASE', quantity: '2', reason: 'Count' }) }
    const run = () => executeInventoryChange(harness.request, harness.shopId, harness.productId, 'key-1', change, harness.transactionRunner)
    const first = await run()
    assert.deepEqual(await run(), first)
    assert.equal(harness.state.movements.length, 1)
    assert.equal(harness.state.balance?.quantityOnHand.toString(), action === 'receive' ? '12' : '8')
    await assert.rejects(executeInventoryChange(harness.request, harness.shopId, harness.productId, 'key-1',
      { action: 'receive', input: stockReceiptSchema.parse({ quantity: '3' }) }, harness.transactionRunner),
    (error: unknown) => error instanceof ApiError && error.code === 'IDEMPOTENCY_KEY_REUSED')
    const anotherActor = { ...harness.request, auth: { ...harness.request.auth!, userId: 'owner-2' } } as Request
    await assert.rejects(executeInventoryChange(anotherActor, harness.shopId, harness.productId, 'key-1',
      change, harness.transactionRunner),
    (error: unknown) => error instanceof ApiError && error.code === 'IDEMPOTENCY_KEY_REUSED')
    assert.equal(harness.state.movements.length, 1)
  }
})

test('stock changes roll back when request recovery cannot be recorded', async () => {
  const harness = makeHarness({ quantityOnHand: '10', openingStockCompleted: true, failRequestAudit: true })
  await assert.rejects(executeInventoryChange(harness.request, harness.shopId, harness.productId, 'key-1',
    { action: 'receive', input: stockReceiptSchema.parse({ quantity: '2' }) }, harness.transactionRunner))
  assert.equal(harness.state.balance?.quantityOnHand.toString(), '10')
  assert.equal(harness.state.movements.length, 0)
})

test('purchase returns update the received batch, shop balance and stock movement together', async () => {
  const harness = makeHarness({
    tracksExpiry: true,
    quantityOnHand: '5',
    openingStockCompleted: true,
    batches: [{ id: 'batch-1', expiryDate: '2027-01-01', remainingQty: '5' }],
  })
  await harness.transactionRunner((transaction) => returnPurchasedStock(harness.request, harness.shopId, harness.productId, {
    quantity: '1.5', batchId: 'batch-1', returnId: 'return-1', reason: 'Damaged',
  }, transaction))
  assert.equal(harness.state.balance?.quantityOnHand.toString(), '3.5')
  assert.equal(harness.state.batches[0]?.remainingQty.toString(), '3.5')
  assert.equal(harness.state.movements[0]?.movementType, StockMovementType.PURCHASE_RETURN)
  assert.equal(String(harness.state.movements[0]?.qtyDelta), '-1.5')
  assert.equal(harness.state.movements[0]?.sourceId, 'return-1')
  assert.deepEqual(harness.lockOrder, ['product', 'balance', 'batch'])
})

test('purchase returns reject insufficient batches and roll back failed stock movements', async () => {
  const input = { quantity: '2', batchId: 'batch-1', returnId: 'return-1', reason: 'Damaged' }
  const insufficient = makeHarness({
    tracksExpiry: true,
    quantityOnHand: '5',
    openingStockCompleted: true,
    batches: [
      { id: 'batch-1', expiryDate: '2027-01-01', remainingQty: '1' },
      { id: 'batch-2', expiryDate: '2027-02-01', remainingQty: '4' },
    ],
  })
  await assert.rejects(insufficient.transactionRunner((transaction) =>
    returnPurchasedStock(insufficient.request, insufficient.shopId, insufficient.productId, input, transaction)))
  assert.equal(insufficient.state.balance?.quantityOnHand.toString(), '5')
  assert.equal(insufficient.state.batches[0]?.remainingQty.toString(), '1')
  const failure = makeHarness({
    tracksExpiry: true,
    quantityOnHand: '5',
    openingStockCompleted: true,
    failStockMovement: true,
    batches: [{ id: 'batch-1', expiryDate: '2027-01-01', remainingQty: '5' }],
  })
  await assert.rejects(failure.transactionRunner((transaction) =>
    returnPurchasedStock(failure.request, failure.shopId, failure.productId, input, transaction)))
  assert.equal(failure.state.balance?.quantityOnHand.toString(), '5')
  assert.equal(failure.state.batches[0]?.remainingQty.toString(), '5')
})

test('stock reconciliation confirms completed changes or prevents delayed changes', async () => {
  const change = { action: 'receive' as const, input: stockReceiptSchema.parse({ quantity: '2' }) }
  const completed = makeHarness({ quantityOnHand: '10', openingStockCompleted: true })
  await executeInventoryChange(completed.request, completed.shopId, completed.productId, 'key-1', change, completed.transactionRunner)
  assert.deepEqual(await reconcileInventoryChange(completed.request, completed.shopId, completed.productId,
    'key-1', change, completed.transactionRunner), { status: 'completed' })
  assert.equal(completed.state.balance?.quantityOnHand.toString(), '12')

  const missing = makeHarness({ quantityOnHand: '10', openingStockCompleted: true })
  assert.deepEqual(await reconcileInventoryChange(missing.request, missing.shopId, missing.productId,
    'key-1', change, missing.transactionRunner), { status: 'not-recorded' })
  await assert.rejects(executeInventoryChange(missing.request, missing.shopId, missing.productId,
    'key-1', change, missing.transactionRunner),
  (error: unknown) => error instanceof ApiError && error.code === 'INVENTORY_REQUEST_CANCELLED')
  assert.equal(missing.state.balance?.quantityOnHand.toString(), '10')
  assert.equal(missing.state.movements.length, 0)
})

test('expiry is valid through the Colombo calendar expiry date and expires the next day', () => {
  const expiryDate = new Date('2026-01-01T00:00:00.000Z')
  assert.equal(isExpiredOnColomboDate(expiryDate, new Date('2025-12-31T18:29:59.000Z')), false)
  assert.equal(isExpiredOnColomboDate(expiryDate, new Date('2026-01-01T18:30:00.000Z')), true)
})

test('sale allocation follows FEFO, includes the current expiry date, and breaks ties by batch ID', () => {
  const plan = planSaleStockAllocations(
    new Prisma.Decimal('3.2'),
    new Prisma.Decimal('10'),
    true,
    [
      { id: 'expired', batchCode: 'old', expiryDate: new Date('2026-01-01T00:00:00.000Z'), remainingQty: new Prisma.Decimal('5') },
      { id: 'tie-b', batchCode: 'b', expiryDate: new Date('2026-01-05T00:00:00.000Z'), remainingQty: new Prisma.Decimal('1') },
      { id: 'due-today', batchCode: 'today', expiryDate: new Date('2026-01-02T00:00:00.000Z'), remainingQty: new Prisma.Decimal('1.5') },
      { id: 'tie-a', batchCode: 'a', expiryDate: new Date('2026-01-05T00:00:00.000Z'), remainingQty: new Prisma.Decimal('1') },
    ],
    '2026-01-02',
  )

  assert.deepEqual(
    plan.map(({ batchId, quantity }) => [batchId, quantity.toString()]),
    [['due-today', '1.5'], ['tie-a', '1'], ['tie-b', '0.7']],
  )
})

test('sale allocation rejects insufficient unexpired stock even when expired stock remains', () => {
  assert.throws(
    () => planSaleStockAllocations(
      new Prisma.Decimal('2'),
      new Prisma.Decimal('4'),
      true,
      [
        { id: 'expired', batchCode: 'expired', expiryDate: new Date('2026-01-01T00:00:00.000Z'), remainingQty: new Prisma.Decimal('3') },
        { id: 'valid', batchCode: 'valid', expiryDate: new Date('2026-01-03T00:00:00.000Z'), remainingQty: new Prisma.Decimal('1') },
      ],
      '2026-01-02',
    ),
    (error: unknown) => error instanceof ApiError && error.code === 'INSUFFICIENT_SALEABLE_STOCK',
  )
})

test('non-expiry products allocate from the shop balance without assigning a batch', () => {
  const [allocation] = planSaleStockAllocations(
    new Prisma.Decimal('1.25'),
    new Prisma.Decimal('2'),
    false,
    [
      { id: 'unused-batch', batchCode: 'unused', expiryDate: new Date('2027-01-01T00:00:00.000Z'), remainingQty: new Prisma.Decimal('2') },
    ],
    '2026-01-02',
  )
  assert.deepEqual(allocation && {
    batchId: allocation.batchId,
    quantity: allocation.quantity.toString(),
  }, { batchId: null, quantity: '1.25' })
})

test('inventory search is shop-scoped, case-insensitive, paginated, and stably ordered', () => {
  const harness = makeHarness()
  const query = buildInventoryListQuery(harness.shopId, listInventorySchema.parse({
    q: 'tea',
    page: '3',
    pageSize: '20',
  }))
  assert.deepEqual(query.where, {
    OR: [
      { name: { contains: 'tea', mode: 'insensitive' } },
      { sku: { contains: 'tea', mode: 'insensitive' } },
      { barcodes: { some: { barcode: { contains: 'tea', mode: 'insensitive' } } } },
    ],
  })
  assert.deepEqual(query.orderBy, [{ name: 'asc' }, { id: 'asc' }])
  assert.equal(query.skip, 40)
  assert.equal(query.take, 20)
  assert.deepEqual(query.select.inventoryBalances, {
    where: { shopId: harness.shopId },
    select: { quantityOnHand: true, openingStockCompleted: true, reorderLevel: true },
  })
  assert.deepEqual(query.select.batches?.where, { shopId: harness.shopId })
  assert.deepEqual(query.select.stockMovements, {
    where: { shopId: harness.shopId },
    take: 1,
    select: { id: true },
  })
  const productQuery = buildInventoryListQuery(harness.shopId, listInventorySchema.parse({
    productId: '00000000-0000-4000-8000-000000000002',
  }))
  assert.deepEqual(productQuery.where, { id: '00000000-0000-4000-8000-000000000002' })
  assert.deepEqual(productQuery.select.inventoryBalances.where, { shopId: harness.shopId })
  assert.deepEqual(productQuery.select.batches?.where, { shopId: harness.shopId })
  const productIds = ['00000000-0000-4000-8000-000000000002', '00000000-0000-4000-8000-000000000003']
  const batchQuery = buildInventoryListQuery(harness.shopId, listInventorySchema.parse({ productIds: productIds.join(',') }))
  assert.deepEqual(batchQuery.where, { AND: [{ id: { in: productIds } }] })
  assert.deepEqual(batchQuery.select.inventoryBalances.where, { shopId: harness.shopId })
})

test('inventory filters distinguish low, out and uninitialized stock', () => {
  const item = {
    stockInitialized: true, saleableQuantity: '5', reorderLevel: '5', outOfStock: false,
    product: { tracksExpiry: false }, batches: [],
  }
  assert.equal(matchesInventoryStatus(item, 'low', '2026-12-20'), true)
  assert.equal(matchesInventoryStatus({ ...item, saleableQuantity: '5.001' }, 'low', '2026-12-20'), false)
  assert.equal(matchesInventoryStatus({ ...item, saleableQuantity: '0', outOfStock: true }, 'low', '2026-12-20'), false)
  assert.equal(matchesInventoryStatus({ ...item, saleableQuantity: '0', outOfStock: true }, 'out', '2026-12-20'), true)
  assert.equal(matchesInventoryStatus({ ...item, stockInitialized: false, saleableQuantity: '0' }, 'out', '2026-12-20'), false)
})

test('expiry filters include today and day 30, exclude empty batches and separate expired stock', () => {
  const item = {
    stockInitialized: true, saleableQuantity: '1', reorderLevel: '5', outOfStock: false,
    product: { tracksExpiry: true },
    batches: [{ expiryDate: '2026-12-20', remainingQty: '1', expired: false }],
  }
  assert.equal(matchesInventoryStatus(item, 'expiring', '2026-12-20'), true)
  assert.equal(matchesInventoryStatus({ ...item, batches: [{ expiryDate: '2027-01-19', remainingQty: '1', expired: false }] }, 'expiring', '2026-12-20'), true)
  assert.equal(matchesInventoryStatus({ ...item, batches: [{ expiryDate: '2027-01-20', remainingQty: '1', expired: false }] }, 'expiring', '2026-12-20'), false)
  assert.equal(matchesInventoryStatus({ ...item, batches: [{ expiryDate: '2026-12-19', remainingQty: '1', expired: true }] }, 'expiring', '2026-12-20'), false)
  assert.equal(matchesInventoryStatus({ ...item, batches: [{ expiryDate: '2026-12-19', remainingQty: '1', expired: true }] }, 'expired', '2026-12-20'), true)
  assert.equal(matchesInventoryStatus({ ...item, batches: [{ expiryDate: '2026-12-19', remainingQty: '0', expired: true }] }, 'expired', '2026-12-20'), false)
  assert.equal(matchesInventoryStatus({ ...item, product: { tracksExpiry: false } }, 'expiring', '2026-12-20'), false)
})

test('reorder level is shop-scoped, audited, and does not initialize stock', async () => {
  const harness = makeHarness({ precision: 2 })
  const result = await setReorderLevel(harness.request, harness.shopId, harness.productId, '2.50', harness.transactionRunner)
  assert.equal(result.reorderLevel, '2.5')
  assert.equal(harness.state.balance?.openingStockCompleted, false)
  assert.equal(harness.state.balance?.quantityOnHand.toString(), '0')
  assert.equal(harness.state.balance?.reorderLevel.toString(), '2.5')
  const inactive = makeHarness({ active: false })
  assert.equal((await setReorderLevel(
    inactive.request, inactive.shopId, inactive.productId, '4', inactive.transactionRunner,
  )).reorderLevel, '4')
  assert.equal(harness.state.movements.length, 0)
  assert.equal(harness.state.audits.length, 1)
  await assert.rejects(
    setReorderLevel(harness.request, harness.shopId, harness.productId, '2.501', harness.transactionRunner),
    (error: unknown) => error instanceof ApiError && error.code === 'INVALID_QUANTITY_PRECISION',
  )
  const opening = await setOpeningStock(
    harness.request, harness.shopId, harness.productId, openingStockSchema.parse({ quantity: '1' }), harness.transactionRunner,
  )
  assert.equal(opening.inventory.openingStockCompleted, true)
  assert.equal(harness.state.balance?.reorderLevel.toString(), '2.5')
  const failedAudit = makeHarness({ failAudit: true })
  await assert.rejects(
    setReorderLevel(failedAudit.request, failedAudit.shopId, failedAudit.productId, '3', failedAudit.transactionRunner),
    /Audit write failed/,
  )
  assert.equal(failedAudit.state.balance, undefined)
  assert.equal(failedAudit.state.audits.length, 0)
})

test('opening stock creates one balance, movement, batch, and audit atomically', async () => {
  const harness = makeHarness({ tracksExpiry: true, precision: 2 })
  const result = await setOpeningStock(
    harness.request,
    harness.shopId,
    harness.productId,
    openingStockSchema.parse({ quantity: '2.50', expiryDate: '2026-12-31' }),
    harness.transactionRunner,
  )

  assert.equal(harness.state.balance?.quantityOnHand.toString(), '2.5')
  assert.equal(harness.state.balance?.openingStockCompleted, true)
  assert.equal(result.inventory.stockInitialized, true)
  assert.equal(result.inventory.openingStockCompleted, true)
  assert.equal(harness.state.batches.length, 1)
  assert.match(harness.state.batches[0]!.batchCode, /^INT-/)
  assert.equal(harness.state.movements.length, 1)
  assert.equal(harness.state.movements[0]?.movementType, StockMovementType.OPENING_STOCK)
  assert.equal(harness.state.movements[0]?.batchId, harness.state.batches[0]?.id)
  assert.equal(harness.state.audits.length, 1)
  assert.deepEqual(result.movementIds, ['movement-2'])
})

test('opening-stock conflicts roll back the claimed balance and audit writes', async () => {
  const harness = makeHarness({
    tracksExpiry: true,
    quantityOnHand: '2',
    batches: [{ id: 'existing-batch', expiryDate: '2027-01-01', remainingQty: '2', batchCode: 'supplier-1' }],
  })
  await assert.rejects(
    setOpeningStock(
      harness.request,
      harness.shopId,
      harness.productId,
      openingStockSchema.parse({
        quantity: '1',
        expiryDate: '2027-02-01',
        batchCode: 'supplier-1',
      }),
      harness.transactionRunner,
    ),
    (error: unknown) => error instanceof ApiError && error.code === 'BATCH_CODE_CONFLICT',
  )
  assert.equal(harness.state.balance?.quantityOnHand.toString(), '2')
  assert.equal(harness.state.balance?.openingStockCompleted, false)
  assert.equal(harness.state.movements.length, 0)
  assert.equal(harness.state.audits.length, 0)
})

test('opening stock rejects duplicates and quantities beyond product precision', async () => {
  const duplicate = makeHarness({ quantityOnHand: '1', openingStockCompleted: true })
  await assert.rejects(
    setOpeningStock(
      duplicate.request,
      duplicate.shopId,
      duplicate.productId,
      openingStockSchema.parse({ quantity: '1' }),
      duplicate.transactionRunner,
    ),
    (error: unknown) => error instanceof ApiError && error.code === 'OPENING_STOCK_ALREADY_SET',
  )
  assert.equal(duplicate.state.movements.length, 0)

  const precision = makeHarness({ precision: 0 })
  await assert.rejects(
    setOpeningStock(
      precision.request,
      precision.shopId,
      precision.productId,
      openingStockSchema.parse({ quantity: '1.5' }),
      precision.transactionRunner,
    ),
    (error: unknown) => error instanceof ApiError && error.code === 'INVALID_QUANTITY_PRECISION',
  )
  assert.equal(precision.state.balance, undefined)
})

test('opening stock must precede every other stock movement', async () => {
  for (const movementType of [
    StockMovementType.STOCK_RECEIPT,
    StockMovementType.ADJUSTMENT_INCREASE,
    StockMovementType.SALE,
  ]) {
    const harness = makeHarness({
      quantityOnHand: '3',
      movements: [movementType],
    })
    await assert.rejects(
      setOpeningStock(
        harness.request,
        harness.shopId,
        harness.productId,
        openingStockSchema.parse({ quantity: '1' }),
        harness.transactionRunner,
      ),
      (error: unknown) => error instanceof ApiError && error.code === 'OPENING_STOCK_NOT_FIRST',
    )
    assert.equal(harness.state.balance?.quantityOnHand.toString(), '3')
    assert.equal(harness.state.balance?.openingStockCompleted, false)
    assert.equal(harness.state.movements.length, 1)
    assert.equal(harness.state.audits.length, 0)
  }
})

test('receipts and adjustments require initialization while legacy movement history remains initialized', async () => {
  const uninitializedReceipt = makeHarness()
  await assert.rejects(
    receiveStock(
      uninitializedReceipt.request,
      uninitializedReceipt.shopId,
      uninitializedReceipt.productId,
      stockReceiptSchema.parse({ quantity: '1' }),
      uninitializedReceipt.transactionRunner,
    ),
    (error: unknown) => error instanceof ApiError && error.code === 'OPENING_STOCK_REQUIRED',
  )
  assert.equal(uninitializedReceipt.state.balance, undefined)
  assert.equal(uninitializedReceipt.state.movements.length, 0)
  assert.equal(uninitializedReceipt.state.audits.length, 0)

  const uninitializedAdjustment = makeHarness()
  await assert.rejects(
    adjustStock(
      uninitializedAdjustment.request,
      uninitializedAdjustment.shopId,
      uninitializedAdjustment.productId,
      stockAdjustmentSchema.parse({ direction: 'INCREASE', quantity: '1', reason: 'Stock correction' }),
      uninitializedAdjustment.transactionRunner,
    ),
    (error: unknown) => error instanceof ApiError && error.code === 'OPENING_STOCK_REQUIRED',
  )
  assert.equal(uninitializedAdjustment.state.balance, undefined)
  assert.equal(uninitializedAdjustment.state.movements.length, 0)
  assert.equal(uninitializedAdjustment.state.audits.length, 0)

  const legacyReceipt = makeHarness({
    quantityOnHand: '1',
    movements: [StockMovementType.STOCK_RECEIPT],
  })
  const legacyReceiptResult = await receiveStock(
    legacyReceipt.request,
    legacyReceipt.shopId,
    legacyReceipt.productId,
    stockReceiptSchema.parse({ quantity: '1' }),
    legacyReceipt.transactionRunner,
  )
  assert.equal(legacyReceipt.state.balance?.quantityOnHand.toString(), '2')
  assert.equal(legacyReceipt.state.balance?.openingStockCompleted, false)
  assert.equal(legacyReceipt.state.movements.length, 2)
  assert.equal(legacyReceiptResult.inventory.openingStockCompleted, false)
  assert.equal(legacyReceiptResult.inventory.stockInitialized, true)

  const legacyAdjustment = makeHarness({
    quantityOnHand: '1',
    movements: [StockMovementType.ADJUSTMENT_INCREASE],
  })
  const legacyAdjustmentResult = await adjustStock(
    legacyAdjustment.request,
    legacyAdjustment.shopId,
    legacyAdjustment.productId,
    stockAdjustmentSchema.parse({ direction: 'INCREASE', quantity: '1', reason: 'Stock correction' }),
    legacyAdjustment.transactionRunner,
  )
  assert.equal(legacyAdjustment.state.balance?.quantityOnHand.toString(), '2')
  assert.equal(legacyAdjustment.state.balance?.openingStockCompleted, false)
  assert.equal(legacyAdjustment.state.movements.length, 2)
  assert.equal(legacyAdjustmentResult.inventory.openingStockCompleted, false)
  assert.equal(legacyAdjustmentResult.inventory.stockInitialized, true)
})

test('receiving expiry-tracked stock requires expiry and generates a batch code', async () => {
  const missingExpiry = makeHarness({ tracksExpiry: true, precision: 2 })
  await assert.rejects(
    receiveStock(
      missingExpiry.request,
      missingExpiry.shopId,
      missingExpiry.productId,
      stockReceiptSchema.parse({ quantity: '1.25' }),
      missingExpiry.transactionRunner,
    ),
    (error: unknown) => error instanceof ApiError && error.code === 'EXPIRY_DATE_REQUIRED',
  )
  assert.equal(missingExpiry.state.balance, undefined)

  const harness = makeHarness({ tracksExpiry: true, precision: 2, quantityOnHand: '0', openingStockCompleted: true })
  const result = await receiveStock(
    harness.request,
    harness.shopId,
    harness.productId,
    stockReceiptSchema.parse({ quantity: '1.25', expiryDate: '2027-01-31' }),
    harness.transactionRunner,
  )
  assert.equal(result.inventory.quantityOnHand, '1.25')
  assert.match(harness.state.batches[0]!.batchCode, /^INT-/)
  assert.equal(harness.state.movements[0]?.movementType, StockMovementType.STOCK_RECEIPT)
  assert.equal(harness.state.audits.length, 1)
})

test('expiry-tracked adjustment increases create a batch and matching movement', async () => {
  const harness = makeHarness({
    tracksExpiry: true,
    precision: 2,
    quantityOnHand: '0',
    openingStockCompleted: true,
  })
  const result = await adjustStock(
    harness.request,
    harness.shopId,
    harness.productId,
    stockAdjustmentSchema.parse({
      direction: 'INCREASE',
      quantity: '0.75',
      reason: 'Stock count correction',
      expiryDate: '2027-03-01',
    }),
    harness.transactionRunner,
  )

  assert.equal(result.inventory.quantityOnHand, '0.75')
  assert.equal(harness.state.batches[0]?.remainingQty.toString(), '0.75')
  assert.equal(harness.state.movements[0]?.movementType, StockMovementType.ADJUSTMENT_INCREASE)
  assert.equal(harness.state.movements[0]?.batchId, harness.state.batches[0]?.id)
  assert.equal(harness.state.audits.length, 1)
})

test('decreases allocate expiry-tracked batches earliest-expiry-first, including expired stock', async () => {
  const harness = makeHarness({
    tracksExpiry: true,
    precision: 2,
    quantityOnHand: '5',
    openingStockCompleted: true,
    batches: [
      { id: 'future', expiryDate: '2027-01-01', remainingQty: '3' },
      { id: 'expired', expiryDate: '2020-01-01', remainingQty: '2' },
    ],
  })
  const result = await adjustStock(
    harness.request,
    harness.shopId,
    harness.productId,
    stockAdjustmentSchema.parse({ direction: 'DECREASE', quantity: '2.5', reason: 'Count correction' }),
    harness.transactionRunner,
  )

  assert.equal(result.inventory.quantityOnHand, '2.5')
  assert.equal(harness.state.batches.find(({ id }) => id === 'expired')?.remainingQty.toString(), '0')
  assert.equal(harness.state.batches.find(({ id }) => id === 'future')?.remainingQty.toString(), '2.5')
  assert.deepEqual(harness.state.movements.map(({ batchId, qtyDelta }) => [batchId, (qtyDelta as Prisma.Decimal).toString()]), [
    ['expired', '-2'],
    ['future', '-0.5'],
  ])
  assert.equal(harness.state.audits.length, 1)
})

test('sale allocation decrements FEFO batches, balance, and records SALE movements in the caller transaction', async () => {
  const harness = makeHarness({
    tracksExpiry: true,
    precision: 2,
    quantityOnHand: '5',
    openingStockCompleted: true,
    batches: [
      { id: 'expired', expiryDate: '2020-01-01', remainingQty: '2' },
      { id: 'batch-b', expiryDate: '2027-01-01', remainingQty: '1.5' },
      { id: 'batch-a', expiryDate: '2027-01-01', remainingQty: '1.5' },
    ],
  })

  const result = await harness.transactionRunner((transaction) => allocateSaleStock(harness.request, transaction, {
    shopId: harness.shopId,
    productId: harness.productId,
    saleId: 'sale-1',
    quantity: '2.75',
  }))

  assert.deepEqual(result.allocations, [
    { batchId: 'batch-a', quantity: '1.5' },
    { batchId: 'batch-b', quantity: '1.25' },
  ])
  assert.equal(harness.state.balance?.quantityOnHand.toString(), '2.25')
  assert.equal(harness.state.batches.find(({ id }) => id === 'expired')?.remainingQty.toString(), '2')
  assert.equal(harness.state.batches.find(({ id }) => id === 'batch-a')?.remainingQty.toString(), '0')
  assert.equal(harness.state.batches.find(({ id }) => id === 'batch-b')?.remainingQty.toString(), '0.25')
  assert.deepEqual(
    harness.state.movements.map(({ batchId, qtyDelta, movementType, sourceType, sourceId, actorId }) => [
      batchId,
      (qtyDelta as Prisma.Decimal).toString(),
      movementType,
      sourceType,
      sourceId,
      actorId,
    ]),
    [
      ['batch-a', '-1.5', StockMovementType.SALE, 'SALE', 'sale-1', 'owner-1'],
      ['batch-b', '-1.25', StockMovementType.SALE, 'SALE', 'sale-1', 'owner-1'],
    ],
  )
  assert.equal(harness.state.audits.length, 1)
  assert.equal(harness.state.audits[0]?.actorId, 'owner-1')
  assert.deepEqual(harness.state.audits[0]?.metadata, {
    productId: harness.productId,
    saleId: 'sale-1',
    quantity: '2.75',
    movementIds: result.movementIds,
    allocations: result.allocations,
  })
  assert.deepEqual(harness.lockOrder, ['product', 'balance', 'batch'])
})

test('sale allocation preserves non-batch stock behavior and enforces product precision', async () => {
  const nonExpiry = makeHarness({
    tracksExpiry: false,
    precision: 2,
    quantityOnHand: '2.5',
    openingStockCompleted: true,
  })
  const result = await nonExpiry.transactionRunner((transaction) => allocateSaleStock(nonExpiry.request, transaction, {
    shopId: nonExpiry.shopId,
    productId: nonExpiry.productId,
    saleId: 'sale-2',
    quantity: '1.25',
  }))
  assert.deepEqual(result.allocations, [{ batchId: null, quantity: '1.25' }])
  assert.equal(nonExpiry.state.balance?.quantityOnHand.toString(), '1.25')
  assert.equal(nonExpiry.state.movements[0]?.batchId, undefined)
  assert.equal(nonExpiry.state.movements[0]?.movementType, StockMovementType.SALE)

  const invalidPrecision = makeHarness({ precision: 2, quantityOnHand: '2', openingStockCompleted: true })
  await assert.rejects(
    invalidPrecision.transactionRunner((transaction) => allocateSaleStock(invalidPrecision.request, transaction, {
      shopId: invalidPrecision.shopId,
      productId: invalidPrecision.productId,
      saleId: 'sale-3',
      quantity: '1.001',
    })),
    (error: unknown) => error instanceof ApiError && error.code === 'INVALID_QUANTITY_PRECISION',
  )
  await assert.rejects(
    invalidPrecision.transactionRunner((transaction) => allocateSaleStock(invalidPrecision.request, transaction, {
      shopId: invalidPrecision.shopId,
      productId: invalidPrecision.productId,
      saleId: 'sale-3',
      quantity: '1e2',
    })),
    (error: unknown) => error instanceof ApiError && error.code === 'INVALID_QUANTITY',
  )
  assert.equal(invalidPrecision.state.balance?.quantityOnHand.toString(), '2')
  assert.equal(invalidPrecision.state.movements.length, 0)
})

test('sale allocation movement and audit failures roll back through the caller transaction', async () => {
  const harness = makeHarness({
    tracksExpiry: true,
    precision: 2,
    quantityOnHand: '2',
    openingStockCompleted: true,
    batches: [{ id: 'batch-1', expiryDate: '2099-01-01', remainingQty: '2' }],
    failStockMovement: true,
  })

  await assert.rejects(
    harness.transactionRunner((transaction) => allocateSaleStock(harness.request, transaction, {
      shopId: harness.shopId,
      productId: harness.productId,
      saleId: 'sale-4',
      quantity: '1.5',
    })),
    /Stock movement write failed/,
  )
  assert.equal(harness.state.balance?.quantityOnHand.toString(), '2')
  assert.equal(harness.state.batches[0]?.remainingQty.toString(), '2')
  assert.equal(harness.state.movements.length, 0)

  const auditFailure = makeHarness({
    tracksExpiry: true,
    precision: 2,
    quantityOnHand: '2',
    openingStockCompleted: true,
    batches: [{ id: 'batch-1', expiryDate: '2099-01-01', remainingQty: '2' }],
    failAudit: true,
  })
  await assert.rejects(
    auditFailure.transactionRunner((transaction) => allocateSaleStock(auditFailure.request, transaction, {
      shopId: auditFailure.shopId,
      productId: auditFailure.productId,
      saleId: 'sale-5',
      quantity: '1.5',
    })),
    /Audit write failed/,
  )
  assert.equal(auditFailure.state.balance?.quantityOnHand.toString(), '2')
  assert.equal(auditFailure.state.batches[0]?.remainingQty.toString(), '2')
  assert.equal(auditFailure.state.movements.length, 0)
  assert.equal(auditFailure.state.audits.length, 0)
})

test('inventory inconsistencies reject writes without partial changes', async () => {
  const harness = makeHarness({
    tracksExpiry: true,
    quantityOnHand: '3',
    openingStockCompleted: true,
    batches: [{ id: 'batch-1', expiryDate: '2027-01-01', remainingQty: '2' }],
  })
  await assert.rejects(
    receiveStock(
      harness.request,
      harness.shopId,
      harness.productId,
      stockReceiptSchema.parse({ quantity: '1', expiryDate: '2027-01-01' }),
      harness.transactionRunner,
    ),
    (error: unknown) => error instanceof ApiError && error.code === 'INVENTORY_INCONSISTENT',
  )
  assert.equal(harness.state.balance?.quantityOnHand.toString(), '3')
  assert.equal(harness.state.batches[0]?.remainingQty.toString(), '2')
  assert.equal(harness.state.movements.length, 0)
  assert.equal(harness.state.audits.length, 0)
})

test('all stock-write transactions lock product, balance, and batches in that order', async () => {
  const opening = makeHarness()
  await setOpeningStock(
    opening.request,
    opening.shopId,
    opening.productId,
    openingStockSchema.parse({ quantity: '1' }),
    opening.transactionRunner,
  )
  assert.deepEqual(opening.lockOrder, ['product', 'balance', 'batch'])

  const receipt = makeHarness({ quantityOnHand: '0', openingStockCompleted: true })
  await receiveStock(
    receipt.request,
    receipt.shopId,
    receipt.productId,
    stockReceiptSchema.parse({ quantity: '1' }),
    receipt.transactionRunner,
  )
  assert.deepEqual(receipt.lockOrder, ['product', 'balance', 'batch'])

  const adjustment = makeHarness({ quantityOnHand: '0', openingStockCompleted: true })
  await adjustStock(
    adjustment.request,
    adjustment.shopId,
    adjustment.productId,
    stockAdjustmentSchema.parse({ direction: 'INCREASE', quantity: '1', reason: 'Stock correction' }),
    adjustment.transactionRunner,
  )
  assert.deepEqual(adjustment.lockOrder, ['product', 'balance', 'batch'])
})

