/**
 * @file action-toolbar.tsx
 * Панель действий над таблицей поставок (стиль Medusa admin).
 *
 * Сканирование, обновление кэшей WB/Ozon, фильтры, поиск,
 * массовые действия над выбранными заказами.
 *
 * @module supplies-warehouse/admin/components/supplies/action-toolbar
 */

import React from "react"
import type { KanbanFilters, Marketplace } from "./types"

export type BulkAction = "demand" | "payment" | "return" | "cancel"

interface StoreOption {
  id: string
  name: string
}

interface ActionToolbarProps {
  filters: KanbanFilters
  onFiltersChange: (filters: KanbanFilters) => void
  onScan: () => void
  onRefreshWb: () => void
  onRefreshOzon: () => void
  isScanning: boolean
  selectedCount: number
  onBulkAction: (action: BulkAction) => void
  search: string
  onSearchChange: (value: string) => void
  stores: StoreOption[]
}

/**
 * Панель действий поставок.
 */
export function ActionToolbar({
  filters,
  onFiltersChange,
  onScan,
  onRefreshWb,
  onRefreshOzon,
  isScanning,
  selectedCount,
  onBulkAction,
  search,
  onSearchChange,
  stores,
}: ActionToolbarProps) {
  const hasSelection = selectedCount > 0

  return (
    <div className="space-y-3">
      {/* Верхняя строка: сканирование и кэши */}
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          onClick={onScan}
          disabled={isScanning}
          className="rounded-lg bg-[rgb(var(--sf-accent))] px-3.5 py-2 text-[13px] font-medium text-[rgb(var(--sf-btn-fg))] hover:brightness-110 disabled:opacity-50"
        >
          {isScanning ? "⏳ Сканирую…" : "🔄 Сканировать"}
        </button>

        <button
          type="button"
          onClick={onRefreshWb}
          className="rounded-lg border border-[rgba(111,1,251,0.35)] bg-[rgba(111,1,251,0.12)] px-3 py-2 text-[13px] text-[#c084fc] hover:bg-[rgba(111,1,251,0.2)]"
        >
          WB кэш
        </button>
        <button
          type="button"
          onClick={onRefreshOzon}
          className="rounded-lg border border-[rgba(0,91,255,0.35)] bg-[rgba(0,91,255,0.12)] px-3 py-2 text-[13px] text-[#7dd3fc] hover:bg-[rgba(0,91,255,0.2)]"
        >
          Ozon кэш
        </button>

        <div className="mx-1 h-6 w-px bg-[rgb(var(--sf-border)/0.1)]" />

        {/* Массовые действия */}
        <span className="text-xs text-[rgb(var(--sf-muted))]">
          {hasSelection ? `Выбрано: ${selectedCount}` : "Массовые действия:"}
        </span>
        <BulkButton label="Отгрузка" disabled={!hasSelection} onClick={() => onBulkAction("demand")} tone="sky" />
        <BulkButton label="Платёж" disabled={!hasSelection} onClick={() => onBulkAction("payment")} tone="emerald" />
        <BulkButton label="Возврат" disabled={!hasSelection} onClick={() => onBulkAction("return")} tone="amber" />
        <BulkButton label="Отмена" disabled={!hasSelection} onClick={() => onBulkAction("cancel")} tone="rose" />
      </div>

      {/* Нижняя строка: фильтры и поиск */}
      <div className="flex flex-wrap items-center gap-2">
        <input
          type="search"
          value={search}
          onChange={(e) => onSearchChange(e.target.value)}
          placeholder="Поиск: № отправления / заказ МС"
          className="min-w-[240px] flex-1 rounded-lg border border-[rgb(var(--sf-border)/0.12)] bg-[rgb(var(--sf-panel-solid))] px-3 py-2 text-[13px] text-[rgb(var(--sf-fg))] placeholder:text-[rgb(var(--sf-muted)/0.7)] focus:border-[rgb(var(--sf-accent)/0.5)] focus:outline-none"
        />

        <select
          value={filters.marketplace ?? ""}
          onChange={(e) =>
            onFiltersChange({
              ...filters,
              marketplace: (e.target.value || undefined) as Marketplace | undefined,
            })
          }
          className="rounded-lg border border-[rgb(var(--sf-border)/0.12)] bg-[rgb(var(--sf-panel-solid))] px-3 py-2 text-[13px] text-[rgb(var(--sf-fg))] focus:outline-none"
        >
          <option value="">Все площадки</option>
          <option value="wb">Wildberries</option>
          <option value="ozon">Ozon</option>
        </select>

        <select
          value={filters.storeId ?? ""}
          onChange={(e) => onFiltersChange({ ...filters, storeId: e.target.value || undefined })}
          className="rounded-lg border border-[rgb(var(--sf-border)/0.12)] bg-[rgb(var(--sf-panel-solid))] px-3 py-2 text-[13px] text-[rgb(var(--sf-fg))] focus:outline-none"
        >
          <option value="">Все склады</option>
          {stores.map((store) => (
            <option key={store.id} value={store.id}>
              {store.name}
            </option>
          ))}
        </select>

        <input
          type="date"
          value={filters.dateFrom ?? ""}
          onChange={(e) => onFiltersChange({ ...filters, dateFrom: e.target.value || undefined })}
          className="rounded-lg border border-[rgb(var(--sf-border)/0.12)] bg-[rgb(var(--sf-panel-solid))] px-3 py-2 text-[13px] text-[rgb(var(--sf-fg))] focus:outline-none"
          title="Дата от"
        />
        <input
          type="date"
          value={filters.dateTo ?? ""}
          onChange={(e) => onFiltersChange({ ...filters, dateTo: e.target.value || undefined })}
          className="rounded-lg border border-[rgb(var(--sf-border)/0.12)] bg-[rgb(var(--sf-panel-solid))] px-3 py-2 text-[13px] text-[rgb(var(--sf-fg))] focus:outline-none"
          title="Дата до"
        />
      </div>
    </div>
  )
}

/** Кнопка массового действия. */
function BulkButton({
  label,
  disabled,
  onClick,
  tone,
}: {
  label: string
  disabled: boolean
  onClick: () => void
  tone: "sky" | "emerald" | "amber" | "rose"
}) {
  const tones: Record<string, string> = {
    sky: "text-[rgb(var(--sf-tag-sky))] border-[rgba(125,211,252,0.3)] bg-[rgba(125,211,252,0.08)]",
    emerald:
      "text-[rgb(var(--sf-emerald-fg))] border-[rgba(52,211,153,0.3)] bg-[rgba(52,211,153,0.08)]",
    amber:
      "text-[rgb(var(--sf-amber-fg))] border-[rgba(251,191,36,0.3)] bg-[rgba(251,191,36,0.08)]",
    rose: "text-[rgb(var(--sf-rose-fg))] border-[rgba(251,113,133,0.3)] bg-[rgba(251,113,133,0.08)]",
  }
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      className={
        "rounded-lg border px-2.5 py-1.5 text-xs font-medium transition-opacity disabled:opacity-35 " +
        tones[tone]
      }
    >
      {label}
    </button>
  )
}
