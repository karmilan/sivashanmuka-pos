import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { PrismaClient, type Prisma } from '@prisma/client'
import type { Request } from 'express'
import { Pool, type PoolClient } from 'pg'
import { ApiError } from '../lib/errors.js'
import { adjustStock, receiveStock, setOpeningStock } from './inventory.js'
import { openingStockSchema, stockAdjustmentSchema, stockReceiptSchema } from '../validation/inventory.js'

const databaseUrl = process.env.INVENTORY_TEST_DATABASE_URL
const confirmation = process.env.INVENTORY_TEST_DATABASE_CONFIRMATION
const expectedConfirmation = 'I CONFIRM inventory-test ONLY; these tests create and drop a temporary schema.'
const localHosts = new Set(['localhost', '127.0.0.1', '::1', '[::1]'])
const allowedLocalDatabase = 'inventory_test'
const allowedNeonTarget = {
  hostname: 'ep-floral-breeze-a1j0oae2.ap-southeast-1.aws.neon.tech',
  database: 'neondb',
}

function validateTestDatabaseTarget(): boolean {
  if (databaseUrl === undefined && confirmation === undefined) return false
  if (
    databaseUrl === undefined
    || databaseUrl.length === 0
    || confirmation === undefined
    || confirmation.length === 0
    || confirmation !== expectedConfirmation
  ) {
    throw new Error('Inventory integration tests require an explicit URL and the exact safety confirmation.')
  }

  let url: URL
  try {
    url = new URL(databaseUrl)
  } catch {
    throw new Error('INVENTORY_TEST_DATABASE_URL must be a valid PostgreSQL URL for an allowlisted test target.')
  }
  const allowedQueryParameters = new Set(['sslmode', 'channel_binding'])
  const queryParameters = [...url.searchParams.keys()]
  const credentialsAreValid = (value: string): boolean => {
    if (!value || /%(?![0-9A-Fa-f]{2})/.test(value)) return false
    try {
      const decoded = decodeURIComponent(value)
      return decoded.length > 0 && !/[\u0000-\u001f\u007f]/.test(decoded)
    } catch {
      return false
    }
  }
  const queryComponents = url.search ? url.search.slice(1).split('&') : []
  if (
    !['postgres:', 'postgresql:'].includes(url.protocol)
    || !credentialsAreValid(url.username)
    || !credentialsAreValid(url.password)
    || databaseUrl.includes('#')
    || queryParameters.some((parameter) => !allowedQueryParameters.has(parameter))
    || [...new Set(queryParameters)].some((parameter) => url.searchParams.getAll(parameter).length > 1)
    || queryComponents.some((component) => component.length === 0 || component.includes(';'))
  ) {
    throw new Error('INVENTORY_TEST_DATABASE_URL contains unsupported or ambiguous connection settings.')
  }

  const hostname = url.hostname.toLowerCase()
  const localTarget = localHosts.has(hostname) && url.pathname === `/${allowedLocalDatabase}`
  const neonTarget = hostname === allowedNeonTarget.hostname
    && url.pathname === `/${allowedNeonTarget.database}`
    && ['', '5432'].includes(url.port)
    && url.searchParams.getAll('sslmode').length === 1
    && url.searchParams.get('sslmode') === 'require'

  if (!localTarget && !neonTarget) {
    throw new Error('INVENTORY_TEST_DATABASE_URL does not match an allowlisted inventory test target.')
  }
  return true
}
const integrationTestsEnabled = validateTestDatabaseTarget()

const foundationMigration = await readFile(
  new URL('../../prisma/migrations/20261203004500_phase3_inventory_foundation/migration.sql', import.meta.url),
  'utf8',
)
const ownershipMigration = await readFile(
  new URL('../../prisma/migrations/20261203010000_inventory_ownership_constraint/migration.sql', import.meta.url),
  'utf8',
)
const reorderMigration = await readFile(
  new URL('../../prisma/migrations/20261220010000_inventory_reorder_level/migration.sql', import.meta.url),
  'utf8',
)

async function connectToSchema(pool: Pool, schema: string): Promise<PoolClient> {
  const client = await pool.connect()
  await client.query(`SET search_path TO "${schema}"`)
  return client
}

async function waitForLock(observer: PoolClient, processId: number): Promise<void> {
  const deadline = Date.now() + 5_000
  let lastActivity: { state: string | null; wait_event_type: string | null; wait_event: string | null } | undefined
  while (Date.now() < deadline) {
    const result = await observer.query<{
      state: string | null
      wait_event_type: string | null
      wait_event: string | null
    }>(
      'SELECT state, wait_event_type, wait_event FROM pg_stat_activity WHERE pid = $1',
      [processId],
    )
    lastActivity = result.rows[0]
    if (lastActivity?.wait_event_type === 'Lock') return
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error(
    `The competing PostgreSQL operation did not wait for the expected lock (state=${lastActivity?.state ?? 'unknown'}, wait=${lastActivity?.wait_event_type ?? 'none'}/${lastActivity?.wait_event ?? 'none'}).`,
  )
}

type InventoryTransactionRunner = <T>(
  operation: (transaction: Prisma.TransactionClient) => Promise<T>,
) => Promise<T>

function createTransactionRunner(
  client: PrismaClient,
  schema: string,
  onProcessId: (processId: number) => void,
): InventoryTransactionRunner {
  return <T>(operation: (transaction: Prisma.TransactionClient) => Promise<T>) =>
    client.$transaction(
      async (transaction) => {
        await transaction.$queryRaw`SELECT set_config('search_path', ${schema}, true)`
        const rows = await transaction.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`
        const processId = rows[0]?.pid
        if (processId === undefined) throw new Error('Could not identify the Prisma transaction connection.')
        onProcessId(processId)
        return operation(transaction)
      },
      { maxWait: 15_000, timeout: 60_000 },
    )
}

function createProcessIdSignal(): { promise: Promise<number>; resolve: (processId: number) => void } {
  let resolve!: (processId: number) => void
  const promise = new Promise<number>((resolvePromise) => {
    resolve = resolvePromise
  })
  return { promise, resolve }
}

function captureResult<T>(operation: Promise<T>): Promise<{ value: T } | { error: unknown }> {
  return operation.then(
    (value) => ({ value }),
    (error: unknown) => ({ error }),
  )
}

function assertServiceSucceeded<T>(
  outcome: { value: T } | { error: unknown },
  operationName: string,
): asserts outcome is { value: T } {
  if ('error' in outcome) {
    const error = outcome.error
    const summary = error instanceof ApiError
      ? `${error.code}: ${error.message}`
      : error instanceof Error && 'code' in error
        ? `${error.name} (${String(error.code)})`
        : error instanceof Error
          ? error.name
          : 'unknown error'
    assert.fail(`${operationName} failed: ${summary}`)
  }
}

async function waitForServiceLock<T>(
  observer: PoolClient,
  processId: number,
  operation: Promise<{ value: T } | { error: unknown }>,
): Promise<void> {
  try {
    await waitForLock(observer, processId)
  } catch (lockError) {
    const outcome = await Promise.race([
      operation,
      new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), 100)),
    ])
    if (outcome && 'error' in outcome) {
      const detail = outcome.error instanceof Error ? outcome.error.message : 'unknown service error'
      throw new Error(`The inventory service failed before waiting for the product lock: ${detail}`, {
        cause: outcome.error,
      })
    }
    if (outcome) throw new Error('The inventory service completed before waiting for the product lock.')
    throw lockError
  }
}

async function withInventorySchema(
  operation: (clients: { admin: PoolClient; first: PoolClient; second: PoolClient; schema: string }) => Promise<void>,
): Promise<void> {
  if (!integrationTestsEnabled || !databaseUrl) {
    throw new Error('An allowlisted inventory integration-test target is required.')
  }
  const pool = new Pool({ connectionString: databaseUrl, max: 4 })
  const schema = `inventory_it_${randomUUID().replaceAll('-', '')}`
  let admin: PoolClient | undefined
  let first: PoolClient | undefined
  let second: PoolClient | undefined
  let operationFailed = false
  let operationError: unknown
  try {
    admin = await pool.connect()
    await admin.query(`CREATE SCHEMA "${schema}"`)
    await admin.query(`SET search_path TO "${schema}"`)
    await admin.query(`
      CREATE TYPE "ProductUnit" AS ENUM ('PIECE', 'KILOGRAM', 'GRAM', 'LITRE', 'MILLILITRE', 'PACKET', 'BOX');
      CREATE TABLE "shops" ("id" TEXT PRIMARY KEY);
      CREATE TABLE "products" (
        "id" TEXT PRIMARY KEY,
        "sku" TEXT,
        "name" TEXT NOT NULL,
        "category_id" TEXT,
        "base_unit" "ProductUnit" NOT NULL,
        "is_weighted" BOOLEAN NOT NULL DEFAULT false,
        "tracks_expiry" BOOLEAN NOT NULL DEFAULT false,
        "quantity_precision" INTEGER NOT NULL DEFAULT 3,
        "default_cost" DECIMAL(12,2),
        "default_selling_price" DECIMAL(12,2) NOT NULL DEFAULT 0,
        "active" BOOLEAN NOT NULL DEFAULT true,
        "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
        "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      CREATE TABLE "users" ("id" TEXT PRIMARY KEY);
      CREATE TABLE "audit_logs" (
        "id" TEXT PRIMARY KEY,
        "actor_id" TEXT,
        "shop_id" TEXT,
        "action" TEXT NOT NULL,
        "entity" TEXT NOT NULL,
        "entity_id" TEXT,
        "request_id" TEXT NOT NULL,
        "ip_address" TEXT,
        "metadata" JSONB,
        "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY ("actor_id") REFERENCES "users"("id") ON DELETE SET NULL,
        FOREIGN KEY ("shop_id") REFERENCES "shops"("id") ON DELETE SET NULL
      );
    `)
    await admin.query(foundationMigration)
    await admin.query(ownershipMigration)
    await admin.query(reorderMigration)
    await admin.query(`
      INSERT INTO "shops" ("id") VALUES ('shop-a'), ('shop-b');
      INSERT INTO "products" (
        "id", "name", "base_unit", "quantity_precision", "active", "tracks_expiry"
      ) VALUES
        ('product-a', 'Test product A', 'PIECE', 3, true, false),
        ('product-b', 'Test product B', 'PIECE', 3, true, false);
      INSERT INTO "users" ("id") VALUES ('user-a');
    `)
    first = await connectToSchema(pool, schema)
    second = await connectToSchema(pool, schema)
    await operation({ admin, first, second, schema })
  } catch (error) {
    operationFailed = true
    operationError = error
  } finally {
    const cleanupErrors: unknown[] = []
    const attempt = async (cleanup: () => Promise<unknown>): Promise<void> => {
      try {
        await cleanup()
      } catch (error) {
        cleanupErrors.push(error)
      }
    }
    const release = (client: PoolClient | undefined): void => {
      try {
        client?.release()
      } catch (error) {
        cleanupErrors.push(error)
      }
    }

    await attempt(async () => first?.query('ROLLBACK'))
    await attempt(async () => second?.query('ROLLBACK'))
    release(first)
    release(second)
    if (admin) {
      await attempt(() => admin!.query('RESET search_path'))
      await attempt(() => admin!.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`))
    }
    release(admin)
    await attempt(() => pool.end())

    if (cleanupErrors.length > 0) {
      if (operationFailed) {
        throw new AggregateError(
          [operationError, ...cleanupErrors],
          'Inventory integration test operation and cleanup failed.',
          { cause: operationError },
        )
      }
      throw new AggregateError(cleanupErrors, 'Inventory integration test cleanup failed.')
    }
  }
  if (operationFailed) throw operationError
}

test('PostgreSQL serializes batch ownership changes with movement inserts in both directions', {
  skip: integrationTestsEnabled
    ? false
    : 'Set INVENTORY_TEST_DATABASE_URL and INVENTORY_TEST_DATABASE_CONFIRMATION for an allowlisted test database.',
}, async () => {
  await withInventorySchema(async ({ admin, first, second }) => {
    await admin.query(`
      INSERT INTO "batches" (
        "id", "shop_id", "product_id", "batch_code", "expiry_date",
        "received_qty", "remaining_qty", "updated_at"
      ) VALUES
        ('batch-movement-first', 'shop-a', 'product-a', 'movement-first', '2027-01-01', 1, 1, now()),
        ('batch-identity-first', 'shop-a', 'product-a', 'identity-first', '2027-01-01', 1, 1, now())
    `)

    await first.query('BEGIN')
    await first.query(`
      INSERT INTO "stock_movements" (
        "id", "shop_id", "product_id", "batch_id", "qty_delta",
        "movement_type", "actor_id"
      ) VALUES ('movement-first', 'shop-a', 'product-a', 'batch-movement-first', 1, 'STOCK_RECEIPT', 'user-a')
    `)
    await second.query('BEGIN')
    const updateProcessId = Number((await second.query('SELECT pg_backend_pid() AS pid')).rows[0]?.pid)
    const ownershipUpdate = second.query(
      'UPDATE "batches" SET "shop_id" = $1 WHERE "id" = $2',
      ['shop-b', 'batch-movement-first'],
    ).then(() => null, (error: unknown) => error)
    await waitForLock(admin, updateProcessId)
    await first.query('COMMIT')
    const updateError = await ownershipUpdate as { code?: string } | null
    assert.equal(updateError?.code, '23001')
    await second.query('ROLLBACK')

    await first.query('BEGIN')
    await first.query('UPDATE "batches" SET "shop_id" = $1 WHERE "id" = $2', ['shop-b', 'batch-identity-first'])
    await second.query('BEGIN')
    const insertProcessId = Number((await second.query('SELECT pg_backend_pid() AS pid')).rows[0]?.pid)
    const movementInsert = second.query(`
      INSERT INTO "stock_movements" (
        "id", "shop_id", "product_id", "batch_id", "qty_delta",
        "movement_type", "actor_id"
      ) VALUES ('movement-identity-first', 'shop-a', 'product-a', 'batch-identity-first', 1, 'STOCK_RECEIPT', 'user-a')
    `).then(() => null, (error: unknown) => error)
    await waitForLock(admin, insertProcessId)
    await first.query('COMMIT')
    const insertError = await movementInsert as { code?: string } | null
    assert.equal(insertError?.code, '23503')
    await second.query('ROLLBACK')
  })
})

test('PostgreSQL product locks serialize configuration changes and stock writes', {
  skip: integrationTestsEnabled
    ? false
    : 'Set INVENTORY_TEST_DATABASE_URL and INVENTORY_TEST_DATABASE_CONFIRMATION for an allowlisted test database.',
}, async () => {
  await withInventorySchema(async ({ admin, first, second }) => {
    await first.query('BEGIN')
    await first.query('SELECT "id" FROM "products" WHERE "id" = $1 FOR UPDATE', ['product-a'])
    await first.query('UPDATE "products" SET "tracks_expiry" = true WHERE "id" = $1', ['product-a'])
    await second.query('BEGIN')
    const stockProcessId = Number((await second.query('SELECT pg_backend_pid() AS pid')).rows[0]?.pid)
    const stockWrite = second.query('SELECT "id" FROM "products" WHERE "id" = $1 FOR UPDATE', ['product-a'])
      .then(async () => second.query('SELECT "tracks_expiry" FROM "products" WHERE "id" = $1', ['product-a']))
    await waitForLock(admin, stockProcessId)
    await first.query('COMMIT')
    const configFirst = await stockWrite
    assert.equal(configFirst.rows[0]?.tracks_expiry, true)
    await second.query('COMMIT')

    await admin.query('UPDATE "products" SET "tracks_expiry" = false WHERE "id" = $1', ['product-a'])
    await first.query('BEGIN')
    await first.query('SELECT "id" FROM "products" WHERE "id" = $1 FOR UPDATE', ['product-a'])
    await first.query(`
      INSERT INTO "inventory_balances" ("id", "shop_id", "product_id", "quantity_on_hand", "updated_at")
      VALUES ('balance-a', 'shop-a', 'product-a', 1, now())
    `)
    await second.query('BEGIN')
    const catalogueProcessId = Number((await second.query('SELECT pg_backend_pid() AS pid')).rows[0]?.pid)
    const catalogueCheck = second.query('SELECT "id" FROM "products" WHERE "id" = $1 FOR UPDATE', ['product-a'])
      .then(async () => second.query(
        'SELECT "quantity_on_hand" FROM "inventory_balances" WHERE "shop_id" = $1 AND "product_id" = $2',
        ['shop-a', 'product-a'],
      ))
    await waitForLock(admin, catalogueProcessId)
    await first.query('COMMIT')
    const stockFirst = await catalogueCheck
    assert.equal(stockFirst.rows[0]?.quantity_on_hand, '1.000')
    await second.query('COMMIT')
  })
})

test('PostgreSQL service calls serialize opening stock and receipt initialization in both orders', {
  skip: integrationTestsEnabled
    ? false
    : 'Set INVENTORY_TEST_DATABASE_URL and INVENTORY_TEST_DATABASE_CONFIRMATION for an allowlisted test database.',
}, async () => {
  await withInventorySchema(async ({ admin, first, schema }) => {
    if (!databaseUrl) throw new Error('An allowlisted inventory integration-test target is required.')
    const scopedUrl = new URL(databaseUrl)
    scopedUrl.searchParams.set('schema', schema)
    const servicePrisma = new PrismaClient({ datasources: { db: { url: scopedUrl.toString() } } })
    const request = {
      id: 'inventory-integration-request',
      auth: { userId: 'user-a' },
      ip: '127.0.0.1',
    } as unknown as Request

    try {
      await servicePrisma.$connect()

      await first.query('BEGIN')
      await first.query('SELECT "id" FROM "products" WHERE "id" = $1 FOR UPDATE', ['product-a'])
      const openingFirstPid = createProcessIdSignal()
      const openingFirst = captureResult(setOpeningStock(
        request,
        'shop-a',
        'product-a',
        openingStockSchema.parse({ quantity: '1' }),
        createTransactionRunner(servicePrisma, schema, openingFirstPid.resolve),
      ))
      const openingFirstProcessId = await Promise.race([
        openingFirstPid.promise,
        openingFirst.then(() => {
          throw new Error('Opening stock completed before reaching the held product lock.')
        }),
      ])
      await waitForServiceLock(admin, openingFirstProcessId, openingFirst)

      const receiptAfterOpeningPid = createProcessIdSignal()
      const receiptAfterOpening = captureResult(receiveStock(
        request,
        'shop-a',
        'product-a',
        stockReceiptSchema.parse({ quantity: '1' }),
        createTransactionRunner(servicePrisma, schema, receiptAfterOpeningPid.resolve),
      ))
      const receiptAfterOpeningProcessId = await Promise.race([
        receiptAfterOpeningPid.promise,
        receiptAfterOpening.then(() => {
          throw new Error('Receipt completed before reaching the held product lock.')
        }),
      ])
      await waitForServiceLock(admin, receiptAfterOpeningProcessId, receiptAfterOpening)
      await first.query('COMMIT')

      const openingFirstResult = await openingFirst
      const receiptAfterOpeningResult = await receiptAfterOpening
      assertServiceSucceeded(openingFirstResult, 'Opening stock')
      assertServiceSucceeded(receiptAfterOpeningResult, 'Receipt after opening stock')
      assert.equal(openingFirstResult.value.inventory.stockInitialized, true)

      const openingFirstBalance = await servicePrisma.inventoryBalance.findUnique({
        where: { shopId_productId: { shopId: 'shop-a', productId: 'product-a' } },
      })
      assert.equal(openingFirstBalance?.quantityOnHand.toString(), '2')
      assert.equal(openingFirstBalance?.openingStockCompleted, true)
      const openingFirstMovements = await servicePrisma.stockMovement.findMany({
        where: { shopId: 'shop-a', productId: 'product-a' },
        select: { movementType: true },
      })
      assert.deepEqual(
        openingFirstMovements.map(({ movementType }) => movementType).sort(),
        ['OPENING_STOCK', 'STOCK_RECEIPT'],
      )
      assert.equal(await servicePrisma.auditLog.count({ where: { shopId: 'shop-a' } }), 2)

      await first.query('BEGIN')
      await first.query('SELECT "id" FROM "products" WHERE "id" = $1 FOR UPDATE', ['product-b'])
      const receiptFirstPid = createProcessIdSignal()
      const receiptFirst = captureResult(receiveStock(
        request,
        'shop-a',
        'product-b',
        stockReceiptSchema.parse({ quantity: '1' }),
        createTransactionRunner(servicePrisma, schema, receiptFirstPid.resolve),
      ))
      const receiptFirstProcessId = await Promise.race([
        receiptFirstPid.promise,
        receiptFirst.then(() => {
          throw new Error('Receipt completed before reaching the held product lock.')
        }),
      ])
      await waitForServiceLock(admin, receiptFirstProcessId, receiptFirst)

      const openingAfterReceiptPid = createProcessIdSignal()
      const openingAfterReceipt = captureResult(setOpeningStock(
        request,
        'shop-a',
        'product-b',
        openingStockSchema.parse({ quantity: '1' }),
        createTransactionRunner(servicePrisma, schema, openingAfterReceiptPid.resolve),
      ))
      const openingAfterReceiptProcessId = await Promise.race([
        openingAfterReceiptPid.promise,
        openingAfterReceipt.then(() => {
          throw new Error('Opening stock completed before reaching the held product lock.')
        }),
      ])
      await waitForServiceLock(admin, openingAfterReceiptProcessId, openingAfterReceipt)
      await first.query('COMMIT')

      const rejectedReceipt = await receiptFirst
      assert.ok('error' in rejectedReceipt)
      assert.ok(rejectedReceipt.error instanceof ApiError)
      assert.equal(rejectedReceipt.error.code, 'OPENING_STOCK_REQUIRED')
      const openingAfterReceiptResult = await openingAfterReceipt
      assertServiceSucceeded(openingAfterReceiptResult, 'Opening stock after rejected receipt')

      const receiptFirstBalance = await servicePrisma.inventoryBalance.findUnique({
        where: { shopId_productId: { shopId: 'shop-a', productId: 'product-b' } },
      })
      assert.equal(receiptFirstBalance?.quantityOnHand.toString(), '1')
      assert.equal(receiptFirstBalance?.openingStockCompleted, true)
      const receiptFirstMovements = await servicePrisma.stockMovement.findMany({
        where: { shopId: 'shop-a', productId: 'product-b' },
        select: { movementType: true },
      })
      assert.deepEqual(receiptFirstMovements.map(({ movementType }) => movementType), ['OPENING_STOCK'])
      assert.equal(await servicePrisma.auditLog.count({ where: { shopId: 'shop-a' } }), 3)
    } finally {
      await servicePrisma.$disconnect()
    }
  })
})

test('PostgreSQL allows exactly one of two concurrent opening-stock service calls', {
  skip: integrationTestsEnabled
    ? false
    : 'Set INVENTORY_TEST_DATABASE_URL and INVENTORY_TEST_DATABASE_CONFIRMATION for an allowlisted test database.',
}, async () => {
  await withInventorySchema(async ({ admin, first, schema }) => {
    if (!databaseUrl) throw new Error('An allowlisted inventory integration-test target is required.')
    const scopedUrl = new URL(databaseUrl)
    scopedUrl.searchParams.set('schema', schema)
    const servicePrisma = new PrismaClient({ datasources: { db: { url: scopedUrl.toString() } } })
    const request = {
      id: 'inventory-duplicate-opening-request',
      auth: { userId: 'user-a' },
      ip: '127.0.0.1',
    } as unknown as Request

    try {
      await servicePrisma.$connect()
      await admin.query('UPDATE "products" SET "tracks_expiry" = true WHERE "id" = $1', ['product-b'])

      await first.query('BEGIN')
      await first.query('SELECT "id" FROM "products" WHERE "id" = $1 FOR UPDATE', ['product-b'])
      const firstProcessId = createProcessIdSignal()
      const firstOpening = captureResult(setOpeningStock(
        request,
        'shop-a',
        'product-b',
        openingStockSchema.parse({ quantity: '1', expiryDate: '2027-01-01' }),
        createTransactionRunner(servicePrisma, schema, firstProcessId.resolve),
      ))
      const firstOpeningPid = await Promise.race([
        firstProcessId.promise,
        firstOpening.then(() => {
          throw new Error('Opening stock completed before reaching the held product lock.')
        }),
      ])
      await waitForServiceLock(admin, firstOpeningPid, firstOpening)

      const secondProcessId = createProcessIdSignal()
      const secondOpening = captureResult(setOpeningStock(
        request,
        'shop-a',
        'product-b',
        openingStockSchema.parse({ quantity: '1', expiryDate: '2027-01-01' }),
        createTransactionRunner(servicePrisma, schema, secondProcessId.resolve),
      ))
      const secondOpeningPid = await Promise.race([
        secondProcessId.promise,
        secondOpening.then(() => {
          throw new Error('Opening stock completed before reaching the held product lock.')
        }),
      ])
      await waitForServiceLock(admin, secondOpeningPid, secondOpening)
      await first.query('COMMIT')

      const results = await Promise.all([firstOpening, secondOpening])
      assert.equal(results.filter((result) => 'value' in result).length, 1)
      assert.equal(results.filter((result) => 'error' in result).length, 1)
      const conflict = results.find((result) => 'error' in result)
      assert.ok(conflict && 'error' in conflict)
      assert.ok(conflict.error instanceof ApiError)
      assert.equal(conflict.error.code, 'OPENING_STOCK_ALREADY_SET')

      const balance = await servicePrisma.inventoryBalance.findUnique({
        where: { shopId_productId: { shopId: 'shop-a', productId: 'product-b' } },
      })
      assert.equal(balance?.quantityOnHand.toString(), '1')
      assert.equal(balance?.openingStockCompleted, true)
      const movements = await servicePrisma.stockMovement.findMany({
        where: { shopId: 'shop-a', productId: 'product-b' },
        select: { movementType: true },
      })
      assert.deepEqual(movements.map(({ movementType }) => movementType), ['OPENING_STOCK'])
      assert.equal(await servicePrisma.batch.count({ where: { shopId: 'shop-a', productId: 'product-b' } }), 1)
      assert.equal(
        await servicePrisma.auditLog.count({
          where: { shopId: 'shop-a', action: 'INVENTORY_OPENING_STOCK_SET' },
        }),
        1,
      )
    } finally {
      await servicePrisma.$disconnect()
    }
  })
})

test('PostgreSQL rolls back an adjustment rejected before opening stock initialization', {
  skip: integrationTestsEnabled
    ? false
    : 'Set INVENTORY_TEST_DATABASE_URL and INVENTORY_TEST_DATABASE_CONFIRMATION for an allowlisted test database.',
}, async () => {
  await withInventorySchema(async ({ admin, schema }) => {
    if (!databaseUrl) throw new Error('An allowlisted inventory integration-test target is required.')
    const scopedUrl = new URL(databaseUrl)
    scopedUrl.searchParams.set('schema', schema)
    const servicePrisma = new PrismaClient({ datasources: { db: { url: scopedUrl.toString() } } })
    const request = {
      id: 'inventory-uninitialized-adjustment-request',
      auth: { userId: 'user-a' },
      ip: '127.0.0.1',
    } as unknown as Request

    try {
      await servicePrisma.$connect()
      await admin.query('UPDATE "products" SET "tracks_expiry" = true WHERE "id" = $1', ['product-a'])

      await assert.rejects(
        adjustStock(
          request,
          'shop-a',
          'product-a',
          stockAdjustmentSchema.parse({
            direction: 'INCREASE',
            quantity: '1',
            reason: 'Opening-stock rollback test',
            expiryDate: '2027-01-01',
          }),
          createTransactionRunner(servicePrisma, schema, () => undefined),
        ),
        (error: unknown) => error instanceof ApiError && error.code === 'OPENING_STOCK_REQUIRED',
      )

      assert.equal(
        await servicePrisma.inventoryBalance.count({ where: { shopId: 'shop-a', productId: 'product-a' } }),
        0,
      )
      assert.equal(
        await servicePrisma.stockMovement.count({ where: { shopId: 'shop-a', productId: 'product-a' } }),
        0,
      )
      assert.equal(await servicePrisma.batch.count({ where: { shopId: 'shop-a', productId: 'product-a' } }), 0)
      assert.equal(await servicePrisma.auditLog.count({ where: { shopId: 'shop-a' } }), 0)
    } finally {
      await servicePrisma.$disconnect()
    }
  })
})
