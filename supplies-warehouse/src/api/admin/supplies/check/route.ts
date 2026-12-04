/**
 * @file route.ts
 * POST /admin/supplies/check — перепроверить один заказ по номеру отправления.
 *
 * Body: { shipment_number: string }
 *
 * @module supplies-warehouse/api/admin/supplies/check
 */

import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { getConfiguredTenantId } from "../../../../lib/tenant-context"
import { requireUserId } from "../../../utils/require-user"

export async function POST(req: MedusaRequest, res: MedusaResponse): Promise<void> {
  const tenantId = getConfiguredTenantId()
  const service = req.scope.resolve("suppliesWarehouse") as any

  const userId = requireUserId(req, res)
  if (!userId) return

  const body = (req.body ?? {}) as { shipment_number?: string }
  if (!body.shipment_number) {
    res.status(400).json({ message: "shipment_number обязателен" })
    return
  }

  try {
    const order = await service.checkOrder(tenantId, body.shipment_number, userId)
    res.json({ success: true, order })
  } catch (err: any) {
    res.status(400).json({ success: false, message: err?.message ?? "Ошибка проверки заказа" })
  }
}
