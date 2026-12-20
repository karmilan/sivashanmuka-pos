import assert from 'node:assert/strict'
import test from 'node:test'
import { Prisma } from '@prisma/client'
import type { Request } from 'express'
import { ApiError } from '../lib/errors.js'
import { updateProduct } from './catalogue.js'
import { updateProductSchema } from '../validation/catalogue.js'

function makeHarness(options: {
  tracksExpiry?: boolean
  quantityPrecision?: number
  balances?: string[]
  reorderLevels?: string[]
  batchRemainders?: string[]
} = {}) {
  const productId = '00000000-0000-4000-8000-000000000001'
  const now = new Date('2026-01-01T00:00:00.000Z')
  const current = {
    id: productId,
    sku: null,
    name: 'Tea',
    categoryId: null,
    baseUnit: 'PIECE' as const,
    isWeighted: false,
    quantityPrecision: options.quantityPrecision ?? 3,
    defaultCost: null,
    defaultSellingPrice: new Prisma.Decimal('1.00'),
    active: true,
    tracksExpiry: options.tracksExpiry ?? false,
    createdAt: now,
    updatedAt: now,
    barcodes: [],
  }
  const balances = (options.balances ?? options.reorderLevels?.map(() => '0') ?? []).map((quantityOnHand, index) => ({
    quantityOnHand: new Prisma.Decimal(quantityOnHand),
    reorderLevel: new Prisma.Decimal(options.reorderLevels?.[index] ?? '5'),
  }))
  const batches = (options.batchRemainders ?? []).map((remainingQty) => ({
    remainingQty: new Prisma.Decimal(remainingQty),
  }))
  const lockOrder: string[] = []
  const client = {
    $queryRaw: async (strings: TemplateStringsArray) => {
      const query = strings.join(' ')
      if (query.includes('"products"')) {
        lockOrder.push('product')
        return [{ id: productId }]
      }
      if (query.includes('"inventory_balances"')) lockOrder.push('balance')
      else if (query.includes('"batches"')) lockOrder.push('batch')
      else throw new Error('Unexpected lock query.')
      return []
    },
    product: {
      findUnique: async () => ({ ...current, inventoryBalances: balances, batches }),
      update: async ({ data }: { data: Record<string, unknown> }) => {
        Object.assign(current, data)
        return current
      },
    },
    auditLog: { create: async () => ({}) },
  }
  const transactionRunner = async <T>(
    operation: (transaction: Prisma.TransactionClient) => Promise<T>,
  ): Promise<T> => operation(client as never)
  const request = {
    id: 'request-1',
    auth: { userId: 'owner-1' },
    ip: '127.0.0.1',
  } as unknown as Request
  return { current, lockOrder, productId, request, transactionRunner }
}

test('expiry tracking cannot change while physical stock exists', async () => {
  const harness = makeHarness({ balances: ['1'] })
  await assert.rejects(
    updateProduct(
      harness.request,
      harness.productId,
      updateProductSchema.parse({ tracksExpiry: true }),
      harness.transactionRunner,
    ),
    (error: unknown) => error instanceof ApiError && error.code === 'EXPIRY_TRACKING_CONFLICT',
  )
  assert.deepEqual(harness.lockOrder, ['product', 'balance', 'batch'])
})

test('expiry tracking cannot change while historical batch records remain', async () => {
  const harness = makeHarness({ batchRemainders: ['0'] })
  await assert.rejects(
    updateProduct(
      harness.request,
      harness.productId,
      updateProductSchema.parse({ tracksExpiry: true }),
      harness.transactionRunner,
    ),
    (error: unknown) => error instanceof ApiError && error.code === 'EXPIRY_TRACKING_CONFLICT',
  )
})

test('expiry tracking can change when there is no stock or batch history', async () => {
  const harness = makeHarness({ balances: ['0'] })
  const updated = await updateProduct(
    harness.request,
    harness.productId,
    updateProductSchema.parse({ tracksExpiry: true }),
    harness.transactionRunner,
  )
  assert.equal(updated.tracksExpiry, true)
})

test('precision reduction rejects unrepresentable balance, reorder level and batch quantities', async (t) => {
  for (const options of [{ balances: ['1.001'] }, { reorderLevels: ['0.001'] }, { batchRemainders: ['0.001'] }]) {
    await t.test(JSON.stringify(options), async () => {
      const harness = makeHarness({ quantityPrecision: 3, ...options })
      await assert.rejects(
        updateProduct(
          harness.request,
          harness.productId,
          updateProductSchema.parse({ quantityPrecision: 2 }),
          harness.transactionRunner,
        ),
        (error: unknown) => error instanceof ApiError && error.code === 'QUANTITY_PRECISION_CONFLICT',
      )
    })
  }
})

test('precision reduction allows quantities represented exactly at the new precision', async () => {
  const harness = makeHarness({ quantityPrecision: 3, balances: ['1.230'], batchRemainders: ['0.000'] })
  const updated = await updateProduct(
    harness.request,
    harness.productId,
    updateProductSchema.parse({ quantityPrecision: 2 }),
    harness.transactionRunner,
  )
  assert.equal(updated.quantityPrecision, 2)
})

test('unrelated product edits remain allowed with inventory history', async () => {
  const harness = makeHarness({ balances: ['1'], batchRemainders: ['1'] })
  const updated = await updateProduct(
    harness.request,
    harness.productId,
    updateProductSchema.parse({ name: 'Green tea' }),
    harness.transactionRunner,
  )
  assert.equal(updated.name, 'Green tea')
})
