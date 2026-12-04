/**
 * @file api.ts
 * Клиент Admin API модуля supplies-warehouse.
 *
 * Все запросы идут на /admin/supplies/* с cookie-аутентификацией Medusa.
 *
 * @module supplies-warehouse/admin/components/supplies/api
 */

import type { KanbanFilters, ScanProgress, SuppliesOrder } from "./types"

const API_BASE = "/admin/supplies"

/** Тип действия над заказом. */
export type OrderAction = "demand" | "payment" | "return" | "cancel"

/** Ошибка API с сообщением сервера. */
export class ApiError extends Error {}

/**
 * Выполнить запрос и вернуть JSON.
 * @throws ApiError при не-2xx ответе.
 */
async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(`${API_BASE}${path}`, {
    credentials: "include",
    headers: { "Content-Type": "application/json" },
    ...init,
  })
  const data = await response.json().catch(() => ({}))
  if (!response.ok) {
    throw new ApiError((data as { message?: string }).message ?? `HTTP ${response.status}`)
  }
  return data as T
}

/** Получить склады МойСклад. */
export function fetchStores(): Promise<{ stores: Array<{ id: string; name: string }> }> {
  return request("/stores")
}

/**
 * Запустить сканирование.
 * @returns 202 — сканирование запущено в фоне.
 */
export function triggerScan(filters: KanbanFilters): Promise<{ status: string }> {
  return request("/scan", {
    method: "POST",
    body: JSON.stringify({
      marketplaces:
        filters.marketplace && filters.marketplace !== "unknown"
          ? [filters.marketplace]
          : undefined,
      store_id: filters.storeId,
      date_from: filters.dateFrom,
      date_to: filters.dateTo,
    }),
  })
}

/** Отменить текущее сканирование/батч. */
export function cancelScan(): Promise<ScanProgress> {
  return request("/scan-progress", {
    method: "POST",
    body: JSON.stringify({ cancel: true }),
  })
}

/** Выполнить действие над одним заказом. */
export function runAction(orderId: string, action: OrderAction): Promise<{ success: boolean }> {
  return request("/action", {
    method: "POST",
    body: JSON.stringify({ order_id: orderId, action }),
  })
}

/** Массовое действие над заказами. */
export function runBatch(
  orderIds: string[],
  action: OrderAction
): Promise<{ status: string; total: number }> {
  return request("/batch", {
    method: "POST",
    body: JSON.stringify({ order_ids: orderIds, action }),
  })
}

/** Перепроверить один заказ по номеру отправления. */
export function checkOrder(shipmentNumber: string): Promise<{ order: SuppliesOrder }> {
  return request("/check", {
    method: "POST",
    body: JSON.stringify({ shipment_number: shipmentNumber }),
  })
}

/** Принудительно обновить кэш маркетплейса. */
export function refreshCache(marketplace: "wb" | "ozon"): Promise<{ success: boolean }> {
  return request("/refresh", {
    method: "POST",
    body: JSON.stringify({ marketplace }),
  })
}

// ========================================
// НАСТРОЙКИ WB/Ozon
// ========================================

export interface MarketplaceSettings {
  wb: {
    configured: boolean
    ms_counterparty_href: string | null
    is_active: boolean
    cache_ttl_minutes: number
    sync_enabled: boolean
  }
  ozon: {
    configured: boolean
    ms_counterparty_href: string | null
    is_active: boolean
    cache_ttl_minutes: number
    sync_enabled: boolean
  }
}

/** Получить настройки маркетплейсов (без секретов). */
export function fetchSettings(): Promise<MarketplaceSettings> {
  return request("/settings")
}

/**
 * Сохранить настройки маркетплейсов.
 * Секреты (WB token, Ozon client_id/api_key) передаются только при изменении.
 */
export function saveSettings(body: {
  wb?: {
    token?: string
    ms_counterparty_href?: string
    is_active?: boolean
    cache_ttl_minutes?: number
    sync_enabled?: boolean
  }
  ozon?: {
    client_id?: string
    api_key?: string
    ms_counterparty_href?: string
    is_active?: boolean
    cache_ttl_minutes?: number
    sync_enabled?: boolean
    performance_enabled?: boolean
  }
}): Promise<{ success: boolean }> {
  return request("/settings", {
    method: "POST",
    body: JSON.stringify(body),
  })
}

// ========================================
// МАППИНГ СТАТУСОВ МС
// ========================================

export type MappingEntity = "customerorder" | "demand"

export interface StateMapping {
  id: string
  entity: MappingEntity
  state_key: string
  state_href: string
  state_name: string | null
}

export interface MsState {
  id: string
  name: string
  href: string
}

/** Получить сохранённые маппинги статусов. */
export function fetchStateMappings(): Promise<{ mappings: StateMapping[] }> {
  return request("/status-mapping")
}

/** Получить доступные статусы сущности из МойСклад. */
export function discoverStates(entity: MappingEntity): Promise<{ states: MsState[] }> {
  return request(`/status-mapping?discover=1&entity=${entity}`)
}

/** Сохранить маппинг статуса. */
export function saveStateMapping(row: {
  entity: MappingEntity
  state_key: string
  state_href: string
  state_name?: string
}): Promise<{ mapping: StateMapping }> {
  return request("/status-mapping", {
    method: "POST",
    body: JSON.stringify(row),
  })
}
