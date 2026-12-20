const expectedConfirmation = 'I CONFIRM sales-test ONLY; these tests create and drop a temporary schema.'
const allowedNeonTarget = {
  hostname: 'ep-winter-band-a1nqv2dq.ap-southeast-1.aws.neon.tech',
  database: 'neondb',
}

export function validateSalesTestDatabaseTarget(
  databaseUrl: string | undefined,
  confirmation: string | undefined,
): true {
  if (!databaseUrl || !confirmation) {
    throw new Error('Sales integration tests require SALES_TEST_DATABASE_URL and SALES_TEST_DATABASE_CONFIRMATION.')
  }
  if (confirmation !== expectedConfirmation) {
    throw new Error('SALES_TEST_DATABASE_CONFIRMATION does not match the required sales-test confirmation.')
  }

  let url: URL
  try {
    url = new URL(databaseUrl)
  } catch {
    throw new Error('SALES_TEST_DATABASE_URL must be a valid PostgreSQL URL for the dedicated Neon sales-test target.')
  }

  const allowedQueryParameters = new Set(['sslmode', 'channel_binding'])
  const queryParameters = [...url.searchParams.keys()]
  const credentialsAreValid = (value: string): boolean => {
    if (!value || /%(?![0-9A-Fa-f]{2})/.test(value)) return false
    try {
      const decoded = decodeURIComponent(value)
      return decoded.length > 0 && ![...decoded].some((character) => {
        const code = character.charCodeAt(0)
        return code <= 31 || code === 127
      })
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
    throw new Error('SALES_TEST_DATABASE_URL contains unsupported or ambiguous connection settings.')
  }

  if (
    url.hostname.toLowerCase() !== allowedNeonTarget.hostname
    || url.pathname !== `/${allowedNeonTarget.database}`
    || !['', '5432'].includes(url.port)
    || url.searchParams.getAll('sslmode').length !== 1
    || url.searchParams.get('sslmode') !== 'require'
  ) {
    throw new Error('Sales integration tests permit only the allowlisted Neon sales-test target.')
  }
  return true
}
