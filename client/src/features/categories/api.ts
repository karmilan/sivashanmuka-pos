import type {
  CategoryDto,
  CategoryListDto,
  CategoryListQuery,
  CreateCategoryRequest,
  UpdateCategoryRequest,
} from '../../../../shared/api'
import { apiRequest } from '../../lib/api'

export function getCategories(query: CategoryListQuery): Promise<CategoryListDto> {
  const searchParams = new URLSearchParams({
    page: String(query.page),
    pageSize: String(query.pageSize),
    ...(query.active !== undefined && { active: String(query.active) }),
  })

  return apiRequest<CategoryListDto>(`/categories?${searchParams.toString()}`)
}

export async function createCategory(input: CreateCategoryRequest): Promise<CategoryDto> {
  const response = await apiRequest<{ category: CategoryDto }>('/categories', {
    method: 'POST',
    body: JSON.stringify(input),
  })
  return response.category
}

export async function updateCategory(
  categoryId: string,
  input: UpdateCategoryRequest,
): Promise<CategoryDto> {
  const response = await apiRequest<{ category: CategoryDto }>(`/categories/${categoryId}`, {
    method: 'PATCH',
    body: JSON.stringify(input),
  })
  return response.category
}
