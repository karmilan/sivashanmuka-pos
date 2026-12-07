import type { Prisma } from '@prisma/client'
import { ApiError } from '../lib/errors.js'

export async function lockProductForUpdate(
  transaction: Prisma.TransactionClient,
  productId: string,
): Promise<void> {
  const rows = await transaction.$queryRaw<Array<{ id: string }>>`
    SELECT "id"
    FROM "products"
    WHERE "id" = ${productId}
    FOR UPDATE
  `
  if (rows.length !== 1) {
    throw new ApiError(404, 'PRODUCT_NOT_FOUND', 'The product was not found.')
  }
}
