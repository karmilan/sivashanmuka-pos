import { Prisma, Role } from '@prisma/client'
import type { Request } from 'express'
import { ApiError } from '../lib/errors.js'
import { prisma } from '../lib/prisma.js'
import { colomboDate } from './inventory.js'

type ReportQuery = {
  from?: string | undefined
  to?: string | undefined
  shopId?: string | undefined
  productId?: string | undefined
  dealerId?: string | undefined
  cashierId?: string | undefined
  receipt?: string | undefined
  paymentMethod?: string | undefined
}

function dateTime(value: string, end = false) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) throw new ApiError(400, 'INVALID_DATE', 'Use dates in YYYY-MM-DD format.')
  const date = new Date(`${value}T00:00:00.000+05:30`)
  if (Number.isNaN(date.getTime())) throw new ApiError(400, 'INVALID_DATE', 'Enter a valid date.')
  if (end) date.setDate(date.getDate() + 1)
  return date
}

function range(query: ReportQuery) {
  const today = colomboDate()
  const from = query.from ?? today
  const to = query.to ?? from
  const start = dateTime(from)
  const end = dateTime(to, true)
  if (end <= start) throw new ApiError(400, 'INVALID_DATE_RANGE', 'The end date must be on or after the start date.')
  return { start, end }
}

async function access(request: Request, query: ReportQuery) {
  if (!request.auth) throw new ApiError(401, 'UNAUTHENTICATED', 'Sign in is required.')
  const memberships = await prisma.membership.findMany({
    where: { userId: request.auth.userId, shop: { active: true } },
    select: { shopId: true, role: true, shop: { select: { id: true, name: true, code: true } } },
  })
  if (memberships.length === 0) throw new ApiError(403, 'SHOP_FORBIDDEN', 'No active shop access is assigned.')
  const isOwner = memberships.some((membership) => membership.role === Role.OWNER)
  const isManager = memberships.some((membership) => membership.role === Role.MANAGER)
  let shopIds: string[]
  if (query.shopId) {
    const allowed = isOwner
      ? await prisma.shop.findMany({ where: { id: query.shopId, active: true }, select: { id: true } })
      : memberships.filter((membership) => membership.shopId === query.shopId)
    if (allowed.length === 0) throw new ApiError(403, 'SHOP_FORBIDDEN', 'You do not have access to this shop.')
    shopIds = [query.shopId]
  } else {
    shopIds = isOwner
      ? (await prisma.shop.findMany({ where: { active: true }, select: { id: true } })).map((shop) => shop.id)
      : memberships.map((membership) => membership.shopId)
  }
  return { shopIds, isOwner, isManager, memberships, userId: request.auth.userId }
}

const decimal = (values: Array<Prisma.Decimal | null | undefined>): Prisma.Decimal =>
  values.reduce<Prisma.Decimal>(
    (total, value) => total.plus(value ?? new Prisma.Decimal(0)),
    new Prisma.Decimal(0),
  )

export async function getDashboard(request: Request, query: ReportQuery) {
  const auth = await access(request, query)
  const { start, end } = range(query)
  const today = colomboDate()
  const todayStart = dateTime(today)
  const monthStart = dateTime(`${today.slice(0, 7)}-01`)
  const cashierOnly = !auth.isOwner && !auth.isManager
  const saleWhere: Prisma.SaleWhereInput = {
    shopId: { in: auth.shopIds },
    status: 'COMPLETED',
    ...(cashierOnly && { cashierId: auth.userId }),
  }
  const [sales, todaySales, monthlySales, payments, purchases, cashSessions, openSessions, inventory, batches] = await Promise.all([
    prisma.sale.findMany({ where: { ...saleWhere, createdAt: { gte: start, lt: end } }, select: { subtotal: true, total: true } }),
    prisma.sale.findMany({ where: { ...saleWhere, createdAt: { gte: todayStart } }, select: { subtotal: true, total: true } }),
    prisma.sale.findMany({ where: { ...saleWhere, createdAt: { gte: monthStart } }, select: { subtotal: true, total: true } }),
    prisma.payment.findMany({
      where: { sale: { ...saleWhere, createdAt: { gte: start, lt: end } } },
      select: { method: true, paidAmount: true },
    }),
    prisma.purchase.aggregate({
      where: { shopId: { in: auth.shopIds }, status: 'RECEIVED', purchaseDate: { gte: start, lt: end } },
      _sum: { grandTotal: true },
    }),
    prisma.cashSession.findMany({
      where: { shopId: { in: auth.shopIds }, ...(cashierOnly && { cashierId: auth.userId }), openedAt: { gte: start, lt: end } },
      select: { id: true, shopId: true, openingFloat: true, closingExpectedCash: true, closingCountedCash: true, closingVariance: true, closedAt: true, cashier: { select: { name: true } }, shop: { select: { name: true } } },
      orderBy: { openedAt: 'desc' },
    }),
    prisma.cashSession.count({ where: { shopId: { in: auth.shopIds }, ...(cashierOnly && { cashierId: auth.userId }), closedAt: null } }),
    prisma.inventoryBalance.findMany({
      where: { shopId: { in: auth.shopIds } },
      select: { quantityOnHand: true, reorderLevel: true, product: { select: { defaultCost: true } } },
    }),
    prisma.batch.findMany({
      where: { shopId: { in: auth.shopIds }, remainingQty: { gt: 0 } },
      select: { shopId: true, batchCode: true, expiryDate: true, remainingQty: true, product: { select: { name: true } }, shop: { select: { name: true } } },
      orderBy: { expiryDate: 'asc' },
    }),
  ])
  const lowStock = inventory.filter((row) => row.quantityOnHand.lte(row.reorderLevel)).length
  const gross = decimal(sales.map((sale) => sale.subtotal))
  const net = decimal(sales.map((sale) => sale.total))
  const inventoryValue = inventory.reduce((total, row) =>
    row.product.defaultCost ? total.plus(row.quantityOnHand.times(row.product.defaultCost)) : total,
  new Prisma.Decimal(0))
  const paymentTotals = new Map<string, Prisma.Decimal>()
  for (const payment of payments) paymentTotals.set(payment.method, (paymentTotals.get(payment.method) ?? new Prisma.Decimal(0)).plus(payment.paidAmount))
  const dealerOutstanding = await prisma.dealerLedgerEntry.groupBy({
    by: ['dealerId'],
    where: { shopId: { in: auth.shopIds } },
    _sum: { debit: true, credit: true },
  })
  const outstanding = decimal(dealerOutstanding.map((row) => (row._sum.debit ?? new Prisma.Decimal(0)).minus(row._sum.credit ?? new Prisma.Decimal(0))))
  const todayGross = decimal(todaySales.map((sale) => sale.subtotal))
  const todayNet = decimal(todaySales.map((sale) => sale.total))
  const monthlyGross = decimal(monthlySales.map((sale) => sale.subtotal))
  const monthlyNet = decimal(monthlySales.map((sale) => sale.total))
  const warningEnd = new Date(todayStart)
  warningEnd.setUTCDate(warningEnd.getUTCDate() + 30)
  const expiring = batches.filter((batch) => batch.expiryDate >= todayStart && batch.expiryDate <= warningEnd)
  const expired = batches.filter((batch) => batch.expiryDate < todayStart)
  const recentSales = await prisma.sale.findMany({
    where: saleWhere,
    select: { id: true, receiptNumber: true, total: true, createdAt: true, shop: { select: { name: true } }, cashier: { select: { name: true } } },
    orderBy: { createdAt: 'desc' },
    take: 8,
  })
  return {
    period: { from: today, to: today },
    grossSales: gross.toFixed(2),
    discounts: gross.minus(net).toFixed(2),
    netSales: net.toFixed(2),
    completedSales: sales.length,
    todaySales: { gross: todayGross.toFixed(2), net: todayNet.toFixed(2) },
    monthlySales: { gross: monthlyGross.toFixed(2), net: monthlyNet.toFixed(2) },
    paymentTotals: [...paymentTotals].map(([method, amount]) => ({ method, amount: amount.toFixed(2) })),
    purchaseTotal: (purchases._sum.grandTotal ?? new Prisma.Decimal(0)).toFixed(2),
    dealerOutstanding: outstanding.toFixed(2),
    inventoryValue: inventoryValue.toFixed(2),
    inventoryValueReliable: inventory.every((row) => row.product.defaultCost !== null),
    lowStockCount: lowStock,
    expiringStock: expiring.map((batch) => ({ shopName: batch.shop.name, productName: batch.product.name, batchCode: batch.batchCode, expiryDate: batch.expiryDate.toISOString().slice(0, 10), remainingQty: batch.remainingQty.toFixed(3) })),
    expiredStockCount: expired.length,
    openCashSessionCount: openSessions,
    cashSessions,
    recentSales,
  }
}

export async function salesSummary(request: Request, query: ReportQuery) {
  const auth = await access(request, query)
  const { start, end } = range(query)
  const cashierOnly = !auth.isOwner && !auth.isManager
  const rows = await prisma.sale.findMany({
    where: {
      shopId: { in: auth.shopIds },
      status: 'COMPLETED',
      createdAt: { gte: start, lt: end },
      ...(cashierOnly && { cashierId: auth.userId }),
      ...(query.cashierId && { cashierId: query.cashierId }),
      ...(query.receipt && /^\d+$/.test(query.receipt) ? { receiptNumber: Number(query.receipt) } : {}),
    },
    select: { id: true, receiptNumber: true, subtotal: true, total: true, createdAt: true, shop: { select: { name: true } }, cashier: { select: { name: true } } },
    orderBy: { createdAt: 'desc' },
  })
  const gross = decimal(rows.map((row) => row.subtotal))
  const net = decimal(rows.map((row) => row.total))
  return {
    grossSales: gross.toFixed(2),
    discounts: gross.minus(net).toFixed(2),
    returns: '0.00',
    netSales: net.toFixed(2),
    definition: 'Gross sales is subtotal before discounts. Net sales is the completed sale total after discounts.',
    rows,
  }
}

export async function salesByPayment(request: Request, query: ReportQuery) {
  const auth = await access(request, query)
  const { start, end } = range(query)
  const cashierOnly = !auth.isOwner && !auth.isManager
  const rows = await prisma.payment.findMany({
    where: {
      sale: { shopId: { in: auth.shopIds }, status: 'COMPLETED', createdAt: { gte: start, lt: end }, ...(cashierOnly && { cashierId: auth.userId }) },
      ...(query.paymentMethod && { method: query.paymentMethod as Prisma.EnumPaymentMethodFilter }),
    },
    select: { id: true, method: true, paidAmount: true, reference: true, confirmedAt: true, sale: { select: { receiptNumber: true, shop: { select: { name: true } } } } },
  })
  const totals = new Map<string, Prisma.Decimal>()
  for (const row of rows) totals.set(row.method, (totals.get(row.method) ?? new Prisma.Decimal(0)).plus(row.paidAmount))
  return { totals: [...totals].map(([method, amount]) => ({ method, amount: amount.toFixed(2) })), rows }
}

export async function productSales(request: Request, query: ReportQuery) {
  const auth = await access(request, query)
  const { start, end } = range(query)
  const cashierOnly = !auth.isOwner && !auth.isManager
  const rows = await prisma.saleLine.findMany({
    where: {
      sale: { shopId: { in: auth.shopIds }, status: 'COMPLETED', createdAt: { gte: start, lt: end }, ...(cashierOnly && { cashierId: auth.userId }) },
      ...(query.productId && { productId: query.productId }),
    },
    select: { quantity: true, lineTotal: true, productId: true, productName: true, product: { select: { sku: true, defaultCost: true, category: { select: { name: true } } } } },
  })
  const grouped = new Map<string, { productName: string; sku: string | null; category: string | null; quantity: Prisma.Decimal; revenue: Prisma.Decimal }>()
  for (const row of rows) {
    const current = grouped.get(row.productId) ?? { productName: row.productName, sku: row.product.sku, category: row.product.category?.name ?? null, quantity: new Prisma.Decimal(0), revenue: new Prisma.Decimal(0) }
    current.quantity = current.quantity.plus(row.quantity)
    current.revenue = current.revenue.plus(row.lineTotal)
    grouped.set(row.productId, current)
  }
  return { rows: [...grouped].map(([productId, row]) => ({ productId, ...row, quantity: row.quantity.toFixed(3), revenue: row.revenue.toFixed(2) })) }
}

export async function inventoryReport(request: Request, query: ReportQuery) {
  const auth = await access(request, query)
  const today = dateTime(colomboDate())
  const warningEnd = new Date(today)
  warningEnd.setUTCDate(warningEnd.getUTCDate() + 30)
  const balances = await prisma.inventoryBalance.findMany({
    where: { shopId: { in: auth.shopIds }, ...(query.productId && { productId: query.productId }) },
    select: { quantityOnHand: true, reorderLevel: true, shop: { select: { name: true } }, product: { select: { id: true, name: true, sku: true, active: true, defaultCost: true, tracksExpiry: true } } },
  })
  const batches = await prisma.batch.findMany({
    where: { shopId: { in: auth.shopIds }, remainingQty: { gt: 0 }, ...(query.productId && { productId: query.productId }) },
    select: { shopId: true, batchCode: true, expiryDate: true, remainingQty: true, product: { select: { id: true, name: true } }, shop: { select: { name: true } } },
  })
  return {
    rows: balances.map((row) => ({
      shopName: row.shop.name,
      productId: row.product.id,
      productName: row.product.name,
      sku: row.product.sku,
      active: row.product.active,
      quantityOnHand: row.quantityOnHand.toFixed(3),
      reorderLevel: row.reorderLevel.toFixed(3),
      lowStock: row.quantityOnHand.lte(row.reorderLevel),
      costValue: row.product.defaultCost ? row.quantityOnHand.times(row.product.defaultCost).toFixed(2) : null,
    })),
    batches: batches.map((row) => ({
      shopName: row.shop.name,
      productName: row.product.name,
      batchCode: row.batchCode,
      expiryDate: row.expiryDate.toISOString().slice(0, 10),
      remainingQty: row.remainingQty.toFixed(3),
      state: row.expiryDate < today ? 'EXPIRED' : row.expiryDate <= warningEnd ? 'EXPIRING' : 'OK',
    })),
  }
}

export async function stockMovements(request: Request, query: ReportQuery) {
  const auth = await access(request, query)
  const { start, end } = range(query)
  const rows = await prisma.stockMovement.findMany({
    where: {
      shopId: { in: auth.shopIds },
      createdAt: { gte: start, lt: end },
      ...(query.productId && { productId: query.productId }),
    },
    select: { id: true, qtyDelta: true, movementType: true, reason: true, createdAt: true, shop: { select: { name: true } }, product: { select: { name: true } }, actor: { select: { name: true } } },
    orderBy: { createdAt: 'desc' },
  })
  return { rows }
}

export async function purchaseReport(request: Request, query: ReportQuery) {
  const auth = await access(request, query)
  const { start, end } = range(query)
  const rows = await prisma.purchase.findMany({
    where: { shopId: { in: auth.shopIds }, status: 'RECEIVED', purchaseDate: { gte: start, lt: end }, ...(query.dealerId && { dealerId: query.dealerId }) },
    select: {
      id: true, invoiceNumber: true, purchaseDate: true, grandTotal: true, paymentStatus: true, shop: { select: { name: true } }, dealer: { select: { name: true } },
      lines: { select: { productName: true, quantity: true, unitCost: true, lineTotal: true } },
    },
    orderBy: { purchaseDate: 'desc' },
  })
  return { rows }
}

export async function dealerBalances(request: Request, query: ReportQuery) {
  const auth = await access(request, query)
  if (!auth.isOwner && !auth.isManager) throw new ApiError(403, 'FORBIDDEN', 'Dealer reports require owner or manager access.')
  const rows = await prisma.dealer.findMany({
    where: { active: true, ...(query.dealerId && { id: query.dealerId }) },
    select: {
      id: true, name: true,
      ledgerEntries: { where: { shopId: { in: auth.shopIds } }, select: { debit: true, credit: true } },
      cheques: { where: { shopId: { in: auth.shopIds }, status: 'PENDING' }, select: { id: true, chequeNumber: true, chequeDate: true, amount: true, shop: { select: { name: true } } } },
    },
  })
  return {
    rows: rows.map((dealer) => {
      const debit = decimal(dealer.ledgerEntries.map((entry) => entry.debit))
      const credit = decimal(dealer.ledgerEntries.map((entry) => entry.credit))
      return {
        dealerId: dealer.id,
        dealerName: dealer.name,
        outstanding: debit.minus(credit).toFixed(2),
        pendingCheques: dealer.cheques.map((cheque) => ({ ...cheque, amount: cheque.amount.toFixed(2), chequeDate: cheque.chequeDate.toISOString().slice(0, 10) })),
      }
    }),
  }
}

export async function cashSessionReport(request: Request, query: ReportQuery) {
  const auth = await access(request, query)
  const { start, end } = range(query)
  const cashierOnly = !auth.isOwner && !auth.isManager
  const rows = await prisma.cashSession.findMany({
    where: { shopId: { in: auth.shopIds }, openedAt: { gte: start, lt: end }, ...(cashierOnly && { cashierId: auth.userId }), ...(query.cashierId && { cashierId: query.cashierId }) },
    select: {
      id: true, openingFloat: true, openedAt: true, closedAt: true, closingExpectedCash: true, closingCountedCash: true, closingVariance: true,
      shop: { select: { name: true } }, cashier: { select: { name: true } },
      movements: { select: { type: true, amount: true, reason: true, createdAt: true } },
    },
    orderBy: { openedAt: 'desc' },
  })
  return { rows }
}

export async function expenseReport(request: Request, query: ReportQuery) {
  const auth = await access(request, query)
  const { start, end } = range(query)
  const cashierOnly = !auth.isOwner && !auth.isManager
  if (cashierOnly) throw new ApiError(403, 'FORBIDDEN', 'Cashiers can view expenses only in their own shift information.')
  const rows = await prisma.cashMovement.findMany({
    where: { shopId: { in: auth.shopIds }, type: 'EXPENSE', createdAt: { gte: start, lt: end } },
    select: { id: true, amount: true, reason: true, createdAt: true, shop: { select: { name: true } }, actor: { select: { name: true } } },
    orderBy: { createdAt: 'desc' },
  })
  const total = decimal(rows.map((row) => row.amount))
  return { total: total.toFixed(2), rows }
}
