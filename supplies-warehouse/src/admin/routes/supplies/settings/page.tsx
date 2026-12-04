/**
 * @file supplies/settings/page.tsx
 * Настройки модуля поставок: WB, Ozon и маппинг статусов МойСклад.
 *
 * Секреты (WB token, Ozon Client-Id/Api-Key) хранятся в БД в зашифрованном
 * виде и отдаются только в виде признака `configured`. Пустое поле = не менять.
 *
 * UUID статусов МС уникальны для аккаунта — загружаются кнопкой
 * «Загрузить из МС» и сохраняются в supplies_status_mapping.
 *
 * @route GET /app/supplies/settings
 */

import React, { useCallback, useEffect, useState } from "react"
import { Link } from "react-router-dom"
import { useQuery } from "@tanstack/react-query"
import {
  discoverStates,
  fetchSettings,
  fetchStateMappings,
  saveSettings,
  saveStateMapping,
  type MappingEntity,
  type MsState,
} from "../../../components/supplies/api"

/** Ожидаемые ключи статусов. */
const STATE_ROWS: Array<{ entity: MappingEntity; key: string; label: string }> = [
  { entity: "customerorder", key: "new", label: "Заказ: Новый" },
  { entity: "customerorder", key: "delayed", label: "Заказ: Отложен (после отгрузки)" },
  { entity: "customerorder", key: "shipped", label: "Заказ: Отгружен" },
  { entity: "customerorder", key: "return", label: "Заказ: Возврат" },
  { entity: "customerorder", key: "cancelled", label: "Заказ: Отменён" },
  { entity: "customerorder", key: "partial_cancel", label: "Заказ: Частичная отмена" },
  { entity: "demand", key: "on_payment", label: "Отгрузка: Ожидает оплаты" },
  { entity: "demand", key: "cancelled", label: "Отгрузка: Отменена" },
]

/** Состояние строки маппинга в форме. */
interface MappingFormRow {
  entity: MappingEntity
  key: string
  label: string
  href: string
  name: string
}

/**
 * Страница настроек.
 */
export default function SuppliesSettingsPage() {
  const { data: settings, isLoading, refetch } = useQuery({
    queryKey: ["supplies-settings"],
    queryFn: fetchSettings,
  })
  const { data: mappingsData, refetch: refetchMappings } = useQuery({
    queryKey: ["supplies-state-mappings"],
    queryFn: fetchStateMappings,
  })

  // Формы маркетплейсов
  const [wbToken, setWbToken] = useState("")
  const [wbHref, setWbHref] = useState("")
  const [wbActive, setWbActive] = useState(true)
  const [wbTtl, setWbTtl] = useState(120)
  const [wbSync, setWbSync] = useState(true)

  const [ozonClientId, setOzonClientId] = useState("")
  const [ozonApiKey, setOzonApiKey] = useState("")
  const [ozonHref, setOzonHref] = useState("")
  const [ozonActive, setOzonActive] = useState(true)
  const [ozonTtl, setOzonTtl] = useState(120)
  const [ozonSync, setOzonSync] = useState(true)

  // Маппинг статусов
  const [mappingRows, setMappingRows] = useState<MappingFormRow[]>(
    STATE_ROWS.map((row) => ({ ...row, href: "", name: "" }))
  )
  const [availableStates, setAvailableStates] = useState<Record<MappingEntity, MsState[]>>({
    customerorder: [],
    demand: [],
  })
  const [loadingStates, setLoadingStates] = useState<MappingEntity | null>(null)

  const [status, setStatus] = useState<{ type: "success" | "error"; text: string } | null>(null)
  const [saving, setSaving] = useState(false)

  // Заполнение формы из настроек
  useEffect(() => {
    if (!settings) return
    setWbHref(settings.wb.ms_counterparty_href ?? "")
    setWbActive(settings.wb.is_active)
    setWbTtl(settings.wb.cache_ttl_minutes ?? 120)
    setWbSync(settings.wb.sync_enabled)

    setOzonHref(settings.ozon.ms_counterparty_href ?? "")
    setOzonActive(settings.ozon.is_active)
    setOzonTtl(settings.ozon.cache_ttl_minutes ?? 120)
    setOzonSync(settings.ozon.sync_enabled)
  }, [settings])

  // Заполнение маппинга из БД
  useEffect(() => {
    const saved = mappingsData?.mappings ?? []
    setMappingRows(
      STATE_ROWS.map((row) => {
        const found = saved.find((m) => m.entity === row.entity && m.state_key === row.key)
        return {
          ...row,
          href: found?.state_href ?? "",
          name: found?.state_name ?? "",
        }
      })
    )
  }, [mappingsData])

  const notify = useCallback((type: "success" | "error", text: string) => {
    setStatus({ type, text })
    setTimeout(() => setStatus(null), 4000)
  }, [])

  // Сохранить WB
  const handleSaveWb = useCallback(async () => {
    setSaving(true)
    try {
      await saveSettings({
        wb: {
          token: wbToken || undefined,
          ms_counterparty_href: wbHref,
          is_active: wbActive,
          cache_ttl_minutes: wbTtl,
          sync_enabled: wbSync,
        },
      })
      setWbToken("")
      await refetch()
      notify("success", "Настройки WB сохранены")
    } catch (err) {
      notify("error", (err as Error).message)
    } finally {
      setSaving(false)
    }
  }, [wbToken, wbHref, wbActive, wbTtl, wbSync, refetch, notify])

  // Сохранить Ozon
  const handleSaveOzon = useCallback(async () => {
    setSaving(true)
    try {
      await saveSettings({
        ozon: {
          client_id: ozonClientId || undefined,
          api_key: ozonApiKey || undefined,
          ms_counterparty_href: ozonHref,
          is_active: ozonActive,
          cache_ttl_minutes: ozonTtl,
          sync_enabled: ozonSync,
        },
      })
      setOzonClientId("")
      setOzonApiKey("")
      await refetch()
      notify("success", "Настройки Ozon сохранены")
    } catch (err) {
      notify("error", (err as Error).message)
    } finally {
      setSaving(false)
    }
  }, [ozonClientId, ozonApiKey, ozonHref, ozonActive, ozonTtl, ozonSync, refetch, notify])

  // Загрузить статусы из МС
  const handleDiscover = useCallback(
    async (entity: MappingEntity) => {
      setLoadingStates(entity)
      try {
        const result = await discoverStates(entity)
        setAvailableStates((prev) => ({ ...prev, [entity]: result.states }))
        notify("success", `Загружено статусов (${entity}): ${result.states.length}`)
      } catch (err) {
        notify("error", (err as Error).message)
      } finally {
        setLoadingStates(null)
      }
    },
    [notify]
  )

  // Сохранить все маппинги
  const handleSaveMappings = useCallback(async () => {
    const rows = mappingRows.filter((row) => row.href.trim())
    if (!rows.length) {
      notify("error", "Не выбрано ни одного статуса")
      return
    }
    setSaving(true)
    try {
      for (const row of rows) {
        await saveStateMapping({
          entity: row.entity,
          state_key: row.key,
          state_href: row.href.trim(),
          state_name: row.name || undefined,
        })
      }
      await refetchMappings()
      notify("success", `Сохранено маппингов: ${rows.length}`)
    } catch (err) {
      notify("error", (err as Error).message)
    } finally {
      setSaving(false)
    }
  }, [mappingRows, refetchMappings, notify])

  const updateRow = (entity: MappingEntity, key: string, href: string) => {
    setMappingRows((prev) =>
      prev.map((row) => {
        if (row.entity !== entity || row.key !== key) return row
        const options = availableStates[entity]
        const found = options.find((state) => state.href === href)
        return { ...row, href, name: found?.name ?? row.name }
      })
    )
  }

  return (
    <div className="space-y-5 p-6">
      <div className="flex items-center justify-between">
        <h1 className="text-xl font-semibold text-[rgb(var(--sf-fg))]">Настройки поставок</h1>
        <Link
          to="/supplies"
          className="text-xs text-[rgb(var(--sf-accent))] hover:underline"
        >
          ← К поставкам
        </Link>
      </div>

      {isLoading && <div className="text-[rgb(var(--sf-muted))]">Загрузка настроек…</div>}

      {/* WB */}
      <section className="rounded-xl border border-[rgba(111,1,251,0.25)] bg-[rgba(111,1,251,0.05)] p-4">
        <div className="mb-3 flex items-center justify-between">
          <h2 className="text-sm font-semibold text-[#c084fc]">Wildberries</h2>
          <span className="text-[11px] text-[rgb(var(--sf-muted))]">
            {settings?.wb.configured ? "токен сохранён" : "токен не задан"}
          </span>
        </div>

        <div className="grid gap-3 md:grid-cols-2">
          <Field label="Supplier API token">
            <input
              type="password"
              value={wbToken}
              onChange={(e) => setWbToken(e.target.value)}
              placeholder={settings?.wb.configured ? "•••••••• (не менять)" : "введите токен"}
              className={inputClass}
            />
          </Field>
          <Field label="Контрагент WB в МС (href)">
            <input
              type="text"
              value={wbHref}
              onChange={(e) => setWbHref(e.target.value)}
              placeholder="https://api.moysklad.ru/…/counterparty/…"
              className={inputClass}
            />
          </Field>
          <Field label="TTL кэша (мин)">
            <input
              type="number"
              min={5}
              value={wbTtl}
              onChange={(e) => setWbTtl(Number(e.target.value))}
              className={inputClass}
            />
          </Field>
          <div className="flex items-end gap-4">
            <Toggle label="Активен" checked={wbActive} onChange={setWbActive} />
            <Toggle label="Синхронизация" checked={wbSync} onChange={setWbSync} />
          </div>
        </div>

        <div className="mt-3 flex justify-end">
          <button type="button" onClick={handleSaveWb} disabled={saving} className={primaryBtn}>
            Сохранить WB
          </button>
        </div>
      </section>

      {/* Ozon */}
      <section className="rounded-xl border border-[rgba(0,91,255,0.25)] bg-[rgba(0,91,255,0.05)] p-4">
        <div className="mb-3 flex items-center justify-between">
          <h2 className="text-sm font-semibold text-[#7dd3fc]">Ozon</h2>
          <span className="text-[11px] text-[rgb(var(--sf-muted))]">
            {settings?.ozon.configured ? "креды сохранены" : "креды не заданы"}
          </span>
        </div>

        <div className="grid gap-3 md:grid-cols-2">
          <Field label="Client-Id">
            <input
              type="text"
              value={ozonClientId}
              onChange={(e) => setOzonClientId(e.target.value)}
              placeholder={settings?.ozon.configured ? "•••••••• (не менять)" : "Client-Id"}
              className={inputClass}
            />
          </Field>
          <Field label="Api-Key">
            <input
              type="password"
              value={ozonApiKey}
              onChange={(e) => setOzonApiKey(e.target.value)}
              placeholder={settings?.ozon.configured ? "•••••••• (не менять)" : "Api-Key"}
              className={inputClass}
            />
          </Field>
          <Field label="Контрагент Ozon в МС (href)">
            <input
              type="text"
              value={ozonHref}
              onChange={(e) => setOzonHref(e.target.value)}
              placeholder="https://api.moysklad.ru/…/counterparty/…"
              className={inputClass}
            />
          </Field>
          <Field label="TTL кэша (мин)">
            <input
              type="number"
              min={5}
              value={ozonTtl}
              onChange={(e) => setOzonTtl(Number(e.target.value))}
              className={inputClass}
            />
          </Field>
          <div className="flex items-end gap-4 md:col-span-2">
            <Toggle label="Активен" checked={ozonActive} onChange={setOzonActive} />
            <Toggle label="Синхронизация" checked={ozonSync} onChange={setOzonSync} />
          </div>
        </div>

        <div className="mt-3 flex justify-end">
          <button type="button" onClick={handleSaveOzon} disabled={saving} className={primaryBtn}>
            Сохранить Ozon
          </button>
        </div>
      </section>

      {/* Маппинг статусов */}
      <section className="rounded-xl border border-[rgb(var(--sf-border)/0.08)] bg-[rgb(var(--sf-panel)/0.03)] p-4">
        <div className="mb-1 flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-sm font-semibold text-[rgb(var(--sf-fg))]">Статусы МойСклад</h2>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => handleDiscover("customerorder")}
              disabled={loadingStates !== null}
              className={secondaryBtn}
            >
              {loadingStates === "customerorder" ? "Загрузка…" : "Загрузить статусы заказа"}
            </button>
            <button
              type="button"
              onClick={() => handleDiscover("demand")}
              disabled={loadingStates !== null}
              className={secondaryBtn}
            >
              {loadingStates === "demand" ? "Загрузка…" : "Загрузить статусы отгрузки"}
            </button>
          </div>
        </div>
        <p className="mb-3 text-[11px] text-[rgb(var(--sf-muted))]">
          UUID статусов уникальны для аккаунта МойСклад. Без маппинга действия (отгрузка,
          возврат, отмена) не смогут сменить статус.
        </p>

        <div className="overflow-hidden rounded-lg border border-[rgb(var(--sf-border)/0.08)]">
          <table className="w-full text-[13px]">
            <thead className="bg-[rgb(var(--sf-header-bg))] text-[11px] uppercase tracking-wide text-[rgb(var(--sf-muted))]">
              <tr>
                <th className="px-3 py-2 text-left font-medium">Статус в модуле</th>
                <th className="px-3 py-2 text-left font-medium">Статус МойСклад</th>
              </tr>
            </thead>
            <tbody>
              {mappingRows.map((row) => {
                const options = availableStates[row.entity]
                return (
                  <tr
                    key={`${row.entity}:${row.key}`}
                    className="border-t border-[rgb(var(--sf-border)/0.06)]"
                  >
                    <td className="px-3 py-2 text-[rgb(var(--sf-fg-secondary))]">{row.label}</td>
                    <td className="px-3 py-2">
                      <select
                        value={row.href}
                        onChange={(e) => updateRow(row.entity, row.key, e.target.value)}
                        className="w-full rounded-md border border-[rgb(var(--sf-border)/0.12)] bg-[rgb(var(--sf-panel-solid))] px-2 py-1.5 text-[13px] text-[rgb(var(--sf-fg))] focus:outline-none"
                      >
                        <option value="">— не выбран —</option>
                        {options.map((state) => (
                          <option key={state.id} value={state.href}>
                            {state.name}
                          </option>
                        ))}
                        {row.href && !options.some((state) => state.href === row.href) && (
                          <option value={row.href}>{row.name || row.href}</option>
                        )}
                      </select>
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>

        <div className="mt-3 flex justify-end">
          <button type="button" onClick={handleSaveMappings} disabled={saving} className={primaryBtn}>
            Сохранить маппинги
          </button>
        </div>
      </section>

      {status && (
        <div
          className={
            "fixed bottom-6 right-6 z-[60] max-w-sm rounded-lg border px-4 py-3 text-[13px] shadow-xl " +
            (status.type === "success"
              ? "border-[rgba(52,211,153,0.35)] bg-[rgba(52,211,153,0.12)] text-[rgb(var(--sf-emerald-fg))]"
              : "border-[rgba(251,113,133,0.35)] bg-[rgba(251,113,133,0.12)] text-[rgb(var(--sf-rose-fg))]")
          }
        >
          {status.text}
        </div>
      )}
    </div>
  )
}

const inputClass =
  "w-full rounded-lg border border-[rgb(var(--sf-border)/0.12)] bg-[rgb(var(--sf-panel-solid))] px-3 py-2 text-[13px] text-[rgb(var(--sf-fg))] placeholder:text-[rgb(var(--sf-muted)/0.6)] focus:border-[rgb(var(--sf-accent)/0.5)] focus:outline-none"

const primaryBtn =
  "rounded-lg bg-[rgb(var(--sf-accent))] px-3.5 py-2 text-[13px] font-medium text-[rgb(var(--sf-btn-fg))] hover:brightness-110 disabled:opacity-50"

const secondaryBtn =
  "rounded-lg border border-[rgb(var(--sf-border)/0.12)] px-3 py-1.5 text-xs text-[rgb(var(--sf-fg-secondary))] hover:bg-[rgb(var(--sf-panel)/0.06)] disabled:opacity-40"

/** Поле формы с подписью. */
function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <label className="block">
      <span className="mb-1 block text-[11px] uppercase tracking-wide text-[rgb(var(--sf-muted))]">
        {label}
      </span>
      {children}
    </label>
  )
}

/** Переключатель-чекбокс. */
function Toggle({
  label,
  checked,
  onChange,
}: {
  label: string
  checked: boolean
  onChange: (value: boolean) => void
}) {
  return (
    <label className="flex cursor-pointer items-center gap-2 text-[13px] text-[rgb(var(--sf-fg-secondary))]">
      <input
        type="checkbox"
        checked={checked}
        onChange={(e) => onChange(e.target.checked)}
        className="accent-[rgb(var(--sf-accent))]"
      />
      {label}
    </label>
  )
}
