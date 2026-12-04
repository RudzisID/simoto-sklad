/**
 * @file route.ts
 * POST /admin/supplies/batch — массовое действие над заказами.
 *
 * Body: { order_ids: string[], action: "demand"|"payment"|"return"|"cancel" }
 *
 * Запускается в фоне (concurrency 3), прогресс — GET /admin/supplies/scan-progress.
 *
 * @module supplies-warehouse/api/admin/supplies/batch
 */

import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { getConfiguredTenantId } from "../../../../lib/tenant-context"
import { requireUserId } from "../../../utils/require-user"

type BatchAction = "demand" | "payment" | "return" | "cancel"

export async function POST(req: MedusaRequest, res: MedusaResponse): Promise<void> {
  const tenantId = getConfiguredTenantId()
  const service = req.scope.resolve("suppliesWarehouse") as any

  const userId = requireUserId(req, res)
  if (!userId) return

  const body = (req.body ?? {}) as { order_ids?: string[]; action?: BatchAction }
  if (!Array.isArray(body.order_ids) || body.order_ids.length === 0 || !body.action) {
    res.status(400).json({ message: "order_ids (непустой массив) и action обязательны" })
    return
  }

  const action = body.action
  const orderIds = body.order_ids

  // Fire-and-forget: прогресс доступен через /admin/supplies/scan-progress
  void service.processBatch(tenantId, orderIds, action, userId).catch((err: Error) => {
    console.error("[supplies-warehouse] batch failed:", err.message)
  })

  res.status(202).json({ status: "started", total: orderIds.length, action })
}
