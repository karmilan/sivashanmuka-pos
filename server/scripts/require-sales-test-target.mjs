import { validateSalesTestDatabaseTarget } from '../src/services/sales-test-database.ts'

validateSalesTestDatabaseTarget(
  process.env.SALES_TEST_DATABASE_URL,
  process.env.SALES_TEST_DATABASE_CONFIRMATION,
)
