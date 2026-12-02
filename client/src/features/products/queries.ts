import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import type {
  CreateProductRequest,
  ProductBarcodeInput,
  ProductListQuery,
  UpdateProductRequest,
} from '../../../../shared/api'
import { addProductBarcode, createProduct, getProduct, getProducts, updateProduct } from './api'

export const productQueryKeys = {
  all: ['products'] as const,
  lists: () => [...productQueryKeys.all, 'list'] as const,
  list: (query: ProductListQuery) => [...productQueryKeys.lists(), query] as const,
  details: () => [...productQueryKeys.all, 'detail'] as const,
  detail: (productId: string) => [...productQueryKeys.details(), productId] as const,
}

export function useProducts(query: ProductListQuery) {
  return useQuery({
    queryKey: productQueryKeys.list(query),
    queryFn: () => getProducts(query),
  })
}

export function useProduct(productId: string) {
  return useQuery({
    queryKey: productQueryKeys.detail(productId),
    queryFn: () => getProduct(productId),
  })
}

export function useCreateProduct() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (input: CreateProductRequest) => createProduct(input),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: productQueryKeys.all }),
  })
}

export function useUpdateProduct() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: ({ productId, input }: { productId: string; input: UpdateProductRequest }) =>
      updateProduct(productId, input),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: productQueryKeys.all }),
  })
}

export function useAddProductBarcode() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: ({ productId, input }: { productId: string; input: ProductBarcodeInput }) =>
      addProductBarcode(productId, input),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: productQueryKeys.all }),
  })
}
