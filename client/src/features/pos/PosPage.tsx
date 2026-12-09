import { useEffect, useRef, useState, type FormEvent } from 'react'
import { useQueries, useQuery, useQueryClient } from '@tanstack/react-query'
import type { CategoryListQuery, ProductDto, ProductListQuery } from '../../../../shared/api'
import { productSellingMethods } from '../../../../shared/product-selling-method'
import { Button } from '../../components/ui/button'
import { ApiClientError } from '../../lib/api'
import { getCategories } from '../categories/api'
import { categoryQueryKeys, useCategories } from '../categories/queries'
import { getProducts } from '../products/api'
import { productQueryKeys } from '../products/queries'
import {
  addOneBaseUnit,
  calculateLineTotalCents,
  formatLkrCents,
  parseQuantityUnits,
} from './money'

type CartLine = {
  product: ProductDto
  quantity: string
}

type PaymentMethod = 'CASH' | 'CARD' | 'BANK_QR'

type Feedback = {
  type: 'success' | 'error' | 'info'
  message: string
}

const searchPageSize = 100
const categoryPageSize = 100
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

export function PosPage() {
  const queryClient = useQueryClient()
  const barcodeInput = useRef<HTMLInputElement>(null)
  const cartRef = useRef<CartLine[]>([])
  const [barcode, setBarcode] = useState('')
  const [productSearch, setProductSearch] = useState('')
  const [debouncedSearch, setDebouncedSearch] = useState('')
  const [categoryPageCount, setCategoryPageCount] = useState(1)
  const [productPageCount, setProductPageCount] = useState(1)
  const [activeCategoryId, setActiveCategoryId] = useState('')
  const [isLookingUpBarcode, setIsLookingUpBarcode] = useState(false)
  const [cart, setCart] = useState<CartLine[]>([])
  const [paymentMethod, setPaymentMethod] = useState<PaymentMethod>('CASH')
  const [feedback, setFeedback] = useState<Feedback | null>(null)

  useEffect(() => {
    const timer = window.setTimeout(() => setDebouncedSearch(productSearch.trim()), 250)
    return () => window.clearTimeout(timer)
  }, [productSearch])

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

  function addProductToCart(product: ProductDto): boolean {
    const currentCart = cartRef.current
    const existing = currentCart.find(({ product: lineProduct }) => lineProduct.id === product.id)
    if (existing) {
      const quantity = addOneBaseUnit(existing.quantity, existing.product.quantityPrecision)
      if (quantity === null) {
        setFeedback({
          type: 'error',
          message: `Fix the quantity for ${product.name} before adding it again.`,
        })
        return false
      }
      const nextCart = currentCart.map((line) =>
        line.product.id === product.id ? { ...line, quantity } : line,
      )
      cartRef.current = nextCart
      setCart(nextCart)
    } else {
      const nextCart = [...currentCart, { product, quantity: '1' }]
      cartRef.current = nextCart
      setCart(nextCart)
    }

    setFeedback({ type: 'success', message: `${product.name} added to the cart.` })
    return true
  }

  async function submitBarcode(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const code = barcode.trim()
    if (!code || isLookingUpBarcode) return

    setFeedback(null)
    setIsLookingUpBarcode(true)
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
      const matches = result.products.filter((product) =>
        product.barcodes.some((alias) => alias.barcode === code),
      )

      if (matches.length === 1) {
        addProductToCart(matches[0])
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
      setFeedback({ type: 'error', message: requestError(error, 'products') })
    } finally {
      setBarcode('')
      setIsLookingUpBarcode(false)
      barcodeInput.current?.focus()
    }
  }

  function addSearchResult(product: ProductDto) {
    addProductToCart(product)
  }

  function updateQuantity(productId: string, quantity: string) {
    const nextCart = cartRef.current.map((line) =>
      line.product.id === productId ? { ...line, quantity } : line,
    )
    cartRef.current = nextCart
    setCart(nextCart)
  }

  function removeProduct(productId: string) {
    const nextCart = cartRef.current.filter(({ product }) => product.id !== productId)
    cartRef.current = nextCart
    setCart(nextCart)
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

  return (
    <section className="workspace-section pos-page" aria-labelledby="pos-heading">
      <div className="section-heading">
        <div>
          <p className="eyebrow">CUSTOMER BILL</p>
          <h2 id="pos-heading">Add items</h2>
        </div>
        <span className="count-label">Stock availability is not shown</span>
      </div>

      <div className="pos-layout">
        <div className="pos-main-column">
          <section className="pos-lookup-panel" aria-label="Find products">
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
                  disabled={isLookingUpBarcode}
                  onChange={(event) => setBarcode(event.target.value)}
                />
                <Button type="submit" disabled={isLookingUpBarcode || barcode.trim().length === 0}>
                  {isLookingUpBarcode ? 'Looking up…' : 'Add item'}
                </Button>
              </div>
              <p className="muted">The barcode field is ready for your scanner.</p>
            </form>

            <div className="pos-search-form">
              <label htmlFor="pos-product-search">Search by name, SKU or barcode</label>
              <div className="pos-search-control">
                <input
                  id="pos-product-search"
                  type="search"
                  value={productSearch}
                  placeholder="Type a product name, SKU or barcode"
                  onChange={(event) => {
                    setProductSearch(event.target.value)
                    setProductPageCount(1)
                    setFeedback(null)
                  }}
                />
              </div>
            </div>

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
                {visibleProducts.map((product) => (
                  <li key={product.id}>
                    <button
                      type="button"
                      className="pos-product-tile"
                      disabled={isLookingUpBarcode}
                      aria-label={`Add ${product.name}, ${formatUnitPrice(product.defaultSellingPrice)} per ${unitLabels.get(product.baseUnit) ?? product.baseUnit}`}
                      onClick={() => addSearchResult(product)}
                    >
                      <span className="pos-tile-product-name">{product.name}</span>
                      <span className="pos-tile-product-detail">
                        {product.sku ? `SKU ${product.sku} · ` : ''}
                        {unitLabels.get(product.baseUnit) ?? product.baseUnit}
                      </span>
                      <span className="pos-tile-product-price">{formatUnitPrice(product.defaultSellingPrice)}</span>
                    </button>
                  </li>
                ))}
              </ul>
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
                      const quantityIsValid = parseQuantityUnits(
                        line.quantity,
                        line.product.quantityPrecision,
                      ) !== null
                      return (
                        <tr key={line.product.id}>
                          <th scope="row">
                            <span className="pos-cart-product">{line.product.name}</span>
                            <span className="pos-cart-unit">
                              {unitLabels.get(line.product.baseUnit) ?? line.product.baseUnit}
                            </span>
                          </th>
                          <td data-label="Quantity">
                            <input
                              className="pos-quantity-input"
                              type="text"
                              inputMode="decimal"
                              value={line.quantity}
                              maxLength={15}
                              aria-label={`Quantity for ${line.product.name}`}
                              aria-invalid={!quantityIsValid}
                              onChange={(event) => updateQuantity(line.product.id, event.target.value)}
                            />
                            {!quantityIsValid && (
                              <span className="pos-quantity-error">
                                {quantityError(line.product.quantityPrecision)}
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
        </div>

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

          <fieldset className="pos-payment-options">
            <legend>Payment method</legend>
            {([
              ['CASH', 'Cash'],
              ['CARD', 'Card'],
              ['BANK_QR', 'Bank/QR'],
            ] as const).map(([value, label]) => (
              <label className="pos-payment-option" key={value}>
                <input
                  type="radio"
                  name="payment-method"
                  value={value}
                  checked={paymentMethod === value}
                  onChange={() => setPaymentMethod(value)}
                />
                <span>{label}</span>
              </label>
            ))}
          </fieldset>

          <Button type="button" className="pos-complete-button" disabled>
            Complete sale
          </Button>
          <p className="pos-checkout-notice" role="status">
            Checkout is not available yet. No sale will be recorded.
          </p>
        </aside>
      </div>
    </section>
  )
}
