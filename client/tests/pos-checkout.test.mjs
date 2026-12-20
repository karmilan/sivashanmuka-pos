import assert from 'node:assert/strict'
import test from 'node:test'
import {
  attemptLockKey,
  cartChanged,
  clearReceiptCart,
  checkoutStorageKey,
  completeCheckoutEntry,
  initialCartQuantity,
  isCheckoutResult,
  priceRefreshRequired,
  putCheckout,
  readCheckoutBook,
  readCheckoutRecovery,
  readSavedCart,
  resolveNotRecorded,
  saveActiveCheckout,
  saveCart,
  saveCheckoutBook,
  saveNotRecordedRecovery,
  setPriceRefreshRequired,
  stockChangeAllowed,
  stockQuantityUnits,
  subscribeCheckoutChanges,
} from '../src/features/pos/checkout.ts'

function memoryStorage() {
  const values = new Map()
  return {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, value),
    removeItem: (key) => values.delete(key),
  }
}

test('cart quantities respect available stock and still allow reductions', () => {
  assert.equal(stockChangeAllowed('0', '2', '2.000'), true)
  assert.equal(stockChangeAllowed('2', '3', '2.000'), false)
  assert.equal(stockChangeAllowed('8', '7', '2'), true)
  assert.equal(stockChangeAllowed('2', '3', undefined), false)
  assert.equal(stockChangeAllowed('2', '1', undefined), true)
  assert.equal(stockChangeAllowed('1', '', undefined), true)
})

test('weighted stock limits are compared exactly, including zero and fractional stock', () => {
  assert.equal(stockQuantityUnits('0.000'), 0n)
  assert.equal(stockQuantityUnits('1.250'), 1250n)
  assert.equal(stockChangeAllowed('1.200', '1.250', '1.250'), true)
  assert.equal(stockChangeAllowed('1.250', '1.251', '1.250'), false)
  assert.equal(stockChangeAllowed('0', '1', '0.500'), false)
  assert.equal(initialCartQuantity(3, '0.500'), '')
  assert.equal(initialCartQuantity(3, '1.000'), '1')
  assert.equal(initialCartQuantity(0, '0'), '1')
})

const pending = {
  shopId: 'shop',
  userId: 'cashier',
  request: {
    lines: [{ productId: 'product', quantity: '1' }],
    payment: { method: 'CASH', cashReceived: '10.00', cashSessionId: 'session' },
    expectedTotal: '8.00',
    idempotencyKey: 'same-key',
  },
  cart: [{
    quantity: '1',
    product: { id: 'product', name: 'Tea', baseUnit: 'PIECE', defaultSellingPrice: '8.00', quantityPrecision: 0 },
  }],
}

const result = {
  sale: {
    id: 'sale', shopId: 'shop', status: 'COMPLETED', receiptNumber: 1, total: '8.00', createdAt: '2026-01-01',
    payment: { method: 'CASH', cashReceived: '10.00', changeGiven: '2.00', reference: null },
  },
  receipt: { saleId: 'sale', shopId: 'shop', receiptNumber: 1, total: '8.00',
    items: [{ productName: 'Tea', baseUnit: 'PIECE', quantity: '1', unitPrice: '8.00', lineTotal: '8.00' }] },
}

test('a confirmed unrecorded attempt keeps its request and blocks stale carts', () => {
  const local = memoryStorage()
  const session = memoryStorage()
  saveCart(session, 'shop', 'cashier', pending.cart, 'cart-id')
  saveActiveCheckout(session, 'shop', 'cashier', { attemptId: 'cart-id', acknowledged: false })
  const book = putCheckout(readCheckoutBook(local, 'shop', 'cashier'), 'cart-id', { pending, completed: null })
  const resolved = putCheckout(book, 'cart-id', resolveNotRecorded(book.attempts['cart-id'], pending))
  saveCheckoutBook(local, 'shop', 'cashier', resolved)
  assert.deepEqual(readCheckoutBook(local, 'shop', 'cashier').attempts['cart-id'].notRecorded, pending)
  assert.equal(readCheckoutRecovery(local, session, 'shop', 'cashier').cartNeedsReview, true)
  assert.throws(() => resolveNotRecorded(resolved.attempts['cart-id'], pending), /changed/)
})

test('interrupted checkout recovery resumes with the original key after every storage write failure', () => {
  for (let failureAt = 1; failureAt <= 4; failureAt += 1) {
    const local = memoryStorage()
    const session = memoryStorage()
    saveCart(session, 'shop', 'cashier', pending.cart, 'cart-id')
    saveActiveCheckout(session, 'shop', 'cashier', { attemptId: 'cart-id', acknowledged: false })
    saveCheckoutBook(local, 'shop', 'cashier',
      putCheckout(readCheckoutBook(local, 'shop', 'cashier'), 'cart-id', { pending, completed: null }))
    let writes = 0
    const failOnce = (storage) => ({
      ...storage,
      setItem(key, value) {
        writes += 1
        if (writes === failureAt) throw new Error('storage unavailable')
        storage.setItem(key, value)
      },
    })
    assert.throws(() => saveNotRecordedRecovery(failOnce(local), failOnce(session),
      'shop', 'cashier', 'cart-id', pending, 'new-cart'), /storage unavailable/)
    const recovery = readCheckoutRecovery(local, session, 'shop', 'cashier')
    assert.deepEqual(recovery.attempt.request, pending.request)
    assert.deepEqual(recovery.cart, pending.cart)
    const restored = saveNotRecordedRecovery(local, session, 'shop', 'cashier', 'cart-id', pending, 'different-id')
    assert.equal(restored.needsReview, false)
    assert.equal(restored.attemptId, failureAt === 1 ? 'different-id' : 'new-cart')
    assert.deepEqual(readCheckoutBook(local, 'shop', 'cashier').attempts['cart-id'].notRecorded, pending)
    assert.deepEqual(readSavedCart(session, 'shop', 'cashier').cart, pending.cart)
  }
})

test('a checkout saved before its active marker failed can be safely recovered', () => {
  for (const acknowledged of [false, true]) {
    const local = memoryStorage()
    const session = memoryStorage()
    saveCart(session, 'shop', 'cashier', pending.cart, 'cart-id')
    if (acknowledged) saveActiveCheckout(session, 'shop', 'cashier', { attemptId: 'earlier-cart', acknowledged: true })
    saveCheckoutBook(local, 'shop', 'cashier',
      putCheckout(readCheckoutBook(local, 'shop', 'cashier'), 'cart-id', { pending, completed: null }))
    assert.deepEqual(readCheckoutRecovery(local, session, 'shop', 'cashier').attempt, pending)
    const recovered = saveNotRecordedRecovery(local, session, 'shop', 'cashier', 'cart-id', pending, 'new-cart')
    assert.equal(recovered.needsReview, false)
    assert.deepEqual(readCheckoutBook(local, 'shop', 'cashier').attempts['cart-id'].notRecorded, pending)
  }
})

test('recovery releases the matching older cart but preserves unrelated carts and blocks other tabs', () => {
  const local = memoryStorage()
  const session = memoryStorage()
  const otherTab = memoryStorage()
  const oldCart = JSON.stringify({ version: 2, cart: pending.cart, attemptId: 'cart-id' })
  session.setItem('yuva.cart.shop.cashier', oldCart)
  otherTab.setItem('yuva.cart.shop.cashier', oldCart)
  saveActiveCheckout(session, 'shop', 'cashier', { attemptId: 'cart-id', acknowledged: false })
  saveActiveCheckout(otherTab, 'shop', 'cashier', { attemptId: 'cart-id', acknowledged: false })
  const book = putCheckout(readCheckoutBook(local, 'shop', 'cashier'), 'cart-id', { pending, completed: null })
  saveCheckoutBook(local, 'shop', 'cashier', book)
  const recovered = saveNotRecordedRecovery(local, session, 'shop', 'cashier', 'cart-id', pending, 'new-cart')
  assert.equal(recovered.needsReview, false)
  assert.equal(recovered.attemptId, 'new-cart')
  assert.equal(readCheckoutRecovery(local, otherTab, 'shop', 'cashier').cartNeedsReview, true)
  assert.throws(() => saveNotRecordedRecovery(local, otherTab, 'shop', 'cashier', 'cart-id', pending, 'other-cart'), /review/)

  const unrelatedLocal = memoryStorage()
  const unrelatedSession = memoryStorage()
  unrelatedSession.setItem('yuva.cart.shop.cashier', JSON.stringify(pending.cart))
  saveActiveCheckout(unrelatedSession, 'shop', 'cashier', { attemptId: 'cart-id', acknowledged: false })
  saveCheckoutBook(unrelatedLocal, 'shop', 'cashier',
    putCheckout(readCheckoutBook(unrelatedLocal, 'shop', 'cashier'), 'cart-id', { pending, completed: null }))
  const unrelated = saveNotRecordedRecovery(unrelatedLocal, unrelatedSession,
    'shop', 'cashier', 'cart-id', pending, 'new-cart')
  assert.equal(unrelated.needsReview, true)
  assert.equal(readSavedCart(unrelatedSession, 'shop', 'cashier').legacyGeneration, 'initial')
  assert.deepEqual(readCheckoutBook(unrelatedLocal, 'shop', 'cashier').attempts['cart-id'].notRecorded, pending)
})

test('a pending checkout survives reload with the same request and is scoped to shop and user', () => {
  const storage = memoryStorage()
  storage.setItem(checkoutStorageKey('shop', 'cashier'), JSON.stringify(pending))
  const book = readCheckoutBook(storage, 'shop', 'cashier')
  assert.deepEqual(book.attempts['same-key'].pending, pending)
  assert.deepEqual(readCheckoutBook(storage, 'other-shop', 'cashier').attempts, {})
  assert.deepEqual(readCheckoutBook(storage, 'shop', 'other-user').attempts, {})
})

test('a damaged saved checkout fails closed rather than starting another sale', () => {
  const storage = memoryStorage()
  saveCheckoutBook(storage, 'shop', 'cashier', {
    version: 2, legacyAttemptId: null, legacyGeneration: 'initial',
    attempts: { attempt: { completed: null, pending: { ...pending, request: { ...pending.request, payment: {} } } } },
  })
  assert.throws(() => readCheckoutBook(storage, 'shop', 'cashier'), /could not be read/)
})

test('a cart is retained across navigation and can be cleared after confirmation', () => {
  const storage = memoryStorage()
  saveCart(storage, 'shop', 'cashier', pending.cart, 'generation')
  assert.deepEqual(readSavedCart(storage, 'shop', 'cashier'), { cart: pending.cart, attemptId: 'generation', legacyGeneration: null, needsReview: false })
  saveCart(storage, 'shop', 'cashier', [], 'generation')
  assert.deepEqual(readSavedCart(storage, 'shop', 'cashier'), { cart: [], attemptId: null, legacyGeneration: null, needsReview: false })
  storage.setItem('yuva.cart.shop.cashier', JSON.stringify(pending.cart))
  const legacy = readSavedCart(storage, 'shop', 'cashier')
  assert.deepEqual(legacy.cart, pending.cart)
  assert.equal(legacy.legacyGeneration, 'initial')
  assert.ok(legacy.attemptId.startsWith('legacy:'))
})

test('cart item, quantity and price changes invalidate a payment confirmation', () => {
  assert.equal(cartChanged(pending.cart, structuredClone(pending.cart)), false)
  assert.equal(cartChanged(pending.cart, []), true)
  assert.equal(cartChanged(pending.cart, [{ ...pending.cart[0], quantity: '2' }]), true)
  assert.equal(cartChanged(pending.cart, [{ ...pending.cart[0], product: {
    ...pending.cart[0].product, id: 'another-product',
  } }]), true)
  assert.equal(cartChanged(pending.cart, [{ ...pending.cart[0], product: {
    ...pending.cart[0].product, defaultSellingPrice: '9.00',
  } }]), true)
})

test('a completed receipt is recoverable without a cart or with a damaged cart', () => {
  const local = memoryStorage()
  const session = memoryStorage()
  const entry = completeCheckoutEntry({ pending, completed: null }, pending, result)
  saveCheckoutBook(local, 'shop', 'cashier', putCheckout(readCheckoutBook(local, 'shop', 'cashier'), 'cart-id', entry))
  saveActiveCheckout(session, 'shop', 'cashier', { attemptId: 'cart-id', acknowledged: false })
  assert.deepEqual(readCheckoutRecovery(local, session, 'shop', 'cashier').completed.result, result)
  session.setItem('yuva.cart.shop.cashier', '{invalid')
  const recovered = readCheckoutRecovery(local, session, 'shop', 'cashier')
  assert.deepEqual(recovered.completed.result, result)
  assert.equal(recovered.error, true)
  const noPointer = readCheckoutRecovery(local, memoryStorage(), 'shop', 'cashier')
  assert.deepEqual(noPointer.receipts[0].result, result)
})

test('one tab acknowledgement leaves the receipt recoverable in another tab', () => {
  const local = memoryStorage()
  const first = memoryStorage()
  const second = memoryStorage()
  const entry = completeCheckoutEntry({ pending, completed: null }, pending, result)
  saveCheckoutBook(local, 'shop', 'cashier', putCheckout(readCheckoutBook(local, 'shop', 'cashier'), 'cart-id', entry))
  saveActiveCheckout(first, 'shop', 'cashier', { attemptId: 'cart-id', acknowledged: true })
  saveActiveCheckout(second, 'shop', 'cashier', { attemptId: 'cart-id', acknowledged: false })
  assert.equal(readCheckoutRecovery(local, first, 'shop', 'cashier').completed, null)
  assert.deepEqual(readCheckoutRecovery(local, second, 'shop', 'cashier').completed.result, result)
})

test('a duplicated cart can recover its receipt after the submitting tab acknowledges it', () => {
  const local = memoryStorage()
  const first = memoryStorage()
  const duplicate = memoryStorage()
  saveCart(first, 'shop', 'cashier', pending.cart, 'shared-cart')
  saveCart(duplicate, 'shop', 'cashier', pending.cart, 'shared-cart')
  const entry = completeCheckoutEntry({ pending, completed: null }, pending, result)
  saveCheckoutBook(local, 'shop', 'cashier', putCheckout(readCheckoutBook(local, 'shop', 'cashier'), 'shared-cart', entry))
  saveActiveCheckout(first, 'shop', 'cashier', { attemptId: 'shared-cart', acknowledged: true })
  assert.deepEqual(readCheckoutRecovery(local, duplicate, 'shop', 'cashier').completed.result, result)
})

test('an old stale cart does not become a new checkout during upgrade', () => {
  const local = memoryStorage()
  const session = memoryStorage()
  local.setItem(checkoutStorageKey('shop', 'cashier'), JSON.stringify({
    generation: 'previous-sale', pending: null, completed: null,
  }))
  session.setItem('yuva.cart.shop.cashier', JSON.stringify({ cart: pending.cart, generation: 'initial' }))
  assert.equal(readCheckoutRecovery(local, session, 'shop', 'cashier').cartNeedsReview, true)
})

test('older carts are blocked unless their exact checkout attempt can be recovered', () => {
  const local = memoryStorage()
  const session = memoryStorage()
  session.setItem('yuva.cart.shop.cashier', JSON.stringify({ version: 2, cart: pending.cart, attemptId: 'cart-id' }))
  assert.equal(readCheckoutRecovery(local, session, 'shop', 'cashier').cartNeedsReview, true)
  const book = putCheckout(readCheckoutBook(local, 'shop', 'cashier'), 'cart-id', { pending, completed: null })
  saveCheckoutBook(local, 'shop', 'cashier', book)
  const recovered = readCheckoutRecovery(local, session, 'shop', 'cashier')
  assert.equal(recovered.cartNeedsReview, false)
  assert.deepEqual(recovered.attempt.request, pending.request)
})

test('identical legacy carts are not merged into an earlier checkout', () => {
  const local = memoryStorage()
  const session = memoryStorage()
  local.setItem(checkoutStorageKey('shop', 'cashier'), JSON.stringify(pending))
  session.setItem('yuva.cart.shop.cashier', JSON.stringify(pending.cart))
  const recovered = readCheckoutRecovery(local, session, 'shop', 'cashier')
  assert.equal(recovered.attempt, null)
  assert.equal(recovered.cartNeedsReview, true)
  assert.equal(recovered.legacyPendingId, pending.request.idempotencyKey)
  assert.deepEqual(recovered.cart, pending.cart)
  saveActiveCheckout(session, 'shop', 'cashier', { attemptId: recovered.legacyPendingId, acknowledged: false })
  assert.deepEqual(readCheckoutRecovery(local, session, 'shop', 'cashier').attempt.request, pending.request)
})

test('a content-derived legacy cart ID does not prove that the carts are the same attempt', () => {
  const local = memoryStorage()
  const session = memoryStorage()
  session.setItem('yuva.cart.shop.cashier', JSON.stringify(pending.cart))
  const cartId = readSavedCart(session, 'shop', 'cashier').attemptId
  const book = putCheckout(readCheckoutBook(local, 'shop', 'cashier'), cartId, { pending, completed: null })
  saveCheckoutBook(local, 'shop', 'cashier', book)
  const recovered = readCheckoutRecovery(local, session, 'shop', 'cashier')
  assert.equal(recovered.attempt, null)
  assert.equal(recovered.cartNeedsReview, true)
  assert.equal(recovered.legacyPendingId, cartId)
  assert.equal(clearReceiptCart(session, 'shop', 'cashier', cartId).attemptId, cartId)
})

test('acknowledging a receipt preserves a newer cart', () => {
  const storage = memoryStorage()
  saveCart(storage, 'shop', 'cashier', pending.cart, 'new-cart')
  assert.equal(clearReceiptCart(storage, 'shop', 'cashier', 'old-cart').attemptId, 'new-cart')
  assert.equal(readSavedCart(storage, 'shop', 'cashier').attemptId, 'new-cart')
  assert.equal(clearReceiptCart(storage, 'shop', 'cashier', 'new-cart').attemptId, null)
})

test('independent carts use different locks and retain their own checkout records', () => {
  const local = memoryStorage()
  const second = { ...pending, request: { ...pending.request, idempotencyKey: 'second-key' } }
  let book = readCheckoutBook(local, 'shop', 'cashier')
  book = putCheckout(book, 'cart-a', { pending, completed: null })
  book = putCheckout(book, 'cart-b', { pending: second, completed: null })
  saveCheckoutBook(local, 'shop', 'cashier', book)
  assert.notEqual(attemptLockKey('shop', 'cashier', 'cart-a'), attemptLockKey('shop', 'cashier', 'cart-b'))
  assert.equal(readCheckoutBook(local, 'shop', 'cashier').attempts['cart-a'].pending.request.idempotencyKey, 'same-key')
  assert.equal(readCheckoutBook(local, 'shop', 'cashier').attempts['cart-b'].pending.request.idempotencyKey, 'second-key')
})

test('synchronization reads state after both listeners have been registered', () => {
  const listeners = new Map()
  let state = 'before'
  const target = {
    addEventListener(name, listener) {
      listeners.set(name, listener)
      if (name === 'yuva-checkout-change') state = 'completed'
    },
    removeEventListener(name) { listeners.delete(name) },
  }
  let observed
  const unsubscribe = subscribeCheckoutChanges(target, memoryStorage(), 'key', () => { observed = state })
  assert.equal(observed, 'completed')
  state = 'updated'
  listeners.get('yuva-checkout-change')(new CustomEvent('yuva-checkout-change', { detail: 'key' }))
  assert.equal(observed, 'updated')
  unsubscribe()
  assert.equal(listeners.size, 0)
})

test('checkout storage preserves attempts beyond 50 checkouts', () => {
  let book = readCheckoutBook(memoryStorage(), 'shop', 'cashier')
  for (let index = 0; index < 51; index += 1) {
    book = putCheckout(book, `cart-${index}`, { pending, completed: null })
  }
  assert.equal(Object.keys(book.attempts).length, 51)
  assert.deepEqual(book.attempts['cart-0'].pending, pending)
})

test('a failed completed-receipt write leaves the same pending key available for retry', () => {
  const storage = memoryStorage()
  const book = putCheckout(readCheckoutBook(storage, 'shop', 'cashier'), 'cart-id', { pending, completed: null })
  saveCheckoutBook(storage, 'shop', 'cashier', book)
  const failingStorage = { ...storage, setItem: () => { throw new Error('storage full') } }
  assert.throws(() => saveCheckoutBook(failingStorage, 'shop', 'cashier',
    putCheckout(book, 'cart-id', completeCheckoutEntry(book.attempts['cart-id'], pending, result))))
  assert.deepEqual(readCheckoutBook(storage, 'shop', 'cashier').attempts['cart-id'].pending.request, pending.request)
})

test('a price-change warning remains until prices are refreshed', () => {
  const storage = memoryStorage()
  setPriceRefreshRequired(storage, 'shop', 'cashier', true)
  assert.equal(priceRefreshRequired(storage, 'shop', 'cashier'), true)
  assert.equal(priceRefreshRequired(storage, 'other-shop', 'cashier'), false)
  setPriceRefreshRequired(storage, 'shop', 'cashier', false)
  assert.equal(priceRefreshRequired(storage, 'shop', 'cashier'), false)
})

test('only a complete sale response with receipt details is accepted', () => {
  assert.equal(isCheckoutResult(result), true)
  assert.equal(isCheckoutResult({ ...result, receipt: { items: [] } }), false)
  assert.equal(isCheckoutResult({ ...result, sale: { ...result.sale, payment: {} } }), false)
})
