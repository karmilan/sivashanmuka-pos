import { randomUUID } from 'node:crypto'
import { Prisma, Role } from '@prisma/client'
import type { Request } from 'express'
import type { z } from 'zod'
import { writeAudit } from '../lib/audit.js'
import { ApiError } from '../lib/errors.js'
import { prisma } from '../lib/prisma.js'
import type {
  closeCashSessionSchema,
  manualCashMovementSchema,
  openCashSessionSchema,
} from '../validation/cash-sessions.js'

type CashSessionTransactionOptions = {
  isolationLevel: Prisma.TransactionIsolationLevel
}

export type CashSessionTransactionRunner = <T>(
  operation: (transaction: Prisma.TransactionClient) => Promise<T>,
  options: CashSessionTransactionOptions,
) => Promise<T>

type OpenCashSessionInput = z.infer<typeof openCashSessionSchema>
type CloseCashSessionInput = z.infer<typeof closeCashSessionSchema>
type ManualCashMovementInput = z.infer<typeof manualCashMovementSchema>
type CashMovementType =
  | 'CASH_RECEIVED'
  | 'CHANGE_RETURNED'
  | 'EXPENSE'
  | 'ADDITION'
  | 'REMOVAL'
type ManualCashMovementType = ManualCashMovementInput['type']

type CashMovementTotal = {
  type: CashMovementType
  amount: string
}

type CashMovementRow = {
  id: string
  shopId: string
  cashSessionId: string
  actorId: string
  type: CashMovementType
  amount: Prisma.Decimal
  reason: string
  createdAt: Date
}

type LockedCashSession = {
  id: string
  shopId: string
  cashierId: string
  openingFloat: Prisma.Decimal
  closedAt: Date | null
}

type CashSessionRow = {
  id: string
  shopId: string
  cashierId: string
  openedById: string
  openingFloat: Prisma.Decimal
  openingReason: string | null
  openedAt: Date
  closedById: string | null
  closingExpectedCash: Prisma.Decimal | null
  closingCountedCash: Prisma.Decimal | null
  closingVariance: Prisma.Decimal | null
  closingReason: string | null
  varianceReason: string | null
  closedAt: Date | null
}

type CashSessionActor = {
  actorId: string
  shopId: string
  role: Role
}

const readCommitted: CashSessionTransactionOptions = {
  isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
}

const persistedMovementTypes: Record<ManualCashMovementType, CashMovementType> = {
  CASH_ADDITION: 'ADDITION',
  CASH_REMOVAL: 'REMOVAL',
  CASH_EXPENSE: 'EXPENSE',
}

function getActor(request: Request): CashSessionActor {
  if (!request.auth) throw new ApiError(401, 'UNAUTHENTICATED', 'Sign in is required.')
  if (!request.shopMembership) {
    throw new ApiError(403, 'SHOP_FORBIDDEN', 'An active shop membership is required.')
  }
  const { role } = request.shopMembership
  if (![Role.CASHIER, Role.MANAGER, Role.OWNER].includes(role)) {
    throw new ApiError(403, 'CASH_SESSION_FORBIDDEN', 'Cash-session access is not allowed.')
  }
  return {
    actorId: request.auth.userId,
    shopId: request.shopMembership.shopId,
    role,
  }
}

async function assertAssignedCashier(
  transaction: Prisma.TransactionClient,
  shopId: string,
  cashierId: string,
): Promise<void> {
  const rows = await transaction.$queryRaw<Array<{ userId: string }>>`
    SELECT membership."user_id" AS "userId"
      FROM "memberships" AS membership
      JOIN "users" AS cashier ON cashier."id" = membership."user_id"
      JOIN "shops" AS shop ON shop."id" = membership."shop_id"
     WHERE membership."shop_id" = ${shopId}
       AND membership."user_id" = ${cashierId}
       AND membership."role" = 'CASHIER'
       AND cashier."active" = TRUE
       AND shop."active" = TRUE
  `
  if (rows.length !== 1) {
    throw new ApiError(403, 'CASHIER_NOT_ASSIGNED', 'The selected cashier is not assigned to this active shop.')
  }
}

function cashSessionDto(session: CashSessionRow) {
  return {
    id: session.id,
    shopId: session.shopId,
    cashierId: session.cashierId,
    openedById: session.openedById,
    openingFloat: session.openingFloat.toFixed(2),
    openingReason: session.openingReason,
    openedAt: session.openedAt.toISOString(),
    closedById: session.closedById,
    closingExpectedCash: session.closingExpectedCash?.toFixed(2) ?? null,
    closingCountedCash: session.closingCountedCash?.toFixed(2) ?? null,
    closingVariance: session.closingVariance?.toFixed(2) ?? null,
    closingReason: session.closingReason,
    varianceReason: session.varianceReason,
    closedAt: session.closedAt?.toISOString() ?? null,
  }
}

export function calculateExpectedCash(
  openingFloat: string | Prisma.Decimal,
  movements: readonly CashMovementTotal[],
): Prisma.Decimal {
  return movements.reduce((expected, movement) => {
    const amount = new Prisma.Decimal(movement.amount)
    switch (movement.type) {
      case 'CASH_RECEIVED':
      case 'ADDITION':
        return expected.plus(amount)
      case 'CHANGE_RETURNED':
      case 'EXPENSE':
      case 'REMOVAL':
        return expected.minus(amount)
      default:
        throw new Error(`Unsupported cash movement type: ${movement.type}`)
    }
  }, new Prisma.Decimal(openingFloat))
}

const readCommittedTransaction: CashSessionTransactionRunner = (operation, options) =>
  prisma.$transaction(operation, options)

export async function listOpenCashSessions(
  request: Request,
  client: Pick<typeof prisma, '$queryRaw'> = prisma,
) {
  const actor = getActor(request)
  const cashierId = actor.role === Role.CASHIER ? actor.actorId : null
  const cashSessions = await client.$queryRaw<Array<{ id: string; cashierId: string; cashierName: string }>>`
    SELECT session."id", session."cashier_id" AS "cashierId", cashier."name" AS "cashierName"
      FROM "cash_sessions" AS session
      JOIN "users" AS cashier ON cashier."id" = session."cashier_id" AND cashier."active" = TRUE
      JOIN "memberships" AS membership
        ON membership."shop_id" = session."shop_id"
       AND membership."user_id" = session."cashier_id"
       AND membership."role" = 'CASHIER'
     WHERE session."shop_id" = ${actor.shopId}
       AND session."closed_at" IS NULL
       AND (${cashierId}::TEXT IS NULL OR session."cashier_id" = ${cashierId})
     ORDER BY session."opened_at" ASC
  `
  return { cashSessions }
}

export async function listCashiers(
  request: Request,
  client: Pick<typeof prisma, '$queryRaw'> = prisma,
) {
  const actor = getActor(request)
  if (actor.role === Role.CASHIER) {
    throw new ApiError(403, 'CASH_SESSION_FORBIDDEN', 'Only a manager or owner can select another cashier.')
  }
  const cashiers = await client.$queryRaw<Array<{ id: string; name: string }>>`
    SELECT cashier."id", cashier."name"
      FROM "memberships" AS membership
      JOIN "users" AS cashier ON cashier."id" = membership."user_id"
     WHERE membership."shop_id" = ${actor.shopId}
       AND membership."role" = 'CASHIER'
       AND cashier."active" = TRUE
     ORDER BY cashier."name" ASC, cashier."id" ASC
  `
  return { cashiers }
}

type CashSessionSummaryRow = CashSessionRow & {
  cashierName: string
  cashReceived: string
  changeReturned: string
  additions: string
  removals: string
  expenses: string
  movements: Array<{ id: string; type: string; amount: string; reason: string; createdAt: string; actorName: string }>
}

export async function getCashSessionSummary(
  request: Request,
  sessionId: string,
  client: Pick<typeof prisma, '$queryRaw'> = prisma,
) {
  const actor = getActor(request)
  const cashierId = actor.role === Role.CASHIER ? actor.actorId : null
  const rows = await client.$queryRaw<CashSessionSummaryRow[]>`
    SELECT session."id", session."shop_id" AS "shopId", session."cashier_id" AS "cashierId",
           cashier."name" AS "cashierName", session."opened_by_id" AS "openedById",
           session."opening_float" AS "openingFloat", session."opening_reason" AS "openingReason",
           session."opened_at" AS "openedAt", session."closed_by_id" AS "closedById",
           session."closing_expected_cash" AS "closingExpectedCash",
           session."closing_counted_cash" AS "closingCountedCash",
           session."closing_variance" AS "closingVariance", session."closing_reason" AS "closingReason",
           session."variance_reason" AS "varianceReason", session."closed_at" AS "closedAt",
           totals."cashReceived", totals."changeReturned", totals."additions", totals."removals",
           totals."expenses", totals."movements"
      FROM "cash_sessions" AS session
      JOIN "users" AS cashier ON cashier."id" = session."cashier_id"
      CROSS JOIN LATERAL (
        SELECT COALESCE(SUM(movement."amount") FILTER (WHERE movement."type" = 'CASH_RECEIVED'), 0)::TEXT AS "cashReceived",
               COALESCE(SUM(movement."amount") FILTER (WHERE movement."type" = 'CHANGE_RETURNED'), 0)::TEXT AS "changeReturned",
               COALESCE(SUM(movement."amount") FILTER (WHERE movement."type" = 'ADDITION'), 0)::TEXT AS "additions",
               COALESCE(SUM(movement."amount") FILTER (WHERE movement."type" = 'REMOVAL'), 0)::TEXT AS "removals",
               COALESCE(SUM(movement."amount") FILTER (WHERE movement."type" = 'EXPENSE'), 0)::TEXT AS "expenses",
               COALESCE(json_agg(json_build_object(
                 'id', movement."id", 'type', movement."type", 'amount', movement."amount"::TEXT,
                 'reason', movement."reason",
                 'createdAt', to_char(movement."created_at", 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
                 'actorName', actor_user."name"
               ) ORDER BY movement."created_at" DESC, movement."id" DESC)
               FILTER (WHERE movement."type" IN ('ADDITION', 'REMOVAL', 'EXPENSE')), '[]'::json) AS "movements"
          FROM "cash_movements" AS movement
          JOIN "users" AS actor_user ON actor_user."id" = movement."actor_id"
         WHERE movement."shop_id" = session."shop_id" AND movement."cash_session_id" = session."id"
      ) AS totals
     WHERE session."id" = ${sessionId} AND session."shop_id" = ${actor.shopId}
       AND (${cashierId}::TEXT IS NULL OR session."cashier_id" = ${cashierId})
  `
  const session = rows[0]
  if (!session) throw new ApiError(404, 'CASH_SESSION_NOT_FOUND', 'The cash session was not found for this shop.')
  const expectedCash = session.closingExpectedCash ?? calculateExpectedCash(session.openingFloat, [
    { type: 'CASH_RECEIVED', amount: session.cashReceived },
    { type: 'CHANGE_RETURNED', amount: session.changeReturned },
    { type: 'ADDITION', amount: session.additions },
    { type: 'REMOVAL', amount: session.removals },
    { type: 'EXPENSE', amount: session.expenses },
  ])
  return {
    cashSession: {
      ...cashSessionDto(session),
      cashierName: session.cashierName,
      cashReceived: new Prisma.Decimal(session.cashReceived).toFixed(2),
      changeReturned: new Prisma.Decimal(session.changeReturned).toFixed(2),
      additions: new Prisma.Decimal(session.additions).toFixed(2),
      removals: new Prisma.Decimal(session.removals).toFixed(2),
      expenses: new Prisma.Decimal(session.expenses).toFixed(2),
      expectedCash: expectedCash.toFixed(2),
      movements: session.movements,
    },
  }
}

export async function openCashSession(
  request: Request,
  input: OpenCashSessionInput,
  transactionRunner: CashSessionTransactionRunner = readCommittedTransaction,
) {
  const actor = getActor(request)
  let cashierId: string
  if (actor.role === Role.CASHIER) {
    cashierId = actor.actorId
    if (input.targetCashierId && input.targetCashierId !== actor.actorId) {
      throw new ApiError(403, 'CASH_SESSION_FORBIDDEN', 'Cashiers can open only their own cash sessions.')
    }
  } else {
    if (!input.targetCashierId) {
      throw new ApiError(400, 'CASHIER_REQUIRED', 'Select a cashier for this cash session.')
    }
    cashierId = input.targetCashierId
  }

  const onBehalf = cashierId !== actor.actorId
  if (onBehalf && !input.reason) {
    throw new ApiError(400, 'ON_BEHALF_REASON_REQUIRED', 'Enter a reason for opening a session for another cashier.')
  }

  return transactionRunner(async (transaction) => {
    await assertAssignedCashier(transaction, actor.shopId, cashierId)

    const rows = await transaction.$queryRaw<CashSessionRow[]>`
      INSERT INTO "cash_sessions" (
        "id", "shop_id", "cashier_id", "opened_by_id", "opening_float", "opening_reason", "opened_at"
      )
      VALUES (
        ${randomUUID()}, ${actor.shopId}, ${cashierId}, ${actor.actorId},
        ${input.openingFloat}::DECIMAL(12, 2), ${input.reason ?? null}, CURRENT_TIMESTAMP
      )
      ON CONFLICT ("shop_id", "cashier_id") WHERE ("closed_at" IS NULL) DO NOTHING
      RETURNING
        "id",
        "shop_id" AS "shopId",
        "cashier_id" AS "cashierId",
        "opened_by_id" AS "openedById",
        "opening_float" AS "openingFloat",
        "opening_reason" AS "openingReason",
        "opened_at" AS "openedAt",
        "closed_by_id" AS "closedById",
        "closing_expected_cash" AS "closingExpectedCash",
        "closing_counted_cash" AS "closingCountedCash",
        "closing_variance" AS "closingVariance",
        "closing_reason" AS "closingReason",
        "variance_reason" AS "varianceReason",
        "closed_at" AS "closedAt"
    `
    const session = rows[0]
    if (!session) {
      throw new ApiError(409, 'CASH_SESSION_ALREADY_OPEN', 'This cashier already has an open cash session in this shop.')
    }

    await writeAudit(request, {
      action: 'CASH_SESSION_OPENED',
      entity: 'CashSession',
      entityId: session.id,
      shopId: actor.shopId,
      metadata: {
        cashierId,
        openingFloat: session.openingFloat.toFixed(2),
        onBehalf,
        reason: input.reason ?? null,
      },
    }, transaction)

    return { cashSession: cashSessionDto(session) }
  }, readCommitted)
}

export async function closeCashSession(
  request: Request,
  sessionId: string,
  input: CloseCashSessionInput,
  transactionRunner: CashSessionTransactionRunner = readCommittedTransaction,
) {
  const actor = getActor(request)

  return transactionRunner(async (transaction) => {
    const sessions = await transaction.$queryRaw<CashSessionRow[]>`
      SELECT
        "id",
        "shop_id" AS "shopId",
        "cashier_id" AS "cashierId",
        "opened_by_id" AS "openedById",
        "opening_float" AS "openingFloat",
        "opening_reason" AS "openingReason",
        "opened_at" AS "openedAt",
        "closed_by_id" AS "closedById",
        "closing_expected_cash" AS "closingExpectedCash",
        "closing_counted_cash" AS "closingCountedCash",
        "closing_variance" AS "closingVariance",
        "closing_reason" AS "closingReason",
        "variance_reason" AS "varianceReason",
        "closed_at" AS "closedAt"
      FROM "cash_sessions"
      WHERE "id" = ${sessionId} AND "shop_id" = ${actor.shopId}
      FOR UPDATE
    `
    const session = sessions[0]
    if (!session) {
      throw new ApiError(404, 'CASH_SESSION_NOT_FOUND', 'The cash session was not found for this shop.')
    }
    if (session.closedAt !== null) {
      throw new ApiError(409, 'CASH_SESSION_ALREADY_CLOSED', 'This cash session is already closed.')
    }
    if (actor.role === Role.CASHIER && session.cashierId !== actor.actorId) {
      throw new ApiError(403, 'CASH_SESSION_FORBIDDEN', 'Cashiers can close only their own cash sessions.')
    }

    await assertAssignedCashier(transaction, actor.shopId, session.cashierId)

    const onBehalf = session.cashierId !== actor.actorId
    if (onBehalf && !input.reason) {
      throw new ApiError(400, 'ON_BEHALF_REASON_REQUIRED', 'Enter a reason for closing a session for another cashier.')
    }

    const movementTotals = await transaction.$queryRaw<CashMovementTotal[]>`
      SELECT
        "type"::TEXT AS "type",
        COALESCE(SUM("amount"), 0)::TEXT AS "amount"
      FROM "cash_movements"
      WHERE "cash_session_id" = ${session.id} AND "shop_id" = ${actor.shopId}
      GROUP BY "type"
    `
    const expectedCash = calculateExpectedCash(session.openingFloat, movementTotals)
    if (expectedCash.isNegative()) {
      throw new ApiError(409, 'INVALID_EXPECTED_CASH', 'The cash movement total is below zero. Review the session movements.')
    }

    const countedCash = new Prisma.Decimal(input.countedCash)
    const variance = countedCash.minus(expectedCash)
    if (!variance.isZero() && !input.varianceReason) {
      throw new ApiError(400, 'VARIANCE_REASON_REQUIRED', 'Enter a reason for the cash difference.')
    }

    const updatedRows = await transaction.$queryRaw<CashSessionRow[]>`
      UPDATE "cash_sessions"
         SET "closed_by_id" = ${actor.actorId},
             "closing_expected_cash" = ${expectedCash.toFixed(2)}::DECIMAL(12, 2),
             "closing_counted_cash" = ${countedCash.toFixed(2)}::DECIMAL(12, 2),
             "closing_variance" = ${variance.toFixed(2)}::DECIMAL(12, 2),
             "closing_reason" = ${input.reason ?? null},
             "variance_reason" = ${input.varianceReason ?? null},
             "closed_at" = CURRENT_TIMESTAMP
       WHERE "id" = ${session.id}
         AND "shop_id" = ${actor.shopId}
         AND "closed_at" IS NULL
      RETURNING
        "id",
        "shop_id" AS "shopId",
        "cashier_id" AS "cashierId",
        "opened_by_id" AS "openedById",
        "opening_float" AS "openingFloat",
        "opening_reason" AS "openingReason",
        "opened_at" AS "openedAt",
        "closed_by_id" AS "closedById",
        "closing_expected_cash" AS "closingExpectedCash",
        "closing_counted_cash" AS "closingCountedCash",
        "closing_variance" AS "closingVariance",
        "closing_reason" AS "closingReason",
        "variance_reason" AS "varianceReason",
        "closed_at" AS "closedAt"
    `
    const closedSession = updatedRows[0]
    if (!closedSession) {
      throw new ApiError(409, 'CASH_SESSION_ALREADY_CLOSED', 'This cash session is already closed.')
    }

    await writeAudit(request, {
      action: 'CASH_SESSION_CLOSED',
      entity: 'CashSession',
      entityId: closedSession.id,
      shopId: actor.shopId,
      metadata: {
        cashierId: session.cashierId,
        expectedCash: expectedCash.toFixed(2),
        countedCash: countedCash.toFixed(2),
        variance: variance.toFixed(2),
        onBehalf,
        reason: input.reason ?? null,
        varianceReason: input.varianceReason ?? null,
      },
    }, transaction)

    return { cashSession: cashSessionDto(closedSession) }
  }, readCommitted)
}

export async function createCashMovement(
  request: Request,
  sessionId: string,
  input: ManualCashMovementInput,
  transactionRunner: CashSessionTransactionRunner = readCommittedTransaction,
) {
  const actor = getActor(request)

  return transactionRunner(async (transaction) => {
    const sessions = await transaction.$queryRaw<LockedCashSession[]>`
      SELECT
        "id",
        "shop_id" AS "shopId",
        "cashier_id" AS "cashierId",
        "opening_float" AS "openingFloat",
        "closed_at" AS "closedAt"
      FROM "cash_sessions"
      WHERE "id" = ${sessionId} AND "shop_id" = ${actor.shopId}
      FOR UPDATE
    `
    const session = sessions[0]
    if (!session) {
      throw new ApiError(404, 'CASH_SESSION_NOT_FOUND', 'The cash session was not found for this shop.')
    }
    if (actor.role === Role.CASHIER && session.cashierId !== actor.actorId) {
      throw new ApiError(403, 'CASH_SESSION_FORBIDDEN', 'Cashiers can record movements only in their own cash sessions.')
    }

    await assertAssignedCashier(transaction, actor.shopId, session.cashierId)
    if (session.closedAt !== null) {
      throw new ApiError(409, 'CASH_SESSION_ALREADY_CLOSED', 'This cash session is already closed.')
    }

    if (input.type !== 'CASH_ADDITION') {
      const movementTotals = await transaction.$queryRaw<CashMovementTotal[]>`
        SELECT
          "type"::TEXT AS "type",
          COALESCE(SUM("amount"), 0)::TEXT AS "amount"
        FROM "cash_movements"
        WHERE "cash_session_id" = ${session.id} AND "shop_id" = ${actor.shopId}
        GROUP BY "type"
      `
      const available = calculateExpectedCash(session.openingFloat, movementTotals)
      if (new Prisma.Decimal(input.amount).gt(available)) {
        throw new ApiError(409, 'INSUFFICIENT_CASH', `Only LKR ${available.toFixed(2)} is available in this cash session.`)
      }
    }

    const persistedType = persistedMovementTypes[input.type]
    const movementRows = await transaction.$queryRaw<CashMovementRow[]>`
      INSERT INTO "cash_movements" (
        "id", "shop_id", "cash_session_id", "sale_id", "actor_id", "type", "amount", "reason"
      )
      VALUES (
        ${randomUUID()}, ${actor.shopId}, ${session.id}, NULL, ${actor.actorId},
        ${persistedType}::"CashMovementType", ${input.amount}::DECIMAL(12, 2), ${input.reason}
      )
      RETURNING
        "id",
        "shop_id" AS "shopId",
        "cash_session_id" AS "cashSessionId",
        "actor_id" AS "actorId",
        "type"::TEXT AS "type",
        "amount",
        "reason",
        "created_at" AS "createdAt"
    `
    const movement = movementRows[0]
    if (!movement) throw new Error('Cash movement insert did not return a row.')

    await writeAudit(request, {
      action: 'CASH_MOVEMENT_CREATED',
      entity: 'CashMovement',
      entityId: movement.id,
      shopId: actor.shopId,
      metadata: {
        cashierId: session.cashierId,
        sessionId: session.id,
        type: input.type,
        amount: movement.amount.toFixed(2),
        reason: movement.reason,
      },
    }, transaction)

    return {
      cashMovement: {
        id: movement.id,
        shopId: movement.shopId,
        cashSessionId: movement.cashSessionId,
        cashierId: session.cashierId,
        actorId: movement.actorId,
        type: input.type,
        amount: movement.amount.toFixed(2),
        reason: movement.reason,
        createdAt: movement.createdAt.toISOString(),
      },
    }
  }, readCommitted)
}
