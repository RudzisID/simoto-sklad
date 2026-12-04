/**
 * @file warehouse/page.tsx
 * Страница склада (остатки) в стиле Medusa admin.
 *
 * Таблица остатков, поиск по OEM, фильтр малого остатка, экспорт CSV.
 *
 * @route GET /app/warehouse
 */

import { defineRouteConfig } from "@medusajs/admin-sdk"
import React, { useCallback, useState } from "react"
import { WarehouseStockTable } from "../../components/supplies/warehouse-stock-table"
import { useWarehouseStock } from "../../components/supplies/use-supplies-polling"
import { downloadCsv } from "../../components/supplies/helpers"

export const config = defineRouteConfig({ label: "Склад", rank: 21 })

/**
 * Страница склада.
 */
export default function WarehousePage() {
  const [filters, setFilters] = useState<{
    storeId?: string
    oem?: string
    lowStock?: boolean
  }>({})

  const { data: stock, isLoading, refetch } = useWarehouseStock(filters.storeId, filters)

  // Экспорт текущей выборки в CSV (Excel-совместимый)
  const handleExport = useCallback(() => {
    const items = stock ?? []
    if (!items.length) return
    const rows: Array<Array<string | number>> = [
      ["OEM", "Наименование", "Бренд", "Остаток", "Резерв", "В пути", "Цена"],
      ...items.map((item) => [
        item.code,
        item.name,
        item.article ?? "",
        item.stock,
        item.reserve ?? 0,
        item.in_transit ?? 0,
        item.sale_price ?? item.price ?? "",
      ]),
    ]
    const stamp = new Date().toISOString().slice(0, 10)
    downloadCsv(`stock-${stamp}.csv`, rows)
  }, [stock])

  return (
    <div className="space-y-4 p-6">
      <div className="flex items-center justify-between">
        <h1 className="text-xl font-semibold text-[rgb(var(--sf-fg))]">Склад</h1>
        <span className="text-xs text-[rgb(var(--sf-muted))]">
          Позиций: {(stock ?? []).length}
        </span>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          onClick={() => refetch()}
          className="rounded-lg bg-[rgb(var(--sf-accent))] px-3.5 py-2 text-[13px] font-medium text-[rgb(var(--sf-btn-fg))] hover:brightness-110"
        >
          🔄 Обновить
        </button>
        <button
          type="button"
          onClick={handleExport}
          className="rounded-lg border border-[rgb(var(--sf-border)/0.12)] px-3 py-2 text-[13px] text-[rgb(var(--sf-fg-secondary))] hover:bg-[rgb(var(--sf-panel)/0.06)]"
        >
          📥 Экспорт CSV
        </button>

        <input
          type="search"
          placeholder="Поиск по OEM…"
          value={filters.oem ?? ""}
          onChange={(e) => setFilters({ ...filters, oem: e.target.value || undefined })}
          className="min-w-[220px] rounded-lg border border-[rgb(var(--sf-border)/0.12)] bg-[rgb(var(--sf-panel-solid))] px-3 py-2 text-[13px] text-[rgb(var(--sf-fg))] placeholder:text-[rgb(var(--sf-muted)/0.7)] focus:border-[rgb(var(--sf-accent)/0.5)] focus:outline-none"
        />

        <button
          type="button"
          onClick={() => setFilters({ ...filters, lowStock: !filters.lowStock })}
          className={
            "rounded-lg border px-3 py-2 text-[13px] " +
            (filters.lowStock
              ? "border-[rgba(251,191,36,0.4)] bg-[rgba(251,191,36,0.12)] text-[rgb(var(--sf-amber-fg))]"
              : "border-[rgb(var(--sf-border)/0.12)] text-[rgb(var(--sf-fg-secondary))] hover:bg-[rgb(var(--sf-panel)/0.06)]")
          }
        >
          ⚠️ Малый остаток
        </button>
      </div>

      <WarehouseStockTable items={stock ?? []} isLoading={isLoading} />
    </div>
  )
}
