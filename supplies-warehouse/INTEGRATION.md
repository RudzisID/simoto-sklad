# supplies-warehouse — полная карта проекта и инструкция по интеграции в simoto_main

> Для агента, запущенного из `C:\Workshop\OpenCode\simoto_main`.
> Источник: `C:\Workshop\OpenCode\SiMOTO-sklad\supplies-warehouse\`
> Цель: встроить модуль поставок и склада в Medusa admin `simoto_main` **без изменения существующей логики simoto_main**.

---

## 1. TL;DR

| Параметр | Значение |
|----------|----------|
| Что это | Medusa v2 модуль: поставки (WB/Ozon) + склад (остатки МС) |
| Backend | `src/modules/supplies-warehouse/` (модуль) + `src/api/admin/supplies/` (12 route-файлов) |
| Admin UI | `src/admin/routes/supplies/`, `src/admin/routes/warehouse/`, `src/admin/components/supplies/` |
| Таблиц в БД | 7 (создаются миграциями) |
| Внешние API | МойСклад (через `MoySkladApiClient`), WB Supplier/Analytics/Content, Ozon Seller |
| Токен чтения/скана | `moysklad_config.api_token` тенанта (через `MoySkladModuleService.getDecryptedToken`) |
| Токен действий | `ms_user_token` текущего админа (через `getDecryptedUserToken`) |
| Изменения в simoto_main | **только регистрация модуля + копирование файлов** (никаких правок существующих сервисов/моделей) |

---

## 2. Что модуль использует из simoto_main (и не меняет)

| Источник | Что берём | Зачем |
|----------|-----------|-------|
| `src/lib/moysklad-api-client.ts` | `MoySkladApiClient`: `createPaymentIn`, `getProductByCode`, `getStock`, `getStockByStore`, `listOrganizations`, `listStores`, `listEmployees`, `createCounterparty`, `findCounterpartyByEmail`, `getCustomerOrderFinance`, `getOperation`, `listSalesChannels`, `findCustomerOrderByNumber`, а также **публичный `request()`** для недостающих операций | Все запросы к МС. Rate-limit (5 concurrent), retry (3), timeout 30s — из коробки |
| `src/modules/moysklad/utils/crypto.ts` | `encrypt()`, `decrypt()` | AES-256-GCM для токенов WB/Ozon |
| `src/modules/moysklad/utils/tenant.ts` | `normalizeTenantId()` (косвенно — через `tenant-context`) | Валидация tenant id |
| `src/lib/tenant-context.ts` | `getConfiguredTenantId()` | Tenant из `SIMOTO_TENANT_ID` |
| DI `__container__["moysklad"]` | `getDecryptedToken(tenantId)`, `getDecryptedUserToken(tenantId, userId)` | Токены МС |

**Не изменяются:** `MoySkladApiClient`, `MoySkladConfig`, `settings/moysklad`, существующие workflows/jobs/subscribers, `middlewares.ts`, `admin-profile-filter.mjs` (кроме случая из §10.8).

Отсутствующие в `MoySkladApiClient` операции реализованы в `src/utils/ms-http.ts` через `client.request()`:

| Метод `MsHttp` | HTTP |
|----------------|------|
| `getCustomerOrder(href)` | `GET /entity/customerorder/{id}?expand=positions,demands,returns,state,agent,store,salesChannel` |
| `getDemand(href)` | `GET /entity/demand/{id}?expand=positions,payments,state,agent,store,salesChannel` |
| `findOrderByShipmentNum(num, opts)` | `GET /entity/customerorder?filter=description~…` |
| `listCustomerOrders(filter)` | `GET /entity/customerorder?filter=…&expand=…` |
| `createDemand(data)` | `POST /entity/demand` |
| `createSalesReturn(data)` | `POST /entity/salesreturn` |
| `changeOrderState(href, stateHref)` | `PUT /entity/customerorder/{id}` |
| `changeDemandState(href, stateHref)` | `PUT /entity/demand/{id}` |
| `clearOrderReserves(href)` | `GET/POST /entity/customerorder/{id}/positions` |
| `getOrderPositions(href)` | `GET /entity/customerorder/{id}/positions?expand=assortment` |
| `listStates(entity)` | `GET /entity/{entity}/metadata/states?limit=100` |

> **Важно:** у `customerorder` **нет** поля `payments`. Платежи живут в `demand.payments` — поэтому `getDemand()` с `expand=payments`.

---

## 3. Структура файлов

```
supplies-warehouse/
├── index.ts                          Module("suppliesWarehouse", { service })
├── package.json
├── INTEGRATION.md                    этот файл
├── preview/                          статические макеты (не нужны в simoto_main)
└── src/
    ├── models/
    │   ├── index.ts                  реэкспорт 7 моделей
    │   ├── supplies-order.ts         заказы поставок
    │   ├── supplies-action.ts        журнал действий
    │   ├── wb-config.ts              токен WB + контрагент МС
    │   ├── ozon-config.ts            креды Ozon + контрагент МС
    │   ├── wb-cache.ts               кэш WB API
    │   ├── ozon-cache.ts             кэш Ozon API
    │   └── status-mapping.ts         UUID статусов МС по тенанту
    ├── services/
    │   └── supplies-warehouse.ts     SuppliesWarehouseService (≈1280 строк)
    ├── utils/
    │   ├── ms-http.ts                обёртка над MoySkladApiClient + normalizeRows()
    │   ├── decision-matrix.ts        canDemand / canPayment / canReturn / canCancel
    │   ├── wb-client.ts              WB API
    │   └── ozon-client.ts            Ozon API
    ├── api/
    │   ├── utils/require-user.ts     requireUserId(req, res) → string | null
    │   └── admin/supplies/           12 route-файлов (см. §6)
    └── admin/
        ├── components/supplies/      10 компонентов + api.ts + types.ts
        └── routes/
            ├── supplies/page.tsx            /app/supplies
            ├── supplies/settings/page.tsx   /app/supplies/settings
            └── warehouse/page.tsx           /app/warehouse
```

---

## 4. Модели БД

### `supplies_order`
| Поле | Тип | Назначение |
|------|-----|-----------|
| `id` | id | PK |
| `tenant_id` | text, indexed | tenant |
| `ms_order_href` | text | href customerorder в МС |
| `ms_order_name` | text? | номер заказа МС |
| `ms_order_moment` | datetime? | дата заказа |
| `shipment_number` | text, indexed | номер отправления (WB/Ozon) |
| `marketplace` | text | `wb` / `ozon` / `unknown` |
| `store_id`, `store_name` | text? | склад отгрузки |
| `order_sum`, `paid_sum`, `shipped_sum` | number | рубли |
| `status` | text | статус в модуле (new/checking/can_ship/shipped/can_pay/paid/can_return/returned/cancelled/delayed) |
| `lifecycle_status` | text? | имя статуса из МС |
| `can_demand`, `can_payment`, `can_return`, `can_cancel` | boolean | матрица решений |
| `demand_href`, `payment_href`, `return_href` | text? | операции в МС |
| `positions` | json? | позиции заказа |
| `last_checked_at`, `last_action`, `last_action_at`, `last_action_by` | — | аудит |
| `scan_data` | json? | причины решения, найденные возвраты |

### `supplies_action`
`tenant_id`, `order_id`, `action_type`, `status`, `actor_medusa_user_id`, `actor_name`, `ms_response` (json), `error_message`, `before_status`, `after_status`, `metadata` (json).

### `wb_config` / `ozon_config`
`tenant_id`, `token_encrypted` / `credentials_encrypted`, `ms_counterparty_href`, `is_active`, `cache_ttl_minutes`, `sync_enabled` (+ `performance_enabled` у Ozon).
`credentials_encrypted` = `encrypt("clientId:apiKey")`.

### `wb_cache` / `ozon_cache`
`tenant_id`, `cache_type` (`orders`/`returns`/…), `cache_key`, `data` (json), `last_refreshed_at`, `ttl_minutes`, `source`, `records_count`, `error_message`.
Обновление — **upsert** по `(tenant_id, cache_type)`.

### `supplies_status_mapping`
`tenant_id`, `entity` (`customerorder`/`demand`), `state_key`, `state_href`, `state_name`.
Ключи `state_key`: `new`, `delayed`, `shipped`, `cancelled`, `return`, `partial_cancel` (заказ); `on_payment`, `cancelled` (отгрузка).

---

## 5. Сервис `SuppliesWarehouseService`

Наследует `MedusaService({...7 моделей})` → автоматически доступны `listSuppliesOrders`, `createSuppliesOrders`, `updateSuppliesOrders`, `listWbConfigs`, `createWbCaches`, `listStatusMappings` и т.д.

### Публичные методы

| Метод | Возврат | Описание |
|-------|---------|----------|
| `resolveStateHref(tenantId, entity, stateKey)` | `string` | href статуса МС из `supplies_status_mapping`; ошибка если не настроено |
| `upsertStateMapping(tenantId, entity, stateKey, href, name?)` | mapping | сохранить маппинг |
| `listStateMappings(tenantId)` | array | все маппинги |
| `discoverMsStates(tenantId, entity)` | `{id,name,href}[]` | статусы из МС (scan-токен) |
| `checkOrder(tenantId, shipmentNum, userId)` | order | найти заказ в МС по `description~`, проверить, сохранить |
| `checkOrderInternal(tenantId, orderHref)` | order | проверка по href (используется сканом и батчем) |
| `createDemand(tenantId, orderId, userId)` | demand | создать отгрузку + статус `delayed` (user-токен) |
| `createPayment(tenantId, orderId, userId)` | payment | входящий платёж на остаток (user-токен) |
| `createReturn(tenantId, orderId, userId, selectedOfferIds?)` | salesreturn | возврат (полный/частичный) + статусы `return` заказа и `cancelled` demand |
| `cancelOrder(tenantId, orderId, userId)` | order | снять резервы + статус `cancelled` |
| `processBatch(tenantId, orderIds, action, userId, onProgress?)` | `{success[],failed[]}` | concurrency 3, прогресс в Redis |
| `scanNewOrders(tenantId, options, userId)` | статистика | скан новых заказов WB/Ozon за период |
| `getOrdersForKanban(tenantId, filters)` | array | список для таблицы (сортировка по дате desc) |
| `updateOrderStatus(tenantId, orderId, status, userId)` | order | смена статуса модуля + аудит |
| `getWarehouseStock(tenantId, storeId?, filters?)` | array | остатки (`in_transit`, `sale_price` в snake_case) |
| `getStores(tenantId)` | `{id,name,href}[]` | склады МС |
| `getScanStatus(tenantId)` | object | прогресс (`status`, `processed`, `total`, `type`) |
| `cancelScan(tenantId)` | void | пометить скан `cancelled` |
| `refreshMarketplaceCaches(tenantId, marketplace)` | void | принудительное обновление кэшей (upsert) |
| `saveMarketplaceSettings(tenantId, body)` | void | сохранить настройки, секреты шифруются |

### Токены

```ts
// чтение/скан — токен тенанта
getScanToken(tenantId)  → moysklad.getDecryptedToken(tenantId)

// действия — токен пользователя
getActionToken(tenantId, userId) → moysklad.getDecryptedUserToken(tenantId, userId)
```

`moyskladService_` — геттер:
```ts
private get moyskladService_() {
  const cradle = (this as any).__container__
  return cradle?.["moysklad"] ?? cradle?.moysklad ?? null
}
```

### Прогресс

Redis (`REDIS_URL`, lazy connect) + **memory-fallback**, если Redis недоступен. TTL 30 мин. Ключ `supplies:scan:<tenant>:progress`.

---

## 6. API (все под `/admin/supplies`)

| Метод | Путь | Тело / Query | Ответ |
|-------|------|--------------|-------|
| GET | `/admin/supplies` | `status, marketplace, store_id, date_from, date_to` | `{ orders, count }` |
| GET | `/admin/supplies/:id` | — | `{ order }` / 404 |
| GET | `/admin/supplies/stores` | — | `{ stores }` |
| POST | `/admin/supplies/check` | `{ shipment_number }` | `{ success, order }` |
| POST | `/admin/supplies/scan` | `{ store_id?, marketplaces?: ("wb"\|"ozon")[], date_from?, date_to? }` | `202 { status: "started" }` |
| GET | `/admin/supplies/scan-progress` | — | `{ status, type, processed, total }` |
| POST | `/admin/supplies/scan-progress` | `{ cancel: true }` | прогресс |
| POST | `/admin/supplies/action` | `{ order_id, action, selected_offer_ids? }` | `{ success, result }` |
| POST | `/admin/supplies/batch` | `{ order_ids, action }` | `202 { status, total, action }` |
| GET | `/admin/supplies/warehouse` | `store_id, oem, low_stock` | `{ items, count }` |
| POST | `/admin/supplies/refresh` | `{ marketplace: "wb"\|"ozon"\|"all" }` | `{ success }` |
| GET | `/admin/supplies/settings` | — | `{ wb, ozon }` (без секретов) |
| POST | `/admin/supplies/settings` | `{ wb?, ozon? }` | `{ success }` |
| GET | `/admin/supplies/status-mapping` | `discover=1&entity=customerorder\|demand` | `{ mappings }` или `{ states }` |
| POST | `/admin/supplies/status-mapping` | `{ entity, state_key, state_href, state_name? }` | `{ mapping }` |

`action`: `demand` | `payment` | `return` | `cancel`.

Все route используют `requireUserId(req, res)` → `auth_context.actor_id`; без него `401`.

---

## 7. Admin UI

| Маршрут | Файл | Config |
|---------|------|--------|
| `/app/supplies` | `routes/supplies/page.tsx` | `defineRouteConfig({ label: "Поставки", rank: 20 })` |
| `/app/supplies/settings` | `routes/supplies/settings/page.tsx` | без config (подстраница) |
| `/app/warehouse` | `routes/warehouse/page.tsx` | `defineRouteConfig({ label: "Склад", rank: 21 })` |

Компоненты: `action-toolbar`, `orders-table`, `order-detail-modal`, `progress-modal`, `warehouse-stock-table`, `marketplace-badge`, `helpers` (`formatRubles`, `formatDate`, `formatDateTime`, `downloadCsv`, `getOrderStatusColor`, `getStockColorClass`), `api.ts` (клиент), `use-supplies-polling.ts` (React Query: заказы 5с, прогресс 1с, склад 30с, склады 5 мин).

Стиль — sf-токены Medusa (`--sf-canvas`, `--sf-panel`, `--sf-accent`, …), табличный вид, без канбана.

Кнопка «⚙ Настройки» — `Link to="/supplies/settings"` в шапке страницы «Поставки».

---

## 8. Порядок интеграции

### 8.1 Скопировать модуль

```powershell
Copy-Item -Recurse "C:\Workshop\OpenCode\SiMOTO-sklad\supplies-warehouse" `
  "C:\Workshop\OpenCode\simoto_main\simoto_brand\apps\backend\src\modules\supplies-warehouse"
```

Удалить ненужное в simoto_main: `preview/`, `package.json` можно оставить.

### 8.2 Скопировать Admin UI

```powershell
$src = "...\apps\backend\src\modules\supplies-warehouse\src\admin"
$dst = "...\apps\backend\src\admin"

Copy-Item -Recurse "$src\components\supplies" "$dst\components\supplies"
Copy-Item -Recurse "$src\routes\supplies"   "$dst\routes\supplies"
Copy-Item -Recurse "$src\routes\warehouse"  "$dst\routes\warehouse"
```

> Admin расширения Medusa v2 не подхватываются из `src/modules/**` — только из `src/admin/**` (или npm-плагина с `exports["./admin"]`).

### 8.3 Скопировать API routes

```powershell
Copy-Item -Recurse "...\src\api\admin\supplies" "...\apps\backend\src\api\admin\supplies"
Copy-Item "...\src\api\utils\require-user.ts"   "...\apps\backend\src\api\utils\require-user.ts"
```

Если `src/api/utils/require-user.ts` уже существует — **не перезаписывать**, сравнить.

### 8.4 Зарегистрировать модуль

`apps/backend/medusa-config.ts`:
```ts
modules: [
  // …существующие
  { resolve: "./src/modules/supplies-warehouse" },
]
```

### 8.5 Миграции

```powershell
cd apps/backend
npx medusa db:generate supplies-warehouse
npx medusa db:migrate
```

Проверить, что созданы 7 таблиц: `supplies_order`, `supplies_action`, `wb_config`, `ozon_config`, `wb_cache`, `ozon_cache`, `supplies_status_mapping`.

### 8.6 Проверить импорты

После копирования должны работать:
- `src/modules/supplies-warehouse/src/utils/ms-http.ts` → `../../../lib/moysklad-api-client`
- `src/modules/supplies-warehouse/src/services/supplies-warehouse.ts` → `../../../modules/moysklad/utils/crypto`
- `src/api/admin/supplies/**/route.ts` → `../../../../lib/tenant-context`, `../../../utils/require-user`

Если структура отличается — поправить относительные пути.

### 8.7 Перезапуск и smoke-тест

```powershell
# backend
npm run dev   # или npx medusa develop

# проверки
GET  /admin/supplies/stores
GET  /admin/supplies/settings
GET  /admin/supplies/status-mapping
```
Все три должны вернуть `200` (пустые списки/`configured:false`).

### 8.8 ADMIN_PROFILE

Проверить `apps/backend/scripts/admin-profile-filter.mjs`: если он удаляет admin-страницы для tenant-сборки, добавить `routes/supplies`, `routes/warehouse`, `components/supplies` в разрешённые (или исключить из фильтра). Решение по продукту: нужны ли поставки тенантам.

### 8.9 Первичная настройка (в UI)

1. `/app/supplies/settings` → WB: токен + href контрагента WB в МС, «Сохранить WB»
2. Ozon: Client-Id + Api-Key + href контрагента, «Сохранить Ozon»
3. «Загрузить статусы заказа» и «Загрузить статусы отгрузки» → выбрать значения → «Сохранить маппинги»
4. `/app/supplies` → «Сканировать» → проверить строки

### 8.10 Обновление данных: вебхуки вместо постоянного кэширования (проверить!)

**Текущее поведение:** кэши WB/Ozon обновляются только при старте скана (`scanNewOrders`) или вручную (`POST /admin/supplies/refresh`). Периодических jobs нет.

**Что проверить и, если возможно, сделать:**

Заказы попадают в МойСклад из Ozon/WB через интеграцию МС ↔ площадка. Значит **первичный источник для модуля — МойСклад**, а не Ozon/WB API. Опрашивать маркетплейсы постоянно не нужно.

1. **Вебхуки МойСклад (предпочтительно)**
   - В simoto_main **уже есть** инфраструктура: модель `ms_webhook_event`, тесты `webhook-inbox.unit.spec.ts`, обработчики в `src/jobs/`.
   - Проверить: подписан ли тенант на вебхуки `customerorder` (create/update) и `demand`.
   - Если нет — зарегистрировать: `POST /entity/webhook` с `entityType: "customerorder"`, `action: "CREATE" | "UPDATE"`, `url` на эндпоинт simoto_main.
   - Обработчик: валидировать секрет → положить в `ms_webhook_event` (идемпотентно по `event.id`) → обновить `supplies_order` через `checkOrderInternal(tenantId, orderHref)`.
   - Плюсы: событие приходит сразу, нет лишних запросов к Ozon/WB, меньше риск rate-limit.
   - Риски: повторные доставки (нужна идемпотентность), потеря события при недоступности (нужен fallback-скан).

2. **Вебхуки Ozon (проверить доступность)**
   - Ozon Seller API поддерживает HTTP-уведомления (push): включаются в личном кабинете или через `POST /v1/notification/enable`; типы событий — статус заказа/отправления, новые сообщения и т.п.
   - Проверить: доступны ли у тенанта, какие типы включены, можно ли указать URL.
   - Если доступно — принимать событие и обновлять `supplies_order` + `ozon_cache` (инкрементально), не опрашивая `/v1/posting/fbs/list`.

3. **Вебхуки WB**
   - У WB нет push-вебхуков для заказов в публичном Supplier API — исторически только polling (`/api/v3/orders/new`, `/api/v3/orders/status`). Проверить актуальную документацию: у WB появляются коннекторы (WB Stream) для отдельных событий, но покрытие заказов не гарантировано.
   - Если push нет — оставить polling, но **не чаще раза в сутки для сверки** и по кнопке.

4. **Кэши — только для сверки, раз в сутки**
   - Job `src/jobs/sync-marketplace-caches.ts`:
     ```ts
     export const config = { name: "sync-marketplace-caches", schedule: "0 3 * * *" }
     export default async function syncMarketplaceCaches(container) {
       const svc = container.resolve("suppliesWarehouse")
       const tenantId = getConfiguredTenantId()
       await svc.refreshMarketplaceCaches(tenantId, "all")
     }
     ```
   - Назначение: ночная сверка WB/Ozon ↔ МС, поиск расхождений (как дубли отправлений Ozon), запись результата в `wb_cache`/`ozon_cache`.
   - Дополнительно — job «отчёт о расхождениях» раз в сутки: сравнить `supplies_order` с кэшем, записать в `supplies_action` (`action_type: "reconcile"`).

**Итоговая рекомендуемая схема:**

```
Заказ создан на площадке
  → МС получает его через свою интеграцию
  → вебхук МС (customerorder CREATE) → simoto_main
  → supplies-warehouse.checkOrderInternal()  ← мгновенно, без опроса Ozon/WB

Раз в сутки (03:00)
  → job refreshMarketplaceCaches("all")
  → сверка кэшей WB/Ozon с МС
  → отчёт о расхождениях (дубли, возвраты, суммы)
```

**Что должен проверить агент перед реализацией:**
- [ ] Есть ли у тенанта активные вебхуки МС на `customerorder`/`demand`
- [ ] Как в simoto_main обрабатываются `ms_webhook_event` (какой job, какая идемпотентность)
- [ ] Доступны ли push-уведомления Ozon у тенанта и какие типы событий
- [ ] Есть ли у WB push-канал для заказов (актуальная документация)
- [ ] Не дублирует ли `checkOrderInternal` уже существующую синхронизацию заказов МС в `MoySkladModuleService`

> Пока вебхуки не подключены, модуль работает в режиме «скан по кнопке + ручное обновление кэша» — это корректно, но менее оперативно.

---

## 9. Чек-лист приёмки

- [ ] Миграции применены, 7 таблиц существуют
- [ ] `GET /admin/supplies` → `200 { orders: [] }`
- [ ] Страница `/app/supplies` открывается, таблица рендерится
- [ ] Кнопка «⚙ Настройки» ведёт на `/app/supplies/settings`
- [ ] Сохранение WB/Ozon: после перезагрузки `configured: true`
- [ ] «Загрузить статусы заказа» возвращает список статусов МС
- [ ] Маппинг сохранён: `GET /status-mapping` содержит записи
- [ ] «Сканировать» → `202`, прогресс растёт, строки появляются
- [ ] «⟳» обновляет строку, статус меняется
- [ ] Действие «Отгрузка» создаёт demand в МС и меняет статус
- [ ] Ошибка без user-токена: понятное сообщение «User токен МС не найден»
- [ ] `MoySkladApiClient`, `moysklad_config`, `settings/moysklad` **не изменены** (`git diff` пуст по этим путям)

---

## 10. Известные ограничения

1. **Миграции не входят в поставку** — генерируются в simoto_main (§8.5).
2. **Redis опционален** — без него прогресс в памяти процесса (не переживает рестарт, не общий для нескольких инстансов).
3. **`findInMarketplaceCaches`** возвращает весь `cache.data`, а не найденный элемент — используется только как флаг «возврат найден».
4. **Кэши обновляются только вручную** (`POST /refresh`) или при старте скана — периодических jobs нет. Рекомендуемая схема (вебхуки МС + ночная сверка) — см. §8.10.
5. **`getCustomerOrderFinance`** даёт только `sum/paid_sum/shipped_sum` — статусы/операции берутся отдельными запросами.
6. **UUID статусов обязательны** — без маппинга действия вернут ошибку `Не настроен статус МС …`.
7. **`requireUserId`** требует `auth_context.actor_id` — если route вызван без admin-сессии, будет `401`.
8. **Дубли отправлений Ozon** в МС модуль не исправляет — только отражает (`can_*` и суммы из МС). Исправление — вручную в МС.
9. **`preview/`** — статические макеты, для production не нужны.

---

## 11. Откат

1. Убрать `{ resolve: "./src/modules/supplies-warehouse" }` из `medusa-config.ts`
2. Удалить `src/modules/supplies-warehouse`, `src/api/admin/supplies`, `src/admin/routes/supplies`, `src/admin/routes/warehouse`, `src/admin/components/supplies`, `src/api/utils/require-user.ts` (если создан этим модулем)
3. (Опционально) `DROP TABLE supplies_order, supplies_action, wb_config, ozon_config, wb_cache, ozon_cache, supplies_status_mapping;`

Существующие данные МС/Medusa не затрагиваются — модуль read-mostly, пишет только свои таблицы.

---

## 12. Ревью этой итерации (что проверено и исправлено)

| Находка | Статус |
|---------|--------|
| Ссылки «⚙ Настройки» нет в Express UI | **Не баг**: она в React-плагине (`routes/supplies/page.tsx:227`), а Express (`public/`) — другой интерфейс. После интеграции в simoto_main будет видна |
| `refreshMarketplaceCaches` создавал новую запись кэша при каждом вызове | Исправлено: upsert по `(tenant_id, cache_type)` |
| `GET /settings` не отдавал `performance_enabled` Ozon | Исправлено |
| `triggerScan` мог отправить `[undefined]` | Уже было защищено (`filters.marketplace && !== "unknown"`) |
| Все 12 routes без `requireUserId` | Проверено — применён во всех (включая `[id]`) |
| Admin-файлы импортируют серверные модули | Проверено — импортов нет (изолированы) |
| `tsc --noEmit --jsx react-jsx` по 39 файлам | NO SYNTAX ERRORS |
| `SUPPLIES_ORDER_STATUS` комментарий «колонки канбана» | Исправлено на «статусы заказа» |
