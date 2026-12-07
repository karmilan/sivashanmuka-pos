import { randomUUID } from 'node:crypto'
import { Prisma, StockMovementType } from '@prisma/client'
import type { Request } from 'express'
import type { z } from 'zod'
import { writeAudit } from '../lib/audit.js'
import { ApiError } from '../lib/errors.js'
import { prisma } from '../lib/prisma.js'
import { lockProductForUpdate } from './product-lock.js'
import type {
  listInventoryMovementsSchema,
  listInventorySchema,
  openingStockSchema,
  stockAdjustmentSchema,
  stockReceiptSchema,
} from '../validation/inventory.js'

const inventoryProductSelect = {
  id: true,
  sku: true,
  name: true,
  baseUnit: true,
  quantityPrecision: true,
  active: true,
  tracksExpiry: true,
} satisfies Prisma.ProductSelect

const inventoryProductRowSelect = (shopId: string) => ({
  ...inventoryProductSelect,
  inventoryBalances: {
    where: { shopId },
    select: { quantityOnHand: true, openingStockCompleted: true },
  },
  batches: {
    where: { shopId },
    orderBy: [{ expiryDate: 'asc' }, { id: 'asc' }],
    select: {
      id: true,
      batchCode: true,
      expiryDate: true,
      remainingQty: true,
    },
  },
  stockMovements: {
    where: { shopId },
    take: 1,
    select: { id: true },
  },
}) satisfies Prisma.ProductSelect

type InventoryProduct = Prisma.ProductGetPayload<{ select: typeof inventoryProductSelect }>
type InventoryProductRow = Prisma.ProductGetPayload<{ select: ReturnType<typeof inventoryProductRowSelect> }>
type InventoryTransactionRunner = <T>(
  operation: (transaction: Prisma.TransactionClient) => Promise<T>,
) => Promise<T>
type ListInventoryQuery = z.infer<typeof listInventorySchema>
type ListMovementQuery = z.infer<typeof listInventoryMovementsSchema>
type OpeningStockInput = z.infer<typeof openingStockSchema>
type StockReceiptInput = z.infer<typeof stockReceiptSchema>
type StockAdjustmentInput = z.infer<typeof stockAdjustmentSchema>
type BatchInput = { expiryDate?: string | undefined; batchCode?: string | undefined }
type InventoryBatch = {
  id: string
  batchCode: string
  expiryDate: Date
  remainingQty: Prisma.Decimal
}
const maxStockQuantity = new Prisma.Decimal('99999999999.999')

function colomboDate(now = new Date()): string {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Colombo',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(now)
  const part = (type: 'year' | 'month' | 'day') => parts.find((value) => value.type === type)?.value
  const year = part('year')
  const month = part('month')
  const day = part('day')
  if (!year || !month || !day) throw new Error('Unable to determine the Sri Lanka calendar date.')
  return `${year}-${month}-${day}`
}

function dateOnly(date: Date): string {
  return date.toISOString().slice(0, 10)
}

export function isExpiredOnColomboDate(expiryDate: Date, now = new Date()): boolean {
  return dateOnly(expiryDate) < colomboDate(now)
}

function parseDateOnly(value: string): Date {
  return new Date(`${value}T00:00:00.000Z`)
}

function quantityForProduct(value: string, precision: number): Prisma.Decimal {
  const quantity = new Prisma.Decimal(value)
  if (!quantity.isFinite() || quantity.lte(0)) {
    throw new ApiError(400, 'INVALID_QUANTITY', 'Quantity must be greater than zero.')
  }
  if (!quantity.eq(quantity.toDecimalPlaces(precision))) {
    throw new ApiError(400, 'INVALID_QUANTITY_PRECISION', `Quantity supports at most ${precision} decimal places.`)
  }
  return quantity
}

function assertStockCapacity(current: Prisma.Decimal, increase: Prisma.Decimal): void {
  if (current.plus(increase).gt(maxStockQuantity)) {
    throw new ApiError(400, 'QUANTITY_OUT_OF_RANGE', 'The resulting stock exceeds the supported quantity range.')
  }
}

function assertActor(request: Request): string {
  if (!request.auth) throw new ApiError(401, 'UNAUTHENTICATED', 'Sign in is required.')
  return request.auth.userId
}

async function requireActiveProduct(
  client: Prisma.TransactionClient,
  productId: string,
): Promise<InventoryProduct> {
  const product = await client.product.findUnique({
    where: { id: productId },
    select: inventoryProductSelect,
  })
  if (!product) throw new ApiError(404, 'PRODUCT_NOT_FOUND', 'The product was not found.')
  if (!product.active) throw new ApiError(409, 'PRODUCT_INACTIVE', 'Stock cannot be changed for an inactive product.')
  return product
}

async function requireProduct(productId: string): Promise<InventoryProduct> {
  const product = await prisma.product.findUnique({
    where: { id: productId },
    select: inventoryProductSelect,
  })
  if (!product) throw new ApiError(404, 'PRODUCT_NOT_FOUND', 'The product was not found.')
  return product
}

function assertBatchReconciliation(
  product: InventoryProduct,
  quantityOnHand: Prisma.Decimal,
  batches: readonly InventoryBatch[],
): void {
  if (!product.tracksExpiry) return
  const batchQuantity = batches.reduce(
    (total, batch) => total.plus(batch.remainingQty),
    new Prisma.Decimal(0),
  )
  if (!batchQuantity.eq(quantityOnHand)) {
    throw new ApiError(
      409,
      'INVENTORY_INCONSISTENT',
      'Batch quantities do not reconcile with the physical inventory balance.',
    )
  }
}

function inventoryDto(
  product: InventoryProduct,
  quantityOnHand: Prisma.Decimal,
  batches: readonly InventoryBatch[],
  openingStockCompleted: boolean,
  hasStockMovements: boolean,
) {
  const trackedBatches = product.tracksExpiry
    ? batches.map((batch) => ({
      id: batch.id,
      batchCode: batch.batchCode,
      expiryDate: dateOnly(batch.expiryDate),
      remainingQty: batch.remainingQty.toString(),
      expired: isExpiredOnColomboDate(batch.expiryDate),
    }))
    : []
  const expiredQuantity = product.tracksExpiry
    ? batches.reduce(
      (total, batch) => isExpiredOnColomboDate(batch.expiryDate) ? total.plus(batch.remainingQty) : total,
      new Prisma.Decimal(0),
    )
    : new Prisma.Decimal(0)
  return {
    product: {
      id: product.id,
      sku: product.sku,
      name: product.name,
      baseUnit: product.baseUnit,
      quantityPrecision: product.quantityPrecision,
      active: product.active,
      tracksExpiry: product.tracksExpiry,
    },
    quantityOnHand: quantityOnHand.toString(),
    saleableQuantity: quantityOnHand.minus(expiredQuantity).toString(),
    expiredQuantity: expiredQuantity.toString(),
    openingStockCompleted,
    stockInitialized: openingStockCompleted || hasStockMovements,
    batches: trackedBatches,
  }
}

async function readBatches(
  client: Prisma.TransactionClient,
  shopId: string,
  productId: string,
): Promise<InventoryBatch[]> {
  return client.batch.findMany({
    where: { shopId, productId },
    orderBy: [{ expiryDate: 'asc' }, { id: 'asc' }],
    select: { id: true, batchCode: true, expiryDate: true, remainingQty: true },
  })
}

async function readSnapshot(
  client: Prisma.TransactionClient,
  shopId: string,
  product: InventoryProduct,
) {
  const [balance, batches, existingMovement] = await Promise.all([
    client.inventoryBalance.findUnique({ where: { shopId_productId: { shopId, productId: product.id } } }),
    readBatches(client, shopId, product.id),
    client.stockMovement.findFirst({
      where: { shopId, productId: product.id },
      select: { id: true },
    }),
  ])
  const quantityOnHand = balance?.quantityOnHand ?? new Prisma.Decimal(0)
  assertBatchReconciliation(product, quantityOnHand, batches)
  return inventoryDto(
    product,
    quantityOnHand,
    batches,
    balance?.openingStockCompleted ?? false,
    existingMovement !== null,
  )
}

async function ensureBalanceAndLock(
  client: Prisma.TransactionClient,
  shopId: string,
  productId: string,
) {
  await client.inventoryBalance.createMany({
    data: [{ shopId, productId }],
    skipDuplicates: true,
  })
  const locked = await client.$queryRaw<Array<{ id: string }>>`
    SELECT "id"
    FROM "inventory_balances"
    WHERE "shop_id" = ${shopId} AND "product_id" = ${productId}
    FOR UPDATE
  `
  if (locked.length !== 1) {
    throw new ApiError(500, 'INVENTORY_BALANCE_UNAVAILABLE', 'The inventory balance could not be locked.')
  }
  const balance = await client.inventoryBalance.findUnique({
    where: { shopId_productId: { shopId, productId } },
  })
  if (!balance) {
    throw new ApiError(500, 'INVENTORY_BALANCE_UNAVAILABLE', 'The inventory balance could not be loaded.')
  }
  return balance
}

async function lockBatches(
  client: Prisma.TransactionClient,
  shopId: string,
  productId: string,
): Promise<void> {
  await client.$queryRaw<Array<{ id: string }>>`
    SELECT "id"
    FROM "batches"
    WHERE "shop_id" = ${shopId} AND "product_id" = ${productId}
    ORDER BY "expiry_date" ASC, "id" ASC
    FOR UPDATE
  `
}

async function assertCurrentConsistency(
  client: Prisma.TransactionClient,
  shopId: string,
  product: InventoryProduct,
  quantityOnHand: Prisma.Decimal,
): Promise<InventoryBatch[]> {
  const batches = await readBatches(client, shopId, product.id)
  assertBatchReconciliation(product, quantityOnHand, batches)
  return batches
}

function internalBatchCode(): string {
  return `INT-${randomUUID()}`
}

function assertBatchInputs(
  product: InventoryProduct,
  input: BatchInput,
): void {
  if (product.tracksExpiry && !input.expiryDate) {
    throw new ApiError(400, 'EXPIRY_DATE_REQUIRED', 'An expiry date is required for this product.')
  }
  if (!product.tracksExpiry && (input.expiryDate !== undefined || input.batchCode !== undefined)) {
    throw new ApiError(400, 'BATCH_NOT_SUPPORTED', 'Batch details are only valid for expiry-tracked products.')
  }
}

async function createBatch(
  client: Prisma.TransactionClient,
  shopId: string,
  productId: string,
  quantity: Prisma.Decimal,
  input: BatchInput,
) {
  if (!input.expiryDate) return undefined
  return client.batch.create({
    data: {
      shopId,
      productId,
      batchCode: input.batchCode ?? internalBatchCode(),
      expiryDate: parseDateOnly(input.expiryDate),
      receivedQty: quantity,
      remainingQty: quantity,
    },
  })
}

async function createMovement(
  client: Prisma.TransactionClient,
  data: {
    shopId: string
    productId: string
    batchId?: string | undefined
    qtyDelta: Prisma.Decimal
    movementType: StockMovementType
    actorId: string
    reason?: string | undefined
  },
) {
  return client.stockMovement.create({
    data: {
      shopId: data.shopId,
      productId: data.productId,
      ...(data.batchId && { batchId: data.batchId }),
      qtyDelta: data.qtyDelta,
      movementType: data.movementType,
      actorId: data.actorId,
      ...(data.reason && { reason: data.reason }),
    },
  })
}

async function findExistingMovement(
  client: Prisma.TransactionClient,
  shopId: string,
  productId: string,
) {
  return client.stockMovement.findFirst({
    where: { shopId, productId },
    select: { movementType: true },
  })
}

function assertOpeningStockCanBeRecorded(
  openingStockCompleted: boolean,
  existingMovement: Awaited<ReturnType<typeof findExistingMovement>>,
): void {
  if (openingStockCompleted || existingMovement?.movementType === StockMovementType.OPENING_STOCK) {
    throw new ApiError(409, 'OPENING_STOCK_ALREADY_SET', 'Opening stock has already been completed for this product and shop.')
  }
  if (existingMovement) {
    throw new ApiError(
      409,
      'OPENING_STOCK_NOT_FIRST',
      'Opening stock must be recorded before any other stock movement for this product and shop.',
    )
  }
}

function assertStockInitialized(
  openingStockCompleted: boolean,
  existingMovement: Awaited<ReturnType<typeof findExistingMovement>>,
): void {
  if (!openingStockCompleted && !existingMovement) {
    throw new ApiError(
      409,
      'OPENING_STOCK_REQUIRED',
      'Opening stock must be recorded before receiving or adjusting stock.',
    )
  }
}

function translateInventoryError(error: unknown): never {
  if (error instanceof Prisma.PrismaClientKnownRequestError) {
    if (error.code === 'P2002') {
      const target = error.meta?.target
      const fields = Array.isArray(target) ? target.join(',') : String(target ?? '')
      if (fields.includes('batch_code')) {
        throw new ApiError(409, 'BATCH_CODE_CONFLICT', 'That batch number is already in use for this product and shop.')
      }
      throw new ApiError(409, 'INVENTORY_CONFLICT', 'The inventory request conflicts with an existing record.')
    }
    if (error.code === 'P2025') {
      throw new ApiError(404, 'INVENTORY_RECORD_NOT_FOUND', 'The inventory record was not found.')
    }
  }
  throw error
}

function runTransaction<T>(
  operation: (client: Prisma.TransactionClient) => Promise<T>,
  transactionRunner: InventoryTransactionRunner,
): Promise<T> {
  return transactionRunner(operation)
}

export async function listInventory(shopId: string, query: ListInventoryQuery) {
  const productQuery = buildInventoryListQuery(shopId, query)
  const [products, total] = await Promise.all([
    prisma.product.findMany(productQuery),
    prisma.product.count({ where: productQuery.where }),
  ])
  const items = products.map((product: InventoryProductRow) => {
    const balance = product.inventoryBalances[0]?.quantityOnHand ?? new Prisma.Decimal(0)
    assertBatchReconciliation(product, balance, product.batches)
    return inventoryDto(
      product,
      balance,
      product.batches,
      product.inventoryBalances[0]?.openingStockCompleted ?? false,
      product.stockMovements.length > 0,
    )
  })
  return { items, page: query.page, pageSize: query.pageSize, total }
}

export function buildInventoryListQuery(shopId: string, query: ListInventoryQuery) {
  const where: Prisma.ProductWhereInput = query.q
    ? {
      OR: [
        { name: { contains: query.q, mode: 'insensitive' } },
        { sku: { contains: query.q, mode: 'insensitive' } },
        { barcodes: { some: { barcode: { contains: query.q, mode: 'insensitive' } } } },
      ],
    }
    : {}
  return {
    where,
    select: inventoryProductRowSelect(shopId),
    orderBy: [{ name: 'asc' }, { id: 'asc' }],
    skip: (query.page - 1) * query.pageSize,
    take: query.pageSize,
  } satisfies Prisma.ProductFindManyArgs
}

export async function listInventoryMovements(
  shopId: string,
  productId: string,
  query: ListMovementQuery,
) {
  await requireProduct(productId)
  const where = { shopId, productId }
  const [movements, total] = await Promise.all([
    prisma.stockMovement.findMany({
      where,
      include: {
        actor: { select: { id: true, name: true } },
        batch: { select: { id: true, batchCode: true, expiryDate: true } },
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      skip: (query.page - 1) * query.pageSize,
      take: query.pageSize,
    }),
    prisma.stockMovement.count({ where }),
  ])
  return {
    movements: movements.map((movement) => ({
      id: movement.id,
      movementType: movement.movementType,
      qtyDelta: movement.qtyDelta.toString(),
      reason: movement.reason,
      createdAt: movement.createdAt.toISOString(),
      actor: movement.actor,
      batch: movement.batch
        ? {
          id: movement.batch.id,
          batchCode: movement.batch.batchCode,
          expiryDate: dateOnly(movement.batch.expiryDate),
        }
        : null,
    })),
    page: query.page,
    pageSize: query.pageSize,
    total,
  }
}

export async function setOpeningStock(
  request: Request,
  shopId: string,
  productId: string,
  input: OpeningStockInput,
  transactionRunner: InventoryTransactionRunner = (operation) => prisma.$transaction(operation),
) {
  const actorId = assertActor(request)
  try {
    return await runTransaction(async (client) => {
      await lockProductForUpdate(client, productId)
      const product = await requireActiveProduct(client, productId)
      assertBatchInputs(product, input)
      const quantity = quantityForProduct(input.quantity, product.quantityPrecision)
      const balance = await ensureBalanceAndLock(client, shopId, productId)
      await lockBatches(client, shopId, productId)
      const existingMovement = await findExistingMovement(client, shopId, productId)
      assertOpeningStockCanBeRecorded(balance.openingStockCompleted, existingMovement)
      await assertCurrentConsistency(client, shopId, product, balance.quantityOnHand)
      assertStockCapacity(balance.quantityOnHand, quantity)

      const claimed = await client.inventoryBalance.updateMany({
        where: { shopId, productId, openingStockCompleted: false },
        data: {
          quantityOnHand: { increment: quantity },
          openingStockCompleted: true,
        },
      })
      if (claimed.count !== 1) {
        throw new ApiError(409, 'OPENING_STOCK_ALREADY_SET', 'Opening stock has already been completed for this product and shop.')
      }

      const batch = await createBatch(client, shopId, productId, quantity, input)
      const movement = await createMovement(client, {
        shopId,
        productId,
        batchId: batch?.id,
        qtyDelta: quantity,
        movementType: StockMovementType.OPENING_STOCK,
        actorId,
      })
      await writeAudit(request, {
        action: 'INVENTORY_OPENING_STOCK_SET',
        entity: 'InventoryBalance',
        entityId: balance.id,
        shopId,
        metadata: {
          productId,
          quantity: quantity.toString(),
          movementId: movement.id,
          batchId: batch?.id ?? null,
        },
      }, client)

      const result = await readSnapshot(client, shopId, product)
      return { inventory: result, movementIds: [movement.id] }
    }, transactionRunner)
  } catch (error) {
    translateInventoryError(error)
  }
}

export async function receiveStock(
  request: Request,
  shopId: string,
  productId: string,
  input: StockReceiptInput,
  transactionRunner: InventoryTransactionRunner = (operation) => prisma.$transaction(operation),
) {
  const actorId = assertActor(request)
  try {
    return await runTransaction(async (client) => {
      await lockProductForUpdate(client, productId)
      const product = await requireActiveProduct(client, productId)
      assertBatchInputs(product, input)
      const quantity = quantityForProduct(input.quantity, product.quantityPrecision)
      const balance = await ensureBalanceAndLock(client, shopId, productId)
      await lockBatches(client, shopId, productId)
      const existingMovement = await findExistingMovement(client, shopId, productId)
      assertStockInitialized(balance.openingStockCompleted, existingMovement)
      await assertCurrentConsistency(client, shopId, product, balance.quantityOnHand)
      assertStockCapacity(balance.quantityOnHand, quantity)

      const batch = await createBatch(client, shopId, productId, quantity, input)
      await client.inventoryBalance.update({
        where: { shopId_productId: { shopId, productId } },
        data: { quantityOnHand: { increment: quantity } },
      })
      const movement = await createMovement(client, {
        shopId,
        productId,
        batchId: batch?.id,
        qtyDelta: quantity,
        movementType: StockMovementType.STOCK_RECEIPT,
        actorId,
      })
      await writeAudit(request, {
        action: 'INVENTORY_STOCK_RECEIVED',
        entity: 'InventoryBalance',
        entityId: balance.id,
        shopId,
        metadata: {
          productId,
          quantity: quantity.toString(),
          movementId: movement.id,
          batchId: batch?.id ?? null,
        },
      }, client)

      const result = await readSnapshot(client, shopId, product)
      return { inventory: result, movementIds: [movement.id] }
    }, transactionRunner)
  } catch (error) {
    translateInventoryError(error)
  }
}

export async function adjustStock(
  request: Request,
  shopId: string,
  productId: string,
  input: StockAdjustmentInput,
  transactionRunner: InventoryTransactionRunner = (operation) => prisma.$transaction(operation),
) {
  const actorId = assertActor(request)
  try {
    return await runTransaction(async (client) => {
      await lockProductForUpdate(client, productId)
      const product = await requireActiveProduct(client, productId)
      if (input.direction === 'INCREASE') assertBatchInputs(product, input)
      const quantity = quantityForProduct(input.quantity, product.quantityPrecision)
      const balance = await ensureBalanceAndLock(client, shopId, productId)
      await lockBatches(client, shopId, productId)
      const existingMovement = await findExistingMovement(client, shopId, productId)
      assertStockInitialized(balance.openingStockCompleted, existingMovement)
      const batches = await assertCurrentConsistency(client, shopId, product, balance.quantityOnHand)
      const increase = input.direction === 'INCREASE'
      if (increase) assertStockCapacity(balance.quantityOnHand, quantity)
      if (!increase && balance.quantityOnHand.lt(quantity)) {
        throw new ApiError(409, 'INSUFFICIENT_STOCK', 'The adjustment exceeds the physical stock on hand.')
      }

      let movements: Array<{ id: string }> = []
      if (increase) {
        const batch = await createBatch(client, shopId, productId, quantity, input)
        await client.inventoryBalance.update({
          where: { shopId_productId: { shopId, productId } },
          data: { quantityOnHand: { increment: quantity } },
        })
        const movement = await createMovement(client, {
          shopId,
          productId,
          batchId: batch?.id,
          qtyDelta: quantity,
          movementType: StockMovementType.ADJUSTMENT_INCREASE,
          actorId,
          reason: input.reason,
        })
        movements = [movement]
      } else {
        const movementType = StockMovementType.ADJUSTMENT_DECREASE
        if (product.tracksExpiry) {
          let remaining = quantity
          for (const batch of batches) {
            if (remaining.isZero()) break
            const available = batch.remainingQty
            const allocated = available.lt(remaining) ? available : remaining
            if (allocated.lte(0)) continue
            const updated = await client.batch.updateMany({
              where: {
                id: batch.id,
                shopId,
                productId,
                remainingQty: { gte: allocated },
              },
              data: { remainingQty: { decrement: allocated } },
            })
            if (updated.count !== 1) {
              throw new ApiError(409, 'INVENTORY_CONCURRENT_CHANGE', 'Inventory changed during the adjustment; retry the request.')
            }
            const movement = await createMovement(client, {
              shopId,
              productId,
              batchId: batch.id,
              qtyDelta: allocated.negated(),
              movementType,
              actorId,
              reason: input.reason,
            })
            movements.push(movement)
            remaining = remaining.minus(allocated)
          }
          if (!remaining.isZero()) {
            throw new ApiError(409, 'INSUFFICIENT_BATCH_STOCK', 'Batch quantities do not cover the requested adjustment.')
          }
        }

        const updatedBalance = await client.inventoryBalance.updateMany({
          where: {
            shopId,
            productId,
            quantityOnHand: { gte: quantity },
          },
          data: { quantityOnHand: { decrement: quantity } },
        })
        if (updatedBalance.count !== 1) {
          throw new ApiError(409, 'INSUFFICIENT_STOCK', 'The adjustment exceeds the physical stock on hand.')
        }
        if (!product.tracksExpiry) {
          const movement = await createMovement(client, {
            shopId,
            productId,
            qtyDelta: quantity.negated(),
            movementType,
            actorId,
            reason: input.reason,
          })
          movements = [movement]
        }
      }

      await writeAudit(request, {
        action: 'INVENTORY_STOCK_ADJUSTED',
        entity: 'InventoryBalance',
        entityId: balance.id,
        shopId,
        metadata: {
          productId,
          direction: input.direction,
          quantity: quantity.toString(),
          reason: input.reason,
          movementIds: movements.map(({ id }) => id),
        },
      }, client)

      const result = await readSnapshot(client, shopId, product)
      return { inventory: result, movementIds: movements.map(({ id }) => id) }
    }, transactionRunner)
  } catch (error) {
    translateInventoryError(error)
  }
}
