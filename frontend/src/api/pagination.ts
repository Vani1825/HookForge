import type { PaginationMeta } from '../types'

export interface PaginatedList<T> extends Array<T> {
  data: T[]
  pagination: PaginationMeta
}

export function createPaginatedList<T>(items: T[], pagination: PaginationMeta): PaginatedList<T> {
  const list = [...items] as PaginatedList<T>
  list.data = items
  list.pagination = pagination
  return list
}

interface RawPaginatedEnvelope<TRaw> {
  data?: TRaw[]
  deliveries?: TRaw[]
  events?: TRaw[]
  pagination?: Partial<PaginationMeta> & {
    sortBy?: string
    sortOrder?: 'ASC' | 'DESC' | 'asc' | 'desc'
  }
}

export function buildPaginatedList<TRaw, TOut>(
  res: TRaw[] | RawPaginatedEnvelope<TRaw> | unknown,
  normalize: (raw: TRaw) => TOut,
  fallbackParams?: { page?: number; pageSize?: number; limit?: number }
): PaginatedList<TOut> {
  let rawList: TRaw[] = []
  const envelope = (res && typeof res === 'object' ? res : null) as RawPaginatedEnvelope<TRaw> | null

  if (Array.isArray(res)) {
    rawList = res as TRaw[]
  } else if (envelope && Array.isArray(envelope.data)) {
    rawList = envelope.data
  } else if (envelope && Array.isArray(envelope.deliveries)) {
    rawList = envelope.deliveries
  } else if (envelope && Array.isArray(envelope.events)) {
    rawList = envelope.events
  }

  const normalizedItems = rawList.map(normalize)

  let pagination: PaginationMeta
  if (envelope && envelope.pagination && typeof envelope.pagination === 'object') {
    pagination = {
      page: Number(envelope.pagination.page) || 1,
      pageSize: Number(envelope.pagination.pageSize) || 20,
      totalRecords: Number(envelope.pagination.totalRecords) || 0,
      totalPages: Number(envelope.pagination.totalPages) || 0,
      hasNext: Boolean(envelope.pagination.hasNext),
      hasPrev: Boolean(envelope.pagination.hasPrev),
      ...(envelope.pagination.offset !== undefined
        ? { offset: Number(envelope.pagination.offset) }
        : {}),
      ...(envelope.pagination.sortBy ? { sortBy: envelope.pagination.sortBy } : {}),
      ...(envelope.pagination.sortOrder ? { sortOrder: envelope.pagination.sortOrder } : {}),
    }
  } else {
    const page = fallbackParams?.page || 1
    const pageSize =
      fallbackParams?.pageSize ||
      fallbackParams?.limit ||
      (normalizedItems.length > 0 ? normalizedItems.length : 20)
    const totalRecords = normalizedItems.length
    const totalPages = totalRecords === 0 ? 0 : Math.ceil(totalRecords / pageSize)
    pagination = {
      page,
      pageSize,
      totalRecords,
      totalPages,
      hasNext: page < totalPages,
      hasPrev: page > 1,
    }
  }

  return createPaginatedList(normalizedItems, pagination)
}
