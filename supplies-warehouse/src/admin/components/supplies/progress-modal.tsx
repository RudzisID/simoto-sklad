/**
 * @file progress-modal.tsx
 * Модальное окно прогресса сканирования/массовой операции.
 *
 * Прогресс-бар + статистика (processed/total). Кнопка отмены.
 * Стиль — Medusa admin (storefront-canvas).
 *
 * @module supplies-warehouse/admin/components/supplies/progress-modal
 */

import React from "react"
import type { ScanProgress } from "./types"

interface ProgressModalProps {
  isOpen: boolean
  progress: ScanProgress | null
  onClose: () => void
  onCancel: () => void
  title?: string
}

/**
 * Модальное окно прогресса.
 */
export function ProgressModal({ isOpen, progress, onClose, onCancel, title }: ProgressModalProps) {
  if (!isOpen || !progress) return null

  const percent =
    progress.total > 0 ? Math.min(100, Math.round((progress.processed / progress.total) * 100)) : 0

  const isRunning = progress.status === "running"
  const isCompleted = progress.status === "completed"
  const isCancelled = progress.status === "cancelled"
  const defaultTitle = progress.type === "batch" ? "Массовая операция" : "Сканирование поставок"

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center">
      <div className="absolute inset-0 bg-black/60" onClick={onClose} />

      <div className="relative w-full max-w-md rounded-xl border border-[rgb(var(--sf-border)/0.1)] bg-[rgb(var(--sf-panel-solid))] p-5 shadow-2xl">
        <h3 className="mb-3 text-base font-semibold text-[rgb(var(--sf-fg))]">
          {isCompleted ? "✅ Готово" : isCancelled ? "⏹ Отменено" : `⏳ ${title ?? defaultTitle}`}
        </h3>

        {/* Progress bar */}
        <div className="mb-3 h-2 w-full overflow-hidden rounded-full bg-[rgb(var(--sf-panel)/0.08)]">
          <div
            className={
              "h-2 rounded-full transition-all duration-300 " +
              (isCancelled
                ? "bg-[rgb(var(--sf-rose-fg))]"
                : isCompleted
                  ? "bg-[rgb(var(--sf-emerald-fg))]"
                  : "bg-[rgb(var(--sf-accent))]")
            }
            style={{ width: `${percent}%` }}
          />
        </div>

        <div className="mb-4 text-[13px] text-[rgb(var(--sf-muted))]">
          <div>
            Обработано {progress.processed} из {progress.total}
          </div>
          {typeof progress.wb === "number" && (
            <div className="mt-1 text-xs">
              WB: {progress.wb} · Ozon: {progress.ozon}
            </div>
          )}
        </div>

        <div className="flex justify-end gap-2">
          {isRunning && (
            <button
              type="button"
              onClick={onCancel}
              className="rounded-lg border border-[rgba(251,113,133,0.35)] px-3 py-1.5 text-[13px] text-[rgb(var(--sf-rose-fg))] hover:bg-[rgba(251,113,133,0.1)]"
            >
              Отменить
            </button>
          )}
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg border border-[rgb(var(--sf-border)/0.12)] px-3 py-1.5 text-[13px] text-[rgb(var(--sf-fg-secondary))] hover:bg-[rgb(var(--sf-panel)/0.06)]"
          >
            {isRunning ? "Свернуть" : "Закрыть"}
          </button>
        </div>
      </div>
    </div>
  )
}
