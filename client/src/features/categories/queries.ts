import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import type {
  CategoryListQuery,
  CreateCategoryRequest,
  UpdateCategoryRequest,
} from '../../../../shared/api'
import { createCategory, getCategories, updateCategory } from './api'

export const categoryQueryKeys = {
  all: ['categories'] as const,
  lists: () => [...categoryQueryKeys.all, 'list'] as const,
  list: (query: CategoryListQuery) => [...categoryQueryKeys.lists(), query] as const,
}

export function useCategories(query: CategoryListQuery) {
  return useQuery({
    queryKey: categoryQueryKeys.list(query),
    queryFn: () => getCategories(query),
  })
}

export function useCreateCategory() {
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: (input: CreateCategoryRequest) => createCategory(input),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: categoryQueryKeys.all }),
  })
}

export function useUpdateCategory() {
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: ({ categoryId, input }: { categoryId: string; input: UpdateCategoryRequest }) =>
      updateCategory(categoryId, input),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: categoryQueryKeys.all }),
  })
}
