/**
 * @file supplies/page.tsx
 * Страница поставок (табличный вид) в стиле Medusa admin.
 *
 * Возможности:
 * - таблица заказов с фильтрами и поиском
 * - сканирование новых заказов (polling прогресса)
 * - действия по строке и массовые операции
 * - обновление кэшей WB/Ozon
 * - модал деталей заказа
 *
 * @route GET /app/supplies
 */

import { defineRouteConfig } from "@medusajs/admin-sdk"
import React, { useCallback, useEffect, useMemo, useState } from "react"
import { Link } from "react-router-dom"
import { ActionToolbar, type BulkAction } from "../../components/supplies/action-toolbar"
import { OrdersTable } from "../../components/supplies/orders-table"
import { OrderDetailModal } from "../../components/supplies/order-detail-modal"
import { ProgressModal } from "../../components/supplies/progress-modal"
import {
  useKanbanOrders,
  useScanProgress,
  useStores,
} from "../../components/supplies/use-supplies-polling"
import {
  cancelScan,
  checkOrder,
  refreshCache,
  runAction,
  runBatch,
  triggerScan,
  type OrderAction,
} from "../../components/supplies/api"
import type { KanbanFilters, SuppliesOrder } from "../../components/supplies/types"

export const config = defineRouteConfig({ label: "Поставки", rank: 20 })

interface ToastState {
  type: "success" | "error"
  text: string
}

/**
 * Страница поставок.
 */
export default function SuppliesPage() {
  const [filters, setFilters] = useState<KanbanFilters>({})
  const [search, setSearch] = useState("")
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set())
  const [selectedOrderId, setSelectedOrderId] = useState<string | null>(null)
  const [showProgress, setShowProgress] = useState(false)
  const [isBusy, setIsBusy] = useState(false)
  const [toast, setToast] = useState<ToastState | null>(null)

  const { data: orders, isLoading, refetch } = useKanbanOrders(filters)
  const { data: stores } = useStores()
  const { data: progress } = useScanProgress(isBusy || showProgress)

  // Фильтрация по поиску (номер отправления / заказ МС)
  const filteredOrders = useMemo(() => {
    const list = orders ?? []
    const query = search.trim().toLowerCase()
    if (!query) return list
    return list.filter(
      (order) =>
        order.shipment_number.toLowerCase().includes(query) ||
        (order.ms_order_name ?? "").toLowerCase().includes(query)
    )
  }, [orders, search])

  // Автоматическое завершение прогресса
  useEffect(() => {
    if (!isBusy || !progress) return
    if (progress.status === "completed" || progress.status === "cancelled") {
      setIsBusy(false)
      void refetch()
    }
  }, [isBusy, progress, refetch])

  // Автоскрытие уведомления
  useEffect(() => {
    if (!toast) return
    const timer = setTimeout(() => setToast(null), 4000)
    return () => clearTimeout(timer)
  }, [toast])

  const notify = useCallback((type: "success" | "error", text: string) => {
    setToast({ type, text })
  }, [])

  // Сканирование
  const handleScan = useCallback(async () => {
    try {
      await triggerScan(filters)
      setIsBusy(true)
      setShowProgress(true)
      notify("success", "Сканирование запущено")
    } catch (err) {
      notify("error", (err as Error).message)
    }
  }, [filters, notify])

  // Отмена сканирования/батча
  const handleCancel = useCallback(async () => {
    try {
      await cancelScan()
      notify("success", "Операция отменена")
    } catch (err) {
      notify("error", (err as Error).message)
    }
  }, [notify])

  // Действие по строке
  const handleRowAction = useCallback(
    async (order: SuppliesOrder, action: OrderAction) => {
      try {
        await runAction(order.id, action)
        notify("success", `Готово: ${labelForAction(action)} — ${order.shipment_number}`)
        await refetch()
      } catch (err) {
        notify("error", `${order.shipment_number}: ${(err as Error).message}`)
      }
    },
    [notify, refetch]
  )

  // Действие из модала
  const handleModalAction = useCallback(
    async (orderId: string, action: OrderAction) => {
      try {
        await runAction(orderId, action)
        notify("success", `Готово: ${labelForAction(action)}`)
        await refetch()
      } catch (err) {
        notify("error", (err as Error).message)
      }
    },
    [notify, refetch]
  )

  // Перепроверка строки
  const handleRefreshRow = useCallback(
    async (order: SuppliesOrder) => {
      try {
        await checkOrder(order.shipment_number)
        notify("success", `Обновлено: ${order.shipment_number}`)
        await refetch()
      } catch (err) {
        notify("error", `${order.shipment_number}: ${(err as Error).message}`)
      }
    },
    [notify, refetch]
  )

  // Массовые действия
  const handleBulkAction = useCallback(
    async (action: BulkAction) => {
      const ids = Array.from(selectedIds)
      if (ids.length === 0) return
      try {
        await runBatch(ids, action)
        setIsBusy(true)
        setShowProgress(true)
        setSelectedIds(new Set())
        notify("success", `Массовая операция запущена: ${ids.length} заказов`)
      } catch (err) {
        notify("error", (err as Error).message)
      }
    },
    [selectedIds, notify]
  )

  // Обновление кэшей
  const handleRefreshWb = useCallback(async () => {
    try {
      await refreshCache("wb")
      notify("success", "Кэш WB обновлён")
    } catch (err) {
      notify("error", (err as Error).message)
    }
  }, [notify])

  const handleRefreshOzon = useCallback(async () => {
    try {
      await refreshCache("ozon")
      notify("success", "Кэш Ozon обновлён")
    } catch (err) {
      notify("error", (err as Error).message)
    }
  }, [notify])

  // Выбор строк
  const toggleOne = useCallback((orderId: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev)
      if (next.has(orderId)) next.delete(orderId)
      else next.add(orderId)
      return next
    })
  }, [])

  const toggleAll = useCallback(
    (checked: boolean) => {
      setSelectedIds((prev) => {
        const next = new Set(prev)
        for (const order of filteredOrders) {
          if (checked) next.add(order.id)
          else next.delete(order.id)
        }
        return next
      })
    },
    [filteredOrders]
  )

  return (
    <div className="space-y-4 p-6">
      <div className="flex items-center justify-between">
        <h1 className="text-xl font-semibold text-[rgb(var(--sf-fg))]">Поставки</h1>
        <div className="flex items-center gap-3">
          <span className="text-xs text-[rgb(var(--sf-muted))]">
            Заказов: {filteredOrders.length}
            {selectedIds.size > 0 ? ` · выбрано: ${selectedIds.size}` : ""}
          </span>
          <Link
            to="/supplies/settings"
            className="rounded-lg border border-[rgb(var(--sf-border)/0.12)] px-3 py-1.5 text-xs text-[rgb(var(--sf-fg-secondary))] hover:bg-[rgb(var(--sf-panel)/0.06)]"
          >
            ⚙ Настройки
          </Link>
        </div>
      </div>

      <ActionToolbar
        filters={filters}
        onFiltersChange={setFilters}
        onScan={handleScan}
        onRefreshWb={handleRefreshWb}
        onRefreshOzon={handleRefreshOzon}
        isScanning={isBusy}
        selectedCount={selectedIds.size}
        onBulkAction={handleBulkAction}
        search={search}
        onSearchChange={setSearch}
        stores={stores ?? []}
      />

      <OrdersTable
        orders={filteredOrders}
        isLoading={isLoading}
        selectedIds={selectedIds}
        onToggle={toggleOne}
        onToggleAll={toggleAll}
        onView={setSelectedOrderId}
        onAction={handleRowAction}
        onRefreshRow={handleRefreshRow}
      />

      <OrderDetailModal
        orderId={selectedOrderId}
        onClose={() => setSelectedOrderId(null)}
        onAction={handleModalAction}
      />

      <ProgressModal
        isOpen={showProgress}
        progress={progress ?? null}
        onClose={() => setShowProgress(false)}
        onCancel={handleCancel}
      />

      {/* Уведомление */}
      {toast && (
        <div
          className={
            "fixed bottom-6 right-6 z-[60] max-w-sm rounded-lg border px-4 py-3 text-[13px] shadow-xl " +
            (toast.type === "success"
              ? "border-[rgba(52,211,153,0.35)] bg-[rgba(52,211,153,0.12)] text-[rgb(var(--sf-emerald-fg))]"
              : "border-[rgba(251,113,133,0.35)] bg-[rgba(251,113,133,0.12)] text-[rgb(var(--sf-rose-fg))]")
          }
        >
          {toast.text}
        </div>
      )}
    </div>
  )
}

/** Человекочитаемое название действия. */
function labelForAction(action: OrderAction): string {
  switch (action) {
    case "demand":
      return "отгрузка"
    case "payment":
      return "платёж"
    case "return":
      return "возврат"
    case "cancel":
      return "отмена"
  }
}
