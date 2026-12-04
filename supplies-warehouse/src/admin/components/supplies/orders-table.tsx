/**
 * @file orders-table.tsx
 * Таблица заказов поставок в стиле Medusa admin (storefront-canvas).
 *
 * Колонки: выбор, № отправления, заказ МС, сумма, отгрузка, платёж,
 * возврат, статус, склад, дата, действия.
 *
 * @module supplies-warehouse/admin/components/supplies/orders-table
 */

import React from "react"
import { formatRubles, formatDate, getOrderStatusColor } from "./helpers"
import { MarketplaceBadge } from "./marketplace-badge"
import type { SuppliesOrder } from "./types"

const PAGE_SIZE = 50

interface OrdersTableProps {
  orders: SuppliesOrder[]
  isLoading: boolean
  selectedIds: Set<string>
  onToggle: (orderId: string) => void
  onToggleAll: (checked: boolean) => void
  onView: (orderId: string) => void
  onAction: (order: SuppliesOrder, action: "demand" | "payment" | "return" | "cancel") => void
  onRefreshRow: (order: SuppliesOrder) => void
}

/**
 * Таблица заказов поставок.
 */
export function OrdersTable({
  orders,
  isLoading,
  selectedIds,
  onToggle,
  onToggleAll,
  onView,
  onAction,
  onRefreshRow,
}: OrdersTableProps) {
  const [page, setPage] = React.useState(0)

  React.useEffect(() => {
    setPage(0)
  }, [orders.length])

  if (isLoading) {
    return <div className="py-12 text-center text-[rgb(var(--sf-muted))]">Загрузка заказов…</div>
  }

  if (!orders.length) {
    return <div className="py-12 text-center text-[rgb(var(--sf-muted))]">Нет данных</div>
  }

  const pageCount = Math.max(1, Math.ceil(orders.length / PAGE_SIZE))
  const safePage = Math.min(page, pageCount - 1)
  const rows = orders.slice(safePage * PAGE_SIZE, safePage * PAGE_SIZE + PAGE_SIZE)
  const allChecked = rows.length > 0 && rows.every((o) => selectedIds.has(o.id))

  return (
    <div className="space-y-3">
      <div className="overflow-x-auto rounded-xl border border-[rgb(var(--sf-border)/0.08)]">
        <table className="w-full text-[13px]">
          <thead className="bg-[rgb(var(--sf-header-bg))] text-[11px] uppercase tracking-wide text-[rgb(var(--sf-muted))]">
            <tr>
              <th className="w-10 px-3 py-2 text-left">
                <input
                  type="checkbox"
                  checked={allChecked}
                  onChange={(e) => onToggleAll(e.target.checked)}
                  className="accent-[rgb(var(--sf-accent))]"
                />
              </th>
              <th className="px-3 py-2 text-left font-medium">№ отправления</th>
              <th className="px-3 py-2 text-left font-medium">Заказ МС</th>
              <th className="px-3 py-2 text-right font-medium">Сумма</th>
              <th className="px-3 py-2 text-center font-medium">Отгрузка</th>
              <th className="px-3 py-2 text-center font-medium">Платёж</th>
              <th className="px-3 py-2 text-center font-medium">Возврат</th>
              <th className="px-3 py-2 text-left font-medium">Статус</th>
              <th className="px-3 py-2 text-left font-medium">Склад</th>
              <th className="px-3 py-2 text-left font-medium">Дата</th>
              <th className="px-3 py-2 text-right font-medium">Действия</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((order) => {
              const selected = selectedIds.has(order.id)
              return (
                <tr
                  key={order.id}
                  className={
                    "border-t border-[rgb(var(--sf-border)/0.06)] transition-colors " +
                    (selected
                      ? "bg-[rgb(var(--sf-accent)/0.06)]"
                      : "hover:bg-[rgb(var(--sf-panel)/0.04)]")
                  }
                >
                  <td className="px-3 py-2">
                    <input
                      type="checkbox"
                      checked={selected}
                      onChange={() => onToggle(order.id)}
                      className="accent-[rgb(var(--sf-accent))]"
                    />
                  </td>
                  <td className="px-3 py-2">
                    <button
                      type="button"
                      onClick={() => onView(order.id)}
                      className="font-mono text-[rgb(var(--sf-fg))] hover:text-[rgb(var(--sf-accent))]"
                      title="Открыть детали"
                    >
                      {order.shipment_number}
                    </button>
                  </td>
                  <td className="px-3 py-2 text-[rgb(var(--sf-muted))] tabular-nums">
                    {order.ms_order_name ?? "—"}
                  </td>
                  <td className="px-3 py-2 text-right tabular-nums">
                    {formatRubles(order.order_sum)}
                  </td>
                  <td className="px-3 py-2 text-center">
                    <Flag on={!!order.demand_href} label="Отгрузка" />
                  </td>
                  <td className="px-3 py-2 text-center">
                    <Flag on={!!order.payment_href} label="Платёж" />
                  </td>
                  <td className="px-3 py-2 text-center">
                    <Flag on={!!order.return_href} label="Возврат" />
                  </td>
                  <td className="px-3 py-2">
                    <span className="inline-flex items-center gap-1.5">
                      <span
                        className={
                          "inline-block h-1.5 w-1.5 rounded-full " +
                          getOrderStatusColor(order.status)
                        }
                      />
                      <span title={order.lifecycle_status ?? undefined}>
                        {order.lifecycle_status ?? order.status}
                      </span>
                    </span>
                    <div className="mt-1">
                      <MarketplaceBadge marketplace={order.marketplace} />
                    </div>
                  </td>
                  <td className="px-3 py-2 text-[rgb(var(--sf-muted))]">
                    {order.store_name ?? "—"}
                  </td>
                  <td className="px-3 py-2 text-[rgb(var(--sf-muted))] tabular-nums">
                    {formatDate(order.ms_order_moment)}
                  </td>
                  <td className="px-3 py-2">
                    <div className="flex items-center justify-end gap-1">
                      <RowButton
                        title="Обновить строку"
                        onClick={() => onRefreshRow(order)}
                        label="⟳"
                      />
                      <RowButton
                        title="Создать отгрузку"
                        disabled={!order.can_demand}
                        onClick={() => onAction(order, "demand")}
                        label="⤓"
                        tone="sky"
                      />
                      <RowButton
                        title="Создать платёж"
                        disabled={!order.can_payment}
                        onClick={() => onAction(order, "payment")}
                        label="₽"
                        tone="emerald"
                      />
                      <RowButton
                        title="Создать возврат"
                        disabled={!order.can_return}
                        onClick={() => onAction(order, "return")}
                        label="↩"
                        tone="amber"
                      />
                      <RowButton
                        title="Отменить заказ"
                        disabled={!order.can_cancel}
                        onClick={() => onAction(order, "cancel")}
                        label="✕"
                        tone="rose"
                      />
                    </div>
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>

      <div className="flex items-center justify-between text-xs text-[rgb(var(--sf-muted))]">
        <span>
          Показано {safePage * PAGE_SIZE + 1}–{Math.min((safePage + 1) * PAGE_SIZE, orders.length)} из{" "}
          {orders.length}
        </span>
        <div className="flex items-center gap-2">
          <button
            type="button"
            disabled={safePage === 0}
            onClick={() => setPage(safePage - 1)}
            className="rounded-md border border-[rgb(var(--sf-border)/0.12)] px-2 py-1 disabled:opacity-40 hover:bg-[rgb(var(--sf-panel)/0.06)]"
          >
            ←
          </button>
          <span className="tabular-nums">
            {safePage + 1} / {pageCount}
          </span>
          <button
            type="button"
            disabled={safePage >= pageCount - 1}
            onClick={() => setPage(safePage + 1)}
            className="rounded-md border border-[rgb(var(--sf-border)/0.12)] px-2 py-1 disabled:opacity-40 hover:bg-[rgb(var(--sf-panel)/0.06)]"
          >
            →
          </button>
        </div>
      </div>
    </div>
  )
}

/** Индикатор наличия операции (✓ / —). */
function Flag({ on, label }: { on: boolean; label: string }) {
  return (
    <span
      title={label}
      className={on ? "text-[rgb(var(--sf-emerald-fg))]" : "text-[rgb(var(--sf-muted)/0.5)]"}
    >
      {on ? "✓" : "—"}
    </span>
  )
}

/** Компактная кнопка действия в строке. */
function RowButton({
  label,
  title,
  onClick,
  disabled,
  tone,
}: {
  label: string
  title: string
  onClick: () => void
  disabled?: boolean
  tone?: "sky" | "emerald" | "amber" | "rose"
}) {
  const tones: Record<string, string> = {
    sky: "text-[rgb(var(--sf-tag-sky))]",
    emerald: "text-[rgb(var(--sf-emerald-fg))]",
    amber: "text-[rgb(var(--sf-amber-fg))]",
    rose: "text-[rgb(var(--sf-rose-fg))]",
  }
  return (
    <button
      type="button"
      title={title}
      disabled={disabled}
      onClick={onClick}
      className={
        "h-7 w-7 rounded-md border border-[rgb(var(--sf-border)/0.1)] text-sm leading-none " +
        "hover:bg-[rgb(var(--sf-panel)/0.08)] disabled:opacity-25 disabled:cursor-not-allowed " +
        (tone ? tones[tone] : "text-[rgb(var(--sf-fg-secondary))]")
      }
    >
      {label}
    </button>
  )
}
