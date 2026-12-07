import assert from 'node:assert/strict'
import test from 'node:test'
import { Prisma, Role, StockMovementType } from '@prisma/client'
import type { Request } from 'express'
import { ApiError } from '../lib/errors.js'
import {
  adjustStock,
  buildInventoryListQuery,
  isExpiredOnColomboDate,
  receiveStock,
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
  precision?: number
  quantityOnHand?: string
  openingStockCompleted?: boolean
  batches?: Array<{ id: string; expiryDate: string; remainingQty: string; batchCode?: string }>
  movements?: StockMovementType[]
} = {}) {
  const shopId = '00000000-0000-4000-8000-000000000001'
  const productId = '00000000-0000-4000-8000-000000000002'
  const product: TestProduct = {
    id: productId,
    sku: null,
    name: 'Tea',
    baseUnit: 'PIECE',
    quantityPrecision: options.precision ?? 3,
    active: true,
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
      update: async ({ data }: { data: { quantityOnHand: { increment: Prisma.Decimal } } }) => {
        if (!state.balance) throw new Error('Missing test balance.')
        state.balance.quantityOnHand = state.balance.quantityOnHand.plus(data.quantityOnHand.increment)
        return state.balance
      },
    },
    $queryRaw: async (strings: TemplateStringsArray) => {
      const query = strings.join(' ')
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
        const movement = { id: `movement-${++nextId}`, ...data }
        state.movements.push(movement)
        return movement
      },
    },
    auditLog: {
      create: async ({ data }: { data: Record<string, unknown> }) => {
        state.audits.push(data)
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

  return { shopId, productId, state, request, lockOrder, transactionRunner }
}

test('expiry is valid through the Colombo calendar expiry date and expires the next day', () => {
  const expiryDate = new Date('2026-01-01T00:00:00.000Z')
  assert.equal(isExpiredOnColomboDate(expiryDate, new Date('2025-12-31T18:29:59.000Z')), false)
  assert.equal(isExpiredOnColomboDate(expiryDate, new Date('2026-01-01T18:30:00.000Z')), true)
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
    select: { quantityOnHand: true, openingStockCompleted: true },
  })
  assert.deepEqual(query.select.batches?.where, { shopId: harness.shopId })
  assert.deepEqual(query.select.stockMovements, {
    where: { shopId: harness.shopId },
    take: 1,
    select: { id: true },
  })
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

