import type { ProductDto, ProductUnit } from '../../../../shared/api'
import { parseMoneyCents, parseQuantityUnits } from './money.ts'

export type CartLine = { product: ProductDto; quantity: string }
export type PaymentMethod = 'CASH' | 'CARD' | 'BANK_TRANSFER' | 'QR'

type Payment =
  | { method: 'CASH'; cashReceived: string; cashSessionId: string }
  | { method: Exclude<PaymentMethod, 'CASH'>; confirmed: true; reference?: string }

export type CheckoutRequest = {
  lines: Array<{ productId: string; quantity: string }>
  payment: Payment
  expectedTotal: string
  idempotencyKey: string
}

export type PendingCheckout = {
  shopId: string
  userId: string
  request: CheckoutRequest
  cart: CartLine[]
}

export type CheckoutEntry = {
  pending: PendingCheckout | null
  completed: { attempt: PendingCheckout; result: CheckoutResult } | null
  notRecorded?: PendingCheckout
  recoveryAttemptId?: string
}

export type CheckoutBook = {
  version: 2
  attempts: Record<string, CheckoutEntry>
  legacyAttemptId: string | null
  legacyGeneration: string
}

export type SavedCart = {
  cart: CartLine[]
  attemptId: string | null
  legacyGeneration: string | null
  needsReview: boolean
}
export type ActiveCheckout = { attemptId: string; acknowledged: boolean; recoveryAttemptId?: string }


export function stockQuantityUnits(value: string): bigint | null {
  const normalized = value.endsWith('.') ? value.slice(0, -1) : value
  if (/^0+(?:\.0{1,3})?$/.test(normalized)) return 0n
  return parseQuantityUnits(normalized, 3)
}

export function stockChangeAllowed(current: string, next: string, available: string | undefined): boolean {
  const nextUnits = stockQuantityUnits(next)
  if (nextUnits === null) return true
  const currentUnits = stockQuantityUnits(current)
  if (currentUnits !== null && nextUnits <= currentUnits) return true
  const availableUnits = available === undefined ? null : stockQuantityUnits(available)
  return availableUnits !== null && nextUnits <= availableUnits
}

export function initialCartQuantity(precision: number, available: string): string {
  const units = stockQuantityUnits(available)
  return precision > 0 && units !== null && units > 0n && units < 1000n ? '' : '1'
}

export type CashSession = { id: string; cashierId: string; cashierName: string }

export type CheckoutResult = {
  sale: {
    id: string
    shopId: string
    status: 'COMPLETED'
    receiptNumber: number
    subtotal?: string
    total: string
    createdAt: string
    payment: {
      method: PaymentMethod
      paidAmount?: string
      cashReceived: string | null
      changeGiven: string | null
      reference: string | null
    }
  }
  receipt: {
    saleId: string
    shopId: string
    receiptNumber: number
    subtotal?: string
    total: string
    items: Array<{
      productName: string
      sku?: string | null
      baseUnit: ProductUnit
      quantity: string
      unitPrice: string
      lineTotal: string
    }>
  }
}

export const paymentLabels: Record<PaymentMethod, string> = {
  CASH: 'Cash',
  CARD: 'Card',
  BANK_TRANSFER: 'Bank transfer',
  QR: 'QR',
}

export function checkoutStorageKey(shopId: string, userId: string): string {
  return `yuva.checkout.${shopId}.${userId}`
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function isPaymentMethod(value: unknown): value is PaymentMethod {
  return value === 'CASH' || value === 'CARD' || value === 'BANK_TRANSFER' || value === 'QR'
}

function isCartLine(line: unknown): boolean {
  return isRecord(line) && typeof line.quantity === 'string'
    && isRecord(line.product) && typeof line.product.id === 'string'
    && typeof line.product.name === 'string' && typeof line.product.baseUnit === 'string'
    && typeof line.product.defaultSellingPrice === 'string'
    && typeof line.product.quantityPrecision === 'number'
}

export function cartChanged(before: CartLine[], after: CartLine[]): boolean {
  return before.length !== after.length || before.some((line, index) => {
    const next = after[index]
    return !next || line.product.id !== next.product.id || line.product.name !== next.product.name
      || line.product.baseUnit !== next.product.baseUnit || line.quantity !== next.quantity
      || line.product.defaultSellingPrice !== next.product.defaultSellingPrice
      || line.product.quantityPrecision !== next.product.quantityPrecision
  })
}

function cartStorageKey(shopId: string, userId: string): string {
  return `yuva.cart.${shopId}.${userId}`
}

function activeCheckoutStorageKey(shopId: string, userId: string): string {
  return `yuva.checkout.active.${shopId}.${userId}`
}

export function attemptLockKey(shopId: string, userId: string, attemptId: string): string {
  return `${checkoutStorageKey(shopId, userId)}.attempt.${attemptId}`
}

function priceRefreshStorageKey(shopId: string, userId: string): string {
  return `yuva.price-refresh.${shopId}.${userId}`
}

export function priceRefreshRequired(storage: Storage, shopId: string, userId: string): boolean {
  return storage.getItem(priceRefreshStorageKey(shopId, userId)) !== null
}

export function setPriceRefreshRequired(storage: Storage, shopId: string, userId: string, required: boolean): void {
  if (required) storage.setItem(priceRefreshStorageKey(shopId, userId), '1')
  else storage.removeItem(priceRefreshStorageKey(shopId, userId))
}

export function readSavedCart(storage: Storage, shopId: string, userId: string): SavedCart {
  const value = storage.getItem(cartStorageKey(shopId, userId))
  if (value === null) return { cart: [], attemptId: null, legacyGeneration: null, needsReview: false }
  const saved: unknown = JSON.parse(value)
  if (Array.isArray(saved) && saved.every(isCartLine)) {
    return { cart: saved as CartLine[], attemptId: legacyCartId(saved as CartLine[], 'initial'), legacyGeneration: 'initial', needsReview: saved.length > 0 }
  }
  if (!isRecord(saved) || !Array.isArray(saved.cart) || !saved.cart.every(isCartLine)) {
    throw new Error('Saved cart could not be read.')
  }
  const cart = saved.cart as CartLine[]
  if ((saved.version === 2 || saved.version === 3) && typeof saved.attemptId === 'string' && saved.attemptId) {
    return { cart, attemptId: saved.attemptId, legacyGeneration: null, needsReview: saved.version === 2 && cart.length > 0 }
  }
  if (typeof saved.generation === 'string' && saved.generation) {
    return { cart, attemptId: legacyCartId(cart, saved.generation), legacyGeneration: saved.generation, needsReview: cart.length > 0 }
  }
  throw new Error('Saved cart could not be read.')
}

function legacyCartId(cart: CartLine[], generation: string): string {
  return `legacy:${JSON.stringify([generation, cart.map(({ product, quantity }) =>
    [product.id, quantity, product.defaultSellingPrice, product.quantityPrecision, product.baseUnit])])}`
}

export function saveCart(storage: Storage, shopId: string, userId: string, cart: CartLine[], attemptId: string): void {
  if (cart.length === 0) storage.removeItem(cartStorageKey(shopId, userId))
  else storage.setItem(cartStorageKey(shopId, userId), JSON.stringify({ version: 3, cart, attemptId }))
}

export function clearReceiptCart(storage: Storage, shopId: string, userId: string, attemptId: string): SavedCart {
  const saved = readSavedCart(storage, shopId, userId)
  if (saved.legacyGeneration === null && saved.attemptId === attemptId) {
    saveCart(storage, shopId, userId, [], attemptId)
    return { cart: [], attemptId: null, legacyGeneration: null, needsReview: false }
  }
  return saved
}

export function readActiveCheckout(storage: Storage, shopId: string, userId: string): ActiveCheckout | null {
  const value = storage.getItem(activeCheckoutStorageKey(shopId, userId))
  if (value === null) return null
  const data: unknown = JSON.parse(value)
  if (!isRecord(data) || typeof data.attemptId !== 'string' || !data.attemptId
    || typeof data.acknowledged !== 'boolean'
    || (data.recoveryAttemptId !== undefined
      && (typeof data.recoveryAttemptId !== 'string' || !data.recoveryAttemptId || data.acknowledged))) {
    throw new Error('Saved checkout could not be read.')
  }
  return {
    attemptId: data.attemptId,
    acknowledged: data.acknowledged,
    ...(typeof data.recoveryAttemptId === 'string' && { recoveryAttemptId: data.recoveryAttemptId }),
  }
}

export function saveActiveCheckout(storage: Storage, shopId: string, userId: string, active: ActiveCheckout): void {
  storage.setItem(activeCheckoutStorageKey(shopId, userId), JSON.stringify(active))
}

function isPendingCheckout(data: unknown, shopId: string, userId: string): data is PendingCheckout {
  return isRecord(data) && data.shopId === shopId && data.userId === userId
    && isRecord(data.request) && typeof data.request.idempotencyKey === 'string'
    && Boolean(data.request.idempotencyKey) && typeof data.request.expectedTotal === 'string'
    && parseMoneyCents(data.request.expectedTotal) !== null
    && Array.isArray(data.request.lines) && data.request.lines.length > 0
    && data.request.lines.every((line: unknown) => isRecord(line)
      && typeof line.productId === 'string' && typeof line.quantity === 'string')
    && isRecord(data.request.payment) && isPaymentMethod(data.request.payment.method)
    && (data.request.payment.method === 'CASH'
      ? typeof data.request.payment.cashReceived === 'string' && typeof data.request.payment.cashSessionId === 'string'
      : data.request.payment.confirmed === true
        && (data.request.payment.reference === undefined || typeof data.request.payment.reference === 'string'))
    && Array.isArray(data.cart) && data.cart.length > 0 && data.cart.every(isCartLine)
}

function isCheckoutEntry(data: unknown, shopId: string, userId: string): data is CheckoutEntry {
  return isRecord(data)
    && (data.pending === null || isPendingCheckout(data.pending, shopId, userId))
    && (data.completed === null || (isRecord(data.completed)
      && isPendingCheckout(data.completed.attempt, shopId, userId)
      && isCheckoutResult(data.completed.result)
      && data.completed.result.sale.shopId === shopId
      && data.completed.result.sale.payment.method === data.completed.attempt.request.payment.method
      && parseMoneyCents(data.completed.result.sale.total) === parseMoneyCents(data.completed.attempt.request.expectedTotal)))
    && (data.notRecorded === undefined || isPendingCheckout(data.notRecorded, shopId, userId))
    && (data.recoveryAttemptId === undefined || (typeof data.recoveryAttemptId === 'string'
      && Boolean(data.recoveryAttemptId) && data.notRecorded !== undefined))
    && Number(data.pending !== null) + Number(data.completed !== null) + Number(data.notRecorded !== undefined) === 1
}

export function readCheckoutBook(storage: Storage, shopId: string, userId: string): CheckoutBook {
  const value = storage.getItem(checkoutStorageKey(shopId, userId))
  if (value === null) return { version: 2, attempts: {}, legacyAttemptId: null, legacyGeneration: 'initial' }
  const data: unknown = JSON.parse(value)
  if (isPendingCheckout(data, shopId, userId)) {
    const id = data.request.idempotencyKey
    return { version: 2, attempts: { [id]: { pending: data, completed: null } }, legacyAttemptId: id, legacyGeneration: 'initial' }
  }
  if (isRecord(data) && data.version === 2 && isRecord(data.attempts)
    && (data.legacyAttemptId === null || typeof data.legacyAttemptId === 'string')
    && typeof data.legacyGeneration === 'string' && Boolean(data.legacyGeneration)
    && Object.entries(data.attempts).every(([id, entry]) => Boolean(id) && isCheckoutEntry(entry, shopId, userId))
    && (data.legacyAttemptId === null || Object.hasOwn(data.attempts, data.legacyAttemptId))) {
    return data as CheckoutBook
  }
  if (isRecord(data) && typeof data.generation === 'string' && data.generation
    && data.pending === null && data.completed === null) {
    return { version: 2, attempts: {}, legacyAttemptId: null, legacyGeneration: data.generation }
  }
  if (isRecord(data) && typeof data.generation === 'string' && data.generation) {
    const generation = data.generation
    if (!isCheckoutEntry(data, shopId, userId)) throw new Error('Saved checkout could not be read.')
    const attempt = data.pending ?? data.completed?.attempt
    if (!attempt || (data.completed && generation !== attempt.request.idempotencyKey)) {
      throw new Error('Saved checkout could not be read.')
    }
    const id = attempt.request.idempotencyKey
    return { version: 2, attempts: { [id]: { pending: data.pending, completed: data.completed } },
      legacyAttemptId: id, legacyGeneration: generation }
  }
  throw new Error('Saved checkout could not be read.')
}

export function saveCheckoutBook(storage: Storage, shopId: string, userId: string, book: CheckoutBook): void {
  storage.setItem(checkoutStorageKey(shopId, userId), JSON.stringify(book))
}

export function putCheckout(book: CheckoutBook, attemptId: string, entry: CheckoutEntry): CheckoutBook {
  return { ...book, attempts: { ...book.attempts, [attemptId]: entry } }
}

export function completeCheckoutEntry(entry: CheckoutEntry | undefined, attempt: PendingCheckout, result: CheckoutResult): CheckoutEntry {
  if (entry?.pending?.request.idempotencyKey !== attempt.request.idempotencyKey) {
    throw new Error('Pending checkout changed.')
  }
  return { pending: null, completed: { attempt, result } }
}

export function resolveNotRecorded(
  entry: CheckoutEntry | undefined,
  attempt: PendingCheckout,
  recoveryAttemptId?: string,
): CheckoutEntry {
  if (entry?.pending?.request.idempotencyKey !== attempt.request.idempotencyKey) {
    throw new Error('Pending checkout changed.')
  }
  return { pending: null, completed: null, notRecorded: attempt, ...(recoveryAttemptId && { recoveryAttemptId }) }
}

export function saveNotRecordedRecovery(
  local: Storage,
  session: Storage,
  shopId: string,
  userId: string,
  attemptId: string,
  attempt: PendingCheckout,
  nextId: string,
): { cart: CartLine[]; attemptId: string | null; needsReview: boolean } {
  const book = readCheckoutBook(local, shopId, userId)
  const entry = book.attempts[attemptId]
  const active = readActiveCheckout(session, shopId, userId)
  const saved = readSavedCart(session, shopId, userId)
  const previous = entry?.pending ?? entry?.notRecorded
  const sameCart = saved.legacyGeneration === null && saved.attemptId === attemptId
  const canRestoreActive = entry?.pending && (!active || active.acknowledged) && sameCart
  if (!previous || JSON.stringify(previous) !== JSON.stringify(attempt)
    || (!canRestoreActive && (!active || active.attemptId !== attemptId || active.acknowledged))) {
    throw new Error('Saved checkout changed.')
  }
  const recoveryId = active?.recoveryAttemptId ?? nextId
  if (!recoveryId || recoveryId === attemptId || book.attempts[recoveryId]
    || (entry.notRecorded && (!entry.recoveryAttemptId || entry.recoveryAttemptId !== recoveryId))) {
    throw new Error('Saved checkout recovery needs review.')
  }
  const recoveryCart = saved.legacyGeneration === null && saved.attemptId === recoveryId
  if ((sameCart || recoveryCart) && cartChanged(saved.cart, attempt.cart)) {
    throw new Error('Saved cart changed.')
  }

  // Keep the original active until both storages contain the same recovery pointer.
  saveActiveCheckout(session, shopId, userId, { attemptId, acknowledged: false, recoveryAttemptId: recoveryId })
  if (entry.pending) {
    saveCheckoutBook(local, shopId, userId,
      putCheckout(book, attemptId, resolveNotRecorded(entry, attempt, recoveryId)))
  }
  const preserveOtherCart = saved.cart.length > 0 && !sameCart && !recoveryCart
  if (!preserveOtherCart) saveCart(session, shopId, userId, attempt.cart, recoveryId)
  saveActiveCheckout(session, shopId, userId, { attemptId, acknowledged: true })
  return preserveOtherCart
    ? { cart: saved.cart, attemptId: saved.attemptId, needsReview: true }
    : { cart: attempt.cart, attemptId: recoveryId, needsReview: false }
}

export function readCheckoutRecovery(local: Storage, session: Storage, shopId: string, userId: string) {
  let cart: CartLine[] = []
  let cartAttemptId: string | null = null
  let legacyGeneration: string | null = null
  let needsReview = false
  let cartError = false
  try {
    const saved = readSavedCart(session, shopId, userId)
    cart = saved.cart
    cartAttemptId = saved.attemptId
    legacyGeneration = saved.legacyGeneration
    needsReview = saved.needsReview
  } catch {
    cartError = true
  }
  try {
    const book = readCheckoutBook(local, shopId, userId)
    const active = readActiveCheckout(session, shopId, userId)
    const legacy = book.legacyAttemptId ? book.attempts[book.legacyAttemptId] : undefined
    const legacyId = !active && legacy && (cartError || cart.length === 0)
      ? book.legacyAttemptId : null
    const id = active && !active.acknowledged
      ? active.attemptId : legacyId ?? (legacyGeneration === null ? cartAttemptId : null)
    const entry = id ? book.attempts[id] : undefined
    const recovering = entry?.notRecorded && active && !active.acknowledged
      && active.attemptId === id && active.recoveryAttemptId
      && active.recoveryAttemptId === entry.recoveryAttemptId
    const attempt = entry?.pending ?? (recovering ? entry.notRecorded ?? null : null)
    return {
      attempt,
      cart: attempt?.cart ?? cart,
      attemptId: entry ? id : cartAttemptId,
      activeId: id,
      completed: entry?.completed ?? null,
      cartNeedsReview: Boolean(entry?.notRecorded && !recovering)
        || (needsReview && (legacyGeneration !== null || !(cartAttemptId && book.attempts[cartAttemptId]))),
      legacyPendingId: legacy?.pending ? book.legacyAttemptId
        : legacyGeneration && cartAttemptId && book.attempts[cartAttemptId]?.pending ? cartAttemptId : null,
      receipts: Object.entries(book.attempts).flatMap(([attemptId, item]) =>
        item.completed ? [{ attemptId, result: item.completed.result }] : []),
      priceRefresh: priceRefreshRequired(local, shopId, userId),
      error: cartError || Boolean(active && !active.acknowledged && !entry)
        || Boolean(!entry && legacyGeneration && legacyGeneration !== book.legacyGeneration && !needsReview),
    }
  } catch {
    return { attempt: null, cart, attemptId: cartAttemptId, activeId: null,
      completed: null, cartNeedsReview: needsReview, legacyPendingId: null,
      receipts: [], priceRefresh: false, error: true }
  }
}

export function subscribeCheckoutChanges(target: Window, storage: Storage, key: string, sync: () => void): () => void {
  function onStorage(event: StorageEvent) {
    if (event.storageArea === storage && event.key === key) sync()
  }
  function onCheckoutChange(event: Event) {
    if (event instanceof CustomEvent && event.detail === key) sync()
  }
  target.addEventListener('storage', onStorage)
  target.addEventListener('yuva-checkout-change', onCheckoutChange)
  sync()
  return () => {
    target.removeEventListener('storage', onStorage)
    target.removeEventListener('yuva-checkout-change', onCheckoutChange)
  }
}

export function isCheckoutResult(value: unknown): value is CheckoutResult {
  if (!isRecord(value) || !isRecord(value.sale) || !isRecord(value.sale.payment)
    || !isRecord(value.receipt)) return false
  const { sale, receipt } = value
  const payment = sale.payment as Record<string, unknown>
  return sale.status === 'COMPLETED'
    && typeof sale.id === 'string' && typeof sale.shopId === 'string'
    && Number.isInteger(sale.receiptNumber)
    && (sale.subtotal === undefined || (typeof sale.subtotal === 'string' && parseMoneyCents(sale.subtotal) !== null))
    && typeof sale.total === 'string' && parseMoneyCents(sale.total) !== null
    && typeof sale.createdAt === 'string' && !Number.isNaN(Date.parse(sale.createdAt))
    && isPaymentMethod(payment.method)
    && (payment.paidAmount === undefined || (typeof payment.paidAmount === 'string' && parseMoneyCents(payment.paidAmount) !== null))
    && (payment.cashReceived === null || typeof payment.cashReceived === 'string')
    && (payment.changeGiven === null || typeof payment.changeGiven === 'string')
    && (payment.reference === null || typeof payment.reference === 'string')
    && receipt.saleId === sale.id && receipt.shopId === sale.shopId
    && receipt.receiptNumber === sale.receiptNumber
    && (receipt.subtotal === undefined || (typeof receipt.subtotal === 'string' && parseMoneyCents(receipt.subtotal) !== null))
    && receipt.total === sale.total
    && Array.isArray(receipt.items) && receipt.items.length > 0
    && receipt.items.every((item: unknown) => isRecord(item)
      && typeof item.productName === 'string' && typeof item.baseUnit === 'string'
      && (item.sku === undefined || item.sku === null || typeof item.sku === 'string')
      && typeof item.quantity === 'string' && typeof item.unitPrice === 'string'
      && parseMoneyCents(item.unitPrice) !== null
      && typeof item.lineTotal === 'string' && parseMoneyCents(item.lineTotal) !== null)
}
