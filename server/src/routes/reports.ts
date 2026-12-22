import { Router } from 'express'
import { z } from 'zod'
import { requireAuth } from '../middleware/authorization.js'
import {
  getDashboard, salesSummary, salesByPayment, productSales, inventoryReport, stockMovements,
  purchaseReport, dealerBalances, cashSessionReport, expenseReport,
} from '../services/reports.js'

const router = Router()
const querySchema = z.object({
  from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  shopId: z.uuid().optional(),
  productId: z.uuid().optional(),
  dealerId: z.uuid().optional(),
  cashierId: z.uuid().optional(),
  receipt: z.string().optional(),
  paymentMethod: z.string().optional(),
}).strict()

router.get('/dashboard', requireAuth, async (request, response) => response.json(await getDashboard(request, querySchema.parse(request.query))))
router.get('/sales-summary', requireAuth, async (request, response) => response.json(await salesSummary(request, querySchema.parse(request.query))))
router.get('/sales-by-payment', requireAuth, async (request, response) => response.json(await salesByPayment(request, querySchema.parse(request.query))))
router.get('/product-sales', requireAuth, async (request, response) => response.json(await productSales(request, querySchema.parse(request.query))))
router.get('/inventory', requireAuth, async (request, response) => response.json(await inventoryReport(request, querySchema.parse(request.query))))
router.get('/stock-movements', requireAuth, async (request, response) => response.json(await stockMovements(request, querySchema.parse(request.query))))
router.get('/purchases', requireAuth, async (request, response) => response.json(await purchaseReport(request, querySchema.parse(request.query))))
router.get('/dealer-balances', requireAuth, async (request, response) => response.json(await dealerBalances(request, querySchema.parse(request.query))))
router.get('/cash-sessions', requireAuth, async (request, response) => response.json(await cashSessionReport(request, querySchema.parse(request.query))))
router.get('/expenses', requireAuth, async (request, response) => response.json(await expenseReport(request, querySchema.parse(request.query))))

export default router
