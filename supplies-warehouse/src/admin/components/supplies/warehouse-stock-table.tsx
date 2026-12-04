/**
 * @file warehouse-stock-table.tsx
 * Таблица остатков склада (стиль Medusa admin).
 *
 * OEM, наименование, бренд, остаток, резерв, в пути, цена.
 * Цветовая индикация: красный (0), жёлтый (<5).
 *
 * @module supplies-warehouse/admin/components/supplies/warehouse-stock-table
 */

import React from "react"
import { formatRubles } from "./helpers"
import type { WarehouseStockItem } from "./types"

const PAGE_SIZE = 100

interface WarehouseStockTableProps {
  items: WarehouseStockItem[]
  isLoading: boolean
}

/**
 * Таблица остатков склада.
 */
export function WarehouseStockTable({ items, isLoading }: WarehouseStockTableProps) {
  const [page, setPage] = React.useState(0)

  React.useEffect(() => {
    setPage(0)
  }, [items.length])

  if (isLoading) {
    return <div className="py-8 text-center text-[rgb(var(--sf-muted))]">Загрузка остатков…</div>
  }

  if (!items.length) {
    return <div className="py-8 text-center text-[rgb(var(--sf-muted))]">Нет данных</div>
  }

  const pageCount = Math.max(1, Math.ceil(items.length / PAGE_SIZE))
  const safePage = Math.min(page, pageCount - 1)
  const rows = items.slice(safePage * PAGE_SIZE, safePage * PAGE_SIZE + PAGE_SIZE)

  return (
    <div className="space-y-3">
      <div className="overflow-x-auto rounded-xl border border-[rgb(var(--sf-border)/0.08)]">
        <table className="w-full text-[13px]">
          <thead className="bg-[rgb(var(--sf-header-bg))] text-[11px] uppercase tracking-wide text-[rgb(var(--sf-muted))]">
            <tr>
              <th className="px-3 py-2 text-left font-medium">OEM</th>
              <th className="px-3 py-2 text-left font-medium">Наименование</th>
              <th className="px-3 py-2 text-left font-medium">Бренд</th>
              <th className="px-3 py-2 text-right font-medium">Остаток</th>
              <th className="px-3 py-2 text-right font-medium">Резерв</th>
              <th className="px-3 py-2 text-right font-medium">В пути</th>
              <th className="px-3 py-2 text-right font-medium">Цена</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((item, idx) => (
              <tr
                key={`${item.code}-${idx}`}
                className="border-t border-[rgb(var(--sf-border)/0.06)] text-[rgb(var(--sf-fg-secondary))] hover:bg-[rgb(var(--sf-panel)/0.04)]"
              >
                <td className="px-3 py-2 font-mono">{item.code}</td>
                <td className="px-3 py-2">{item.name}</td>
                <td className="px-3 py-2 text-[rgb(var(--sf-muted))]">{item.article ?? "—"}</td>
                <td className={"px-3 py-2 text-right tabular-nums " + stockClass(item.stock)}>
                  {item.stock}
                </td>
                <td className="px-3 py-2 text-right tabular-nums">{item.reserve || "—"}</td>
                <td className="px-3 py-2 text-right tabular-nums">{item.in_transit || "—"}</td>
                <td className="px-3 py-2 text-right tabular-nums">
                  {formatRubles(item.sale_price ?? item.price)}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {pageCount > 1 && (
        <div className="flex items-center justify-between text-xs text-[rgb(var(--sf-muted))]">
          <span>
            Показано {safePage * PAGE_SIZE + 1}–{Math.min((safePage + 1) * PAGE_SIZE, items.length)} из{" "}
            {items.length}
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
      )}
    </div>
  )
}

/** Цвет остатка: 0 — красный, <5 — янтарный. */
function stockClass(stock: number): string {
  if (stock === 0) return "text-[rgb(var(--sf-rose-fg))] font-semibold"
  if (stock < 5) return "text-[rgb(var(--sf-amber-fg))]"
  return ""
}
