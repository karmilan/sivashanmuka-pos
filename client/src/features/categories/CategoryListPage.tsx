import { useState, type FormEvent } from 'react'
import type { CategoryDto, UpdateCategoryRequest } from '../../../../shared/api'
import { Button } from '../../components/ui/button'
import { ApiClientError } from '../../lib/api'
import { useCategories, useCreateCategory, useUpdateCategory } from './queries'

const pageSize = 50

type Feedback = {
  type: 'success' | 'error'
  message: string
}

function errorMessage(error: unknown): string {
  if (!(error instanceof ApiClientError)) return 'Something went wrong. Please try again.'
  if (error.status === 403) {
    return error.code === 'SHOP_FORBIDDEN'
      ? 'An active shop membership is required to view categories.'
      : 'Only an owner can manage categories.'
  }

  const details = error.details?.map(({ path, message }) =>
    `${path.length > 0 ? `${path.join('.')}: ` : ''}${message}`,
  )
  return details && details.length > 0 ? details.join(' ') : error.message
}

export function CategoryListPage({ isOwner }: { isOwner: boolean }) {
  const [page, setPage] = useState(1)
  const [isCreating, setIsCreating] = useState(false)
  const [newCategoryName, setNewCategoryName] = useState('')
  const [editingCategoryId, setEditingCategoryId] = useState<string | null>(null)
  const [editingCategoryName, setEditingCategoryName] = useState('')
  const [feedback, setFeedback] = useState<Feedback | null>(null)
  const categoriesQuery = useCategories({ page, pageSize })
  const createMutation = useCreateCategory()
  const updateMutation = useUpdateCategory()
  const mutationPending = createMutation.isPending || updateMutation.isPending

  function submitCreate(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const name = newCategoryName.trim()
    if (!name) {
      setFeedback({ type: 'error', message: 'Category name is required.' })
      return
    }

    setFeedback(null)
    createMutation.mutate(
      { name, active: true },
      {
        onSuccess: () => {
          setNewCategoryName('')
          setIsCreating(false)
          setFeedback({ type: 'success', message: 'Category created.' })
        },
        onError: (error) => setFeedback({ type: 'error', message: errorMessage(error) }),
      },
    )
  }

  function submitRename(event: FormEvent<HTMLFormElement>, categoryId: string) {
    event.preventDefault()
    const name = editingCategoryName.trim()
    if (!name) {
      setFeedback({ type: 'error', message: 'Category name is required.' })
      return
    }

    saveCategoryUpdate(categoryId, { name }, 'Category renamed.')
  }

  function saveCategoryUpdate(
    categoryId: string,
    input: UpdateCategoryRequest,
    successMessage: string,
  ) {
    setFeedback(null)
    updateMutation.mutate(
      { categoryId, input },
      {
        onSuccess: () => {
          setEditingCategoryId(null)
          setEditingCategoryName('')
          setFeedback({ type: 'success', message: successMessage })
        },
        onError: (error) => setFeedback({ type: 'error', message: errorMessage(error) }),
      },
    )
  }

  function beginEditing(category: CategoryDto) {
    setIsCreating(false)
    setNewCategoryName('')
    setEditingCategoryId(category.id)
    setEditingCategoryName(category.name)
    setFeedback(null)
  }

  function toggleCategoryActive(category: CategoryDto) {
    if (category.active && !window.confirm(
      `Deactivate "${category.name}"? Products assigned to this category will remain linked.`,
    )) return

    saveCategoryUpdate(
      category.id,
      { active: !category.active },
      category.active ? 'Category deactivated.' : 'Category reactivated.',
    )
  }

  return (
    <section className="workspace-section" aria-labelledby="category-list-heading">
      <div className="section-heading">
        <div>
          <p className="eyebrow">SHARED CATALOGUE</p>
          <h2 id="category-list-heading">Categories</h2>
        </div>
        <div className="category-heading-actions">
          {categoriesQuery.data && (
            <span className="count-label">
              {categoriesQuery.data.total} {categoriesQuery.data.total === 1 ? 'category' : 'categories'}
            </span>
          )}
          {isOwner && !isCreating && (
            <Button
              type="button"
              size="small"
              className="category-action"
              disabled={mutationPending}
              onClick={() => {
                setEditingCategoryId(null)
                setEditingCategoryName('')
                setIsCreating(true)
                setFeedback(null)
              }}
            >
              Create category
            </Button>
          )}
        </div>
      </div>

      {isCreating && isOwner && (
        <form className="category-form staff-form" onSubmit={submitCreate}>
          <h3>Create category</h3>
          <label htmlFor="new-category-name">Category name</label>
          <input
            id="new-category-name"
            autoFocus
            required
            value={newCategoryName}
            disabled={mutationPending}
            onChange={(event) => setNewCategoryName(event.target.value)}
          />
          <div className="category-form-actions">
            <Button type="submit" className="category-action" disabled={mutationPending}>
              {createMutation.isPending ? 'Creating…' : 'Create'}
            </Button>
            <Button
              type="button"
              variant="secondary"
              className="category-action"
              disabled={mutationPending}
              onClick={() => {
                setIsCreating(false)
                setNewCategoryName('')
                setFeedback(null)
              }}
            >
              Cancel
            </Button>
          </div>
        </form>
      )}

      {feedback && (
        <p
          className={`category-feedback ${feedback.type === 'error' ? 'is-error' : 'is-success'}`}
          role={feedback.type === 'error' ? 'alert' : 'status'}
          aria-live="polite"
        >
          {feedback.message}
        </p>
      )}

      {categoriesQuery.isPending && (
        <p className="category-message muted" role="status" aria-live="polite">Loading categories…</p>
      )}

      {categoriesQuery.isError && (
        <div className="category-message category-error" role="alert">
          <p>{errorMessage(categoriesQuery.error)}</p>
          <Button type="button" variant="secondary" size="small" onClick={() => categoriesQuery.refetch()}>
            Retry
          </Button>
        </div>
      )}

      {categoriesQuery.data && categoriesQuery.data.categories.length === 0 && (
        <p className="category-message muted" role="status">No categories found.</p>
      )}

      {categoriesQuery.data && categoriesQuery.data.categories.length > 0 && (
        <ul className="category-list" aria-label="Category list">
          {categoriesQuery.data.categories.map((category) => (
            <li className="category-row" key={category.id}>
              {editingCategoryId === category.id ? (
                <form
                  className="category-inline-form"
                  onSubmit={(event) => submitRename(event, category.id)}
                >
                  <div className="category-inline-field">
                    <label htmlFor={`category-name-${category.id}`}>Category name</label>
                    <input
                      id={`category-name-${category.id}`}
                      autoFocus
                      required
                      value={editingCategoryName}
                      disabled={mutationPending}
                      onChange={(event) => setEditingCategoryName(event.target.value)}
                    />
                  </div>
                  <div className="category-form-actions">
                    <Button type="submit" size="small" className="category-action" disabled={mutationPending}>
                      {updateMutation.isPending ? 'Saving…' : 'Save'}
                    </Button>
                    <Button
                      type="button"
                      size="small"
                      variant="secondary"
                      className="category-action"
                      disabled={mutationPending}
                      onClick={() => {
                        setEditingCategoryId(null)
                        setEditingCategoryName('')
                        setFeedback(null)
                      }}
                    >
                      Cancel
                    </Button>
                  </div>
                </form>
              ) : (
                <span className="category-name">{category.name}</span>
              )}
              <div className="category-row-actions">
                <span className={`category-state ${category.active ? 'is-active' : 'is-inactive'}`}>
                  {category.active ? 'Active' : 'Inactive'}
                </span>
                {isOwner && editingCategoryId !== category.id && (
                  <>
                    <Button
                      type="button"
                      size="small"
                      variant="secondary"
                      className="category-action"
                      disabled={mutationPending}
                      onClick={() => beginEditing(category)}
                    >
                      Rename
                    </Button>
                    <Button
                      type="button"
                      size="small"
                      variant="secondary"
                      className="category-action"
                      disabled={mutationPending}
                      onClick={() => toggleCategoryActive(category)}
                    >
                      {category.active ? 'Deactivate' : 'Reactivate'}
                    </Button>
                  </>
                )}
              </div>
            </li>
          ))}
        </ul>
      )}

      {categoriesQuery.data && (
        <div className="category-pagination">
          <p className="count-label" aria-live="polite">
            {categoriesQuery.data.total === 0
              ? 'Showing 0 of 0 categories'
              : `Showing ${(categoriesQuery.data.page - 1) * categoriesQuery.data.pageSize + 1}–${Math.min(
                categoriesQuery.data.page * categoriesQuery.data.pageSize,
                categoriesQuery.data.total,
              )} of ${categoriesQuery.data.total} categories`}
          </p>
          <nav className="category-page-controls" aria-label="Category pagination">
            <Button
              type="button"
              variant="secondary"
              size="small"
              disabled={categoriesQuery.data.page <= 1 || categoriesQuery.isFetching}
              onClick={() => setPage((current) => Math.max(1, current - 1))}
            >
              Previous
            </Button>
            <span aria-current="page">
              Page {categoriesQuery.data.page} of {Math.max(
                1,
                Math.ceil(categoriesQuery.data.total / categoriesQuery.data.pageSize),
              )}
            </span>
            <Button
              type="button"
              variant="secondary"
              size="small"
              disabled={
                categoriesQuery.data.page * categoriesQuery.data.pageSize >= categoriesQuery.data.total
                || categoriesQuery.isFetching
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
