import { useEffect, useRef, useState, type FormEvent } from 'react'
import { useQueries, useQuery, useQueryClient } from '@tanstack/react-query'
import type { CategoryListQuery, ProductDto, ProductListQuery, Role, ShopDto } from '../../../../shared/api'
import { Alert } from '../../components/ui/alert'
import { Badge } from '../../components/ui/badge'
import { Button } from '../../components/ui/button'
import { ConfirmDialog } from '../../components/ui/confirm-dialog'
import {
  AlertCircleIcon,
  BankIcon,
  BarcodeIcon,
  CardIcon,
  CashIcon,
  CheckCircleIcon,
  InfoIcon,
  MinusIcon,
  PlusIcon,
  PrinterIcon,
  QrIcon,
  ReceiptIcon,
  RefreshIcon,
  SearchIcon,
  TrashIcon,
  XIcon,
} from '../../components/ui/icons'
import { ApiClientError, apiRequest } from '../../lib/api'
import { formatRs, formatRsCents, formatStockQty, getUnitLabel } from '../../lib/format'
import { getCategories } from '../categories/api'
import { categoryQueryKeys, useCategories } from '../categories/queries'
import { getProduct, getProducts } from '../products/api'
import { productQueryKeys } from '../products/queries'
import { ReceiptPrintPortal } from './ReceiptPrintPortal'
import { ThermalReceipt } from './ThermalReceipt'
import { receiptConfig, type ReceiptPaperWidth } from './receipt-config'
import { buildSampleReceipt, type ReceiptSampleKey } from './receipt-samples'
import {
  addOneBaseUnit,
  calculateLineTotalCents,
  centsToDecimal,
  parseMoneyCents,
  parseQuantityUnits,
  subtractOneBaseUnit,
} from './money'
import {
  attemptLockKey,
  cartChanged,
  clearReceiptCart,
  checkoutStorageKey,
  completeCheckoutEntry,
  initialCartQuantity,
  isCheckoutResult,
  paymentLabels,
  putCheckout,
  readActiveCheckout,
  readCheckoutBook,
  readCheckoutRecovery,
  readSavedCart,
  saveActiveCheckout,
  saveCart,
  saveCheckoutBook,
  saveNotRecordedRecovery,
  setPriceRefreshRequired,
  stockChangeAllowed,
  stockQuantityUnits,
  subscribeCheckoutChanges,
  type CartLine,
  type CashSession,
  type CheckoutRequest,
  type CheckoutResult,
  type PaymentMethod,
  type PendingCheckout,
} from './checkout'

type Feedback = {
  type: 'success' | 'error' | 'info'
  message: string
}

type AvailableStock = {
  product: { id: string }
  stockInitialized: boolean
  saleableQuantity: string
}

const searchPageSize = 100
const categoryPageSize = 100
const stockPageSize = 40
const stockCacheDuration = 15_000
const quickCashAmounts = [500, 1000, 2000, 5000] as const

function quantityError(precision: number): string {
  return `Enter a quantity greater than zero with up to ${precision} decimal places.`
}

function formatUnitPrice(value: string): string {
  const cents = calculateLineTotalCents(value, '1', 0)
  return cents === null ? 'Price unavailable' : formatRsCents(cents)
}

function requestError(error: unknown, subject: string): string {
  if (error instanceof ApiClientError) {
    if (error.status === 401) return 'Your session has expired. Sign in again.'
    return error.message
  }
  return `Could not load ${subject}. Please try again.`
}

function stockQuery(shopId: string, productId: string) {
  return {
    queryKey: ['pos-stock', shopId, productId],
    queryFn: async () => {
      const params = new URLSearchParams({ productId, page: '1', pageSize: '1' })
      const result = await apiRequest<{ items: AvailableStock[] }>(`/shops/${shopId}/inventory?${params}`, {
        headers: { 'X-Shop-Id': shopId },
      })
      const item = result.items[0]
      if (!item || item.product.id !== productId || stockQuantityUnits(item.saleableQuantity) === null) {
        throw new Error('Stock could not be checked.')
      }
      return item
    },
    staleTime: 0,
    retry: false,
  }
}

function stockMessage(product: ProductDto, stock: AvailableStock): string {
  if (!stock.stockInitialized) return `${product.name}: Stock has not been entered.`
  const quantity = formatStockQty(stock.saleableQuantity)
  return `${product.name}: Only ${quantity} ${getUnitLabel(product.baseUnit)} available.`
}

function PaymentIcon({ method }: { method: PaymentMethod }) {
  if (method === 'CARD') return <CardIcon size={16} />
  if (method === 'BANK_TRANSFER') return <BankIcon size={16} />
  if (method === 'QR') return <QrIcon size={16} />
  return <CashIcon size={16} />
}

export function PosPage({ shop, userId, cashierName }: { shop: ShopDto & { role: Role }; userId: string; cashierName?: string }) {
  const queryClient = useQueryClient()
  const barcodeInput = useRef<HTMLInputElement>(null)
  const searchInput = useRef<HTMLInputElement>(null)
  const cashInput = useRef<HTMLInputElement>(null)
  const [savedCheckout] = useState(() => {
    try {
      return readCheckoutRecovery(window.localStorage, window.sessionStorage, shop.id, userId)
    } catch {
      return {
        attempt: null, cart: [], attemptId: null, activeId: null, completed: null,
        cartNeedsReview: false, legacyPendingId: null, receipts: [], priceRefresh: false, error: true,
      }
    }
  })
  const cartRef = useRef<CartLine[]>(savedCheckout.cart)
  const cartAttemptRef = useRef<string | null>(savedCheckout.attemptId)
  const activeAttemptRef = useRef<string | null>(savedCheckout.activeId)
  const receiptAttemptRef = useRef<string | null>(savedCheckout.completed ? savedCheckout.activeId : null)
  const pendingRef = useRef<PendingCheckout | null>(savedCheckout.attempt)
  const mountedRef = useRef(false)
  const lifecycleRef = useRef(0)
  const cartNeedsReviewRef = useRef(savedCheckout.cartNeedsReview)
  const paymentConfirmedRef = useRef(Boolean(
    savedCheckout.attempt && savedCheckout.attempt.request.payment.method !== 'CASH',
  ))
  const confirmedCartRef = useRef<CartLine[] | null>(null)
  const submittingRef = useRef(false)
  const editCountRef = useRef(0)
  const editQueueRef = useRef<Promise<void>>(Promise.resolve())
  const [barcode, setBarcode] = useState('')
  const [productSearch, setProductSearch] = useState('')
  const [debouncedSearch, setDebouncedSearch] = useState('')
  const [categoryPageCount, setCategoryPageCount] = useState(1)
  const [productPageCount, setProductPageCount] = useState(1)
  const [activeCategoryId, setActiveCategoryId] = useState('')
  const [isLookingUpBarcode, setIsLookingUpBarcode] = useState(false)
  const [cart, setCart] = useState<CartLine[]>(savedCheckout.cart)
  const [paymentMethod, setPaymentMethod] = useState<PaymentMethod>(savedCheckout.attempt?.request.payment.method ?? 'CASH')
  const [feedback, setFeedback] = useState<Feedback | null>(null)
  const [quantityMessages, setQuantityMessages] = useState<Record<string, string>>({})
  const [pendingCheckout, setPendingCheckout] = useState<PendingCheckout | null>(savedCheckout.attempt)
  const [storageError, setStorageError] = useState(savedCheckout.error)
  const [cartNeedsReview, setCartNeedsReview] = useState(savedCheckout.cartNeedsReview)
  const [legacyPendingId, setLegacyPendingId] = useState(savedCheckout.legacyPendingId)
  const [submitting, setSubmitting] = useState(false)
  const [editing, setEditing] = useState(false)
  const [cashReceived, setCashReceived] = useState(
    savedCheckout.attempt?.request.payment.method === 'CASH' ? savedCheckout.attempt.request.payment.cashReceived : '',
  )
  const [cashSessionId, setCashSessionId] = useState(
    savedCheckout.attempt?.request.payment.method === 'CASH' ? savedCheckout.attempt.request.payment.cashSessionId : '',
  )
  const [reference, setReference] = useState(
    savedCheckout.attempt && savedCheckout.attempt.request.payment.method !== 'CASH'
      ? savedCheckout.attempt.request.payment.reference ?? '' : '',
  )
  const paymentInputsRef = useRef({ method: paymentMethod, cashReceived, cashSessionId, reference })
  const [paymentConfirmed, setPaymentConfirmed] = useState(Boolean(
    savedCheckout.attempt && savedCheckout.attempt.request.payment.method !== 'CASH',
  ))
  const [checkoutMessage, setCheckoutMessage] = useState(savedCheckout.priceRefresh
    ? 'A previous sale was not recorded because prices changed. Ask a manager to resolve any payment already received.'
    : '')
  const [receipt, setReceipt] = useState<CheckoutResult | null>(savedCheckout.completed?.result ?? null)
  const [receiptIsCopy, setReceiptIsCopy] = useState(false)
  const [printError, setPrintError] = useState('')
  const [savedReceipts, setSavedReceipts] = useState(savedCheckout.receipts)
  const [showSavedReceipts, setShowSavedReceipts] = useState(false)
  const [previewSample, setPreviewSample] = useState<ReceiptSampleKey | null>(null)
  const [previewWidth, setPreviewWidth] = useState<ReceiptPaperWidth>(receiptConfig.defaultPaperWidth)
  const [confirmClearOpen, setConfirmClearOpen] = useState(false)
  const [needsPriceRefresh, setNeedsPriceRefresh] = useState(savedCheckout.priceRefresh)
  const [refreshingPrices, setRefreshingPrices] = useState(false)

  useEffect(() => {
    mountedRef.current = true
    lifecycleRef.current += 1
    return () => {
      mountedRef.current = false
      lifecycleRef.current += 1
    }
  }, [])

  const sessionsQuery = useQuery({
    queryKey: ['open-cash-sessions', shop.id, userId],
    queryFn: () => apiRequest<{ cashSessions: CashSession[] }>(`/shops/${shop.id}/cash-sessions`, {
      headers: { 'X-Shop-Id': shop.id },
    }),
    enabled: paymentMethod === 'CASH' && !pendingCheckout,
    staleTime: 0,
    retry: false,
  })

  useEffect(() => {
    const timer = window.setTimeout(() => setDebouncedSearch(productSearch.trim()), 250)
    return () => window.clearTimeout(timer)
  }, [productSearch])

  useEffect(() => {
    function sync() {
      try {
        const book = readCheckoutBook(window.localStorage, shop.id, userId)
        const recovery = readCheckoutRecovery(window.localStorage, window.sessionStorage, shop.id, userId)
        setLegacyPendingId(book.legacyAttemptId && book.attempts[book.legacyAttemptId]?.pending
          ? book.legacyAttemptId : recovery.legacyPendingId)
        setSavedReceipts(Object.entries(book.attempts).flatMap(([attemptId, item]) =>
          item.completed ? [{ attemptId, result: item.completed.result }] : []))
        const active = readActiveCheckout(window.sessionStorage, shop.id, userId)
        const id = active && !active.acknowledged
          ? active.attemptId : cartNeedsReviewRef.current ? null : cartAttemptRef.current
        const entry = id ? book.attempts[id] : undefined
        if (id && entry?.completed && !(active?.attemptId === id && active.acknowledged)) {
          activeAttemptRef.current = id
          receiptAttemptRef.current = id
          setReceipt(entry.completed.result)
          pendingRef.current = null
          setPendingCheckout(null)
        } else if (id && (entry?.pending || (recovery.activeId === id && recovery.attempt))) {
          activeAttemptRef.current = id
          const attempt = entry?.pending ?? recovery.attempt
          pendingRef.current = attempt
          setPendingCheckout(attempt)
        } else if (id && entry?.notRecorded) {
          cartNeedsReviewRef.current = true
          setCartNeedsReview(true)
          pendingRef.current = null
          setPendingCheckout(null)
          setCheckoutMessage('This checkout was resolved in another tab. Ask a manager to review this cart.')
        }
      } catch {
        setStorageError(true)
      }
    }
    try {
      return subscribeCheckoutChanges(window, window.localStorage, checkoutStorageKey(shop.id, userId), sync)
    } catch {
      const timer = window.setTimeout(() => setStorageError(true), 0)
      return () => window.clearTimeout(timer)
    }
  }, [shop.id, userId])

  function notifyCheckoutChange() {
    window.dispatchEvent(new CustomEvent('yuva-checkout-change', { detail: checkoutStorageKey(shop.id, userId) }))
  }

  function focusBarcode() {
    window.requestAnimationFrame(() => barcodeInput.current?.focus())
  }

  const categoriesQuery = useCategories({ active: true, page: 1, pageSize: categoryPageSize })
  const additionalCategoryQueries = useQueries({
    queries: Array.from({ length: categoryPageCount - 1 }, (_, index) => {
      const query: CategoryListQuery = { active: true, page: index + 2, pageSize: categoryPageSize }
      return {
        queryKey: categoryQueryKeys.list(query),
        queryFn: () => getCategories(query),
      }
    }),
  })
  const categories = [
    ...(categoriesQuery.data?.categories ?? []),
    ...additionalCategoryQueries.flatMap((query) => query.data?.categories ?? []),
  ]
  const categoryPagesLoading = additionalCategoryQueries.some((query) => query.isPending)
  const categoryPageError = categoriesQuery.isError
    ? categoriesQuery.error
    : additionalCategoryQueries.find((query) => query.isError)?.error
  const categoryTotal = categoriesQuery.data?.total ?? 0

  const searchQuery: ProductListQuery = {
    ...(debouncedSearch && { q: debouncedSearch }),
    ...(activeCategoryId && !debouncedSearch && { categoryId: activeCategoryId }),
    active: true,
    page: 1,
    pageSize: searchPageSize,
  }
  const productsQuery = useQuery({
    queryKey: productQueryKeys.list(searchQuery),
    queryFn: () => getProducts(searchQuery),
    staleTime: 30_000,
  })
  const additionalProductQueries = useQueries({
    queries: Array.from({ length: productPageCount - 1 }, (_, index) => {
      const query: ProductListQuery = { ...searchQuery, page: index + 2 }
      return {
        queryKey: productQueryKeys.list(query),
        queryFn: () => getProducts(query),
        staleTime: 30_000,
      }
    }),
  })
  const productPagesLoading = additionalProductQueries.some((query) => query.isPending)
  const productPageError = additionalProductQueries.find((query) => query.isError)?.error
  const visibleProducts = [
    ...(productsQuery.data?.products ?? []),
    ...additionalProductQueries.flatMap((query) => query.data?.products ?? []),
  ]
  const productTotal = productsQuery.data?.total ?? 0
  const searchIsDebouncing = productSearch.trim() !== debouncedSearch
  const stockGroups = Array.from({ length: Math.ceil(visibleProducts.length / stockPageSize) }, (_, index) =>
    visibleProducts.slice(index * stockPageSize, (index + 1) * stockPageSize).map(({ id }) => id))
  const productStockQueries = useQueries({
    queries: stockGroups.map((ids) => ({
      queryKey: ['pos-card-stock', shop.id, ids],
      queryFn: async () => {
        const params = new URLSearchParams({ productIds: ids.join(','), page: '1', pageSize: String(stockPageSize) })
        const result = await apiRequest<{ items: AvailableStock[] }>(`/shops/${shop.id}/inventory?${params}`, {
          headers: { 'X-Shop-Id': shop.id },
        })
        if (!Array.isArray(result.items) || result.items.some((item) =>
          !ids.includes(item.product.id) || stockQuantityUnits(item.saleableQuantity) === null)) {
          throw new Error('Stock could not be checked.')
        }
        return result.items
      },
      staleTime: stockCacheDuration,
      retry: false,
    })),
  })
  const cartStockQueries = useQueries({
    queries: cart.map(({ product }) => ({
      ...stockQuery(shop.id, product.id),
      enabled: !pendingCheckout && !receipt,
    })),
  })

  function updateCart(change: (cart: CartLine[]) => CartLine[] | null): Promise<boolean> {
    if (!mountedRef.current || cartNeedsReviewRef.current) return Promise.resolve(false)
    if (!navigator.locks || !window.crypto?.randomUUID) {
      setCheckoutMessage('This browser cannot safely protect checkout. Use a supported browser over a secure connection.')
      return Promise.resolve(false)
    }
    paymentConfirmedRef.current = false
    confirmedCartRef.current = null
    setPaymentConfirmed(false)
    editCountRef.current += 1
    setEditing(true)
    const lifecycle = lifecycleRef.current
    const operation = editQueueRef.current.then(async () => {
      const currentId = cartAttemptRef.current
      const apply = () => {
        if (!mountedRef.current || lifecycle !== lifecycleRef.current) return false
        const saved = readSavedCart(window.sessionStorage, shop.id, userId)
        if (saved.attemptId !== currentId) {
          setCheckoutMessage('The saved cart changed. Return to Billing to review it before continuing.')
          return false
        }
        const entry = currentId ? readCheckoutBook(window.localStorage, shop.id, userId).attempts[currentId] : undefined
        if (entry?.pending || entry?.completed || entry?.notRecorded) {
          if (currentId) {
            saveActiveCheckout(window.sessionStorage, shop.id, userId, { attemptId: currentId, acknowledged: false })
            activeAttemptRef.current = currentId
          }
          if (entry.pending) {
            pendingRef.current = entry.pending
            setPendingCheckout(entry.pending)
          } else if (entry.completed) {
            receiptAttemptRef.current = currentId
            setReceipt(entry.completed.result)
          }
          setCheckoutMessage('This cart is already being checked. Review the sale before changing it.')
          return false
        }
        const nextCart = change(cartRef.current)
        if (!nextCart) return false
        if (!cartChanged(cartRef.current, nextCart)) return true
        const nextId = window.crypto.randomUUID()
        saveCart(window.sessionStorage, shop.id, userId, nextCart, nextId)
        cartAttemptRef.current = nextCart.length ? nextId : null
        paymentConfirmedRef.current = false
        confirmedCartRef.current = null
        setPaymentConfirmed(false)
        cartRef.current = nextCart
        setCart(nextCart)
        return true
      }
      if (!currentId) return apply()
      return navigator.locks.request(attemptLockKey(shop.id, userId, currentId), { ifAvailable: true }, (lock) => {
        if (!lock) {
          setCheckoutMessage('This cart is being checked in another tab. Wait, then try again.')
          return false
        }
        return apply()
      })
    }).catch(() => {
      if (mountedRef.current && lifecycle === lifecycleRef.current) setStorageError(true)
      return false
    }).finally(() => {
      editCountRef.current -= 1
      if (mountedRef.current && lifecycle === lifecycleRef.current && editCountRef.current === 0) setEditing(false)
    })
    editQueueRef.current = operation.then(() => undefined)
    return operation
  }

  async function addProductToCart(product: ProductDto): Promise<boolean> {
    if (pendingRef.current || submittingRef.current || storageError || refreshingPrices) return false
    const cachedStock = productStockQueries
      .find(({ data, dataUpdatedAt }) => Date.now() - dataUpdatedAt < stockCacheDuration
        && data?.some((item) => item.product.id === product.id))
      ?.data?.find((item) => item.product.id === product.id)
    let stock: AvailableStock
    if (cachedStock) {
      stock = cachedStock
    } else {
      try {
        stock = await queryClient.fetchQuery(stockQuery(shop.id, product.id))
      } catch (error) {
        setFeedback({ type: 'error', message: requestError(error, `stock for ${product.name}`) })
        return false
      }
    }
    if (pendingRef.current || submittingRef.current || !mountedRef.current) return false
    let needsQuantity = false
    const updated = await updateCart((currentCart) => {
      const existing = currentCart.find(({ product: lineProduct }) => lineProduct.id === product.id)
      const quantity = existing
        ? addOneBaseUnit(existing.quantity, existing.product.quantityPrecision)
        : initialCartQuantity(product.quantityPrecision, stock.saleableQuantity)
      if (quantity === null) {
        setFeedback({ type: 'error', message: `Fix the quantity for ${product.name} before adding it again.` })
        return null
      }
      if (!stock.stockInitialized || !stockChangeAllowed(existing?.quantity ?? '0', quantity, stock.saleableQuantity)) {
        setFeedback({ type: 'error', message: stockMessage(product, stock) })
        return null
      }
      if (!existing) {
        needsQuantity = quantity === ''
        return [...currentCart, { product, quantity }]
      }
      return currentCart.map((line) => line.product.id === product.id ? { ...line, quantity } : line)
    })
    if (!updated) return false

    setQuantityMessages((messages) => ({ ...messages, [product.id]: '' }))
    setFeedback(needsQuantity
      ? { type: 'info', message: `${stockMessage(product, stock)} Enter a quantity in the cart.` }
      : { type: 'success', message: `${product.name} added to the cart.` })
    return true
  }

  async function submitBarcode(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const code = barcode.trim()
    if (!code || isLookingUpBarcode || pendingRef.current || submittingRef.current || storageError || refreshingPrices) return

    setFeedback(null)
    setIsLookingUpBarcode(true)
    const lifecycle = lifecycleRef.current
    const query: ProductListQuery = {
      q: code,
      active: true,
      page: 1,
      pageSize: searchPageSize,
    }

    try {
      let result = await queryClient.fetchQuery({
        queryKey: productQueryKeys.list(query),
        queryFn: () => getProducts(query),
        staleTime: 30_000,
      })
      if (!mountedRef.current || lifecycle !== lifecycleRef.current) return
      let matches = result.products.filter((product) =>
        product.barcodes.some((alias) => alias.barcode === code),
      )
      for (let page = 2; matches.length === 0 && (page - 1) * searchPageSize < result.total; page += 1) {
        const pageQuery = { ...query, page }
        result = await queryClient.fetchQuery({
          queryKey: productQueryKeys.list(pageQuery),
          queryFn: () => getProducts(pageQuery),
          staleTime: 30_000,
        })
        if (!mountedRef.current || lifecycle !== lifecycleRef.current) return
        matches = result.products.filter((product) =>
          product.barcodes.some((alias) => alias.barcode === code),
        )
      }

      if (matches.length === 1) {
        await addProductToCart(matches[0])
      } else if (matches.length > 1) {
        setFeedback({
          type: 'error',
          message: 'This barcode matches more than one product. Ask the owner to check the product barcodes.',
        })
      } else {
        setProductSearch(code)
        setActiveCategoryId('')
        setProductPageCount(1)
        setFeedback({
          type: 'info',
          message: result.products.length > 0
            ? 'No exact barcode match. Choose the correct product from the matches below.'
            : 'No active product matches this barcode.',
        })
      }
    } catch (error) {
      if (mountedRef.current && lifecycle === lifecycleRef.current) {
        setFeedback({ type: 'error', message: requestError(error, 'products') })
      }
    } finally {
      if (mountedRef.current && lifecycle === lifecycleRef.current) {
        setBarcode('')
        setIsLookingUpBarcode(false)
        focusBarcode()
      }
    }
  }

  function addSearchResult(product: ProductDto) {
    void addProductToCart(product).then((added) => {
      if (added) focusBarcode()
    })
  }

  function updateQuantity(productId: string, quantity: string) {
    if (pendingRef.current || submittingRef.current || storageError || refreshingPrices) return
    const line = cart.find(({ product }) => product.id === productId)
    if (!line) return
    const stock = queryClient.getQueryData<AvailableStock>(stockQuery(shop.id, productId).queryKey)
    const available = stock?.stockInitialized ? stock.saleableQuantity : stock ? '0' : undefined
    if (!stockChangeAllowed(line.quantity, quantity, available)) {
      setQuantityMessages((messages) => ({
        ...messages,
        [productId]: stock ? stockMessage(line.product, stock) : 'Stock is not available yet. Check your connection and try again.',
      }))
      return
    }
    setQuantityMessages((messages) => ({ ...messages, [productId]: '' }))
    setCart((current) => current.map((line) =>
      line.product.id === productId ? { ...line, quantity } : line,
    ))
    void updateCart((current) => {
      const currentLine = current.find(({ product }) => product.id === productId)
      const currentStock = queryClient.getQueryData<AvailableStock>(stockQuery(shop.id, productId).queryKey)
      const currentAvailable = currentStock?.stockInitialized ? currentStock.saleableQuantity : currentStock ? '0' : undefined
      if (!currentLine || !stockChangeAllowed(currentLine.quantity, quantity, currentAvailable)) {
        if (currentLine) setQuantityMessages((messages) => ({
          ...messages,
          [productId]: currentStock ? stockMessage(currentLine.product, currentStock) : 'Stock is not available yet. Check your connection and try again.',
        }))
        return null
      }
      return current.map((item) => item.product.id === productId ? { ...item, quantity } : item)
    }).then((updated) => {
      if (!updated) setCart(cartRef.current)
      else setCheckoutMessage((message) => message === 'Stock has changed. Check the quantities shown in the cart.' ? '' : message)
    })
  }

  function removeProduct(productId: string) {
    if (pendingRef.current || submittingRef.current || storageError || refreshingPrices) return
    void updateCart((current) => current.filter(({ product }) => product.id !== productId)).then((updated) => {
      if (updated) {
        setQuantityMessages((messages) => ({ ...messages, [productId]: '' }))
        setCheckoutMessage((message) => message === 'Stock has changed. Check the quantities shown in the cart.' ? '' : message)
        focusBarcode()
      }
    })
  }

  function confirmClearCart() {
    setConfirmClearOpen(false)
    if (pendingRef.current || submittingRef.current || storageError || refreshingPrices) return
    void updateCart(() => []).then((updated) => {
      if (updated) {
        setQuantityMessages({})
        setFeedback({ type: 'info', message: 'Cart cleared.' })
        setCheckoutMessage('')
        setCashReceived('')
        paymentInputsRef.current.cashReceived = ''
        focusBarcode()
      }
    })
  }

  const lineTotals = cart.map((line) =>
    calculateLineTotalCents(
      line.product.defaultSellingPrice,
      line.quantity,
      line.product.quantityPrecision,
    ),
  )
  let subtotalCents: bigint | null = 0n
  for (const lineTotal of lineTotals) {
    if (lineTotal === null) {
      subtotalCents = null
      break
    }
    subtotalCents += lineTotal
  }

  const cashCents = parseMoneyCents(cashReceived.trim())
  const eligibleSession = shop.role === 'CASHIER'
    ? sessionsQuery.data?.cashSessions[0]
    : sessionsQuery.data?.cashSessions.find((session) => session.id === cashSessionId)
  const locked = Boolean(pendingCheckout || receipt) || submitting || storageError || refreshingPrices || cartNeedsReview
  const cartQtyById = new Map(cart.map((line) => [line.product.id, line.quantity]))
  const canSubmitNewSale = !submitting && !editing && !storageError && !refreshingPrices && !receipt
    && !pendingCheckout && cart.length > 0 && !needsPriceRefresh && !cartNeedsReview

  async function refreshCartPrices() {
    if (pendingRef.current || submittingRef.current) return
    setRefreshingPrices(true)
    setCheckoutMessage('')
    try {
      const originalCart = cartRef.current
      const products = await Promise.all(originalCart.map(({ product }) => getProduct(product.id)))
      if (cartChanged(originalCart, cartRef.current)) {
        setCheckoutMessage('The cart changed while prices were being checked. Refresh prices again.')
        return
      }
      if (products.some((product) => !product.active)) {
        setCheckoutMessage('A product is no longer available. Remove it from the cart.')
        return
      }
      const updated = originalCart.map((line, index) => ({ ...line, product: products[index] }))
      if (!await updateCart((current) => cartChanged(originalCart, current) ? null : updated)) return
      setPriceRefreshRequired(window.localStorage, shop.id, userId, false)
      setNeedsPriceRefresh(false)
      setCheckoutMessage('Prices updated. Check the total before taking payment.')
    } catch (error) {
      setCheckoutMessage(requestError(error, 'product prices'))
    } finally {
      setRefreshingPrices(false)
    }
  }

  async function completeCheckout() {
    if (submittingRef.current || storageError || receipt || editCountRef.current) return
    if (cartNeedsReviewRef.current && !pendingRef.current) return
    if (!pendingRef.current) {
      const inputs = paymentInputsRef.current
      if (inputs.method !== paymentMethod || (paymentMethod === 'CASH'
        ? inputs.cashReceived !== cashReceived || inputs.cashSessionId !== cashSessionId
        : inputs.reference !== reference)) {
        setCheckoutMessage('Payment details changed. Check them before completing the sale.')
        return
      }
      if (cart.length === 0 || subtotalCents === null || subtotalCents > 999999999999n) {
        setCheckoutMessage('Check the cart quantities and total before completing the sale.')
        return
      }
      if (needsPriceRefresh) {
        setCheckoutMessage('Refresh the cart prices before completing the sale.')
        return
      }
      if (paymentMethod === 'CASH' && (!eligibleSession || cashCents === null || cashCents <= 0n || cashCents < subtotalCents)) {
        setCheckoutMessage('Choose an open cash session and enter enough cash to cover the total.')
        return
      }
      if (paymentMethod !== 'CASH' && (!paymentConfirmedRef.current || !confirmedCartRef.current
        || cartChanged(confirmedCartRef.current, cartRef.current) || reference.trim().length > 128)) {
        setCheckoutMessage('Confirm that payment was received and check the payment reference.')
        return
      }
    }
    if (!navigator.locks || !window.crypto?.randomUUID) {
      setCheckoutMessage('This browser cannot safely protect checkout. Use a supported browser over a secure connection.')
      return
    }

    submittingRef.current = true
    setSubmitting(true)
    setCheckoutMessage('')
    try {
      if (!pendingRef.current) {
        const checkedCart = cartRef.current
        let stocks: AvailableStock[]
        try {
          stocks = await Promise.all(checkedCart.map(({ product }) =>
            queryClient.fetchQuery(stockQuery(shop.id, product.id))))
        } catch (error) {
          setCheckoutMessage(requestError(error, 'stock. Check your connection and try again'))
          return
        }
        if (pendingRef.current || cartChanged(checkedCart, cartRef.current)) {
          setCheckoutMessage('The cart changed while stock was being checked. Review the cart before continuing.')
          return
        }
        const messages: Record<string, string> = {}
        checkedCart.forEach((line, index) => {
          const stock = stocks[index]
          if (!stock.stockInitialized || !stockChangeAllowed('0', line.quantity, stock.saleableQuantity)) {
            messages[line.product.id] = stockMessage(line.product, stock)
          }
        })
        setQuantityMessages(messages)
        if (Object.keys(messages).length > 0) {
          setCheckoutMessage('Stock has changed. Check the quantities shown in the cart.')
          return
        }
      }
      const attemptId = pendingRef.current ? activeAttemptRef.current : cartAttemptRef.current
      if (!attemptId) throw new Error('Checkout attempt is missing.')
      await navigator.locks.request(attemptLockKey(shop.id, userId, attemptId), { ifAvailable: true }, async (lock) => {
        if (!lock) {
          setCheckoutMessage('This checkout is in progress in another tab. Wait, then retry.')
          return
        }
        const entry = readCheckoutBook(window.localStorage, shop.id, userId).attempts[attemptId]
        if (entry?.completed) {
          saveActiveCheckout(window.sessionStorage, shop.id, userId, { attemptId, acknowledged: false })
          activeAttemptRef.current = attemptId
          receiptAttemptRef.current = attemptId
          setReceipt(entry.completed.result)
          pendingRef.current = null
          setPendingCheckout(null)
          return
        }
        if (!entry && pendingRef.current) throw new Error('Pending checkout is missing.')
        let attempt = entry?.pending ?? null
        if (entry?.notRecorded) {
          setCheckoutMessage('This checkout was already resolved. Ask a manager to review this cart.')
          return
        }
        let newPayment: CheckoutRequest['payment'] | null = null
        if (!attempt) {
          const currentTotal = cartRef.current.reduce<bigint | null>((total, line) => {
            const amount = calculateLineTotalCents(line.product.defaultSellingPrice, line.quantity, line.product.quantityPrecision)
            return total === null || amount === null ? null : total + amount
          }, 0n)
          if (subtotalCents === null || currentTotal !== subtotalCents || cartChanged(cart, cartRef.current)
            || (paymentMethod !== 'CASH' && (!paymentConfirmedRef.current || !confirmedCartRef.current
              || cartChanged(confirmedCartRef.current, cartRef.current)))) {
            setCheckoutMessage('The cart changed. Check the total and confirm payment again.')
            return
          }
          if (paymentMethod === 'CASH') {
            if (!eligibleSession) return
            newPayment = { method: 'CASH', cashReceived: cashReceived.trim(), cashSessionId: eligibleSession.id }
          } else {
            newPayment = { method: paymentMethod, confirmed: true, ...(reference.trim() && { reference: reference.trim() }) }
          }
        }
        const savedAttempt = await navigator.locks.request(checkoutStorageKey(shop.id, userId), () => {
          const book = readCheckoutBook(window.localStorage, shop.id, userId)
          const latest = book.attempts[attemptId]
          if (latest?.completed) {
            saveActiveCheckout(window.sessionStorage, shop.id, userId, { attemptId, acknowledged: false })
            activeAttemptRef.current = attemptId
            receiptAttemptRef.current = attemptId
            setReceipt(latest.completed.result)
            pendingRef.current = null
            setPendingCheckout(null)
            return null
          }
          if (latest?.pending) {
            if (attempt && attempt.request.idempotencyKey !== latest.pending.request.idempotencyKey) {
              throw new Error('Pending checkout changed.')
            }
            attempt = latest.pending
          } else if (latest?.notRecorded) {
            throw new Error('Checkout was already resolved.')
          } else if (attempt || pendingRef.current) {
            throw new Error('Pending checkout is missing.')
          } else {
            const savedCart = readSavedCart(window.sessionStorage, shop.id, userId)
            if (savedCart.needsReview || savedCart.attemptId !== attemptId || cartChanged(savedCart.cart, cartRef.current)) {
              setCheckoutMessage('This saved cart needs checking. Ask a manager for help before making another sale.')
              return null
            }
            if (!newPayment || subtotalCents === null) throw new Error('Payment is missing.')
            attempt = {
              shopId: shop.id,
              userId,
              cart: cartRef.current,
              request: {
                lines: cartRef.current.map(({ product, quantity }) => ({ productId: product.id, quantity })),
                payment: newPayment,
                expectedTotal: centsToDecimal(subtotalCents),
                idempotencyKey: window.crypto.randomUUID(),
              },
            }
          }
          saveCheckoutBook(window.localStorage, shop.id, userId,
            putCheckout(book, attemptId, { pending: attempt, completed: null }))
          saveActiveCheckout(window.sessionStorage, shop.id, userId, { attemptId, acknowledged: false })
          return attempt
        })
        if (!savedAttempt) return
        attempt = savedAttempt
        activeAttemptRef.current = attemptId
        pendingRef.current = attempt
        setPendingCheckout(attempt)
        notifyCheckoutChange()
        let result: CheckoutResult
        const controller = new AbortController()
        const timeout = window.setTimeout(() => controller.abort(), 90_000)
        try {
          const response = await apiRequest<unknown>(`/shops/${shop.id}/sales`, {
            method: 'POST',
            headers: { 'X-Shop-Id': shop.id },
            body: JSON.stringify(attempt.request),
            signal: controller.signal,
          })
          const expectedCents = parseMoneyCents(attempt.request.expectedTotal)
          if (!isCheckoutResult(response) || response.sale.shopId !== shop.id || expectedCents === null
            || parseMoneyCents(response.sale.total) !== expectedCents
            || response.sale.payment.method !== attempt.request.payment.method) {
            throw new Error('Invalid sale response')
          }
          result = response
        } catch (error) {
          if (error instanceof ApiClientError && error.code === 'SALE_PRICE_CHANGED') {
            setPriceRefreshRequired(window.localStorage, shop.id, userId, true)
            setNeedsPriceRefresh(true)
          }
          setCheckoutMessage(`The sale result is not confirmed.${error instanceof ApiClientError ? ` ${error.message}` : ''} Check the sale result. Do not take payment again.`)
          return
        } finally {
          window.clearTimeout(timeout)
        }
        setReceipt(result)
        setReceiptIsCopy(false)
        setPrintError('')
        receiptAttemptRef.current = attemptId
        try {
          await navigator.locks.request(checkoutStorageKey(shop.id, userId), () => {
            const book = readCheckoutBook(window.localStorage, shop.id, userId)
            const completed = completeCheckoutEntry(book.attempts[attemptId], savedAttempt, result)
            saveCheckoutBook(window.localStorage, shop.id, userId, putCheckout(book, attemptId, completed))
          })
        } catch {
          setStorageError(true)
          setCheckoutMessage('Sale completed, but the receipt could not be saved on this device. Print it now and ask for help before starting another sale.')
          return
        }
        pendingRef.current = null
        setPendingCheckout(null)
        notifyCheckoutChange()
        setCashReceived('')
        setReference('')
        paymentInputsRef.current.cashReceived = ''
        paymentInputsRef.current.reference = ''
        paymentConfirmedRef.current = false
        confirmedCartRef.current = null
        setPaymentConfirmed(false)
        setCheckoutMessage('')
        setFeedback(null)
        void queryClient.invalidateQueries({ queryKey: ['open-cash-sessions', shop.id, userId] })
        void queryClient.invalidateQueries({ queryKey: ['pos-stock', shop.id] })
        void queryClient.invalidateQueries({ queryKey: ['pos-card-stock', shop.id] })
      })
    } catch {
      setStorageError(true)
      setCheckoutMessage('Checkout could not be completed safely. Keep this cart and ask for help before making another sale.')
    } finally {
      submittingRef.current = false
      setSubmitting(false)
    }
  }

  async function checkSaleResult() {
    const attempt = pendingRef.current
    const attemptId = activeAttemptRef.current
    if (!attempt || !attemptId || submittingRef.current || !navigator.locks || !window.crypto?.randomUUID) return
    submittingRef.current = true
    setSubmitting(true)
    let resultConfirmed = false
    try {
      await navigator.locks.request(attemptLockKey(shop.id, userId, attemptId), { ifAvailable: true }, async (lock) => {
        if (!lock) {
          setCheckoutMessage('This checkout is being checked in another tab. Please wait.')
          return
        }
        const response = await apiRequest<unknown>(`/shops/${shop.id}/sales/reconcile`, {
          method: 'POST',
          headers: { 'X-Shop-Id': shop.id },
          body: JSON.stringify(attempt.request),
        })
        if (typeof response !== 'object' || response === null || !('status' in response)) throw new Error('Invalid response')
        if (response.status === 'completed' && 'result' in response && isCheckoutResult(response.result)
          && response.result.sale.shopId === shop.id
          && response.result.sale.payment.method === attempt.request.payment.method
          && parseMoneyCents(response.result.sale.total) === parseMoneyCents(attempt.request.expectedTotal)) {
          resultConfirmed = true
          const result = response.result
          await navigator.locks.request(checkoutStorageKey(shop.id, userId), () => {
            const book = readCheckoutBook(window.localStorage, shop.id, userId)
            saveCheckoutBook(window.localStorage, shop.id, userId,
              putCheckout(book, attemptId, completeCheckoutEntry(book.attempts[attemptId], attempt, result)))
          })
          receiptAttemptRef.current = attemptId
          setReceipt(result)
          pendingRef.current = null
          setPendingCheckout(null)
          notifyCheckoutChange()
          void queryClient.invalidateQueries({ queryKey: ['open-cash-sessions', shop.id, userId] })
          void queryClient.invalidateQueries({ queryKey: ['pos-stock', shop.id] })
          void queryClient.invalidateQueries({ queryKey: ['pos-card-stock', shop.id] })
          return
        }
        if (response.status !== 'not-recorded') throw new Error('Invalid response')
        resultConfirmed = true
        const recoveredCart = await navigator.locks.request(checkoutStorageKey(shop.id, userId), () =>
          saveNotRecordedRecovery(window.localStorage, window.sessionStorage, shop.id, userId,
            attemptId, attempt, window.crypto.randomUUID()))
        cartRef.current = recoveredCart.cart
        cartAttemptRef.current = recoveredCart.attemptId
        cartNeedsReviewRef.current = recoveredCart.needsReview
        setCartNeedsReview(recoveredCart.needsReview)
        activeAttemptRef.current = null
        pendingRef.current = null
        setPendingCheckout(null)
        setCart(recoveredCart.cart)
        paymentConfirmedRef.current = false
        confirmedCartRef.current = null
        setPaymentConfirmed(false)
        setCheckoutMessage(recoveredCart.needsReview
          ? 'The sale was not recorded. Another saved cart needs a manager to review it.'
          : 'The sale was not recorded. Check the cart and resolve any payment already received before continuing.')
        notifyCheckoutChange()
      })
    } catch (error) {
      setCheckoutMessage(resultConfirmed
        ? 'The result could not be saved safely. Check browser storage, then press Check sale result again. Do not clear browser data or take payment again.'
        : `The sale result is not confirmed.${error instanceof ApiClientError ? ` ${error.message}` : ''} Keep this cart and ask for help. Do not take payment again.`)
    } finally {
      submittingRef.current = false
      setSubmitting(false)
    }
  }

  async function finishReceipt() {
    if (submittingRef.current || storageError || !receipt || !receiptAttemptRef.current) return
    try {
      const attemptId = receiptAttemptRef.current
      const savedCart = clearReceiptCart(window.sessionStorage, shop.id, userId, attemptId)
      const book = readCheckoutBook(window.localStorage, shop.id, userId)
      const needsReview = savedCart.needsReview
        && (savedCart.legacyGeneration !== null || !(savedCart.attemptId && book.attempts[savedCart.attemptId]))
      cartNeedsReviewRef.current = needsReview
      setCartNeedsReview(needsReview)
      cartRef.current = savedCart.cart
      cartAttemptRef.current = savedCart.attemptId
      setCart(savedCart.cart)
      saveActiveCheckout(window.sessionStorage, shop.id, userId, { attemptId, acknowledged: true })
      activeAttemptRef.current = null
      receiptAttemptRef.current = null
      setReceipt(null)
      setReceiptIsCopy(false)
      setPrintError('')
      setCheckoutMessage('')
      focusBarcode()
    } catch {
      setStorageError(true)
      setCheckoutMessage('The receipt could not be saved safely. Ask for help before starting another sale.')
    }
  }

  function openLegacyCheckout() {
    if (!legacyPendingId || pendingRef.current || submittingRef.current || receipt) return
    try {
      const entry = readCheckoutBook(window.localStorage, shop.id, userId).attempts[legacyPendingId]
      if (!entry) throw new Error('Earlier checkout is missing.')
      saveActiveCheckout(window.sessionStorage, shop.id, userId, { attemptId: legacyPendingId, acknowledged: false })
      activeAttemptRef.current = legacyPendingId
      if (entry.completed) {
        receiptAttemptRef.current = legacyPendingId
        setReceiptIsCopy(true)
        setPrintError('')
        setReceipt(entry.completed.result)
      } else if (entry.pending) {
        pendingRef.current = entry.pending
        cartRef.current = entry.pending.cart
        setCart(entry.pending.cart)
        setPendingCheckout(entry.pending)
      }
    } catch {
      setStorageError(true)
      setCheckoutMessage('The earlier checkout could not be opened safely. Ask for help.')
    }
  }

  function openSavedReceipt(attemptId: string, result: CheckoutResult) {
    if (pendingRef.current || submittingRef.current || editCountRef.current || receipt) return
    try {
      saveActiveCheckout(window.sessionStorage, shop.id, userId, { attemptId, acknowledged: false })
      activeAttemptRef.current = attemptId
      receiptAttemptRef.current = attemptId
      setReceiptIsCopy(true)
      setPrintError('')
      setReceipt(result)
      setShowSavedReceipts(false)
    } catch {
      setStorageError(true)
      setCheckoutMessage('The receipt could not be opened safely. Ask for help.')
    }
  }

  function printCurrentReceipt(markCopyAfter: boolean) {
    setPrintError('')
    try {
      window.print()
      if (markCopyAfter) setReceiptIsCopy(true)
    } catch {
      setPrintError('Could not open the print dialog. Your sale is saved safely — please try printing again.')
    }
  }

  function applyCashAmount(value: string) {
    paymentInputsRef.current.cashReceived = value
    setCashReceived(value)
  }

  // Keyboard shortcuts for fast billing (never fire when locked or submitting).
  const shortcutStateRef = useRef({ locked, canSubmitNewSale, paymentMethod, completeCheckout })
  useEffect(() => {
    shortcutStateRef.current = { locked, canSubmitNewSale, paymentMethod, completeCheckout }
  })

  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === 'F2') {
        event.preventDefault()
        if (!shortcutStateRef.current.locked) barcodeInput.current?.focus()
      } else if (event.key === 'F3') {
        event.preventDefault()
        searchInput.current?.focus()
      } else if (event.key === 'F4') {
        event.preventDefault()
        if (!shortcutStateRef.current.locked && shortcutStateRef.current.paymentMethod === 'CASH') {
          cashInput.current?.focus()
        }
      } else if (event.key === 'F8') {
        event.preventDefault()
        if (shortcutStateRef.current.canSubmitNewSale) {
          void shortcutStateRef.current.completeCheckout()
        }
      } else if (event.key === 'Escape') {
        setShowSavedReceipts(false)
        setPreviewSample(null)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [])

  const changeState = cashCents !== null && subtotalCents !== null && cashReceived.trim() !== ''
    ? cashCents >= subtotalCents ? 'ready' : 'short'
    : 'idle'

  const payButtonLabel = submitting
    ? 'Checking sale…'
    : pendingCheckout
      ? 'Check sale result'
      : subtotalCents !== null && cart.length > 0
        ? `Pay ${formatRsCents(subtotalCents)}`
        : 'Pay'

  return (
    <section className="pos-screen" aria-labelledby="pos-heading">
      <div className="pos-header-bar">
        <div className="pos-header-title">
          <h1 id="pos-heading">Billing</h1>
          <span className="text-sm font-medium text-[#475569] truncate">{shop.name}</span>
        </div>
        <div className="pos-header-actions">
          <div className="pos-shortcut-hints" aria-hidden="true">
            <span><kbd className="pos-kbd">F2</kbd> Scan</span>
            <span><kbd className="pos-kbd">F3</kbd> Search</span>
            <span><kbd className="pos-kbd">F4</kbd> Cash</span>
            <span><kbd className="pos-kbd">F8</kbd> Pay</span>
          </div>
          {savedReceipts.length > 0 && !pendingCheckout && !receipt && (
            <Button
              type="button"
              variant="secondary"
              size="small"
              disabled={submitting || editing}
              onClick={() => setShowSavedReceipts(true)}
            >
              <ReceiptIcon size={16} />
              <span>Receipts ({savedReceipts.length})</span>
            </Button>
          )}
          {!receipt && (
            <Button
              type="button"
              variant="secondary"
              size="small"
              disabled={submitting}
              onClick={() => {
                setPrintError('')
                setPreviewSample('single')
              }}
            >
              <PrinterIcon size={16} />
              <span>Print test</span>
            </Button>
          )}
        </div>
      </div>

      <div className="pos-grid-layout">
        {/* LEFT PANE: Lookup + Categories + Product Grid */}
        <div className="pos-left-pane">
          <section className="pos-lookup-card" aria-label="Find products">
            <div className="pos-lookup-row">
              <form onSubmit={submitBarcode} className="pos-input-group">
                <label htmlFor="pos-barcode">
                  <span>Scan barcode</span>
                  <span className="pos-kbd" aria-hidden="true">F2</span>
                </label>
                <div className="pos-input-wrap">
                  <span className="pos-input-icon"><BarcodeIcon size={18} /></span>
                  <input
                    ref={barcodeInput}
                    id="pos-barcode"
                    type="text"
                    className="pos-text-input is-barcode"
                    value={barcode}
                    autoFocus
                    autoComplete="off"
                    placeholder="Scan barcode & press Enter"
                    disabled={isLookingUpBarcode || locked}
                    onChange={(event) => setBarcode(event.target.value)}
                  />
                  <Button
                    type="submit"
                    size="default"
                    disabled={isLookingUpBarcode || locked || barcode.trim().length === 0}
                  >
                    {isLookingUpBarcode ? 'Adding…' : 'Add'}
                  </Button>
                </div>
              </form>

              <div className="pos-input-group">
                <label htmlFor="pos-product-search">
                  <span>Search products</span>
                  <span className="pos-kbd" aria-hidden="true">F3</span>
                </label>
                <div className="pos-input-wrap">
                  <span className="pos-input-icon"><SearchIcon size={18} /></span>
                  <input
                    ref={searchInput}
                    id="pos-product-search"
                    type="search"
                    className={productSearch ? 'pos-text-input has-clear' : 'pos-text-input'}
                    value={productSearch}
                    placeholder="Name, SKU or barcode"
                    onChange={(event) => {
                      setProductSearch(event.target.value)
                      setProductPageCount(1)
                      setFeedback(null)
                    }}
                  />
                  {productSearch && (
                    <button
                      type="button"
                      className="pos-clear-btn"
                      aria-label="Clear search"
                      onClick={() => {
                        setProductSearch('')
                        setProductPageCount(1)
                        searchInput.current?.focus()
                      }}
                    >
                      <XIcon size={18} />
                    </button>
                  )}
                </div>
              </div>
            </div>

            {feedback && (
              <Alert
                tone={feedback.type === 'error' ? 'danger' : feedback.type === 'success' ? 'success' : 'info'}
                className="py-2"
              >
                {feedback.message}
              </Alert>
            )}
          </section>

          <section className="pos-catalog-card" aria-labelledby="pos-products-heading">
            <h2 id="pos-products-heading" className="sr-only">Products</h2>
            {categoryPageError ? (
              <Alert tone="danger">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span>{requestError(categoryPageError, 'categories')}</span>
                  <Button
                    type="button"
                    size="small"
                    variant="secondary"
                    onClick={() => {
                      if (categoriesQuery.isError) {
                        void categoriesQuery.refetch()
                        return
                      }
                      additionalCategoryQueries
                        .filter((query) => query.isError)
                        .forEach((query) => { void query.refetch() })
                    }}
                  >
                    Retry
                  </Button>
                </div>
              </Alert>
            ) : (
              <div className="pos-category-strip" role="group" aria-label="Filter products by category">
                <button
                  type="button"
                  className={activeCategoryId === '' ? 'pos-cat-chip is-selected' : 'pos-cat-chip'}
                  aria-pressed={activeCategoryId === ''}
                  onClick={() => {
                    setActiveCategoryId('')
                    setProductPageCount(1)
                  }}
                >
                  All products
                </button>
                {categories.map((category) => (
                  <button
                    type="button"
                    key={category.id}
                    className={activeCategoryId === category.id ? 'pos-cat-chip is-selected' : 'pos-cat-chip'}
                    aria-pressed={activeCategoryId === category.id}
                    onClick={() => {
                      setActiveCategoryId(category.id)
                      setProductPageCount(1)
                    }}
                  >
                    {category.name}
                  </button>
                ))}
                {categories.length < categoryTotal && (
                  <Button
                    type="button"
                    size="small"
                    variant="secondary"
                    disabled={categoryPagesLoading}
                    onClick={() => setCategoryPageCount((current) => current + 1)}
                  >
                    {categoryPagesLoading ? 'Loading…' : 'More'}
                  </Button>
                )}
              </div>
            )}

            <div className="pos-products-meta">
              <span aria-live="polite">
                {searchIsDebouncing
                  ? 'Updating search…'
                  : productsQuery.isFetching || productPagesLoading
                    ? debouncedSearch ? 'Searching products…' : 'Loading products…'
                    : productsQuery.data
                      ? `${productTotal} ${productTotal === 1 ? 'product' : 'products'}`
                      : ''}
              </span>
              {categoriesQuery.isPending && <span>Loading categories…</span>}
            </div>

            <div className="pos-products-scroll">
              {productsQuery.isError && (
                <Alert tone="danger">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span>{requestError(productsQuery.error, 'products')}</span>
                    <Button type="button" size="small" variant="secondary" onClick={() => { void productsQuery.refetch() }}>
                      Retry
                    </Button>
                  </div>
                </Alert>
              )}
              {!productsQuery.isError && productPageError && (
                <Alert tone="danger" className="mb-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span>{requestError(productPageError, 'products')}</span>
                    <Button
                      type="button"
                      size="small"
                      variant="secondary"
                      onClick={() => additionalProductQueries
                        .filter((query) => query.isError)
                        .forEach((query) => { void query.refetch() })}
                    >
                      Retry
                    </Button>
                  </div>
                </Alert>
              )}
              {!searchIsDebouncing && !productsQuery.isError && productsQuery.data && visibleProducts.length === 0 && (
                <div className="pos-cart-empty">
                  <SearchIcon size={28} className="text-[#64748b]" />
                  <strong>No products found</strong>
                  <span>
                    {debouncedSearch
                      ? 'Try a different product name, SKU, or barcode.'
                      : activeCategoryId
                        ? 'There are no active products in this category.'
                        : 'No active products to show yet.'}
                  </span>
                </div>
              )}
              {!searchIsDebouncing && visibleProducts.length > 0 && (
                <>
                  <ul className="pos-product-grid" aria-label="Products">
                    {visibleProducts.map((product, index) => {
                      const stockQueryResult = productStockQueries[Math.floor(index / stockPageSize)]
                      const stock = stockQueryResult?.isError ? undefined
                        : stockQueryResult?.data?.find((item) => item.product.id === product.id)
                      const stockUnits = stock?.stockInitialized ? stockQuantityUnits(stock.saleableQuantity) : null
                      const isOut = Boolean(stock && (!stock.stockInitialized || stockUnits === 0n))
                      const unit = getUnitLabel(product.baseUnit)
                      const inCartQty = cartQtyById.get(product.id)

                      const stockBadge = stock
                        ? stock.stockInitialized
                          ? stockUnits === 0n
                            ? <Badge tone="danger" icon={<AlertCircleIcon size={12} />}>Out of stock</Badge>
                            : <Badge tone="success" icon={<CheckCircleIcon size={12} />}>{formatStockQty(stock.saleableQuantity)} {unit}</Badge>
                          : <Badge tone="neutral" icon={<InfoIcon size={12} />}>No stock entered</Badge>
                        : stockQueryResult?.isPending
                          ? <Badge tone="neutral">Checking…</Badge>
                          : <Badge tone="warning" icon={<AlertCircleIcon size={12} />}>Stock unavailable</Badge>

                      const ariaStock = stock
                        ? stock.stockInitialized
                          ? `${formatStockQty(stock.saleableQuantity)} ${unit} available`
                          : 'Stock not entered'
                        : stockQueryResult?.isPending ? 'Checking stock' : 'Stock unavailable'

                      return (
                        <li key={product.id}>
                          <button
                            type="button"
                            className={`pos-product-card${isOut ? ' is-out' : ''}${inCartQty ? ' is-in-cart' : ''}`}
                            disabled={isLookingUpBarcode || locked}
                            aria-label={`Add ${product.name}, ${formatUnitPrice(product.defaultSellingPrice)} per ${unit}, ${ariaStock}`}
                            onClick={() => addSearchResult(product)}
                          >
                            <div className="w-full flex items-start justify-between gap-1.5">
                              <span className="pos-product-name">{product.name}</span>
                              {inCartQty && (
                                <span className="shrink-0 rounded-full bg-[#1e40af] px-2 py-0.5 text-xs font-bold text-white tabular-nums">
                                  {inCartQty}
                                </span>
                              )}
                            </div>
                            <div className="w-full space-y-1.5">
                              <div className="flex items-baseline gap-1">
                                <span className="pos-product-price">{formatUnitPrice(product.defaultSellingPrice)}</span>
                                <span className="pos-product-unit">/ {unit}</span>
                              </div>
                              <div>{stockBadge}</div>
                            </div>
                          </button>
                        </li>
                      )
                    })}
                  </ul>
                  {productStockQueries.some((query) => query.isError) && (
                    <Alert tone="warning" className="mt-3">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span>Could not load some stock levels. Check your connection.</span>
                        <Button
                          type="button"
                          size="small"
                          variant="secondary"
                          onClick={() => productStockQueries
                            .filter((query) => query.isError)
                            .forEach((query) => { void query.refetch() })}
                        >
                          Retry
                        </Button>
                      </div>
                    </Alert>
                  )}
                  {visibleProducts.length < productTotal && (
                    <div className="mt-3 flex justify-center">
                      <Button
                        type="button"
                        variant="secondary"
                        disabled={productPagesLoading || productsQuery.isFetching || Boolean(productPageError)}
                        onClick={() => setProductPageCount((current) => current + 1)}
                      >
                        {productPagesLoading ? 'Loading products…' : 'Load more products'}
                      </Button>
                    </div>
                  )}
                </>
              )}
            </div>
          </section>
        </div>

        {/* RIGHT PANE: Cart + Pinned Payment Summary */}
        <aside className="pos-right-pane" aria-label="Current bill and payment">
          <div className="pos-cart-header">
            <h2 id="pos-cart-heading">
              <span>Cart</span>
              <Badge tone={cart.length > 0 ? 'info' : 'neutral'} className="tabular-nums">
                {cart.length} {cart.length === 1 ? 'item' : 'items'}
              </Badge>
            </h2>
            {cart.length > 0 && !locked && (
              <Button
                type="button"
                variant="dangerOutline"
                size="small"
                onClick={() => setConfirmClearOpen(true)}
              >
                <TrashIcon size={15} />
                <span>Clear</span>
              </Button>
            )}
          </div>

          <div className="pos-cart-scroll">
            {cart.length === 0 ? (
              <div className="pos-cart-empty">
                <BarcodeIcon size={32} className="text-[#64748b]" />
                <strong>Cart is empty</strong>
                <span>Scan a barcode or tap a product to add it to this bill.</span>
              </div>
            ) : (
              <ul className="pos-cart-list" aria-label="Items in the current bill">
                {cart.map((line, index) => {
                  const lineTotal = lineTotals[index]
                  const stock = cartStockQueries[index]?.data
                  const available = stock?.stockInitialized ? stock.saleableQuantity : stock ? '0' : undefined
                  const stockIssue = !pendingCheckout && stock && !stockChangeAllowed('0', line.quantity, available)
                    ? stockMessage(line.product, stock) : ''
                  const quantityMessage = quantityMessages[line.product.id] || stockIssue
                  const quantityIsValid = parseQuantityUnits(
                    line.quantity,
                    line.product.quantityPrecision,
                  ) !== null
                  const lowerQuantity = subtractOneBaseUnit(line.quantity, line.product.quantityPrecision)
                  const unit = getUnitLabel(line.product.baseUnit)

                  return (
                    <li className="pos-cart-item" key={line.product.id}>
                      <div className="pos-cart-item-info">
                        <div className="pos-cart-item-name">{line.product.name}</div>
                        <div className="pos-cart-item-meta">
                          {formatUnitPrice(line.product.defaultSellingPrice)} / {unit}
                        </div>
                      </div>
                      <div className="pos-cart-item-total">
                        {lineTotal === null ? '—' : formatRsCents(lineTotal)}
                      </div>
                      <div className="pos-cart-item-controls">
                        <div className="pos-qty-stepper">
                          <button
                            type="button"
                            className="pos-qty-btn"
                            disabled={locked || lowerQuantity === null}
                            aria-label={`Decrease quantity for ${line.product.name}`}
                            onClick={() => { if (lowerQuantity !== null) updateQuantity(line.product.id, lowerQuantity) }}
                          >
                            <MinusIcon size={16} />
                          </button>
                          <input
                            className="pos-qty-input"
                            type="text"
                            inputMode="decimal"
                            value={line.quantity}
                            maxLength={15}
                            disabled={locked}
                            aria-label={`Quantity for ${line.product.name}`}
                            aria-invalid={!quantityIsValid || Boolean(quantityMessage)}
                            onChange={(event) => updateQuantity(line.product.id, event.target.value)}
                          />
                          <button
                            type="button"
                            className="pos-qty-btn"
                            disabled={locked || !quantityIsValid}
                            aria-label={`Increase quantity for ${line.product.name}`}
                            onClick={() => {
                              const next = addOneBaseUnit(line.quantity, line.product.quantityPrecision)
                              if (next !== null) updateQuantity(line.product.id, next)
                            }}
                          >
                            <PlusIcon size={16} />
                          </button>
                        </div>
                        <Button
                          type="button"
                          size="small"
                          variant="dangerOutline"
                          aria-label={`Remove ${line.product.name}`}
                          disabled={locked}
                          onClick={() => removeProduct(line.product.id)}
                        >
                          <TrashIcon size={15} />
                          <span>Remove</span>
                        </Button>
                      </div>
                      {!quantityIsValid && (
                        <div className="pos-cart-item-error">
                          {quantityError(line.product.quantityPrecision)}
                        </div>
                      )}
                      {quantityMessage && (
                        <div className="pos-cart-item-error" role="alert">{quantityMessage}</div>
                      )}
                      {!pendingCheckout && cartStockQueries[index]?.isError && (
                        <div className="pos-cart-item-error flex flex-wrap items-center gap-2" role="alert">
                          <span>Could not check stock. Check your connection.</span>
                          <Button type="button" size="small" variant="secondary" onClick={() => { void cartStockQueries[index].refetch() }}>
                            Retry
                          </Button>
                        </div>
                      )}
                    </li>
                  )
                })}
              </ul>
            )}
          </div>

          <div className="pos-checkout-footer">
            <div className="pos-summary-totals">
              <div className="pos-summary-line">
                <span>Subtotal</span>
                <strong>{subtotalCents === null ? 'Check quantities' : formatRsCents(subtotalCents)}</strong>
              </div>
              <div className="pos-total-due-box">
                <span className="pos-total-due-label">Total due</span>
                <span className="pos-total-due-amount">
                  {subtotalCents === null ? '—' : formatRsCents(subtotalCents)}
                </span>
              </div>
            </div>

            <fieldset className="pos-pay-methods" disabled={locked}>
              <legend className="sr-only">Payment method</legend>
              {([
                ['CASH', 'Cash'],
                ['CARD', 'Card'],
                ['BANK_TRANSFER', 'Bank'],
                ['QR', 'QR'],
              ] as const).map(([value, label]) => (
                <label
                  className={paymentMethod === value ? 'pos-pay-method is-selected' : 'pos-pay-method'}
                  key={value}
                >
                  <input
                    type="radio"
                    name="payment-method"
                    value={value}
                    checked={paymentMethod === value}
                    onChange={() => {
                      paymentInputsRef.current.method = value
                      paymentInputsRef.current.reference = ''
                      setPaymentMethod(value)
                      paymentConfirmedRef.current = false
                      confirmedCartRef.current = null
                      setPaymentConfirmed(false)
                      setReference('')
                    }}
                  />
                  <PaymentIcon method={value} />
                  <span>{label}</span>
                </label>
              ))}
            </fieldset>

            {!pendingCheckout && paymentMethod === 'CASH' && (
              <div className="pos-cash-section">
                <div className="pos-session-row">
                  {sessionsQuery.isPending && <span className="text-[#475569]" role="status">Checking cash session…</span>}
                  {sessionsQuery.isError && (
                    <span className="font-semibold text-[#991b1b]" role="alert">
                      {requestError(sessionsQuery.error, 'cash sessions')}
                    </span>
                  )}
                  {sessionsQuery.data && shop.role === 'CASHIER' && (
                    eligibleSession
                      ? <Badge tone="success" icon={<CheckCircleIcon size={12} />}>Drawer: {eligibleSession.cashierName}</Badge>
                      : <Badge tone="warning" icon={<AlertCircleIcon size={12} />}>No open cash session</Badge>
                  )}
                  {sessionsQuery.data && shop.role !== 'CASHIER' && (
                    sessionsQuery.data.cashSessions.length > 0 ? (
                      <select
                        id="cash-session"
                        aria-label="Open cash session"
                        className="pos-session-select"
                        value={cashSessionId}
                        disabled={locked}
                        onChange={(event) => {
                          paymentInputsRef.current.cashSessionId = event.target.value
                          setCashSessionId(event.target.value)
                        }}
                      >
                        <option value="">Choose cash session…</option>
                        {sessionsQuery.data.cashSessions.map((session) => (
                          <option key={session.id} value={session.id}>{session.cashierName}</option>
                        ))}
                      </select>
                    ) : (
                      <Badge tone="warning" icon={<AlertCircleIcon size={12} />}>No open cash session</Badge>
                    )
                  )}
                  <button
                    type="button"
                    className="inline-flex min-h-9 items-center gap-1 rounded-md border border-[#cbd5e1] bg-white px-2.5 text-xs font-semibold text-[#334155] hover:bg-[#f1f5f9]"
                    disabled={locked || sessionsQuery.isFetching}
                    onClick={() => { void sessionsQuery.refetch() }}
                    aria-label="Refresh cash sessions"
                  >
                    <RefreshIcon size={13} />
                    <span>Refresh</span>
                  </button>
                </div>

                <div className="pos-cash-input-row">
                  <div className="pos-cash-field">
                    <label htmlFor="cash-received" className="sr-only">Cash received (Rs.)</label>
                    <span className="pos-cash-prefix" aria-hidden="true">Rs.</span>
                    <input
                      ref={cashInput}
                      id="cash-received"
                      className="pos-cash-input"
                      type="text"
                      inputMode="decimal"
                      placeholder="0.00"
                      value={cashReceived}
                      disabled={locked}
                      onChange={(event) => applyCashAmount(event.target.value)}
                    />
                  </div>
                  <div
                    className={`pos-change-box${changeState === 'ready' ? ' is-ready' : changeState === 'short' ? ' is-short' : ''}`}
                    aria-live="polite"
                  >
                    <span className="pos-change-label">
                      {changeState === 'short' ? 'Short' : 'Change due'}
                    </span>
                    <span className="pos-change-value">
                      {changeState === 'ready' && cashCents !== null && subtotalCents !== null
                        ? formatRsCents(cashCents - subtotalCents)
                        : changeState === 'short' && cashCents !== null && subtotalCents !== null
                          ? formatRsCents(subtotalCents - cashCents)
                          : '—'}
                    </span>
                  </div>
                </div>

                <div className="pos-quick-cash" role="group" aria-label="Quick cash amounts">
                  <button
                    type="button"
                    className="pos-quick-cash-btn is-exact"
                    disabled={locked || subtotalCents === null || subtotalCents <= 0n}
                    onClick={() => {
                      if (subtotalCents !== null && subtotalCents > 0n) {
                        applyCashAmount(centsToDecimal(subtotalCents))
                      }
                    }}
                  >
                    Exact
                  </button>
                  {quickCashAmounts.map((amount) => (
                    <button
                      type="button"
                      key={amount}
                      className="pos-quick-cash-btn"
                      disabled={locked}
                      onClick={() => applyCashAmount(String(amount))}
                    >
                      {amount.toLocaleString('en-US')}
                    </button>
                  ))}
                </div>

                {cashReceived && (cashCents === null || cashCents <= 0n) && (
                  <p className="text-xs font-semibold text-[#991b1b] m-0" role="alert">
                    Enter a valid cash amount greater than zero.
                  </p>
                )}
              </div>
            )}

            {!pendingCheckout && paymentMethod !== 'CASH' && (
              <div className="pos-noncash-section">
                <div>
                  <label htmlFor="payment-reference" className="sr-only">Payment reference (optional)</label>
                  <input
                    id="payment-reference"
                    className="pos-ref-input"
                    placeholder="Payment reference (optional)"
                    value={reference}
                    maxLength={128}
                    disabled={locked}
                    onChange={(event) => {
                      paymentInputsRef.current.reference = event.target.value
                      setReference(event.target.value)
                    }}
                  />
                </div>
                <label className={paymentConfirmed ? 'pos-confirm-check is-checked' : 'pos-confirm-check'}>
                  <input
                    type="checkbox"
                    checked={paymentConfirmed}
                    disabled={locked}
                    onChange={(event) => {
                      paymentConfirmedRef.current = event.target.checked
                      confirmedCartRef.current = event.target.checked ? cart : null
                      setPaymentConfirmed(event.target.checked)
                    }}
                  />
                  <span>I received the {paymentLabels[paymentMethod].toLowerCase()} payment</span>
                </label>
              </div>
            )}

            {pendingCheckout && (
              <Alert tone="warning" className="py-2">
                Sale not confirmed yet ({paymentLabels[pendingCheckout.request.payment.method]} · {formatUnitPrice(pendingCheckout.request.expectedTotal)}). Check the result below. Do not take payment again.
              </Alert>
            )}
            {storageError && (
              <Alert tone="danger" className="py-2">
                Saved checkout could not be read safely. Check browser storage and reload Billing. Do not clear browser data or take payment again.
              </Alert>
            )}
            {cartNeedsReview && !pendingCheckout && !receipt && (
              <Alert tone="danger" className="py-2">
                <div className="flex flex-col gap-2">
                  <span>This older saved cart needs a manager to check it before starting another sale.</span>
                  {legacyPendingId && (
                    <Button type="button" size="small" variant="secondary" onClick={openLegacyCheckout}>
                      Review earlier checkout
                    </Button>
                  )}
                </div>
              </Alert>
            )}
            {checkoutMessage && (
              <Alert tone={checkoutMessage.startsWith('Prices updated.') ? 'success' : 'danger'} className="py-2">
                {checkoutMessage}
              </Alert>
            )}
            {needsPriceRefresh && (
              <Button
                type="button"
                variant="secondary"
                disabled={locked || refreshingPrices}
                onClick={() => { void refreshCartPrices() }}
              >
                {refreshingPrices ? 'Updating prices…' : 'Refresh cart prices'}
              </Button>
            )}

            <Button
              type="button"
              variant={pendingCheckout ? 'default' : 'success'}
              size="lg"
              className="w-full tabular-nums"
              disabled={submitting || editing || storageError || refreshingPrices || Boolean(receipt)
                || (!pendingCheckout && (cart.length === 0 || needsPriceRefresh || cartNeedsReview))}
              onClick={() => { void (pendingCheckout ? checkSaleResult() : completeCheckout()) }}
            >
              {payButtonLabel}
            </Button>
          </div>
        </aside>
      </div>

      {/* Receipt Modal + Print Portal (pure black-and-white thermal layout) */}
      {receipt && (
        <>
          <ReceiptPrintPortal
            result={receipt}
            shopName={shop.name}
            shopCode={shop.code}
            cashierName={cashierName}
            paperWidth={previewWidth}
            isCopy={receiptIsCopy}
          />
          <div className="pos-modal-backdrop" role="presentation">
            <section
              className="pos-modal-card pos-receipt"
              role="dialog"
              aria-modal="true"
              aria-labelledby="receipt-heading"
            >
              <div className="flex items-center justify-between gap-2 border-b border-[#e2e8f0] px-5 py-3.5">
                <div className="flex items-center gap-2 text-[#166534]">
                  <CheckCircleIcon size={22} />
                  <div>
                    <h2 id="receipt-heading" className="m-0 text-base font-bold text-[#0f172a]">
                      {receiptIsCopy ? 'Receipt copy' : 'Sale completed'}
                    </h2>
                    <p className="m-0 text-xs font-medium text-[#475569]">
                      Bill #{receipt.sale.receiptNumber} · Ready to print ({previewWidth})
                    </p>
                  </div>
                </div>
              </div>
              {printError && (
                <div className="px-4 pt-3">
                  <Alert tone="warning" className="py-2">{printError}</Alert>
                </div>
              )}
              <div className="pos-receipt-preview-stage">
                <div className="pos-receipt-preview-paper">
                  <ThermalReceipt
                    result={receipt}
                    shopName={shop.name}
                    shopCode={shop.code}
                    cashierName={cashierName}
                    paperWidth={previewWidth}
                    isCopy={receiptIsCopy}
                  />
                </div>
              </div>
              <div className="pos-receipt-actions">
                <Button
                  type="button"
                  variant="secondary"
                  className="flex-1"
                  onClick={() => printCurrentReceipt(true)}
                >
                  <PrinterIcon size={18} />
                  <span>{receiptIsCopy ? 'Reprint (COPY)' : 'Print receipt'}</span>
                </Button>
                <Button
                  type="button"
                  variant="success"
                  className="flex-1"
                  disabled={submitting || storageError}
                  onClick={() => { void finishReceipt() }}
                >
                  Done · Next sale
                </Button>
              </div>
            </section>
          </div>
        </>
      )}

      {/* Printer Test Preview Modal (strictly isolated sample data, never saved) */}
      {previewSample && !receipt && (() => {
        const sample = buildSampleReceipt(previewSample, shop.id)
        return (
          <>
            <ReceiptPrintPortal
              result={sample}
              shopName={shop.name}
              shopCode={shop.code}
              cashierName={cashierName}
              paperWidth={previewWidth}
              isPreview
            />
            <div className="pos-modal-backdrop" role="presentation" onClick={() => setPreviewSample(null)}>
              <section
                className="pos-modal-card max-w-xl"
                role="dialog"
                aria-modal="true"
                aria-labelledby="print-preview-heading"
                onClick={(event) => event.stopPropagation()}
              >
                <div className="flex items-center justify-between gap-2 border-b border-[#e2e8f0] px-5 py-3.5">
                  <div>
                    <h2 id="print-preview-heading" className="m-0 text-base font-bold text-[#0f172a]">
                      Receipt Print Preview (Test Only)
                    </h2>
                    <p className="m-0 text-xs font-medium text-[#475569]">
                      Check alignment and wrapping before printing real customer bills.
                    </p>
                  </div>
                  <button
                    type="button"
                    className="flex min-h-11 min-w-11 items-center justify-center rounded-lg text-[#475569] hover:bg-[#f1f5f9]"
                    aria-label="Close print preview"
                    onClick={() => setPreviewSample(null)}
                  >
                    <XIcon size={20} />
                  </button>
                </div>
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#e2e8f0] bg-[#f8fafc] px-4 py-2.5">
                  <div className="flex flex-wrap gap-1.5" role="group" aria-label="Sample receipt">
                    {([
                      ['single', '1 item'],
                      ['thirty', '30 items'],
                      ['long', 'Long + Sinhala/Tamil'],
                    ] as const).map(([key, label]) => (
                      <Button
                        key={key}
                        type="button"
                        size="small"
                        variant={previewSample === key ? 'default' : 'secondary'}
                        onClick={() => setPreviewSample(key)}
                      >
                        {label}
                      </Button>
                    ))}
                  </div>
                  <div className="flex gap-1.5" role="group" aria-label="Paper width">
                    {(['80mm', '58mm'] as const).map((width) => (
                      <Button
                        key={width}
                        type="button"
                        size="small"
                        variant={previewWidth === width ? 'default' : 'secondary'}
                        onClick={() => setPreviewWidth(width)}
                      >
                        {width}
                      </Button>
                    ))}
                  </div>
                </div>
                {printError && (
                  <div className="px-4 pt-3">
                    <Alert tone="warning" className="py-2">{printError}</Alert>
                  </div>
                )}
                <div className="pos-receipt-preview-stage">
                  <div className="pos-receipt-preview-paper">
                    <ThermalReceipt
                      result={sample}
                      shopName={shop.name}
                      shopCode={shop.code}
                      cashierName={cashierName}
                      paperWidth={previewWidth}
                      isPreview
                    />
                  </div>
                </div>
                <div className="pos-receipt-actions">
                  <Button type="button" variant="secondary" className="flex-1" onClick={() => setPreviewSample(null)}>
                    Close
                  </Button>
                  <Button type="button" className="flex-1" onClick={() => printCurrentReceipt(false)}>
                    <PrinterIcon size={18} />
                    <span>Print test ({previewWidth})</span>
                  </Button>
                </div>
              </section>
            </div>
          </>
        )
      })()}

      {/* Saved Receipts Modal */}
      {showSavedReceipts && !pendingCheckout && !receipt && (
        <div className="pos-modal-backdrop" role="presentation" onClick={() => setShowSavedReceipts(false)}>
          <div
            className="pos-modal-card"
            role="dialog"
            aria-modal="true"
            aria-labelledby="saved-receipts-heading"
            onClick={(event) => event.stopPropagation()}
          >
            <div className="flex items-center justify-between border-b border-[#e2e8f0] px-5 py-4">
              <h2 id="saved-receipts-heading" className="m-0 text-lg font-bold text-[#0f172a]">
                Saved receipts
              </h2>
              <button
                type="button"
                className="flex min-h-11 min-w-11 items-center justify-center rounded-lg text-[#475569] hover:bg-[#f1f5f9]"
                aria-label="Close saved receipts"
                onClick={() => setShowSavedReceipts(false)}
              >
                <XIcon size={20} />
              </button>
            </div>
            <ul className="m-0 p-4 list-none space-y-2 max-h-[60vh] overflow-y-auto">
              {savedReceipts.map(({ attemptId, result }) => (
                <li key={attemptId}>
                  <button
                    type="button"
                    className="flex min-h-12 w-full items-center justify-between gap-3 rounded-lg border border-[#cbd5e1] bg-white px-4 py-3 text-left hover:border-[#1e40af] hover:bg-[#eff6ff]"
                    onClick={() => openSavedReceipt(attemptId, result)}
                  >
                    <span className="font-semibold text-[#0f172a] tabular-nums">
                      Receipt #{result.sale.receiptNumber}
                    </span>
                    <span className="text-sm font-bold text-[#1e40af] tabular-nums">
                      {formatRs(result.sale.total)}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          </div>
        </div>
      )}

      <ConfirmDialog
        open={confirmClearOpen}
        title="Clear cart?"
        message={`This will remove all ${cart.length} ${cart.length === 1 ? 'item' : 'items'} from the current bill.`}
        confirmLabel="Clear cart"
        cancelLabel="Keep items"
        tone="danger"
        onConfirm={confirmClearCart}
        onCancel={() => setConfirmClearOpen(false)}
      />
    </section>
  )
}
