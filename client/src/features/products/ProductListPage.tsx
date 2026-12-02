import { useState } from 'react'
import { useQueries } from '@tanstack/react-query'
import type { CategoryListQuery } from '../../../../shared/api'
import { Button } from '../../components/ui/button'
import { ApiClientError } from '../../lib/api'
import { getCategories } from '../categories/api'
import { categoryQueryKeys } from '../categories/queries'
import { useCategories } from '../categories/queries'
import { ProductEditor } from './ProductEditor'
import { useProducts } from './queries'

const pageSize = 50
const categoryPageSize = 100

function errorMessage(error: unknown): string {
  if (!(error instanceof ApiClientError)) return 'Could not load products. Please try again.'
  if (error.status === 401) return 'Your session has expired. Sign in again to view products.'
  if (error.status === 403) {
    return error.code === 'SHOP_FORBIDDEN'
      ? 'An active shop membership is required to view products.'
      : 'You are not authorized to view products.'
  }
  return error.message
}

export function ProductListPage({ isOwner }: { isOwner: boolean }) {
  const [search, setSearch] = useState('')
  const [categoryId, setCategoryId] = useState('')
  const [activeFilter, setActiveFilter] = useState<'all' | 'active' | 'inactive'>('all')
  const [page, setPage] = useState(1)
  const [categoryPageCount, setCategoryPageCount] = useState(1)
  const [isCreating, setIsCreating] = useState(false)
  const [editingProductId, setEditingProductId] = useState<string | null>(null)
  const [feedback, setFeedback] = useState<{ type: 'success' | 'error'; message: string } | null>(null)

  const categoriesQuery = useCategories({ page: 1, pageSize: categoryPageSize })
  const additionalCategoryQueries = useQueries({
    queries: Array.from({ length: categoryPageCount - 1 }, (_, index) => {
      const query: CategoryListQuery = { page: index + 2, pageSize: categoryPageSize }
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
  const productsQuery = useProducts({
    ...(search.trim() && { q: search.trim() }),
    ...(categoryId && { categoryId }),
    ...(activeFilter !== 'all' && { active: activeFilter === 'active' }),
    page,
    pageSize,
  })
  const categoryNames = new Map(
    categories.map((category) => [category.id, category.name]),
  )

  return (
    <section className="workspace-section" aria-labelledby="product-list-heading">
      <div className="section-heading">
        <div>
          <p className="eyebrow">SHARED CATALOGUE</p>
          <h2 id="product-list-heading">Products</h2>
        </div>
        <div className="product-heading-actions">
          {productsQuery.data && (
            <span className="count-label">
              {productsQuery.data.total} {productsQuery.data.total === 1 ? 'product' : 'products'}
            </span>
          )}
          {isOwner && !isCreating && !editingProductId && (
            <Button
              type="button"
              size="small"
              onClick={() => {
                setIsCreating(true)
                setFeedback(null)
              }}
            >
              Create product
            </Button>
          )}
        </div>
      </div>

      {(isCreating || editingProductId) && isOwner && (
        <ProductEditor
          productId={editingProductId}
          categories={categories}
          hasMoreCategories={Boolean(
            categoriesQuery.data && categories.length < categoriesQuery.data.total,
          )}
          isLoadingMoreCategories={categoryPagesLoading}
          onLoadMoreCategories={() => setCategoryPageCount((current) => current + 1)}
          onCancel={() => {
            setIsCreating(false)
            setEditingProductId(null)
          }}
          onSaved={(message) => {
            setIsCreating(false)
            setEditingProductId(null)
            setFeedback({ type: 'success', message })
          }}
        />
      )}

      {feedback && (
        <p
          className={`product-feedback ${feedback.type === 'error' ? 'is-error' : 'is-success'}`}
          role={feedback.type === 'error' ? 'alert' : 'status'}
          aria-live="polite"
        >
          {feedback.message}
        </p>
      )}

      <div className="product-filters" aria-label="Product filters">
        <div className="product-filter-field product-search-field">
          <label htmlFor="product-search">Search products</label>
          <input
            id="product-search"
            type="search"
            value={search}
            placeholder="Name, SKU, or barcode"
            onChange={(event) => {
              setSearch(event.target.value)
              setPage(1)
            }}
          />
        </div>
        <div className="product-filter-field">
          <label htmlFor="product-category-filter">Category</label>
          <select
            id="product-category-filter"
            value={categoryId}
            disabled={categoriesQuery.isPending || Boolean(categoryPageError)}
            onChange={(event) => {
              setCategoryId(event.target.value)
              setPage(1)
            }}
          >
            <option value="">All categories</option>
            {categories.map((category) => (
              <option key={category.id} value={category.id}>{category.name}</option>
            ))}
          </select>
        </div>
        <div className="product-filter-field">
          <label htmlFor="product-status-filter">Status</label>
          <select
            id="product-status-filter"
            value={activeFilter}
            onChange={(event) => {
              setActiveFilter(event.target.value as typeof activeFilter)
              setPage(1)
            }}
          >
            <option value="all">All statuses</option>
            <option value="active">Active</option>
            <option value="inactive">Inactive</option>
          </select>
        </div>
      </div>

      {categoryPageError && (
        <div className="product-category-error" role="alert">
          <p>{`Could not load category filters. ${errorMessage(categoryPageError)}`}</p>
          <Button
            type="button"
            variant="secondary"
            size="small"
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
            Retry categories
          </Button>
        </div>
      )}
      {!categoryPageError && categoriesQuery.data && categories.length < categoriesQuery.data.total && (
        <div className="product-category-more">
          <Button
            type="button"
            size="small"
            variant="secondary"
            disabled={categoryPagesLoading}
            onClick={() => setCategoryPageCount((current) => current + 1)}
          >
            {categoryPagesLoading ? 'Loading categories…' : 'Load more categories'}
          </Button>
          <span className="count-label" aria-live="polite">
            {categories.length} of {categoriesQuery.data.total} categories loaded
          </span>
        </div>
      )}

      {productsQuery.isPending && (
        <p className="product-message muted" role="status" aria-live="polite">Loading products…</p>
      )}

      {productsQuery.isError && (
        <div className="product-message product-error" role="alert">
          <p>{errorMessage(productsQuery.error)}</p>
          <Button type="button" variant="secondary" size="small" onClick={() => productsQuery.refetch()}>
            Retry
          </Button>
        </div>
      )}

      {productsQuery.data && productsQuery.data.products.length === 0 && (
        <p className="product-message muted" role="status">No products match these filters.</p>
      )}

      {productsQuery.data && productsQuery.data.products.length > 0 && (
        <div className="product-table-wrap">
          <table className="product-table">
            <caption className="visually-hidden">Shared product catalogue</caption>
            <thead>
              <tr>
                <th scope="col">Product</th>
                <th scope="col">SKU</th>
                <th scope="col">Category</th>
                <th scope="col">Base unit</th>
                <th scope="col">Selling price</th>
                <th scope="col">Status</th>
                {isOwner && <th scope="col">Actions</th>}
              </tr>
            </thead>
            <tbody>
              {productsQuery.data.products.map((product) => (
                <tr key={product.id}>
                  <th scope="row">{product.name}</th>
                  <td>{product.sku ?? '—'}</td>
                  <td>
                    {product.categoryId === null
                      ? 'Uncategorized'
                      : categoryNames.get(product.categoryId) ?? 'Category unavailable'}
                  </td>
                  <td>{product.baseUnit}</td>
                  <td>LKR {product.defaultSellingPrice}</td>
                  <td>
                    <span className={`product-state ${product.active ? 'is-active' : 'is-inactive'}`}>
                      {product.active ? 'Active' : 'Inactive'}
                    </span>
                  </td>
                  {isOwner && (
                    <td>
                      <Button
                        type="button"
                        size="small"
                        variant="secondary"
                        aria-label={`Edit ${product.name}`}
                        onClick={() => {
                          setIsCreating(false)
                          setEditingProductId(product.id)
                          setFeedback(null)
                        }}
                      >
                        Edit
                      </Button>
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {productsQuery.data && (
        <div className="product-pagination">
          <p className="count-label" aria-live="polite">
            {productsQuery.data.total === 0
              ? 'Showing 0 of 0 products'
              : `Showing ${(productsQuery.data.page - 1) * productsQuery.data.pageSize + 1}–${Math.min(
                productsQuery.data.page * productsQuery.data.pageSize,
                productsQuery.data.total,
              )} of ${productsQuery.data.total} products`}
          </p>
          <nav className="product-page-controls" aria-label="Product pagination">
            <Button
              type="button"
              variant="secondary"
              size="small"
              disabled={productsQuery.data.page <= 1 || productsQuery.isFetching}
              onClick={() => setPage((current) => Math.max(1, current - 1))}
            >
              Previous
            </Button>
            <span aria-current="page">
              Page {productsQuery.data.page} of {Math.max(
                1,
                Math.ceil(productsQuery.data.total / productsQuery.data.pageSize),
              )}
            </span>
            <Button
              type="button"
              variant="secondary"
              size="small"
              disabled={
                productsQuery.data.page * productsQuery.data.pageSize >= productsQuery.data.total
                || productsQuery.isFetching
              }
              onClick={() => setPage((current) => current + 1)}
            >
              Next
            </Button>
          </nav>
        </div>
      )}
    </section>
  )
}
