import { createHash, randomUUID } from 'node:crypto'
import { Prisma, Role } from '@prisma/client'
import type { Request } from 'express'
import type { z } from 'zod'
import { allocateSaleStock } from './inventory.js'
import { writeAudit } from '../lib/audit.js'
import { ApiError } from '../lib/errors.js'
import { prisma } from '../lib/prisma.js'
import type { checkoutRequestSchema } from '../validation/sales.js'

type CheckoutInput = z.infer<typeof checkoutRequestSchema>
type CheckoutTransactionOptions = {
  isolationLevel: Prisma.TransactionIsolationLevel
  timeout: number
}
export type CheckoutTransactionRunner = <T>(
  operation: (transaction: Prisma.TransactionClient) => Promise<T>,
  options: CheckoutTransactionOptions,
) => Promise<T>
type CheckoutStockAllocator = typeof allocateSaleStock
type CheckoutActor = {
  actorId: string
  shopId: string
  role: Role
}
type CheckoutProduct = {
  id: string
  sku: string | null
  name: string
  baseUnit: string
  quantityPrecision: number
  defaultSellingPrice: Prisma.Decimal
}
type CashSessionForSale = {
  id: string
  cashierId: string
}
type SaleRow = {
  id: string
  shopId: string
  createdById: string
  cashierId: string | null
  cashSessionId: string | null
  receiptNumber: number
  subtotal: Prisma.Decimal | string
  total: Prisma.Decimal | string
  status: string
  createdAt: Date
  requestHash?: string
}
type SaleLineRow = {
  id: string
  productId: string
  productName: string
  sku: string | null
  baseUnit: string
  quantityPrecision: number
  unitPrice: Prisma.Decimal | string
  quantity: Prisma.Decimal | string
  lineTotal: Prisma.Decimal | string
}
type PaymentRow = {
  method: string
  paidAmount: Prisma.Decimal | string
  cashReceived: Prisma.Decimal | string | null
  changeGiven: Prisma.Decimal | string | null
  reference: string | null
  confirmedById: string
  confirmedAt: Date
}
type PreparedLine = {
  product: CheckoutProduct
  quantity: Prisma.Decimal
  unitPrice: Prisma.Decimal
  lineTotal: Prisma.Decimal
}

const readCommitted: CheckoutTransactionOptions = {
  isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
  timeout: 60_000,
}
const maxMoney = new Prisma.Decimal('9999999999.99')

function getActor(request: Request): CheckoutActor {
  if (!request.auth) {
    throw new ApiError(401, 'UNAUTHENTICATED', 'Sign in is required.')
  }
  if (!request.shopMembership) {
    throw new ApiError(403, 'SHOP_FORBIDDEN', 'An active shop membership is required.')
  }
  if (![Role.CASHIER, Role.MANAGER, Role.OWNER].includes(request.shopMembership.role)) {
    throw new ApiError(403, 'CHECKOUT_FORBIDDEN', 'Assigned shop access is required to complete a sale.')
  }
  return {
    actorId: request.auth.userId,
    shopId: request.shopMembership.shopId,
    role: request.shopMembership.role,
  }
}

function decimal(value: string): Prisma.Decimal {
  try {
    const result = new Prisma.Decimal(value)
    if (!result.isFinite()) throw new Error('Value is not finite.')
    return result
  } catch {
    throw new ApiError(400, 'INVALID_AMOUNT', 'Enter a valid amount.')
  }
}

function canonicalRequestHash(
  actor: CheckoutActor,
  input: CheckoutInput,
): string {
  const lines = input.lines
    .map(({ productId, quantity }) => ({
      productId: productId.toLowerCase(),
      quantity: decimal(quantity).toString(),
    }))
    .sort((left, right) => left.productId < right.productId ? -1 : left.productId > right.productId ? 1 : 0)

  const payment = input.payment.method === 'CASH'
    ? {
      method: input.payment.method,
      cashReceived: decimal(input.payment.cashReceived).toString(),
      cashSessionId: input.payment.cashSessionId?.toLowerCase() ?? null,
    }
    : {
      method: input.payment.method,
      confirmed: input.payment.confirmed,
      reference: input.payment.reference ?? null,
    }

  return createHash('sha256')
    .update(JSON.stringify({
      actorId: actor.actorId, shopId: actor.shopId, lines, payment,
      ...(input.expectedTotal !== undefined && { expectedTotal: decimal(input.expectedTotal).toString() }),
    }))
    .digest('hex')
}

async function lockCashSession(
  transaction: Prisma.TransactionClient,
  actor: CheckoutActor,
  input: Extract<CheckoutInput['payment'], { method: 'CASH' }>,
): Promise<CashSessionForSale> {
  if (actor.role !== Role.CASHIER && !input.cashSessionId) {
    throw new ApiError(400, 'CASH_SESSION_REQUIRED', 'Select an open cashier cash session for this cash sale.')
  }

  const requestedSessionId = input.cashSessionId?.toLowerCase() ?? null
  const sessions = await transaction.$queryRaw<CashSessionForSale[]>`
    SELECT session."id", session."cashier_id" AS "cashierId"
      FROM "cash_sessions" AS session
      JOIN "shops" AS shop
        ON shop."id" = session."shop_id" AND shop."active" = TRUE
      JOIN "users" AS cashier
        ON cashier."id" = session."cashier_id" AND cashier."active" = TRUE
      JOIN "memberships" AS membership
        ON membership."shop_id" = session."shop_id"
       AND membership."user_id" = session."cashier_id"
       AND membership."role" = 'CASHIER'
     WHERE session."shop_id" = ${actor.shopId}
       AND session."closed_at" IS NULL
       AND (
         (${requestedSessionId}::TEXT IS NOT NULL AND session."id" = ${requestedSessionId})
         OR
         (${requestedSessionId}::TEXT IS NULL AND session."cashier_id" = ${actor.actorId})
       )
     FOR UPDATE OF session
  `
  const session = sessions[0]
  if (!session) {
    throw new ApiError(409, 'CASH_SESSION_UNAVAILABLE', 'No eligible open cash session is available for this sale.')
  }
  if (actor.role === Role.CASHIER && session.cashierId !== actor.actorId) {
    throw new ApiError(403, 'CASH_SESSION_FORBIDDEN', 'Cashiers can use only their own cash session.')
  }
  return session
}

async function loadProducts(
  transaction: Prisma.TransactionClient,
  productIds: readonly string[],
): Promise<Map<string, CheckoutProduct>> {
  const products = await transaction.$queryRaw<CheckoutProduct[]>`
    SELECT
      "id",
      "sku",
      "name",
      "base_unit"::TEXT AS "baseUnit",
      "quantity_precision" AS "quantityPrecision",
      "default_selling_price" AS "defaultSellingPrice"
    FROM "products"
    WHERE "id" IN (${Prisma.join(productIds)})
      AND "active" = TRUE
    ORDER BY "id" COLLATE "C" ASC
    FOR UPDATE
  `
  if (products.length !== productIds.length) {
    throw new ApiError(409, 'PRODUCT_UNAVAILABLE', 'One or more products are no longer available for sale.')
  }
  return new Map(products.map((product) => [product.id, product]))
}

function prepareLines(
  input: CheckoutInput,
  products: Map<string, CheckoutProduct>,
): { lines: PreparedLine[]; subtotal: Prisma.Decimal } {
  const lines: PreparedLine[] = []
  let subtotal = new Prisma.Decimal(0)

  const orderedLines = [...input.lines].sort((left, right) => {
    const leftId = left.productId.toLowerCase()
    const rightId = right.productId.toLowerCase()
    return leftId < rightId ? -1 : leftId > rightId ? 1 : 0
  })
  for (const line of orderedLines) {
    const productId = line.productId.toLowerCase()
    const product = products.get(productId)
    if (!product) {
      throw new ApiError(409, 'PRODUCT_UNAVAILABLE', 'One or more products are no longer available for sale.')
    }
    const quantity = decimal(line.quantity)
    if (quantity.lte(0)) {
      throw new ApiError(400, 'INVALID_QUANTITY', 'Quantity must be greater than zero.')
    }
    if (!quantity.eq(quantity.toDecimalPlaces(product.quantityPrecision))) {
      throw new ApiError(
        400,
        'INVALID_QUANTITY_PRECISION',
        `${product.name} supports at most ${product.quantityPrecision} decimal places.`,
      )
    }
    const unitPrice = new Prisma.Decimal(product.defaultSellingPrice)
    if (unitPrice.isNegative()) {
      throw new ApiError(409, 'INVALID_PRODUCT_PRICE', 'A product has an invalid selling price.')
    }
    const lineTotal = unitPrice.mul(quantity).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP)
    if (lineTotal.gt(maxMoney)) {
      throw new ApiError(400, 'SALE_TOTAL_OUT_OF_RANGE', 'The sale total exceeds the supported amount.')
    }
    subtotal = subtotal.plus(lineTotal)
    lines.push({ product, quantity, unitPrice, lineTotal })
  }

  if (subtotal.gt(maxMoney)) {
    throw new ApiError(400, 'SALE_TOTAL_OUT_OF_RANGE', 'The sale total exceeds the supported amount.')
  }
  return { lines, subtotal }
}

async function loadCompletedSale(
  transaction: Prisma.TransactionClient,
  shopId: string,
  saleId: string,
) {
  const sales = await transaction.$queryRaw<SaleRow[]>`
    SELECT
      "id",
      "shop_id" AS "shopId",
      "created_by_id" AS "createdById",
      "cashier_id" AS "cashierId",
      "cash_session_id" AS "cashSessionId",
      "receipt_number" AS "receiptNumber",
      "subtotal",
      "total",
      "status"::TEXT AS "status",
      "created_at" AS "createdAt"
    FROM "sales"
    WHERE "id" = ${saleId} AND "shop_id" = ${shopId}
  `
  const sale = sales[0]
  if (!sale || sale.status !== 'COMPLETED') {
    throw new ApiError(500, 'SALE_RESPONSE_UNAVAILABLE', 'The completed sale could not be loaded.')
  }

  const lines = await transaction.$queryRaw<SaleLineRow[]>`
    SELECT
      "id",
      "product_id" AS "productId",
      "product_name" AS "productName",
      "sku",
      "base_unit"::TEXT AS "baseUnit",
      "quantity_precision" AS "quantityPrecision",
      "unit_price" AS "unitPrice",
      "quantity",
      "line_total" AS "lineTotal"
    FROM "sale_lines"
    WHERE "sale_id" = ${sale.id}
    ORDER BY "product_id" ASC
  `
  const payments = await transaction.$queryRaw<PaymentRow[]>`
    SELECT
      "method"::TEXT AS "method",
      "paid_amount" AS "paidAmount",
      "cash_received" AS "cashReceived",
      "change_given" AS "changeGiven",
      "reference",
      "confirmed_by_id" AS "confirmedById",
      "confirmed_at" AS "confirmedAt"
    FROM "payments"
    WHERE "sale_id" = ${sale.id}
  `
  const payment = payments[0]
  if (!payment || lines.length === 0) {
    throw new ApiError(500, 'SALE_RESPONSE_UNAVAILABLE', 'The completed sale details could not be loaded.')
  }

  const saleLines = lines.map((line) => ({
    id: line.id,
    productId: line.productId,
    productName: line.productName,
    sku: line.sku,
    baseUnit: line.baseUnit,
    quantityPrecision: line.quantityPrecision,
    unitPrice: new Prisma.Decimal(line.unitPrice).toFixed(2),
    quantity: new Prisma.Decimal(line.quantity).toString(),
    lineTotal: new Prisma.Decimal(line.lineTotal).toFixed(2),
  }))
  const subtotal = new Prisma.Decimal(sale.subtotal).toFixed(2)
  const total = new Prisma.Decimal(sale.total).toFixed(2)
  const paymentDto = {
    method: payment.method,
    paidAmount: new Prisma.Decimal(payment.paidAmount).toFixed(2),
    cashReceived: payment.cashReceived === null
      ? null
      : new Prisma.Decimal(payment.cashReceived).toFixed(2),
    changeGiven: payment.changeGiven === null
      ? null
      : new Prisma.Decimal(payment.changeGiven).toFixed(2),
    reference: payment.reference,
    confirmedById: payment.confirmedById,
    confirmedAt: payment.confirmedAt.toISOString(),
  }

  return {
    sale: {
      id: sale.id,
      shopId: sale.shopId,
      createdById: sale.createdById,
      cashierId: sale.cashierId,
      cashSessionId: sale.cashSessionId,
      receiptNumber: sale.receiptNumber,
      status: sale.status,
      subtotal,
      total,
      createdAt: sale.createdAt.toISOString(),
      lines: saleLines,
      payment: paymentDto,
    },
    receipt: {
      saleId: sale.id,
      shopId: sale.shopId,
      receiptNumber: sale.receiptNumber,
      issuedAt: sale.createdAt.toISOString(),
      items: saleLines.map((line) => ({
        productName: line.productName,
        sku: line.sku,
        baseUnit: line.baseUnit,
        quantity: line.quantity,
        unitPrice: line.unitPrice,
        lineTotal: line.lineTotal,
      })),
      subtotal,
      total,
      paymentMethod: payment.method,
    },
  }
}

const readCommittedTransaction: CheckoutTransactionRunner = (operation, options) =>
  prisma.$transaction(operation, options)

async function lockCheckout(transaction: Prisma.TransactionClient, shopId: string, key: string) {
  await transaction.$queryRaw`
    SELECT 1 AS "lockAcquired"
    FROM (
      SELECT pg_advisory_xact_lock(hashtext(${shopId}), hashtext(${key}))
    ) AS "advisoryLock"
  `
}

async function findCheckoutSale(transaction: Prisma.TransactionClient, shopId: string, key: string) {
  const sales = await transaction.$queryRaw<SaleRow[]>`
    SELECT
      "id", "shop_id" AS "shopId", "created_by_id" AS "createdById",
      "cashier_id" AS "cashierId", "cash_session_id" AS "cashSessionId",
      "receipt_number" AS "receiptNumber", "subtotal", "total",
      "status"::TEXT AS "status", "created_at" AS "createdAt", "request_hash" AS "requestHash"
    FROM "sales"
    WHERE "shop_id" = ${shopId} AND "idempotency_key" = ${key}
  `
  return sales[0]
}

async function findClosedCheckout(transaction: Prisma.TransactionClient, shopId: string, key: string) {
  // This audit marker must be retained so delayed requests cannot create a sale.
  return transaction.auditLog.findFirst({
    where: { shopId, action: 'CHECKOUT_NOT_RECORDED', entity: 'Checkout', entityId: key },
    select: { metadata: true },
  })
}

function assertCheckoutHash(stored: unknown, requestHash: string) {
  if (typeof stored !== 'object' || stored === null || Array.isArray(stored)
    || !('requestHash' in stored) || stored.requestHash !== requestHash) {
    throw new ApiError(409, 'IDEMPOTENCY_KEY_REUSED', 'This checkout key was already used for a different request.')
  }
}

export async function reconcileSale(
  request: Request,
  input: CheckoutInput,
  transactionRunner: CheckoutTransactionRunner = readCommittedTransaction,
) {
  const actor = getActor(request)
  const requestHash = canonicalRequestHash(actor, input)
  return transactionRunner(async (transaction) => {
    await lockCheckout(transaction, actor.shopId, input.idempotencyKey)
    const sale = await findCheckoutSale(transaction, actor.shopId, input.idempotencyKey)
    if (sale) {
      if (sale.requestHash !== requestHash) {
        throw new ApiError(409, 'IDEMPOTENCY_KEY_REUSED', 'This checkout key was already used for a different request.')
      }
      if (sale.status !== 'COMPLETED') {
        throw new ApiError(409, 'SALE_NOT_COMPLETED', 'The earlier sale needs review.')
      }
      return { status: 'completed' as const, result: await loadCompletedSale(transaction, actor.shopId, sale.id) }
    }
    const closed = await findClosedCheckout(transaction, actor.shopId, input.idempotencyKey)
    if (closed) assertCheckoutHash(closed.metadata, requestHash)
    else {
      await writeAudit(request, {
        action: 'CHECKOUT_NOT_RECORDED',
        entity: 'Checkout',
        entityId: input.idempotencyKey,
        shopId: actor.shopId,
        metadata: { requestHash },
      }, transaction)
    }
    return { status: 'not-recorded' as const }
  }, readCommitted)
}

export async function completeSale(
  request: Request,
  input: CheckoutInput,
  transactionRunner: CheckoutTransactionRunner = readCommittedTransaction,
  stockAllocator: CheckoutStockAllocator = allocateSaleStock,
) {
  const actor = getActor(request)
  const requestHash = canonicalRequestHash(actor, input)
  const productIds = [...new Set(input.lines.map(({ productId }) => productId.toLowerCase()))]
    .sort()
  if (productIds.length !== input.lines.length) {
    throw new ApiError(400, 'DUPLICATE_SALE_PRODUCT', 'A product can only appear once in a sale.')
  }

  return transactionRunner(async (transaction) => {
    await lockCheckout(transaction, actor.shopId, input.idempotencyKey)
    const existingSale = await findCheckoutSale(transaction, actor.shopId, input.idempotencyKey)
    if (existingSale) {
      if (existingSale.requestHash !== requestHash) {
        throw new ApiError(409, 'IDEMPOTENCY_KEY_REUSED', 'This checkout key was already used for a different request.')
      }
      if (existingSale.status !== 'COMPLETED') {
        throw new ApiError(409, 'SALE_NOT_COMPLETED', 'The earlier sale is not complete. Retry with a new checkout key.')
      }
      return loadCompletedSale(transaction, actor.shopId, existingSale.id)
    }

    const closed = await findClosedCheckout(transaction, actor.shopId, input.idempotencyKey)
    if (closed) {
      assertCheckoutHash(closed.metadata, requestHash)
      throw new ApiError(409, 'CHECKOUT_NOT_RECORDED', 'This checkout was confirmed as not recorded.')
    }

    const cashSession = input.payment.method === 'CASH'
      ? await lockCashSession(transaction, actor, input.payment)
      : null
    const products = await loadProducts(transaction, productIds)
    const { lines, subtotal } = prepareLines(input, products)
    const total = subtotal

    if (input.expectedTotal !== undefined && !total.eq(decimal(input.expectedTotal))) {
      throw new ApiError(409, 'SALE_PRICE_CHANGED', 'Product prices changed. Refresh the cart and check the total before taking payment.')
    }

    if (input.payment.method === 'CASH' && decimal(input.payment.cashReceived).lt(total)) {
      throw new ApiError(400, 'INSUFFICIENT_CASH_RECEIVED', 'Cash received must be at least the sale total.')
    }
    const changeGiven = input.payment.method === 'CASH'
      ? decimal(input.payment.cashReceived).minus(total)
      : null

    const counterRows = await transaction.$queryRaw<Array<{ receiptNumber: number }>>`
      INSERT INTO "shop_receipt_counters" ("shop_id", "last_number")
      VALUES (${actor.shopId}, 1)
      ON CONFLICT ("shop_id") DO UPDATE
        SET "last_number" = "shop_receipt_counters"."last_number" + 1,
            "updated_at" = CURRENT_TIMESTAMP
      RETURNING "last_number" AS "receiptNumber"
    `
    const receiptNumber = counterRows[0]?.receiptNumber
    if (!receiptNumber) {
      throw new ApiError(500, 'RECEIPT_NUMBER_UNAVAILABLE', 'A receipt number could not be allocated.')
    }

    const saleId = randomUUID()
    const saleRows = await transaction.$queryRaw<Array<{ id: string }>>`
      INSERT INTO "sales" (
        "id", "shop_id", "created_by_id", "cashier_id", "cash_session_id",
        "receipt_number", "idempotency_key", "request_hash", "subtotal", "total", "status"
      )
      VALUES (
        ${saleId}, ${actor.shopId}, ${actor.actorId},
        ${cashSession?.cashierId ?? null}, ${cashSession?.id ?? null},
        ${receiptNumber}, ${input.idempotencyKey}, ${requestHash},
        ${subtotal.toFixed(2)}::DECIMAL(12, 2), ${total.toFixed(2)}::DECIMAL(12, 2),
        'PENDING'::"SaleStatus"
      )
      RETURNING "id"
    `
    if (!saleRows[0]) {
      throw new ApiError(500, 'SALE_CREATE_FAILED', 'The sale could not be started.')
    }

    const linePayload = lines.map(({ product, quantity, unitPrice, lineTotal }) => ({
      id: randomUUID(),
      sale_id: saleId,
      product_id: product.id,
      product_name: product.name,
      sku: product.sku,
      base_unit: product.baseUnit,
      quantity_precision: product.quantityPrecision,
      unit_price: unitPrice.toFixed(2),
      quantity: quantity.toString(),
      line_total: lineTotal.toFixed(2),
    }))
    await transaction.$executeRaw`
      INSERT INTO "sale_lines" (
        "id", "sale_id", "product_id", "product_name", "sku", "base_unit",
        "quantity_precision", "unit_price", "quantity", "line_total"
      )
      SELECT
        line."id", line."sale_id", line."product_id", line."product_name", line."sku",
        line."base_unit"::"ProductUnit", line."quantity_precision",
        line."unit_price"::DECIMAL(12, 2), line."quantity"::DECIMAL(14, 3),
        line."line_total"::DECIMAL(12, 2)
      FROM jsonb_to_recordset(${JSON.stringify(linePayload)}::JSONB) AS line(
        "id" TEXT, "sale_id" TEXT, "product_id" TEXT, "product_name" TEXT, "sku" TEXT,
        "base_unit" TEXT, "quantity_precision" INTEGER, "unit_price" TEXT,
        "quantity" TEXT, "line_total" TEXT
      )
    `

    for (const line of lines) {
      await stockAllocator(request, transaction, {
        shopId: actor.shopId,
        productId: line.product.id,
        saleId,
        quantity: line.quantity.toString(),
      })
    }

    const paymentReference = input.payment.method === 'CASH'
      ? null
      : input.payment.reference ?? null
    await transaction.$executeRaw`
      INSERT INTO "payments" (
        "id", "sale_id", "method", "paid_amount", "cash_received", "change_given",
        "reference", "confirmed_by_id", "confirmed_at"
      )
      VALUES (
        ${randomUUID()}, ${saleId}, ${input.payment.method}::"PaymentMethod",
        ${total.toFixed(2)}::DECIMAL(12, 2),
        ${input.payment.method === 'CASH' ? decimal(input.payment.cashReceived).toFixed(2) : null}::DECIMAL(12, 2),
        ${changeGiven?.toFixed(2) ?? null}::DECIMAL(12, 2),
        ${paymentReference}, ${actor.actorId}, CURRENT_TIMESTAMP
      )
    `

    if (cashSession && input.payment.method === 'CASH' && changeGiven !== null) {
      const cashMovementPayload = [
        {
          id: randomUUID(),
          shop_id: actor.shopId,
          cash_session_id: cashSession.id,
          sale_id: saleId,
          actor_id: actor.actorId,
          type: 'CASH_RECEIVED',
          amount: decimal(input.payment.cashReceived).toFixed(2),
          reason: null,
        },
        {
          id: randomUUID(),
          shop_id: actor.shopId,
          cash_session_id: cashSession.id,
          sale_id: saleId,
          actor_id: actor.actorId,
          type: 'CHANGE_RETURNED',
          amount: changeGiven.toFixed(2),
          reason: null,
        },
      ]
      await transaction.$executeRaw`
        INSERT INTO "cash_movements" (
          "id", "shop_id", "cash_session_id", "sale_id", "actor_id", "type", "amount", "reason"
        )
        SELECT
          movement."id", movement."shop_id", movement."cash_session_id", movement."sale_id",
          movement."actor_id", movement."type"::"CashMovementType",
          movement."amount"::DECIMAL(12, 2), movement."reason"
        FROM jsonb_to_recordset(${JSON.stringify(cashMovementPayload)}::JSONB) AS movement(
          "id" TEXT, "shop_id" TEXT, "cash_session_id" TEXT, "sale_id" TEXT,
          "actor_id" TEXT, "type" TEXT, "amount" TEXT, "reason" TEXT
        )
      `
    }

    const completedRows = await transaction.$queryRaw<Array<{ id: string }>>`
      UPDATE "sales"
         SET "status" = 'COMPLETED'::"SaleStatus"
       WHERE "id" = ${saleId}
         AND "shop_id" = ${actor.shopId}
         AND "status" = 'PENDING'::"SaleStatus"
      RETURNING "id"
    `
    if (!completedRows[0]) {
      throw new ApiError(409, 'SALE_COMPLETION_FAILED', 'The sale could not be completed.')
    }

    await writeAudit(request, {
      action: 'SALE_COMPLETED',
      entity: 'Sale',
      entityId: saleId,
      shopId: actor.shopId,
      metadata: {
        receiptNumber,
        cashierId: cashSession?.cashierId ?? null,
        cashSessionId: cashSession?.id ?? null,
        paymentMethod: input.payment.method,
        total: total.toFixed(2),
        lineCount: lines.length,
      },
    }, transaction)

    return loadCompletedSale(transaction, actor.shopId, saleId)
  }, readCommitted)
}
