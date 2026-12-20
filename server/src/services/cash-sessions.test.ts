import assert from 'node:assert/strict'
import test from 'node:test'
import { Prisma, Role } from '@prisma/client'
import type { Request } from 'express'
import { ApiError } from '../lib/errors.js'
import {
  closeCashSession,
  calculateExpectedCash,
  createCashMovement,
  getCashSessionSummary,
  listCashiers,
  listOpenCashSessions,
  openCashSession,
} from './cash-sessions.js'
import type { CashSessionTransactionRunner } from './cash-sessions.js'

const shopId = '00000000-0000-4000-8000-000000000001'
const cashierId = '00000000-0000-4000-8000-000000000002'
const managerId = '00000000-0000-4000-8000-000000000003'
const sessionId = '00000000-0000-4000-8000-000000000004'
const otherShopId = '00000000-0000-4000-8000-000000000005'
const openedAt = new Date('2026-12-18T10:00:00.000Z')
const closedAt = new Date('2026-12-18T18:00:00.000Z')
const movementAt = new Date('2026-12-18T12:00:00.000Z')

type TestSession = {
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

type TestMovement = {
  id: string
  shopId: string
  cashSessionId: string
  actorId: string
  type: string
  amount: Prisma.Decimal
  reason: string
  createdAt: Date
}

type HarnessOptions = {
  assignedCashiers?: string[]
  duplicateOpen?: boolean
  session?: TestSession | null
  movementTotals?: Array<{ type: string; amount: string }>
  failAudit?: boolean
  failMovement?: boolean
}

function makeSession(overrides: Partial<TestSession> = {}): TestSession {
  return {
    id: sessionId,
    shopId,
    cashierId,
    openedById: cashierId,
    openingFloat: new Prisma.Decimal('100.00'),
    openingReason: null,
    openedAt,
    closedById: null,
    closingExpectedCash: null,
    closingCountedCash: null,
    closingVariance: null,
    closingReason: null,
    varianceReason: null,
    closedAt: null,
    ...overrides,
  }
}

function makeRequest(role: Role, actorId = cashierId): Request {
  return {
    auth: { userId: actorId, memberships: [{ shopId, role }] },
    shopMembership: { shopId, role },
    id: 'request-1',
    ip: '127.0.0.1',
  } as unknown as Request
}

function firstAudit(audits: Array<Record<string, unknown>>): Record<string, unknown> {
  const audit = audits[0]
  assert.ok(audit)
  return audit
}

function makeHarness(options: HarnessOptions = {}) {
  const state: {
    session: TestSession | null
    movements: TestMovement[]
    audits: Array<Record<string, unknown>>
    queries: string[]
    isolationLevels: Prisma.TransactionIsolationLevel[]
  } = {
    session: options.session ?? null,
    movements: [],
    audits: [],
    queries: [],
    isolationLevels: [],
  }

  const client = {
    $queryRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => {
      const query = strings.join('?')
      state.queries.push(query)

      if (query.includes('FROM "memberships"')) {
        const assignedCashiers = options.assignedCashiers ?? [cashierId]
        const targetId = String(values[1])
        return assignedCashiers.includes(targetId) ? [{ userId: targetId }] : []
      }

      if (query.includes('INSERT INTO "cash_sessions"')) {
        if (options.duplicateOpen) return []
        const created = makeSession({
          id: String(values[0]),
          shopId: String(values[1]),
          cashierId: String(values[2]),
          openedById: String(values[3]),
          openingFloat: new Prisma.Decimal(String(values[4])),
          openingReason: values[5] == null ? null : String(values[5]),
        })
        state.session = created
        return [created]
      }

      if (query.includes('INSERT INTO "cash_movements"')) {
        if (options.failMovement) throw new Error('Cash movement insert failed.')
        const created: TestMovement = {
          id: String(values[0]),
          shopId: String(values[1]),
          cashSessionId: String(values[2]),
          actorId: String(values[3]),
          type: String(values[4]),
          amount: new Prisma.Decimal(String(values[5])),
          reason: String(values[6]),
          createdAt: movementAt,
        }
        state.movements.push(created)
        return [created]
      }

      if (query.includes('FOR UPDATE')) {
        const requestedId = String(values[0])
        const requestedShopId = String(values[1])
        return state.session?.id === requestedId && state.session.shopId === requestedShopId
          ? [state.session]
          : []
      }

      if (query.includes('FROM "cash_movements"')) {
        return options.movementTotals ?? []
      }

      if (query.includes('UPDATE "cash_sessions"')) {
        const current = state.session
        if (!current || current.id !== String(values[6]) || current.shopId !== String(values[7]) || current.closedAt) {
          return []
        }
        const updated = {
          ...current,
          closedById: String(values[0]),
          closingExpectedCash: new Prisma.Decimal(String(values[1])),
          closingCountedCash: new Prisma.Decimal(String(values[2])),
          closingVariance: new Prisma.Decimal(String(values[3])),
          closingReason: values[4] == null ? null : String(values[4]),
          varianceReason: values[5] == null ? null : String(values[5]),
          closedAt,
        }
        state.session = updated
        return [updated]
      }

      throw new Error(`Unexpected test query: ${query}`)
    },
    auditLog: {
      create: async ({ data }: { data: Record<string, unknown> }) => {
        state.audits.push(data)
        if (options.failAudit) throw new Error('Audit write failed.')
        return { id: 'audit-1' }
      },
    },
  }

  const runner: CashSessionTransactionRunner = async (operation, transactionOptions) => {
    state.isolationLevels.push(transactionOptions.isolationLevel)
    const previousSession = state.session ? { ...state.session } : null
    const previousMovementCount = state.movements.length
    const previousAuditCount = state.audits.length
    try {
      return await operation(client as unknown as Prisma.TransactionClient)
    } catch (error) {
      state.session = previousSession
      state.movements.length = previousMovementCount
      state.audits.length = previousAuditCount
      throw error
    }
  }

  return { state, runner }
}

test('open session list is scoped to the shop and limited to the cashier when appropriate', async () => {
  const calls: Array<{ sql: string; values: unknown[] }> = []
  const client = {
    $queryRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => {
      calls.push({ sql: strings.join('?'), values })
      return [{ id: sessionId, cashierId, cashierName: 'Cashier' }]
    },
  } as unknown as Parameters<typeof listOpenCashSessions>[1]
  const result = await listOpenCashSessions(makeRequest(Role.CASHIER), client)
  assert.deepEqual(result.cashSessions, [{ id: sessionId, cashierId, cashierName: 'Cashier' }])
  assert.deepEqual(calls[0]?.values, [shopId, cashierId, cashierId])
  assert.match(calls[0]?.sql ?? '', /session\."closed_at" IS NULL/)
  assert.match(calls[0]?.sql ?? '', /session\."shop_id" = \?/)
  assert.match(calls[0]?.sql ?? '', /\(\?::TEXT IS NULL OR session\."cashier_id" = \?\)/)
  assert.match(calls[0]?.sql ?? '', /membership\."role" = 'CASHIER'/)
  assert.match(calls[0]?.sql ?? '', /cashier\."active" = TRUE/)
  await listOpenCashSessions(makeRequest(Role.MANAGER, managerId), client)
  assert.deepEqual(calls[1]?.values, [shopId, null, null])
})

test('session summary scopes reads to the shop and cashier and calculates exact totals', async () => {
  const calls: Array<{ sql: string; values: unknown[] }> = []
  const client = {
    $queryRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => {
      calls.push({ sql: strings.join('?'), values })
      return [{
        ...makeSession(), cashierName: 'Cashier', cashReceived: '50.00', changeReturned: '2.50',
        additions: '5.25', removals: '1.00', expenses: '10.00', movements: [],
      }]
    },
  } as unknown as Parameters<typeof getCashSessionSummary>[2]
  const result = await getCashSessionSummary(makeRequest(Role.CASHIER), sessionId, client)
  assert.equal(result.cashSession.expectedCash, '141.75')
  assert.deepEqual(calls[0]?.values, [sessionId, shopId, cashierId, cashierId])
  assert.match(calls[0]?.sql ?? '', /session\."shop_id" = \?/)
  assert.match(calls[0]?.sql ?? '', /session\."cashier_id" = \?/)
  await getCashSessionSummary(makeRequest(Role.MANAGER, managerId), sessionId, client)
  assert.deepEqual(calls[1]?.values, [sessionId, shopId, null, null])

  const emptyClient = { $queryRaw: async () => [] } as unknown as Parameters<typeof getCashSessionSummary>[2]
  await assert.rejects(getCashSessionSummary(makeRequest(Role.CASHIER), sessionId, emptyClient),
    (error: unknown) => error instanceof ApiError && error.status === 404)
})

test('cashier selection is limited to managers and owners and scoped to the current shop', async () => {
  const calls: Array<{ sql: string; values: unknown[] }> = []
  const client = {
    $queryRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => {
      calls.push({ sql: strings.join('?'), values })
      return [{ id: cashierId, name: 'Cashier' }]
    },
  } as unknown as Parameters<typeof listCashiers>[1]
  await assert.rejects(listCashiers(makeRequest(Role.CASHIER), client),
    (error: unknown) => error instanceof ApiError && error.status === 403)
  assert.deepEqual((await listCashiers(makeRequest(Role.MANAGER, managerId), client)).cashiers,
    [{ id: cashierId, name: 'Cashier' }])
  assert.deepEqual(calls[0]?.values, [shopId])
  assert.match(calls[0]?.sql ?? '', /membership\."role" = 'CASHIER'/)
  assert.match(calls[0]?.sql ?? '', /cashier\."active" = TRUE/)
})

test('expected cash uses exact decimal arithmetic for all movement types', () => {
  const expected = calculateExpectedCash('100.00', [
    { type: 'CASH_RECEIVED', amount: '50.00' },
    { type: 'CHANGE_RETURNED', amount: '2.50' },
    { type: 'EXPENSE', amount: '10.00' },
    { type: 'ADDITION', amount: '5.25' },
    { type: 'REMOVAL', amount: '1.00' },
  ])
  assert.equal(expected.toFixed(2), '141.75')
})

test('cashier opens own session with zero float and audit identifies actor and cashier', async () => {
  const { state, runner } = makeHarness()
  const result = await openCashSession(makeRequest(Role.CASHIER), { openingFloat: '0' }, runner)

  assert.equal(result.cashSession.cashierId, cashierId)
  assert.equal(result.cashSession.openedById, cashierId)
  assert.equal(result.cashSession.openingFloat, '0.00')
  assert.equal(result.cashSession.openingReason, null)
  assert.equal(result.cashSession.openedAt, openedAt.toISOString())
  assert.equal(state.audits.length, 1)
  const audit = firstAudit(state.audits)
  assert.equal(audit.actorId, cashierId)
  assert.equal(audit.entityId, result.cashSession.id)
  assert.deepEqual(audit.metadata, {
    cashierId,
    openingFloat: '0.00',
    onBehalf: false,
    reason: null,
  })
  assert.deepEqual(state.isolationLevels, [Prisma.TransactionIsolationLevel.ReadCommitted])
  assert.match(state.queries.find((query) => query.includes('INSERT INTO "cash_sessions"')) ?? '', /ON CONFLICT/)
  assert.match(state.queries.find((query) => query.includes('INSERT INTO "cash_sessions"')) ?? '', /"closed_at" IS NULL/)
})

test('manager and owner can open for an assigned cashier with a reason and actor audit', async () => {
  for (const role of [Role.MANAGER, Role.OWNER]) {
    const { state, runner } = makeHarness({ assignedCashiers: [cashierId] })
    const result = await openCashSession(
      makeRequest(role, managerId),
      { targetCashierId: cashierId, openingFloat: '25.50', reason: 'Cashier started late' },
      runner,
    )
    assert.equal(result.cashSession.cashierId, cashierId)
    assert.equal(result.cashSession.openedById, managerId)
    const audit = firstAudit(state.audits)
    assert.equal(audit.actorId, managerId)
    assert.deepEqual(audit.metadata, {
      cashierId,
      openingFloat: '25.50',
      onBehalf: true,
      reason: 'Cashier started late',
    })
  }
})

test('opening rejects missing on-behalf reason, cashier delegation, and unassigned cashiers', async () => {
  const { runner } = makeHarness({ assignedCashiers: [cashierId] })
  await assert.rejects(
    openCashSession(makeRequest(Role.MANAGER, managerId), { targetCashierId: cashierId, openingFloat: '0' }, runner),
    (error: unknown) => error instanceof ApiError && error.code === 'ON_BEHALF_REASON_REQUIRED',
  )
  await assert.rejects(
    openCashSession(
      makeRequest(Role.CASHIER),
      { targetCashierId: managerId, openingFloat: '0', reason: 'Not allowed' },
      runner,
    ),
    (error: unknown) => error instanceof ApiError && error.code === 'CASH_SESSION_FORBIDDEN',
  )
  const unassigned = makeHarness({ assignedCashiers: [] })
  await assert.rejects(
    openCashSession(
      makeRequest(Role.MANAGER, managerId),
      { targetCashierId: cashierId, openingFloat: '0', reason: 'Opening' },
      unassigned.runner,
    ),
    (error: unknown) => error instanceof ApiError && error.code === 'CASHIER_NOT_ASSIGNED',
  )
})

test('duplicate open-session insert returns a clear conflict without writing audit', async () => {
  const { state, runner } = makeHarness({ duplicateOpen: true })
  await assert.rejects(
    openCashSession(makeRequest(Role.CASHIER), { openingFloat: '10' }, runner),
    (error: unknown) => error instanceof ApiError && error.status === 409 && error.code === 'CASH_SESSION_ALREADY_OPEN',
  )
  assert.equal(state.audits.length, 0)
})

test('closing locks the session, calculates ledger cash, records variance and audits the actor', async () => {
  const { state, runner } = makeHarness({
    session: makeSession(),
    movementTotals: [
      { type: 'CASH_RECEIVED', amount: '50.00' },
      { type: 'CHANGE_RETURNED', amount: '2.50' },
      { type: 'EXPENSE', amount: '10.00' },
      { type: 'ADDITION', amount: '5.25' },
      { type: 'REMOVAL', amount: '1.00' },
    ],
  })
  const result = await closeCashSession(
    makeRequest(Role.MANAGER, managerId),
    sessionId,
    { countedCash: '140.00', reason: 'Manager closing', varianceReason: 'Short count' },
    runner,
  )

  assert.equal(result.cashSession.closingExpectedCash, '141.75')
  assert.equal(result.cashSession.closingCountedCash, '140.00')
  assert.equal(result.cashSession.closingVariance, '-1.75')
  assert.equal(result.cashSession.closedById, managerId)
  assert.equal(result.cashSession.closingReason, 'Manager closing')
  assert.equal(result.cashSession.varianceReason, 'Short count')
  assert.equal(result.cashSession.closedAt, closedAt.toISOString())
  const audit = firstAudit(state.audits)
  assert.equal(audit.actorId, managerId)
  assert.deepEqual(audit.metadata, {
    cashierId,
    expectedCash: '141.75',
    countedCash: '140.00',
    variance: '-1.75',
    onBehalf: true,
    reason: 'Manager closing',
    varianceReason: 'Short count',
  })
  assert.deepEqual(state.isolationLevels, [Prisma.TransactionIsolationLevel.ReadCommitted])
  const lockPosition = state.queries.findIndex((query) => query.includes('FOR UPDATE'))
  const movementReadPosition = state.queries.findIndex((query) => query.includes('FROM "cash_movements"'))
  assert.ok(lockPosition >= 0 && movementReadPosition > lockPosition)
})

test('cashier may close own session with no variance reason when variance is zero', async () => {
  const { state, runner } = makeHarness({ session: makeSession() })
  const result = await closeCashSession(makeRequest(Role.CASHIER), sessionId, { countedCash: '100.00' }, runner)
  assert.equal(result.cashSession.closingVariance, '0.00')
  assert.equal(result.cashSession.closedById, cashierId)
  assert.equal(state.session?.closedAt?.toISOString(), closedAt.toISOString())
})

test('closing rejects non-zero variance without a reason and rejects a repeated close', async () => {
  const missingReason = makeHarness({ session: makeSession() })
  await assert.rejects(
    closeCashSession(makeRequest(Role.CASHIER), sessionId, { countedCash: '99.99' }, missingReason.runner),
    (error: unknown) => error instanceof ApiError && error.code === 'VARIANCE_REASON_REQUIRED',
  )
  assert.equal(missingReason.state.session?.closedAt, null)
  assert.equal(missingReason.state.audits.length, 0)

  const alreadyClosed = makeHarness({ session: makeSession({ closedAt }) })
  await assert.rejects(
    closeCashSession(makeRequest(Role.CASHIER), sessionId, { countedCash: '100.00' }, alreadyClosed.runner),
    (error: unknown) => error instanceof ApiError && error.code === 'CASH_SESSION_ALREADY_CLOSED',
  )
  assert.equal(alreadyClosed.state.audits.length, 0)
})

test('cashier cannot close another cashier session and manager needs an on-behalf reason', async () => {
  const otherSession = makeHarness({ session: makeSession({ cashierId: managerId }) })
  await assert.rejects(
    closeCashSession(makeRequest(Role.CASHIER), sessionId, { countedCash: '100.00' }, otherSession.runner),
    (error: unknown) => error instanceof ApiError && error.code === 'CASH_SESSION_FORBIDDEN',
  )

  const managerNoReason = makeHarness({ session: makeSession() })
  await assert.rejects(
    closeCashSession(makeRequest(Role.MANAGER, managerId), sessionId, { countedCash: '100.00' }, managerNoReason.runner),
    (error: unknown) => error instanceof ApiError && error.code === 'ON_BEHALF_REASON_REQUIRED',
  )
})

test('manager and owner movements use persisted types and audit actor, cashier, and session separately', async () => {
  const movementTypes = [
    { type: 'CASH_ADDITION', persisted: 'ADDITION' },
    { type: 'CASH_REMOVAL', persisted: 'REMOVAL' },
    { type: 'CASH_EXPENSE', persisted: 'EXPENSE' },
  ] as const

  for (const role of [Role.MANAGER, Role.OWNER]) {
    for (const { type, persisted } of movementTypes) {
      const { state, runner } = makeHarness({ session: makeSession() })
      const result = await createCashMovement(
        makeRequest(role, managerId),
        sessionId,
        { type, amount: '12.30', reason: 'Drawer adjustment' },
        runner,
      )

      assert.equal(result.cashMovement.type, type)
      assert.equal(result.cashMovement.amount, '12.30')
      assert.equal(result.cashMovement.actorId, managerId)
      assert.equal(result.cashMovement.cashierId, cashierId)
      assert.equal(result.cashMovement.cashSessionId, sessionId)
      const movement = state.movements[0]
      assert.ok(movement)
      assert.equal(movement.type, persisted)
      assert.equal(movement.shopId, shopId)
      assert.equal(movement.actorId, managerId)
      assert.equal(movement.createdAt.toISOString(), movementAt.toISOString())

      const audit = firstAudit(state.audits)
      assert.equal(audit.actorId, managerId)
      assert.equal(audit.shopId, shopId)
      assert.equal(audit.entityId, movement.id)
      assert.deepEqual(audit.metadata, {
        cashierId,
        sessionId,
        type,
        amount: '12.30',
        reason: 'Drawer adjustment',
      })
      assert.deepEqual(state.isolationLevels, [Prisma.TransactionIsolationLevel.ReadCommitted])
      const lockPosition = state.queries.findIndex((query) => query.includes('FOR UPDATE'))
      const insertPosition = state.queries.findIndex((query) => query.includes('INSERT INTO "cash_movements"'))
      assert.ok(lockPosition >= 0 && insertPosition > lockPosition)
    }
  }
})

test('cashiers may create movements only in their own session', async () => {
  const ownSession = makeHarness({ session: makeSession() })
  await createCashMovement(
    makeRequest(Role.CASHIER),
    sessionId,
    { type: 'CASH_ADDITION', amount: '1.00', reason: 'Float top-up' },
    ownSession.runner,
  )
  assert.equal(ownSession.state.movements.length, 1)
  assert.equal(ownSession.state.movements[0]?.actorId, cashierId)

  const otherSession = makeHarness({ session: makeSession({ cashierId: managerId }) })
  await assert.rejects(
    createCashMovement(
      makeRequest(Role.CASHIER),
      sessionId,
      { type: 'CASH_ADDITION', amount: '1.00', reason: 'Not allowed' },
      otherSession.runner,
    ),
    (error: unknown) => error instanceof ApiError && error.code === 'CASH_SESSION_FORBIDDEN',
  )
  assert.equal(otherSession.state.movements.length, 0)
})

test('removals and expenses cannot exceed available cash, but may use the exact amount', async () => {
  for (const type of ['CASH_REMOVAL', 'CASH_EXPENSE'] as const) {
    const options = {
      session: makeSession(),
      movementTotals: [
        { type: 'CASH_RECEIVED', amount: '25.50' },
        { type: 'CHANGE_RETURNED', amount: '5.25' },
      ],
    }
    const rejected = makeHarness(options)
    await assert.rejects(
      createCashMovement(makeRequest(Role.CASHIER), sessionId, { type, amount: '120.26', reason: 'Cash' }, rejected.runner),
      (error: unknown) => error instanceof ApiError && error.code === 'INSUFFICIENT_CASH'
        && error.message.includes('LKR 120.25'),
    )
    assert.equal(rejected.state.movements.length, 0)
    const accepted = makeHarness(options)
    await createCashMovement(makeRequest(Role.CASHIER), sessionId, { type, amount: '120.25', reason: 'Cash' }, accepted.runner)
    const lock = accepted.state.queries.findIndex((query) => query.includes('FOR UPDATE'))
    const totals = accepted.state.queries.findIndex((query) => query.includes('FROM "cash_movements"'))
    const insert = accepted.state.queries.findIndex((query) => query.includes('INSERT INTO "cash_movements"'))
    assert.ok(lock >= 0 && totals > lock && insert > totals)
    assert.equal(accepted.state.movements.length, 1)
  }
})

test('manual cash movement rejects another shop, closed sessions, and unassigned cashiers', async () => {
  const wrongShop = makeHarness({ session: makeSession({ shopId: otherShopId }) })
  await assert.rejects(
    createCashMovement(
      makeRequest(Role.MANAGER, managerId),
      sessionId,
      { type: 'CASH_EXPENSE', amount: '1.00', reason: 'Expense' },
      wrongShop.runner,
    ),
    (error: unknown) => error instanceof ApiError && error.status === 404 && error.code === 'CASH_SESSION_NOT_FOUND',
  )

  const closed = makeHarness({ session: makeSession({ closedAt }) })
  await assert.rejects(
    createCashMovement(
      makeRequest(Role.CASHIER),
      sessionId,
      { type: 'CASH_REMOVAL', amount: '1.00', reason: 'Removal' },
      closed.runner,
    ),
    (error: unknown) => error instanceof ApiError && error.status === 409 && error.code === 'CASH_SESSION_ALREADY_CLOSED',
  )
  assert.equal(closed.state.movements.length, 0)

  const unassigned = makeHarness({ session: makeSession(), assignedCashiers: [] })
  await assert.rejects(
    createCashMovement(
      makeRequest(Role.MANAGER, managerId),
      sessionId,
      { type: 'CASH_ADDITION', amount: '1.00', reason: 'Addition' },
      unassigned.runner,
    ),
    (error: unknown) => error instanceof ApiError && error.code === 'CASHIER_NOT_ASSIGNED',
  )
})

test('manual movement or audit failure rolls back the transaction', async () => {
  const insertFailure = makeHarness({ session: makeSession(), failMovement: true })
  await assert.rejects(
    createCashMovement(
      makeRequest(Role.CASHIER),
      sessionId,
      { type: 'CASH_EXPENSE', amount: '1.00', reason: 'Expense' },
      insertFailure.runner,
    ),
    /Cash movement insert failed/,
  )
  assert.equal(insertFailure.state.movements.length, 0)
  assert.equal(insertFailure.state.audits.length, 0)

  const auditFailure = makeHarness({ session: makeSession(), failAudit: true })
  await assert.rejects(
    createCashMovement(
      makeRequest(Role.CASHIER),
      sessionId,
      { type: 'CASH_ADDITION', amount: '1.00', reason: 'Addition' },
      auditFailure.runner,
    ),
    /Audit write failed/,
  )
  assert.equal(auditFailure.state.movements.length, 0)
  assert.equal(auditFailure.state.audits.length, 0)
})

test('audit failure rolls back opening and closing session changes', async () => {
  const opening = makeHarness({ failAudit: true })
  await assert.rejects(
    openCashSession(makeRequest(Role.CASHIER), { openingFloat: '10.00' }, opening.runner),
    /Audit write failed/,
  )
  assert.equal(opening.state.session, null)
  assert.equal(opening.state.audits.length, 0)

  const closing = makeHarness({ session: makeSession(), failAudit: true })
  await assert.rejects(
    closeCashSession(
      makeRequest(Role.CASHIER),
      sessionId,
      { countedCash: '100.00' },
      closing.runner,
    ),
    /Audit write failed/,
  )
  assert.equal(closing.state.session?.closedAt, null)
  assert.equal(closing.state.audits.length, 0)
})
