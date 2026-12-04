/**
 * @file require-user.ts
 * Проверка аутентификации admin-пользователя в API-маршрутах модуля.
 *
 * ВАЖНО: при подключении плагина к проекту необходимо добавить
 * matcher для /admin/supplies/* в api/middlewares.ts с
 * authenticate("user", ["session", "bearer"]). Эта проверка — вторая линия
 * защиты на случай, если middleware не применён.
 *
 * @module supplies-warehouse/api/utils/require-user
 */

import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"

/**
 * Проверить, что запрос пришёл от аутентифицированного admin-пользователя.
 * При отсутствии — отвечает 401 и возвращает null.
 *
 * @returns actor_id пользователя или null (ответ уже отправлен).
 */
export function requireUserId(req: MedusaRequest, res: MedusaResponse): string | null {
  const context = (req as any).auth_context as
    | { actor_id?: string; actor_type?: string }
    | undefined

  if (!context?.actor_id) {
    res.status(401).json({ message: "Требуется авторизация администратора" })
    return null
  }

  return context.actor_id
}
