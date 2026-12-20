import { useEffect, useRef, useState, type FormEvent } from 'react'
import { useQueries, useQuery, useQueryClient } from '@tanstack/react-query'
import type { CategoryListQuery, ProductDto, ProductListQuery, Role, ShopDto } from '../../../../shared/api'
import { productSellingMethods } from '../../../../shared/product-selling-method'
import { Button } from '../../components/ui/button'
import { ApiClientError, apiRequest } from '../../lib/api'
import { getCategories } from '../categories/api'
import { categoryQueryKeys, useCategories } from '../categories/queries'
import { getProduct, getProducts } from '../products/api'
import { productQueryKeys } from '../products/queries'
import {
  addOneBaseUnit,
  calculateLineTotalCents,
  centsToDecimal,
  formatLkrCents,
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
const unitLabels = new Map<string, string>(
  productSellingMethods.flatMap(({ units }) => units.map(({ value, label }) => [value, label] as const)),
)

function quantityError(precision: number): string {
  return `Enter a quantity greater than zero with up to ${precision} decimal places.`
}

function formatUnitPrice(value: string): string {
  const cents = calculateLineTotalCents(value, '1', 0)
  return cents === null ? 'Price unavailable' : formatLkrCents(cents)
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
  const quantity = formatStockQuantity(stock.saleableQuantity)
  return `${product.name}: Only ${quantity} ${unitLabels.get(product.baseUnit) ?? product.baseUnit} available.`
}

function formatStockQuantity(value: string): string {
  return value.replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '')
}

export function PosPage({ shop, userId }: { shop: ShopDto & { role: Role }; userId: string }) {
  const queryClient = useQueryClient()
  const barcodeInput = useRef<HTMLInputElement>(null)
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
  const [savedReceipts, setSavedReceipts] = useState(savedCheckout.receipts)
  const [showSavedReceipts, setShowSavedReceipts] = useState(false)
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
      staleTime: 15_000,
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
    let stock: AvailableStock
    try {
      stock = await queryClient.fetchQuery(stockQuery(shop.id, product.id))
    } catch (error) {
      setFeedback({ type: 'error', message: requestError(error, `stock for ${product.name}`) })
      return false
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
      const result = await queryClient.fetchQuery({
        queryKey: productQueryKeys.list(query),
        queryFn: () => getProducts(query),
        staleTime: 30_000,
      })
      if (!mountedRef.current || lifecycle !== lifecycleRef.current) return
      const matches = result.products.filter((product) =>
        product.barcodes.some((alias) => alias.barcode === code),
      )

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
        barcodeInput.current?.focus()
      }
    }
  }

  function addSearchResult(product: ProductDto) {
    void addProductToCart(product)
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
      setCheckoutMessage('')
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
      setReceipt(result)
      setShowSavedReceipts(false)
    } catch {
      setStorageError(true)
      setCheckoutMessage('The receipt could not be opened safely. Ask for help.')
    }
  }

  return (
    <section className="workspace-section pos-page" aria-labelledby="pos-heading">
      <div className="section-heading">
        <div>
          <h2 id="pos-heading">New sale</h2>
          <p className="pos-shop-name">{shop.name}</p>
        </div>
      </div>

      <div className="pos-layout">
        <div className="pos-main-column">
          <section className="pos-lookup-panel" aria-label="Find products">
            <div className="pos-search-form">
              <label htmlFor="pos-product-search">Search products</label>
              <div className="pos-search-control">
                <input
                  id="pos-product-search"
                  type="search"
                  value={productSearch}
                  placeholder="Product name, SKU or barcode"
                  onChange={(event) => {
                    setProductSearch(event.target.value)
                    setProductPageCount(1)
                    setFeedback(null)
                  }}
                />
              </div>
            </div>
            <form className="pos-barcode-form" onSubmit={submitBarcode}>
              <label htmlFor="pos-barcode">Scan barcode</label>
              <div className="pos-barcode-control">
                <input
                  ref={barcodeInput}
                  id="pos-barcode"
                  type="text"
                  value={barcode}
                  autoFocus
                  autoComplete="off"
                  placeholder="Scan or type a barcode, then press Enter"
                  disabled={isLookingUpBarcode || locked}
                  onChange={(event) => setBarcode(event.target.value)}
                />
                <Button type="submit" disabled={isLookingUpBarcode || locked || barcode.trim().length === 0}>
                  {isLookingUpBarcode ? 'Looking up…' : 'Add item'}
                </Button>
              </div>
            </form>

            {feedback && (
              <p
                className={`pos-feedback is-${feedback.type}`}
                role={feedback.type === 'error' ? 'alert' : 'status'}
                aria-live="polite"
              >
                {feedback.message}
              </p>
            )}

          </section>

          <section className="pos-products-panel" aria-labelledby="pos-products-heading">
            <div className="pos-products-heading">
              <h3 id="pos-products-heading">Choose a product</h3>
              {productsQuery.data && (
                <span className="count-label" aria-live="polite">
                  {productTotal} {productTotal === 1 ? 'product' : 'products'}
                </span>
              )}
            </div>
            <div className="pos-category-heading">
              <span>Categories</span>
              {categoriesQuery.isPending && <span className="muted">Loading…</span>}
            </div>
            {categoryPageError && (
              <div className="pos-category-error" role="alert">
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
            )}
            {!categoryPageError && (
              <div className="pos-category-filter" role="group" aria-label="Filter products by category">
                <button
                  type="button"
                  className={`pos-category-button ${activeCategoryId === '' ? 'is-selected' : ''}`}
                  aria-pressed={activeCategoryId === ''}
                  onClick={() => {
                    setActiveCategoryId('')
                    setProductPageCount(1)
                  }}
                >
                  All Products
                </button>
                {categories.map((category) => (
                  <button
                    type="button"
                    key={category.id}
                    className={`pos-category-button ${activeCategoryId === category.id ? 'is-selected' : ''}`}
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
                    variant="secondary"
                    disabled={categoryPagesLoading || Boolean(categoryPageError)}
                    onClick={() => setCategoryPageCount((current) => current + 1)}
                  >
                    {categoryPagesLoading ? 'Loading…' : 'More categories'}
                  </Button>
                )}
              </div>
            )}

            {searchIsDebouncing && (
              <p className="pos-search-message muted" role="status">Updating product search…</p>
            )}
            {!searchIsDebouncing && (productsQuery.isFetching || productPagesLoading) && (
              <p className="pos-search-message muted" role="status">
                {debouncedSearch ? 'Searching products…' : 'Loading products…'}
              </p>
            )}
            {productsQuery.isError && (
              <p className="pos-search-message form-error" role="alert">
                {requestError(productsQuery.error, 'products')}
              </p>
            )}
            {!productsQuery.isError && productPageError && (
              <div className="pos-search-message form-error" role="alert">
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
            )}
            {!searchIsDebouncing && !productsQuery.isError && productsQuery.data && visibleProducts.length === 0 && (
              <p className="pos-search-message muted" role="status">
                {debouncedSearch
                  ? 'No active products match this search.'
                  : activeCategoryId
                    ? 'No active products in this category.'
                    : 'No active products to show.'}
              </p>
            )}
            {!searchIsDebouncing && visibleProducts.length > 0 && (
              <ul className="pos-product-grid" aria-label="Products">
                {visibleProducts.map((product, index) => {
                  const stockQueryResult = productStockQueries[Math.floor(index / stockPageSize)]
                  const stock = stockQueryResult?.isError ? undefined
                    : stockQueryResult?.data?.find((item) => item.product.id === product.id)
                  const stockLabel = stock
                    ? stock.stockInitialized
                      ? `${formatStockQuantity(stock.saleableQuantity)} ${unitLabels.get(product.baseUnit) ?? product.baseUnit} available`
                      : 'Stock not entered'
                    : stockQueryResult?.isPending ? 'Checking stock…' : 'Stock unavailable'
                  return (
                  <li key={product.id}>
                    <button
                      type="button"
                      className="pos-product-tile"
                      disabled={isLookingUpBarcode || locked}
                      aria-label={`Add ${product.name}, ${formatUnitPrice(product.defaultSellingPrice)} per ${unitLabels.get(product.baseUnit) ?? product.baseUnit}, ${stockLabel}`}
                      onClick={() => addSearchResult(product)}
                    >
                      <span className="pos-tile-product-name">{product.name}</span>
                      <span className="pos-tile-product-price">{formatUnitPrice(product.defaultSellingPrice)} / {unitLabels.get(product.baseUnit) ?? product.baseUnit}</span>
                      <span className="pos-tile-product-detail">{stockLabel}</span>
                    </button>
                  </li>
                  )
                })}
              </ul>
            )}
            {productStockQueries.some((query) => query.isError) && (
              <p className="form-error" role="alert">
                Could not load some stock. Check your connection.{' '}
                <button type="button" onClick={() => productStockQueries
                  .filter((query) => query.isError).forEach((query) => { void query.refetch() })}>Retry</button>
              </p>
            )}
            {!searchIsDebouncing && visibleProducts.length < productTotal && (
              <Button
                type="button"
                variant="secondary"
                disabled={productPagesLoading || productsQuery.isFetching || Boolean(productPageError)}
                onClick={() => setProductPageCount((current) => current + 1)}
              >
                {productPagesLoading ? 'Loading products…' : 'More products'}
              </Button>
            )}
          </section>

        </div>
        <div className="pos-sale-column">
          <section className="pos-cart-panel" aria-labelledby="pos-cart-heading">
            <div className="pos-cart-heading">
              <h3 id="pos-cart-heading">Cart</h3>
              <span className="count-label">{cart.length} {cart.length === 1 ? 'item' : 'items'}</span>
            </div>
            {cart.length === 0 ? (
              <p className="pos-empty-cart muted">Scan a barcode or search for a product to get started.</p>
            ) : (
              <div className="pos-cart-table-wrap">
                <table className="pos-cart-table">
                  <caption className="visually-hidden">Items in the current bill</caption>
                  <thead>
                    <tr>
                      <th scope="col">Product</th>
                      <th scope="col">Quantity</th>
                      <th scope="col">Unit price</th>
                      <th scope="col">Line total</th>
                      <th scope="col"><span className="visually-hidden">Remove</span></th>
                    </tr>
                  </thead>
                  <tbody>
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
                      return (
                        <tr key={line.product.id}>
                          <th scope="row">
                            <span className="pos-cart-product">{line.product.name}</span>
                            <span className="pos-cart-unit">
                              {unitLabels.get(line.product.baseUnit) ?? line.product.baseUnit}
                            </span>
                          </th>
                          <td data-label="Quantity">
                            <div className="pos-quantity-control">
                            <button type="button" className="pos-quantity-button" disabled={locked || lowerQuantity === null}
                              aria-label={`Decrease quantity for ${line.product.name}`}
                              onClick={() => { if (lowerQuantity !== null) updateQuantity(line.product.id, lowerQuantity) }}>−</button>
                            <input
                              className="pos-quantity-input"
                              type="text"
                              inputMode="decimal"
                              value={line.quantity}
                              maxLength={15}
                              disabled={locked}
                              aria-label={`Quantity for ${line.product.name}`}
                              aria-invalid={!quantityIsValid || Boolean(quantityMessage)}
                              onChange={(event) => updateQuantity(line.product.id, event.target.value)}
                            />
                            <button type="button" className="pos-quantity-button" disabled={locked || !quantityIsValid}
                              aria-label={`Increase quantity for ${line.product.name}`}
                              onClick={() => {
                                const next = addOneBaseUnit(line.quantity, line.product.quantityPrecision)
                                if (next !== null) updateQuantity(line.product.id, next)
                              }}>+</button>
                            </div>
                            {!quantityIsValid && (
                              <span className="pos-quantity-error">
                                {quantityError(line.product.quantityPrecision)}
                              </span>
                            )}
                            {quantityMessage && (
                              <span className="pos-quantity-error" role="alert">{quantityMessage}</span>
                            )}
                            {!pendingCheckout && cartStockQueries[index]?.isError && (
                              <span className="pos-quantity-error" role="alert">
                                Could not check stock. Check your connection.{' '}
                                <button type="button" onClick={() => { void cartStockQueries[index].refetch() }}>Retry</button>
                              </span>
                            )}
                          </td>
                          <td data-label="Unit price">{formatUnitPrice(line.product.defaultSellingPrice)}</td>
                          <td data-label="Line total">{lineTotal === null ? '—' : formatLkrCents(lineTotal)}</td>
                          <td className="pos-cart-remove-cell">
                            <Button
                              type="button"
                              size="small"
                              variant="ghost"
                              aria-label={`Remove ${line.product.name}`}
                              className="pos-remove-button"
                              disabled={locked}
                              onClick={() => removeProduct(line.product.id)}
                            >
                              Remove
                            </Button>
                          </td>
                        </tr>
                      )
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </section>

        <aside className="pos-checkout-panel" aria-labelledby="pos-summary-heading">
          <h3 id="pos-summary-heading">Payment summary</h3>
          <div className="pos-total-row">
            <span>Subtotal</span>
            <strong>{subtotalCents === null ? 'Check quantities' : formatLkrCents(subtotalCents)}</strong>
          </div>
          <div className="pos-total-row pos-payable-row">
            <span>Payable total</span>
            <strong>{subtotalCents === null ? 'Check quantities' : formatLkrCents(subtotalCents)}</strong>
          </div>

          <fieldset className="pos-payment-options" disabled={locked}>
            <legend>Payment method</legend>
            {([
              ['CASH', 'Cash'],
              ['CARD', 'Card'],
              ['BANK_TRANSFER', 'Bank transfer'],
              ['QR', 'QR'],
            ] as const).map(([value, label]) => (
              <label className="pos-payment-option" key={value}>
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
                <span>{label}</span>
              </label>
            ))}
          </fieldset>

          {!pendingCheckout && paymentMethod === 'CASH' && (
            <div className="pos-payment-details">
              {shop.role === 'CASHIER' ? <span>Open cash session</span> : <label htmlFor="cash-session">Open cash session</label>}
              {sessionsQuery.isPending && <p className="muted" role="status">Checking cash sessions…</p>}
              {sessionsQuery.isError && (
                <p className="form-error" role="alert">
                  {requestError(sessionsQuery.error, 'cash sessions')}{' '}
                  <button type="button" onClick={() => { void sessionsQuery.refetch() }}>Retry</button>
                </p>
              )}
              {sessionsQuery.data && shop.role === 'CASHIER' && (
                <p className="pos-session-status">
                  {eligibleSession ? `Open: ${eligibleSession.cashierName}` : 'No open cash session. Open a cash session before taking cash.'}
                </p>
              )}
              {sessionsQuery.data && shop.role !== 'CASHIER' && (
                <select id="cash-session" value={cashSessionId} disabled={locked} onChange={(event) => {
                  paymentInputsRef.current.cashSessionId = event.target.value
                  setCashSessionId(event.target.value)
                }}>
                  <option value="">Select a cashier</option>
                  {sessionsQuery.data.cashSessions.map((session) => (
                    <option key={session.id} value={session.id}>{session.cashierName}</option>
                  ))}
                </select>
              )}
              {sessionsQuery.data && sessionsQuery.data.cashSessions.length === 0 && shop.role !== 'CASHIER' && (
                <p className="pos-session-status">No cashier has an open cash session.</p>
              )}
              <Button type="button" variant="secondary" disabled={locked || sessionsQuery.isFetching}
                onClick={() => { void sessionsQuery.refetch() }}>Refresh sessions</Button>
              <label htmlFor="cash-received">Cash received (LKR)</label>
              <input id="cash-received" type="text" inputMode="decimal" value={cashReceived} disabled={locked}
                onChange={(event) => {
                  paymentInputsRef.current.cashReceived = event.target.value
                  setCashReceived(event.target.value)
                }} />
              {cashReceived && (cashCents === null || cashCents <= 0n) && (
                <p className="form-error" role="alert">Enter a valid cash amount greater than zero.</p>
              )}
              {cashCents !== null && subtotalCents !== null && cashCents < subtotalCents && (
                <p className="form-error" role="alert">Cash received is less than the total.</p>
              )}
              <div className="pos-total-row"><span>Change</span>
                <strong>{cashCents !== null && subtotalCents !== null && cashCents >= subtotalCents
                  ? formatLkrCents(cashCents - subtotalCents) : '—'}</strong>
              </div>
            </div>
          )}
          {!pendingCheckout && paymentMethod !== 'CASH' && (
            <div className="pos-payment-details">
              <label htmlFor="payment-reference">Payment reference (optional)</label>
              <input id="payment-reference" value={reference} maxLength={128} disabled={locked}
                onChange={(event) => {
                  paymentInputsRef.current.reference = event.target.value
                  setReference(event.target.value)
                }} />
              <label className="pos-confirm-payment">
                <input type="checkbox" checked={paymentConfirmed} disabled={locked}
                  onChange={(event) => {
                    paymentConfirmedRef.current = event.target.checked
                    confirmedCartRef.current = event.target.checked ? cart : null
                    setPaymentConfirmed(event.target.checked)
                  }} />
                I have received the {paymentLabels[paymentMethod].toLowerCase()} payment.
              </label>
            </div>
          )}
          {pendingCheckout && (
            <p className="pos-feedback is-info" role="status">
              Sale not yet confirmed: {paymentLabels[pendingCheckout.request.payment.method]} · {formatUnitPrice(pendingCheckout.request.expectedTotal)}.
              Check the sale result. Do not take payment again.
            </p>
          )}
          {storageError && (
            <p className="form-error" role="alert">The saved checkout could not be accessed safely. Check browser storage, then reload Billing. Do not clear browser data or take payment again. Ask a manager for help if needed.</p>
          )}
          {cartNeedsReview && !pendingCheckout && !receipt && (
            <div className="form-error" role="alert">
              <p>This older saved cart needs checking. Ask a manager for help before making another sale.</p>
              {legacyPendingId && (
                <Button type="button" variant="secondary" onClick={openLegacyCheckout}>
                  Review earlier checkout
                </Button>
              )}
            </div>
          )}
          {checkoutMessage && (
            <p className={checkoutMessage.startsWith('Prices updated.') ? 'pos-feedback is-success' : 'form-error'}
              role={checkoutMessage.startsWith('Prices updated.') ? 'status' : 'alert'}>{checkoutMessage}</p>
          )}
          {needsPriceRefresh && (
            <Button type="button" variant="secondary" disabled={locked || refreshingPrices}
              onClick={() => { void refreshCartPrices() }}>
              {refreshingPrices ? 'Updating…' : 'Refresh cart prices'}
            </Button>
          )}
          {savedReceipts.length > 0 && !pendingCheckout && !receipt && (
            <div>
              <Button type="button" variant="secondary" disabled={submitting || editing}
                onClick={() => setShowSavedReceipts((visible) => !visible)}>
                {showSavedReceipts ? 'Hide saved receipts' : 'Find saved receipts'}
              </Button>
              {showSavedReceipts && (
                <ul>
                  {savedReceipts.map(({ attemptId, result }) => (
                    <li key={attemptId}>
                      <button type="button" onClick={() => openSavedReceipt(attemptId, result)}>
                        Receipt #{result.sale.receiptNumber} · {formatUnitPrice(result.sale.total)}
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}
          <Button type="button" className="pos-complete-button"
            disabled={submitting || editing || storageError || refreshingPrices || Boolean(receipt)
              || (!pendingCheckout && (cart.length === 0 || needsPriceRefresh || cartNeedsReview))}
            onClick={() => { void (pendingCheckout ? checkSaleResult() : completeCheckout()) }}>
            {submitting ? 'Checking sale…' : pendingCheckout ? 'Check sale result' : 'Complete sale'}
          </Button>
        </aside>
        </div>
      </div>
      {receipt && (
        <section className="pos-receipt" aria-labelledby="receipt-heading" role="status">
          <h3 id="receipt-heading">Sale completed</h3>
          <p>{shop.name} · Receipt #{receipt.sale.receiptNumber}</p>
          <p>{new Date(receipt.sale.createdAt).toLocaleString()}</p>
          <table>
            <thead><tr><th>Product</th><th>Quantity</th><th>Price</th><th>Total</th></tr></thead>
            <tbody>{receipt.receipt.items.map((item, index) => (
              <tr key={`${item.productName}-${index}`}>
                <td>{item.productName}</td>
                <td>{item.quantity} {unitLabels.get(item.baseUnit) ?? item.baseUnit}</td>
                <td>{formatUnitPrice(item.unitPrice)}</td>
                <td>{formatUnitPrice(item.lineTotal)}</td>
              </tr>
            ))}</tbody>
          </table>
          <p><strong>Total: {formatUnitPrice(receipt.sale.total)}</strong></p>
          <p>Payment: {paymentLabels[receipt.sale.payment.method]}</p>
          {receipt.sale.payment.cashReceived !== null && <p>Cash received: {formatUnitPrice(receipt.sale.payment.cashReceived)}</p>}
          {receipt.sale.payment.changeGiven !== null && <p>Change: {formatUnitPrice(receipt.sale.payment.changeGiven)}</p>}
          {receipt.sale.payment.reference && <p>Reference: {receipt.sale.payment.reference}</p>}
          <Button type="button" onClick={() => window.print()}>Print receipt</Button>
          <Button type="button" variant="secondary" disabled={submitting || storageError}
            onClick={() => { void finishReceipt() }}>Done</Button>
        </section>
      )}
    </section>
  )
}
