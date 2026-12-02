import type {
  CreateProductRequest,
  ProductBarcodeDto,
  ProductDto,
  ProductListDto,
  ProductListQuery,
  ProductBarcodeInput,
  UpdateProductRequest,
} from '../../../../shared/api'
import { apiRequest } from '../../lib/api'

export function getProducts(query: ProductListQuery): Promise<ProductListDto> {
  const searchParams = new URLSearchParams({
    ...(query.q !== undefined && { q: query.q }),
    ...(query.categoryId !== undefined && { categoryId: query.categoryId }),
    ...(query.active !== undefined && { active: String(query.active) }),
    page: String(query.page),
    pageSize: String(query.pageSize),
  })

  return apiRequest<ProductListDto>(`/products?${searchParams.toString()}`)
}

export async function getProduct(productId: string): Promise<ProductDto> {
  const response = await apiRequest<{ product: ProductDto }>(`/products/${productId}`)
  return response.product
}

export async function createProduct(input: CreateProductRequest): Promise<ProductDto> {
  const response = await apiRequest<{ product: ProductDto }>('/products', {
    method: 'POST',
    body: JSON.stringify(input),
  })
  return response.product
}

export async function updateProduct(
  productId: string,
  input: UpdateProductRequest,
): Promise<ProductDto> {
  const response = await apiRequest<{ product: ProductDto }>(`/products/${productId}`, {
    method: 'PATCH',
    body: JSON.stringify(input),
  })
  return response.product
}

export async function addProductBarcode(
  productId: string,
  input: ProductBarcodeInput,
): Promise<ProductBarcodeDto> {
  const response = await apiRequest<{ barcode: ProductBarcodeDto }>(`/products/${productId}/barcodes`, {
    method: 'POST',
    body: JSON.stringify(input),
  })
  return response.barcode
}
