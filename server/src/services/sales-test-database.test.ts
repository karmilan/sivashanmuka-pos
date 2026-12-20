import assert from 'node:assert/strict'
import test from 'node:test'
import { validateSalesTestDatabaseTarget } from './sales-test-database.js'

const confirmation = 'I CONFIRM sales-test ONLY; these tests create and drop a temporary schema.'
const salesHostname = 'ep-winter-band-a1nqv2dq.ap-southeast-1.aws.neon.tech'
const inventoryHostname = 'ep-floral-breeze-a1j0oae2.ap-southeast-1.aws.neon.tech'

function testUrl(hostname = salesHostname, database = 'neondb'): string {
  const url = new URL('postgresql://example.invalid')
  url.hostname = hostname
  url.pathname = `/${database}`
  url.username = 'test'
  url.password = 'test'
  url.searchParams.set('sslmode', 'require')
  return url.toString()
}

test('sales test database guard accepts the dedicated target', () => {
  assert.equal(validateSalesTestDatabaseTarget(testUrl(), confirmation), true)
  const url = new URL(testUrl())
  url.port = '5432'
  url.searchParams.set('channel_binding', 'require')
  assert.equal(validateSalesTestDatabaseTarget(url.toString(), confirmation), true)
})

test('sales test database guard requires both dedicated settings', () => {
  for (const [url, acknowledgement] of [
    [undefined, undefined],
    [undefined, confirmation],
    [testUrl(), undefined],
    ['', confirmation],
    [testUrl(), ''],
  ] as const) {
    assert.throws(
      () => validateSalesTestDatabaseTarget(url, acknowledgement),
      /SALES_TEST_DATABASE_URL and SALES_TEST_DATABASE_CONFIRMATION/,
    )
  }
})

test('sales test database guard rejects other targets and confirmations', () => {
  for (const url of [
    testUrl(inventoryHostname),
    testUrl('app.example.invalid'),
    testUrl('unapproved.example.invalid'),
    testUrl(salesHostname, 'other_database'),
  ]) {
    assert.throws(() => validateSalesTestDatabaseTarget(url, confirmation), /allowlisted/)
  }
  assert.throws(
    () => validateSalesTestDatabaseTarget(
      testUrl(),
      'I CONFIRM inventory-test ONLY; these tests create and drop a temporary schema.',
    ),
    /SALES_TEST_DATABASE_CONFIRMATION/,
  )
})

test('sales test database guard rejects unsafe connection settings', () => {
  const invalidUrls = [
    'not-a-valid-url',
    testUrl().replace('postgresql:', 'https:'),
    `${testUrl()}&sslmode=require`,
    `${testUrl()}&schema=public`,
    `${testUrl()}#fragment`,
    testUrl().replace('sslmode=require', 'sslmode=disable'),
    testUrl().replace('sslmode=require', 'sslmode=require;other=value'),
  ]
  const wrongPort = new URL(testUrl())
  wrongPort.port = '5433'
  invalidUrls.push(wrongPort.toString())
  const noPassword = new URL(testUrl())
  noPassword.password = ''
  invalidUrls.push(noPassword.toString())
  const noUsername = new URL(testUrl())
  noUsername.username = ''
  invalidUrls.push(noUsername.toString())
  const invalidPassword = new URL(testUrl())
  invalidPassword.password = '%00'
  invalidUrls.push(invalidPassword.toString())
  const noSsl = new URL(testUrl())
  noSsl.searchParams.delete('sslmode')
  invalidUrls.push(noSsl.toString())
  for (const url of invalidUrls) {
    assert.throws(() => validateSalesTestDatabaseTarget(url, confirmation))
  }
})
