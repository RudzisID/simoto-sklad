/**
 * @file order-detail-modal.tsx
 * Модальное окно деталей заказа поставки (стиль Medusa admin).
 *
 * Основная информация, позиции, кнопки действий.
 *
 * @module supplies-warehouse/admin/components/supplies/order-detail-modal
 */

import React from "react"
import { MarketplaceBadge } from "./marketplace-badge"
import { formatRubles, formatDateTime } from "./helpers"
import { useOrderDetail } from "./use-supplies-polling"

export type OrderAction = "demand" | "payment" | "return" | "cancel"

interface OrderDetailModalProps {
  orderId: string | null
  onClose: () => void
  onAction: (orderId: string, action: OrderAction) => void
}

/**
 * Модальное окно деталей заказа поставки.
 */
export function OrderDetailModal({ orderId, onClose, onAction }: OrderDetailModalProps) {
  const { data: order, isLoading, error } = useOrderDetail(orderId)

  if (!orderId) return null

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center">
      <div className="absolute inset-0 bg-black/60" onClick={onClose} />

      <div className="relative max-h-[90vh] w-full max-w-2xl overflow-y-auto rounded-xl border border-[rgb(var(--sf-border)/0.1)] bg-[rgb(var(--sf-panel-solid))] shadow-2xl">
        {/* Header */}
        <div className="sticky top-0 flex items-center justify-between border-b border-[rgb(var(--sf-border)/0.08)] bg-[rgb(var(--sf-panel-solid))] px-5 py-3">
          <h2 className="text-base font-semibold text-[rgb(var(--sf-fg))]">
            Заказ {order?.shipment_number ?? "…"}
          </h2>
          <button
            type="button"
            onClick={onClose}
            className="rounded-md p-1 text-[rgb(var(--sf-muted))] hover:bg-[rgb(var(--sf-panel)/0.08)]"
          >
            ✕
          </button>
        </div>

        <div className="px-5 py-4">
          {isLoading && (
            <div className="py-8 text-center text-[rgb(var(--sf-muted))]">Загрузка…</div>
          )}

          {error && (
            <div className="py-8 text-center text-[rgb(var(--sf-rose-fg))]">
              Ошибка: {(error as Error).message}
            </div>
          )}

          {order && (
            <>
              <div className="mb-5 grid grid-cols-2 gap-4">
                <InfoRow label="Заказ МС" value={order.ms_order_name} />
                <InfoRow label="Сумма" value={formatRubles(order.order_sum)} />
                <InfoRow label="Оплачено" value={formatRubles(order.paid_sum)} />
                <InfoRow label="Отгружено" value={formatRubles(order.shipped_sum)} />
                <InfoRow label="Статус" value={order.lifecycle_status ?? order.status} />
                <InfoRow
                  label="Площадка"
                  value={<MarketplaceBadge marketplace={order.marketplace} />}
                />
                <InfoRow label="Склад" value={order.store_name} />
                <InfoRow label="Дата" value={formatDateTime(order.ms_order_moment)} />
                <InfoRow label="Проверен" value={formatDateTime(order.last_checked_at)} />
              </div>

              <h3 className="mb-2 text-sm font-medium text-[rgb(var(--sf-fg))]">Позиции</h3>
              <div className="mb-5 overflow-hidden rounded-lg border border-[rgb(var(--sf-border)/0.08)]">
                <table className="w-full text-[13px]">
                  <thead className="bg-[rgb(var(--sf-header-bg))] text-[11px] uppercase tracking-wide text-[rgb(var(--sf-muted))]">
                    <tr>
                      <th className="px-3 py-2 text-left font-medium">OEM</th>
                      <th className="px-3 py-2 text-left font-medium">Наименование</th>
                      <th className="px-3 py-2 text-right font-medium">Кол-во</th>
                      <th className="px-3 py-2 text-right font-medium">Цена</th>
                    </tr>
                  </thead>
                  <tbody>
                    {(order.positions ?? []).map((pos, idx) => (
                      <tr
                        key={idx}
                        className="border-t border-[rgb(var(--sf-border)/0.06)] text-[rgb(var(--sf-fg-secondary))]"
                      >
                        <td className="px-3 py-2 font-mono">{pos.code}</td>
                        <td className="px-3 py-2">{pos.name}</td>
                        <td className="px-3 py-2 text-right tabular-nums">{pos.quantity}</td>
                        <td className="px-3 py-2 text-right tabular-nums">
                          {formatRubles(pos.price)}
                        </td>
                      </tr>
                    ))}
                    {(!order.positions || order.positions.length === 0) && (
                      <tr>
                        <td
                          colSpan={4}
                          className="px-3 py-4 text-center text-[rgb(var(--sf-muted))]"
                        >
                          Позиции не загружены
                        </td>
                      </tr>
                    )}
                  </tbody>
                </table>
              </div>

              <div className="flex flex-wrap gap-2">
                <ActionButton
                  label="📦 Отгрузить"
                  enabled={order.can_demand}
                  onClick={() => onAction(order.id, "demand")}
                  tone="sky"
                />
                <ActionButton
                  label="💰 Оплатить"
                  enabled={order.can_payment}
                  onClick={() => onAction(order.id, "payment")}
                  tone="emerald"
                />
                <ActionButton
                  label="↩️ Вернуть"
                  enabled={order.can_return}
                  onClick={() => onAction(order.id, "return")}
                  tone="amber"
                />
                <ActionButton
                  label="✕ Отменить"
                  enabled={order.can_cancel}
                  onClick={() => onAction(order.id, "cancel")}
                  tone="rose"
                />
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  )
}

/** Строка информации. */
function InfoRow({ label, value }: { label: string; value: React.ReactNode }) {
  return (
    <div>
      <div className="mb-0.5 text-[11px] uppercase tracking-wide text-[rgb(var(--sf-muted))]">
        {label}
      </div>
      <div className="text-[13px] text-[rgb(var(--sf-fg))]">
        {value && value !== "—" ? value : <span className="text-[rgb(var(--sf-muted)/0.6)]">—</span>}
      </div>
    </div>
  )
}

/** Кнопка действия в модале. */
function ActionButton({
  label,
  enabled,
  onClick,
  tone,
}: {
  label: string
  enabled: boolean
  onClick: () => void
  tone: "sky" | "emerald" | "amber" | "rose"
}) {
  if (!enabled) return null
  const tones: Record<string, string> = {
    sky: "text-[rgb(var(--sf-tag-sky))] border-[rgba(125,211,252,0.3)] bg-[rgba(125,211,252,0.1)]",
    emerald:
      "text-[rgb(var(--sf-emerald-fg))] border-[rgba(52,211,153,0.3)] bg-[rgba(52,211,153,0.1)]",
    amber:
      "text-[rgb(var(--sf-amber-fg))] border-[rgba(251,191,36,0.3)] bg-[rgba(251,191,36,0.1)]",
    rose: "text-[rgb(var(--sf-rose-fg))] border-[rgba(251,113,133,0.3)] bg-[rgba(251,113,133,0.1)]",
  }
  return (
    <button
      type="button"
      onClick={onClick}
      className={
        "rounded-lg border px-3 py-1.5 text-[13px] font-medium hover:brightness-125 " +
        tones[tone]
      }
    >
      {label}
    </button>
  )
}
