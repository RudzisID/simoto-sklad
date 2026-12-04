/**
 * @file marketplace-badge.tsx
 * Бейдж площадки (WB/Ozon) для карточек заказов.
 *
 * Использует цвета из AGENTS.md:
 * - WB: фиолетовый (#6F01FB → #FF49D7)
 * - Ozon: синий (#005BFF)
 *
 * @module supplies-warehouse/admin/components/supplies/marketplace-badge
 */

import React from "react"

type Marketplace = "wb" | "ozon" | "unknown"

interface MarketplaceBadgeProps {
  marketplace: Marketplace
  size?: "sm" | "md"
}

const CONFIG: Record<Marketplace, { label: string; className: string }> = {
  wb: {
    label: "WB",
    className: "bg-[rgba(111,1,251,0.16)] text-[#c084fc] border-[rgba(111,1,251,0.38)]",
  },
  ozon: {
    label: "Ozon",
    className: "bg-[rgba(0,91,255,0.16)] text-[#7dd3fc] border-[rgba(0,91,255,0.38)]",
  },
  unknown: {
    label: "?",
    className:
      "bg-[rgb(var(--sf-panel)/0.06)] text-[rgb(var(--sf-muted))] border-[rgb(var(--sf-border)/0.12)]",
  },
}

/**
 * Бейдж площадки маркетплейса.
 */
export function MarketplaceBadge({ marketplace, size = "sm" }: MarketplaceBadgeProps) {
  const config = CONFIG[marketplace] ?? CONFIG.unknown
  const sizeClass = size === "sm" ? "text-[10px] px-1.5 py-0.5" : "text-xs px-2 py-1"

  return (
    <span
      className={`inline-flex items-center rounded border font-medium ${config.className} ${sizeClass}`}
    >
      {config.label}
    </span>
  )
}
