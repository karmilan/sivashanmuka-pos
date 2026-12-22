import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { Prisma, PrismaClient, Role } from '@prisma/client'
import type { Request } from 'express'
import { Pool, type PoolClient } from 'pg'
import { ApiError } from '../lib/errors.js'
import {
  closeCashSession,
  openCashSession,
  type CashSessionTransactionRunner,
} from './cash-sessions.js'
import {
  allocateSaleStock,
  receiveStock,
  setOpeningStock,
} from './inventory.js'
import {
  completeSale,
  type CheckoutTransactionRunner,
} from './sales.js'
import { validateSalesTestDatabaseTarget } from './sales-test-database.js'
import {
  closeCashSessionSchema,
  openCashSessionSchema,
} from '../validation/cash-sessions.js'
import {
  openingStockSchema,
  stockReceiptSchema,
} from '../validation/inventory.js'
import {
  checkoutPaymentMethods,
  checkoutRequestSchema,
} from '../validation/sales.js'

const databaseUrl = process.env.SALES_TEST_DATABASE_URL
const confirmation = process.env.SALES_TEST_DATABASE_CONFIRMATION
const testClientSchemas = new WeakMap<PrismaClient | PoolClient, string>()

type AssertionTable = 'sales' | 'sale_lines' | 'payments' | 'cash_movements' | 'shop_receipt_counters' | 'stock_movements' | 'audit_logs'

function quoteTestSchema(schema: string | undefined): string {
  if (!schema || !/^sales_it_[0-9a-f]{32}$/.test(schema)) {
    throw new Error('A generated temporary schema is required.')
  }
  return `"${schema}"`
}

function assertionTable(client: PrismaClient | PoolClient, table: AssertionTable): string {
  return `${quoteTestSchema(testClientSchemas.get(client))}."${table}"`
}

async function queryRows<T>(
  client: PrismaClient,
  sql: string,
  ...values: Array<string | number | null | string[]>
): Promise<T[]> {
  return client.$queryRawUnsafe<T[]>(sql, ...values)
}

async function countRows(
  client: PrismaClient,
  table: AssertionTable,
  shopId?: string,
): Promise<number> {
  const whereClause = shopId && table !== 'sale_lines' && table !== 'payments'
    ? ' WHERE "shop_id" = $1'
    : ''
  const rows = await queryRows<{ count: number }>(
    client,
    `SELECT COUNT(*)::int AS "count" FROM ${assertionTable(client, table)}${whereClause}`,
    ...(whereClause && shopId ? [shopId] : []),
  )
  return rows[0]?.count ?? 0
}

type SqlErrorExpectation = {
  code: string
  constraint?: string
  message?: string
}

function matchesSqlError(error: unknown, expected: SqlErrorExpectation): boolean {
  if (!(error instanceof Error) || !('code' in error) || error.code !== expected.code) return false
  if (
    expected.constraint !== undefined
    && (!('constraint' in error) || error.constraint !== expected.constraint)
  ) {
    return false
  }
  return expected.message === undefined || error.message.includes(expected.message)
}

async function assertSqlError(
  operation: Promise<unknown>,
  expected: SqlErrorExpectation,
): Promise<void> {
  await assert.rejects(operation, (error: unknown) => matchesSqlError(error, expected))
}

function containsErrorMessage(
  error: unknown,
  expected: string,
  seen = new Set<object>(),
): boolean {
  if (error instanceof Error && error.message.includes(expected)) return true
  if (typeof error !== 'object' || error === null || seen.has(error)) return false
  seen.add(error)
  return (
    ('cause' in error && containsErrorMessage(error.cause, expected, seen))
    || ('meta' in error && containsErrorMessage(error.meta, expected, seen))
    || ('database_error' in error && containsErrorMessage(error.database_error, expected, seen))
    || ('message' in error && typeof error.message === 'string' && error.message.includes(expected))
  )
}

async function inRolledBackTransaction(
  client: PoolClient,
  operation: () => Promise<void>,
): Promise<void> {
  await client.query('BEGIN')
  try {
    await operation()
  } finally {
    await client.query('ROLLBACK').catch(() => undefined)
  }
}

const integrationTestsEnabled = validateSalesTestDatabaseTarget(databaseUrl, confirmation)

const migrations = [
  ['20261112211425_phase1_initial', 'fcc396257937f45503c07e43bd3dd7a2f23114f40299eb888d1ee1d736a981cb'],
  ['20261113120000_phase2_product_catalogue', '1f83ae2da989f631d21a1020ad52accd4ecb976f3e6d4f18f8e5a0f71ee2615f'],
  ['20261203004500_phase3_inventory_foundation', '01b7cd0ee01db2a0739236c50719d7961a249061a42a59f86cba0b6b7a6f58bc'],
  ['20261203010000_inventory_ownership_constraint', 'ff75370014b8f2c1e9f24ff89adbd5d6edb2ef3fd816ea71ddc8a55bfc3693be'],
  ['20261220010000_inventory_reorder_level', '1da43a472996c685b59f20e17c2713b4a8471e358b56543d69bffc17cd39dd6b'],
  ['20261218141500_sales_cash_sessions', 'a67531903be9eea47ff9ed7a804d9f4ca79f5e4773c7113481ce85500a450803'],
  ['20261218150000_separate_sale_cashier', '4a82a3ec6e4c28df5b21e577bec290b3694e579ad400c69fdd159de65dc2c409'],
] as const

async function prepareMigrationSql(): Promise<string[]> {
  return Promise.all(migrations.map(async ([name, expectedHash], index) => {
    let sql = await readFile(new URL(`../../prisma/migrations/${name}/migration.sql`, import.meta.url), 'utf8')
    const hash = createHash('sha256').update(sql.replace(/\r\n/g, '\n')).digest('hex')
    if (hash !== expectedHash) throw new Error(`The reviewed migration ${name} has changed.`)

    if (index === 0) {
      const statement = /^CREATE SCHEMA IF NOT EXISTS "public";\r?$/gm
      if ([...sql.matchAll(statement)].length !== 1) {
        throw new Error('The reviewed public-schema statement was not found exactly once.')
      }
      sql = sql.replace(statement, '')
    }
    if (index === migrations.length - 1) {
      const prefix = /^BEGIN;\r?\n/.exec(sql)
      const suffix = /(?:^|\n)COMMIT;\r?\n?$/.exec(sql)
      if (!prefix || !suffix || suffix.index < prefix[0].length) {
        throw new Error('The reviewed final migration transaction wrapper has changed.')
      }
      sql = sql.slice(prefix[0].length, suffix.index + 1)
    }
    return sql
  }))
}

const migrationSql = await prepareMigrationSql()

const migrationTables = [
  'shops', 'users', 'memberships', 'audit_logs', 'user_sessions',
  'categories', 'products', 'product_barcodes',
  'inventory_balances', 'batches', 'stock_movements',
  'shop_receipt_counters', 'cash_sessions', 'sales', 'sale_lines', 'payments', 'cash_movements',
] as const
const ownershipTable = '_sales_test_owner'
const migrationEnums = [
  'Role', 'ProductUnit', 'StockMovementType', 'SaleStatus', 'PaymentMethod', 'CashMovementType',
] as const
const migrationFunctions = [
  'reject_stock_movement_mutation', 'guard_cash_session_write', 'guard_cash_movement_insert',
  'enforce_completed_sale', 'guard_sale_write', 'guard_sale_child_insert', 'reject_append_only_mutation',
] as const
const migrationIndexes: Record<string, readonly string[]> = {
  shops: ['shops_code_key'],
  users: ['users_email_key'],
  memberships: ['memberships_shop_id_role_idx'],
  audit_logs: ['audit_logs_shop_id_created_at_idx', 'audit_logs_actor_id_created_at_idx'],
  user_sessions: ['IDX_user_sessions_expire'],
  products: ['products_sku_key', 'products_category_id_idx'],
  product_barcodes: ['product_barcodes_barcode_key', 'product_barcodes_product_id_idx'],
  inventory_balances: ['inventory_balances_product_id_idx', 'inventory_balances_shop_id_product_id_key'],
  batches: [
    'batches_shop_id_product_id_expiry_date_idx', 'batches_product_id_idx',
    'batches_shop_id_product_id_batch_code_key', 'batches_id_shop_id_product_id_key',
  ],
  stock_movements: [
    'stock_movements_shop_id_product_id_created_at_idx', 'stock_movements_shop_id_created_at_idx',
    'stock_movements_batch_id_created_at_idx', 'stock_movements_actor_id_created_at_idx',
    'stock_movements_source_type_source_id_idx',
  ],
  cash_sessions: [
    'cash_sessions_id_shop_id_key', 'cash_sessions_id_shop_id_cashier_id_key',
    'cash_sessions_shop_id_cashier_id_closed_at_idx', 'cash_sessions_one_open_per_cashier_shop_key',
  ],
  sales: [
    'sales_id_shop_id_cash_session_id_created_by_id_key', 'sales_shop_id_receipt_number_key',
    'sales_shop_id_idempotency_key_key', 'sales_shop_id_created_at_idx',
  ],
  sale_lines: ['sale_lines_sale_id_product_id_key', 'sale_lines_product_id_idx'],
  payments: ['payments_sale_id_key', 'payments_confirmed_by_id_idx'],
  cash_movements: [
    'cash_movements_sale_id_type_key', 'cash_movements_cash_session_id_created_at_idx',
    'cash_movements_shop_id_created_at_idx', 'cash_movements_actor_id_created_at_idx',
  ],
}
const migrationChecks: Record<string, readonly string[]> = {
  products: ['products_quantity_precision_check'],
  inventory_balances: ['inventory_balances_quantity_on_hand_check', 'inventory_balances_reorder_level_nonnegative'],
  batches: ['batches_quantities_check'],
  stock_movements: ['stock_movements_qty_delta_check', 'stock_movements_adjustment_reason_check'],
  shop_receipt_counters: ['shop_receipt_counters_last_number_check'],
  cash_sessions: [
    'cash_sessions_opening_float_check', 'cash_sessions_opening_reason_check',
    'cash_sessions_closing_state_check',
  ],
  sales: [
    'sales_receipt_number_check', 'sales_idempotency_key_check', 'sales_request_hash_check',
    'sales_amounts_check', 'sales_cash_session_identity_check',
  ],
  sale_lines: ['sale_lines_values_check'],
  payments: ['payments_amount_check', 'payments_cash_values_check'],
  cash_movements: [
    'cash_movements_amount_check', 'cash_movements_sale_link_check', 'cash_movements_reason_check',
  ],
}
const migrationForeignKeys: Record<string, readonly string[]> = {
  memberships: ['memberships_user_id_fkey:users', 'memberships_shop_id_fkey:shops'],
  audit_logs: ['audit_logs_actor_id_fkey:users', 'audit_logs_shop_id_fkey:shops'],
  products: ['products_category_id_fkey:categories'],
  product_barcodes: ['product_barcodes_product_id_fkey:products'],
  inventory_balances: ['inventory_balances_shop_id_fkey:shops', 'inventory_balances_product_id_fkey:products'],
  batches: ['batches_shop_id_fkey:shops', 'batches_product_id_fkey:products'],
  stock_movements: [
    'stock_movements_shop_id_fkey:shops', 'stock_movements_product_id_fkey:products',
    'stock_movements_batch_id_fkey:batches', 'stock_movements_actor_id_fkey:users',
    'stock_movements_batch_shop_product_fkey:batches',
  ],
  shop_receipt_counters: ['shop_receipt_counters_shop_id_fkey:shops'],
  cash_sessions: [
    'cash_sessions_shop_id_fkey:shops', 'cash_sessions_cashier_id_fkey:users',
    'cash_sessions_opened_by_id_fkey:users', 'cash_sessions_closed_by_id_fkey:users',
  ],
  sales: [
    'sales_shop_id_fkey:shops', 'sales_created_by_id_fkey:users',
    'sales_cashier_id_fkey:users', 'sales_cash_session_owner_shop_fkey:cash_sessions',
  ],
  sale_lines: ['sale_lines_sale_id_fkey:sales', 'sale_lines_product_id_fkey:products'],
  payments: ['payments_sale_id_fkey:sales', 'payments_confirmed_by_id_fkey:users'],
  cash_movements: [
    'cash_movements_shop_id_fkey:shops', 'cash_movements_session_shop_fkey:cash_sessions',
    'cash_movements_sale_exact_session_actor_fkey:sales', 'cash_movements_actor_id_fkey:users',
  ],
}
const migrationTriggers = [
  'stock_movements:stock_movements_append_only:reject_stock_movement_mutation',
  'cash_sessions:cash_sessions_write_guard:guard_cash_session_write',
  'cash_movements:cash_movements_insert_guard:guard_cash_movement_insert',
  'sales:sales_require_complete_after_insert:enforce_completed_sale',
  'sales:sales_require_complete_after_update:enforce_completed_sale',
  'sales:sales_write_guard:guard_sale_write',
  'sale_lines:sale_lines_insert_guard:guard_sale_child_insert',
  'payments:payments_insert_guard:guard_sale_child_insert',
  'sale_lines:sale_lines_append_only:reject_append_only_mutation',
  'payments:payments_append_only:reject_append_only_mutation',
  'cash_movements:cash_movements_append_only:reject_append_only_mutation',
] as const

function assertManifest(label: string, actual: string[], expected: readonly string[]): void {
  assert.deepStrictEqual([...actual].sort(), [...expected].sort(), `Unexpected ${label} in the temporary schema.`)
}

function hasExpectedFunctionPath(config: string[] | null, schema: string): boolean {
  return config?.length === 1
    && config[0]?.replaceAll('"', '') === `search_path=pg_catalog, ${schema}, pg_temp`
}

function expectedNotNullColumns(): string[] {
  const tables: string[] = []
  const columns = [`${ownershipTable}:token`]
  for (const sql of migrationSql) {
    for (const table of sql.matchAll(/^CREATE TABLE "([^"]+)" \(\r?\n([\s\S]*?)^\);/gm)) {
      const [, name, body] = table
      if (!name || !body) throw new Error('Could not inspect a reviewed migration table.')
      tables.push(name)
      for (const column of body.matchAll(/^ {4}"([^"]+)"[^\r\n]*\bNOT NULL\b/gm)) {
        if (!column[1]) throw new Error('Could not inspect a reviewed migration column.')
        columns.push(`${name}:${column[1]}`)
      }
    }
  }
  assertManifest('migration table declarations', tables, migrationTables)
  return columns
}

async function configureMigrationFunctions(admin: PoolClient, schema: string): Promise<void> {
  for (const name of migrationFunctions) {
    await admin.query(
      `ALTER FUNCTION ${quoteTestSchema(schema)}."${name}"() SET search_path TO pg_catalog, ${quoteTestSchema(schema)}, pg_temp`,
    )
  }
}

async function verifyMigrationNamespace(admin: PoolClient, schema: string, token: string): Promise<void> {
  const namespace = await admin.query<{ owned: boolean }>(
    `SELECT n.nspowner = (SELECT oid FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER) AS owned
       FROM pg_catalog.pg_namespace AS n WHERE n.nspname = $1`,
    [schema],
  )
  if (namespace.rows.length !== 1 || !namespace.rows[0]?.owned) {
    throw new Error('The temporary schema is not owned by the test database role.')
  }
  const marker = await admin.query<{ valid: boolean }>(
    `SELECT pg_catalog.count(*) = 1 AND COALESCE(pg_catalog.bool_and(token = $1::pg_catalog.uuid), false) AS valid
       FROM ${quoteTestSchema(schema)}."${ownershipTable}"`,
    [token],
  )
  if (!marker.rows[0]?.valid) throw new Error('The temporary schema ownership marker does not match.')

  const tables = [...migrationTables, ownershipTable]
  const expectedIndexes = [
    ...migrationTables.map((table) => `${table}:${table}_pkey`),
    ...Object.entries(migrationIndexes).flatMap(([table, names]) => names.map((name) => `${table}:${name}`)),
  ]
  const relations = await admin.query<{ name: string; kind: string }>(
    `SELECT c.relname AS name, c.relkind AS kind
       FROM pg_catalog.pg_class AS c
       JOIN pg_catalog.pg_namespace AS n ON n.oid = c.relnamespace
      WHERE n.nspname = $1`,
    [schema],
  )
  assertManifest(
    'relations',
    relations.rows.map((row) => `${row.kind}:${row.name}`),
    [
      ...tables.map((table) => `r:${table}`),
      ...expectedIndexes.map((entry) => `i:${entry.slice(entry.indexOf(':') + 1)}`),
    ],
  )
  const indexes = await admin.query<{ name: string; table_name: string; table_schema: string }>(
    `SELECT i.relname AS name, t.relname AS table_name, tn.nspname AS table_schema
       FROM pg_catalog.pg_index AS x
       JOIN pg_catalog.pg_class AS i ON i.oid = x.indexrelid
       JOIN pg_catalog.pg_namespace AS n ON n.oid = i.relnamespace
       JOIN pg_catalog.pg_class AS t ON t.oid = x.indrelid
       JOIN pg_catalog.pg_namespace AS tn ON tn.oid = t.relnamespace
      WHERE n.nspname = $1`,
    [schema],
  )
  if (indexes.rows.some((row) => row.table_schema !== schema)) {
    throw new Error('A temporary-schema index belongs to a table in another schema.')
  }
  assertManifest('indexes', indexes.rows.map((row) => `${row.table_name}:${row.name}`), expectedIndexes)

  const types = await admin.query<{ description: string }>(
    `SELECT CASE
         WHEN t.typtype = 'e' THEN 'enum:' || t.typname
         WHEN t.typtype = 'c' AND r.relname = t.typname AND r.relnamespace = n.oid
           THEN 'row:' || t.typname
         WHEN element.oid IS NOT NULL AND element.typnamespace = n.oid
           THEN 'array:' || element.typname
         ELSE 'unexpected:' || t.typname
       END AS description
       FROM pg_catalog.pg_type AS t
       JOIN pg_catalog.pg_namespace AS n ON n.oid = t.typnamespace
       LEFT JOIN pg_catalog.pg_class AS r ON r.oid = t.typrelid
       LEFT JOIN pg_catalog.pg_type AS element ON element.oid = t.typelem AND element.typarray = t.oid
      WHERE n.nspname = $1`,
    [schema],
  )
  assertManifest('types', types.rows.map((row) => row.description), [
    ...migrationEnums.map((name) => `enum:${name}`),
    ...tables.map((name) => `row:${name}`),
    ...[...tables, ...migrationEnums].map((name) => `array:${name}`),
  ])

  const notNullColumns = expectedNotNullColumns()
  const attributes = await admin.query<{ table_name: string; column_name: string }>(
    `SELECT t.relname AS table_name, a.attname AS column_name
       FROM pg_catalog.pg_attribute AS a
       JOIN pg_catalog.pg_class AS t ON t.oid = a.attrelid
       JOIN pg_catalog.pg_namespace AS n ON n.oid = t.relnamespace
      WHERE n.nspname = $1 AND t.relkind = 'r'
        AND a.attnum > 0 AND NOT a.attisdropped AND a.attnotnull`,
    [schema],
  )
  assertManifest(
    'not-null columns',
    attributes.rows.map((row) => `${row.table_name}:${row.column_name}`),
    notNullColumns,
  )
  const constraints = await admin.query<{
    name: string; kind: string; table_name: string | null; table_schema: string | null
    referenced_table: string | null; referenced_schema: string | null
    index_schema: string | null; column_name: string | null
  }>(
    `SELECT c.conname AS name, c.contype AS kind, t.relname AS table_name, tn.nspname AS table_schema,
            rt.relname AS referenced_table, rn.nspname AS referenced_schema, inamespace.nspname AS index_schema,
            a.attname AS column_name
       FROM pg_catalog.pg_constraint AS c
       JOIN pg_catalog.pg_namespace AS n ON n.oid = c.connamespace
       LEFT JOIN pg_catalog.pg_class AS t ON t.oid = c.conrelid
       LEFT JOIN pg_catalog.pg_namespace AS tn ON tn.oid = t.relnamespace
       LEFT JOIN pg_catalog.pg_class AS rt ON rt.oid = c.confrelid
       LEFT JOIN pg_catalog.pg_namespace AS rn ON rn.oid = rt.relnamespace
       LEFT JOIN pg_catalog.pg_class AS i ON i.oid = c.conindid
       LEFT JOIN pg_catalog.pg_namespace AS inamespace ON inamespace.oid = i.relnamespace
       LEFT JOIN pg_catalog.pg_attribute AS a
              ON a.attrelid = c.conrelid AND a.attnum = c.conkey[1]
             AND pg_catalog.array_length(c.conkey, 1) = 1 AND a.attnotnull
      WHERE n.nspname = $1`,
    [schema],
  )
  if (constraints.rows.some((row) =>
    row.table_schema !== schema
    || (row.kind === 'f' && row.referenced_schema !== schema)
    || (['p', 'f'].includes(row.kind) && row.index_schema !== schema),
  )) {
    throw new Error('A temporary-schema constraint references an object in another schema.')
  }
  const expectedConstraints = [
    ...migrationTables.map((table) => `${table}:${table}_pkey:p:`),
    ...Object.entries(migrationChecks).flatMap(([table, names]) => names.map((name) => `${table}:${name}:c:`)),
    ...Object.entries(migrationForeignKeys).flatMap(([table, entries]) => entries.map((entry) => {
      const [name, target] = entry.split(':')
      return `${table}:${name}:f:${target}`
    })),
    'sales:sales_require_complete_after_insert:t:',
    'sales:sales_require_complete_after_update:t:',
  ]
  assertManifest(
    'constraints',
    constraints.rows.filter((row) => row.kind !== 'n')
      .map((row) => `${row.table_name}:${row.name}:${row.kind}:${row.referenced_table ?? ''}`),
    expectedConstraints,
  )
  const version = await admin.query<{ number: number }>(
    `SELECT pg_catalog.current_setting('server_version_num')::integer AS number`,
  )
  if (version.rows.length !== 1 || !version.rows[0]) {
    throw new Error('Could not determine the PostgreSQL catalog version.')
  }
  assertManifest(
    'not-null constraints',
    constraints.rows.filter((row) => row.kind === 'n')
      .map((row) => `${row.table_name}:${row.column_name}`),
    version.rows[0].number >= 180000 ? notNullColumns : [],
  )

  const functions = await admin.query<{
    name: string; is_trigger: boolean; config: string[] | null
  }>(
    `SELECT p.proname AS name,
            p.prokind = 'f' AND p.pronargs = 0 AND p.prorettype = 'pg_catalog.trigger'::pg_catalog.regtype AS is_trigger,
            p.proconfig AS config
       FROM pg_catalog.pg_proc AS p
       JOIN pg_catalog.pg_namespace AS n ON n.oid = p.pronamespace
      WHERE n.nspname = $1`,
    [schema],
  )
  assertManifest('functions', functions.rows.map((row) => row.name), migrationFunctions)
  if (functions.rows.some((row) => !row.is_trigger || !hasExpectedFunctionPath(row.config, schema))) {
    throw new Error('A temporary-schema trigger function has an unexpected signature or search path.')
  }

  const triggers = await admin.query<{
    name: string; table_name: string; function_name: string; function_schema: string
    internal: boolean; constraint_name: string | null; constraint_kind: string | null
    constraint_schema: string | null; constraint_table: string | null
    referenced_table: string | null; referenced_schema: string | null
  }>(
    `SELECT tr.tgname AS name, t.relname AS table_name, p.proname AS function_name,
            pn.nspname AS function_schema, tr.tgisinternal AS internal,
            c.conname AS constraint_name, c.contype AS constraint_kind, cn.nspname AS constraint_schema,
            ct.relname AS constraint_table, rt.relname AS referenced_table, rn.nspname AS referenced_schema
       FROM pg_catalog.pg_trigger AS tr
       JOIN pg_catalog.pg_class AS t ON t.oid = tr.tgrelid
       JOIN pg_catalog.pg_namespace AS n ON n.oid = t.relnamespace
       JOIN pg_catalog.pg_proc AS p ON p.oid = tr.tgfoid
       JOIN pg_catalog.pg_namespace AS pn ON pn.oid = p.pronamespace
       LEFT JOIN pg_catalog.pg_constraint AS c ON c.oid = tr.tgconstraint
       LEFT JOIN pg_catalog.pg_namespace AS cn ON cn.oid = c.connamespace
       LEFT JOIN pg_catalog.pg_class AS ct ON ct.oid = c.conrelid
       LEFT JOIN pg_catalog.pg_class AS rt ON rt.oid = c.confrelid
       LEFT JOIN pg_catalog.pg_namespace AS rn ON rn.oid = rt.relnamespace
      WHERE n.nspname = $1`,
    [schema],
  )
  const userTriggers = triggers.rows.filter((row) => !row.internal)
  if (userTriggers.some((row) => row.function_schema !== schema)) {
    throw new Error('A temporary-schema trigger calls a function in another schema.')
  }
  assertManifest(
    'triggers',
    userTriggers.map((row) => `${row.table_name}:${row.name}:${row.function_name}`),
    migrationTriggers,
  )
  const internalTriggers = triggers.rows.filter((row) => row.internal)
  if (internalTriggers.some((row) =>
    row.constraint_kind !== 'f' || row.function_schema !== 'pg_catalog'
    || row.constraint_schema !== schema || row.referenced_schema !== schema
    || (row.table_name !== row.constraint_table && row.table_name !== row.referenced_table),
  )) {
    throw new Error('An unexpected internal trigger exists in the temporary schema.')
  }
  const foreignKeyBindings = Object.entries(migrationForeignKeys).flatMap(([table, entries]) =>
    entries.map((entry) => `${table}:${entry}`),
  )
  assertManifest(
    'foreign-key triggers',
    internalTriggers.map((row) => `${row.constraint_table}:${row.constraint_name}:${row.referenced_table}`),
    foreignKeyBindings.flatMap((binding) => [binding, binding, binding, binding]),
  )
}

async function verifyTestTrigger(
  admin: PoolClient,
  schema: string,
  table: string,
  name: string,
): Promise<void> {
  const result = await admin.query<{
    function_name: string; function_schema: string; is_trigger: boolean; config: string[] | null
  }>(
    `SELECT p.proname AS function_name, pn.nspname AS function_schema,
            p.prokind = 'f' AND p.pronargs = 0 AND p.prorettype = 'pg_catalog.trigger'::pg_catalog.regtype AS is_trigger,
            p.proconfig AS config
       FROM pg_catalog.pg_trigger AS tr
       JOIN pg_catalog.pg_class AS t ON t.oid = tr.tgrelid
       JOIN pg_catalog.pg_namespace AS n ON n.oid = t.relnamespace
       JOIN pg_catalog.pg_proc AS p ON p.oid = tr.tgfoid
       JOIN pg_catalog.pg_namespace AS pn ON pn.oid = p.pronamespace
      WHERE n.nspname = $1 AND t.relname = $2 AND tr.tgname = $3 AND NOT tr.tgisinternal`,
    [schema, table, name],
  )
  const row = result.rows[0]
  if (
    result.rows.length !== 1 || !row || row.function_name !== name || row.function_schema !== schema
    || !row.is_trigger || !hasExpectedFunctionPath(row.config, schema)
  ) {
    throw new Error('The test trigger does not use its temporary-schema function and search path.')
  }
}

type TestTransactionRunner = <T>(
  operation: (transaction: Prisma.TransactionClient) => Promise<T>,
  isolationLevel?: Prisma.TransactionIsolationLevel,
) => Promise<T>

type Deferred<T> = {
  promise: Promise<T>
  resolve: (value: T) => void
}

type TestUser = {
  id: string
  role: Role
}

type TestShop = {
  id: string
}

type TestProduct = {
  id: string
}

type TestCashMovement = {
  id: string
  saleId: string
  type: string
  amount: string
  actorId: string
  cashSessionId: string
  shopId: string
}

type TestPaymentMethod = 'CARD' | 'BANK_TRANSFER' | 'QR'

type SalesFixtures = {
  shop: TestShop
  otherShop: TestShop
  owner: TestUser
  manager: TestUser
  cashier: TestUser
  otherCashier: TestUser
}

type SalesTestContext = {
  schema: string
  admin: PoolClient
  observer: PoolClient
  prisma: PrismaClient
  newPrismaClient: () => PrismaClient
  runner: {
    checkout: CheckoutTransactionRunner
    cashSessions: CashSessionTransactionRunner
    inventory: TestTransactionRunner
  }
}

type CapturedResult<T> = { value: T } | { error: unknown }

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise
  })
  return { promise, resolve }
}

function captureResult<T>(operation: Promise<T>): Promise<CapturedResult<T>> {
  return operation.then(
    (value) => ({ value }),
    (error: unknown) => ({ error }),
  )
}

function makeRequest(shopId: string, user: TestUser): Request {
  return {
    auth: { userId: user.id, memberships: [{ shopId, role: user.role }] },
    shopMembership: { shopId, role: user.role },
    id: randomUUID(),
    ip: '127.0.0.1',
  } as unknown as Request
}

function makeCheckoutInput(
  productId: string,
  payment: unknown,
  idempotencyKey = randomUUID(),
  quantity = '1',
) {
  return checkoutRequestSchema.parse({
    lines: [{ productId, quantity }],
    payment,
    idempotencyKey,
  })
}

function createRunners(
  client: PrismaClient,
  schema: string,
  onProcessId?: (processId: number) => void,
): SalesTestContext['runner'] {
  const run: TestTransactionRunner = (operation, isolationLevel) =>
    client.$transaction(async (transaction) => {
      await transaction.$queryRaw`SELECT set_config('search_path', ${schema}, true)`
      const rows = await transaction.$queryRaw<Array<{ pid: number }>>`
        SELECT pg_backend_pid() AS pid
      `
      const processId = rows[0]?.pid
      if (processId === undefined) throw new Error('Could not identify the checkout transaction connection.')
      onProcessId?.(processId)
      return operation(transaction)
    }, {
      ...(isolationLevel && { isolationLevel }),
      maxWait: 15_000,
      timeout: 60_000,
    })

  const checkout: CheckoutTransactionRunner = (operation, options) =>
    run(operation, options.isolationLevel)
  const cashSessions: CashSessionTransactionRunner = (operation, options) =>
    run(operation, options.isolationLevel)
  const inventory: TestTransactionRunner = (operation) => run(operation)
  return { checkout, cashSessions, inventory }
}

async function waitForLock(
  observer: PoolClient,
  processId: number,
  expectedQueryFragment?: string,
): Promise<void> {
  const deadline = Date.now() + 10_000
  let lastActivity: {
    state: string | null
    wait_event_type: string | null
    wait_event: string | null
    query: string | null
  } | undefined

  while (Date.now() < deadline) {
    const result = await observer.query<{
      state: string | null
      wait_event_type: string | null
      wait_event: string | null
      query: string | null
    }>(
      'SELECT state, wait_event_type, wait_event, query FROM pg_stat_activity WHERE pid = $1',
      [processId],
    )
    lastActivity = result.rows[0]
    if (
      lastActivity?.wait_event_type === 'Lock'
      && (!expectedQueryFragment || lastActivity.query?.includes(expectedQueryFragment))
    ) {
      return
    }
    await new Promise((resolve) => setTimeout(resolve, 10))
  }

  throw new Error(
    `The competing checkout did not wait for the expected PostgreSQL lock (state=${lastActivity?.state ?? 'unknown'}, wait=${lastActivity?.wait_event_type ?? 'none'}/${lastActivity?.wait_event ?? 'none'}).`,
  )
}

async function waitForSignal<T>(
  signal: Promise<T>,
  operation: Promise<unknown>,
  message: string,
): Promise<T> {
  let timeout: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      signal,
      operation.then(() => {
        throw new Error(message)
      }),
      new Promise<T>((_resolve, reject) => {
        timeout = setTimeout(() => reject(new Error(message)), 10_000)
      }),
    ])
  } finally {
    if (timeout) clearTimeout(timeout)
  }
}

async function withSalesSchema(
  operation: (context: SalesTestContext) => Promise<void>,
): Promise<void> {
  if (!integrationTestsEnabled || !databaseUrl) {
    throw new Error('An allowlisted dedicated Neon sales-test database is required.')
  }

  const pool = new Pool({ connectionString: databaseUrl, max: 4 })
  const schema = `sales_it_${randomUUID().replaceAll('-', '')}`
  const scopedUrl = new URL(databaseUrl)
  scopedUrl.searchParams.set('schema', schema)
  const prismaClients: PrismaClient[] = []
  let admin: PoolClient | undefined
  let observer: PoolClient | undefined
  let schemaCreationAttempted = false
  let discardAdmin = false
  let operationFailed = false
  let operationError: unknown
  let cleanupError: unknown

  try {
    admin = await pool.connect()
    testClientSchemas.set(admin, schema)
    const token = randomUUID()
    let setupTransactionStarted = false
    let commitSent = false
    try {
      await admin.query('BEGIN')
      setupTransactionStarted = true
      schemaCreationAttempted = true
      await admin.query(`CREATE SCHEMA ${quoteTestSchema(schema)}`)
      await admin.query(`SET LOCAL search_path TO ${quoteTestSchema(schema)}, pg_catalog, pg_temp`)
      const path = await admin.query<{ current_schema: string | null; search_path: string[] }>(
        'SELECT pg_catalog.current_schema() AS current_schema, pg_catalog.current_schemas(true)::pg_catalog.text[] AS search_path',
      )
      if (
        path.rows[0]?.current_schema !== schema
        || path.rows[0].search_path[0] !== schema
        || path.rows[0].search_path.some((entry) =>
          entry !== schema && entry !== 'pg_catalog' && !/^pg_temp_[0-9]+$/.test(entry),
        )
      ) {
        throw new Error('The migration connection did not select the temporary schema.')
      }
      await admin.query(`CREATE TABLE ${quoteTestSchema(schema)}."${ownershipTable}" (token pg_catalog.uuid NOT NULL)`)
      await admin.query(`INSERT INTO ${quoteTestSchema(schema)}."${ownershipTable}" (token) VALUES ($1)`, [token])
      for (const sql of migrationSql) await admin.query(sql)
      await configureMigrationFunctions(admin, schema)
      await verifyMigrationNamespace(admin, schema, token)
      commitSent = true
      await admin.query('COMMIT')
      setupTransactionStarted = false
    } catch (error) {
      if (commitSent) {
        discardAdmin = true
        throw new Error(`The setup commit outcome for temporary schema ${schema} is unknown.`, { cause: error })
      }
      if (setupTransactionStarted) {
        try {
          await admin.query('ROLLBACK')
        } catch (rollbackError) {
          discardAdmin = true
          throw new AggregateError(
            [error, rollbackError],
            `Setup rollback failed; temporary schema ${schema} may still exist.`,
            { cause: error },
          )
        }
      }
      throw error
    }
    await admin.query(`SET search_path TO ${quoteTestSchema(schema)}`)

    observer = await pool.connect()
    await observer.query(`SET search_path TO ${quoteTestSchema(schema)}`)

    const newPrismaClient = () => {
      const client = new PrismaClient({
        datasources: { db: { url: scopedUrl.toString() } },
      })
      testClientSchemas.set(client, schema)
      prismaClients.push(client)
      return client
    }
    const prisma = newPrismaClient()
    await prisma.$connect()
    await operation({
      schema,
      admin,
      observer,
      prisma,
      newPrismaClient,
      runner: createRunners(prisma, schema),
    })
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

    for (const client of prismaClients) {
      await attempt(() => client.$disconnect())
    }
    try {
      observer?.release()
    } catch (error) {
      cleanupErrors.push(error)
    }
    if (admin) {
      try {
        admin.release(discardAdmin)
      } catch (error) {
        cleanupErrors.push(error)
      }
    }
    await attempt(() => pool.end())

    if (schemaCreationAttempted) {
      cleanupErrors.push(new Error(`Automatic deletion was skipped; temporary schema ${schema} may still exist.`))
    }
    if (cleanupErrors.length > 0) {
      cleanupError = new AggregateError(
        cleanupErrors,
        schemaCreationAttempted
          ? `Checkout integration-test cleanup failed; temporary schema ${schema} may still exist.`
          : 'Checkout integration-test cleanup failed.',
      )
    }
  }

  if (cleanupError) {
    if (operationFailed) {
      throw new AggregateError(
        [operationError, cleanupError],
        schemaCreationAttempted
          ? `Checkout integration test and cleanup failed; temporary schema ${schema} may still exist.`
          : 'Checkout integration test and temporary-schema cleanup failed.',
        { cause: operationError },
      )
    }
    throw cleanupError
  }
  if (operationFailed) throw operationError
}

async function createFixtures(prisma: PrismaClient): Promise<SalesFixtures> {
  const suffix = randomUUID()
  const shop = await prisma.shop.create({
    data: { code: `IT-${suffix}-A`, name: 'Checkout test shop A' },
    select: { id: true },
  })
  const otherShop = await prisma.shop.create({
    data: { code: `IT-${suffix}-B`, name: 'Checkout test shop B' },
    select: { id: true },
  })

  const createUser = async (label: string, role: Role): Promise<TestUser> => {
    const user = await prisma.user.create({
      data: {
        email: `${suffix}-${label}@example.invalid`,
        name: `Checkout ${label}`,
        passwordHash: 'test-only-not-a-real-password-hash',
      },
      select: { id: true },
    })
    return { id: user.id, role }
  }

  const owner = await createUser('owner', Role.OWNER)
  const manager = await createUser('manager', Role.MANAGER)
  const cashier = await createUser('cashier', Role.CASHIER)
  const otherCashier = await createUser('other-cashier', Role.CASHIER)
  for (const [user, shopId, role] of [
    [owner, shop.id, Role.OWNER],
    [owner, otherShop.id, Role.OWNER],
    [manager, shop.id, Role.MANAGER],
    [manager, otherShop.id, Role.MANAGER],
    [cashier, shop.id, Role.CASHIER],
    [otherCashier, shop.id, Role.CASHIER],
  ] as const) {
    await prisma.membership.create({
      data: { userId: user.id, shopId, role },
    })
  }

  return { shop, otherShop, owner, manager, cashier, otherCashier }
}

async function createProduct(
  prisma: PrismaClient,
  options: {
    tracksExpiry?: boolean
    price?: string
    quantityPrecision?: number
    label?: string
  } = {},
): Promise<TestProduct> {
  const suffix = randomUUID()
  const product = await prisma.product.create({
    data: {
      sku: `IT-${suffix}`,
      name: options.label ?? `Checkout test product ${suffix}`,
      baseUnit: 'PIECE',
      isWeighted: false,
      quantityPrecision: options.quantityPrecision ?? 3,
      defaultSellingPrice: new Prisma.Decimal(options.price ?? '3.33'),
      active: true,
      tracksExpiry: options.tracksExpiry ?? false,
    },
    select: { id: true },
  })
  return { id: product.id }
}

function requestFor(shopId: string, user: TestUser): Request {
  return makeRequest(shopId, user)
}

async function seedOpeningStock(
  context: SalesTestContext,
  product: TestProduct,
  request: Request,
  quantity: string,
  expiryDate?: string,
): Promise<void> {
  const shopId = request.shopMembership?.shopId
  if (!shopId) throw new Error('Opening-stock fixture requires a shop membership.')
  await setOpeningStock(
    request,
    shopId,
    product.id,
    openingStockSchema.parse({ quantity, ...(expiryDate && { expiryDate }) }),
    context.runner.inventory,
  )
}

async function openCashierSession(
  context: SalesTestContext,
  shopId: string,
  actor: TestUser,
  cashier: TestUser,
  openingFloat = '10.00',
) {
  const result = await openCashSession(
    requestFor(shopId, actor),
    openCashSessionSchema.parse({
      targetCashierId: cashier.id,
      openingFloat,
      ...(actor.id !== cashier.id && { reason: 'Integration test session opened for cashier.' }),
    }),
    context.runner.cashSessions,
  )
  return result.cashSession
}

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
  if (!year || !month || !day) throw new Error('Unable to determine the Sri Lanka business date.')
  return `${year}-${month}-${day}`
}

function shiftDate(value: string, days: number): string {
  const date = new Date(`${value}T00:00:00.000Z`)
  date.setUTCDate(date.getUTCDate() + days)
  return date.toISOString().slice(0, 10)
}

async function insertPendingSale(
  client: PoolClient,
  values: {
    id?: string
    shopId: string
    createdById: string
    cashierId?: string | null
    cashSessionId?: string | null
    receiptNumber: number
    idempotencyKey?: string
  },
): Promise<string> {
  const id = values.id ?? randomUUID()
  await client.query(`
    INSERT INTO ${assertionTable(client, 'sales')} (
      "id", "shop_id", "created_by_id", "cashier_id", "cash_session_id",
      "receipt_number", "idempotency_key", "request_hash", "subtotal", "total", "status"
    )
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 0, 0, 'PENDING')
  `, [
    id,
    values.shopId,
    values.createdById,
    values.cashierId ?? null,
    values.cashSessionId ?? null,
    values.receiptNumber,
    values.idempotencyKey ?? randomUUID(),
    'a'.repeat(64),
  ])
  return id
}

async function assertNoSaleState(
  prisma: PrismaClient,
  product: TestProduct,
  shopId: string,
  expectedStock: string,
  expectedAuditCount: number,
  expectedBatches: ReadonlyArray<{ id: string; remainingQty: string }> = [],
): Promise<void> {
  assert.equal(await countRows(prisma, 'sales', shopId), 0)
  assert.equal(await countRows(prisma, 'sale_lines'), 0)
  assert.equal(await countRows(prisma, 'payments'), 0)
  assert.equal(await countRows(prisma, 'cash_movements', shopId), 0)
  assert.equal(await countRows(prisma, 'shop_receipt_counters', shopId), 0)
  assert.equal(
    (await prisma.inventoryBalance.findUnique({
      where: { shopId_productId: { shopId, productId: product.id } },
    }))?.quantityOnHand.toString(),
    expectedStock,
  )
  const batches = await prisma.batch.findMany({
    where: { shopId, productId: product.id },
    orderBy: { id: 'asc' },
    select: { id: true, remainingQty: true },
  })
  assert.deepEqual(
    batches.map(({ id, remainingQty }) => ({ id, remainingQty: remainingQty.toString() })),
    [...expectedBatches].sort((left, right) => left.id.localeCompare(right.id)),
  )
  assert.equal(
    await prisma.stockMovement.count({
      where: { shopId, productId: product.id, movementType: 'SALE' },
    }),
    0,
  )
  assert.equal(await prisma.auditLog.count({ where: { shopId } }), expectedAuditCount)
}

test('PostgreSQL completes a cash sale and reconciles the session ledger', {
  skip: integrationTestsEnabled
    ? false
    : 'Set SALES_TEST_DATABASE_URL and SALES_TEST_DATABASE_CONFIRMATION to enable checkout integration tests.',
}, async () => {
  await withSalesSchema(async (context) => {
    const fixtures = await createFixtures(context.prisma)
    const product = await createProduct(context.prisma)
    const cashierRequest = requestFor(fixtures.shop.id, fixtures.cashier)
    const managerRequest = requestFor(fixtures.shop.id, fixtures.manager)
    const ownerRequest = requestFor(fixtures.shop.id, fixtures.owner)
    await seedOpeningStock(context, product, cashierRequest, '6')
    const managerSession = await openCashierSession(
      context,
      fixtures.shop.id,
      fixtures.manager,
      fixtures.cashier,
    )

    const result = await completeSale(
      managerRequest,
      makeCheckoutInput(product.id, {
        method: checkoutPaymentMethods.CASH,
        cashReceived: '5.00',
        cashSessionId: managerSession.id,
      }),
      context.runner.checkout,
    )
    const exactCashSale = await completeSale(
      managerRequest,
      makeCheckoutInput(product.id, {
        method: checkoutPaymentMethods.CASH,
        cashReceived: '3.33',
        cashSessionId: managerSession.id,
      }),
      context.runner.checkout,
    )
    const cashierSale = await completeSale(
      cashierRequest,
      makeCheckoutInput(product.id, {
        method: checkoutPaymentMethods.CASH,
        cashReceived: '3.33',
        cashSessionId: managerSession.id,
      }),
      context.runner.checkout,
    )
    const otherCashierSession = await openCashierSession(
      context,
      fixtures.shop.id,
      fixtures.manager,
      fixtures.otherCashier,
      '0.00',
    )
    const ownerSale = await completeSale(
      ownerRequest,
      makeCheckoutInput(product.id, {
        method: checkoutPaymentMethods.CASH,
        cashReceived: '3.33',
        cashSessionId: otherCashierSession.id,
      }),
      context.runner.checkout,
    )

    assert.equal(result.sale.status, 'COMPLETED')
    assert.equal(result.sale.createdById, fixtures.manager.id)
    assert.equal(result.sale.cashierId, fixtures.cashier.id)
    assert.equal(result.sale.cashSessionId, managerSession.id)
    assert.equal(result.sale.total, '3.33')
    assert.equal(result.sale.payment.paidAmount, '3.33')
    assert.equal(result.sale.payment.cashReceived, '5.00')
    assert.equal(result.sale.payment.changeGiven, '1.67')
    assert.equal(result.sale.payment.confirmedById, fixtures.manager.id)
    assert.equal(cashierSale.sale.createdById, fixtures.cashier.id)
    assert.equal(cashierSale.sale.cashierId, fixtures.cashier.id)
    assert.equal(cashierSale.sale.cashSessionId, managerSession.id)
    assert.equal(ownerSale.sale.createdById, fixtures.owner.id)
    assert.equal(ownerSale.sale.cashierId, fixtures.otherCashier.id)
    assert.equal(ownerSale.sale.cashSessionId, otherCashierSession.id)

    const movements = await queryRows<TestCashMovement>(
      context.prisma,
      `SELECT
         "id",
         "sale_id" AS "saleId",
         "type"::text AS "type",
         "amount"::text AS "amount",
         "actor_id" AS "actorId",
         "cash_session_id" AS "cashSessionId",
         "shop_id" AS "shopId"
       FROM ${assertionTable(context.prisma, 'cash_movements')}
       WHERE "sale_id" = ANY($1::text[])`,
      [result.sale.id, exactCashSale.sale.id, cashierSale.sale.id, ownerSale.sale.id],
    )
    assert.equal(movements.length, 8)
    const assertSaleLedger = (
      saleId: string,
      actorId: string,
      cashSessionId: string,
      cashReceived: string,
      changeGiven: string,
    ) => {
      const saleMovements = movements
        .filter((movement) => movement.saleId === saleId)
        .map(({ type, amount, actorId: movementActorId, cashSessionId: movementSessionId, shopId }) => ({
          type,
          amount,
          actorId: movementActorId,
          cashSessionId: movementSessionId,
          shopId,
        }))
        .sort((left, right) => left.type.localeCompare(right.type))
      assert.deepEqual(saleMovements, [
        {
          type: 'CASH_RECEIVED',
          amount: cashReceived,
          actorId,
          cashSessionId,
          shopId: fixtures.shop.id,
        },
        {
          type: 'CHANGE_RETURNED',
          amount: changeGiven,
          actorId,
          cashSessionId,
          shopId: fixtures.shop.id,
        },
      ])
    }
    assertSaleLedger(result.sale.id, fixtures.manager.id, managerSession.id, '5.00', '1.67')
    assertSaleLedger(exactCashSale.sale.id, fixtures.manager.id, managerSession.id, '3.33', '0.00')
    assertSaleLedger(cashierSale.sale.id, fixtures.cashier.id, managerSession.id, '3.33', '0.00')
    assertSaleLedger(ownerSale.sale.id, fixtures.owner.id, otherCashierSession.id, '3.33', '0.00')

    const balance = await context.prisma.inventoryBalance.findUniqueOrThrow({
      where: { shopId_productId: { shopId: fixtures.shop.id, productId: product.id } },
    })
    assert.equal(balance.quantityOnHand.toString(), '2')
    const saleMovement = await context.prisma.stockMovement.findMany({
      where: { sourceType: 'SALE', sourceId: result.sale.id },
    })
    assert.equal(saleMovement.length, 1)
    assert.equal(saleMovement[0]?.qtyDelta.toString(), '-1')
    assert.equal(saleMovement[0]?.actorId, fixtures.manager.id)

    const cashierClose = await closeCashSession(
      cashierRequest,
      managerSession.id,
      closeCashSessionSchema.parse({ countedCash: '19.99' }),
      context.runner.cashSessions,
    )
    assert.equal(cashierClose.cashSession.closingExpectedCash, '19.99')
    assert.equal(cashierClose.cashSession.closingVariance, '0.00')
    const ownerSaleSessionClose = await closeCashSession(
      managerRequest,
      otherCashierSession.id,
      closeCashSessionSchema.parse({
        countedCash: '3.33',
        reason: 'Close the session after the owner checkout.',
      }),
      context.runner.cashSessions,
    )
    assert.equal(ownerSaleSessionClose.cashSession.closingExpectedCash, '3.33')
  })
})

test('PostgreSQL rejects closed and cross-shop cash sessions', {
  skip: integrationTestsEnabled
    ? false
    : 'Set SALES_TEST_DATABASE_URL and SALES_TEST_DATABASE_CONFIRMATION to enable checkout integration tests.',
}, async () => {
  await withSalesSchema(async (context) => {
    const fixtures = await createFixtures(context.prisma)
    const product = await createProduct(context.prisma)
    const managerRequest = requestFor(fixtures.shop.id, fixtures.manager)
    await seedOpeningStock(context, product, managerRequest, '2')

    const closedSession = await openCashierSession(
      context,
      fixtures.shop.id,
      fixtures.manager,
      fixtures.cashier,
    )
    await closeCashSession(
      managerRequest,
      closedSession.id,
      closeCashSessionSchema.parse({
        countedCash: '10.00',
        reason: 'Close the session before testing checkout.',
      }),
      context.runner.cashSessions,
    )

    await context.prisma.membership.create({
      data: {
        userId: fixtures.otherCashier.id,
        shopId: fixtures.otherShop.id,
        role: Role.CASHIER,
      },
    })
    const crossShopSession = await openCashierSession(
      context,
      fixtures.otherShop.id,
      fixtures.manager,
      fixtures.otherCashier,
      '0.00',
    )
    const auditCount = await context.prisma.auditLog.count({ where: { shopId: fixtures.shop.id } })

    for (const cashSessionId of [closedSession.id, crossShopSession.id]) {
      await assert.rejects(
        completeSale(
          managerRequest,
          makeCheckoutInput(product.id, {
            method: checkoutPaymentMethods.CASH,
            cashReceived: '5.00',
            cashSessionId,
          }),
          context.runner.checkout,
        ),
        (error: unknown) => error instanceof ApiError && error.code === 'CASH_SESSION_UNAVAILABLE',
      )
    }

    await assertNoSaleState(context.prisma, product, fixtures.shop.id, '2', auditCount)
  })
})

test('PostgreSQL completes card, bank-transfer, and QR sales without cash records', {
  skip: integrationTestsEnabled
    ? false
    : 'Set SALES_TEST_DATABASE_URL and SALES_TEST_DATABASE_CONFIRMATION to enable checkout integration tests.',
}, async () => {
  await withSalesSchema(async (context) => {
    const fixtures = await createFixtures(context.prisma)
    const product = await createProduct(context.prisma, { price: '1.00', quantityPrecision: 0 })
    const request = requestFor(fixtures.shop.id, fixtures.cashier)
    await seedOpeningStock(context, product, request, '3')

    const cases: Array<{
      method: TestPaymentMethod
      actor: TestUser
      reference?: string
    }> = [
      { method: 'CARD', actor: fixtures.cashier },
      { method: 'BANK_TRANSFER', actor: fixtures.manager, reference: 'BANK-IT-01' },
      { method: 'QR', actor: fixtures.owner, reference: 'QR-IT-01' },
    ]
    for (const payment of cases) {
      const { actor, ...paymentDetails } = payment
      const result = await completeSale(
        requestFor(fixtures.shop.id, actor),
        makeCheckoutInput(product.id, { ...paymentDetails, confirmed: true }),
        context.runner.checkout,
      )
      assert.equal(result.sale.payment.method, payment.method)
      assert.equal(result.sale.payment.confirmedById, actor.id)
      assert.equal(result.sale.payment.reference, payment.reference ?? null)
      assert.equal(result.sale.cashSessionId, null)
      assert.equal(result.sale.cashierId, null)
      assert.equal(result.sale.payment.cashReceived, null)
      assert.equal(result.sale.payment.changeGiven, null)
      assert.equal(await countRows(context.prisma, 'cash_movements'), 0)
    }
    assert.equal(await countRows(context.prisma, 'sales', fixtures.shop.id), 3)
  })
})

test('PostgreSQL allocates sale stock by FEFO and rejects expired-only stock', {
  skip: integrationTestsEnabled
    ? false
    : 'Set SALES_TEST_DATABASE_URL and SALES_TEST_DATABASE_CONFIRMATION to enable checkout integration tests.',
}, async () => {
  await withSalesSchema(async (context) => {
    const fixtures = await createFixtures(context.prisma)
    const request = requestFor(fixtures.shop.id, fixtures.cashier)
    const today = colomboDate()
    const product = await createProduct(context.prisma, {
      tracksExpiry: true,
      price: '1.00',
      quantityPrecision: 0,
    })
    await seedOpeningStock(context, product, request, '2', shiftDate(today, 10))
    for (const [quantity, batchCode] of [['2', 'FEFO-A'], ['3', 'FEFO-B']] as const) {
      await receiveStock(
        request,
        fixtures.shop.id,
        product.id,
        stockReceiptSchema.parse({
          quantity,
          expiryDate: shiftDate(today, 5),
          batchCode,
        }),
        context.runner.inventory,
      )
    }
    await receiveStock(
      request,
      fixtures.shop.id,
      product.id,
      stockReceiptSchema.parse({
        quantity: '1',
        expiryDate: today,
        batchCode: 'FEFO-TODAY',
      }),
      context.runner.inventory,
    )

    const result = await completeSale(
      request,
      makeCheckoutInput(product.id, {
        method: checkoutPaymentMethods.CARD,
        confirmed: true,
      }, randomUUID(), '4'),
      context.runner.checkout,
    )
    const batches = await context.prisma.batch.findMany({
      where: { shopId: fixtures.shop.id, productId: product.id },
      orderBy: [{ expiryDate: 'asc' }, { id: 'asc' }],
    })
    assert.equal(batches.length, 4)
    assert.equal(batches[0]?.expiryDate.toISOString().slice(0, 10), today)
    assert.equal(batches[0]?.remainingQty.toString(), '0')
    assert.equal(batches[1]?.expiryDate.toISOString().slice(0, 10), shiftDate(today, 5))
    assert.equal(batches[1]?.remainingQty.toString(), '0')
    assert.equal(batches[2]?.expiryDate.toISOString().slice(0, 10), shiftDate(today, 5))
    assert.ok((batches[1]?.id ?? '') < (batches[2]?.id ?? ''))
    assert.equal(batches[2]?.remainingQty.toString(), '2')
    assert.equal(batches[3]?.expiryDate.toISOString().slice(0, 10), shiftDate(today, 10))
    assert.equal(batches[3]?.remainingQty.toString(), '2')

    const movements = await context.prisma.stockMovement.findMany({
      where: { sourceType: 'SALE', sourceId: result.sale.id },
    })
    assert.equal(movements.length, 3)
    assert.ok(movements.every((movement) => movement.movementType === 'SALE' && movement.qtyDelta.isNegative()))
    assert.deepEqual(
      movements.map((movement) => movement.qtyDelta.abs().toString()).sort(),
      ['1', '1', '2'],
    )
    const balance = await context.prisma.inventoryBalance.findUniqueOrThrow({
      where: { shopId_productId: { shopId: fixtures.shop.id, productId: product.id } },
    })
    assert.equal(balance.quantityOnHand.toString(), '4')

    const expiredProduct = await createProduct(context.prisma, {
      tracksExpiry: true,
      price: '1.00',
      quantityPrecision: 0,
    })
    await seedOpeningStock(
      context,
      expiredProduct,
      request,
      '2',
      shiftDate(today, -1),
    )
    const expiredBatch = await context.prisma.batch.findFirstOrThrow({
      where: { shopId: fixtures.shop.id, productId: expiredProduct.id },
    })
    const auditCount = await context.prisma.auditLog.count({ where: { shopId: fixtures.shop.id } })
    const salesBeforeExpiredAttempt = await countRows(context.prisma, 'sales', fixtures.shop.id)
    assert.equal(salesBeforeExpiredAttempt, 1)
    await assert.rejects(
      completeSale(
        request,
        makeCheckoutInput(expiredProduct.id, {
          method: checkoutPaymentMethods.BANK_TRANSFER,
          confirmed: true,
        }),
        context.runner.checkout,
      ),
      (error: unknown) => error instanceof ApiError && error.code === 'INSUFFICIENT_SALEABLE_STOCK',
    )
    assert.equal(
      await countRows(context.prisma, 'sales', fixtures.shop.id),
      salesBeforeExpiredAttempt,
    )
    assert.equal(
      (await context.prisma.inventoryBalance.findUniqueOrThrow({
        where: { shopId_productId: { shopId: fixtures.shop.id, productId: expiredProduct.id } },
      })).quantityOnHand.toString(),
      '2',
    )
    assert.equal(
      (await context.prisma.batch.findUniqueOrThrow({ where: { id: expiredBatch.id } }))
        .remainingQty.toString(),
      '2',
    )
    assert.equal(await context.prisma.auditLog.count({ where: { shopId: fixtures.shop.id } }), auditCount)
  })
})

test('PostgreSQL rolls back partial FEFO batch allocation when a later movement fails', {
  skip: integrationTestsEnabled
    ? false
    : 'Set SALES_TEST_DATABASE_URL and SALES_TEST_DATABASE_CONFIRMATION to enable checkout integration tests.',
}, async () => {
  await withSalesSchema(async (context) => {
    const fixtures = await createFixtures(context.prisma)
    const product = await createProduct(context.prisma, { tracksExpiry: true, price: '1.00' })
    const request = requestFor(fixtures.shop.id, fixtures.cashier)
    const today = colomboDate()
    await seedOpeningStock(context, product, request, '1', shiftDate(today, 3))
    await receiveStock(
      request,
      fixtures.shop.id,
      product.id,
      stockReceiptSchema.parse({
        quantity: '1',
        expiryDate: shiftDate(today, 7),
        batchCode: 'FEFO-ROLLBACK',
      }),
      context.runner.inventory,
    )
    const batches = await context.prisma.batch.findMany({
      where: { shopId: fixtures.shop.id, productId: product.id },
      orderBy: [{ expiryDate: 'asc' }, { id: 'asc' }],
    })
    assert.equal(batches.length, 2)
    const expectedBatches = batches.map(({ id, remainingQty }) => ({
      id,
      remainingQty: remainingQty.toString(),
    }))
    const auditCount = await context.prisma.auditLog.count({ where: { shopId: fixtures.shop.id } })

    await context.admin.query(`
      CREATE FUNCTION ${quoteTestSchema(context.schema)}.reject_second_test_sale_movement() RETURNS TRIGGER
      SET search_path TO pg_catalog, ${quoteTestSchema(context.schema)}, pg_temp AS $$
      BEGIN
        IF NEW."source_type" = 'SALE'
           AND NEW."movement_type" = 'SALE'
           AND EXISTS (
             SELECT 1 FROM ${assertionTable(context.admin, 'stock_movements')}
              WHERE "source_type" = NEW."source_type"
                AND "source_id" = NEW."source_id"
                AND "movement_type" = NEW."movement_type"
           ) THEN
          RAISE EXCEPTION 'injected second FEFO stock movement failure';
        END IF;
        RETURN NEW;
      END;
      $$ LANGUAGE plpgsql;
      CREATE TRIGGER reject_second_test_sale_movement
        BEFORE INSERT ON ${assertionTable(context.admin, 'stock_movements')}
        FOR EACH ROW EXECUTE FUNCTION ${quoteTestSchema(context.schema)}.reject_second_test_sale_movement();
    `)
    await verifyTestTrigger(context.admin, context.schema, 'stock_movements', 'reject_second_test_sale_movement')

    await assert.rejects(
      completeSale(
        request,
        makeCheckoutInput(product.id, {
          method: checkoutPaymentMethods.CARD,
          confirmed: true,
        }, randomUUID(), '2'),
        context.runner.checkout,
      ),
      (error: unknown) => containsErrorMessage(error, 'injected second FEFO stock movement failure'),
    )

    await assertNoSaleState(
      context.prisma,
      product,
      fixtures.shop.id,
      '2',
      auditCount,
      expectedBatches,
    )
  })
})

test('PostgreSQL rolls back pending sale and receipt allocation when stock is insufficient', {
  skip: integrationTestsEnabled
    ? false
    : 'Set SALES_TEST_DATABASE_URL and SALES_TEST_DATABASE_CONFIRMATION to enable checkout integration tests.',
}, async () => {
  await withSalesSchema(async (context) => {
    const fixtures = await createFixtures(context.prisma)
    const product = await createProduct(context.prisma)
    const request = requestFor(fixtures.shop.id, fixtures.cashier)
    await seedOpeningStock(context, product, request, '1')
    const auditCount = await context.prisma.auditLog.count({ where: { shopId: fixtures.shop.id } })

    await assert.rejects(
      completeSale(
        request,
        makeCheckoutInput(product.id, {
          method: checkoutPaymentMethods.CARD,
          confirmed: true,
        }, randomUUID(), '2'),
        context.runner.checkout,
      ),
      (error: unknown) => error instanceof ApiError && error.code === 'INSUFFICIENT_STOCK',
    )
    await assertNoSaleState(context.prisma, product, fixtures.shop.id, '1', auditCount)
  })
})

test('PostgreSQL rolls back stock and cash writes when the final audit write fails', {
  skip: integrationTestsEnabled
    ? false
    : 'Set SALES_TEST_DATABASE_URL and SALES_TEST_DATABASE_CONFIRMATION to enable checkout integration tests.',
}, async () => {
  await withSalesSchema(async (context) => {
    const fixtures = await createFixtures(context.prisma)
    const product = await createProduct(context.prisma, { tracksExpiry: true, price: '3.33' })
    const cashierRequest = requestFor(fixtures.shop.id, fixtures.cashier)
    const managerRequest = requestFor(fixtures.shop.id, fixtures.manager)
    await seedOpeningStock(
      context,
      product,
      cashierRequest,
      '2',
      shiftDate(colomboDate(), 5),
    )
    const batch = await context.prisma.batch.findFirstOrThrow({
      where: { shopId: fixtures.shop.id, productId: product.id },
    })
    const session = await openCashierSession(
      context,
      fixtures.shop.id,
      fixtures.manager,
      fixtures.cashier,
    )
    const auditCount = await context.prisma.auditLog.count({ where: { shopId: fixtures.shop.id } })

    await context.admin.query(`
      CREATE FUNCTION ${quoteTestSchema(context.schema)}.reject_test_sale_audit() RETURNS TRIGGER
      SET search_path TO pg_catalog, ${quoteTestSchema(context.schema)}, pg_temp AS $$
      BEGIN
        IF NEW."action" = 'SALE_COMPLETED' THEN
          RAISE EXCEPTION 'injected checkout audit failure';
        END IF;
        RETURN NEW;
      END;
      $$ LANGUAGE plpgsql;
      CREATE TRIGGER reject_test_sale_audit
        BEFORE INSERT ON ${assertionTable(context.admin, 'audit_logs')}
        FOR EACH ROW EXECUTE FUNCTION ${quoteTestSchema(context.schema)}.reject_test_sale_audit();
    `)
    await verifyTestTrigger(context.admin, context.schema, 'audit_logs', 'reject_test_sale_audit')

    await assert.rejects(
      completeSale(
        managerRequest,
        makeCheckoutInput(product.id, {
          method: checkoutPaymentMethods.CASH,
          cashReceived: '5.00',
          cashSessionId: session.id,
        }),
        context.runner.checkout,
      ),
      (error: unknown) => containsErrorMessage(error, 'injected checkout audit failure'),
    )

    await assertNoSaleState(
      context.prisma,
      product,
      fixtures.shop.id,
      '2',
      auditCount,
      [{ id: batch.id, remainingQty: '2' }],
    )
    assert.equal(
      (await queryRows<{ count: number }>(
        context.prisma,
        `SELECT COUNT(*)::int AS "count" FROM ${assertionTable(context.prisma, 'cash_movements')} WHERE "cash_session_id" = $1`,
        session.id,
      ))[0]?.count ?? 0,
      0,
    )
  })
})

test('PostgreSQL idempotency returns the original sale and conflicts on changed requests', {
  skip: integrationTestsEnabled
    ? false
    : 'Set SALES_TEST_DATABASE_URL and SALES_TEST_DATABASE_CONFIRMATION to enable checkout integration tests.',
}, async () => {
  await withSalesSchema(async (context) => {
    const fixtures = await createFixtures(context.prisma)
    const product = await createProduct(context.prisma)
    const request = requestFor(fixtures.shop.id, fixtures.cashier)
    await seedOpeningStock(context, product, request, '4')
    const key = randomUUID()
    const input = makeCheckoutInput(product.id, {
      method: checkoutPaymentMethods.BANK_TRANSFER,
      confirmed: true,
      reference: 'IDEMPOTENT-01',
    }, key)

    const first = await completeSale(request, input, context.runner.checkout)
    const replay = await completeSale(request, input, context.runner.checkout)
    assert.equal(replay.sale.id, first.sale.id)
    assert.equal(replay.sale.receiptNumber, first.sale.receiptNumber)
    assert.equal(await countRows(context.prisma, 'sales', fixtures.shop.id), 1)
    assert.equal(
      await context.prisma.stockMovement.count({
        where: { sourceType: 'SALE', sourceId: first.sale.id },
      }),
      1,
    )
    assert.equal(
      (await queryRows<{ lastNumber: number }>(
        context.prisma,
        `SELECT "last_number" AS "lastNumber" FROM ${assertionTable(context.prisma, 'shop_receipt_counters')} WHERE "shop_id" = $1`,
        fixtures.shop.id,
      ))[0]?.lastNumber,
      1,
    )

    await assert.rejects(
      completeSale(
        request,
        makeCheckoutInput(product.id, {
          method: checkoutPaymentMethods.BANK_TRANSFER,
          confirmed: true,
          reference: 'IDEMPOTENT-01',
        }, key, '2'),
        context.runner.checkout,
      ),
      (error: unknown) => error instanceof ApiError && error.code === 'IDEMPOTENCY_KEY_REUSED',
    )
    const originalSaleState = await queryRows<{
      status: string
      total: string
      quantity: string
    }>(
      context.prisma,
      `SELECT
         sale."status"::text AS "status",
         sale."total"::text AS "total",
         line."quantity"::text AS "quantity"
       FROM ${assertionTable(context.prisma, 'sales')} AS sale
       JOIN ${assertionTable(context.prisma, 'sale_lines')} AS line ON line."sale_id" = sale."id"
       WHERE sale."id" = $1`,
      first.sale.id,
    )
    assert.equal(originalSaleState.length, 1)
    assert.equal(originalSaleState[0]?.status, 'COMPLETED')
    assert.equal(originalSaleState[0]?.total, first.sale.total)
    assert.equal(new Prisma.Decimal(originalSaleState[0]!.quantity).toString(), '1')
    assert.equal(await countRows(context.prisma, 'sales', fixtures.shop.id), 1)
    assert.equal(await countRows(context.prisma, 'payments'), 1)
    assert.equal(
      await context.prisma.stockMovement.count({
        where: { sourceType: 'SALE', sourceId: first.sale.id },
      }),
      1,
    )
    assert.equal(
      (await context.prisma.inventoryBalance.findUniqueOrThrow({
        where: { shopId_productId: { shopId: fixtures.shop.id, productId: product.id } },
      })).quantityOnHand.toString(),
      '3',
    )
    assert.equal(
      (await queryRows<{ lastNumber: number }>(
        context.prisma,
        `SELECT "last_number" AS "lastNumber" FROM ${assertionTable(context.prisma, 'shop_receipt_counters')} WHERE "shop_id" = $1`,
        fixtures.shop.id,
      ))[0]?.lastNumber,
      1,
    )

    await assert.rejects(
      completeSale(
        request,
        makeCheckoutInput(product.id, {
          method: checkoutPaymentMethods.CARD,
          confirmed: true,
        }, key),
        context.runner.checkout,
      ),
      (error: unknown) => error instanceof ApiError && error.code === 'IDEMPOTENCY_KEY_REUSED',
    )
    await assert.rejects(
      completeSale(
        request,
        makeCheckoutInput(product.id, {
          method: checkoutPaymentMethods.BANK_TRANSFER,
          confirmed: true,
          reference: 'IDEMPOTENT-02',
        }, key),
        context.runner.checkout,
      ),
      (error: unknown) => error instanceof ApiError && error.code === 'IDEMPOTENCY_KEY_REUSED',
    )

    const firstCashSession = await openCashierSession(
      context,
      fixtures.shop.id,
      fixtures.manager,
      fixtures.cashier,
      '0.00',
    )
    const secondCashSession = await openCashierSession(
      context,
      fixtures.shop.id,
      fixtures.manager,
      fixtures.otherCashier,
      '0.00',
    )
    const cashKey = randomUUID()
    const cashInput = makeCheckoutInput(product.id, {
      method: checkoutPaymentMethods.CASH,
      cashReceived: '5.00',
      cashSessionId: firstCashSession.id,
    }, cashKey)
    await completeSale(
      requestFor(fixtures.shop.id, fixtures.manager),
      cashInput,
      context.runner.checkout,
    )
    await assert.rejects(
      completeSale(
        requestFor(fixtures.shop.id, fixtures.manager),
        makeCheckoutInput(product.id, {
          method: checkoutPaymentMethods.CASH,
          cashReceived: '5.00',
          cashSessionId: secondCashSession.id,
        }, cashKey),
        context.runner.checkout,
      ),
      (error: unknown) => error instanceof ApiError && error.code === 'IDEMPOTENCY_KEY_REUSED',
    )
    assert.equal(await countRows(context.prisma, 'sales', fixtures.shop.id), 2)
  })
})

test('PostgreSQL serializes concurrent requests with the same idempotency key', {
  skip: integrationTestsEnabled
    ? false
    : 'Set SALES_TEST_DATABASE_URL and SALES_TEST_DATABASE_CONFIRMATION to enable checkout integration tests.',
}, async () => {
  await withSalesSchema(async (context) => {
    const fixtures = await createFixtures(context.prisma)
    const product = await createProduct(context.prisma)
    const request = requestFor(fixtures.shop.id, fixtures.cashier)
    await seedOpeningStock(context, product, request, '3')

    const firstClient = context.newPrismaClient()
    const secondClient = context.newPrismaClient()
    await Promise.all([firstClient.$connect(), secondClient.$connect()])
    const firstPid = deferred<number>()
    const secondPid = deferred<number>()
    const allocatorEntered = deferred<void>()
    const releaseAllocator = deferred<void>()
    const firstRunner = createRunners(firstClient, context.schema, firstPid.resolve)
    const secondRunner = createRunners(secondClient, context.schema, secondPid.resolve)
    const input = makeCheckoutInput(product.id, {
      method: checkoutPaymentMethods.CARD,
      confirmed: true,
    }, randomUUID())
    const pausedAllocator = async (
      allocationRequest: Request,
      transaction: Prisma.TransactionClient,
      allocation: Parameters<typeof allocateSaleStock>[2],
    ) => {
      const result = await allocateSaleStock(allocationRequest, transaction, allocation)
      allocatorEntered.resolve()
      await releaseAllocator.promise
      return result
    }

    const firstOperation = captureResult(completeSale(
      request,
      input,
      firstRunner.checkout,
      pausedAllocator,
    ))
    const firstProcessId = await waitForSignal(
      firstPid.promise,
      firstOperation,
      'The first duplicate checkout did not begin its transaction.',
    )
    let secondOperation: Promise<CapturedResult<Awaited<ReturnType<typeof completeSale>>>> | undefined
    try {
      await waitForSignal(
        allocatorEntered.promise,
        firstOperation,
        'The first checkout did not reach its stock allocation barrier.',
      )
      secondOperation = captureResult(completeSale(
        request,
        input,
        secondRunner.checkout,
      ))
      const secondProcessId = await waitForSignal(
        secondPid.promise,
        secondOperation,
        'The duplicate checkout did not begin its transaction.',
      )
      assert.notEqual(secondProcessId, firstProcessId)
      await waitForLock(context.observer, secondProcessId)
    } finally {
      releaseAllocator.resolve()
    }

    const [firstResult, secondResult] = await Promise.all([
      firstOperation,
      secondOperation ?? Promise.resolve({ error: new Error('Second checkout was not started.') }),
    ])
    assert.ok('value' in firstResult, 'The first checkout should complete.')
    assert.ok('value' in secondResult, 'The duplicate should return the original sale.')
    assert.equal(secondResult.value.sale.id, firstResult.value.sale.id)
    assert.equal(await countRows(context.prisma, 'sales', fixtures.shop.id), 1)
    assert.equal(await countRows(context.prisma, 'payments'), 1)
    assert.equal(
      await context.prisma.stockMovement.count({
        where: { sourceType: 'SALE', sourceId: firstResult.value.sale.id },
      }),
      1,
    )
    assert.equal(
      (await queryRows<{ lastNumber: number }>(
        context.prisma,
        `SELECT "last_number" AS "lastNumber" FROM ${assertionTable(context.prisma, 'shop_receipt_counters')} WHERE "shop_id" = $1`,
        fixtures.shop.id,
      ))[0]?.lastNumber,
      1,
    )
  })
})

test('PostgreSQL prevents concurrent checkouts from overselling stock', {
  skip: integrationTestsEnabled
    ? false
    : 'Set SALES_TEST_DATABASE_URL and SALES_TEST_DATABASE_CONFIRMATION to enable checkout integration tests.',
}, async () => {
  await withSalesSchema(async (context) => {
    const fixtures = await createFixtures(context.prisma)
    const product = await createProduct(context.prisma)
    const request = requestFor(fixtures.shop.id, fixtures.cashier)
    await seedOpeningStock(context, product, request, '1')

    const firstClient = context.newPrismaClient()
    const secondClient = context.newPrismaClient()
    await Promise.all([firstClient.$connect(), secondClient.$connect()])
    const firstPid = deferred<number>()
    const secondPid = deferred<number>()
    const allocatorEntered = deferred<void>()
    const releaseAllocator = deferred<void>()
    const firstRunner = createRunners(firstClient, context.schema, firstPid.resolve)
    const secondRunner = createRunners(secondClient, context.schema, secondPid.resolve)
    const firstInput = makeCheckoutInput(product.id, {
      method: checkoutPaymentMethods.CARD,
      confirmed: true,
    })
    const secondInput = makeCheckoutInput(product.id, {
      method: checkoutPaymentMethods.QR,
      confirmed: true,
    })
    const pausedAllocator = async (
      allocationRequest: Request,
      transaction: Prisma.TransactionClient,
      allocation: Parameters<typeof allocateSaleStock>[2],
    ) => {
      const result = await allocateSaleStock(allocationRequest, transaction, allocation)
      allocatorEntered.resolve()
      await releaseAllocator.promise
      return result
    }

    const firstOperation = captureResult(completeSale(
      request,
      firstInput,
      firstRunner.checkout,
      pausedAllocator,
    ))
    let secondOperation: Promise<CapturedResult<Awaited<ReturnType<typeof completeSale>>>> | undefined
    try {
      await waitForSignal(
        allocatorEntered.promise,
        firstOperation,
        'The first checkout did not reach its stock allocation barrier.',
      )
      secondOperation = captureResult(completeSale(
        request,
        secondInput,
        secondRunner.checkout,
      ))
      const secondProcessId = await waitForSignal(
        secondPid.promise,
        secondOperation,
        'The competing checkout did not begin its transaction.',
      )
      await waitForLock(context.observer, secondProcessId)
    } finally {
      releaseAllocator.resolve()
    }

    const [firstResult, secondResult] = await Promise.all([
      firstOperation,
      secondOperation ?? Promise.resolve({ error: new Error('Second checkout was not started.') }),
    ])
    const outcomes = [firstResult, secondResult]
    assert.equal(outcomes.filter((result) => 'value' in result).length, 1)
    assert.equal(outcomes.filter((result) => 'error' in result).length, 1)
    const rejected = outcomes.find((result): result is { error: unknown } => 'error' in result)
    assert.ok(rejected?.error instanceof ApiError)
    assert.equal(rejected.error.code, 'INSUFFICIENT_STOCK')
    assert.equal(await countRows(context.prisma, 'sales', fixtures.shop.id), 1)
    assert.equal(await countRows(context.prisma, 'payments'), 1)
    assert.equal(
      (await context.prisma.inventoryBalance.findUniqueOrThrow({
        where: { shopId_productId: { shopId: fixtures.shop.id, productId: product.id } },
      })).quantityOnHand.toString(),
      '0',
    )
    assert.equal(
      (await queryRows<{ lastNumber: number }>(
        context.prisma,
        `SELECT "last_number" AS "lastNumber" FROM ${assertionTable(context.prisma, 'shop_receipt_counters')} WHERE "shop_id" = $1`,
        fixtures.shop.id,
      ))[0]?.lastNumber,
      1,
    )
  })
})

test('PostgreSQL allocates sequential receipts per shop under concurrent checkouts', {
  skip: integrationTestsEnabled
    ? false
    : 'Set SALES_TEST_DATABASE_URL and SALES_TEST_DATABASE_CONFIRMATION to enable checkout integration tests.',
}, async () => {
  await withSalesSchema(async (context) => {
    const fixtures = await createFixtures(context.prisma)
    const request = requestFor(fixtures.shop.id, fixtures.cashier)
    const products = await Promise.all([
      createProduct(context.prisma, { price: '1.00', quantityPrecision: 0 }),
      createProduct(context.prisma, { price: '1.00', quantityPrecision: 0 }),
    ])
    for (const product of products) {
      await seedOpeningStock(context, product, request, '1')
    }

    const firstClient = context.newPrismaClient()
    const secondClient = context.newPrismaClient()
    await Promise.all([firstClient.$connect(), secondClient.$connect()])
    const firstPid = deferred<number>()
    const secondPid = deferred<number>()
    const allocatorEntered = deferred<void>()
    const releaseAllocator = deferred<void>()
    const firstRunner = createRunners(firstClient, context.schema, firstPid.resolve)
    const secondRunner = createRunners(secondClient, context.schema, secondPid.resolve)
    const firstInput = makeCheckoutInput(products[0]!.id, {
      method: checkoutPaymentMethods.CARD,
      confirmed: true,
    })
    const secondInput = makeCheckoutInput(products[1]!.id, {
      method: checkoutPaymentMethods.CARD,
      confirmed: true,
    })
    const pausedAllocator = async (
      allocationRequest: Request,
      transaction: Prisma.TransactionClient,
      allocation: Parameters<typeof allocateSaleStock>[2],
    ) => {
      const result = await allocateSaleStock(allocationRequest, transaction, allocation)
      allocatorEntered.resolve()
      await releaseAllocator.promise
      return result
    }
    const firstOperation = captureResult(completeSale(
      request,
      firstInput,
      firstRunner.checkout,
      pausedAllocator,
    ))
    const firstProcessId = await waitForSignal(
      firstPid.promise,
      firstOperation,
      'The first receipt checkout did not begin its transaction.',
    )
    let secondOperation: Promise<CapturedResult<Awaited<ReturnType<typeof completeSale>>>> | undefined
    try {
      await waitForSignal(
        allocatorEntered.promise,
        firstOperation,
        'The first receipt checkout did not reach the allocation barrier.',
      )
      secondOperation = captureResult(completeSale(
        request,
        secondInput,
        secondRunner.checkout,
      ))
      const secondProcessId = await waitForSignal(
        secondPid.promise,
        secondOperation,
        'The second receipt checkout did not begin its transaction.',
      )
      assert.notEqual(secondProcessId, firstProcessId)
      await waitForLock(
        context.observer,
        secondProcessId,
        'INSERT INTO "shop_receipt_counters"',
      )
    } finally {
      releaseAllocator.resolve()
    }
    const [firstResult, secondResult] = await Promise.all([
      firstOperation,
      secondOperation ?? Promise.resolve({ error: new Error('Second receipt checkout was not started.') }),
    ])
    assert.ok('value' in firstResult, 'The first receipt checkout should complete.')
    assert.ok('value' in secondResult, 'The second receipt checkout should complete.')
    const results = [firstResult.value, secondResult.value]
    assert.deepEqual(
      results.map((result) => result.sale.receiptNumber).sort((left, right) => left - right),
      [1, 2],
    )
    assert.equal(
      (await queryRows<{ lastNumber: number }>(
        context.prisma,
        `SELECT "last_number" AS "lastNumber" FROM ${assertionTable(context.prisma, 'shop_receipt_counters')} WHERE "shop_id" = $1`,
        fixtures.shop.id,
      ))[0]?.lastNumber,
      2,
    )

    await context.prisma.membership.create({
      data: { userId: fixtures.cashier.id, shopId: fixtures.otherShop.id, role: Role.CASHIER },
    })
    const otherProduct = await createProduct(context.prisma, { price: '1.00', quantityPrecision: 0 })
    await seedOpeningStock(
      context,
      otherProduct,
      requestFor(fixtures.otherShop.id, fixtures.cashier),
      '1',
    )
    const otherShopSale = await completeSale(
      requestFor(fixtures.otherShop.id, fixtures.cashier),
      makeCheckoutInput(otherProduct.id, {
        method: checkoutPaymentMethods.QR,
        confirmed: true,
      }),
      context.runner.checkout,
    )
    assert.equal(otherShopSale.sale.receiptNumber, 1)
  })
})

test('PostgreSQL constraints and triggers protect sale identity and completed records', {
  skip: integrationTestsEnabled
    ? false
    : 'Set SALES_TEST_DATABASE_URL and SALES_TEST_DATABASE_CONFIRMATION to enable checkout integration tests.',
}, async () => {
  await withSalesSchema(async (context) => {
    const fixtures = await createFixtures(context.prisma)
    const product = await createProduct(context.prisma, { price: '1.00', quantityPrecision: 0 })
    const cashierRequest = requestFor(fixtures.shop.id, fixtures.cashier)
    await seedOpeningStock(context, product, cashierRequest, '2')
    const session = await openCashierSession(
      context,
      fixtures.shop.id,
      fixtures.manager,
      fixtures.cashier,
    )
    const completed = await completeSale(
      requestFor(fixtures.shop.id, fixtures.manager),
      makeCheckoutInput(product.id, {
        method: checkoutPaymentMethods.CASH,
        cashReceived: '2.00',
        cashSessionId: session.id,
      }),
      context.runner.checkout,
    )

    await assertSqlError(
      context.admin.query(
        `UPDATE ${assertionTable(context.admin, 'sales')} SET "created_at" = "created_at" + INTERVAL '1 second' WHERE "id" = $1`,
        [completed.sale.id],
      ),
      { code: 'P0001', message: 'only PENDING-to-COMPLETED sale transition is allowed' },
    )
    await assertSqlError(
      context.admin.query(`DELETE FROM ${assertionTable(context.admin, 'sales')} WHERE "id" = $1`, [completed.sale.id]),
      { code: 'P0001', message: 'sales cannot be deleted' },
    )
    const line = (await queryRows<{ id: string }>(
      context.prisma,
      `SELECT "id" FROM ${assertionTable(context.prisma, 'sale_lines')} WHERE "sale_id" = $1 LIMIT 1`,
      completed.sale.id,
    ))[0]
    assert.ok(line)
    await assertSqlError(
      context.admin.query(
        `UPDATE ${assertionTable(context.admin, 'sale_lines')} SET "product_name" = "product_name" || ' corrected' WHERE "id" = $1`,
        [line.id],
      ),
      { code: 'P0001', message: 'sale_lines records are immutable' },
    )
    await assertSqlError(
      context.admin.query(`DELETE FROM ${assertionTable(context.admin, 'sale_lines')} WHERE "id" = $1`, [line.id]),
      { code: 'P0001', message: 'sale_lines records are immutable' },
    )
    const payment = (await queryRows<{ id: string }>(
      context.prisma,
      `SELECT "id" FROM ${assertionTable(context.prisma, 'payments')} WHERE "sale_id" = $1`,
      completed.sale.id,
    ))[0]
    assert.ok(payment)
    await assertSqlError(
      context.admin.query(
        `UPDATE ${assertionTable(context.admin, 'payments')} SET "reference" = COALESCE("reference", '') || ' corrected' WHERE "id" = $1`,
        [payment.id],
      ),
      { code: 'P0001', message: 'payments records are immutable' },
    )
    await assertSqlError(
      context.admin.query(`DELETE FROM ${assertionTable(context.admin, 'payments')} WHERE "id" = $1`, [payment.id]),
      { code: 'P0001', message: 'payments records are immutable' },
    )
    const movement = (await queryRows<{ id: string }>(
      context.prisma,
      `SELECT "id" FROM ${assertionTable(context.prisma, 'cash_movements')} WHERE "sale_id" = $1 LIMIT 1`,
      completed.sale.id,
    ))[0]
    assert.ok(movement)
    await assertSqlError(
      context.admin.query(
        `UPDATE ${assertionTable(context.admin, 'cash_movements')} SET "amount" = "amount" + 1 WHERE "id" = $1`,
        [movement.id],
      ),
      { code: 'P0001', message: 'cash_movements records are immutable' },
    )
    await assertSqlError(
      context.admin.query(`DELETE FROM ${assertionTable(context.admin, 'cash_movements')} WHERE "id" = $1`, [movement.id]),
      { code: 'P0001', message: 'cash_movements records are immutable' },
    )
    const stockMovement = await context.prisma.stockMovement.findFirstOrThrow({
      where: { sourceType: 'SALE', sourceId: completed.sale.id },
    })
    await assertSqlError(
      context.admin.query(`DELETE FROM ${assertionTable(context.admin, 'stock_movements')} WHERE "id" = $1`, [stockMovement.id]),
      { code: 'P0001', message: 'stock_movements is append-only' },
    )

    await inRolledBackTransaction(context.admin, () => assertSqlError(
      insertPendingSale(context.admin, {
        shopId: fixtures.shop.id,
        createdById: fixtures.manager.id,
        cashierId: fixtures.otherCashier.id,
        cashSessionId: session.id,
        receiptNumber: 900_001,
      }),
      { code: '23503', constraint: 'sales_cash_session_owner_shop_fkey' },
    ))
    await inRolledBackTransaction(context.admin, () => assertSqlError(
      insertPendingSale(context.admin, {
        shopId: fixtures.shop.id,
        createdById: fixtures.manager.id,
        cashSessionId: session.id,
        receiptNumber: 900_005,
      }),
      { code: '23514', constraint: 'sales_cash_session_identity_check' },
    ))
    await inRolledBackTransaction(context.admin, () => assertSqlError(
      insertPendingSale(context.admin, {
        shopId: fixtures.shop.id,
        createdById: fixtures.manager.id,
        cashierId: fixtures.cashier.id,
        receiptNumber: 900_006,
      }),
      { code: '23514', constraint: 'sales_cash_session_identity_check' },
    ))

    await inRolledBackTransaction(context.admin, async () => {
      const pendingId = randomUUID()
      await insertPendingSale(context.admin, {
        id: pendingId,
        shopId: fixtures.shop.id,
        createdById: fixtures.manager.id,
        receiptNumber: 900_002,
      })
      await assertSqlError(context.admin.query('COMMIT'), {
        code: 'P0001',
        message: 'must be completed before commit',
      })
    })

    await inRolledBackTransaction(context.admin, async () => {
      await insertPendingSale(context.admin, {
        shopId: fixtures.shop.id,
        createdById: fixtures.manager.id,
        receiptNumber: 900_003,
      })
      await assertSqlError(
        insertPendingSale(context.admin, {
          shopId: fixtures.shop.id,
          createdById: fixtures.manager.id,
          receiptNumber: 900_003,
        }),
        { code: '23505', constraint: 'sales_shop_id_receipt_number_key' },
      )
    })

    await inRolledBackTransaction(context.admin, async () => {
      const firstUniqueId = randomUUID()
      await insertPendingSale(context.admin, {
        id: firstUniqueId,
        shopId: fixtures.shop.id,
        createdById: fixtures.manager.id,
        receiptNumber: 900_003,
        idempotencyKey: 'duplicate-integration-idempotency-key',
      })
      await assertSqlError(
        insertPendingSale(context.admin, {
          shopId: fixtures.shop.id,
          createdById: fixtures.manager.id,
          receiptNumber: 900_004,
          idempotencyKey: 'duplicate-integration-idempotency-key',
        }),
        { code: '23505', constraint: 'sales_shop_id_idempotency_key_key' },
      )
    })
  })
})
