import { useEffect, useRef, useState, type FormEvent } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import type { ProductUnit, Role, ShopDto } from '../../../../shared/api'
import { productSellingMethods } from '../../../../shared/product-selling-method'
import { Button } from '../../components/ui/button'
import { ApiClientError, apiRequest } from '../../lib/api'
import { getProduct } from '../products/api'
import { productQueryKeys } from '../products/queries'
import { isValidExpiryDate, isValidOpeningQuantity } from './opening-stock'

export type InventoryItem = {
  product: {
    id: string
    name: string
    sku: string | null
    baseUnit: ProductUnit
    quantityPrecision: number
    active: boolean
    tracksExpiry: boolean
  }
  openingStockCompleted: boolean
  stockInitialized: boolean
}

type InventoryList = { items: InventoryItem[]; page: number; pageSize: number; total: number }
type OpeningStockResult = { inventory: InventoryItem; movementIds: string[] }

const pageSize = 25
const unitLabels = new Map<string, string>(
  productSellingMethods.flatMap(({ units }) => units.map(({ value, label }) => [value, label] as const)),
)

function errorMessage(error: unknown): string {
  if (!(error instanceof ApiClientError)) return 'Connection lost. Check your connection and try again.'
  if (error.status === 401) return 'Your session has expired. Sign in again.'
  if (error.status === 403) return 'You do not have permission to change stock for this shop.'
  return error.details?.length
    ? `${error.message} ${error.details.map((detail) => detail.message).join(' ')}`
    : error.message
}

export function OpeningStockPage({ shop, initialProduct }: {
  shop: ShopDto & { role: Role }
  initialProduct?: InventoryItem | null
}) {
  const queryClient = useQueryClient()
  const [search, setSearch] = useState('')
  const [debouncedSearch, setDebouncedSearch] = useState('')
  const [page, setPage] = useState(1)
  const [selected, setSelected] = useState<InventoryItem | null>(initialProduct ?? null)
  const [quantity, setQuantity] = useState('')
  const [expiryDate, setExpiryDate] = useState('')
  const [notice, setNotice] = useState<{ type: 'success' | 'error'; text: string } | null>(null)
  const [submitted, setSubmitted] = useState(false)
  const submittingRef = useRef(false)
  const canWrite = shop.role === 'OWNER' || shop.role === 'MANAGER'

  useEffect(() => {
    const timer = window.setTimeout(() => setDebouncedSearch(search.trim()), 250)
    return () => window.clearTimeout(timer)
  }, [search])

  const inventoryQuery = useQuery({
    queryKey: ['inventory', shop.id, debouncedSearch, page],
    queryFn: () => {
      const params = new URLSearchParams({ page: String(page), pageSize: String(pageSize) })
      if (debouncedSearch) params.set('q', debouncedSearch)
      return apiRequest<InventoryList>(`/shops/${shop.id}/inventory?${params}`, {
        headers: { 'X-Shop-Id': shop.id },
      })
    },
    retry: false,
  })
  const productQuery = useQuery({
    queryKey: productQueryKeys.detail(selected?.product.id ?? ''),
    queryFn: () => {
      if (!selected) throw new Error('Choose a product.')
      return getProduct(selected.product.id)
    },
    enabled: Boolean(selected),
    retry: false,
  })
  const save = useMutation({
    mutationFn: ({ productId, input }: {
      productId: string
      input: { quantity: string; expiryDate?: string }
    }) => apiRequest<OpeningStockResult>(`/shops/${shop.id}/inventory/${productId}/opening-stock`, {
      method: 'POST',
      headers: { 'X-Shop-Id': shop.id },
      body: JSON.stringify(input),
    }),
    onSuccess: async (result) => {
      setSelected(result.inventory)
      setNotice({ type: 'success', text: `Opening stock saved for ${result.inventory.product.name}.` })
      await queryClient.invalidateQueries({ queryKey: ['inventory', shop.id] })
    },
    onError: async (error) => {
      const uncertain = !(error instanceof ApiClientError) || error.status >= 500 || error.status === 408
      if (error instanceof ApiClientError
        && (error.code === 'OPENING_STOCK_ALREADY_SET' || error.code === 'OPENING_STOCK_NOT_FIRST')) {
        setSelected((item) => item ? {
          ...item,
          openingStockCompleted: error.code === 'OPENING_STOCK_ALREADY_SET' || item.openingStockCompleted,
          stockInitialized: true,
        } : item)
      }
      setNotice({
        type: 'error',
        text: uncertain
          ? 'The result could not be confirmed. Check this product’s stock before trying again.'
          : errorMessage(error),
      })
      await queryClient.invalidateQueries({ queryKey: ['inventory', shop.id] })
    },
  })

  const current = selected
    ? selected.stockInitialized ? selected
      : inventoryQuery.data?.items.find((item) => item.product.id === selected.product.id) ?? selected
    : null
  const quantityInvalid = Boolean(current && !isValidOpeningQuantity(quantity.trim(), current.product.quantityPrecision))
  const expiryInvalid = Boolean(current?.product.tracksExpiry && !isValidExpiryDate(expiryDate))

  function chooseProduct(item: InventoryItem) {
    setSelected(item)
    setQuantity('')
    setExpiryDate('')
    setNotice(null)
    setSubmitted(false)
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setSubmitted(true)
    if (!current || !canWrite || current.stockInitialized || !current.product.active
      || submittingRef.current || quantityInvalid || expiryInvalid) return
    submittingRef.current = true
    setNotice(null)
    save.mutate({
      productId: current.product.id,
      input: {
        quantity: quantity.trim(),
        ...(current.product.tracksExpiry && { expiryDate }),
      },
    }, { onSettled: () => { submittingRef.current = false } })
  }

  const searchUpdating = search.trim() !== debouncedSearch
  const pages = Math.max(1, Math.ceil((inventoryQuery.data?.total ?? 0) / pageSize))

  return (
    <section className="workspace-section" aria-labelledby="opening-stock-heading">
      <div className="section-heading">
        <div><p className="eyebrow">INVENTORY · {shop.name}</p><h2 id="opening-stock-heading">Opening stock</h2></div>
      </div>
      {!canWrite && (
        <p className="form-error" role="status">Only an owner or manager for this shop can enter opening stock.</p>
      )}
      <div className="product-filter-field mb-5">
        <label htmlFor="opening-stock-search">Search products</label>
        <input id="opening-stock-search" type="search" value={search} maxLength={100}
          placeholder="Name, SKU or barcode"
          onChange={(event) => {
            setSearch(event.target.value)
            setPage(1)
          }} />
      </div>
      {(inventoryQuery.isPending || searchUpdating) && <p role="status">Loading products…</p>}
      {inventoryQuery.isError && (
        <div className="product-error" role="alert">
          <p>{errorMessage(inventoryQuery.error)}</p>
          <Button type="button" variant="secondary" onClick={() => { void inventoryQuery.refetch() }}>Retry</Button>
        </div>
      )}
      {!searchUpdating && inventoryQuery.data && (
        <>
          {inventoryQuery.data.items.length === 0 && <p className="muted">No products match your search.</p>}
          <ul className="grid gap-2" aria-label="Products">
            {inventoryQuery.data.items.map((item) => (
              <li key={item.product.id}>
                <button type="button"
                  className="flex min-h-12 w-full flex-wrap items-center justify-between gap-2 border border-[#dce3db] bg-white px-4 py-3 text-left focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#d88a4d]"
                  disabled={save.isPending}
                  onClick={() => chooseProduct(item)}>
                  <span><strong>{item.product.name}</strong> · {item.product.sku || 'No SKU'} · {unitLabels.get(item.product.baseUnit)}</span>
                  <span>{!item.product.active ? 'Inactive' : item.openingStockCompleted ? 'Opening stock recorded' : item.stockInitialized ? 'Stock already exists' : 'Not recorded'}</span>
                </button>
              </li>
            ))}
          </ul>
          <div className="product-pagination">
            <span className="count-label">{inventoryQuery.data.total} products</span>
            <div className="product-page-controls">
              <Button type="button" variant="secondary" disabled={page <= 1 || save.isPending} onClick={() => setPage(page - 1)}>Previous</Button>
              <span>Page {page} of {pages}</span>
              <Button type="button" variant="secondary" disabled={page >= pages || save.isPending} onClick={() => setPage(page + 1)}>Next</Button>
            </div>
          </div>
        </>
      )}
      {current && (
        <form className="product-editor product-form" onSubmit={submit} noValidate>
          <div className="product-editor-heading">
            <h3>{current.product.name}</h3>
            <span>{unitLabels.get(current.product.baseUnit)}</span>
          </div>
          <p className="muted">SKU: {current.product.sku || 'Not set'}</p>
          {productQuery.isPending && <p className="muted" role="status">Loading barcodes…</p>}
          {productQuery.isError && (
            <div className="product-error" role="alert">
              <p>Could not load barcodes. {errorMessage(productQuery.error)}</p>
              <Button type="button" variant="secondary" onClick={() => { void productQuery.refetch() }}>Retry</Button>
            </div>
          )}
          {productQuery.data && <p className="muted">Barcode: {productQuery.data.barcodes.map(({ barcode }) => barcode).join(', ') || 'Not set'}</p>}
          {!current.product.active && <p className="form-error">Opening stock cannot be entered for an inactive product.</p>}
          {current.stockInitialized && (
            <p className="form-error">{current.openingStockCompleted
              ? 'Opening stock has already been recorded for this product and shop.'
              : 'Stock movements already exist for this product and shop. Ask a manager for help.'}</p>
          )}
          {canWrite && !current.stockInitialized && current.product.active && (
            <>
              <div className="product-form-grid">
                <div className="product-form-field">
                  <label htmlFor="opening-stock-quantity">Opening quantity *</label>
                  <input id="opening-stock-quantity" type="text" inputMode="decimal" value={quantity} required
                    className="min-h-12" maxLength={15} disabled={save.isPending}
                    aria-invalid={submitted && quantityInvalid}
                    aria-describedby="opening-quantity-help"
                    onChange={(event) => setQuantity(event.target.value)} />
                  <span id="opening-quantity-help" className={submitted && quantityInvalid ? 'form-error' : 'muted'}>
                    Enter a quantity greater than zero, with up to {current.product.quantityPrecision} decimal places.
                  </span>
                </div>
                {current.product.tracksExpiry && (
                  <>
                    <div className="product-form-field">
                      <label htmlFor="opening-stock-expiry">Expiry date *</label>
                      <input id="opening-stock-expiry" type="date" value={expiryDate} className="min-h-12" required
                        disabled={save.isPending} aria-invalid={submitted && expiryInvalid}
                        onChange={(event) => setExpiryDate(event.target.value)} />
                      {submitted && expiryInvalid && <span className="form-error">Enter a valid expiry date.</span>}
                    </div>
                  </>
                )}
              </div>
              <Button type="submit" className="min-h-12 self-start" disabled={save.isPending}>
                {save.isPending ? 'Saving…' : 'Save opening stock'}
              </Button>
            </>
          )}
        </form>
      )}
      {notice && <p className={notice.type === 'success' ? 'form-success' : 'form-error'}
        role={notice.type === 'success' ? 'status' : 'alert'}>{notice.text}</p>}
    </section>
  )
}
