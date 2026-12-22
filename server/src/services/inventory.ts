import { createHash, randomUUID } from 'node:crypto'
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
    select: { quantityOnHand: true, openingStockCompleted: true, reorderLevel: true },
  },
  barcodes: { select: { barcode: true }, orderBy: { createdAt: 'asc' } },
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
export type InventoryBatch = {
  id: string
  batchCode: string
  expiryDate: Date
  remainingQty: Prisma.Decimal
}
export type SaleStockAllocation = {
  batchId: string | null
  quantity: Prisma.Decimal
}
export type SaleStockAllocationInput = {
  shopId: string
  productId: string
  saleId: string
  quantity: string
}
const maxStockQuantity = new Prisma.Decimal('99999999999.999')
const expiryWarningDays = 30

export function colomboDate(now = new Date()): string {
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

function expiryWarningEndDate(today: string): string {
  const end = parseDateOnly(today)
  end.setUTCDate(end.getUTCDate() + expiryWarningDays)
  return dateOnly(end)
}

function quantityForProduct(value: string, precision: number, allowZero = false): Prisma.Decimal {
  if (!/^\d{1,11}(?:\.\d{1,3})?$/.test(value)) {
    throw new ApiError(400, 'INVALID_QUANTITY', 'Quantity must be a valid decimal amount.')
  }
  let quantity: Prisma.Decimal
  try {
    quantity = new Prisma.Decimal(value)
  } catch {
    throw new ApiError(400, 'INVALID_QUANTITY', 'Quantity must be a valid decimal amount.')
  }
  if (!quantity.isFinite() || quantity.lt(0) || (!allowZero && quantity.isZero())) {
    throw new ApiError(400, 'INVALID_QUANTITY', allowZero ? 'Quantity must not be negative.' : 'Quantity must be greater than zero.')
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

export function planSaleStockAllocations(
  quantity: Prisma.Decimal,
  quantityOnHand: Prisma.Decimal,
  tracksExpiry: boolean,
  batches: readonly InventoryBatch[],
  businessDate = colomboDate(),
): SaleStockAllocation[] {
  if (!quantity.isFinite() || quantity.lte(0)) {
    throw new ApiError(400, 'INVALID_QUANTITY', 'Quantity must be greater than zero.')
  }
  if (quantity.gt(quantityOnHand)) {
    throw new ApiError(409, 'INSUFFICIENT_STOCK', 'The requested quantity exceeds stock on hand.')
  }
  if (!tracksExpiry) return [{ batchId: null, quantity }]

  const eligibleBatches = batches
    .filter((batch) => dateOnly(batch.expiryDate) >= businessDate)
    .slice()
    .sort((left, right) => {
      const leftExpiry = dateOnly(left.expiryDate)
      const rightExpiry = dateOnly(right.expiryDate)
      if (leftExpiry !== rightExpiry) return leftExpiry < rightExpiry ? -1 : 1
      if (left.id === right.id) return 0
      return left.id < right.id ? -1 : 1
    })

  let remaining = quantity
  const allocations: SaleStockAllocation[] = []
  for (const batch of eligibleBatches) {
    if (remaining.isZero()) break
    if (batch.remainingQty.lte(0)) continue
    const allocated = batch.remainingQty.lt(remaining) ? batch.remainingQty : remaining
    allocations.push({ batchId: batch.id, quantity: allocated })
    remaining = remaining.minus(allocated)
  }

  if (!remaining.isZero()) {
    throw new ApiError(
      409,
      'INSUFFICIENT_SALEABLE_STOCK',
      'There is not enough unexpired batch stock to complete this sale.',
    )
  }
  return allocations
}

function assertActor(request: Request): string {
  if (!request.auth) throw new ApiError(401, 'UNAUTHENTICATED', 'Sign in is required.')
  return request.auth.userId
}

async function requireActiveProduct(
  client: Prisma.TransactionClient,
  productId: string,
): Promise<InventoryProduct> {
  const product = await requireProduct(productId, client)
  if (!product.active) throw new ApiError(409, 'PRODUCT_INACTIVE', 'Stock cannot be changed for an inactive product.')
  return product
}

async function requireProduct(
  productId: string,
  client: Pick<Prisma.TransactionClient, 'product'> = prisma,
): Promise<InventoryProduct> {
  const product = await client.product.findUnique({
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
  businessDate = colomboDate(),
) {
  const lastExpiringDate = expiryWarningEndDate(businessDate)
  const trackedBatches = product.tracksExpiry
    ? batches.map((batch) => {
      const expiryDate = dateOnly(batch.expiryDate)
      const expired = expiryDate < businessDate
      return {
        id: batch.id,
        batchCode: batch.batchCode,
        expiryDate,
        remainingQty: batch.remainingQty.toString(),
        expired,
        expiring: !expired && batch.remainingQty.gt(0) && expiryDate <= lastExpiringDate,
      }
    })
    : []
  const expiredQuantity = product.tracksExpiry
    ? batches.reduce(
      (total, batch) => dateOnly(batch.expiryDate) < businessDate ? total.plus(batch.remainingQty) : total,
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
    sourceType?: string | undefined
    sourceId?: string | undefined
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
      ...(data.sourceType && { sourceType: data.sourceType }),
      ...(data.sourceId && { sourceId: data.sourceId }),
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
  const businessDate = colomboDate()
  if (query.status) {
    const items: ReturnType<typeof toInventoryListItem>[] = []
    const start = (query.page - 1) * query.pageSize
    let total = 0
    let offset = 0
    const batchSize = 100
    while (true) {
      const products = await prisma.product.findMany({ ...productQuery, skip: offset, take: batchSize })
      for (const product of products) {
        const item = toInventoryListItem(product, businessDate)
        if (!matchesInventoryStatus(item, query.status, businessDate)) continue
        if (total >= start && items.length < query.pageSize) items.push(item)
        total += 1
      }
      if (products.length < batchSize) break
      offset += batchSize
    }
    return { items, page: query.page, pageSize: query.pageSize, total }
  }
  const [products, total] = await Promise.all([
    prisma.product.findMany(productQuery),
    prisma.product.count({ where: productQuery.where }),
  ])
  const items = products.map((product) => toInventoryListItem(product, businessDate))
  return { items, page: query.page, pageSize: query.pageSize, total }
}

function toInventoryListItem(product: InventoryProductRow, businessDate?: string) {
  const balance = product.inventoryBalances[0]
  const quantity = balance?.quantityOnHand ?? new Prisma.Decimal(0)
  assertBatchReconciliation(product, quantity, product.batches)
  const item = inventoryDto(
    product, quantity, product.batches, balance?.openingStockCompleted ?? false, product.stockMovements.length > 0, businessDate,
  )
  return {
    ...item,
    reorderLevel: (balance?.reorderLevel ?? new Prisma.Decimal(5)).toString(),
    outOfStock: item.stockInitialized && new Prisma.Decimal(item.saleableQuantity).isZero(),
    product: { ...item.product, barcodes: product.barcodes.map(({ barcode }) => barcode) },
  }
}

export function matchesInventoryStatus(
  item: {
    stockInitialized: boolean
    saleableQuantity: string
    reorderLevel: string
    outOfStock: boolean
    product: { tracksExpiry: boolean }
    batches: Array<{ remainingQty: string; expiryDate: string; expired: boolean }>
  },
  status: NonNullable<ListInventoryQuery['status']>,
  today: string,
): boolean {
  if (status === 'out') return item.outOfStock
  if (status === 'low') {
    const available = new Prisma.Decimal(item.saleableQuantity)
    return item.stockInitialized && available.gt(0) && available.lte(item.reorderLevel)
  }
  if (!item.product.tracksExpiry) return false
  const lastDate = expiryWarningEndDate(today)
  return item.batches.some((batch) => {
    if (new Prisma.Decimal(batch.remainingQty).lte(0)) return false
    if (status === 'expired') return batch.expired
    return !batch.expired && batch.expiryDate >= today && batch.expiryDate <= lastDate
  })
}

export function buildInventoryListQuery(shopId: string, query: ListInventoryQuery) {
  const where: Prisma.ProductWhereInput = {
    ...(query.productId && { id: query.productId }),
    ...(query.productIds && { AND: [{ id: { in: query.productIds } }] }),
    ...(query.q && {
      OR: [
        { name: { contains: query.q, mode: 'insensitive' } },
        { sku: { contains: query.q, mode: 'insensitive' } },
        { barcodes: { some: { barcode: { contains: query.q, mode: 'insensitive' } } } },
      ],
    }),
  }
  return {
    where,
    select: inventoryProductRowSelect(shopId),
    orderBy: [{ name: 'asc' }, { id: 'asc' }],
    skip: (query.page - 1) * query.pageSize,
    take: query.pageSize,
  } satisfies Prisma.ProductFindManyArgs
}

export async function setReorderLevel(
  request: Request,
  shopId: string,
  productId: string,
  value: string,
  transactionRunner: InventoryTransactionRunner = (operation) => prisma.$transaction(operation),
) {
  assertActor(request)
  return runTransaction(async (client) => {
    await lockProductForUpdate(client, productId)
    const product = await requireProduct(productId, client)
    const level = quantityForProduct(value, product.quantityPrecision, true)
    const balance = await ensureBalanceAndLock(client, shopId, productId)
    await client.inventoryBalance.update({ where: { id: balance.id }, data: { reorderLevel: level } })
    await writeAudit(request, {
      action: 'INVENTORY_REORDER_LEVEL_SET',
      entity: 'InventoryBalance',
      entityId: balance.id,
      shopId,
      metadata: { productId, reorderLevel: level.toString() },
    }, client)
    return { reorderLevel: level.toString() }
  }, transactionRunner)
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

export async function returnPurchasedStock(
  request: Request,
  shopId: string,
  productId: string,
  input: { quantity: string; batchId: string | null; returnId: string; reason: string },
  transaction: Prisma.TransactionClient,
) {
  const actorId = assertActor(request)
  await lockProductForUpdate(transaction, productId)
  const product = await requireProduct(productId, transaction)
  const quantity = quantityForProduct(input.quantity, product.quantityPrecision)
  const balance = await ensureBalanceAndLock(transaction, shopId, productId)
  await lockBatches(transaction, shopId, productId)
  const batches = await assertCurrentConsistency(transaction, shopId, product, balance.quantityOnHand)
  if (balance.quantityOnHand.lt(quantity)) {
    throw new ApiError(409, 'INSUFFICIENT_STOCK', 'There is not enough stock to return.')
  }
  if (product.tracksExpiry) {
    const batch = batches.find((item) => item.id === input.batchId)
    if (!batch || batch.remainingQty.lt(quantity)) {
      throw new ApiError(409, 'INSUFFICIENT_STOCK', 'There is not enough stock in the received batch to return.')
    }
    const updated = await transaction.batch.updateMany({
      where: { id: batch.id, shopId, productId, remainingQty: { gte: quantity } },
      data: { remainingQty: { decrement: quantity } },
    })
    if (updated.count !== 1) {
      throw new ApiError(409, 'INVENTORY_CONCURRENT_CHANGE', 'Inventory changed during the return; retry the request.')
    }
  } else if (input.batchId) {
    throw new ApiError(409, 'PURCHASE_BATCH_INVALID', 'This product does not use batches.')
  }
  const updatedBalance = await transaction.inventoryBalance.updateMany({
    where: { shopId, productId, quantityOnHand: { gte: quantity } },
    data: { quantityOnHand: { decrement: quantity } },
  })
  if (updatedBalance.count !== 1) {
    throw new ApiError(409, 'INSUFFICIENT_STOCK', 'There is not enough stock to return.')
  }
  return createMovement(transaction, {
    shopId,
    productId,
    ...(input.batchId && { batchId: input.batchId }),
    qtyDelta: quantity.negated(),
    movementType: StockMovementType.PURCHASE_RETURN,
    sourceType: 'PurchaseReturn',
    sourceId: input.returnId,
    actorId,
    reason: input.reason,
  })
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

type InventoryChange = { action: 'receive'; input: StockReceiptInput } | { action: 'adjust'; input: StockAdjustmentInput }

function inventoryRequestHash(
  actorId: string,
  shopId: string,
  productId: string,
  change: InventoryChange,
) {
  return createHash('sha256').update(JSON.stringify({ actorId, shopId, productId, change })).digest('hex')
}

async function findInventoryRequest(client: Prisma.TransactionClient, shopId: string, key: string, action: string) {
  // These audit markers are also the durable record used to prevent duplicate changes.
  return client.auditLog.findFirst({
    where: { shopId, action, entity: 'InventoryRequest', entityId: key },
    select: { metadata: true },
  })
}

function checkInventoryRequestHash(metadata: Prisma.JsonValue, requestHash: string) {
  if (typeof metadata !== 'object' || metadata === null || Array.isArray(metadata) || metadata.requestHash !== requestHash) {
    throw new ApiError(409, 'IDEMPOTENCY_KEY_REUSED', 'This stock change key was already used for a different request.')
  }
}

async function lockInventoryRequest(client: Prisma.TransactionClient, shopId: string, key: string) {
  await client.$queryRaw`
    SELECT 1 AS "lockAcquired"
    FROM (
      SELECT pg_advisory_xact_lock(hashtext(${`inventory:${shopId}`}), hashtext(${key}))
    ) AS "advisoryLock"
  `
}

export async function executeInventoryChange(
  request: Request,
  shopId: string,
  productId: string,
  key: string,
  change: InventoryChange,
  transactionRunner: InventoryTransactionRunner = (operation) => prisma.$transaction(operation),
) {
  const actorId = assertActor(request)
  const requestHash = inventoryRequestHash(actorId, shopId, productId, change)
  return transactionRunner(async (client) => {
    await lockInventoryRequest(client, shopId, key)
    const previous = await findInventoryRequest(client, shopId, key, 'INVENTORY_REQUEST_COMPLETED')
    if (previous) {
      const metadata = previous.metadata
      checkInventoryRequestHash(metadata, requestHash)
      if (typeof metadata !== 'object' || metadata === null || Array.isArray(metadata)
        || !('result' in metadata) || metadata.result === null) throw new Error('Stored stock result is unavailable.')
      return metadata.result
    }
    const cancelled = await findInventoryRequest(client, shopId, key, 'INVENTORY_REQUEST_CANCELLED')
    if (cancelled) {
      checkInventoryRequestHash(cancelled.metadata, requestHash)
      throw new ApiError(409, 'INVENTORY_REQUEST_CANCELLED', 'This stock change was confirmed as not recorded.')
    }

    const sameTransaction: InventoryTransactionRunner = (operation) => operation(client)
    const result = change.action === 'receive'
      ? await receiveStock(request, shopId, productId, change.input, sameTransaction)
      : await adjustStock(request, shopId, productId, change.input, sameTransaction)
    await writeAudit(request, {
      action: 'INVENTORY_REQUEST_COMPLETED',
      entity: 'InventoryRequest',
      entityId: key,
      shopId,
      metadata: { requestHash, result },
    }, client)
    return result
  })
}

export async function reconcileInventoryChange(
  request: Request,
  shopId: string,
  productId: string,
  key: string,
  change: InventoryChange,
  transactionRunner: InventoryTransactionRunner = (operation) => prisma.$transaction(operation),
) {
  const requestHash = inventoryRequestHash(assertActor(request), shopId, productId, change)
  return transactionRunner(async (client) => {
    await lockInventoryRequest(client, shopId, key)
    const previous = await findInventoryRequest(client, shopId, key, 'INVENTORY_REQUEST_COMPLETED')
    if (previous) {
      checkInventoryRequestHash(previous.metadata, requestHash)
      return { status: 'completed' as const }
    }
    const cancelled = await findInventoryRequest(client, shopId, key, 'INVENTORY_REQUEST_CANCELLED')
    if (cancelled) checkInventoryRequestHash(cancelled.metadata, requestHash)
    else {
      await writeAudit(request, {
        action: 'INVENTORY_REQUEST_CANCELLED',
        entity: 'InventoryRequest',
        entityId: key,
        shopId,
        metadata: { requestHash },
      }, client)
    }
    return { status: 'not-recorded' as const }
  })
}

export async function allocateSaleStock(
  request: Request,
  transaction: Prisma.TransactionClient,
  input: SaleStockAllocationInput,
) {
  const actorId = assertActor(request)
  try {
    await lockProductForUpdate(transaction, input.productId)
    const product = await requireActiveProduct(transaction, input.productId)
    const quantity = quantityForProduct(input.quantity, product.quantityPrecision)
    const balance = await ensureBalanceAndLock(transaction, input.shopId, input.productId)
    await lockBatches(transaction, input.shopId, input.productId)
    const existingMovement = await findExistingMovement(transaction, input.shopId, input.productId)
    assertStockInitialized(balance.openingStockCompleted, existingMovement)
    const batches = await assertCurrentConsistency(
      transaction,
      input.shopId,
      product,
      balance.quantityOnHand,
    )
    const allocations = planSaleStockAllocations(
      quantity,
      balance.quantityOnHand,
      product.tracksExpiry,
      batches,
    )

    const movements: Array<{ id: string }> = []
    for (const allocation of allocations) {
      if (allocation.batchId) {
        const updatedBatch = await transaction.batch.updateMany({
          where: {
            id: allocation.batchId,
            shopId: input.shopId,
            productId: input.productId,
            remainingQty: { gte: allocation.quantity },
          },
          data: { remainingQty: { decrement: allocation.quantity } },
        })
        if (updatedBatch.count !== 1) {
          throw new ApiError(
            409,
            'INVENTORY_CONCURRENT_CHANGE',
            'Inventory changed during checkout; retry the sale.',
          )
        }
      }

      const movement = await createMovement(transaction, {
        shopId: input.shopId,
        productId: input.productId,
        batchId: allocation.batchId ?? undefined,
        qtyDelta: allocation.quantity.negated(),
        movementType: StockMovementType.SALE,
        sourceType: 'SALE',
        sourceId: input.saleId,
        actorId,
      })
      movements.push(movement)
    }

    const updatedBalance = await transaction.inventoryBalance.updateMany({
      where: {
        shopId: input.shopId,
        productId: input.productId,
        quantityOnHand: { gte: quantity },
      },
      data: { quantityOnHand: { decrement: quantity } },
    })
    if (updatedBalance.count !== 1) {
      throw new ApiError(409, 'INSUFFICIENT_STOCK', 'The requested quantity exceeds stock on hand.')
    }

    await writeAudit(request, {
      action: 'INVENTORY_STOCK_SOLD',
      entity: 'InventoryBalance',
      entityId: balance.id,
      shopId: input.shopId,
      metadata: {
        productId: input.productId,
        saleId: input.saleId,
        quantity: quantity.toString(),
        movementIds: movements.map(({ id }) => id),
        allocations: allocations.map(({ batchId, quantity: allocated }) => ({
          batchId,
          quantity: allocated.toString(),
        })),
      },
    }, transaction)

    return {
      quantity: quantity.toString(),
      allocations: allocations.map(({ batchId, quantity: allocated }) => ({
        batchId,
        quantity: allocated.toString(),
      })),
      movementIds: movements.map(({ id }) => id),
    }
  } catch (error) {
    translateInventoryError(error)
  }
}
