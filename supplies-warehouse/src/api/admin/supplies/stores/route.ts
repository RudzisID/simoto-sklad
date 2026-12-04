/**
 * @file route.ts
 * GET /admin/supplies/stores — склады МойСклад для фильтра.
 *
 * @module supplies-warehouse/api/admin/supplies/stores
 */

import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { getConfiguredTenantId } from "../../../../lib/tenant-context"
import { requireUserId } from "../../../utils/require-user"

export async function GET(req: MedusaRequest, res: MedusaResponse): Promise<void> {
  if (!requireUserId(req, res)) return
  const tenantId = getConfiguredTenantId()
  const service = req.scope.resolve("suppliesWarehouse") as any

  const stores = await service.getStores(tenantId)
  res.json({ stores })
}
