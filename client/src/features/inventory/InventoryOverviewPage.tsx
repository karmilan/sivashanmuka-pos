import { useEffect, useState, type FormEvent } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import type { Role, ShopDto } from '../../../../shared/api'
import { productSellingMethods } from '../../../../shared/product-selling-method'
import { Button } from '../../components/ui/button'
import { ApiClientError, apiRequest } from '../../lib/api'
import { parseQuantityUnits } from '../pos/money'
import type { InventoryItem } from './OpeningStockPage'
import { isValidExpiryDate, isValidOpeningQuantity, isValidReorderLevel } from './opening-stock'

type OverviewItem = InventoryItem & {
  quantityOnHand: string
  saleableQuantity: string
  reorderLevel: string
  outOfStock: boolean
  batches: Array<{
    id: string
    expiryDate: string
    remainingQty: string
    expired: boolean
    expiring: boolean
  }>
}
type InventoryList = { items: OverviewItem[]; total: number }
type Filter = '' | 'low' | 'out' | 'expiring' | 'expired'
type StockAction = 'receive' | 'adjust'
type StockActionInput = {
  action: StockAction
  quantity: string
  direction: 'INCREASE' | 'DECREASE'
  reason: string
  expiryDate: string
}
type SavedStockAction = StockActionInput & { idempotencyKey: string }

function stockPayload(input: StockActionInput) {
  return input.action === 'receive'
    ? { quantity: input.quantity, ...(input.expiryDate && { expiryDate: input.expiryDate }) }
    : {
      direction: input.direction,
      quantity: input.quantity,
      reason: input.reason,
      ...(input.direction === 'INCREASE' && input.expiryDate && { expiryDate: input.expiryDate }),
    }
}

function readStockAction(storage: Storage, key: string): SavedStockAction | null {
  const raw = storage.getItem(key)
  if (raw === null) return null
  const value: unknown = JSON.parse(raw)
  if (typeof value !== 'object' || value === null
    || !('idempotencyKey' in value) || typeof value.idempotencyKey !== 'string'
    || !('action' in value) || (value.action !== 'receive' && value.action !== 'adjust')
    || !('quantity' in value) || typeof value.quantity !== 'string'
    || !('direction' in value) || (value.direction !== 'INCREASE' && value.direction !== 'DECREASE')
    || !('reason' in value) || typeof value.reason !== 'string'
    || !('expiryDate' in value) || typeof value.expiryDate !== 'string') {
    throw new Error('Saved stock change could not be read.')
  }
  return {
    idempotencyKey: value.idempotencyKey,
    action: value.action,
    quantity: value.quantity,
    direction: value.direction,
    reason: value.reason,
    expiryDate: value.expiryDate,
  }
}

const pageSize = 25
const unitLabels = new Map<string, string>(
  productSellingMethods.flatMap(({ units }) => units.map(({ value, label }) => [value, label] as const)),
)

function errorMessage(error: unknown): string {
  if (!(error instanceof ApiClientError)) return 'Connection lost. Check your connection and try again.'
  if (error.status === 401) return 'Your session has expired. Sign in again.'
  if (error.status === 403) return 'You do not have permission for this shop.'
  return error.details?.length
    ? `${error.message} ${error.details.map((detail) => detail.message).join(' ')}`
    : error.message
}

function statusFor(item: OverviewItem): string {
  if (!item.stockInitialized) return 'Stock not entered'
  if (item.outOfStock) return 'Out of Stock'
  const quantity = parseQuantityUnits(item.saleableQuantity, item.product.quantityPrecision)
  const minimum = item.reorderLevel === '0'
    ? 0n
    : parseQuantityUnits(item.reorderLevel, item.product.quantityPrecision)
  if (quantity === null || minimum === null) return 'Check stock'
  return quantity <= minimum ? 'Low Stock' : 'In Stock'
}

function statusClass(status: string): string {
  if (status === 'Out of Stock') return 'is-out-of-stock'
  if (status === 'Low Stock') return 'is-low-stock'
  if (status === 'Stock not entered' || status === 'Check stock') return 'is-not-recorded'
  return 'is-in-stock'
}

function InventoryCard({ item, shop, userId, onOpenStock }: {
  item: OverviewItem
  shop: ShopDto & { role: Role }
  userId: string
  onOpenStock: (item: InventoryItem) => void
}) {
  const queryClient = useQueryClient()
  const storageKey = `yuva.inventory-change.${shop.id}.${userId}.${item.product.id}`
  const [recovery] = useState(() => {
    try { return { pending: readStockAction(window.localStorage, storageKey), error: false } }
    catch { return { pending: null, error: true } }
  })
  const [pendingChange, setPendingChange] = useState(recovery.pending)
  const [stockStorageError, setStockStorageError] = useState(recovery.error)
  const [checkingStock, setCheckingStock] = useState(false)
  const [editing, setEditing] = useState(false)
  const [stockAction, setStockAction] = useState<StockAction | null>(recovery.pending?.action ?? null)
  const [level, setLevel] = useState(item.reorderLevel)
  const [quantity, setQuantity] = useState(recovery.pending?.quantity ?? '')
  const [direction, setDirection] = useState<'INCREASE' | 'DECREASE'>(recovery.pending?.direction ?? 'INCREASE')
  const [reason, setReason] = useState(recovery.pending?.reason ?? '')
  const [expiryDate, setExpiryDate] = useState(recovery.pending?.expiryDate ?? '')
  const [submitted, setSubmitted] = useState(false)
  const [notice, setNotice] = useState('')
  const canWrite = shop.role === 'OWNER' || shop.role === 'MANAGER'
  const invalid = !isValidReorderLevel(level.trim(), item.product.quantityPrecision)
  const quantityInvalid = !isValidOpeningQuantity(quantity.trim(), item.product.quantityPrecision)
  const needsExpiryDate = item.product.tracksExpiry && (stockAction === 'receive' || direction === 'INCREASE')
  const expiryInvalid = Boolean(needsExpiryDate && !isValidExpiryDate(expiryDate))
  const save = useMutation({
    mutationFn: () => apiRequest<{ reorderLevel: string }>(
      `/shops/${shop.id}/inventory/${item.product.id}/reorder-level`,
      { method: 'PATCH', headers: { 'X-Shop-Id': shop.id }, body: JSON.stringify({ reorderLevel: level.trim() }) },
    ),
    onSuccess: async () => {
      setEditing(false)
      setNotice('Low-stock level saved.')
      await queryClient.invalidateQueries({ queryKey: ['inventory', shop.id] })
    },
    onError: (error) => setNotice(errorMessage(error)),
  })
  const changeStock = useMutation({
    mutationFn: (input: SavedStockAction) => apiRequest<unknown>(
      `/shops/${shop.id}/inventory/${item.product.id}/${input.action === 'receive' ? 'receipts' : 'adjustments'}`,
      {
        method: 'POST',
        headers: { 'X-Shop-Id': shop.id, 'Idempotency-Key': input.idempotencyKey },
        body: JSON.stringify(stockPayload(input)),
      },
    ),
    onSuccess: async (_result, input) => {
      const saved = readStockAction(window.localStorage, storageKey)
      if (!saved || saved.idempotencyKey !== input.idempotencyKey) throw new Error('Saved stock change changed.')
      window.localStorage.removeItem(storageKey)
      setPendingChange(null)
      setStockAction(null)
      setQuantity('')
      setExpiryDate('')
      setReason('')
      setNotice(stockAction === 'receive' ? 'Stock received.' : 'Stock changed.')
      await queryClient.invalidateQueries({ queryKey: ['inventory', shop.id] })
    },
    onError: (error) => setNotice(
      `The stock change is not confirmed. Retry safely or ask a manager for help. ${errorMessage(error)}`,
    ),
  })

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setSubmitted(true)
    if (!invalid && !save.isPending) {
      setNotice('')
      save.mutate()
    }
  }

  async function submitStockAction(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setSubmitted(true)
    if (quantityInvalid || expiryInvalid || (stockAction === 'adjust' && !reason.trim()) || changeStock.isPending || checkingStock || !stockAction || stockStorageError) return
    if (!navigator.locks || !window.crypto?.randomUUID) {
      setNotice('This browser cannot safely save stock changes. Ask a manager for help.')
      return
    }
    setNotice('')
    try {
      await navigator.locks.request(storageKey, { ifAvailable: true }, async (lock) => {
        if (!lock) {
          setNotice('This stock change is being checked in another tab. Please wait.')
          return
        }
        const saved = readStockAction(window.localStorage, storageKey)
        if ((saved && saved.idempotencyKey !== pendingChange?.idempotencyKey) || (!saved && pendingChange)) {
          setStockStorageError(true)
          setNotice('An earlier stock change needs checking. Return to this page to review it.')
          return
        }
        const input = saved ?? {
          action: stockAction, quantity: quantity.trim(), direction, reason: reason.trim(), expiryDate,
          idempotencyKey: window.crypto.randomUUID(),
        }
        if (!saved) window.localStorage.setItem(storageKey, JSON.stringify(input))
        setPendingChange(input)
        await changeStock.mutateAsync(input)
      })
    } catch (error) {
      if (!(error instanceof ApiClientError)) {
        setNotice('The stock change is not confirmed. Retry safely or ask a manager for help.')
      }
    }
  }

  async function checkStockAction() {
    if (!pendingChange || checkingStock || changeStock.isPending || !navigator.locks) return
    setCheckingStock(true)
    try {
      await navigator.locks.request(storageKey, { ifAvailable: true }, async (lock) => {
        if (!lock) {
          setNotice('This stock change is being checked in another tab. Please wait.')
          return
        }
        const saved = readStockAction(window.localStorage, storageKey)
        if (!saved || saved.idempotencyKey !== pendingChange.idempotencyKey) {
          setStockStorageError(true)
          throw new Error('Saved stock change changed.')
        }
        const response = await apiRequest<unknown>(`/shops/${shop.id}/inventory/${item.product.id}/change-reconcile`, {
          method: 'POST',
          headers: { 'X-Shop-Id': shop.id, 'Idempotency-Key': saved.idempotencyKey },
          body: JSON.stringify({ action: saved.action, input: stockPayload(saved) }),
        })
        if (typeof response !== 'object' || response === null || !('status' in response)
          || (response.status !== 'completed' && response.status !== 'not-recorded')) {
          throw new Error('Invalid stock response.')
        }
        window.localStorage.removeItem(storageKey)
        setPendingChange(null)
        changeStock.reset()
        if (response.status === 'completed') {
          setStockAction(null)
          setQuantity('')
          setExpiryDate('')
          setReason('')
          setNotice(saved.action === 'receive' ? 'Stock received.' : 'Stock changed.')
          await queryClient.invalidateQueries({ queryKey: ['inventory', shop.id] })
        } else {
          setNotice('The stock change was not recorded. You can correct the details and try again.')
        }
      })
    } catch (error) {
      setNotice(`The stock change is not confirmed. Ask a manager for help. ${errorMessage(error)}`)
    } finally {
      setCheckingStock(false)
    }
  }

  const currentStatus = statusFor(item)
  const stockActionPending = changeStock.isPending || checkingStock || Boolean(pendingChange) || stockStorageError

  return (
    <li className="inventory-card">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h3 className="font-semibold">{item.product.name}</h3>
          {!item.product.active && <p className="muted">Inactive product</p>}
        </div>
        <div className="inventory-stock-summary">
          <strong>Current stock: {item.stockInitialized
            ? `${item.quantityOnHand} ${unitLabels.get(item.product.baseUnit) ?? item.product.baseUnit}`
            : 'Not entered'}</strong>
          <span className={`inventory-status ${statusClass(currentStatus)}`}>{currentStatus}</span>
        </div>
      </div>
      {item.batches.some((batch) => batch.remainingQty !== '0') && (
        <ul className="inventory-expiry-list" aria-label={`Expiry information for ${item.product.name}`}>
          {item.batches.filter((batch) => batch.remainingQty !== '0').map((batch) => (
            <li key={batch.id}>
              <span>Expires {batch.expiryDate} · {batch.remainingQty} {unitLabels.get(item.product.baseUnit) ?? item.product.baseUnit}</span>
              {batch.expired && <strong>Expired – Do Not Sell</strong>}
              {!batch.expired && batch.expiring && <strong>Expiring</strong>}
            </li>
          ))}
        </ul>
      )}
      <div className="mt-3 flex flex-wrap items-center gap-3">
        {canWrite && <span>Minimum stock: {item.reorderLevel} {unitLabels.get(item.product.baseUnit) ?? item.product.baseUnit}</span>}
        {canWrite && !editing && !stockAction && !stockStorageError && item.product.active && item.stockInitialized && (
          <>
            <Button type="button" variant="secondary" className="min-h-12" onClick={() => {
              setStockAction('receive')
              setQuantity('')
              setDirection('INCREASE')
              setReason('')
              setExpiryDate('')
              setSubmitted(false)
              setNotice('')
              changeStock.reset()
              save.reset()
            }}>Receive Stock</Button>
            <Button type="button" variant="secondary" className="min-h-12" onClick={() => {
              setStockAction('adjust')
              setQuantity('')
              setDirection('INCREASE')
              setReason('')
              setExpiryDate('')
              setSubmitted(false)
              setNotice('')
              changeStock.reset()
              save.reset()
            }}>Change Stock</Button>
          </>
        )}
        {canWrite && !editing && !stockAction && (
          <Button type="button" variant="secondary" className="min-h-12" onClick={() => {
            setLevel(item.reorderLevel)
            setSubmitted(false)
            setNotice('')
            save.reset()
            changeStock.reset()
            setEditing(true)
          }}>Change minimum stock</Button>
        )}
        {canWrite && !editing && !stockAction && item.product.active && !item.stockInitialized && (
          <Button type="button" className="min-h-12" onClick={() => onOpenStock(item)}>Add Opening Stock</Button>
        )}
      </div>
      {stockAction && (
        <form className="inventory-action-form" onSubmit={(event) => { void submitStockAction(event) }} noValidate>
          <h4>{stockAction === 'receive' ? 'Receive Stock' : 'Change Stock'}</h4>
          {stockAction === 'adjust' && (
            <div className="product-form-field">
              <label htmlFor={`stock-direction-${item.product.id}`}>Change type</label>
              <select id={`stock-direction-${item.product.id}`} className="min-h-12" value={direction}
                disabled={stockActionPending} onChange={(event) => setDirection(event.target.value as 'INCREASE' | 'DECREASE')}>
                <option value="INCREASE">Add stock</option>
                <option value="DECREASE">Remove stock</option>
              </select>
            </div>
          )}
          <div className="product-form-field">
            <label htmlFor={`stock-quantity-${item.product.id}`}>Quantity *</label>
            <input id={`stock-quantity-${item.product.id}`} type="text" inputMode="decimal" maxLength={15}
              className="min-h-12" value={quantity} disabled={stockActionPending} aria-invalid={submitted && quantityInvalid}
              onChange={(event) => setQuantity(event.target.value)} />
            {submitted && quantityInvalid && <span className="form-error">Enter a valid quantity with up to {item.product.quantityPrecision} decimal places.</span>}
          </div>
          {needsExpiryDate && (
            <div className="product-form-field">
              <label htmlFor={`stock-expiry-${item.product.id}`}>Expiry date *</label>
              <input id={`stock-expiry-${item.product.id}`} type="date" className="min-h-12" value={expiryDate}
                disabled={stockActionPending} aria-invalid={submitted && expiryInvalid}
                onChange={(event) => setExpiryDate(event.target.value)} />
              {submitted && expiryInvalid && <span className="form-error">Enter a valid expiry date.</span>}
            </div>
          )}
          {stockAction === 'adjust' && (
            <div className="product-form-field">
              <label htmlFor={`stock-reason-${item.product.id}`}>Reason *</label>
              <input id={`stock-reason-${item.product.id}`} type="text" maxLength={500} className="min-h-12"
                value={reason} disabled={stockActionPending} aria-invalid={submitted && !reason.trim()}
                onChange={(event) => setReason(event.target.value)} />
              {submitted && !reason.trim() && <span className="form-error">Enter a reason for the change.</span>}
            </div>
          )}
          <div className="flex flex-wrap gap-2">
            <Button type="submit" className="min-h-12" disabled={changeStock.isPending || checkingStock || stockStorageError}>
              {changeStock.isPending ? 'Saving…' : pendingChange ? 'Retry safely' : 'Save'}
            </Button>
            {pendingChange && (
              <Button type="button" variant="secondary" className="min-h-12"
                disabled={changeStock.isPending || checkingStock || stockStorageError}
                onClick={() => { void checkStockAction() }}>
                {checkingStock ? 'Checking…' : 'Check stock change'}
              </Button>
            )}
            <Button type="button" variant="secondary" className="min-h-12" disabled={stockActionPending}
              onClick={() => {
                setStockAction(null)
                setQuantity('')
                setDirection('INCREASE')
                setReason('')
                setExpiryDate('')
                setSubmitted(false)
                setNotice('')
              }}>Cancel</Button>
          </div>
        </form>
      )}
      {stockStorageError && <p className="form-error" role="alert">The saved stock change could not be checked safely. Ask a manager for help.</p>}
      {editing && (
        <form className="mt-3 flex flex-wrap items-end gap-3" onSubmit={submit} noValidate>
          <div className="product-form-field">
            <label htmlFor={`reorder-${item.product.id}`}>Minimum stock</label>
            <input id={`reorder-${item.product.id}`} type="text" inputMode="decimal" maxLength={15}
              className="min-h-12" value={level} disabled={save.isPending} aria-invalid={submitted && invalid}
              onChange={(event) => setLevel(event.target.value)} />
            {submitted && invalid && <span className="form-error">Enter zero or a valid quantity with up to {item.product.quantityPrecision} decimal places.</span>}
          </div>
          <Button type="submit" className="min-h-12" disabled={save.isPending}>Save</Button>
          <Button type="button" variant="secondary" className="min-h-12" disabled={save.isPending}
            onClick={() => { setEditing(false); setNotice('') }}>Cancel</Button>
        </form>
      )}
      {notice && <p className={save.isError || changeStock.isError ? 'form-error' : 'form-success'}
        role={save.isError || changeStock.isError ? 'alert' : 'status'}>{notice}</p>}
    </li>
  )
}

export function InventoryOverviewPage({ shop, userId, onOpenStock }: {
  shop: ShopDto & { role: Role }
  userId: string
  onOpenStock: (item: InventoryItem) => void
}) {
  const [search, setSearch] = useState('')
  const [debouncedSearch, setDebouncedSearch] = useState('')
  const [filter, setFilter] = useState<Filter>('')
  const [page, setPage] = useState(1)

  useEffect(() => {
    const timer = window.setTimeout(() => setDebouncedSearch(search.trim()), 250)
    return () => window.clearTimeout(timer)
  }, [search])

  const inventory = useQuery({
    queryKey: ['inventory', shop.id, 'overview', debouncedSearch, filter, page],
    queryFn: () => {
      const params = new URLSearchParams({ page: String(page), pageSize: String(pageSize) })
      if (debouncedSearch) params.set('q', debouncedSearch)
      if (filter) params.set('status', filter)
      return apiRequest<InventoryList>(`/shops/${shop.id}/inventory?${params}`, {
        headers: { 'X-Shop-Id': shop.id },
      })
    },
    retry: false,
  })
  const searchUpdating = search.trim() !== debouncedSearch
  const pages = Math.max(1, Math.ceil((inventory.data?.total ?? 0) / pageSize))

  return (
    <section className="workspace-section" aria-labelledby="inventory-overview-heading">
      <div className="section-heading">
        <div><p className="eyebrow">INVENTORY · {shop.name}</p><h2 id="inventory-overview-heading">Inventory overview</h2></div>
      </div>
      <div className="product-filters">
        <div className="product-filter-field product-search-field">
          <label htmlFor="inventory-search">Search products</label>
          <input id="inventory-search" type="search" maxLength={100} value={search} placeholder="Name, SKU or barcode"
            onChange={(event) => { setSearch(event.target.value); setPage(1) }} />
        </div>
        <div className="product-filter-field">
          <label htmlFor="inventory-status">Show</label>
          <select id="inventory-status" value={filter} onChange={(event) => {
            setFilter(event.target.value as Filter)
            setPage(1)
          }}>
            <option value="">All products</option><option value="low">Low Stock</option>
            <option value="out">Out of Stock</option><option value="expiring">Expiring</option>
            <option value="expired">Expired – Do Not Sell</option>
          </select>
        </div>
      </div>
      {filter === 'expiring' && <p className="muted">Includes today and the next 30 days.</p>}
      {(inventory.isPending || searchUpdating) && <p role="status">Loading inventory…</p>}
      {inventory.isError && <div className="product-error" role="alert">
        <p>{errorMessage(inventory.error)}</p>
        <Button type="button" variant="secondary" onClick={() => { void inventory.refetch() }}>Retry</Button>
      </div>}
      {!searchUpdating && inventory.data && <>
        {inventory.data.items.length === 0 && <p className="muted">No products match your search and filter.</p>}
        <ul className="grid gap-3" aria-label="Inventory products">
          {inventory.data.items.map((item) => <InventoryCard key={item.product.id} item={item} shop={shop} userId={userId} onOpenStock={onOpenStock} />)}
        </ul>
        <div className="product-pagination">
          <span className="count-label">{inventory.data.total} products</span>
          <div className="product-page-controls">
            <Button type="button" variant="secondary" disabled={page <= 1} onClick={() => setPage(page - 1)}>Previous</Button>
            <span>Page {page} of {pages}</span>
            <Button type="button" variant="secondary" disabled={page >= pages} onClick={() => setPage(page + 1)}>Next</Button>
          </div>
        </div>
      </>}
    </section>
  )
}
