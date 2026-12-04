/**
 * @file helpers.ts
 * Вспомогательные функции для UI supplies-warehouse.
 *
 * @module supplies-warehouse/admin/components/supplies/helpers
 */

/**
 * Форматировать сумму в рублях.
 */
export function formatRubles(amount: number | null | undefined): string {
  if (amount == null) return "—"
  return new Intl.NumberFormat("ru-RU", {
    style: "currency",
    currency: "RUB",
    minimumFractionDigits: 0,
    maximumFractionDigits: 0,
  }).format(amount)
}

/**
 * Форматировать дату.
 */
export function formatDate(dateString: string | null | undefined): string {
  if (!dateString) return "—"
  try {
    const date = new Date(dateString)
    return date.toLocaleDateString("ru-RU", {
      day: "2-digit",
      month: "2-digit",
      year: "2-digit",
    })
  } catch {
    return "—"
  }
}

/**
 * Форматировать дату и время.
 */
export function formatDateTime(dateString: string | null | undefined): string {
  if (!dateString) return "—"
  try {
    const date = new Date(dateString)
    return date.toLocaleString("ru-RU", {
      day: "2-digit",
      month: "2-digit",
      year: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    })
  } catch {
    return "—"
  }
}

/**
 * Цвет точки статуса заказа (палитра Medusa admin).
 *
 * @param status — статус заказа поставки.
 * @returns Tailwind-класс цвета фона.
 */
export function getOrderStatusColor(status: string): string {
  const colors: Record<string, string> = {
    new: "bg-zinc-400",
    checking: "bg-sky-400",
    can_ship: "bg-sky-400",
    shipped: "bg-indigo-400",
    can_pay: "bg-violet-400",
    paid: "bg-emerald-400",
    can_return: "bg-amber-400",
    returned: "bg-rose-400",
    cancelled: "bg-zinc-600",
    delayed: "bg-amber-400",
  }
  return colors[status] ?? "bg-zinc-500"
}

/**
 * Скачать данные как CSV-файл (UTF-8 BOM для Excel).
 *
 * @param filename — имя файла.
 * @param rows — строки таблицы (первая — заголовок).
 */
export function downloadCsv(filename: string, rows: Array<Array<string | number>>): void {
  const escape = (value: string | number) => {
    const text = String(value ?? "")
    return text.includes(";") || text.includes('"') || text.includes("\n")
      ? `"${text.replace(/"/g, '""')}"`
      : text
  }
  const csv = rows.map((row) => row.map(escape).join(";")).join("\r\n")
  const blob = new Blob(["\uFEFF" + csv], { type: "text/csv;charset=utf-8" })
  const url = URL.createObjectURL(blob)
  const link = document.createElement("a")
  link.href = url
  link.download = filename
  link.click()
  URL.revokeObjectURL(url)
}

/**
 * Цвет остатка: 0 — красный, <5 — янтарный (Tailwind-классы).
 *
 * @param stock — количество на складе.
 * @returns CSS-классы для ячейки.
 */
export function getStockColorClass(stock: number): string {
  if (stock === 0) return "text-[rgb(var(--sf-rose-fg))] font-semibold"
  if (stock < 5) return "text-[rgb(var(--sf-amber-fg))]"
  return ""
}
