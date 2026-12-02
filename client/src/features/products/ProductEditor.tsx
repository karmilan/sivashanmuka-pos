import { useRef, useState, type FormEvent } from 'react'
import type {
  CategoryDto,
  CreateProductRequest,
  ProductBarcodeInput,
  ProductDto,
  ProductUnit,
  UpdateProductRequest,
} from '../../../../shared/api'
import {
  barcodeTypeOptions,
  defaultBarcodeType,
  getSellingMethodForUnit,
  productSellingMethods,
  resolveProductSellingFields,
} from '../../../../shared/product-selling-method'
import { Button } from '../../components/ui/button'
import { ApiClientError } from '../../lib/api'
import { useAddProductBarcode, useCreateProduct, useProduct, useUpdateProduct } from './queries'

const moneyPattern = /^\d{1,10}(?:\.\d{1,2})?$/
const moneyPatternAttribute = '[0-9]{1,10}(\\.[0-9]{1,2})?'

type Feedback = {
  type: 'success' | 'error'
  message: string
}

type BarcodeRow = {
  id: number
}

type ProductEditorProps = {
  productId: string | null
  categories: CategoryDto[]
  hasMoreCategories: boolean
  isLoadingMoreCategories: boolean
  onLoadMoreCategories: () => void
  onCancel: () => void
  onSaved: (message: string) => void
}

function errorMessage(error: unknown): string {
  if (!(error instanceof ApiClientError)) return 'Something went wrong. Please try again.'
  if (error.status === 401) return 'Your session has expired. Sign in again to manage products.'
  if (error.status === 403) {
    return error.code === 'SHOP_FORBIDDEN'
      ? 'An active shop membership is required to manage products.'
      : 'Only an owner can manage products.'
  }

  const details = error.details?.map(({ path, message }) =>
    `${path.length > 0 ? `${path.join('.')}: ` : ''}${message}`,
  )
  return details && details.length > 0 ? details.join(' ') : error.message
}

function ProductEditorForm({
  product,
  categories,
  hasMoreCategories,
  isLoadingMoreCategories,
  onLoadMoreCategories,
  onCancel,
  onSaved,
}: Omit<ProductEditorProps, 'productId'> & { product: ProductDto | null }) {
  const [feedback, setFeedback] = useState<Feedback | null>(null)
  const [barcodeRows, setBarcodeRows] = useState<BarcodeRow[]>([{ id: 0 }])
  const [nextBarcodeRowId, setNextBarcodeRowId] = useState(1)
  const [sellingMethod, setSellingMethod] = useState(() =>
    getSellingMethodForUnit(product?.baseUnit ?? 'PIECE'),
  )
  const [baseUnit, setBaseUnit] = useState<ProductUnit>(product?.baseUnit ?? 'PIECE')
  const [sellingMethodChanged, setSellingMethodChanged] = useState(false)
  const barcodeFormRef = useRef<HTMLFormElement>(null)
  const createMutation = useCreateProduct()
  const updateMutation = useUpdateProduct()
  const addBarcodeMutation = useAddProductBarcode()
  const mutationPending = createMutation.isPending || updateMutation.isPending
  const isPending = mutationPending || addBarcodeMutation.isPending

  function submitProduct(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const formData = new FormData(event.currentTarget)
    const name = String(formData.get('name') ?? '').trim()
    const sku = String(formData.get('sku') ?? '').trim()
    const categoryId = String(formData.get('categoryId') ?? '')
    const defaultCost = String(formData.get('defaultCost') ?? '')
    const defaultSellingPrice = String(formData.get('defaultSellingPrice') ?? '')
    const selectedMethod = productSellingMethods.find(
      ({ value }) => value === formData.get('sellingMethod'),
    )
    const selectedBaseUnit = selectedMethod?.units.find(
      ({ value }) => value === formData.get('baseUnit'),
    )?.value

    if (!name) {
      setFeedback({ type: 'error', message: 'Product name is required.' })
      return
    }
    if (!selectedMethod || !selectedBaseUnit) {
      setFeedback({ type: 'error', message: 'Select a valid selling method and base unit.' })
      return
    }
    if (!moneyPattern.test(defaultSellingPrice)) {
      setFeedback({ type: 'error', message: 'Selling price must be non-negative with up to 2 decimal places.' })
      return
    }
    if (defaultCost !== '' && !moneyPattern.test(defaultCost)) {
      setFeedback({ type: 'error', message: 'Default cost must be non-negative with up to 2 decimal places.' })
      return
    }

    const sellingFields = resolveProductSellingFields(
      selectedMethod.value,
      selectedBaseUnit,
      product,
      sellingMethodChanged,
    )
    if (!sellingFields) {
      setFeedback({ type: 'error', message: 'Select a base unit allowed for this selling method.' })
      return
    }

    const barcodes: ProductBarcodeInput[] = []
    if (!product) {
      for (const row of barcodeRows) {
        const barcode = String(formData.get(`barcode-${row.id}`) ?? '').trim()
        const type = String(formData.get(`barcode-type-${row.id}`) ?? '').trim()
        if (!barcode) continue
        if (!type) {
          setFeedback({ type: 'error', message: 'Select a barcode type for each barcode alias.' })
          return
        }
        barcodes.push({ barcode, type })
      }
    }

    setFeedback(null)
    const commonFields = {
      sku: sku || null,
      name,
      categoryId: categoryId || null,
      ...sellingFields,
      defaultCost: defaultCost || null,
      defaultSellingPrice,
      tracksExpiry: formData.get('tracksExpiry') === 'on',
    }

    if (product) {
      const input: UpdateProductRequest = {
        ...commonFields,
        active: formData.get('active') === 'on',
      }
      updateMutation.mutate(
        { productId: product.id, input },
        {
          onSuccess: () => onSaved('Product updated.'),
          onError: (error) => setFeedback({ type: 'error', message: errorMessage(error) }),
        },
      )
      return
    }

    const input: CreateProductRequest = {
      ...commonFields,
      active: true,
      barcodes,
    }
    createMutation.mutate(input, {
      onSuccess: () => onSaved('Product created.'),
      onError: (error) => setFeedback({ type: 'error', message: errorMessage(error) }),
    })
  }

  function submitBarcode(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!product) return

    const formData = new FormData(event.currentTarget)
    const barcode = String(formData.get('barcode') ?? '').trim()
    const type = String(formData.get('type') ?? '').trim()
    if (!barcode || !type) {
      setFeedback({ type: 'error', message: 'Barcode and type are required.' })
      return
    }

    setFeedback(null)
    addBarcodeMutation.mutate(
      { productId: product.id, input: { barcode, type } },
      {
        onSuccess: () => {
          barcodeFormRef.current?.reset()
          setFeedback({ type: 'success', message: 'Barcode alias added.' })
        },
        onError: (error) => setFeedback({ type: 'error', message: errorMessage(error) }),
      },
    )
  }

  return (
    <section className="product-editor" aria-labelledby="product-editor-heading">
      <div className="product-editor-heading">
        <h3 id="product-editor-heading">{product ? 'Edit product' : 'Create product'}</h3>
        <Button type="button" size="small" variant="secondary" disabled={isPending} onClick={onCancel}>
          Cancel
        </Button>
      </div>

      <form className="product-form" onSubmit={submitProduct}>
        <div className="product-form-grid">
          <div className="product-form-field">
            <label htmlFor="product-name">Product name</label>
            <input id="product-name" name="name" required defaultValue={product?.name ?? ''} disabled={isPending} />
          </div>
          <div className="product-form-field">
            <label htmlFor="product-sku">SKU <span>(optional)</span></label>
            <input id="product-sku" name="sku" defaultValue={product?.sku ?? ''} disabled={isPending} />
          </div>
          <div className="product-form-field">
            <label htmlFor="product-category">Category <span>(optional)</span></label>
            <select
              id="product-category"
              name="categoryId"
              defaultValue={product?.categoryId ?? ''}
              disabled={isPending}
            >
              <option value="">Uncategorized</option>
              {product?.categoryId && !categories.some(({ id }) => id === product.categoryId) && (
                <option value={product.categoryId}>Current category (not loaded)</option>
              )}
              {categories.map((category) => (
                <option key={category.id} value={category.id}>{category.name}</option>
              ))}
            </select>
            {hasMoreCategories && (
              <Button
                type="button"
                size="small"
                variant="secondary"
                disabled={isPending || isLoadingMoreCategories}
                onClick={onLoadMoreCategories}
              >
                {isLoadingMoreCategories ? 'Loading categories…' : 'Load more categories'}
              </Button>
            )}
          </div>
          <div className="product-form-field">
            <label htmlFor="product-selling-method">How do you sell this product?</label>
            <select
              id="product-selling-method"
              name="sellingMethod"
              value={sellingMethod}
              disabled={isPending}
              onChange={(event) => {
                const method = productSellingMethods.find(({ value }) => value === event.target.value)
                if (!method) return
                setSellingMethod(method.value)
                setBaseUnit(method.units[0].value)
                setSellingMethodChanged(true)
              }}
            >
              {productSellingMethods.map((method) => (
                <option key={method.value} value={method.value}>{method.label}</option>
              ))}
            </select>
          </div>
          <div className="product-form-field">
            <label htmlFor="product-base-unit">Base unit</label>
            <select
              id="product-base-unit"
              name="baseUnit"
              required
              value={baseUnit}
              disabled={isPending}
              onChange={(event) => {
                const method = productSellingMethods.find(({ value }) => value === sellingMethod)
                const unit = method?.units.find(({ value }) => value === event.target.value)
                if (unit) setBaseUnit(unit.value)
              }}
            >
              {productSellingMethods
                .find(({ value }) => value === sellingMethod)
                ?.units.map((unit) => (
                  <option key={unit.value} value={unit.value}>{unit.label}</option>
                ))}
            </select>
          </div>
          <div className="product-form-field">
            <label htmlFor="product-default-cost">Default cost <span>(optional)</span></label>
            <input
              id="product-default-cost"
              name="defaultCost"
              type="text"
              inputMode="decimal"
              pattern={moneyPatternAttribute}
              title="Use a non-negative amount with up to 2 decimal places."
              defaultValue={product?.defaultCost ?? ''}
              disabled={isPending}
            />
          </div>
          <div className="product-form-field">
            <label htmlFor="product-default-selling-price">Default selling price</label>
            <input
              id="product-default-selling-price"
              name="defaultSellingPrice"
              type="text"
              inputMode="decimal"
              pattern={moneyPatternAttribute}
              title="Use a non-negative amount with up to 2 decimal places."
              required
              defaultValue={product?.defaultSellingPrice ?? ''}
              disabled={isPending}
            />
          </div>
        </div>

        <fieldset className="product-form-options">
          <legend>Product options</legend>
          <label className="check-row">
            <input type="checkbox" name="tracksExpiry" defaultChecked={product?.tracksExpiry ?? false} disabled={isPending} />
            <span>Track expiry</span>
          </label>
          {product && (
            <label className="check-row">
              <input type="checkbox" name="active" defaultChecked={product.active} disabled={isPending} />
              <span>Active</span>
            </label>
          )}
        </fieldset>

        {!product && (
          <fieldset className="product-form-options">
            <legend>Initial barcode aliases <span>(optional)</span></legend>
            {barcodeRows.map((row) => (
              <div className="product-barcode-row" key={row.id}>
                <div className="product-form-field">
                  <label htmlFor={`barcode-${row.id}`}>Barcode</label>
                  <input id={`barcode-${row.id}`} name={`barcode-${row.id}`} disabled={isPending} />
                </div>
                <div className="product-form-field">
                  <label htmlFor={`barcode-type-${row.id}`}>Type</label>
                  <select
                    id={`barcode-type-${row.id}`}
                    name={`barcode-type-${row.id}`}
                    defaultValue={defaultBarcodeType}
                    disabled={isPending}
                  >
                    {barcodeTypeOptions.map((option) => (
                      <option key={option.value} value={option.value}>{option.label}</option>
                    ))}
                  </select>
                </div>
                {barcodeRows.length > 1 && (
                  <Button
                    type="button"
                    size="small"
                    variant="secondary"
                    disabled={isPending}
                    onClick={() => setBarcodeRows((rows) => rows.filter(({ id }) => id !== row.id))}
                  >
                    Remove
                  </Button>
                )}
              </div>
            ))}
            <Button
              type="button"
              size="small"
              variant="secondary"
              disabled={isPending}
              onClick={() => {
                setBarcodeRows((rows) => [...rows, { id: nextBarcodeRowId }])
                setNextBarcodeRowId((id) => id + 1)
              }}
            >
              Add barcode alias
            </Button>
          </fieldset>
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

        <div className="product-form-actions">
          <Button type="submit" disabled={isPending}>
            {createMutation.isPending ? 'Creating…' : updateMutation.isPending ? 'Saving…' : 'Save product'}
          </Button>
        </div>
      </form>

      {product && (
        <section className="product-aliases" aria-labelledby="product-alias-heading">
          <h4 id="product-alias-heading">Barcode aliases</h4>
          {product.barcodes.length === 0 ? (
            <p className="muted">No barcode aliases are assigned.</p>
          ) : (
            <ul>
              {product.barcodes.map((alias) => (
                <li key={alias.id}><span>{alias.barcode}</span><span>{alias.type}</span></li>
              ))}
            </ul>
          )}
          <form ref={barcodeFormRef} className="product-barcode-add" onSubmit={submitBarcode}>
            <div className="product-form-field">
              <label htmlFor="new-product-barcode">Barcode</label>
              <input id="new-product-barcode" name="barcode" required disabled={isPending} />
            </div>
            <div className="product-form-field">
              <label htmlFor="new-product-barcode-type">Type</label>
              <select
                id="new-product-barcode-type"
                name="type"
                defaultValue={defaultBarcodeType}
                required
                disabled={isPending}
              >
                {barcodeTypeOptions.map((option) => (
                  <option key={option.value} value={option.value}>{option.label}</option>
                ))}
              </select>
            </div>
            <Button type="submit" size="small" disabled={isPending}>
              {addBarcodeMutation.isPending ? 'Adding…' : 'Add barcode'}
            </Button>
          </form>
        </section>
      )}
    </section>
  )
}

function EditProductEditor(props: Omit<ProductEditorProps, 'productId'> & { productId: string }) {
  const productQuery = useProduct(props.productId)
  if (productQuery.isPending) {
    return <p className="product-editor-message muted" role="status">Loading product…</p>
  }
  if (productQuery.isError) {
    return (
      <div className="product-editor-message product-error" role="alert">
        <p>{errorMessage(productQuery.error)}</p>
        <Button type="button" variant="secondary" size="small" onClick={() => productQuery.refetch()}>
          Retry
        </Button>
        <Button type="button" variant="secondary" size="small" onClick={props.onCancel}>
          Cancel
        </Button>
      </div>
    )
  }

  return <ProductEditorForm {...props} product={productQuery.data} />
}

export function ProductEditor(props: ProductEditorProps) {
  if (props.productId) return <EditProductEditor {...props} productId={props.productId} />
  return <ProductEditorForm {...props} product={null} />
}
