/**
 * @file app.js — SPA-клиент SiMOTO-sklad
 * =======================================
 *
 * Основной модуль фронтенда: проверка заказов (скан), пакетная обработка,
 * сортировка, фильтрация, калькулятор сумм, SSE-потоки для realtime-обновлений.
 *
 * @module AppClient
 *
 * Зависимости:
 *   - sticker.js (глобальные функции: generateSticker, toggleStickerModal)
 *   - index.html (DOM-элементы: tableBody, statsOutput, numbersInput и др.)
 */

'use strict';

/** @type {Array<Object>} Массив данных заказов, загруженных со сканирования */
let ordersData = []

// Порядок статусов по жизненному циклу (для циклической сортировки)
const LIFECYCLE_STATUSES = [
  'Новый',
  'Предложение отправлено',
  'Подтверждён',
  'Оплачен',
  'Частично оплачен',
  'На отправке с отсрочкой платежа',
  'На отправку - оплачен',
  'Собран',
  'Ожидает отгрузки',
  'Сохранено',
  'Отправлен',
  'Доставляется',
  'Доставлен',
  'Отгружен',
  'С отсрочкой',
  'Возврат ожидает',
  'Возврат',
  'Возвращается',
  'Частичная отмена',
  'Отменён',
  'ОЖДАЕТ ОЗОН (КОМПЕНСИРОВАН)'
]

/**
 * Возвращает все статусы, присутствующие в данных, в порядке для циклической сортировки:
 * сначала статусы из LIFECYCLE_STATUSES (по порядку), затем все остальные (кастомные
 * статусы тенанта) по алфавиту.
 *
 * @returns {string[]} Упорядоченный список статусов
 */
function getStatusOrder() {
  const set = new Set()
  ordersData.forEach((order) => {
    if (order.statusName) set.add(order.statusName)
  })
  const all = [...set]
  const inLifecycle = all
    .filter((s) => LIFECYCLE_STATUSES.includes(s))
    .sort((a, b) => LIFECYCLE_STATUSES.indexOf(a) - LIFECYCLE_STATUSES.indexOf(b))
  const custom = all
    .filter((s) => !LIFECYCLE_STATUSES.includes(s))
    .sort((a, b) => a.localeCompare(b, 'ru'))
  return [...inLifecycle, ...custom]
}

/**
 * Приводит выбранный для поднятия наверх статус в соответствие с текущими данными.
 * Если выбранного статуса больше нет — берёт первый доступный.
 *
 * @returns {void}
 */
function normalizeStatusTarget() {
  if (currentSort.column !== 'statusName') return
  const statuses = getStatusOrder()
  if (statuses.length === 0) {
    currentSort.statusTarget = null
    return
  }
  if (!statuses.includes(currentSort.statusTarget)) {
    currentSort.statusTarget = statuses[0]
  }
}

let currentPage = 0
const PAGE_SIZE = 1000
let ordersState = {}
// currentSort: column - текущая колонка, asc - направление (true = по возрастанию),
// statusTarget - статус, который при сортировке по «Статус» поднимается наверх
let currentSort = { column: 'shipmentNum', asc: true, statusTarget: null }
let dateFilter = { from: '', to: '' }
let drpState = { month: new Date().getMonth(), year: new Date().getFullYear() }
let currentController = null
let isWorking = false
let realtimeMode = false // Флаг для realtime добавления строк без перерисовки
let serverCheckTimer = null // Для cleanup таймера
let currentDuplicates = 0 // Счётчик дублей

/**
 * Показывает кастомный диалог подтверждения (модальное окно).
 * Возвращает Promise, который разрешается true (ОК) или false (Отмена/клик вне).
 *
 * @param {string} message - Текст сообщения
 * @param {string} [title='Подтверждение'] - Заголовок модалки
 * @returns {Promise<boolean>} true если пользователь нажал ОК
 */
function showConfirm(message, title = 'Подтверждение') {
  return new Promise((resolve) => {
    const modal = document.getElementById('confirmModal')
    const titleEl = document.getElementById('confirmTitle')
    const msgEl = document.getElementById('confirmMessage')
    const okBtn = document.getElementById('confirmOk')
    const cancelBtn = document.getElementById('confirmCancel')

    titleEl.textContent = title
    msgEl.textContent = message
    cancelBtn.style.display = ''
    modal.classList.add('show')

    const cleanup = (result) => {
      modal.classList.remove('show')
      okBtn.removeEventListener('click', onOk)
      cancelBtn.removeEventListener('click', onCancel)
      modal.removeEventListener('click', onOverlayClick)
      resolve(result)
    }

    const onOk = () => cleanup(true)
    const onCancel = () => cleanup(false)
    const onOverlayClick = (e) => {
      if (e.target === modal) cleanup(false)
    }

    okBtn.addEventListener('click', onOk)
    cancelBtn.addEventListener('click', onCancel)
    modal.addEventListener('click', onOverlayClick)
  })
}

/**
 * Показывает кастомный диалог с сообщением (модальное окно, только ОК).
 * Возвращает Promise, который разрешается после закрытия.
 *
 * @param {string} message - Текст сообщения
 * @param {string} [title='Внимание'] - Заголовок модалки
 * @returns {Promise<void>}
 */
function showAlert(message, title = 'Внимание') {
  return new Promise((resolve) => {
    const modal = document.getElementById('confirmModal')
    const titleEl = document.getElementById('confirmTitle')
    const msgEl = document.getElementById('confirmMessage')
    const okBtn = document.getElementById('confirmOk')
    const cancelBtn = document.getElementById('confirmCancel')

    titleEl.textContent = title
    msgEl.textContent = message
    cancelBtn.style.display = 'none'
    modal.classList.add('show')

    const cleanup = () => {
      modal.classList.remove('show')
      cancelBtn.style.display = ''
      okBtn.removeEventListener('click', onOk)
      modal.removeEventListener('click', onOverlay)
      resolve()
    }

    const onOk = () => cleanup()
    const onOverlay = (e) => {
      if (e.target === modal) cleanup()
    }

    okBtn.addEventListener('click', onOk)
    modal.addEventListener('click', onOverlay)
  })
}

// ===== Секундомер =====
let operationTimer = null
let operationStartTime = null

/**
 * Запускает секундомер операции. Обновляет отображение каждую секунду.
 * Если таймер уже запущен, перезапускает его (сбрасывает).
 *
 * @returns {void}
 */
function startOperationTimer() {
  operationStartTime = Date.now()
  if (operationTimer) clearInterval(operationTimer)
  operationTimer = setInterval(() => {
    const elapsed = Math.floor((Date.now() - operationStartTime) / 1000)
    const mins = Math.floor(elapsed / 60)
    const secs = elapsed % 60
    const str = `${mins}:${secs.toString().padStart(2, '0')}`
    updateTimerDisplay(str)
    const el2 = document.getElementById('operationTimerSupplies')
    if (el2) el2.textContent = str
  }, 1000)
}

/**
 * Останавливает секундомер и возвращает затраченное время в секундах.
 *
 * @returns {number} Затраченное время в секундах (0 если таймер не был запущен)
 */
function stopOperationTimer() {
  if (operationTimer) {
    clearInterval(operationTimer)
    operationTimer = null
  }
  if (operationStartTime) {
    const elapsed = Math.floor((Date.now() - operationStartTime) / 1000)
    operationStartTime = null
    return elapsed
  }
  return 0
}

/**
 * Создаёт helper батчинга тяжёлых UI-обновлений через requestAnimationFrame.
 * Разделяет приём SSE-событий и отрисовку: enqueue() накапливает запрос на
 * обновление, а renderFn выполняется не чаще одного раза за кадр.
 * flushPending() синхронно применяет накопленное (для done/aborted/finally),
 * ожидание кадра при этом не требуется. Внутреннее состояние батчера
 * (scheduled/pending/rafId) сбрасывается ДО вызова renderFn, поэтому исключение
 * в рендере не ломает планировщик; очередь вызывающего (pendingRows) он обязан
 * очищать сам через try/finally.
 *
 * @param {Function} renderFn - Функция обновления UI, вызываемая не чаще кадра
 * @returns {{ enqueue: function(): void, flushPending: function(): void }} Интерфейс батчера
 */
function createBatchedUi(renderFn) {
  const hasRaf =
    typeof requestAnimationFrame === 'function' && typeof cancelAnimationFrame === 'function'
  let scheduled = false
  let pending = false
  let rafId = null

  /** Применяет накопленное обновление и сбрасывает планировщик */
  const applyPending = () => {
    scheduled = false
    rafId = null
    if (!pending) return
    pending = false
    renderFn()
  }

  return {
    /** Ставит в очередь запрос на обновление UI (не раньше следующего кадра) */
    enqueue() {
      pending = true
      if (scheduled) return
      scheduled = true
      rafId = hasRaf ? requestAnimationFrame(applyPending) : setTimeout(applyPending, 16)
    },
    /** Синхронно применяет pending-обновление без ожидания кадра */
    flushPending() {
      if (rafId !== null) {
        if (hasRaf) cancelAnimationFrame(rafId)
        else clearTimeout(rafId)
        rafId = null
      }
      scheduled = false
      if (pending) {
        pending = false
        renderFn()
      }
    }
  }
}

/**
 * Обновляет отображение таймера в DOM-элементе #operationTimer.
 *
 * @param {string} timeStr - Строка времени в формате "М:СС"
 * @returns {void}
 */
function updateTimerDisplay(timeStr) {
  const timerEl = document.getElementById('operationTimer')
  if (timerEl) timerEl.textContent = timeStr
}

/**
 * Форматирует количество секунд в строку "М:СС".
 *
 * @param {number} seconds - Количество секунд
 * @returns {string} Отформатированное время
 */
function getFormattedTime(seconds) {
  const mins = Math.floor(seconds / 60)
  const secs = seconds % 60
  return `${mins}:${secs.toString().padStart(2, '0')}`
}

/**
 * Проверяет, был ли заказ уже обработан (создан платёж/отгрузка/возврат или отменён).
 *
 * @param {string} shipmentNum - Номер заказа
 * @returns {boolean} true если заказ уже обработан
 */
function isOrderProcessed(shipmentNum) {
  const state = ordersState[shipmentNum]
  if (!state || !state.lastAction) return false
  const processedActions = [
    'payment_created',
    'demand_created',
    'return_created',
    'order_cancelled'
  ]
  return processedActions.includes(state.lastAction)
}

// ===== Функции для блока "После действий" =====

/**
 * Отображает результаты массовой операции (создание отгрузок/платежей/возвратов/отмен).
 * Показывает количество созданных, пропущенных и ошибочных операций.
 *
 * @param {{ created: number, skipped: number, errors: number }} results - Результаты операции
 * @param {number} [elapsedTime=0] - Затраченное время в секундах
 * @returns {void}
 */
function showBatchResults(results, elapsedTime = 0) {
  const container = document.getElementById('statsFinalOutput')
  const header = document.getElementById('statsFinalHeader')
  if (!container) return

  // Показываем заголовок
  if (header) header.classList.remove('hidden')

  const { created = 0, skipped = 0, errors = 0 } = results
  const timeStr = getFormattedTime(elapsedTime)

  container.classList.remove('idle')
  container.innerHTML = `
        <div class="terminal-line info">Массовая операция завершена</div>
        <div class="terminal-line success">Создано: ${created}</div>
        <div class="terminal-line warning">Пропущено: ${skipped}</div>
        ${errors > 0 ? `<div class="terminal-line error">Ошибок: ${errors}</div>` : ''}
        <div class="terminal-line time-line">Затрачено: ${timeStr}</div>
        <div class="terminal-status">
            <div class="terminal-status-dot"></div>
            <span>Завершено</span>
        </div>
    `
}

/**
 * Отображает результаты сканирования (поиска заказов).
 * Показывает количество обработанных, найденных и ошибочных запросов.
 *
 * @param {{ processed: number, found: number, errors: number }} results - Результаты сканирования
 * @param {number} [elapsedTime=0] - Затраченное время в секундах
 * @returns {void}
 */
function showScanResults(results, elapsedTime = 0) {
  const container = document.getElementById('statsFinalOutput')
  const header = document.getElementById('statsFinalHeader')
  if (!container) return

  // Показываем заголовок
  if (header) header.classList.remove('hidden')

  const { processed = 0, found = 0, errors = 0 } = results
  const timeStr = getFormattedTime(elapsedTime)

  container.classList.remove('idle')
  container.innerHTML = `
        <div class="terminal-line info">Сканирование завершено</div>
        <div class="terminal-line">Обработано: ${processed}</div>
        <div class="terminal-line success">Найдено: ${found}</div>
        ${errors > 0 ? `<div class="terminal-line error">Ошибок: ${errors}</div>` : ''}
        <div class="terminal-line time-line">Затрачено: ${timeStr}</div>
        <button class="btn btn-xlsx" onclick="exportTableToXLSX()" style="margin-top:8px;width:100%">Сохранить таблицу (XLSX)</button>
        <div class="terminal-status">
            <div class="terminal-status-dot"></div>
            <span>Сканирование завершено</span>
        </div>
    `
}

/**
 * Скрывает или сбрасывает блок "После действий" (statsFinalOutput).
 * Если showTimer=true — показывает "Выполняется..." с таймером и анимацией.
 * Если showTimer=false — показывает "Ожидание массовой операции".
 *
 * @param {boolean} [showTimer=true] - Показывать таймер выполнения
 * @returns {void}
 */
function hideFinalStats(showTimer = true) {
  const container = document.getElementById('statsFinalOutput')
  const header = document.getElementById('statsFinalHeader')
  if (!container) return

  // Показываем заголовок
  if (header) header.classList.remove('hidden')

  container.classList.remove('idle')
  if (showTimer) {
    container.innerHTML = `
            <div class="terminal-line info">Выполняется...</div>
      <div class="terminal-line time-line">Время: <span id="operationTimerSupplies">0:00</span></div>
            <div class="terminal-status">
                <div class="terminal-status-dot pulse"></div>
                <span>Обработка</span>
            </div>
        `
  } else {
    container.classList.add('idle')
    container.innerHTML = `
            <div class="terminal-message">Ожидание массовой операции</div>
        `
    if (header) header.classList.add('hidden')
  }
}

/**
 * Загружает токен МойСклад из localStorage.
 * Пробует новый ключ 'ms_token', затем старый 'moyskladToken'.
 *
 * @returns {string} Токен авторизации или пустая строка
 */
function loadToken() {
  // Try new key first, then fallback to old key
  return localStorage.getItem('ms_token') || localStorage.getItem('moyskladToken') || ''
}

/**
 * Сохраняет токен МойСклад из поля #tokenInput в localStorage.
 * Сохраняется в оба ключа: 'ms_token' (новый) и 'moyskladToken' (старый для совместимости).
 *
 * @returns {string} Сохранённый токен или текущий из loadToken()
 */
function saveToken() {
  // This function is kept for compatibility, but token is now saved via modal
  const tokenInput = document.getElementById('tokenInput')
  if (tokenInput) {
    const token = tokenInput.value.trim()
    localStorage.setItem('ms_token', token)
    localStorage.setItem('moyskladToken', token) // Keep old key for compatibility
    showStatus('Токен сохранён')
    return token
  }
  return loadToken()
}

/**
 * Загружает состояние заказов (ordersState) с сервера через GET /api/orders-state.
 * Обновляет глобальную переменную ordersState.
 *
 * @async
 * @returns {Promise<void>}
 */
async function loadOrdersState() {
  try {
    const response = await fetch('/api/orders-state')
    ordersState = await response.json()
  } catch (e) {
    console.error('Error loading orders state:', e)
  }
}

/**
 * Сохраняет действие над заказом (платёж/отгрузка/возврат/отмена) на сервер.
 * POST /api/orders-state с информацией о выполненном действии.
 *
 * @async
 * @param {string} shipmentNum - Номер заказа
 * @param {string} action - Тип действия (payment_created, demand_created, etc.)
 * @param {string} result - Результат (имя документа или ошибка)
 * @param {Object} [extraData={}] - Дополнительные данные (returnSum, cancelledSum)
 * @returns {Promise<boolean>} true если сервер подтвердил сохранение
 */
async function saveOrderAction(shipmentNum, action, result, extraData = {}) {
  try {
    const response = await fetch('/api/orders-state', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ shipmentNum, action, result, ...extraData })
    })
    if (!response.ok) return false
    return (await response.json()).success === true
  } catch (e) {
    console.error('Error saving order action:', e)
    return false
  }
}

/**
 * Сохраняет текущие данные сканирования на сервер (заменяет предыдущее).
 * Убирает тяжёлые поля (orderFull, demand) перед отправкой.
 *
 * @async
 * @returns {Promise<void>}
 */
async function saveScanState() {
  if (!ordersData || ordersData.length === 0) {
    showStatus('Нет данных для сохранения')
    return
  }
  try {
    // Убираем тяжёлые поля перед отправкой
    const lightOrders = ordersData.map((order) => {
      const { orderFull, demand, ...light } = order
      return light
    })
    const response = await fetch('/api/orders-state', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ orders: lightOrders })
    })
    if (!response.ok) {
      throw new Error('HTTP ' + response.status)
    }
    const contentType = response.headers.get('content-type')
    if (!contentType || !contentType.includes('application/json')) {
      const text = await response.text()
      throw new Error('Не JSON: ' + text.slice(0, 50))
    }
    const result = await response.json()
    showStatus('Сохранено: ' + (result.count || 0) + ' заказов')
  } catch (e) {
    showStatus('Ошибка сохранения: ' + e.message)
  }
}

/**
 * Сохраняет данные сканирования без уведомлений (тихо).
 * Не показывает статус, не выбрасывает ошибки.
 *
 * @async
 * @returns {Promise<void>}
 */
async function saveScanStateSilent() {
  if (!ordersData || ordersData.length === 0) return
  try {
    // Убираем тяжёлые поля перед отправкой
    const lightOrders = ordersData.map((order) => {
      const { orderFull, demand, ...light } = order
      return light
    })
    await fetch('/api/orders-state', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ orders: lightOrders })
    })
  } catch (e) {
    // silence
  }
}

/**
 * Парсит номера из текстового поля ввода (#numbersInput).
 * Разбивает по строкам, обрезает пробелы, удаляет пустые, уникализирует.
 *
 * @returns {string[]} Массив уникальных номеров заказов
 */
function parseNumbers() {
  const text = document.getElementById('numbersInput').value
  return [
    ...new Set(
      text
        .split('\n')
        .map((l) => l.trim())
        .filter((l) => l)
    )
  ]
}

/**
 * Загружает сохранённые заказы из состояния сервера (ordersState)
 * и преобразует их в формат ordersData с вычисляемыми полями (canPayment, canDemand и т.д.).
 *
 * @async
 * @returns {Promise<Array<Object>>} Массив объектов заказов
 */
async function loadSavedOrders() {
  await loadOrdersState()
  if (Object.keys(ordersState).length === 0) {
    showStatus('Нет сохранённых данных')
    return []
  }
  showStatus('Загружено: ' + Object.keys(ordersState).length + ' заказов')

  const savedOrders = []
  for (const [shipmentNum, state] of Object.entries(ordersState)) {
    savedOrders.push({
      ...state,
      shipmentNum,
      enabled: true,
      canPayment: state.hasDemand && !state.hasPayment && !state.isCancelled && (!state.hasReturn || (state.returnSum && state.returnSum < state.sum)) && !state.returnType,
      canDemand: !state.hasDemand && !state.isCancelled,
      canReturn: state.hasDemand && !state.hasReturn && !state.isCancelled,
      canCancel: !state.hasDemand && !state.isCancelled,
      orderPositions: state.orderPositions || [],
      demandPositions: state.demandPositions || []
    })
  }
  return savedOrders
}

/**
 * Загружает сохранённые заказы и перерисовывает таблицу, статистику и тоталы.
 *
 * @returns {void}
 */
function loadSavedOrdersAndRender() {
  currentPage = 0
  loadSavedOrders().then(function (orders) {
    ordersData = orders
    renderTable()
    updateTotals()
    renderCurrentStats()
    saveLastActionStats()
  })
}

/**
 * Сортирует таблицу по указанной колонке.
 * Для колонки 'statusName' — циклическая сортировка по жизненному циклу статуса.
 * Для остальных колонок — стандартная asc/desc.
 *
 * @param {string} column - Имя колонки (shipmentNum, orderName, sum, statusName, и т.д.)
 * @returns {void}
 */
function sortTable(column) {
  if (column === 'statusName') {
    // Циклический перебор ВСЕХ присутствующих статусов (включая кастомные).
    // Выбор хранится по имени статуса, а не по индексу — поэтому он не «съезжает»,
    // когда данные меняются после обновления строк.
    const statuses = getStatusOrder()
    if (statuses.length === 0) return

    const currentIndex = statuses.indexOf(currentSort.statusTarget)
    if (currentSort.column === 'statusName' && currentIndex !== -1) {
      currentSort.statusTarget = statuses[(currentIndex + 1) % statuses.length]
    } else {
      currentSort.statusTarget = statuses[0]
    }
    currentSort.column = 'statusName'
    currentSort.asc = true
  } else {
    // Для остальных колонок — стандартная логика asc/desc
    if (currentSort.column === column) {
      currentSort.asc = !currentSort.asc
    } else {
      currentSort.column = column
      currentSort.asc = true
    }
  }
  renderTable()
  updateSortIndicators()
}

/**
 * Обновляет визуальные индикаторы сортировки на заголовках таблицы (↑ ↓ цикл).
 * Для колонки статуса показывает текущий выбранный статус.
 *
 * @returns {void}
 */
function updateSortIndicators() {
  document.querySelectorAll('th').forEach((th) => {
    th.classList.remove('asc', 'desc', 'cycle')
    th.removeAttribute('data-cycle-status')
  })
  const th = document.querySelector(`th[onclick="sortTable('${currentSort.column}')"]`)
  if (!th) return

  if (currentSort.column === 'statusName') {
    normalizeStatusTarget()
    th.classList.add('cycle')
    th.setAttribute('data-cycle-status', currentSort.statusTarget || '')
  } else {
    th.classList.add(currentSort.asc ? 'asc' : 'desc')
  }
}

/**
 * Возвращает отсортированную копию массива заказов согласно currentSort.
 * Поддерживает сортировку по статусу (жизненный цикл), булевым полям, числам и строкам.
 *
 * @param {Array<Object>} [data=ordersData] - Массив заказов для сортировки
 * @returns {Array<Object>} Отсортированный массив
 */
function getSortedOrders(data = ordersData) {
  const col = currentSort.column
  const asc = currentSort.asc

  // Для статуса строим карту рангов один раз на всю сортировку
  let statusRank = null
  if (col === 'statusName') {
    statusRank = new Map()
    getStatusOrder().forEach((status, i) => statusRank.set(status, i))
    // Выбранный статус — всегда первый
    if (currentSort.statusTarget) statusRank.set(currentSort.statusTarget, -1)
  }

  return [...data].sort((a, b) => {
    let va, vb

    if (col === 'statusName') {
      // Выбранный статус — наверх, остальные — в порядке getStatusOrder()
      // (жизненный цикл + кастомные). Побочных «всегда в конце» нет:
      // любой присутствующий статус можно поднять наверх циклом.
      const nameA = a[col] || ''
      const nameB = b[col] || ''
      const rankA = statusRank.has(nameA) ? statusRank.get(nameA) : Number.MAX_SAFE_INTEGER
      const rankB = statusRank.has(nameB) ? statusRank.get(nameB) : Number.MAX_SAFE_INTEGER
      if (rankA !== rankB) return rankA - rankB
      return String(a.shipmentNum || '').localeCompare(String(b.shipmentNum || ''), 'ru', { numeric: true })
    } else if (
      col === 'hasDemand' ||
      col === 'hasPayment' ||
      col === 'hasReturn' ||
      col === 'isCancelled'
    ) {
      // Сортировка по булевым полям: false < true
      va = a[col] ? 1 : 0
      vb = b[col] ? 1 : 0
    } else if (col === 'sum' || col === 'paid' || col === 'returnSum') {
      va = Number(a[col]) || 0
      vb = Number(b[col]) || 0
    } else if (col === 'orderMoment') {
      // ISO 8601 сортируется лексикографически — null/пустые в конец
      va = a[col] || ''
      vb = b[col] || ''
    } else {
      va = String(a[col] || '').toLowerCase()
      vb = String(b[col] || '').toLowerCase()
    }

    if (va < vb) return asc ? -1 : 1
    if (va > vb) return asc ? 1 : -1
    return 0
  })
}

/**
 * Переключает чекбоксы всех видимых (прошедших фильтр) строк таблицы.
 *
 * @param {boolean} checked - Новое состояние чекбокса
 * @returns {void}
 */
function toggleAll(checked) {
  const filtered = getFilteredData()
  const filteredSet = new Set(filtered.map(o => o.shipmentNum))
  ordersData.forEach((o) => {
    if (filteredSet.has(o.shipmentNum)) o.enabled = checked
  })
  renderTable()
  updateTotals()
  renderCurrentStats()
}

/**
 * Переключает состояние enabled у заказа по индексу.
 * Добавляет CSS-анимацию bounce на чекбокс.
 *
 * @param {number} index - Индекс заказа в ordersData
 * @param {HTMLElement} el - DOM-элемент чекбокса
 * @returns {void}
 */
function toggleEnabled(index, el) {
  ordersData[index].enabled = !ordersData[index].enabled
  if (el && el.checked) {
    el.classList.add('checkbox-bounce')
    setTimeout(() => el.classList.remove('checkbox-bounce'), 350)
  }
  updateTotals(true)
  renderCurrentStats()
}

/**
 * Основная функция сканирования заказов по введённым номерам.
 * Читает номера из #numbersInput, проверяет дубли, подключается к SSE-потоку
 * /api/unified-search/stream и отображает результаты в realtime.
 * Поддерживает прерывание через abortCheck().
 *
 * @async
 * @returns {Promise<void>}
 */
async function checkNumbers() {
  const text = document.getElementById('numbersInput').value

  // Подсчёт дублей (до уникализации)
  const lines = text
    .split('\n')
    .map((l) => l.trim())
    .map((l) => l.replace(/[\p{Z}\p{C}]+/gu, '').trim()) // дополнительная очистка от невидимых символов
    .filter((l) => l)
  currentDuplicates = lines.length - new Set(lines).size

  const numbers = [...new Set(lines)]

  if (numbers.length === 0) {
    showStatus('Введите номера')
    return
  }

  await loadOrdersState()

  const checkBtn = document.querySelector('.btn-ms')
  const abortBtn = document.getElementById('abortBtn')
  if (checkBtn) checkBtn.style.display = 'none'
  abortBtn.style.display = 'flex'
  isWorking = true
  showProgress(true)

  // Сбрасываем блок "После действий" и запускаем секундомер
  hideFinalStats(true)
  startOperationTimer()

  // Добавляем анимацию сканирования
  document.querySelector('.stats-final').classList.add('scanning')

  // Очищаем таблицу перед добавлением
  const tbody = document.getElementById('tableBody')
  tbody.innerHTML = ''
  currentPage = 0
  ordersData = []

  // Сбрасываем статистику перед новым сканированием (чтобы показать 0)
  currentDuplicates = 0
  renderCurrentStats() // Показать 0 сразу

  // Включаем realtime режим
  realtimeMode = true

  // Таймаут на случай зависания fetch (iOS + самоподписанный HTTPS)
  let fetchTimeout = null
  window.__fetchTimeout = false

  // ── Состояние SSE-цикла, доступное в finally ──
  // Приём событий отделён от отрисовки: тяжёлые DOM-операции идут через
  // rAF-батчинг (scanUi), watchdog сигнализирует о тишине сервера,
  // doneReceived фиксирует штатное завершение потока терминальным событием,
  // catchReported — что catch уже показал финальный статус (не перезаписывать).
  let scanUi = null
  let sseWatchdog = null
  let doneReceived = false
  let catchReported = false

  try {
    // Создаём AbortController и AbortId для сервера
    currentController = new AbortController()
    const abortId = Math.random().toString(36).substring(2, 15)
    window.__currentAbortId = abortId // Сохраняем для abortCheck()

    // Передаём список в JSON, чтобы длинные отчёты не упирались в лимит длины URL.
    const msToken = loadToken() || ''
    const wbToken = localStorage.getItem('wb_token') || ''
    const ozonClientId = localStorage.getItem('ozon_client_id') || ''
    const ozonApiKey = localStorage.getItem('ozon_api_key') || ''
    const url = '/api/unified-search/stream'

    // Таймаут 10с — если сервер не ответил, прерываем
    fetchTimeout = setTimeout(() => {
      window.__fetchTimeout = true
      if (currentController) currentController.abort()
    }, 10000)

    const response = await fetch(url, {
      method: 'POST',
      signal: currentController.signal,
      headers: {
        'Content-Type': 'application/json',
        'x-api-token': msToken,
        'x-wb-token': wbToken,
        'x-ozon-client-id': ozonClientId,
        'x-ozon-api-key': ozonApiKey
      },
      body: JSON.stringify({ numbers, abortId })
    })
    clearTimeout(fetchTimeout)
    fetchTimeout = null

    if (!response.ok) {
      const errData = await response.json()
      hideProgress(false, errData.error || 'Ошибка')
      document.querySelector('.stats-final')?.classList.remove('scanning')
      return
    }

    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''

    // Очередь pending-строк + последний index прогресса: отрисовка не чаще кадра
    let pendingRows = []
    let lastProgress = null
    scanUi = createBatchedUi(() => {
      try {
        if (lastProgress) {
          document.getElementById('statusText').textContent =
            `Загружено ${lastProgress.index}/${lastProgress.total}`
        }
        for (const row of pendingRows) appendOrderRow(row)
        updateTotals()
        renderCurrentStats(true)
      } finally {
        // Очередь очищается даже при исключении в рендере — иначе
        // строки задублируются на следующем кадре/flush
        pendingRows = []
      }
    })

    // Watchdog: нет событий >30 с при активной работе — явный сигнал вместо тихого зависания.
    // Компромисс: lastEventAt сбрасывается на ЛЮБОМ чанке, включая heartbeat-комментарии
    // сервера (`: ping`). Поэтому сигнал ловит гибель соединения/остановку потока,
    // но не «зависший» серверный цикл: пока event loop жив, ping'и идут и watchdog молчит.
    let lastEventAt = Date.now()
    let stallNotified = false
    sseWatchdog = setInterval(() => {
      if (Date.now() - lastEventAt > 30000) {
        if (!stallNotified) {
          showStatus('Сервер не отвечает…')
          stallNotified = true
        }
      } else {
        stallNotified = false
      }
    }, 5000)

    while (true) {
      const { done, value } = await reader.read()
      if (done) break

      // Каждый чанк — признак живости сервера: сбрасываем watchdog
      lastEventAt = Date.now()
      stallNotified = false

      buffer += decoder.decode(value, { stream: true })

      // Разбиваем на события (data: {...}\n\n)
      const lines = buffer.split('\n')
      buffer = lines.pop() || '' // Оставляем последнюю неполную строку

      for (const line of lines) {
        if (line.startsWith('data: ')) {
          try {
            const data = JSON.parse(line.slice(6))

            if (data.type === 'progress') {
              // Пропускаем прогресс-события без данных заказа
              // (первое событие — 'Поиск...' без поля order)
              if (!data.order) continue

              // Промежуточный результат: приём в данные — сразу, без ожидания кадра
              const order = data.order

              const orderData = {
                ...order,
                enabled: true
              }

              ordersData.push(orderData)

              // Статус, строки таблицы и статистика — батчем через rAF (не чаще кадра).
              // Счётчик обновляется по последнему index из pending-очереди.
              pendingRows.push(orderData)
              lastProgress = { index: data.index, total: data.total }
              scanUi.enqueue()

              // Небольшая задержка для визуализации (30ms) — закомментировано для скорости
              // await new Promise(r => setTimeout(r, 30))
            } else if (data.type === 'done') {
              // Завершено
              doneReceived = true

              // Принудительно применяем pending-отрисовку до финальной логики
              scanUi.flushPending()

              console.log('SSE done, total:', data.orders?.length)

              // Останавливаем секундомер
              const elapsed = stopOperationTimer()

              // Отключаем realtime режим для обновления статистики
              realtimeMode = false

              updateTotals()
              renderCurrentStats()
              saveLastActionStats()
              hideProgress(true, 'Готово: ' + ordersData.length)

              // Если был запущен режим сравнения с отчётом Ozon — выполняем сравнение
              if (window._pendingComparison && window._reportMap) {
                const comparisonResult = compareWithReport(window._reportMap)
                window._lastComparisonResult = comparisonResult
                renderComparisonPanel(comparisonResult)
                window._pendingComparison = false

                // Сохраняем снапшот для последующего сравнения после массовых действий
                window._comparisonBaseline = JSON.parse(JSON.stringify(ordersData))
                window._comparisonBaselineStats = {
                  totalD: comparisonResult.summary.totalD,
                  totalJPos: comparisonResult.summary.totalJPos,
                  totalDiff: comparisonResult.summary.totalDiff
                }
                window._comparisonDiffLog = []
              }

              // Сохраняем автоматически после сканирования
              if (ordersData.length > 0) {
                saveScanStateSilent()
              }

              // Не найденные при сканировании перепроверяем сразу после завершения:
              // заказ мог появиться в МС позже или не совпасть по номеру с первого раза.
              const retry = await refreshNotFoundOrders({ silent: true })
              if (retry.updated > 0) saveScanStateSilent()
              if (retry.total > 0) {
                showStatus(
                  `Готово: ${ordersData.length} · не найденные: обновлено ${retry.updated} из ${retry.total}`
                )
              }

              // Показываем результаты сканирования в блоке "После действий"
              const totalNumbers = numbers.length
              const errors = data.errors || 0
              showScanResults(
                {
                  processed: totalNumbers,
                  found: ordersData.length,
                  errors: errors
                },
                elapsed
              )

              // Убираем анимацию сканирования
              document.querySelector('.stats-final').classList.remove('scanning')
            } else if (data.type === 'aborted') {
              // Прервано пользователем
              doneReceived = true

              // Принудительно применяем pending-отрисовку до финальной логики
              scanUi.flushPending()

              console.log('SSE aborted, processed:', data.processed)

              // Останавливаем секундомер
              const elapsed = stopOperationTimer()

              realtimeMode = false
              updateTotals()
              renderCurrentStats()
              hideProgress(false, 'Прервано. Обработано: ' + data.processed)
              showScanResults(
                {
                  processed: data.processed,
                  found: ordersData.length,
                  errors: 0
                },
                elapsed
              )

              // Убираем анимацию сканирования
              document.querySelector('.stats-final').classList.remove('scanning')
            } else if (data.type === 'error') {
              doneReceived = true
              scanUi.flushPending()
              hideProgress(false, data.error)
              document.querySelector('.stats-final')?.classList.remove('scanning')
              return
            }
          } catch (e) {
            console.error('SSE parse error:', e)
          }
        }
      }
    }
  } catch (e) {
    clearTimeout(fetchTimeout)
    // catch уже отчитался финальным статусом — recovery в finally не должен его перезаписывать
    catchReported = true
    if (e.name === 'AbortError') {
      hideProgress(false, window.__fetchTimeout ? 'Таймаут: сервер не отвечает (30с)' : 'Прервано')
      stopOperationTimer()
    } else {
      hideProgress(false, 'Ошибка: ' + e.message)
      stopOperationTimer()
    }
  } finally {
    clearTimeout(fetchTimeout)
    stopOperationTimer()

    // Останавливаем watchdog и гарантированно применяем pending-отрисовку
    if (sseWatchdog) {
      clearInterval(sseWatchdog)
      sseWatchdog = null
    }
    if (scanUi) scanUi.flushPending()

    // Отключаем realtime режим
    realtimeMode = false
    renderTable()

    // Поток оборвался без терминального события (done/aborted/error):
    // промежуточные результаты не должны теряться — сохраняем и сигнализируем.
    // Если catch уже показал финальный статус ('Прервано'/'Таймаут…'/'Ошибка…'),
    // его сообщение не перезаписываем, но сохранение и рендер выполняем.
    if (!doneReceived && ordersData.length > 0) {
      saveScanStateSilent()
      if (!catchReported) {
        hideProgress(false, `Прервано на ${ordersData.length}/${numbers.length}`)
      }
    }

    if (checkBtn) checkBtn.style.display = 'inline-flex'
    abortBtn.style.display = 'none'
    isWorking = false

    // Очищаем abortId
    window.__currentAbortId = null

    // Убираем анимацию сканирования (гарантированно)
    document.querySelector('.stats-final')?.classList.remove('scanning')
  }
}

/**
 * Форматирует число как сумму в рублях (с пробелами-разделителями).
 * Если n пустое или 0 — возвращает прочерк.
 *
 * @param {number|string} n - Число для форматирования
 * @returns {string} Отформатированная строка "1 234 ₽" или "-"
 */
function fmtSum(n) {
  return (n && Number(n) > 0 ? Number(n).toLocaleString() + ' ₽' : '-')
}

/**
 * Добавляет строку в таблицу для заказа (используется для возвратов WB/Ozon).
 * Создаёт и вставляет DOM-элемент tr в #tableBody.
 *
 * @param {Object} order - Данные заказа для отображения
 * @returns {void}
 */
function appendTableRow(order) {
  const tbody = document.getElementById('tableBody')
  const tr = document.createElement('tr')
  const isReturn = order.status === 'return' || order.hasReturn

  let cssClass = 'status-other'
  let displayText = order.statusName || '-'
  if (isReturn) {
    cssClass = 'status-return'
  } else if (order.status === 'sale') {
    cssClass = 'status-shipped'
    displayText = 'Продажа'
  }

  const returnDisplay = order.returnSum
    ? `<span class="payment-sum">${fmtSum(order.returnSum)}</span>`
    : (isReturn ? `<span class="payment-sum">${fmtSum(order.sum || 0)}</span>` : '<span class="status-no">—</span>')

  tr.innerHTML = `
     <td>${esc(order.shipmentNum || '')}</td>
     <td>${esc(order.orderName || '-')}</td>
     <td>${fmtSum(order.sum || 0)}</td>
     <td><span class="status-no">—</span></td>
     <td><span class="status-no">—</span></td>
     <td>${returnDisplay}</td>
     <td><span class="${cssClass}">${esc(displayText)}</span></td>
   `
  // Добавляем класс строки для возвратов
  if (isReturn) tr.classList.add('row-return')
  tbody.appendChild(tr)
}

/**
 * Поиск возврата Wildberries по коду стикера.
 * Цепочка: sticker → WB supplier/sales → srid → orderId → checkNumbers(orderId).
 * Использует SSE-поток /api/wb-return/stream.
 *
 * @async
 * @returns {Promise<void>}
 */
async function wbReturnSearch() {
  const text = document.getElementById('numbersInput').value

  const lines = text
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l)
  currentDuplicates = lines.length - new Set(lines).size

  const numbers = [...new Set(lines)]

  if (numbers.length === 0) {
    showStatus('Введите коды стикеров')
    return
  }

  const wbToken = localStorage.getItem('wb_token')
  if (!wbToken) {
    showStatus('Ошибка: WB токен не найден. Нажмите "Токены" в шапке.')
    return
  }

  const msToken = loadToken()
  if (!msToken) {
    showStatus('Ошибка: Токен МС не найден.')
    return
  }

  await loadOrdersState()

  const wbBtn = document.querySelector('.btn-wb')
  const abortBtn = document.getElementById('abortBtn')
  if (wbBtn) wbBtn.style.display = 'none'
  abortBtn.style.display = 'flex'
  isWorking = true
  showProgress(true)

  hideFinalStats(true)
  startOperationTimer()

  document.querySelector('.stats-final').classList.add('scanning')

  const tbody = document.getElementById('tableBody')
  tbody.innerHTML = ''
  currentPage = 0
  ordersData = []

  currentDuplicates = 0
  renderCurrentStats()
  realtimeMode = true

  try {
    currentController = new AbortController()
    const abortId = Math.random().toString(36).substring(2, 15)
    window.__currentAbortId = abortId

    const numbersParam = encodeURIComponent(numbers.join(','))
    const url = `/api/wb-return/stream?numbers=${numbersParam}&abortId=${abortId}`

    const response = await fetch(url, {
      signal: currentController.signal,
      headers: {
        'x-wb-token': wbToken,
        'x-api-token': msToken
      }
    })

    if (!response.ok) {
      const errData = await response.json()
      hideProgress(false, errData.error || 'Ошибка')
      document.querySelector('.stats-final')?.classList.remove('scanning')
      return
    }

    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''

    while (true) {
      const { done, value } = await reader.read()
      if (done) break

      buffer += decoder.decode(value, { stream: true })

      const lines = buffer.split('\n')
      buffer = lines.pop() || ''

      for (const line of lines) {
        if (line.startsWith('data: ')) {
          try {
            const data = JSON.parse(line.slice(6))

            if (data.type === 'progress') {
              // WB rate limit (onWait) — обновляем статус, строку не добавляем
              document.getElementById('statusText').textContent =
                `⏳ ${data.order?.orderName || 'Ожидание...'}`
            } else if (data.type === 'search-ms') {
              document.getElementById('statusText').textContent =
                `⟳ Поиск в МС: ${data.msg || ''}`
            } else if (data.type === 'result') {
              const orderData = { ...data.order, enabled: true }
              ordersData.push(orderData)

              document.getElementById('statusText').textContent =
                `Загружено ${data.processed || ordersData.length}/${data.total || numbers.length}`

              appendOrderRow(orderData)
              updateTotals()
              renderCurrentStats(true)
            } else if (data.type === 'done') {
              const elapsed = stopOperationTimer()
              realtimeMode = false
              updateTotals()
              renderCurrentStats()
              saveLastActionStats()
              hideProgress(true, 'Готово: ' + ordersData.length)
              document.querySelector('.stats-final').classList.remove('scanning')
            } else if (data.type === 'aborted') {
              const elapsed = stopOperationTimer()
              realtimeMode = false
              updateTotals()
              renderCurrentStats()
              hideProgress(false, 'Прервано. Обработано: ' + data.processed)
              document.querySelector('.stats-final').classList.remove('scanning')
            } else if (data.type === 'error') {
              hideProgress(false, data.error)
              document.querySelector('.stats-final')?.classList.remove('scanning')
              return
            }
          } catch (e) {
            console.error('WB-Return SSE parse error:', e)
          }
        }
      }
    }
  } catch (e) {
    if (e.name === 'AbortError') {
      hideProgress(false, 'Прервано')
      stopOperationTimer()
    } else {
      hideProgress(false, 'Ошибка: ' + e.message)
      stopOperationTimer()
    }
  } finally {
    realtimeMode = false
    renderTable()

    if (wbBtn) wbBtn.style.display = 'inline-flex'
    abortBtn.style.display = 'none'
    isWorking = false
    window.__currentAbortId = null
    document.querySelector('.stats-final')?.classList.remove('scanning')
  }
}

/**
 * Поиск возврата Ozon по коду возврата (id или barcode).
 * Цепочка: код возврата → кэш Ozon returns → posting_number → заказ в МС.
 * Использует SSE-поток /api/ozon-return/stream.
 *
 * @async
 * @returns {Promise<void>}
 */
async function ozonReturnSearch() {
  const text = document.getElementById('numbersInput').value

  const lines = text
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l)
  currentDuplicates = lines.length - new Set(lines).size

  const numbers = [...new Set(lines)]

  if (numbers.length === 0) {
    showStatus('Введите коды возвратов Ozon')
    return
  }

  const ozonClientId = localStorage.getItem('ozon_client_id')
  const ozonApiKey = localStorage.getItem('ozon_api_key')

  if (!ozonClientId || !ozonApiKey) {
    showStatus('Ошибка: ключи Ozon не найдены. Нажмите "Токены" в шапке.')
    return
  }

  const msToken = loadToken()
  if (!msToken) {
    showStatus('Ошибка: Токен МС не найден.')
    return
  }

  await loadOrdersState()

  const ozonBtn = document.querySelector('.btn-ozon')
  const abortBtn = document.getElementById('abortBtn')
  if (ozonBtn) ozonBtn.style.display = 'none'
  abortBtn.style.display = 'flex'
  isWorking = true
  showProgress(true)

  hideFinalStats(true)
  startOperationTimer()

  document.querySelector('.stats-final')?.classList.add('scanning')

  const tbody = document.getElementById('tableBody')
  tbody.innerHTML = ''
  currentPage = 0
  ordersData = []

  currentDuplicates = 0
  renderCurrentStats()
  realtimeMode = true

  try {
    currentController = new AbortController()
    const abortId = Math.random().toString(36).substring(2, 15)
    window.__currentAbortId = abortId

    const numbersParam = encodeURIComponent(numbers.join(','))
    const url = `/api/ozon-return/stream?numbers=${numbersParam}&abortId=${abortId}`

    const response = await fetch(url, {
      signal: currentController.signal,
      headers: {
        'x-ozon-client-id': ozonClientId,
        'x-ozon-api-key': ozonApiKey,
        'x-api-token': msToken
      }
    })

    if (!response.ok) {
      const errData = await response.json().catch(() => ({}))
      hideProgress(false, errData.error || `Ошибка: ${response.status}`)
      document.querySelector('.stats-final')?.classList.remove('scanning')
      return
    }

    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''

    while (true) {
      const { done, value } = await reader.read()
      if (done) break

      buffer += decoder.decode(value, { stream: true })
      const lines = buffer.split('\n')
      buffer = lines.pop() || ''

      for (const line of lines) {
        if (!line.startsWith('data: ')) continue
        try {
          const data = JSON.parse(line.slice(6))

          if (data.type === 'search-ms') {
            document.getElementById('statusText').textContent =
              `⟳ Поиск в МС: ${data.msg || ''}`
          } else if (data.type === 'result') {
            const orderData = { ...data.order, enabled: true }
            ordersData.push(orderData)
            appendOrderRow(orderData)
            updateTotals()
            renderCurrentStats(true)
            } else if (data.type === 'done') {
              const elapsed = stopOperationTimer()
            realtimeMode = false
            updateTotals()
            renderCurrentStats()
            saveLastActionStats()
            hideProgress(true, 'Готово: ' + ordersData.length)
            document.querySelector('.stats-final')?.classList.remove('scanning')
          } else if (data.type === 'aborted') {
            const elapsed = stopOperationTimer()
            realtimeMode = false
            updateTotals()
            renderCurrentStats()
            hideProgress(false, 'Прервано. Обработано: ' + (data.processed || 0))
            document.querySelector('.stats-final')?.classList.remove('scanning')
          } else if (data.type === 'error') {
            hideProgress(false, data.error || 'Ошибка')
            document.querySelector('.stats-final')?.classList.remove('scanning')
            return
          }
        } catch (e) {
          console.error('[Ozon Search] SSE parse error:', e)
        }
      }
    }
  } catch (e) {
    if (e.name === 'AbortError') {
      hideProgress(false, 'Прервано')
      stopOperationTimer()
    } else {
      hideProgress(false, 'Ошибка: ' + e.message)
      stopOperationTimer()
    }
  } finally {
    realtimeMode = false
    renderTable()

    if (ozonBtn) ozonBtn.style.display = 'inline-flex'
    abortBtn.style.display = 'none'
    isWorking = false
    window.__currentAbortId = null
    document.querySelector('.stats-final')?.classList.remove('scanning')
  }
}

/**
 * Прерывает текущую операцию поиска/сканирования.
 * Проверяет _unifiedAbort (новый механизм) и currentController (старый).
 * Уведомляет сервер через POST /api/abort.
 *
 * @returns {void}
 */
function abortCheck() {
  // Check if unified search is active first
  if (window._unifiedAbort) {
    window._unifiedAbort()
    return
  }

  // Supplies scan abort
  if (suppliesController) {
    suppliesController.abort()
    const abortId = window.__currentAbortId
    if (abortId) {
      fetch('/api/abort', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ abortId })
      }).catch(() => {})
    }
    return
  }

  // Legacy abort for currentController-based searches
  if (currentController) {
    currentController.abort()
    const abortId = window.__currentAbortId
    if (abortId) {
      fetch('/api/abort', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ abortId })
      }).catch(() => {})
    }
  }
}

/**
 * Формирует HTML-строку с кнопками действий для строки заказа.
 * Кнопки: отгрузка, платёж (в т.ч. частичный), возврат, отмена.
 * Состояние disabled определяется на основе свойств заказа.
 *
 * @param {Object} order - Данные заказа
 * @param {number} index - Индекс заказа в ordersData
 * @returns {string} HTML-строка с кнопками
 */
function getRowActions(order, index) {
  // Use properties directly from order (comes from server, verified in Moysklad)
  const hasD = order.hasDemand
  const hasPayment = order.hasPayment
  const hasMSReturn = order.hasReturn
  const hasMarketplaceReturn = !!(order.returnType)
  const hasReturn = hasMSReturn || hasMarketplaceReturn // для платежа — любой возврат блокирует
  const isCancelled = order.isCancelled

  let btns = '<div class="action-grid">'

  // Demand - создать отгрузку (если её нет и заказ не отменён)
  btns += `<button class="btn btn-demand action-btn" onclick="createDemandByNum('${order.shipmentNum}')" title="${hasD ? 'Отгрузка есть' : 'Создать отгрузку'}" ${hasD || isCancelled ? 'disabled' : ''}>📦</button>`

  // Payment - создать платёж
  // Если есть частичный возврат (returnSum < sum) → предлагаем частичный платёж
  let paymentBtn
  const returnSum = Number(order.returnSum)
  const sum = Number(order.sum)
  const partialPaymentTarget = sum - returnSum
  if (hasMSReturn && returnSum > 0 && returnSum < sum) {
    const partialPaymentComplete = hasPayment ||
      Number(order.paid ?? 0) >= partialPaymentTarget - 0.01
    const disabled = partialPaymentComplete || isCancelled || !hasD
    const partialPaymentTitle = partialPaymentComplete
      ? 'Частичный платёж уже внесён'
      : 'Создать платёж (частичный, без возврата)'
    paymentBtn =
      `<button class="btn btn-payment action-btn" onclick="createPartialPaymentByNum('${order.shipmentNum}')" ` +
      `title="${partialPaymentTitle}" ${disabled ? 'disabled' : ''}>💰</button>`
  } else {
    paymentBtn = `<button class="btn btn-payment action-btn" onclick="createPaymentByNum('${order.shipmentNum}')" title="${hasPayment ? 'Оплачено' : 'Создать платёж'}" ${hasPayment || isCancelled || !hasD || hasReturn ? 'disabled' : ''}>💰</button>`
  }
  btns += paymentBtn

  // Return - возврат (если есть отгрузка, возврат не создан, заказ не отменён)
  // Для маркетплейс-возвратов (returnType установлен) кнопка остаётся доступной,
  // чтобы можно было создать возврат в МС
  btns += `<button class="btn btn-return action-btn" onclick="createReturnByNum('${order.shipmentNum}')" title="${hasMSReturn ? 'Возврат есть' : 'Создать возврат'}" ${hasMSReturn || isCancelled || !hasD ? 'disabled' : ''}>↩</button>`

  // Cancel - отмена (только если нет отгрузки и не отменён)
  const canCancel = !hasD && !isCancelled
  btns += `<button class="btn btn-cancel action-btn" onclick="cancelOrderByNum('${order.shipmentNum}')" title="Отменить заказ" ${canCancel ? '' : 'disabled'}>✗</button>`

  btns += '</div>'
  return btns
}

/**
 * Форматирует ISO-дату в строку "ДД.ММ.ГГГГ<br>ЧЧ:ММ".
 * Если дата невалидна — возвращает исходную строку.
 *
 * @param {string} isoStr - ISO-строка даты
 * @returns {string} Отформатированная HTML-строка с датой
 */
function formatDate(isoStr) {
  if (!isoStr) return '<span class="status-no">—</span>'
  // Если строка в формате "YYYY-MM-DD HH:mm:ss" (без timezone) — интерпретируем как UTC+3 (МойСклад)
  if (!isoStr.includes('T') && !isoStr.endsWith('Z') && !isoStr.includes('+') && /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}/.test(isoStr)) {
    isoStr = isoStr.replace(' ', 'T') + '+03:00'
  }
  const d = new Date(isoStr)
  if (isNaN(d.getTime())) return isoStr
  const day = String(d.getDate()).padStart(2, '0')
  const month = String(d.getMonth() + 1).padStart(2, '0')
  const year = d.getFullYear()
  const hours = String(d.getHours()).padStart(2, '0')
  const mins = String(d.getMinutes()).padStart(2, '0')
  return `${day}.${month}.${year}<br><span class="time-part">${hours}:${mins}</span>`
}

// ─── Date filter functions ────────────────────────────────────────────────────

/**
 * Возвращает отфильтрованные данные заказов на основе dateFilter.
 * Применяет только фильтр по дате (from/to); расхождения таблицу не фильтруют —
 * они дают переход к строке (jumpToOrderRow), калькулятор остаётся общим.
 *
 * @returns {Array<Object>} Отфильтрованный массив заказов
 */
function getFilteredData() {
  let data = [...ordersData]
  if (dateFilter.from || dateFilter.to) {
    data = data.filter(order => {
      if (!order.orderMoment) return false
      const orderDate = order.orderMoment.substring(0, 10) // "YYYY-MM-DD"
      if (dateFilter.from && orderDate < dateFilter.from) return false
      if (dateFilter.to && orderDate > dateFilter.to) return false
      return true
    })
  }

  return data
}

/**
 * Закрывает попап фильтра по дате (скрывает оверлей и попап).
 *
 * @returns {void}
 */
function closeDateFilter() {
  document.getElementById('dateFilterOverlay').classList.remove('show')
  document.getElementById('dateFilterPopup').classList.remove('show')
}

// ─── Custom Date Range Picker ────────────────────────────────────────────────

/**
 * Обновляет отображение полей ввода даты (dfFromDisplay, dfToDisplay)
 * из текущего состояния dateFilter в формате "ДД.ММ.ГГГГ".
 *
 * @returns {void}
 */
function drpUpdateDisplay() {
  const fmt = (iso) => {
    if (!iso) return ''
    const [y, m, d] = iso.split('-')
    return `${d}.${m}.${y}`
  }
  const fromEl = document.getElementById('dfFromDisplay')
  const toEl = document.getElementById('dfToDisplay')
  if (fromEl) fromEl.value = fmt(dateFilter.from)
  if (toEl) toEl.value = fmt(dateFilter.to)
}

/**
 * Переключает календарь на предыдущий месяц.
 *
 * @returns {void}
 */
function drpPrevMonth() {
  drpState.month--
  if (drpState.month < 0) { drpState.month = 11; drpState.year-- }
  drpRender()
}

/**
 * Переключает календарь на следующий месяц.
 *
 * @returns {void}
 */
function drpNextMonth() {
  drpState.month++
  if (drpState.month > 11) { drpState.month = 0; drpState.year++ }
  drpRender()
}

/**
 * Выбирает дату в календаре date range picker.
 * При первом клике устанавливает "от", при втором — "до".
 * Если диапазон уже выбран — начинает новый.
 *
 * @param {string} dateStr - Дата в формате "YYYY-MM-DD"
 * @returns {void}
 */
function drpSelect(dateStr) {
  if (!dateFilter.from || (dateFilter.from && dateFilter.to)) {
    dateFilter.from = dateStr
    dateFilter.to = ''
  } else {
    dateFilter.to = dateStr
    if (dateFilter.to < dateFilter.from) {
      [dateFilter.from, dateFilter.to] = [dateFilter.to, dateFilter.from]
    }
  }
  drpUpdateDisplay()
  drpRender()
}

/**
 * Рендерит календарь date range picker в DOM.
 * Строит сетку дней для текущего месяца с подсветкой today,
 * выбранного диапазона и доступных дат из данных заказов.
 *
 * @returns {void}
 */
function drpRender() {
  const { month, year } = drpState
  const daysEl = document.getElementById('drpDays')
  if (!daysEl) return

  const months = ['Январь','Февраль','Март','Апрель','Май','Июнь','Июль','Август','Сентябрь','Октябрь','Ноябрь','Декабрь']
  const titleEl = document.getElementById('drpTitle')
  if (titleEl) titleEl.textContent = `${months[month]} ${year}`

  const firstDay = new Date(year, month, 1).getDay()
  const startOffset = firstDay === 0 ? 6 : firstDay - 1
  const daysInMonth = new Date(year, month + 1, 0).getDate()

  const today = new Date()
  const todayStr = `${today.getFullYear()}-${String(today.getMonth()+1).padStart(2,'0')}-${String(today.getDate()).padStart(2,'0')}`

  // Dates that exist in loaded table data
  const availSet = new Set()
  ordersData.forEach(o => {
    if (o.orderMoment) availSet.add(o.orderMoment.substring(0, 10))
  })

  const { from, to } = dateFilter

  let html = ''
  for (let i = 0; i < startOffset; i++) html += '<span class="drp-day drp-empty"></span>'

  for (let d = 1; d <= daysInMonth; d++) {
    const ds = `${year}-${String(month+1).padStart(2,'0')}-${String(d).padStart(2,'0')}`
    let cls = 'drp-day'
    if (ds === todayStr) cls += ' drp-today'
    if (availSet.has(ds)) cls += ' drp-has'
    if (ds === from) cls += ' drp-from'
    if (ds === to) cls += ' drp-to'
    if (from && to && ds > from && ds < to) cls += ' drp-range'
    html += `<span class="${cls}" data-date="${ds}">${d}</span>`
  }

  daysEl.innerHTML = html
}

// ─── Date Filter Popup ───────────────────────────────────────────────────────

/**
 * Переключает отображение попапа фильтра по дате.
 * Позиционирует попап под заголовком колонки "Дата".
 *
 * @returns {void}
 */
function toggleDateFilter() {
  const popup = document.getElementById('dateFilterPopup')
  if (popup.classList.contains('show')) { closeDateFilter(); return }
  drpState.month = dateFilter.from
    ? parseInt(dateFilter.from.split('-')[1]) - 1
    : new Date().getMonth()
  drpState.year = dateFilter.from
    ? parseInt(dateFilter.from.split('-')[0])
    : new Date().getFullYear()
  drpUpdateDisplay()
  drpRender()
  document.getElementById('dateFilterOverlay').classList.add('show')
  popup.classList.add('show')
}

/**
 * Применяет фильтр по дате: обновляет отображение и перерисовывает таблицу.
 *
 * @returns {void}
 */
function applyDateFilter() {
  dateFilter.from = dateFilter.from
  dateFilter.to = dateFilter.to
  currentPage = 0
  closeDateFilter()
  updateFilterIndicator()
  renderTable()
  updateTotals()
  renderCurrentStats()
}

/**
 * Сбрасывает фильтр по дате (очищает from/to) и перерисовывает таблицу.
 *
 * @returns {void}
 */
function resetDateFilter() {
  dateFilter.from = ''
  dateFilter.to = ''
  drpUpdateDisplay()
  currentPage = 0
  closeDateFilter()
  updateFilterIndicator()
  renderTable()
  updateTotals()
  renderCurrentStats()
}

/**
 * Показывает или скрывает индикатор активного фильтра (#dateFilterBadge).
 *
 * @returns {void}
 */
function updateFilterIndicator() {
  const badge = document.getElementById('dateFilterBadge')
  if (!badge) return
  if (dateFilter.from || dateFilter.to) {
    badge.style.display = 'inline-block'
  } else {
    badge.style.display = 'none'
  }
}

// ───────────────────────────────────────────────────────────────────────────────

/**
 * Кэш дублей отправлений Ozon: ключ — номер отправления.
 * Заполняется computeOzonDuplicates() при рендере таблицы и сравнении с отчётом.
 */
let ozonDuplicatesCache = new Map()

/**
 * Раскрытые блоки деталей в «Текущем состоянии»: дубли и требующие проверки.
 * Счётчик без списка не даёт понять, какие именно заказы имеются в виду.
 */
let statsDetailsExpanded = { duplicates: false, review: false }

/**
 * Находит дубли внутри одной группы отправлений Ozon (общий ozonOrderId).
 *
 * Ozon может разбить один заказ на несколько отправлений. Если в МойСклад
 * в заказ одного отправления попали товары других отправлений той же группы,
 * сумма заказа завышена — это дубль, который нужно исправить в МС.
 *
 * Ожидаемая сумма отправления = сумма ozonProducts (price × quantity).
 * Лишнее = фактическая сумма заказа − ожидаемая сумма отправления.
 *
 * @returns {Map<string, {groupId: number, expected: number, actual: number, excess: number, duplicatesOf: string[], complete: boolean}>}
 */
function computeOzonDuplicates() {
  const result = new Map()
  const groups = new Map()

  for (const order of ordersData) {
    if (!order.enabled) continue
    if (!order.ozonOrderId) continue
    const key = String(order.ozonOrderId)
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key).push(order)
  }

  for (const [groupId, list] of groups) {
    if (list.length < 2) continue

    const items = list.map((order) => {
      const expected = Array.isArray(order.ozonProducts) && order.ozonProducts.length > 0
        ? order.ozonProducts.reduce(
            (acc, p) => acc + (Number(p.price) || 0) * (Number(p.quantity) || 1),
            0
          )
        : null
      return { order, expected, actual: Number(order.sum) || 0 }
    })

    for (const item of items) {
      if (item.expected == null) continue
      const excess = Math.round((item.actual - item.expected) * 100) / 100
      if (excess <= 0.01) continue

      // Жадно набираем другие отправления группы, суммы которых дают излишек
      const duplicatesOf = []
      let rest = excess
      const others = items
        .filter((x) => x.order !== item.order && x.expected != null)
        .sort((a, b) => b.expected - a.expected)
      for (const other of others) {
        if (other.expected <= rest + 0.01) {
          duplicatesOf.push(other.order.shipmentNum)
          rest = Math.round((rest - other.expected) * 100) / 100
          if (rest <= 0.01) break
        }
      }

      result.set(item.order.shipmentNum, {
        groupId: Number(groupId),
        expected: item.expected,
        actual: item.actual,
        excess,
        duplicatesOf,
        complete: rest <= 0.01
      })
    }
  }

  ozonDuplicatesCache = result
  return result
}

/**
 * Вернуть информацию о дубле для заказа (из кэша).
 * @param {Object} order - Данные заказа
 * @returns {Object|null}
 */
function getDuplicateInfo(order) {
  if (!order || !order.shipmentNum) return null
  return ozonDuplicatesCache.get(order.shipmentNum) || null
}

/**
 * Определяет, требует ли заказ ручной проверки в МойСклад,
 * и возвращает причину (пустая строка — проверка не нужна).
 *
 * Причины:
 * - оплата без отгрузки (данные скана устарели либо ошибка в МС)
 * - статус/действие с ошибкой
 * - оплата есть, но статус оплаты не выставлен
 * - возврат больше суммы заказа
 * - нулевая сумма отгрузки
 * - статус «оплачен», но суммы оплаты нет
 *
 * @param {Object} order - Данные заказа
 * @returns {string} Причина проверки или ''
 */
function getReviewReason(order) {
  const sum = Number(order.sum) || 0
  const paid = Number(order.paid) || 0
  const returnSum = Number(order.returnSum) || 0
  const statusName = String(order.statusName || '')
  const lastAction = String(order.lastAction || '')

  // Ошибки проверки — первыми: остальные признаки часто их следствие
  if (statusName.includes('Ошибка') || lastAction.includes('_error')) {
    return 'Ошибка проверки — обновите строку ⟳ или проверьте в МС'
  }
  // Заказ есть на маркете, но в МС не найден: это не «нулевая сумма»,
  // а отсутствующий документ — причину надо называть прямо.
  if (order.status === 'not_found' || statusName === 'Не найден') {
    return 'Есть на маркете, но не найден в МС — проверьте номер или обновите ⟳'
  }
  if (sum <= 0) return 'Нулевая сумма заказа'
  if (returnSum > sum + 0.01) return 'Возврат больше суммы заказа'
  if (paid > 0 && !order.hasDemand && !order.isCancelled) {
    return 'Оплата без отгрузки — обновите строку ⟳ или проверьте в МС'
  }
  if (order.hasPayment && paid <= 0) {
    return 'Статус «оплачен», но суммы оплаты нет'
  }
  // Частичная отмена: платёж создаётся на сумму без отменённой части,
  // поэтому paid + returnSum = sum — это корректное состояние, не флаг.
  return ''
}

/**
 * Создаёт DOM-узлы строки заказа: основную строку и (опционально) строку позиций.
 * Вынесено из renderTable, чтобы точечное обновление строки (refreshOrderRow)
 * использовало тот же рендер без полной перерисовки и пересортировки таблицы.
 *
 * @param {Object} order - Данные заказа
 * @param {number} actualIndex - Индекс заказа в ordersData
 * @returns {{ tr: HTMLTableRowElement, posTr: HTMLTableRowElement|null }}
 */
function buildOrderRowNodes(order, actualIndex) {
  const tr = document.createElement('tr')
  tr.dataset.shipment = order.shipmentNum

  // Номера документов и суммы
  const demandDisplay = order.demandName
    ? `<span class="doc-number">${order.demandName}</span>`
    : '<span class="status-no">—</span>'
  const paymentDisplay = order.paid
    ? `<span class="payment-sum">${order.paid} ₽</span>`
    : '<span class="status-no">—</span>'
  // Return column: MS return status (top) + Ozon return sum (bottom, smaller)
  let returnDisplay = ''
  if (order.hasReturn) {
    returnDisplay += `<span class="payment-sum">${order.returnSum} ₽</span>`
  } else {
    returnDisplay += '<span class="status-no">—</span>'
  }
  if (order.ozonReturnInfo && order.returnSum) {
    returnDisplay += `<br><span class="payment-sum" style="font-size:0.85em">${order.returnSum} ₽ (Ozon)</span>`
  }
  if (order.wbReturnInfo && order.returnSum) {
    returnDisplay += `<br><span class="payment-sum" style="font-size:0.85em">${order.returnSum} ₽ (WB)</span>`
  }

  // Статус документа - показываем directly из API statusName
  const statusName = order.statusName || ''
  let cssClass = getOrderStatusClass(order)

  // Подсвечивать строку красным при ошибке
  if (order.lastAction && order.lastAction.includes('_error')) {
    cssClass = 'status-error'
    tr.classList.add('row-error')
  }

  // Визуальное отличие для заказов найденных по точному номеру заказа МС
  if (order.foundBy === 'name') {
    tr.classList.add('row-by-name')
  }

  // Маркер «Требует проверки»
  const reviewReason = getReviewReason(order)
  if (reviewReason) tr.classList.add('row-review')
  const reviewBadge = reviewReason
    ? `<span class="review-badge" title="${esc(reviewReason)}">⚠</span>`
    : ''

  // Маркер дубля отправлений Ozon — нужно исправить в МС
  const dupInfo = getDuplicateInfo(order)
  if (dupInfo) tr.classList.add('row-duplicate')
  const dupBadge = dupInfo
    ? `<span class="duplicate-badge" title="${esc(
        `Ozon разбил заказ на отправления, но в МС позиции остались в одном заказе: в нём ${fmtSum(dupInfo.actual)}, должно быть ${fmtSum(dupInfo.expected)}. Лишнее ${fmtSum(dupInfo.excess)}` +
        (dupInfo.duplicatesOf.length ? ` — записаны товары отправления ${dupInfo.duplicatesOf.join(', ')}` : '') +
        '. Исправить в МойСклад.'
      )}">⧉</span>`
    : ''

  const displayText = statusName || 'Новый'
  const statusDisplay = '<span class="' + cssClass + '">' + displayText + '</span>' + reviewBadge + dupBadge
  const ozonReturnLine = order.ozonReturnInfo
    ? `<br><span class="status-return" style="font-size:0.85em">${order.ozonReturnInfo}</span>`
    : ''
  const ozonStatusLine = order.ozonStatus
    ? `<br><span style="font-size:0.85em;${(order.ozonStatus === 'Доставлен' || order.ozonStatus === 'Доставляется') ? 'color:var(--success)' : order.ozonStatus === 'Доставлен → Возврат' ? 'color:var(--warning)' : 'color:var(--text-muted)'}">${order.ozonStatus} (Ozon)</span>`
    : ''
  const wbLine = order.wbReturnInfo
    ? `<br><span class="status-return" style="font-size:0.85em">${order.wbReturnInfo}</span>`
    : ''
  const wbStatusLine = order.wbStatus && order.marketplace === 'wb'
    ? `<br><span style="font-size:0.85em;${
        order.wbStatus === 'delivered' || order.wbStatus === 'sale'
          ? 'color:var(--success)'
          : order.wbStatus === 'cancelled' || order.wbStatus === 'cancel'
            ? 'color:var(--error)'
            : 'color:var(--text-muted)'
      }">${WB_STATUS_MAP[order.wbStatus] || order.wbStatus} (WB)</span>`
    : ''

  const storeDisplay = order.storeName
    ? `<span>${esc(order.storeName)}</span>`
    : '<span class="status-no">—</span>'

  // Sub-elements for № column
  let numSub = ''
  if (order.barcode) {
    numSub = `<br><span style="font-size:0.85em">Ozon: ${esc(order.barcode)}</span>`
  } else if (order.wbStickerId) {
    numSub = `<br><span style="font-size:0.85em">Стикер: ${esc(order.wbStickerId)}</span>`
  }

  tr.innerHTML = `
        <td><input type="checkbox" ${order.enabled ? 'checked' : ''} onchange="toggleEnabled(${actualIndex}, this)"></td>
        <td class="order-num">${esc(order.extractedShipmentNum || order.shipmentNum)}${numSub}</td>
        <td class="order-name-cell">${esc(order.orderName || '—')}</td>
            <td>${esc(order.sum)} ₽${order.wbForPay > 0 ? `<br><span class="price-wb">К выплате: ${esc(Number(order.wbForPay).toLocaleString('ru-RU'))} ₽</span>` : ''}</td>
            <td>${demandDisplay}</td>
            <td>${paymentDisplay}</td>
            <td>${returnDisplay}</td>
            <td>${statusDisplay}<button class="refresh-row-btn" data-shipment="${order.shipmentNum}" onclick="refreshOrderRow('${order.shipmentNum}')" title="Обновить">⟳</button>${ozonStatusLine}${ozonReturnLine}${wbStatusLine}${wbLine}</td>
<td>${storeDisplay}</td>
            <td class="date-cell">${formatDate(order.orderMoment)}</td>
            <td class="action-cell">${getRowActions(order, actualIndex)}</td>
        `

  // Сохраняем srid и lastChangeDate как data-атрибуты для отладки
  if (order.srid) tr.dataset.srid = order.srid
  if (order.lastChangeDate) tr.dataset.lastChangeDate = order.lastChangeDate

  // Подсветка брака
  if (order.returnType === 'Брак') {
    tr.classList.add('row-defect')
  }

  // Дополнительная секция с деталями позиций заказа
  let posTr = null
  const allPositions = [...(order.orderPositions || []), ...(order.demandPositions || [])]

  if (allPositions.length > 0) {
    posTr = document.createElement('tr')
    posTr.className = 'positions-row'
    posTr.innerHTML =
      '<td colspan="11" class="positions-cell">' +
      allPositions
        .map((p) => {
          const safeCode = esc(p.code || '')
          const code = p.code
            ? `<a href="#" onclick="searchProductByOEM('${(p.code || '').replace(/'/g, '\\\'')}');return false;" style="color:var(--accent);text-decoration:underline;cursor:pointer;">[${safeCode}]</a> `
            : ''
          const name = esc(p.name || 'Наименование')
          const price = p.price != null ? p.price : 0
          const qty = p.quantity != null ? p.quantity : 0
          const sum = p.sum != null ? p.sum : price * qty
          const printBtn = p.code
            ? `<button class="print-btn" onclick="printSticker('${(p.code || '').replace(/'/g, '\\\'')}')" title="Печать стикера">🖨️</button>`
            : ''
          return `<div>${code}${name} — ${price} ₽ × ${qty} = ${sum} ₽ ${printBtn}</div>`
        })
        .join('') +
      '</td>'
  }

  return { tr, posTr }
}

/**
 * Точечно заменяет строку заказа в таблице без перерисовки и пересортировки.
 * Сохраняет позицию строки на экране и подсвечивает её после обновления.
 *
 * @param {string} shipmentNum - Номер отправления
 * @returns {boolean} true, если строка была найдена и заменена
 */
function syncOrderRow(shipmentNum) {
  const tbody = document.getElementById('tableBody')
  if (!tbody) return false

  const oldTr = tbody.querySelector(`tr[data-shipment="${shipmentNum}"]`)
  if (!oldTr) return false

  const index = ordersData.findIndex((o) => o.shipmentNum === shipmentNum)
  if (index === -1) return false

  const order = ordersData[index]
  const { tr, posTr } = buildOrderRowNodes(order, index)
  tr.classList.add('row-updated')
  setTimeout(() => tr.classList.remove('row-updated'), 1500)

  // Старая строка позиций (если была) идёт сразу после основной
  const oldPos = oldTr.nextElementSibling
  const hadPos = oldPos && oldPos.classList.contains('positions-row')

  oldTr.replaceWith(tr)
  if (hadPos) oldPos.remove()
  if (posTr) tr.after(posTr)

  return true
}

/**
 * Основная функция рендера таблицы заказов.
 * Получает отфильтрованные данные, сортирует, разбивает на страницы
 * и отрисовывает строки в #tableBody.
 * Пропускает рендер если включён realtimeMode.
 *
 * @returns {void}
 */
function renderTable() {
  // Пропускаем если в realtime режиме - строки добавляются отдельно
  if (realtimeMode) {
    return
  }

  const tbody = document.getElementById('tableBody')
  if (!tbody) return
  tbody.innerHTML = ''

  // Пересчитываем дубли отправлений Ozon перед рендером строк
  computeOzonDuplicates()

  normalizeStatusTarget()
  const filtered = getFilteredData()
  const sorted = getSortedOrders(filtered)
  console.log('Rendering table, orders count:', sorted.length, '(filtered from', filtered.length, ')')
  const start = currentPage * PAGE_SIZE
  const end = start + PAGE_SIZE
  const pageOrders = sorted.slice(start, end)
  updateFilterIndicator()

  if (pageOrders.length === 0) {
    tbody.innerHTML = '<tr><td colspan="11" class="empty">Нет данных для текущей страницы</td></tr>'
    return
  }

  pageOrders.forEach((order) => {
    const actualIndex = ordersData.findIndex((o) => o.shipmentNum === order.shipmentNum)
    const { tr, posTr } = buildOrderRowNodes(order, actualIndex)
    tbody.appendChild(tr)
    if (posTr) tbody.appendChild(posTr)
  })

  renderPaginationInfo(sorted.length)
}

/**
 * Определяет CSS-класс статуса строки по свежим флагам заказа.
 * Флаги МС имеют приоритет над устаревшим текстом или производным status.
 *
 * @param {Object} order - Данные заказа
 * @returns {string} CSS-класс статуса
 */
function getOrderStatusClass(order) {
  const statusName = (order.statusName || '').toLowerCase()
  if (order.isCancelled || order.status === 'cancelled' || statusName.includes('отмен')) return 'status-error'
  if (order.hasReturn || order.status === 'return' || statusName.includes('возврат')) return 'status-return'
  if (order.status === 'delayed' || statusName.includes('отсрочк')) return 'status-delayed'
  if (order.hasDemand || order.status === 'shipped' || statusName.includes('оплач') || statusName.includes('отгруж') || statusName.includes('доставлен')) return 'status-shipped'
  return 'status-no'
}

/**
 * Добавляет одну строку в таблицу (append mode для realtime/SSE).
 * Создаёт DOM-элемент tr с анимацией fadeInDown и вставляет в #tableBody.
 *
 * @param {Object} order - Данные заказа для отображения
 * @returns {void}
 */
function appendOrderRow(order) {
  const tbody = document.getElementById('tableBody')
  if (!tbody) {
    console.error('tableBody not found!')
    return
  }
  const actualIndex = ordersData.findIndex((o) => o.shipmentNum === order.shipmentNum)

  const tr = document.createElement('tr')
  tr.dataset.shipment = order.shipmentNum
  tr.className = 'fadeInDown'
  // Явно устанавливаем анимацию для гарантии применения
  tr.style.animation = 'fadeInDown 0.3s ease-out forwards'
  tr.style.webkitAnimation = 'fadeInDown 0.3s ease-out forwards'

  // Статус
  const statusName = order.statusName || ''
  let cssClass = getOrderStatusClass(order)

  // Маркер «Требует проверки»
  const appendReviewReason = getReviewReason(order)
  if (appendReviewReason) tr.classList.add('row-review')
  const appendReviewBadge = appendReviewReason
    ? `<span class="review-badge" title="${esc(appendReviewReason)}">⚠</span>`
    : ''

  // Маркер дубля отправлений Ozon
  const appendDupInfo = getDuplicateInfo(order)
  if (appendDupInfo) tr.classList.add('row-duplicate')
  const appendDupBadge = appendDupInfo
    ? `<span class="duplicate-badge" title="${esc(
        `Дубль: в заказе ${appendDupInfo.actual} ₽, должно быть ${appendDupInfo.expected} ₽. Исправить в МойСклад.`
      )}">⧉</span>`
    : ''

  const demandDisplay = order.demandName
    ? `<span class="demand-code">${order.demandName}</span>`
    : '<span class="status-no">—</span>'
  const paymentDisplay = order.paid
    ? `<span class="payment-sum">${order.paid} ₽</span>`
    : '<span class="status-no">—</span>'
  // Return column: MS return status (top) + marketplace return sums (bottom, smaller)
  let returnDisplay = ''
  if (order.hasReturn) {
    returnDisplay += `<span class="payment-sum">${order.returnSum} ₽</span>`
  } else {
    returnDisplay += '<span class="status-no">—</span>'
  }
  if (order.ozonReturnInfo && order.returnSum) {
    returnDisplay += `<br><span class="payment-sum" style="font-size:0.85em">${order.returnSum} ₽ (Ozon)</span>`
  }
  if (order.wbReturnInfo && order.returnSum) {
    returnDisplay += `<br><span class="payment-sum" style="font-size:0.85em">${order.returnSum} ₽ (WB)</span>`
  }
  const displayText = statusName || 'Новый'
  const statusDisplay = '<span class="' + cssClass + '">' + displayText + '</span>' + appendReviewBadge + appendDupBadge
  const ozonReturnLine = order.ozonReturnInfo
    ? `<br><span class="status-return" style="font-size:0.85em">${order.ozonReturnInfo}</span>`
    : ''
  const ozonStatusLine = order.ozonStatus
    ? `<br><span style="font-size:0.85em;${order.ozonStatus === 'Доставлен' ? 'color:var(--success)' : order.ozonStatus === 'Доставлен → Возврат' ? 'color:var(--warning)' : 'color:var(--text-muted)'}">${order.ozonStatus} (Ozon)</span>`
    : ''
  const wbLine = order.wbReturnInfo
    ? `<br><span class="status-return" style="font-size:0.85em">${order.wbReturnInfo}</span>`
    : ''
  const wbStatusLine = order.wbStatus && order.marketplace === 'wb'
    ? `<br><span style="font-size:0.85em;${
        order.wbStatus === 'delivered' || order.wbStatus === 'sale'
          ? 'color:var(--success)'
          : order.wbStatus === 'cancelled' || order.wbStatus === 'cancel'
            ? 'color:var(--error)'
            : 'color:var(--text-muted)'
      }">${WB_STATUS_MAP[order.wbStatus] || order.wbStatus} (WB)</span>`
    : ''

  const storeDisplay = order.storeName
    ? `<span>${esc(order.storeName)}</span>`
    : '<span class="status-no">—</span>'

  // WB article display (если есть — показываем рядом с orderName)
  const wbArticleDisplay = order.wbArticle
    ? `<span class="wb-badge" title="Артикул WB">WB: ${order.wbArticle}</span>`
    : ''
  const wbSubjectDisplay = order.wbSubjectName
    ? `<br><span class="wb-subject">${order.wbSubjectName}</span>`
    : ''
  const wbStatusDisplay = order.wbStatus
    ? `<span class="wb-status">[${order.wbStatus}]</span>`
    : ''

  // Дата: используем wbCompletedDt/wbOrderDt если нет orderMoment
  const displayDate = order.orderMoment || order.wbCompletedDt || order.wbOrderDt || ''

  // Sub-elements for № column
  let numSub = ''
  if (order.barcode) {
    numSub = `<br><span style="font-size:0.85em">Ozon: ${esc(order.barcode)}</span>`
  } else if (order.wbStickerId) {
    numSub = `<br><span style="font-size:0.85em">Стикер: ${esc(order.wbStickerId)}</span>`
  }

  tr.innerHTML = `
        <td><input type="checkbox" ${order.enabled ? 'checked' : ''} onchange="toggleEnabled(${actualIndex}, this)"></td>
        <td class="order-num">${esc(order.extractedShipmentNum || order.shipmentNum)}${numSub}</td>
        <td class="order-name-cell">${esc(order.orderName || '—')} ${wbArticleDisplay} ${wbStatusDisplay}${wbSubjectDisplay}</td>
        <td>${esc(order.sum)} ₽</td>
        <td>${demandDisplay}</td>
        <td>${paymentDisplay}</td>
        <td>${returnDisplay}</td>
        <td>${statusDisplay}<button class="refresh-row-btn" data-shipment="${order.shipmentNum}" onclick="refreshOrderRow('${order.shipmentNum}')" title="Обновить">⟳</button>${ozonStatusLine}${ozonReturnLine}${wbStatusLine}${wbLine}</td>
        <td>${storeDisplay}</td>
        <td class="date-cell">${formatDate(displayDate)}</td>
        <td class="action-cell">${getRowActions(order, actualIndex)}</td>
    `

  // Сохраняем WB поля как data-атрибуты
  if (order.srid) tr.dataset.srid = order.srid
  if (order.lastChangeDate) tr.dataset.lastChangeDate = order.lastChangeDate
  if (order.wbStickerId) tr.dataset.wbStickerId = order.wbStickerId
  if (order.wbArticle) tr.dataset.wbArticle = order.wbArticle
  if (order.wbBarcode) tr.dataset.wbBarcode = order.wbBarcode

  // Подсветка брака
  if (order.returnType === 'Брак') {
    tr.classList.add('row-defect')
  }

  // Добавляем строку в конец таблицы
  tbody.appendChild(tr)

  // Дополнительная секция с деталями позиций заказа (для SSE режима)
  const orderPos = order.orderPositions || []
  const demandPos = order.demandPositions || []
  const allPositions = [...orderPos, ...demandPos]

  if (allPositions.length > 0) {
    const posTr = document.createElement('tr')
    posTr.className = 'positions-row'
    const cells =
      '<td colspan="12" class="positions-cell">' +
      allPositions
        .map((p) => {
          const safeCode = esc(p.code || '')
          const code = p.code
            ? `<a href="#" onclick="searchProductByOEM('${(p.code || '').replace(/'/g, '\\\'')}');return false;" style="color:var(--accent);text-decoration:underline;cursor:pointer;">[${safeCode}]</a> `
            : ''
          const name = esc(p.name || 'Наименование')
          const price = p.price != null ? p.price : 0
          const qty = p.quantity != null ? p.quantity : 0
          const sum = p.sum != null ? p.sum : price * qty
          const printBtn = p.code
            ? `<button class="print-btn" onclick="printSticker('${(p.code || '').replace(/'/g, '\\\'')}')" title="Печать стикера">🖨️</button>`
            : ''
          return `<div>${code}${name} — ${price} ₽ × ${qty} = ${sum} ₽ ${printBtn}</div>`
        })
        .join('') +
      '</td>'
    posTr.innerHTML = cells
    tbody.appendChild(posTr)
  }
}

/**
 * Отображает информацию о пагинации (текущая страница / всего страниц).
 * Скрывает пагинацию если записей меньше PAGE_SIZE.
 *
 * @param {number} total - Общее количество отфильтрованных заказов
 * @returns {void}
 */
function renderPaginationInfo(total) {
  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE))
  const info = document.getElementById('pageInfo')
  const controls = document.getElementById('paginationControls')
  // Не показывать пагинацию если записей меньше чем PAGE_SIZE
  if (total <= PAGE_SIZE) {
    if (controls) controls.style.display = 'none'
    return
  }
  if (info) info.textContent = `Страница ${currentPage + 1} из ${totalPages}`
  if (controls) controls.style.display = 'block'
}

/**
 * Переключает на предыдущую страницу таблицы.
 *
 * @returns {void}
 */
function goPrevPage() {
  if (currentPage > 0) {
    currentPage--
    renderTable()
  }
}

/**
 * Переключает на следующую страницу таблицы.
 *
 * @returns {void}
 */
function goNextPage() {
  const totalPages = Math.max(1, Math.ceil(ordersData.length / PAGE_SIZE))
  if (currentPage < totalPages - 1) {
    currentPage++
    renderTable()
  }
}

/**
 * Обновляет отображение суммы и количества отмеченных заказов.
 * Выводит общее количество, количество к созданию и общую сумму.
 *
 * @param {boolean} [skipRender=false] - Если true, не перерисовывает таблицу
 * @returns {void}
 */
function updateTotals(skipRender = false) {
  const filtered = getFilteredData()
  const enabled = filtered.filter((o) => o.enabled)
  const toCreate = enabled.filter((o) => o.hasDemand && !o.hasPayment).length
  const totalSum = enabled.reduce((sum, o) => sum + (Number(o && o.sum) || 0), 0)

  const totalCountEl = document.getElementById('totalCount')
  const toCreateCountEl = document.getElementById('toCreateCount')
  const totalSumEl = document.getElementById('totalSum')

  if (totalCountEl) totalCountEl.textContent = enabled.length
  if (toCreateCountEl) toCreateCountEl.textContent = toCreate
  if (totalSumEl) totalSumEl.textContent = totalSum.toLocaleString() + ' ₽'

  // Не перерисовываем таблицу в realtime режиме или при skipRender
  if (!skipRender && !realtimeMode) renderTable()
}

/**
 * Рассчитывает статистику по заказам: количество и сумму отгрузок,
 * платежей, возвратов, отмен, ошибок. Также считает WB выплаты/возвраты
 * и три варианта комбинированного подсчёта (A/B/C).
 *
 * @param {Array<Object>} [orderList] - Список заказов. По умолч. ordersData
 * @returns {Object} Объект со статистикой (demandCount, paymentSum, returnSum, ...)
 */
function calculateStats(orderList) {
  const list = (orderList || ordersData).filter((o) => o && o.enabled)
  // Актуализируем кэш дублей, если статистика считается до рендера таблицы
  computeOzonDuplicates()
  // Не перерисовываем таблицу тут - только считаем статистику
  const stats = {
    total: list.length,
    demandCount: 0,
    demandSum: 0,
    paymentCount: 0,
    paymentSum: 0,
    // Ожидается к оплате: остаток по отгрузкам без отмены
    pendingCount: 0,
    pendingSum: 0,
    // Возврат после полной оплаты: paid + returnSum > sum
    overpaidCount: 0,
    overpaidSum: 0,
    // Требуют ручной проверки в МС
    reviewCount: 0,
    reviewSum: 0,
    // Дубли отправлений Ozon (лишние суммы в МС)
    duplicateCount: 0,
    duplicateSum: 0,
    returnCount: 0,
    returnSum: 0,
    cancelledCount: 0,
    cancelledSum: 0,
    errorCount: 0,
    errorSum: 0,
    notFoundCount: 0,

    // WB выплаты (продажи) и возвраты
    wbPayoutCount: 0,
    wbPayoutSum: 0,
    wbReturnCount: 0,
    wbReturnSum: 0,

    // Вариант A: Раздельный подсчёт (оба могут быть)
    returnCount_A: 0,
    returnSum_A: 0,
    cancelledCount_A: 0,
    cancelledSum_A: 0,

    // Вариант B: Return приоритет
    returnCount_B: 0,
    returnSum_B: 0,
    cancelledCount_B: 0,
    cancelledSum_B: 0,

    // Вариант C: Отмена приоритет
    returnCount_C: 0,
    returnSum_C: 0,
    cancelledCount_C: 0,
    cancelledSum_C: 0
  }

  list.forEach((o) => {
    const sum = Number(o.sum) || 0
    const paid = Number(o.paid) || 0
    const returnSum = Number(o.returnSum) || 0

    // В сумму «Отгрузки» включаем все заказы с движением: отгрузка, оплата,
    // возврат или отмена. Иначе оплата без отгрузки даёт ложную переплату.
    const hasMovement = !!(o.hasDemand || paid > 0 || returnSum > 0 || o.isCancelled)
    if (hasMovement) {
      stats.demandSum += sum
    }
    if (o.hasDemand) {
      stats.demandCount++
    }
    if (paid > 0) {
      stats.paymentCount++
      stats.paymentSum += paid
    }
    if (o.hasReturn) {
      stats.returnCount++
      // Используем только фактическую сумму возврата, без fallback на всю сумму заказа
      stats.returnSum += Number(o.returnSum) || 0
    } else if (o.isCancelled) {
      // Если есть возврат — не дублируем в отменах (иначе сумма заказа считается дважды)
      stats.cancelledCount++
      // Используем сумму отмены (если есть), иначе всю сумму заказа
      stats.cancelledSum += Number(o.cancelledSum) || sum
    }
    if (o.lastAction && o.lastAction.includes('_error')) {
      stats.errorCount++
      stats.errorSum += sum
    }

    // Будущие платежи: отгрузка есть, не отменён, остаток > 0.
    // Включаем и заказы с ошибкой — платёж по ним ещё не создан,
    // поэтому остаток реально ожидается к оплате.
    if (o.hasDemand && !o.isCancelled) {
      const remainder = sum - paid - returnSum
      if (remainder > 0.01) {
        stats.pendingCount++
        stats.pendingSum += remainder
      }
    }

    // Возврат после полной оплаты: покупатель заплатил и получил возврат,
    // поэтому учитываем как вычет, чтобы формула сходилась.
    const overpaid = paid + returnSum - sum
    if (hasMovement && overpaid > 0.01) {
      stats.overpaidCount++
      stats.overpaidSum += overpaid
    }
    if (o.status === 'not_found' || o.statusName === 'Не найден') {
      stats.notFoundCount++
    }

    // Требует ручной проверки (оплата без отгрузки, ошибки, противоречия)
    if (getReviewReason(o)) {
      stats.reviewCount++
      stats.reviewSum += sum
    }

    // Дубли отправлений Ozon — считаем лишнюю сумму
    const dup = getDuplicateInfo(o)
    if (dup) {
      stats.duplicateCount++
      stats.duplicateSum += dup.excess
    }

    // WB: выплаты (продажи) и возвраты
    const wbAmount = Number(o.wbForPay) || 0
    if (wbAmount > 0) {
      if (o.returnType) {
        stats.wbReturnCount++
        stats.wbReturnSum += wbAmount
      } else {
        stats.wbPayoutCount++
        stats.wbPayoutSum += wbAmount
      }
    }

    // Вариант A: Раздельный (oba mogut byt true)
    if (o.hasReturn) {
      stats.returnCount_A++
      stats.returnSum_A += Number(o.returnSum) || 0
    }
    if (o.isCancelled) {
      stats.cancelledCount_A++
      stats.cancelledSum_A += Number(o.cancelledSum) || sum
    }

    // Вариант B: Return имеет приоритет
    if (o.hasReturn) {
      stats.returnCount_B++
      stats.returnSum_B += Number(o.returnSum) || 0
    } else if (o.isCancelled) {
      stats.cancelledCount_B++
      stats.cancelledSum_B += Number(o.cancelledSum) || sum
    }

    // Вариант C: Отмена имеет приоритет
    if (o.isCancelled) {
      stats.cancelledCount_C++
      stats.cancelledSum_C += Number(o.cancelledSum) || sum
    } else if (o.hasReturn) {
      stats.returnCount_C++
      stats.returnSum_C += Number(o.returnSum) || 0
    }
  })

  return stats
}

/**
 * Рассчитывает расхождения между маркетплейсами и МойСклад.
 * Проверяет: возвраты на площадке без возврата в МС, возвраты в МС без площадки,
 * финансовые расхождения сумм возврата.
 *
 * @param {Array<Object>} [orderList] - Список заказов. По умолч. ordersData
 * @returns {Object} Объект с расхождениями (marketplaceReturnNoMs, msReturnNoMarketplace, ...)
 */
function calculateMismatches(orderList) {
  const list = (orderList || ordersData).filter(o => o && o.enabled)
  
  const result = {
    wbCount: 0,
    ozonCount: 0,
    marketplaceReturnNoMs: 0,
    marketplaceReturnNoMsOrders: [],
    msReturnNoMarketplace: 0,
    msReturnNoMarketplaceOrders: [],
    financialMismatchCount: 0,
    financialMismatchOrders: [],
    partialReturnCount: 0,
    totalMismatches: 0
  }
  
  list.forEach(o => {
    // Учитываем returnType как признак возврата на площадке (даже без wbReturnInfo/ozonReturnInfo)
    const hasMarketplaceReturn = !!(o.wbReturnInfo || o.ozonReturnInfo || o.returnType)
    
    if (o.wbArticle || o.srid || o.wbStickerId) result.wbCount++
    if (o.offerId || o.ozonStatus) result.ozonCount++
    
    if (hasMarketplaceReturn && !o.hasReturn) {
      result.marketplaceReturnNoMs++
      if (o.shipmentNum) result.marketplaceReturnNoMsOrders.push(o.shipmentNum)
      result.totalMismatches++
    }
    
    // Не считаем расхождением, если заказ отменён — возврат в МС без возврата на площадке нормален
    if (o.hasReturn && !hasMarketplaceReturn && !o.isCancelled) {
      result.msReturnNoMarketplace++
      if (o.shipmentNum) result.msReturnNoMarketplaceOrders.push(o.shipmentNum)
      result.totalMismatches++
    }
    
    // Частичные возвраты: сумма возврата > 0, но меньше суммы заказа
    if (o.returnSum > 0 && o.returnSum < (o.sum || 0)) {
      result.partialReturnCount++
    }
    
    // Financial mismatch: msReturnSum vs marketplaceReturnPrice
    // Берём максимальное значение из доступных источников суммы возврата в МС
    const msRS = Math.max(o.msReturnSum || 0, o.returnSum || 0)
    const mpRP = o.marketplaceReturnPrice || 0
    if (msRS > 0 && mpRP > 0 && Math.abs(msRS - mpRP) > 1) {
      result.financialMismatchCount++
      if (o.shipmentNum) result.financialMismatchOrders.push(o.shipmentNum)
      result.totalMismatches++
    }
  })
  
  return result
}

// Максимум чипов-кодов на одну строку расхождения (кап для компактности панели)
const MISMATCH_CHIPS_MAX = 20

/**
 * Формирует HTML компактного списка чипов с кодами спорных заказов.
 * Пустой список возвращает пустую строку (только строка расхождения без чипов).
 * Кап: не более MISMATCH_CHIPS_MAX чипов; при большем количестве добавляется
 * информационный чип «+N ещё» без data-jump-shipment (не кликабельный).
 * Коды экранируются для безопасной вставки в атрибут data-jump-shipment.
 *
 * @param {Array<string>} orderNums - Массив кодов заказов (shipmentNum)
 * @returns {string} HTML-блок с чипами или пустая строка
 */
function buildMismatchChipsHtml(orderNums) {
  if (!orderNums || orderNums.length === 0) return ''
  const shown = orderNums.slice(0, MISMATCH_CHIPS_MAX)
  const rest = orderNums.length - shown.length
  let chips = shown.map((num) =>
    `<span class="mismatch-chip" data-jump-shipment="${escapeHtml(num)}" title="Перейти к строке заказа">${escapeHtml(num)}</span>`
  ).join('')
  if (rest > 0) {
    chips += `<span class="mismatch-chip mismatch-chip-more" title="Показаны не все спорные заказы">+${rest} ещё</span>`
  }
  return `<div class="mismatch-chips">${chips}</div>`
}

/**
 * Отображает блок контроля статусов (расхождения) в правой колонке.
 * Показывает количество заказов WB/Ozon, расхождения возвратов и компактные
 * чипы с кодами спорных заказов. Клик по чипу — переход к строке заказа,
 * клик по строке расхождения — переход к первому коду (таблица не фильтруется).
 *
 * @returns {void}
 */
function renderMismatchStats() {
  const el = document.getElementById('mismatchOutput')
  if (!el) return

  const s = calculateMismatches()
  const hasMismatches = s.totalMismatches > 0

  let html = '<div class="mismatch-body">'

  html += `<div class="stat-row">
    <span class="stat-label">Заказы WB:</span>
    <span class="stat-value">${s.wbCount}</span>
  </div>`
  html += `<div class="stat-row">
    <span class="stat-label">Заказы Ozon:</span>
    <span class="stat-value">${s.ozonCount}</span>
  </div>`

  html += '<div class="mismatch-separator"></div>'

  if (hasMismatches) {
    html += `<div class="mismatch-item" data-mismatch-type="mp-return-no-ms">
      <div class="stat-row mismatch-error">
        <span class="stat-label">↳ Возврат на площадке, нет в МС:</span>
        <span class="stat-value">${s.marketplaceReturnNoMs}</span>
      </div>
      ${buildMismatchChipsHtml(s.marketplaceReturnNoMsOrders)}
    </div>`

    html += `<div class="mismatch-item" data-mismatch-type="ms-return-no-mp">
      <div class="stat-row mismatch-warn">
        <span class="stat-label">↳ Возврат в МС, нет на площадке:</span>
        <span class="stat-value">${s.msReturnNoMarketplace}</span>
      </div>
      ${buildMismatchChipsHtml(s.msReturnNoMarketplaceOrders)}
    </div>`

    if (s.financialMismatchCount > 0) {
      html += `<div class="mismatch-item" data-mismatch-type="financial">
        <div class="stat-row mismatch-error">
          <span class="stat-label">↳ Сумма возврата не совпадает:</span>
          <span class="stat-value">${s.financialMismatchCount}</span>
        </div>
        ${buildMismatchChipsHtml(s.financialMismatchOrders)}
      </div>`
    }
  } else {
    html += `<div class="stat-row">
      <span class="stat-value mismatch-ok-text">✓ Нет расхождений</span>
    </div>`
  }

  // Информация о частичных возвратах (не является расхождением)
  if (s.partialReturnCount > 0) {
    html += `<div class="stat-row" style="margin-top:6px">
      <span class="stat-label">↳ Частичных возвратов:</span>
      <span class="stat-value">${s.partialReturnCount}</span>
    </div>`
  }

  html += '</div>'
  el.innerHTML = html
}

/**
 * Инициализирует делегированный обработчик кликов по блоку расхождений.
 * Клик по чипу кода — переход к строке этого заказа; клик по строке
 * расхождения (мимо чипов) — переход к первому коду в списке.
 * Таблица при этом НЕ фильтруется — калькулятор остаётся общим.
 *
 * @returns {void}
 */
function initMismatchClickHandler() {
  const container = document.getElementById('mismatchOutput')
  if (!container) return

  container.addEventListener('click', function (e) {
    // Сначала проверяем чип: у него собственный код заказа
    const chip = e.target.closest('[data-jump-shipment]')
    if (chip) {
      jumpToOrderRow(chip.dataset.jumpShipment)
      return
    }
    // Клик по строке расхождения — переходим к первому чипу этой строки
    const row = e.target.closest('[data-mismatch-type]')
    if (!row) return
    const firstChip = row.querySelector('.mismatch-chip[data-jump-shipment]')
    if (firstChip) {
      jumpToOrderRow(firstChip.dataset.jumpShipment)
    }
  })
}

/**
 * Прокручивает таблицу к строке заказа и временно подсвечивает её.
 * Переключает currentPage на страницу с заказом, перерисовывает таблицу,
 * затем scrollIntoView + подсветка классом .row-jump-highlight (снимается ~через 2с).
 * Если заказ не виден в отфильтрованном наборе (фильтр по дате) или строка
 * не найдена в DOM после перерисовки (realtime) — сообщение в статус, без срыва перехода.
 * Поиск строки идёт через сравнение dataset.shipment (без CSS-селектора),
 * чтобы коды с кавычками/спецсимволами не ломали запрос.
 *
 * @param {string} shipmentNum - Код заказа (shipmentNum)
 * @returns {void}
 */
function jumpToOrderRow(shipmentNum) {
  if (!shipmentNum) return

  const visible = getSortedOrders(getFilteredData())
  const idx = visible.findIndex(o => o.shipmentNum === shipmentNum)
  if (idx === -1) {
    showStatus(`Заказ ${shipmentNum} не виден в таблице (проверьте фильтр по дате)`)
    return
  }

  // Переходим на страницу, где лежит заказ, и перерисовываем таблицу
  currentPage = Math.floor(idx / PAGE_SIZE)
  renderTable()

  // Ищем уже отрисованную строку по data-shipment (сравнение значений — безопасно)
  const rows = document.querySelectorAll('#tableBody tr[data-shipment]')
  let tr = null
  for (let i = 0; i < rows.length; i++) {
    if (rows[i].dataset && rows[i].dataset.shipment === shipmentNum) {
      tr = rows[i]
      break
    }
  }
  // В realtime-режиме renderTable пропускает перерисовку — строки может не быть
  if (!tr) {
    showStatus(`Заказ ${shipmentNum} не найден в таблице после перерисовки (возможно, идёт realtime-сканирование)`)
    return
  }

  if (typeof tr.scrollIntoView === 'function') {
    tr.scrollIntoView({ behavior: 'smooth', block: 'center' })
  }
  tr.classList.add('row-jump-highlight')
  setTimeout(() => tr.classList.remove('row-jump-highlight'), 2000)
}

/**
 * Переключает раскрытие деталей строки «Текущего состояния».
 * Счётчик без списка не даёт понять, какие именно заказы имеются в виду.
 *
 * @param {'duplicates'|'review'} kind - Какой блок раскрыть
 * @returns {void}
 */
function toggleStatsDetails(kind) {
  if (!(kind in statsDetailsExpanded)) return
  statsDetailsExpanded[kind] = !statsDetailsExpanded[kind]
  renderCurrentStats(true)
}

/**
 * Строит таблицу деталей под строкой статистики: конкретные отправления
 * и причину, чтобы не искать их по всей таблице вручную.
 *
 * @param {'duplicates'|'review'} kind - Дубли в МС или требующие проверки
 * @param {Array<Object>} list - Отфильтрованные заказы
 * @returns {string} HTML блока деталей или ''
 */
function renderStatsDetails(kind, list) {
  const orders = (list || []).filter((o) => o && o.enabled)
  const money = (n) => {
    const value = Number(n) || 0
    return value ? value.toLocaleString('ru-RU') + ' ₽' : '-'
  }
  if (kind === 'duplicates') {
    const rows = orders
      .map((order) => ({ order, dup: getDuplicateInfo(order) }))
      .filter((x) => x.dup)
    if (rows.length === 0) return ''
    let html =
      '<div class="stat-details"><div class="stat-details-caption">Ozon разбил заказ на несколько отправлений, а в МС позиции остались в одном заказе — сумма задвоена. Исправьте в МойСклад.</div>'
    html +=
      '<table class="comparison-table"><thead><tr><th>Отправление</th><th>Заказ Ozon</th><th>В МС</th><th>Это отправление</th><th>Лишнее</th><th>Дублирует</th></tr></thead><tbody>'
    for (const { order, dup } of rows) {
      const jump = escapeHtml(order.shipmentNum)
      html +=
        `<tr><td><a href="#" class="stat-jump" data-jump-shipment="${jump}">${jump}</a></td>` +
        `<td>${escapeHtml(String(order.ozonOrderId || '—'))}</td>` +
        `<td>${money(dup.actual)}</td>` +
        `<td>${money(dup.expected)}</td>` +
        `<td class="value diff">${money(dup.excess)}</td>` +
        `<td>${escapeHtml(dup.duplicatesOf.join(', ') || '—')}</td></tr>`
    }
    html += '</tbody></table></div>'
    return html
  }

  const rows = orders
    .map((order) => ({ order, reason: getReviewReason(order) }))
    .filter((x) => x.reason)
  if (rows.length === 0) return ''
  let html = '<div class="stat-details"><div class="stat-details-caption">Отправления, по которым данные МС расходятся с ожидаемыми. Обновите строку ⟳ или проверьте вручную.</div>'
  html +=
    '<table class="comparison-table"><thead><tr><th>Отправление</th><th>Заказ МС</th><th>Сумма</th><th>Статус</th><th>Причина</th></tr></thead><tbody>'
  for (const { order, reason } of rows) {
    const jump = escapeHtml(order.shipmentNum)
    html +=
      `<tr><td><a href="#" class="stat-jump" data-jump-shipment="${jump}">${jump}</a></td>` +
      `<td>${escapeHtml(order.demandName || order.orderName || '—')}</td>` +
      `<td>${money(Number(order.sum) || 0)}</td>` +
      `<td>${escapeHtml(order.statusName || '—')}</td>` +
      `<td>${escapeHtml(reason)}</td></tr>`
  }
  html += '</tbody></table></div>'
  return html
}

/**
 * Делегированный клик по «Текущему состоянию»: раскрытие деталей
 * и переход к строке таблицы по клику на номер отправления.
 *
 * @returns {void}
 */
function initStatsDetailsClickHandler() {
  const container = document.getElementById('statsOutput')
  if (!container) return
  container.addEventListener('click', function (e) {
    const toggle = e.target.closest('[data-stats-toggle]')
    if (toggle) {
      toggleStatsDetails(toggle.dataset.statsToggle)
      return
    }
    const link = e.target.closest('[data-jump-shipment]')
    if (!link) return
    e.preventDefault()
    jumpToOrderRow(link.dataset.jumpShipment)
  })
}

/**
 * Отображает текущую статистику (выполненные/оставшиеся действия)
 * в правой колонке, включая калькулятор сумм.
 * При force=true обновляет даже в realtime режиме.
 *
 * @param {boolean} [force=false] - Принудительное обновление в realtime
 * @returns {void}
 */
function renderCurrentStats(force = false) {
  // Не перерисовываем таблицу в realtime режиме (кроме случая force)
  if (realtimeMode && !force) return

  try {
    const filteredOrders = getFilteredData() || []
    const stats = calculateStats(filteredOrders)
    const container = document.getElementById('statsOutput')
    if (!container) {
      return
    }

    const fmt = (n) => n.toLocaleString()
    const fmtSum = (n) => (n && n > 0 ? fmt(n) + ' ₽' : '-')
    // Для Возвратов - всегда показывать сумму (без прочерка)
    const fmtReturnSum = (n) => (n ? fmt(n) + ' ₽' : '-')

    const demandSum = stats.demandSum || 0
    const returnSum = stats.returnSum || 0
    const cancelledSum = stats.cancelledSum || 0
    const paymentSum = stats.paymentSum || 0
    const errorSum = stats.errorSum || 0
    const pendingSum = stats.pendingSum || 0
    const pendingCount = stats.pendingCount || 0
    const overpaidSum = stats.overpaidSum || 0
    const overpaidCount = stats.overpaidCount || 0
    const reviewCount = stats.reviewCount || 0
    const reviewSum = stats.reviewSum || 0
    const duplicateCount = stats.duplicateCount || 0
    const duplicateSum = stats.duplicateSum || 0
    const wbPayoutSum = stats.wbPayoutSum || 0
    const wbReturnSum = stats.wbReturnSum || 0

    // Формула: Оплачено + Возвраты + Отмены + К оплате − Возврат после оплаты.
    // Ошибки показываются справочно и в формулу не входят (они не движение денег).
    const totalAccounted = paymentSum + returnSum + cancelledSum + pendingSum - overpaidSum
    const isMatch = Math.abs(demandSum - totalAccounted) < 1
    const matchIcon = isMatch ? '✓' : '✗'
    const matchClass = isMatch ? 'success' : 'error'

    container.innerHTML = `
            <div class="stat-row"><span class="stat-label">Отгрузок:</span><span class="stat-value success">${stats.demandCount || 0}</span><span class="stat-sum">${fmtSum(demandSum)}</span></div>
            <div class="stat-row"><span class="stat-label">Оплачено:</span><span class="stat-value success">${stats.paymentCount || 0}</span><span class="stat-sum">${fmtSum(paymentSum)}</span></div>
            ${pendingSum > 0 ? `<div class="stat-row"><span class="stat-label">К оплате:</span><span class="stat-value">${pendingCount}</span><span class="stat-sum">${fmtSum(pendingSum)}</span></div>` : ''}
            ${overpaidSum > 0 ? `<div class="stat-row"><span class="stat-label">Возврат после оплаты:</span><span class="stat-value">${overpaidCount}</span><span class="stat-sum">${fmtSum(overpaidSum)}</span></div>` : ''}
            ${reviewCount > 0 ? `<div class="stat-row stat-row-clickable" data-stats-toggle="review" title="Показать отправления"><span class="stat-label">⚠ Требует проверки:</span><span class="stat-value" style="color:var(--warning)">${reviewCount}</span><span class="stat-sum">${fmtSum(reviewSum)} <span class="stat-toggle">${statsDetailsExpanded.review ? '▴' : '▾'}</span></span></div>${statsDetailsExpanded.review ? renderStatsDetails('review', filteredOrders) : ''}` : ''}
            ${duplicateCount > 0 ? `<div class="stat-row stat-row-clickable" data-stats-toggle="duplicates" title="Показать отправления"><span class="stat-label">⧉ Дубли в МС:</span><span class="stat-value" style="color:var(--error)">${duplicateCount}</span><span class="stat-sum">${fmtSum(duplicateSum)} <span class="stat-toggle">${statsDetailsExpanded.duplicates ? '▴' : '▾'}</span></span></div>${statsDetailsExpanded.duplicates ? renderStatsDetails('duplicates', filteredOrders) : ''}` : ''}
            <div class="stat-row"><span class="stat-label">Возвраты:</span><span class="stat-value">${stats.returnCount || 0}</span><span class="stat-sum">${fmtSum(returnSum)}</span></div>
            <div class="stat-row"><span class="stat-label">Отмены:</span><span class="stat-value">${stats.cancelledCount || 0}</span><span class="stat-sum">${fmtSum(cancelledSum)}</span></div>
            <div class="stat-row"><span class="stat-label">Ошибок:</span><span class="stat-value error">${stats.errorCount || 0}</span><span class="stat-sum">${fmtSum(errorSum)}</span></div>
            <div class="stat-row"><span class="stat-label">Не найден:</span><span class="stat-value">${stats.notFoundCount || 0}</span><span class="stat-sum">-</span></div>
            ${currentDuplicates > 0 ? `<div class="stat-row"><span class="stat-label">Дублей:</span><span class="stat-value duplicates">${currentDuplicates}</span><span class="stat-sum">-</span></div>` : ''}
            ${wbReturnSum > 0 ? `<div class="stat-row"><span class="stat-label">WB возврат:</span><span class="stat-value">${stats.wbReturnCount || 0}</span><span class="stat-sum wb-payout">${fmtSum(wbReturnSum)}</span></div>` : ''}
            ${wbPayoutSum > 0 ? `<div class="stat-row"><span class="stat-label">WB к выплате:</span><span class="stat-value">${stats.wbPayoutCount || 0}</span><span class="stat-sum wb-payout">${fmtSum(wbPayoutSum)}</span></div>` : ''}
            <div class="calculator">
                <div class="calc-divider"></div>
                <div class="calc-formula">
                    <span class="calc-sum">${fmtSum(paymentSum)}</span>
                    <span class="calc-op"> + </span>
                    <span class="calc-sum">${fmtSum(returnSum)}</span>
                    <span class="calc-op"> + </span>
                    <span class="calc-sum">${fmtSum(cancelledSum)}</span>
                    ${pendingSum > 0 ? `
                    <span class="calc-op"> + </span>
                    <span class="calc-sum">${fmtSum(pendingSum)}</span>` : ''}
                    ${overpaidSum > 0 ? `
                    <span class="calc-op"> − </span>
                    <span class="calc-sum">${fmtSum(overpaidSum)}</span>` : ''}
                </div>
                <div class="calc-formula">
                    <span class="calc-op">= </span>
                    <span class="calc-sum">${fmtSum(totalAccounted)}</span>
                    <span class="calc-op"> → </span>
                    <span class="calc-sum">${fmtSum(demandSum)}</span>
                    <span class="calc-icon ${matchClass}">${matchIcon}</span>
                </div>
                ${
  !isMatch
    ? `<div class="calc-formula">
                    <span class="calc-op">Разница: </span>
                    <span class="calc-sum">${fmtSum(Math.abs(demandSum - totalAccounted))}</span>
                </div>`
    : ''
}
            </div>
        `
    // ── render mismatch stats ──
    renderMismatchStats()
  } catch (e) {
    // ignore render errors
  }
}

// Last action stats for comparison
let lastActionStats = null

/**
 * Сохраняет текущую статистику как "до действия" для последующего сравнения.
 *
 * @returns {void}
 */
function saveLastActionStats() {
  lastActionStats = calculateStats()
}

/**
 * Отображает изменения статистики после выполненного действия
 * (сравнение "было → стало" для отгрузок, платежей, возвратов, отмен).
 *
 * @returns {void}
 */
function renderFinalStats() {
  const container = document.getElementById('statsFinalOutput')
  if (!container) return

  const now = calculateStats()
  const was = lastActionStats

  if (!was) {
    container.innerHTML = '<div class="stat-row"><span class="stat-label">Нет данных</span></div>'
    return
  }

  const fmt = (n) => n.toLocaleString()
  const fmtSum = (n) => (n && n > 0 ? fmt(n) + ' ₽' : '-')

  const diffCount = (label, wasVal, nowVal) => {
    const diffVal = nowVal - wasVal
    if (diffVal === 0) return ''
    const cls = diffVal > 0 ? 'success' : 'error'
    const arrow = diffVal > 0 ? '↑' : '↓'
    return `<div class="stat-row"><span class="stat-label">${label}:</span><span class="stat-value ${cls}">${fmt(wasVal)} → ${fmt(nowVal)} ${arrow}</span></div>`
  }

  const diffSum = (label, wasVal, nowVal) => {
    const diffVal = nowVal - wasVal
    if (diffVal === 0) return ''
    const cls = diffVal > 0 ? 'success' : 'error'
    const arrow = diffVal > 0 ? '↑' : '↓'
    return `<div class="stat-row"><span class="stat-label">${label}:</span><span class="stat-value ${cls}">${fmtSum(wasVal)} → ${fmtSum(nowVal)} ${arrow}</span></div>`
  }

  container.innerHTML = `
        <div class="stat-section-title">Изменения после действия:</div>
        ${diffCount('Отгрузок', was.demandCount, now.demandCount)}
        ${diffSum('Сумма отгрузок', was.demandSum, now.demandSum)}
        ${diffCount('Оплачено', was.paymentCount, now.paymentCount)}
        ${diffSum('Сумма оплат', was.paymentSum, now.paymentSum)}
        ${diffCount('Возвратов', was.returnCount, now.returnCount)}
        ${diffSum('Сумма возвратов', was.returnSum, now.returnSum)}
        ${diffCount('Отменено', was.cancelledCount, now.cancelledCount)}
        ${diffSum('Сумма отмен', was.cancelledSum, now.cancelledSum)}
    `
}

// Single order actions — передаём orderId (MC UUID из уже выполненного поиска)
/**
 * Создаёт платеж для заказа по номеру отгрузки.
 * Находит заказ в ordersData и делегирует createSingleAction.
 *
 * @async
 * @param {string} shipmentNum - Номер заказа
 * @returns {Promise<void>}
 */
async function createPaymentByNum(shipmentNum) {
  const order = ordersData.find(o => o.shipmentNum === shipmentNum)
  await createSingleAction(shipmentNum, 'payment', order?.orderId)
}

/**
 * Создаёт отгрузку для заказа по номеру отгрузки.
 *
 * @async
 * @param {string} shipmentNum - Номер заказа
 * @returns {Promise<void>}
 */
async function createDemandByNum(shipmentNum) {
  const order = ordersData.find(o => o.shipmentNum === shipmentNum)
  await createSingleAction(shipmentNum, 'demand', order?.orderId)
}

/**
 * Создаёт возврат для заказа по номеру отгрузки.
 *
 * @async
 * @param {string} shipmentNum - Номер заказа
 * @returns {Promise<void>}
 */
/**
 * Создаёт возврат по номеру отгрузки.
 * Если у заказа Ozon несколько товаров — показывает модалку выбора.
 *
 * @async
 * @param {string} shipmentNum - Номер отправления
 * @returns {Promise<void>}
 */
function createReturnByNum(shipmentNum) {
  const order = ordersData.find(o => o.shipmentNum === shipmentNum)

  // Для Ozon с несколькими товарами — показываем модалку выбора
  if (order?.ozonProducts?.length > 1) {
    showReturnProductModal(shipmentNum, order)
    return
  }

  // Для остальных случаев — сразу создаём возврат
  createSingleAction(shipmentNum, 'return', order?.orderId)
}

/**
 * Показывает модальное окно выбора товаров для возврата Ozon.
 * Если товар уже есть в возвратах — предотмечен.
 *
 * @param {string} shipmentNum - Номер отправления
 * @param {Object} order - Объект заказа из ordersData
 * @returns {void}
 */
function showReturnProductModal(shipmentNum, order) {
  const modal = document.getElementById('returnProductModal')
  const listEl = document.getElementById('returnProductList')
  const okBtn = document.getElementById('returnProductOk')
  const cancelBtn = document.getElementById('returnProductCancel')
  const descEl = document.getElementById('returnProductDesc')

  if (!modal || !listEl) return

  // offer_id из возвратов (чтобы предотметить)
  const returnedOfferIds = new Set(
    (order.ozonReturns || []).map(function(r) { return String(r.offer_id) })
  )

  // Строим список товаров
  listEl.innerHTML = ''
  const products = order.ozonProducts || []
  descEl.textContent = 'Заказ №' + (order.ozonOrderId || order.orderName || '') + ' — ' + products.length + ' товаров. Выберите, какие вернуть:'

  var checkboxes = []
  products.forEach(function(prod, idx) {
    var offerId = prod.offer_id || ''
    var isReturned = returnedOfferIds.has(String(offerId))
    var row = document.createElement('label')
    row.style.cssText = 'display:flex;align-items:center;gap:10px;padding:8px 6px;border-bottom:1px solid #333;cursor:pointer;'
    row.title = isReturned ? 'Уже есть возврат (предотмечен)' : ''

    var cb = document.createElement('input')
    cb.type = 'checkbox'
    cb.checked = isReturned
    cb.dataset.offerId = offerId
    cb.style.cssText = 'width:18px;height:18px;accent-color:#e74c3c;flex-shrink:0;'

    var info = document.createElement('span')
    info.style.cssText = 'flex:1;color:#e0e0e0;font-size:14px;'
    info.textContent = (prod.name || 'Товар ' + (idx + 1)) +
      (offerId ? ' (' + offerId + ')' : '') +
      (prod.price ? ' — ' + Number(prod.price).toLocaleString() + ' ₽' : '')

    row.appendChild(cb)
    row.appendChild(info)
    if (isReturned) {
      var badge = document.createElement('span')
      badge.textContent = '(возврат)'
      badge.style.cssText = 'font-size:11px;color:#e67e22;background:rgba(230,126,34,0.15);padding:2px 8px;border-radius:4px;white-space:nowrap;'
      row.appendChild(badge)
    }
    listEl.appendChild(row)
    checkboxes.push(cb)
  })

  // Обновляем состояние кнопки
  function updateOkButton() {
    var checked = checkboxes.some(function(cb) { return cb.checked })
    okBtn.disabled = !checked
  }
  checkboxes.forEach(function(cb) {
    cb.addEventListener('change', updateOkButton)
  })
  updateOkButton()

  // Отвязываем старые обработчики (чтобы не множились)
  var newOk = okBtn.cloneNode(true)
  okBtn.parentNode.replaceChild(newOk, okBtn)
  var newCancel = cancelBtn.cloneNode(true)
  cancelBtn.parentNode.replaceChild(newCancel, cancelBtn)

  // Навешиваем новые
  newOk.addEventListener('click', function() {
    modal.classList.remove('show')
    var selectedItems = checkboxes
      .filter(function(cb) { return cb.checked })
      .map(function(cb) { return cb.dataset.offerId })
      .filter(function(id) { return id })
    if (selectedItems.length > 0) {
      createReturnWithItems(shipmentNum, order?.orderId, selectedItems)
    }
  })

  newCancel.addEventListener('click', function() {
    modal.classList.remove('show')
  })

  modal.addEventListener('click', function onOverlay(e) {
    if (e.target === modal) {
      modal.classList.remove('show')
      modal.removeEventListener('click', onOverlay)
    }
  }, { once: true })

  modal.classList.add('show')
}

/**
 * Создаёт возврат с выбранными товарами через API.
 *
 * @async
 * @param {string} shipmentNum - Номер отправления
 * @param {string|null} orderId - ID заказа в МС
 * @param {string[]} selectedItems - Список выбранных offer_id
 * @returns {Promise<void>}
 */
async function createReturnWithItems(shipmentNum, orderId, selectedItems) {
  const token = saveToken()
  if (!token) {
    alert('Введите токен API')
    return
  }

  showProgress(true)

  try {
    const response = await fetch('/api/create-return', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-API-Token': token },
      body: JSON.stringify({ shipmentNum, orderId, selectedItems })
    })

    const data = await response.json()

    if (data.error) {
      hideProgress(false, 'Ошибка')
      await saveOrderAction(shipmentNum, 'return_error', data.error)
      alert('Ошибка: ' + data.error)
    } else {
      hideProgress(true, 'Возврат создан')
      await saveOrderAction(shipmentNum, 'return_created', data.returnName)

      // Обновляем статус заказа в таблице
      const orderIndex = ordersData.findIndex(function(o) { return o.shipmentNum === shipmentNum })
      if (orderIndex !== -1) {
        ordersData[orderIndex].hasReturn = true
        ordersData[orderIndex].statusName = 'Возврат'
        ordersData[orderIndex].returnSum = data.returnSum || 0
        ordersData[orderIndex].lastAction = 'return_created'
        saveOrderAction(shipmentNum, 'return_created', data.returnName, {
          returnSum: data.returnSum || 0
        })
        renderTable()
        updateTotals()
        renderCurrentStats()
        renderFinalStats()
      }
    }
  } catch (e) {
    hideProgress(false, 'Ошибка: ' + e.message)
  }
}

/**
 * Отменяет заказ по номеру отгрузки.
 *
 * @async
 * @param {string} shipmentNum - Номер заказа
 * @returns {Promise<void>}
 */
async function cancelOrderByNum(shipmentNum) {
  const order = ordersData.find(o => o.shipmentNum === shipmentNum)
  await createSingleAction(shipmentNum, 'cancel', order?.orderId)
}

/**
 * Создаёт частичный платёж для заказа (если есть частичный возврат).
 *
 * @async
 * @param {string} shipmentNum - Номер заказа
 * @returns {Promise<void>}
 */
async function createPartialPaymentByNum(shipmentNum) {
  const order = ordersData.find(o => o.shipmentNum === shipmentNum)
  await createSingleAction(shipmentNum, 'partial_payment', order?.orderId)
}

/**
 * Печатает стикер для товара по коду (через API МойСклад).
 * Открывает PDF в новом окне или скачивает через blob URL.
 * Показывает таймер ожидания в блоке "После действий".
 *
 * @async
 * @param {string} code - Код товара в МойСклад
 * @returns {Promise<void>}
 */
async function printSticker(code) {
  const token = loadToken()
  if (!token) {
    showStatus('Ошибка: Токен не найден. Нажмите "Токены" в шапке.')
    return
  }

  // Show timer in "After action stats" block
  const statsOutput = document.getElementById('statsFinalOutput')
  const statsFinal = document.querySelector('.stats-final')
  if (statsOutput && statsFinal) {
    statsFinal.classList.remove('idle')
    statsOutput.innerHTML = `
      <div class="terminal-line info">Генерация PDF стикера...</div>
      <div class="terminal-line time-line">Время: <span id="pdfTimer">0:00</span></div>
      <div class="terminal-status">
        <div class="terminal-status-dot pulse"></div>
        <span>Ожидание МойСклад</span>
      </div>
    `

    // Start timer
    let seconds = 0
    const timerInterval = setInterval(() => {
      seconds++
      const minutes = Math.floor(seconds / 60)
      const secs = seconds % 60
      const timerEl = document.getElementById('pdfTimer')
      if (timerEl) {
        timerEl.textContent = `${minutes}:${secs < 10 ? '0' : ''}${secs}`
      }
    }, 1000)

    try {
      const response = await fetch('/api/print-sticker', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-API-Token': token
        },
        body: JSON.stringify({ code })
      })

      clearInterval(timerInterval)

      // Check response type
      const contentType = response.headers.get('content-type') || ''

      if (contentType.includes('application/pdf')) {
        // Server returned PDF directly - create blob URL and open
        const blob = await response.blob()
        const pdfUrl = URL.createObjectURL(blob)
        window.open(pdfUrl, '_blank')

        // Clean up blob URL after some time
        setTimeout(() => URL.revokeObjectURL(pdfUrl), 60000)

        statsOutput.innerHTML = `
          <div class="terminal-line success">PDF стикера готов</div>
          <div class="terminal-line">Открыт в новом окне</div>
        `
        setTimeout(() => {
          statsFinal.classList.add('idle')
        }, 3000)
      } else {
        // Server returned JSON
        const data = await response.json()

        if (data.pdfUrl) {
          // Open PDF in new tab - MoySklad generates and hosts the file
          window.open(data.pdfUrl, '_blank')
          statsOutput.innerHTML = `
            <div class="terminal-line success">PDF стикера готов</div>
            <div class="terminal-line">Открыт в новом окне</div>
          `
          setTimeout(() => {
            statsFinal.classList.add('idle')
          }, 3000)
        } else {
          console.error('Print error:', data.error)
          statsOutput.innerHTML = `
            <div class="terminal-line error">Ошибка: ${data.error}</div>
          `
        }
      }
    } catch (e) {
      clearInterval(timerInterval)
      console.error('Network error printing sticker:', e.message)
      statsOutput.innerHTML = `
        <div class="terminal-line error">Сетевая ошибка: ${e.message}</div>
      `
    }
  } else {
    // Fallback if elements not found
    try {
      const response = await fetch('/api/print-sticker', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-API-Token': token
        },
        body: JSON.stringify({ code })
      })

      // Check response type
      const contentType = response.headers.get('content-type') || ''

      if (contentType.includes('application/pdf')) {
        // Server returned PDF directly
        const blob = await response.blob()
        const pdfUrl = URL.createObjectURL(blob)
        window.open(pdfUrl, '_blank')
        setTimeout(() => URL.revokeObjectURL(pdfUrl), 60000)
      } else {
        // Server returned JSON
        const data = await response.json()

        if (data.pdfUrl) {
          window.open(data.pdfUrl, '_blank')
        } else {
          console.error('Print error:', data.error)
        }
      }
    } catch (e) {
      console.error('Network error printing sticker:', e.message)
    }
  }
}

/**
 * Выполняет единичное действие над заказом (платёж/отгрузка/возврат/отмена).
 * Отправляет POST-запрос на соответствующий endpoint и обновляет состояние
 * заказа в ordersData и DOM.
 *
 * @async
 * @param {string} shipmentNum - Номер заказа
 * @param {string} actionType - Тип действия (demand, payment, return, cancel, partial_payment)
 * @param {string} [orderId] - UUID заказа в МойСклад (опционально)
 * @returns {Promise<void>}
 */
async function createSingleAction(shipmentNum, actionType, orderId) {
  const token = saveToken()
  if (!token) {
    alert('Введите токен API')
    return
  }

  showProgress(true)

  // Правильное маппирование endpoint-ов
  const endpointMap = {
    demand: '/api/create-demand',
    payment: '/api/create-payment',
    return: '/api/create-return',
    cancel: '/api/cancel-order',
    partial_payment: '/api/create-partial-payment'
  }
  const endpoint = endpointMap[actionType] || `/api/create-${actionType}`

  try {
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-API-Token': token },
      body: JSON.stringify({ shipmentNum, orderId })
    })

    const data = await response.json()

    if (data.error) {
      hideProgress(false, 'Ошибка')
      await saveOrderAction(shipmentNum, `${actionType}_error`, data.error)
      alert('Ошибка: ' + data.error)
    } else {
      const successNames = {
        payment: 'Платёж',
        demand: 'Отгрузка',
        return: 'Возврат',
        cancel: 'Заказ',
        partial_payment: 'Частичный платёж'
      }
      const resultName = data.paymentName || data.demandName || data.returnName || 'успешно'
      hideProgress(true, `${successNames[actionType]} создан`)
      await saveOrderAction(shipmentNum, `${actionType}_created`, resultName)

      // Обновляем статус заказа прямо в таблице
      const orderIndex = ordersData.findIndex((o) => o.shipmentNum === shipmentNum)
      if (orderIndex !== -1) {
        if (actionType === 'payment') {
          ordersData[orderIndex].hasPayment = true
          ordersData[orderIndex].statusName = 'Оплачен'
          ordersData[orderIndex].paid = ordersData[orderIndex].sum
        } else if (actionType === 'demand') {
          ordersData[orderIndex].hasDemand = true
          ordersData[orderIndex].statusName = 'Отгрузка создана'
          saveOrderAction(data.shipmentNum, 'demand_created', data.demandName)
        } else if (actionType === 'return') {
          ordersData[orderIndex].hasReturn = true
          ordersData[orderIndex].statusName = 'Возврат'
          ordersData[orderIndex].returnSum = data.returnSum || 0
          saveOrderAction(data.shipmentNum, 'return_created', data.returnName, {
            returnSum: data.returnSum || 0
          })
        } else if (actionType === 'cancel') {
          ordersData[orderIndex].isCancelled = true
          ordersData[orderIndex].statusName = 'Отменён'
          // Сохраняем сумму отмены (вся сумма заказа)
          ordersData[orderIndex].cancelledSum = ordersData[orderIndex].sum || 0
          saveOrderAction(data.shipmentNum, 'order_cancelled', 'ok', {
            cancelledSum: ordersData[orderIndex].sum || 0
          })
        } else if (actionType === 'partial_payment') {
          ordersData[orderIndex].hasPayment = true
          ordersData[orderIndex].statusName = 'Частичная отмена'
          ordersData[orderIndex].paid =
            data.paymentSum || ordersData[orderIndex].sum - (ordersData[orderIndex].returnSum || 0)
          ordersData[orderIndex].paymentName = data.paymentName || null
          saveOrderAction(data.shipmentNum, 'partial_payment_created', data.paymentName, {
            returnSum: ordersData[orderIndex].returnSum || 0,
            paymentSum: ordersData[orderIndex].paid,
            paid: ordersData[orderIndex].paid,
            hasPayment: true,
            statusName: 'Частичная отмена'
          })
        }
        ordersData[orderIndex].lastAction = `${actionType}_created`

        renderTable()
        updateTotals()
        renderCurrentStats()
        renderFinalStats()
      }
      if (data.statusWarning) showStatus('Предупреждение: ' + data.statusWarning)
    }
  } catch (e) {
    hideProgress(false, 'Ошибка: ' + e.message)
  }
}

/**
 * Обновляет данные конкретных заказов после массовой операции.
 * Подключается к SSE-потоку /api/process/stream и заменяет устаревшие
 * данные в ordersData свежими с сервера.
 *
 * @async
 * @param {string[]} numbers - Массив номеров заказов для обновления
 * @returns {Promise<void>}
 */
async function refreshSpecificOrders(numbers) {
  const token = loadToken()
  if (!token || numbers.length === 0) return

  const numbersParam = encodeURIComponent(numbers.join(','))
  const url = `/api/process/stream?token=${encodeURIComponent(token)}&numbers=${numbersParam}`

  try {
    const response = await fetch(url)
    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''

    while (true) {
      const { done, value } = await reader.read()
      if (done) break

      buffer += decoder.decode(value, { stream: true })
      const lines = buffer.split('\n')
      buffer = lines.pop() || ''

      for (const line of lines) {
        if (line.startsWith('data: ')) {
          try {
            const data = JSON.parse(line.slice(6))
            if (data.type === 'progress') {
              const order = data.order
              // Заменяем в ordersData СВЕЖИМИ данными
              const index = ordersData.findIndex((o) => o.shipmentNum === order.shipmentNum)
              if (index !== -1) {
                ordersData[index] = { ...ordersData[index], ...order, enabled: true }
              }
            }
          } catch (e) {}
        }
      }
    }

    // Перерисовываем с актуальными данными
    realtimeMode = false
    renderTable()
    updateTotals()
    renderCurrentStats()
  } catch (e) {
    console.error('Refresh error:', e)
  }
}

/**
 * Обновляет одну строку таблицы по номеру отправления.
 * Вызывает API для проверки одного заказа и заменяет только его строку в DOM.
 *
 * @async
 * @param {string} shipmentNum - Номер отправления
 * @returns {Promise<void>}
 */
async function refreshOrderRow(shipmentNum) {
  const token = loadToken()
  if (!token) return

  const btn = document.querySelector(`.refresh-row-btn[data-shipment="${shipmentNum}"]`)
  if (btn) {
    btn.classList.add('rotating')
    btn.disabled = true
  }

  try {
    const response = await fetch('/api/process', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-token': token
      },
      body: JSON.stringify({ numbers: [shipmentNum] })
    })

    const result = await response.json()
    if (result.error) throw new Error(result.error)

    const freshOrder = result.orders?.[0]
    if (!freshOrder) return

    // Обновляем данные в ordersData
    const index = ordersData.findIndex(o => o.shipmentNum === shipmentNum)
    if (index !== -1) {
      const refreshedOrder = { ...ordersData[index], ...freshOrder, enabled: true }
      const previousAction = ordersData[index].lastAction
      const resolvedAction = previousAction?.endsWith('_error')
        ? getResolvedAction(previousAction, freshOrder)
        : null
      if (resolvedAction && (!freshOrder.lastAction || freshOrder.lastAction === previousAction)) {
        const paymentResolved = resolvedAction === 'payment_created' ||
          resolvedAction === 'partial_payment_created'
        const resolvedState = {
          sum: freshOrder.sum,
          paid: freshOrder.paid,
          hasPayment: paymentResolved ? true : freshOrder.hasPayment,
          hasDemand: freshOrder.hasDemand,
          hasReturn: freshOrder.hasReturn,
          isCancelled: freshOrder.isCancelled,
          statusName: freshOrder.statusName,
          returnSum: freshOrder.returnSum,
          ...(paymentResolved ? { paymentSum: freshOrder.paid } : {})
        }
        const saved = await saveOrderAction(
          shipmentNum,
          resolvedAction,
          freshOrder.paymentName || freshOrder.demandName || freshOrder.returnName || '',
          resolvedState
        )
        if (saved) {
          refreshedOrder.lastAction = resolvedAction
          delete refreshedOrder.lastResult
        }
      }
      // Данные из МС пришли без ошибки, но lastAction хранит старый *_error.
      // Снимаем устаревший флаг, иначе «Требует проверки» останется висеть
      // даже когда в МС всё в порядке.
      if (
        refreshedOrder.lastAction?.endsWith('_error') &&
        !String(refreshedOrder.statusName || '').includes('Ошибка')
      ) {
        refreshedOrder.lastAction = 'checked'
        delete refreshedOrder.lastResult
        await saveOrderAction(shipmentNum, 'checked', '', {
          statusName: refreshedOrder.statusName,
          sum: refreshedOrder.sum,
          paid: refreshedOrder.paid,
          hasPayment: refreshedOrder.hasPayment,
          hasDemand: refreshedOrder.hasDemand,
          hasReturn: refreshedOrder.hasReturn,
          isCancelled: refreshedOrder.isCancelled,
          returnSum: refreshedOrder.returnSum,
        })
      }

      ordersData[index] = refreshedOrder
      realtimeMode = false // снимаем SSE-блокировку для обновления статистики

      // Точечно заменяем строку без пересортировки: обновлённая строка
      // остаётся на том же месте и подсвечивается (row-updated).
      // Полный рендер нужен только если строка не видна (другая страница/фильтр).
      computeOzonDuplicates()
      const updatedInPlace = syncOrderRow(shipmentNum)
      if (!updatedInPlace) {
        renderTable()
      }

      // Если строка сменила статус и это был статус, поднятый наверх,
      // цель сортировки исчезла — пересортировываем, чтобы заголовок не врал.
      if (currentSort.column === 'statusName') {
        const statuses = getStatusOrder()
        if (currentSort.statusTarget && !statuses.includes(currentSort.statusTarget)) {
          currentSort.statusTarget = statuses[0] ?? null
          renderTable()
          updateSortIndicators()
        }
      }

      updateTotals(true)
      renderCurrentStats(true)
      renderFinalStats()

      // Пересчитываем сохранённое сравнение: повторное открытие модала
      // должно использовать обновлённую строку, а не старый результат.
      if (window._reportMap) {
        window._lastComparisonResult = compareWithReport(window._reportMap)
        renderComparisonPanel(window._lastComparisonResult)
      }
    }
  } catch (e) {
    console.error('Ошибка обновления:', e)
  } finally {
    if (btn) {
      btn.classList.remove('rotating')
      btn.disabled = false
    }
  }
}

/**
 * Возвращает успешное действие, если свежие данные подтверждают устранение ошибки.
 * @param {string} action - Последнее действие с суффиксом _error
 * @param {Object} order - Свежий результат проверки заказа
 * @returns {string|null} Подтверждённое действие либо null
 */
function getResolvedAction(action, order) {
  switch (action) {
  case 'payment_error': {
    const sum = Number(order.sum)
    const paid = Number(order.paid)
    return Number.isFinite(sum) && Number.isFinite(paid) && sum > 0 && paid >= sum - 0.01
      ? 'payment_created'
      : null
  }
  case 'partial_payment_error': {
    const sum = Number(order.sum)
    const returnSum = Number(order.returnSum)
    const paid = Number(order.paid)
    const target = sum - returnSum
    return Number.isFinite(sum) && Number.isFinite(returnSum) && Number.isFinite(paid) &&
      target > 0 && paid >= target - 0.01
      ? 'partial_payment_created'
      : null
  }
  case 'demand_error':
    return order.hasDemand ? 'demand_created' : null
  case 'return_error':
    return order.hasReturn ? 'return_created' : null
  case 'cancel_error':
    return order.isCancelled ? 'order_cancelled' : null
  default:
    return null
  }
}

/**
 * Отличает ошибку частичного платежа в batch от ошибки полного платежа.
 * @param {string} action - Тип batch-действия
 * @param {Object} order - Заказ со скана
 * @returns {string} Имя действия для сохранения ошибки
 */
function getActionErrorName(action, order) {
  const partialPayment = action === 'payment' &&
    Number(order.returnSum) > 0 && Number(order.returnSum) < Number(order.sum)
  return partialPayment ? 'partial_payment_error' : `${action}_error`
}

/**
 * Заменяет одну строку в #tableBody без перерисовки всей таблицы.
 *
 * @param {Object} order - Обновлённые данные заказа
 * @param {number} index - Индекс в ordersData
 */
function updateSingleRow(order, index) {
  const tbody = document.getElementById('tableBody')
  if (!tbody) return

  const existingTr = tbody.querySelector(`tr[data-shipment="${order.shipmentNum}"]`)
  if (!existingTr) return

  const newTr = buildSingleRow(order, index)
  existingTr.replaceWith(newTr)
}

/**
 * Создаёт DOM-элемент строки таблицы для одного заказа.
 *
 * @param {Object} order - Данные заказа
 * @param {number} index - Индекс в ordersData
 * @returns {HTMLTableRowElement}
 */
function buildSingleRow(order, index) {
  const tr = document.createElement('tr')
  tr.dataset.shipment = order.shipmentNum
  if (order.srid) tr.dataset.srid = order.srid
  if (order.lastChangeDate) tr.dataset.lastChangeDate = order.lastChangeDate

  const statusName = order.statusName || ''
  let cssClass = getOrderStatusClass(order)

  if (order.lastAction && order.lastAction.includes('_error')) {
    cssClass = 'status-error'
    tr.classList.add('row-error')
  }
  if (order.foundBy === 'name') tr.classList.add('row-by-name')

  const displayText = statusName || 'Новый'
  const statusDisplay = '<span class="' + cssClass + '">' + displayText + '</span>'
  const refreshBtn = `<button class="refresh-row-btn" data-shipment="${order.shipmentNum}" onclick="refreshOrderRow('${order.shipmentNum}')" title="Обновить">⟳</button>`

  const demandDisplay = order.demandName
    ? `<span class="demand-code">${order.demandName}</span>`
    : '<span class="status-no">—</span>'
  const paymentDisplay = order.paid
    ? `<span class="payment-sum">${order.paid} ₽</span>`
    : '<span class="status-no">—</span>'
  let returnDisplay = ''
  if (order.hasReturn) {
    returnDisplay += `<span class="payment-sum">${order.returnSum} ₽</span>`
  } else {
    returnDisplay += '<span class="status-no">—</span>'
  }

  const ozonReturnLine = order.ozonReturnInfo
    ? `<br><span class="status-return" style="font-size:0.85em">${order.ozonReturnInfo}</span>`
    : ''
  const ozonStatusLine = order.ozonStatus
    ? `<br><span style="font-size:0.85em;${(order.ozonStatus === 'Доставлен' || order.ozonStatus === 'Доставляется') ? 'color:var(--success)' : order.ozonStatus === 'Доставлен → Возврат' ? 'color:var(--warning)' : 'color:var(--text-muted)'}">${order.ozonStatus} (Ozon)</span>`
    : ''
  const wbLine = order.wbReturnInfo
    ? `<br><span class="status-return" style="font-size:0.85em">${order.wbReturnInfo}</span>`
    : ''
  const wbStatusLine = order.wbStatus && order.marketplace === 'wb'
    ? `<br><span style="font-size:0.85em;${
        order.wbStatus === 'delivered' || order.wbStatus === 'sale'
          ? 'color:var(--success)'
          : order.wbStatus === 'cancelled' || order.wbStatus === 'cancel'
            ? 'color:var(--error)'
            : 'color:var(--text-muted)'
      }">${WB_STATUS_MAP[order.wbStatus] || order.wbStatus} (WB)</span>`
    : ''

  const storeDisplay = order.storeName
    ? `<span>${esc(order.storeName)}</span>`
    : '<span class="status-no">—</span>'

  const displayDate = order.orderMoment || order.wbCompletedDt || order.wbOrderDt || ''

  let numSub = ''
  if (order.barcode) {
    numSub = `<br><span style="font-size:0.85em">Ozon: ${esc(order.barcode)}</span>`
  } else if (order.wbStickerId) {
    numSub = `<br><span style="font-size:0.85em">Стикер: ${esc(order.wbStickerId)}</span>`
  }

  tr.innerHTML = `
    <td><input type="checkbox" ${order.enabled ? 'checked' : ''} onchange="toggleEnabled(${index}, this)"></td>
    <td class="order-num">${esc(order.extractedShipmentNum || order.shipmentNum)}${numSub}</td>
    <td class="order-name-cell">${esc(order.orderName || '—')}</td>
    <td>${esc(order.sum)} ₽${order.wbForPay > 0 ? `<br><span class="price-wb">К выплате: ${esc(Number(order.wbForPay).toLocaleString('ru-RU'))} ₽</span>` : ''}</td>
    <td>${demandDisplay}</td>
    <td>${paymentDisplay}</td>
    <td>${returnDisplay}</td>
    <td>${statusDisplay}${refreshBtn}${ozonStatusLine}${ozonReturnLine}${wbStatusLine}${wbLine}</td>
    <td>${storeDisplay}</td>
    <td class="date-cell">${formatDate(displayDate)}</td>
    <td class="action-cell">${getRowActions(order, index)}</td>
  `

  if (order.returnType === 'Брак') tr.classList.add('row-defect')
  return tr
}

/**
 * Массовая операция с SSE streaming (создание отгрузок/платежей/возвратов/отмен).
 * Отправляет POST /api/batch/stream с checkData, обрабатывает прогресс в realtime.
 * Содержит цикл чтения SSE-событий с обновлением статусов и перерисовкой.
 *
 * @async
 * @param {string} actionType - Тип действия (demand, payment, return, cancel)
 * @returns {Promise<void>}
 */
async function batchAction(actionType) {
  const token = saveToken()
  if (!token) {
    alert('Введите токен API')
    return
  }

  const actionNames = {
    demand: 'отгрузки',
    payment: 'платежи',
    return: 'возвраты',
    cancel: 'отмены'
  }
  if (!(await showConfirm(`Создать ${actionNames[actionType]} для отмеченных?`))) return

  const filtered = getFilteredData()
  const orders = filtered.filter((o) => o.enabled)
  if (orders.length === 0) {
    alert('Нет отмеченных заказов')
    return
  }

  showProgress(true)
  const numbers = orders.map((o) => o.shipmentNum)

  // Запускаем секундомер и показываем блок
  hideFinalStats(true)
  startOperationTimer()

  // Добавляем анимацию сканирования
  document.querySelector('.stats-final').classList.add('scanning')

  // Очищаем таблицу и показываем строки в реальном времени
  const tbody = document.getElementById('tableBody')
  tbody.innerHTML = ''
  currentPage = 0

  // Включаем realtime режим
  realtimeMode = true

  // Батчер UI-обновлений прогресса (см. checkNumbers) — доступен в finally
  let batchUi = null

  try {
    // Создаём AbortController и AbortId для сервера
    currentController = new AbortController()
    const abortId = Math.random().toString(36).substring(2, 15)
    window.__currentAbortId = abortId

    // ── POST с checkData (результаты первого сканирования) ──
    // Раньше был GET /api/batch/stream?numbers=...&action=...&abortId=...
    // Сервер делал повторный re-check всех заказов (~4-5 API-запросов на заказ).
    // Теперь POST передаёт checkData — данные уже получены при "Сканировать",
    // сервер использует их напрямую, экономя ~8000-10000 запросов на 2000 заказов.
    // POST вместо GET выбран из-за большого объёма checkData (не влезает в URL).
    const body = {
      token,
      numbers,
      action: actionType,
      abortId,
      checkData: orders.map((o) => ({
        shipmentNum: o.shipmentNum,
        orderId: o.orderId,
        statusName: o.statusName,
        canPayment: o.canPayment ?? (o.hasDemand && !o.hasPayment && !o.isCancelled && (!o.hasReturn || (o.returnSum && o.returnSum < o.sum)) && !o.returnType),
        canDemand: o.canDemand ?? (!o.hasDemand && !o.isCancelled),
        canReturn: o.canReturn ?? (o.hasDemand && !o.hasReturn && !o.isCancelled),
        canCancel: o.canCancel ?? (!o.hasDemand && !o.isCancelled),
        demandName: o.demandName,
        orderName: o.orderName,
        sum: o.sum,
        paid: o.paid
      }))
    }
    const url = '/api/batch/stream'

    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: currentController.signal
    })

    if (!response.ok) {
      const errData = await response.json()
      hideProgress(false, errData.error || 'Ошибка')
      document.querySelector('.stats-final')?.classList.remove('scanning')
      return
    }

    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''

    let created = 0
    let skipped = 0
    let errors = 0

    // Отрисовка прогресса батчем через rAF (не чаще кадра), как в checkNumbers.
    // Мутации ordersData/saveOrderAction остаются синхронными на каждом событии.
    let pendingRows = []
    let lastProgress = null
    batchUi = createBatchedUi(() => {
      try {
        if (lastProgress) {
          const stats = lastProgress.stats || { created, skipped, errors }
          document.getElementById('statusText').textContent =
            `Обработано ${lastProgress.index}/${lastProgress.total} (${stats.created} создано)`
        }
        for (const row of pendingRows) appendOrderRow(row)
        renderCurrentStats(true)
      } finally {
        // Очередь очищается даже при исключении в рендере (см. checkNumbers)
        pendingRows = []
      }
    })

    while (true) {
      const { done, value } = await reader.read()
      if (done) break

      buffer += decoder.decode(value, { stream: true })

      const lines = buffer.split('\n')
      buffer = lines.pop() || ''

      for (const line of lines) {
        if (line.startsWith('data: ')) {
          try {
            const data = JSON.parse(line.slice(6))

            if (data.type === 'progress') {
              const result = data.result
              const orderIndex = ordersData.findIndex((o) => o.shipmentNum === result.shipmentNum)
              if (orderIndex === -1) continue

              if (result.status === 'created') {
                created++
                if (actionType === 'demand') {
                  ordersData[orderIndex].hasDemand = true
                  ordersData[orderIndex].statusName = 'Отгрузка создана'
                  ordersData[orderIndex].lastAction = 'demand_created'
                  ordersData[orderIndex].demandName = result.demandName || null
                  saveOrderAction(result.shipmentNum, 'demand_created', result.demandName)
                } else if (actionType === 'payment') {
                  ordersData[orderIndex].hasPayment = true
                  const paymentSum = result.paymentSum ?? ordersData[orderIndex].sum
                  const isPartialPayment = Number(paymentSum) < Number(ordersData[orderIndex].sum)
                  ordersData[orderIndex].statusName = isPartialPayment ? 'Частичная отмена' : 'Оплачен'
                  ordersData[orderIndex].paid = paymentSum
                  const paymentAction = isPartialPayment ? 'partial_payment_created' : 'payment_created'
                  ordersData[orderIndex].lastAction = paymentAction
                  ordersData[orderIndex].paymentName = result.paymentName || null
                  saveOrderAction(result.shipmentNum, paymentAction, result.paymentName, {
                    paymentSum,
                    paid: paymentSum,
                    hasPayment: true,
                    statusName: ordersData[orderIndex].statusName
                  })
                  if (result.statusWarning) {
                    showStatus('Предупреждение: ' + result.statusWarning)
                  }
                } else if (actionType === 'return') {
                  ordersData[orderIndex].hasReturn = true
                  ordersData[orderIndex].statusName = 'Возврат'
                  ordersData[orderIndex].lastAction = 'return_created'
                  ordersData[orderIndex].returnName = result.returnName || null
                  ordersData[orderIndex].returnSum = result.returnSum || 0
                  saveOrderAction(result.shipmentNum, 'return_created', result.returnName, {
                    returnSum: result.returnSum || 0
                  })
                } else if (actionType === 'cancel') {
                  ordersData[orderIndex].isCancelled = true
                  ordersData[orderIndex].statusName = 'Отменён'
                  ordersData[orderIndex].lastAction = 'order_cancelled'
                  ordersData[orderIndex].cancelledSum = ordersData[orderIndex].sum || 0
                  saveOrderAction(result.shipmentNum, 'order_cancelled', 'success', {
                    cancelledSum: ordersData[orderIndex].sum || 0
                  })
                } else if (actionType === 'partial_payment') {
                  ordersData[orderIndex].hasPayment = true
                  ordersData[orderIndex].statusName = 'Частичная отмена'
                  ordersData[orderIndex].paid =
                    result.paymentSum ||
                    ordersData[orderIndex].sum - (ordersData[orderIndex].returnSum || 0)
                  ordersData[orderIndex].lastAction = 'partial_payment_created'
                  ordersData[orderIndex].paymentName = result.paymentName || null
                  if (result.statusWarning) {
                    showStatus('Предупреждение: ' + result.statusWarning)
                  }
                  saveOrderAction(result.shipmentNum, 'partial_payment_created', result.paymentName, {
                    paymentSum: ordersData[orderIndex].paid,
                    paid: ordersData[orderIndex].paid,
                    hasPayment: true,
                    statusName: 'Частичная отмена',
                    returnSum: ordersData[orderIndex].returnSum || 0
                  })
                }
              } else if (result.status === 'skipped') {
                skipped++
              } else if (result.status === 'error') {
                errors++
                const errorAction = getActionErrorName(actionType, ordersData[orderIndex])
                ordersData[orderIndex].lastAction = errorAction
                ordersData[orderIndex].statusName = 'Ошибка'
                saveOrderAction(result.shipmentNum, errorAction, result.error)
              }

              // Обновление статуса/строк/статистики — батчем через rAF (не чаще кадра)
              pendingRows.push(ordersData[orderIndex])
              lastProgress = { index: data.index, total: data.total, stats: data.stats || null }
              batchUi.enqueue()
            } else if (data.type === 'done') {
              // Принудительно применяем pending-отрисовку до финальной логики
              batchUi.flushPending()

              const stats = data.stats || { created, skipped, errors }

              // Останавливаем секундомер
              const elapsed = stopOperationTimer()

              // Собираем все изменённые номера (успех + ошибки)
              const processedNumbers = data.orders
                .filter((o) => o.status === 'created' || o.status === 'error')
                .map((o) => o.shipmentNum)

              // Данные уже обновлены в SSE цикле (строки 1373-1398)
              // НЕ вызываем refreshSpecificOrders, чтобы избежать лишнего запроса и "замораживания" UI
              realtimeMode = false
              renderTable()
              updateTotals()
              renderCurrentStats()

              saveLastActionStats()
              // Сохраняем обновлённые статусы на сервер
              saveScanStateSilent()
              hideProgress(
                true,
                `Создано: ${stats.created}, пропущено: ${stats.skipped}, ошибок: ${stats.errors}`
              )

              // Показываем результаты в блоке "После действий"
              showBatchResults(stats, elapsed)

              // Убираем анимацию сканирования
              document.querySelector('.stats-final').classList.remove('scanning')

              // Устанавливаем флаг для повторного сравнения после массовых действий
              if (window._comparisonBaseline) {
                window._pendingRecompare = true
              }
            } else if (data.type === 'aborted') {
              // Принудительно применяем pending-отрисовку до финальной логики
              batchUi.flushPending()

              const stats = data.stats || { created, skipped, errors }

              // Останавливаем секундомер
              const elapsed = stopOperationTimer()

              realtimeMode = false
              renderTable()
              updateTotals()
              renderCurrentStats()

              saveLastActionStats()
              // Сохраняем обновлённые статусы на сервер
              saveScanStateSilent()
              // Показываем сообщение о прерывании (батч не завершён, часть заказов не обработана)
              hideProgress(
                false,
                `Прервано. Обработано: ${data.processed}, создано: ${stats.created}`
              )

              // Показываем результаты в блоке "После действий"
              showBatchResults(stats, elapsed)

              // Убираем анимацию сканирования
              document.querySelector('.stats-final').classList.remove('scanning')
            }
          } catch (e) {
            console.error('SSE parse error:', e)
          }
        }
      }
    }
  } catch (e) {
    hideProgress(false, 'Ошибка: ' + e.message)
    stopOperationTimer()
  } finally {
    // Гарантированно применяем pending-отрисовку (в т.ч. при обрыве потока)
    if (batchUi) batchUi.flushPending()

    realtimeMode = false
    stopOperationTimer()
    renderTable()

    // Убираем анимацию сканирования (гарантированно)
    document.querySelector('.stats-final')?.classList.remove('scanning')
  }
}

/**
 * Создаёт отгрузки для всех отмеченных заказов (массово).
 *
 * @async
 * @returns {Promise<void>}
 */
async function createAllDemands() {
  batchAction('demand')
}

/**
 * Создаёт платежи для всех отмеченных заказов (массово).
 *
 * @async
 * @returns {Promise<void>}
 */
async function createAllPayments() {
  batchAction('payment')
}

/**
 * Показывает/скрывает индикатор прогресса (progress bar + статус).
 * При working=true — анимация работы; false — завершение.
 *
 * @param {boolean} [working=true] - Состояние: работа / завершение
 * @returns {void}
 */
function showProgress(working = true) {
  const container = document.getElementById('progressContainer')
  const bar = document.getElementById('progressBar')
  const statusText = document.getElementById('statusText')

  container.classList.add('active')
  bar.className = 'progress-bar' + (working ? ' working' : '')
  statusText.textContent = working ? 'Работает...' : 'Завершение...'
}

/**
 * Устанавливает текст в элементе статуса #statusText.
 * Также дублирует в console.log.
 *
 * @param {string} message - Текст статуса
 * @returns {void}
 */
function showStatus(message) {
  const statusText = document.getElementById('statusText')
  statusText.textContent = message
  console.log('STATUS:', message)
}

/**
 * Скрывает индикатор прогресса с финальным состоянием (успех/ошибка).
 * Через 3 секунды скрывает контейнер полностью.
 *
 * @param {boolean} [success=true] - Успешно завершено или ошибка
 * @param {string} [message=''] - Финальное сообщение
 * @returns {void}
 */
function hideProgress(success = true, message = '') {
  const container = document.getElementById('progressContainer')
  const bar = document.getElementById('progressBar')
  const statusText = document.getElementById('statusText')

  bar.className = 'progress-bar ' + (success ? 'success' : 'error')
  statusText.textContent = message || (success ? 'Готово' : 'Ошибка')

  setTimeout(() => {
    container.classList.remove('active')
    bar.className = 'progress-bar'
  }, 3000)
}

/**
 * Запускает сервер (новую консоль/процесс).
 * Проверяет health, при необходимости вызывает /api/start.
 * Опрашивает /api/health до успешного запуска или таймаута.
 *
 * @async
 * @returns {Promise<void>}
 */
async function startServer() {
  // Очистить предыдущий таймер
  if (serverCheckTimer) {
    clearInterval(serverCheckTimer)
    serverCheckTimer = null
  }

  showProgress(true)
  document.getElementById('statusText').textContent = 'Запуск...'

  try {
    const healthResp = await fetch('/api/health').catch(() => null)

    if (healthResp && healthResp.ok) {
      hideProgress(true, 'Сервер уже запущен')
      document.getElementById('statusText').textContent = 'Сервер работает'
      return
    }

    // Start via API
    const resp = await fetch('/api/start', { method: 'POST' })
    const data = await resp.json()

    if (data.success) {
      // Wait for server to start
      let attempts = 0
      serverCheckTimer = setInterval(async () => {
        attempts++
        try {
          const r = await fetch('/api/health')
          if (r.ok) {
            clearInterval(serverCheckTimer)
            serverCheckTimer = null
            hideProgress(true, 'Сервер запущен')
            checkServerStatus()
          }
        } catch (e) {}
        if (attempts > 15) {
          clearInterval(serverCheckTimer)
          serverCheckTimer = null
          hideProgress(false, 'Не удалось запустить')
        }
      }, 1000)
    } else {
      hideProgress(false, 'Ошибка запуска')
    }
  } catch (e) {
    if (serverCheckTimer) {
      clearInterval(serverCheckTimer)
      serverCheckTimer = null
    }
    hideProgress(false, 'Ошибка: ' + e.message)
  }
}

/**
 * Перезапускает сервер. Вызывает /api/restart, затем ожидает
 * восстановления health с таймаутом 15 секунд.
 *
 * @async
 * @returns {Promise<void>}
 */
async function restartServer() {
  if (!(await showConfirm('Перезапустить сервер?'))) return

  // Очистить предыдущий таймер
  if (serverCheckTimer) {
    clearInterval(serverCheckTimer)
    serverCheckTimer = null
  }

  showProgress(true)
  document.getElementById('statusText').textContent = 'Перезапуск...'

  try {
    await fetch('/api/restart', { method: 'POST' })

    // Wait for new server
    let attempts = 0
    serverCheckTimer = setInterval(async () => {
      attempts++
      try {
        const r = await fetch('/api/health')
        if (r.ok) {
          clearInterval(serverCheckTimer)
          serverCheckTimer = null
          hideProgress(true, 'Сервер перезапущен')
          checkServerStatus()
        }
      } catch (e) {}
      if (attempts > 15) {
        clearInterval(serverCheckTimer)
        serverCheckTimer = null
        hideProgress(false, 'Не удалось перезапустить')
      }
    }, 1000)
  } catch (e) {
    if (serverCheckTimer) {
      clearInterval(serverCheckTimer)
      serverCheckTimer = null
    }
    hideProgress(false, 'Ошибка: ' + e.message)
  }
}

/**
 * Проверяет статус сервера через GET /api/health.
 * Обновляет индикатор статуса (зелёная точка при успехе).
 *
 * @async
 * @returns {Promise<void>}
 */
async function checkServerStatus() {
  const statusDot = document.getElementById('statusDot')
  const statusText = document.getElementById('statusText')
  try {
    const data = await (await fetch('/api/health')).json()
    if (data.status === 'ok') {
      statusDot.classList.add('ok')
      statusText.textContent = 'Сервер работает'
    }
  } catch (e) {
    statusText.textContent = 'Сервер недоступен'
  }
}

/**
 * Загружает и отображает логи сервера в консольном элементе.
 * Получает последние 50 строк лога через GET /api/logs.
 *
 * @async
 * @returns {Promise<void>}
 */
async function loadLogs() {
  const consoleEl = document.getElementById('consoleOutput')
  consoleEl.innerHTML = '<span class="log-info">Загрузка...</span>'

  try {
    const data = await (await fetch('/api/logs')).json()
    if (data.error) {
      consoleEl.innerHTML = `<span class="log-error">${data.error}</span>`
      return
    }
    if (!data.logs) {
      consoleEl.innerHTML = '<span class="log-time">Нет логов</span>'
      return
    }

    const lines = data.logs
      .split('\n')
      .filter((l) => l)
      .slice(-50)
    consoleEl.innerHTML = lines
      .map((line) => {
        const timeMatch = line.match(/^\[(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2})\]/)
        const time = timeMatch ? timeMatch[1] : ''
        let content = line.replace(/^\[\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\]\s*/, '')
        let cls = 'log-info'
        if (content.includes('error') || content.includes('Ошибка')) cls = 'log-error'
        else if (content.includes('создан') || content.includes('Завершено')) cls = 'log-success'
        else if (content.includes('===')) cls = 'log-warn'
        return `<div><span class="log-time">${time}</span> <span class="${cls}">${content}</span></div>`
      })
      .join('')

    consoleEl.scrollTop = consoleEl.scrollHeight
  } catch (e) {
    consoleEl.innerHTML = `<span class="log-error">${e.message}</span>`
  }
}

// Init
document.addEventListener('DOMContentLoaded', async () => {
  loadToken()
  checkServerStatus()

  // Загружаем сохранённые заказы при старте
  await loadSavedOrdersAndRender()

  // Загружаем сохранённые поставки при старте
  loadSavedSuppliesAndRender()

  // Инициализируем обработчик кликов для блока расхождений
  initMismatchClickHandler()

  // Раскрытие деталей в «Текущем состоянии» (дубли, требует проверки)
  initStatsDetailsClickHandler()

  // Делегированный клик по дням календаря (чтобы не откреплялся при innerHTML)
  const drpDays = document.getElementById('drpDays')
  if (drpDays) {
    drpDays.addEventListener('click', function (e) {
      const dayEl = e.target.closest('.drp-day:not(.drp-empty)')
      if (!dayEl) return
      const ds = dayEl.dataset.date
      if (!ds) return
      drpSelect(ds)
      e.stopPropagation()
    })
  }

  // Делегированный клик по дням календаря сканирования
  const drpDaysScan = document.getElementById('drpDaysScan')
  if (drpDaysScan) {
    drpDaysScan.addEventListener('click', function (e) {
      const dayEl = e.target.closest('.drp-day:not(.drp-empty)')
      if (!dayEl) return
      const ds = dayEl.dataset.date
      if (!ds) return
      drpSelectScan(ds)
      e.stopPropagation()
    })
  }

  // Сохраняет один выбранный пакет XLSX и его площадку.
  ;['reportFile', 'reportFolder', 'wbReportFiles', 'wbReportFolder'].forEach(function (id) {
    const input = document.getElementById(id)
    if (!input) return
    input.addEventListener('change', async function (e) {
      const files = Array.from(e.target.files || []).filter(file => /\.xlsx$/i.test(file.name))
      const marketplace = id.startsWith('wb') ? 'wb' : 'ozon'
      window._selectedReportFiles = files
      window._selectedMarketplace = marketplace
      const label = document.getElementById('reportFilePath')
      if (label) label.textContent = files.length ? marketplaceName(marketplace) + ': ' + files.map(file => file.name).join(', ') : 'файлы не выбраны'

      // Если список заказов уже загружен — без повторного рескана сразу строим
      // отчёт по текущему списку и показываем сравнение (кнопка + содержимое модалки).
      // ordersData и numbersInput не трогаем: сравнение идёт по уже найденным заказам.
      if (files.length > 0 && ordersData.length > 0) {
        try {
          const reportMap = await loadSelectedReport()
          if (reportMap) {
            const cmp = compareWithReport(reportMap)
            window._lastComparisonResult = cmp
            renderComparisonPanel(cmp)
            // Снапшот для ре-компаризона после массовых действий — тот же контракт, что в SSE-пути
            window._comparisonBaseline = JSON.parse(JSON.stringify(ordersData))
            window._comparisonBaselineStats = {
              totalD: cmp.summary.totalD,
              totalJPos: cmp.summary.totalJPos,
              totalDiff: cmp.summary.totalDiff
            }
            window._comparisonDiffLog = []
            const diffCount = cmp.summary.mismatchCount + cmp.summary.partialCount +
              cmp.summary.missingCount + cmp.summary.marketplaceReturnNoMsCount
            showStatus('Сравнение с отчётом: ' + diffCount + ' расхождений')
          }
        } catch (err) {
          showStatus('Ошибка при построении отчёта: ' + err.message)
        }
      }
    })
  })

  // Инициализация переменных для механизма ре-компаризона
  window._pendingRecompare = false
  window._recompareRequested = false
  window._comparisonBaseline = null
  window._comparisonBaselineStats = null
  window._comparisonDiffLog = []
})

/**
 * Переключает выпадающее меню выбора файлов/папки отчёта площадки.
 * Закрывает остальные открытые меню.
 *
 * @param {'ozon'|'wb'} marketplace - Площадка отчёта
 * @param {Event} event - Событие клика по кнопке
 * @returns {void}
 */
function toggleReportPicker(marketplace, event) {
  if (event) event.stopPropagation()
  const menuId = marketplace === 'wb' ? 'reportPickerWb' : 'reportPickerOzon'
  const menu = document.getElementById(menuId)
  if (!menu) return
  const willShow = !menu.classList.contains('show')
  document.querySelectorAll('.report-picker-menu').forEach((m) => m.classList.remove('show'))
  if (willShow) menu.classList.add('show')
}

/**
 * Открывает диалог выбора нескольких XLSX-файлов отчёта площадки.
 *
 * @param {'ozon'|'wb'} marketplace - Площадка отчёта
 * @returns {void}
 */
function pickReportFiles(marketplace) {
  const id = marketplace === 'wb' ? 'wbReportFiles' : 'reportFile'
  const input = document.getElementById(id)
  if (input) input.click()
}

/**
 * Открывает диалог выбора папки с XLSX-отчётами площадки.
 *
 * @param {'ozon'|'wb'} marketplace - Площадка отчёта
 * @returns {void}
 */
function pickReportFolder(marketplace) {
  const id = marketplace === 'wb' ? 'wbReportFolder' : 'reportFolder'
  const input = document.getElementById(id)
  if (input) input.click()
}

// Закрытие выпадающих меню выбора отчётов по клику вне
document.addEventListener('click', function () {
  document.querySelectorAll('.report-picker-menu').forEach((m) => m.classList.remove('show'))
})

// Глобальный обработчик закрытия попапа фильтра по дате (Склад)
document.addEventListener('click', function (e) {
  const popup = document.getElementById('dateFilterPopup')
  if (!popup || !popup.classList.contains('show')) return
  const th = document.querySelector('th.date-header')
  if (th && th.contains(e.target)) return
  if (popup.contains(e.target)) return
  closeDateFilter()
})

// Глобальный обработчик закрытия календаря сканирования
document.addEventListener('click', function(e) {
  if (!scanCalendarOpen) return
  var popup = document.getElementById('scanDatePopup')
  if (!popup || !popup.classList.contains('show')) return
  var fromInput = document.getElementById('scanDateFromDisplay')
  var toInput = document.getElementById('scanDateToDisplay')
  if ((fromInput && fromInput.contains(e.target)) ||
      (toInput && toInput.contains(e.target))) return
  if (popup.contains(e.target)) return
  closeScanCalendar()
})

document.addEventListener('keydown', function (e) {
  if (e.key !== 'Escape') return
  const popup = document.getElementById('dateFilterPopup')
  if (popup && popup.classList.contains('show')) closeDateFilter()
  if (scanCalendarOpen) closeScanCalendar()
})

// Скрывать попапы дат при прокрутке (когда привязаны к полям ввода)
window.addEventListener('scroll', function () {
  const popup = document.getElementById('dateFilterPopup')
  if (popup && popup.classList.contains('show')) closeDateFilter()
  if (scanCalendarOpen) closeScanCalendar()
}, true)

/**
 * Очищает все сохранённые данные заказов (через DELETE /api/orders-state).
 * После очистки перерисовывает таблицу и сбрасывает статистику.
 *
 * @async
 * @returns {Promise<void>}
 */
async function clearSavedData() {
  if (!(await showConfirm('Очистить все сохранённые данные?'))) return
  try {
    const response = await fetch('/api/orders-state', { method: 'DELETE' })
    const result = await response.json()
    ordersData = []
    renderTable()
    updateTotals()
    showStatus('Данные очищены')
  } catch (e) {
    showStatus('Ошибка: ' + e.message)
  }
}

// ===== Scanner (QR/Barcode) =====
/**
 * @file Модуль сканера QR-кодов и штрихкодов
 * Использует библиотеку html5-qrcode (CDN)
 * @module Scanner
 */

/** @type {Html5Qrcode|null} */
let html5QrCode = null
/** @type {boolean} */
let scannerFlashAvailable = false

/**
 * Запускает камеру и начинает сканирование QR/штрихкодов
 * Вызывается по нажатию кнопки "Сканировать" на мобильных/планшетах
 * @async
 * @returns {Promise<void>}
 */
async function startScan() {
  // Не запускать если уже идёт обработка
  if (isWorking) {
    showStatus('Дождитесь завершения текущей операции')
    return
  }

  // Проверка доступности камеры (HTTPS/localhost)
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    const statusEl = document.getElementById('scannerStatus')
    const errorEl = document.getElementById('scannerError')
    statusEl.classList.add('hidden')
    errorEl.textContent = 'Камера недоступна. Запустите через HTTPS или localhost.'
    errorEl.classList.remove('hidden')
    setTimeout(stopScanner, 4000)
    return
  }

  const modal = document.getElementById('scannerModal')
  const statusEl = document.getElementById('scannerStatus')
  const errorEl = document.getElementById('scannerError')
  const flashBtn = document.getElementById('scannerFlashBtn')

  statusEl.classList.remove('hidden')
  errorEl.classList.add('hidden')
  modal.classList.add('show')

  try {
    const cameras = await Html5Qrcode.getCameras()
    if (!cameras || cameras.length === 0) {
      throw new Error('Камера не найдена на этом устройстве')
    }

    // Выбираем заднюю камеру (environment), иначе первую
    const rearCamera = cameras.find(function(c) {
      return c.label.toLowerCase().includes('back') ||
             c.label.toLowerCase().includes('environment') ||
             c.label.toLowerCase().includes('rear')
    }) || cameras[0]

    html5QrCode = new Html5Qrcode('scanner-viewfinder')

    await html5QrCode.start(
      rearCamera.id,
      {
        fps: 10,
        qrbox: { width: 250, height: 150 },
        formatsToSupport: [
          Html5QrcodeSupportedFormats.QR_CODE,
          Html5QrcodeSupportedFormats.CODE_128,
          Html5QrcodeSupportedFormats.CODE_39,
          Html5QrcodeSupportedFormats.EAN_13,
          Html5QrcodeSupportedFormats.EAN_8,
          Html5QrcodeSupportedFormats.UPC_A,
          Html5QrcodeSupportedFormats.UPC_E,
          Html5QrcodeSupportedFormats.DATA_MATRIX
        ]
      },
      onScanSuccess,
      onScanFailure
    )

    // Проверяем доступность фонарика
    try {
      scannerFlashAvailable = await html5QrCode.hasFlash()
    } catch (_) {
      scannerFlashAvailable = false
    }
    flashBtn.style.display = scannerFlashAvailable ? '' : 'none'

  } catch (err) {
    statusEl.classList.add('hidden')
    errorEl.classList.remove('hidden')

    if (err && err.name === 'NotReadableError') {
      // Камера занята другим приложением/вкладкой
      errorEl.textContent = 'Камера занята другим приложением. Закройте другие программы, использующие камеру, и попробуйте снова.'
      // Не закрываем автоматически — пользователь закроет сам кнопкой «Закрыть»
    } else if (err && err.name === 'NotAllowedError') {
      // Пользователь запретил доступ к камере
      errorEl.textContent = 'Доступ к камере запрещён. Разрешите доступ в настройках браузера и попробуйте снова.'
      // Не закрываем автоматически
    } else {
      // Все остальные ошибки — с авто-закрытием
      errorEl.textContent = 'Ошибка: ' + (err && err.message ? err.message : String(err))
      setTimeout(stopScanner, 4000)
    }
  }
}

/**
 * Колбэк успешного распознавания QR/штрихкода
 * Вставляет результат в поле ввода и запускает поиск
 * @param {string} decodedText - Распознанный текст
 * @param {Object} decodedResult - Детальная информация о результате
 * @returns {void}
 */
function onScanSuccess(decodedText, decodedResult) {
  // Звуковой сигнал
  playScanBeep()

  const text = decodedText.trim()
  if (!text) return

  // Остановить камеру и закрыть модалку
  stopScanner()

  // Вставить текст и запустить поиск
  document.getElementById('numbersInput').value = text

  // Небольшая задержка для закрытия модалки перед поиском
  setTimeout(function() {
    checkNumbers()
  }, 100)
}

/**
 * Колбэк ошибки сканирования кадра
 * Вызывается для каждого нераспознанного кадра — игнорируется
 * @param {string} error - Текст ошибки
 * @returns {void}
 */
function onScanFailure(error) {
  // Игнорируем — библиотека вызывает на каждый кадр
}

/**
 * Останавливает камеру и закрывает модалку сканера
 * @returns {void}
 */
function stopScanner() {
  if (html5QrCode) {
    try {
      html5QrCode.stop().catch(function() {})
      html5QrCode.clear().catch(function() {})
    } catch (_) {}
    html5QrCode = null
  }
  document.getElementById('scannerModal').classList.remove('show')
  scannerFlashAvailable = false
}

/**
 * Включает/выключает фонарик (если доступен на устройстве)
 * @async
 * @returns {Promise<void>}
 */
async function toggleScannerFlash() {
  if (!html5QrCode) return
  try {
    var isOn = await html5QrCode.toggleFlash()
    var btn = document.getElementById('scannerFlashBtn')
    btn.textContent = isOn ? '🔦 Выкл.' : '🔦 Фонарик'
  } catch (_) {}
}

/**
 * Генерирует короткий звуковой сигнал через Web Audio API
 * @returns {void}
 */
function playScanBeep() {
  try {
    var ctx = new (window.AudioContext || window.webkitAudioContext)()
    var osc = ctx.createOscillator()
    var gain = ctx.createGain()
    osc.connect(gain)
    gain.connect(ctx.destination)
    osc.frequency.value = 880
    osc.type = 'sine'
    gain.gain.setValueAtTime(0.3, ctx.currentTime)
    gain.gain.exponentialRampToValueAtTime(0.01, ctx.currentTime + 0.15)
    osc.start(ctx.currentTime)
    osc.stop(ctx.currentTime + 0.15)
  } catch (_) {
    // Web Audio API может быть недоступен — тихий fallback
  }
}

// ===== Supplies Tab =====
/**
 * @file Модуль вкладки "Поставки" — сканирование поставок, массовые и одиночные действия.
 * @module SuppliesTab
 */

/** @type {Array<Object>} Массив данных поставок */
let suppliesData = []
/** @type {boolean} Флаг выполнения операции поставок */
let suppliesIsWorking = false
/** @type {{ column: string, asc: boolean }} Текущая сортировка таблицы поставок */
let suppliesSortCol = 'orderMoment'
let suppliesSortAsc = false
/** @type {{ from: string, to: string }} Фильтр дат для поставок (отдельный от склада) */
/** @type {Object|null} Последняя статистика фильтрации сканирования поставок */
let suppliesFilterStats = null

/** Константа для ключа localStorage */
const SUPPLIES_STORAGE_KEY = 'sklad_supplies_data'

/** @type {Object<string, string>} Маппинг WB статусов для отображения */
const WB_STATUS_MAP = {
  'cancelled': 'Отменён',
  'cancel': 'Отменён',
  'delivered': 'Доставлен',
  'sale': 'Реализован',
  'return': 'Возврат',
  'returning': 'Возвращается',
}

/**
 * Сохраняет текущие данные поставок в localStorage.
 * Убирает тяжёлые поля перед сохранением.
 * @returns {void}
 */
function saveSuppliesState() {
  try {
    if (!suppliesData || suppliesData.length === 0) return
    var light = suppliesData.map(function(o) {
      return {
        orderId: o.orderId,
        orderName: o.orderName,
        description: o.description,
        orderMoment: o.orderMoment,
        sum: o.sum,
        shipmentNum: o.shipmentNum,
        marketplace: o.marketplace,
        storeId: o.storeId,
        storeName: o.storeName,
        hasDemand: o.hasDemand,
        hasCancel: o.hasCancel,
        canDemand: o.canDemand,
        canCancel: o.canCancel,
        enabled: o.enabled,
        recommendation: o.recommendation,
        recommendationType: o.recommendationType,
        marketplaceStatus: o.marketplaceStatus,
        marketplaceFound: o.marketplaceFound,
        marketplaceIsCancelled: o.marketplaceIsCancelled,
        marketplaceIsDelivered: o.marketplaceIsDelivered,
        marketplaceIsReturn: o.marketplaceIsReturn,
        marketplaceSupplyId: o.marketplaceSupplyId
      }
    })
    localStorage.setItem(SUPPLIES_STORAGE_KEY, JSON.stringify(light))
  } catch (e) {
    console.error('Supplies: save state error:', e)
  }
}

/**
 * Загружает сохранённые данные поставок из localStorage и восстанавливает таблицу.
 * @returns {void}
 */
function loadSavedSuppliesAndRender() {
  try {
    var saved = localStorage.getItem(SUPPLIES_STORAGE_KEY)
    if (!saved) return
    var parsed = JSON.parse(saved)
    if (!Array.isArray(parsed) || parsed.length === 0) return
    suppliesData = parsed
    renderSuppliesTable()
    renderSuppliesStats()
    renderSuppliesMismatchStats()
    buildStoreFilterDropdown()
    // Показываем статус
    var statusEl = document.getElementById('statusText')
    if (statusEl) statusEl.textContent = 'Сканирование от ' + new Date().toLocaleDateString() + ': ' + parsed.length + ' поставок'
  } catch (e) {
    console.error('Supplies: load state error:', e)
  }
}

/**
 * Инициализирует настройки сканирования: устанавливает даты по умолчанию
 * («С:» — 4 дня назад, «По:» — сегодня) в display-поля и suppliesScanDates,
 * загружает список складов из API.
 * Вызывается один раз (lazy-init) при первом открытии вкладки.
 * @returns {void}
 */
function initSuppliesScanSettings() {
  // ─── Даты: lazy-init (только при первом открытии вкладки) ───
  var fromDisplayEl = document.getElementById('scanDateFromDisplay')
  if (!fromDisplayEl || !fromDisplayEl.value) {
    var today = new Date()
    var fourDaysAgo = new Date(today)
    fourDaysAgo.setDate(fourDaysAgo.getDate() - 4)

    var fmtISO = function(d) {
      return d.getFullYear() + '-' + String(d.getMonth()+1).padStart(2,'0') + '-' + String(d.getDate()).padStart(2,'0')
    }
    var fmtDisplay = function(d) {
      return String(d.getDate()).padStart(2,'0') + '.' + String(d.getMonth()+1).padStart(2,'0') + '.' + d.getFullYear()
    }

    // Сохраняем в JS-состояние
    suppliesScanDates.from = fmtISO(fourDaysAgo)
    suppliesScanDates.to = fmtISO(today)

    // Отображаем в полях
    if (fromDisplayEl) fromDisplayEl.value = fmtDisplay(fourDaysAgo)
    var toDisplayEl = document.getElementById('scanDateToDisplay')
    if (toDisplayEl) toDisplayEl.value = fmtDisplay(today)

    // Скрытые поля (на случай если JS-состояние недоступно)
    var fromHidden = document.getElementById('scanDateFrom')
    var toHidden = document.getElementById('scanDateTo')
    if (fromHidden) fromHidden.value = suppliesScanDates.from
    if (toHidden) toHidden.value = suppliesScanDates.to
  }

  // Загружаем склады (при каждом открытии вкладки)
  loadScanStores()

  // Загрузка справки по версиям (при каждом открытии вкладки)
  fetch('/data/versions.json')
    .then(r => r.json())
    .then(data => {
      var container = document.getElementById('changelogContent')
      if (!container) return
      var last7 = data.slice(0, 7)
      container.innerHTML = last7.map(function(v) {
        return '<div class="version-entry">' +
          '<span class="version-number">' + esc(v.version) + '</span>' +
          '<span class="version-date">(' + v.date + ')</span>' +
          '<ul style="margin:2px 0 0;padding:0">' +
          v.changes.map(function(c) { return '<li class="version-change">' + esc(c) + '</li>' }).join('') +
          '</ul>' +
          '</div>'
      }).join('')
    })
    .catch(function(e) { console.error('Ошибка загрузки changelog:', e) })
}

/**
 * Загружает список складов из API в select#scanStoreSelect.
 * @returns {void}
 */
function loadScanStores() {
  var token = loadToken()
  if (!token) {
    showStatus('Требуется токен МС. Нажмите кнопку "🔑 Токены" в шапке.')
    return
  }
  fetch('/api/supplies/stores?token=' + encodeURIComponent(token))
    .then(function(r) { return r.json() })
    .then(function(data) {
      var select = document.getElementById('scanStoreSelect')
      if (!select) return
      while (select.options.length > 1) select.remove(1)
      var stores = data.stores || []
      if (stores.length === 0) {
        showStatus('Не удалось загрузить склады. Проверьте токен МС.')
        return
      }
      stores.forEach(function(s) {
        var opt = document.createElement('option')
        opt.value = s.id
        opt.textContent = s.name
        select.appendChild(opt)
      })
      // Восстановить последний выбранный склад
      var lastStore = localStorage.getItem('suppliesLastStore')
      if (lastStore && [...select.options].some(o => o.value === lastStore)) {
        select.value = lastStore
      }

      // Сохранять выбор при изменении (только один раз)
      if (!select.__storesListenerAttached) {
        select.addEventListener('change', function() {
          if (this.value) {
            localStorage.setItem('suppliesLastStore', this.value)
          }
        })
        select.__storesListenerAttached = true
      }
    })
    .catch(function(e) { console.error('Supplies: load stores error:', e) })
}

/** @type {AbortController|null} Контроллер для прерывания SSE-потока поставок */
let suppliesController = null
/** @type {boolean} Режим realtime для таблицы поставок */
let suppliesRealtimeMode = false

/** @type {{ from: string, to: string }} Даты сканирования поставок (ISO: YYYY-MM-DD) */
let suppliesScanDates = { from: '', to: '' }
/** @type {{ month: number, year: number }} Состояние календаря сканирования */
let drpStateScan = { month: new Date().getMonth(), year: new Date().getFullYear() }
/** @type {boolean} Флаг открытия календаря сканирования */
let scanCalendarOpen = false

// ─── Supplies Scan Date Calendar ───

/**
 * Переключает отображение календаря для выбора дат сканирования.
 * @returns {void}
 */
function toggleScanCalendar() {
  var popup = document.getElementById('scanDatePopup')
  var overlay = document.getElementById('scanDateOverlay')
  if (!popup || !overlay) return
  if (popup.classList.contains('show')) { closeScanCalendar(); return }
  
  // Синхронизация месяца
  drpStateScan.month = suppliesScanDates.from
    ? parseInt(suppliesScanDates.from.split('-')[1]) - 1
    : new Date().getMonth()
  drpStateScan.year = suppliesScanDates.from
    ? parseInt(suppliesScanDates.from.split('-')[0])
    : new Date().getFullYear()
  
  drpUpdateDisplayScan()
  drpRenderScan()
  
  overlay.classList.add('show')
  popup.classList.add('show')
  scanCalendarOpen = true
}

/**
 * Закрывает календарь выбора дат сканирования.
 * @returns {void}
 */
function closeScanCalendar() {
  var popup = document.getElementById('scanDatePopup')
  var overlay = document.getElementById('scanDateOverlay')
  if (popup) popup.classList.remove('show')
  if (overlay) overlay.classList.remove('show')
  scanCalendarOpen = false
}

/**
 * Отрисовывает календарь выбора дат сканирования в #drpDaysScan.
 * Аналогичен drpRender() на вкладке Склад.
 * @returns {void}
 */
function drpRenderScan() {
  var daysEl = document.getElementById('drpDaysScan')
  if (!daysEl) return
  var month = drpStateScan.month
  var year = drpStateScan.year
  var months = ['Январь','Февраль','Март','Апрель','Май','Июнь','Июль','Август','Сентябрь','Октябрь','Ноябрь','Декабрь']
  var titleEl = document.getElementById('drpTitleScan')
  if (titleEl) titleEl.textContent = months[month] + ' ' + year

  var firstDay = new Date(year, month, 1).getDay()
  var startOffset = firstDay === 0 ? 6 : firstDay - 1
  var daysInMonth = new Date(year, month + 1, 0).getDate()
  var today = new Date()
  var todayStr = today.getFullYear() + '-' + String(today.getMonth()+1).padStart(2,'0') + '-' + String(today.getDate()).padStart(2,'0')

  var from = suppliesScanDates.from
  var to = suppliesScanDates.to

  var html = ''
  for (var i = 0; i < startOffset; i++) html += '<span class="drp-day drp-empty"></span>'
  for (var d = 1; d <= daysInMonth; d++) {
    var ds = year + '-' + String(month+1).padStart(2,'0') + '-' + String(d).padStart(2,'0')
    var cls = 'drp-day'
    if (ds === todayStr) cls += ' drp-today'
    if (ds === from) cls += ' drp-from'
    if (ds === to) cls += ' drp-to'
    if (from && to && ds > from && ds < to) cls += ' drp-range'
    html += '<span class="' + cls + '" data-date="' + ds + '">' + d + '</span>'
  }
  daysEl.innerHTML = html
}

/**
 * Обрабатывает выбор даты в календаре сканирования.
 * Первый клик — from, второй — to (авто-свап если to < from).
 * @param {string} dateStr - Дата в формате YYYY-MM-DD
 * @returns {void}
 */
function drpSelectScan(dateStr) {
  if (!suppliesScanDates.from || (suppliesScanDates.from && suppliesScanDates.to)) {
    suppliesScanDates.from = dateStr
    suppliesScanDates.to = ''
  } else {
    suppliesScanDates.to = dateStr
    if (suppliesScanDates.to < suppliesScanDates.from) {
      var tmp = suppliesScanDates.from
      suppliesScanDates.from = suppliesScanDates.to
      suppliesScanDates.to = tmp
    }
  }
  drpUpdateDisplayScan()
  drpRenderScan()
}

/**
 * Обновляет display-поля для дат сканирования из suppliesScanDates.
 * @returns {void}
 */
function drpUpdateDisplayScan() {
  var fmt = function(iso) {
    if (!iso) return ''
    var p = iso.split('-')
    return p[2] + '.' + p[1] + '.' + p[0]
  }
  var fromEl = document.getElementById('scanDateFromDisplay')
  var toEl = document.getElementById('scanDateToDisplay')
  if (fromEl) fromEl.value = fmt(suppliesScanDates.from)
  if (toEl) toEl.value = fmt(suppliesScanDates.to)
  // Поля внутри попапа
  var fromPopup = document.getElementById('scanDateFromPopup')
  var toPopup = document.getElementById('scanDateToPopup')
  if (fromPopup) fromPopup.value = fmt(suppliesScanDates.from)
  if (toPopup) toPopup.value = fmt(suppliesScanDates.to)
  // Скрытые поля (резерв)
  var fromHidden = document.getElementById('scanDateFrom')
  var toHidden = document.getElementById('scanDateTo')
  if (fromHidden) fromHidden.value = suppliesScanDates.from
  if (toHidden) toHidden.value = suppliesScanDates.to
}

/**
 * Переключает календарь на предыдущий месяц.
 * @returns {void}
 */
function drpPrevMonthScan() {
  drpStateScan.month--
  if (drpStateScan.month < 0) { drpStateScan.month = 11; drpStateScan.year-- }
  drpRenderScan()
}

/**
 * Переключает календарь на следующий месяц.
 * @returns {void}
 */
function drpNextMonthScan() {
  drpStateScan.month++
  if (drpStateScan.month > 11) { drpStateScan.month = 0; drpStateScan.year++ }
  drpRenderScan()
}

/**
 * Применяет выбранные даты сканирования: обновляет display-поля и скрывает календарь.
 * @returns {void}
 */
function applyScanDates() {
  drpUpdateDisplayScan()
  closeScanCalendar()
}

/**
 * Сбрасывает даты сканирования на значения по умолчанию:
 * from = 2 дня назад, to = сегодня.
 * @returns {void}
 */
function resetScanDates() {
  var today = new Date()
  var twoDaysAgo = new Date(today)
  twoDaysAgo.setDate(twoDaysAgo.getDate() - 2)

  var fmt = function(d) {
    return d.getFullYear() + '-' + String(d.getMonth()+1).padStart(2,'0') + '-' + String(d.getDate()).padStart(2,'0')
  }

  suppliesScanDates.from = fmt(twoDaysAgo)
  suppliesScanDates.to = fmt(today)

  drpUpdateDisplayScan()
  drpRenderScan()
  closeScanCalendar()
}

// ─── End Supplies Scan Calendar ───

/**
 * Сортирует таблицу поставок по указанной колонке.
 * Для даты — стандартная asc/desc сортировка.
 * @param {string} column - Название колонки для сортировки
 * @returns {void}
 */
function sortSuppliesTable(col) {
  if (suppliesSortCol === col) {
    suppliesSortAsc = !suppliesSortAsc
  } else {
    suppliesSortCol = col
    suppliesSortAsc = true
  }
  renderSuppliesTable()
  renderSuppliesStats()
}

/**
 * Полностью перерисовывает таблицу поставок с учётом сортировки и разделителей дней.
 * @returns {void}
 */
function renderSuppliesTable() {
  const tbody = document.getElementById('suppliesTableBody')
  if (!tbody) return
  tbody.innerHTML = ''

  if (suppliesData.length === 0) {
    tbody.innerHTML = '<tr><td colspan="10" class="empty">Нажмите "Сканировать поставки" для поиска новых заказов</td></tr>'
    return
  }

  // Получаем отфильтрованные данные
  const filtered = getFilteredSuppliesData()

  // Копия и сортировка
  const col = suppliesSortCol
  const asc = suppliesSortAsc
  const sorted = [...filtered].sort((a, b) => {
    let va = a[col] || ''
    let vb = b[col] || ''
    if (col === 'orderMoment') {
      // ISO 8601 — лексикографически
      if (va < vb) return asc ? -1 : 1
      if (va > vb) return asc ? 1 : -1
      return 0
    }
    if (typeof va === 'number' || col === 'sum') {
      va = Number(a[col]) || 0
      vb = Number(b[col]) || 0
      if (va < vb) return asc ? -1 : 1
      if (va > vb) return asc ? 1 : -1
      return 0
    }
    va = String(va).toLowerCase()
    vb = String(vb).toLowerCase()
    if (va < vb) return asc ? -1 : 1
    if (va > vb) return asc ? 1 : -1
    return 0
  })

  // Рендер с разделителями дней
  let lastDate = ''
  sorted.forEach(function(order) {
    // Разделитель дней
    var orderDate = order.orderMoment ? order.orderMoment.substring(0, 10) : ''
    if (orderDate && orderDate !== lastDate) {
      lastDate = orderDate
      var parts = orderDate.split('-')
      var dateLabel = parts[2] + '.' + parts[1] + '.' + parts[0]
      var sepTr = document.createElement('tr')
      sepTr.className = 'day-separator'
      sepTr.innerHTML = '<td colspan="10"><span>' + dateLabel + '</span></td>'
      tbody.appendChild(sepTr)
    }
    // Сама строка
    var tr = createSuppliesRow(order)
    if (tr) tbody.appendChild(tr)
  })

  // Обновить индикаторы сортировки на заголовках
  document.querySelectorAll('#tableContainerSupplies th.sortable').forEach(function(th) {
    th.classList.remove('sort-asc', 'sort-desc')
  })
  var activeTh = document.querySelector('#tableContainerSupplies th.sortable[data-col="' + col + '"]')
  if (activeTh) activeTh.classList.add(asc ? 'sort-asc' : 'sort-desc')
}

/**
 * Сканирует поставки через SSE-поток /api/supplies/stream.
 * Читает токены из localStorage, открывает SSE, обрабатывает события
 * progress/order/done/error/aborted, отображает строки в таблице поставок.
 *
 * @async
 * @returns {Promise<void>}
 */
async function scanSupplies() {
  const msToken = loadToken()
  if (!msToken) {
    showStatus('Ошибка: Токен МС не найден.')
    return
  }

  const wbToken = localStorage.getItem('wb_token') || ''
  const ozonClientId = localStorage.getItem('ozon_client_id') || ''
  const ozonApiKey = localStorage.getItem('ozon_api_key') || ''

  const scanBtn = document.getElementById('scanSuppliesBtn')
  const abortBtn = document.getElementById('abortSuppliesBtn')
  if (scanBtn) scanBtn.style.display = 'none'
  if (abortBtn) abortBtn.style.display = 'flex'
  suppliesIsWorking = true

  showProgress(true)
  hideFinalStatsSupplies(true)
  startOperationTimer()

  suppliesData = []

  const tbody = document.getElementById('suppliesTableBody')
  if (tbody) tbody.innerHTML = ''

  let fetchTimeout = null
  window.__fetchTimeout = false

  try {
    suppliesController = new AbortController()
    const abortId = Math.random().toString(36).substring(2, 15)
    window.__currentAbortId = abortId

    // Параметры сканирования из настроек
    var params = new URLSearchParams()
    params.set('abortId', abortId)
    var storeSelect = document.getElementById('scanStoreSelect')
    var storeId = storeSelect?.value || ''
    if (!storeId) {
      showStatus('Ошибка: выберите склад перед сканированием.')
      hideProgress(false, 'Склад не выбран')
      if (scanBtn) scanBtn.style.display = 'inline-flex'
      if (abortBtn) abortBtn.style.display = 'none'
      suppliesIsWorking = false
      return
    }
    params.set('storeId', storeId)
    // Даты сканирования из suppliesScanDates (установлены в initSuppliesScanSettings или через календарь)
    if (suppliesScanDates.from) params.set('dateFrom', suppliesScanDates.from)
    if (suppliesScanDates.to) params.set('dateTo', suppliesScanDates.to)
    const url = `/api/supplies/stream?${params.toString()}`

    // Таймаут 120с safety net; было 10000 — слишком мало для первого прогрева кэша
    fetchTimeout = setTimeout(() => {
      window.__fetchTimeout = true
      if (suppliesController) suppliesController.abort()
    }, 120000)

    const response = await fetch(url, {
      signal: suppliesController.signal,
      headers: {
        'x-api-token': msToken,
        'x-wb-token': wbToken,
        'x-ozon-client-id': ozonClientId,
        'x-ozon-api-key': ozonApiKey
      }
    })
    clearTimeout(fetchTimeout)
    fetchTimeout = null

    if (!response.ok) {
      const errData = await response.json().catch(() => ({}))
      hideProgress(false, errData.error || 'Ошибка')
      return
    }

    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''

    while (true) {
      const { done, value } = await reader.read()
      if (done) break

      buffer += decoder.decode(value, { stream: true })

      const lines = buffer.split('\n')
      buffer = lines.pop() || ''

      for (const line of lines) {
        if (line.startsWith('data: ')) {
          try {
            const data = JSON.parse(line.slice(6))

            if (data.type === 'progress') {
              document.getElementById('statusText').textContent =
                `Обработано ${data.index}/${data.total}: ${data.msg || ''}`
            } else if (data.type === 'order') {
              const orderData = { ...data.order, enabled: true }
              suppliesData.push(orderData)

              document.getElementById('statusText').textContent =
                `Загружено ${data.index}/${data.total}`

              appendSuppliesRow(orderData)
              applySuppliesMarketplaceFilter()
            } else if (data.type === 'order_update') {
              var idx = suppliesData.findIndex(function(o) { return o.shipmentNum === data.order.shipmentNum })
              if (idx !== -1) {
                suppliesData[idx] = { ...data.order, enabled: true }
                var tbodyEl = document.getElementById('suppliesTableBody')
                if (tbodyEl) {
                  var rows = tbodyEl.querySelectorAll('tr')
                  for (var r = 0; r < rows.length; r++) {
                    if (rows[r].dataset.shipment === data.order.shipmentNum) {
                      var newTr = createSuppliesRow(suppliesData[idx])
                      rows[r].parentNode.replaceChild(newTr, rows[r])
                      break
                    }
                  }
                }
                renderSuppliesStats()
                renderSuppliesTable()
                renderSuppliesMismatchStats()
              }
            } else if (data.type === 'done') {
              const elapsed = stopOperationTimer()
              suppliesRealtimeMode = false

              // Сохраняем статистику фильтрации с сервера
              if (data.stats && data.stats.filterStats) {
                suppliesFilterStats = data.stats.filterStats
              }

              // Старые заказы, не попавшие в новый скан, НЕ добавляем
              // (чтобы при рескане не показывались устаревшие/обработанные заказы)

              // Сохраняем результат сканирования (чтобы не пропадал при обновлении страницы)
              saveSuppliesState()

              hideProgress(true, 'Готово: ' + suppliesData.length)
              showFinalStatsSupplies({ total: suppliesData.length, filterStats: data.stats ? data.stats.filterStats : null }, elapsed)

              renderSuppliesStats()
              renderSuppliesTable()
              renderSuppliesMismatchStats()
              buildStoreFilterDropdown()

              showStatus('Сканирование поставок завершено')
            } else if (data.type === 'aborted') {
              const elapsed = stopOperationTimer()
              suppliesRealtimeMode = false

              hideProgress(false, 'Прервано. Обработано: ' + (data.processed || 0))
              showFinalStatsSupplies({ total: data.processed || 0 }, elapsed)
            } else if (data.type === 'error') {
              hideProgress(false, data.error || 'Ошибка')
              return
            }
          } catch (e) {
            console.error('Supplies SSE parse error:', e)
          }
        }
      }
    }
  } catch (e) {
    clearTimeout(fetchTimeout)
    if (e.name === 'AbortError') {
      hideProgress(false, window.__fetchTimeout ? 'Таймаут: сервер не отвечает' : 'Прервано')
      stopOperationTimer()
    } else {
      hideProgress(false, 'Ошибка: ' + e.message)
      stopOperationTimer()
    }
  } finally {
    clearTimeout(fetchTimeout)
    stopOperationTimer()
    suppliesRealtimeMode = false

    if (scanBtn) scanBtn.style.display = 'inline-flex'
    if (abortBtn) abortBtn.style.display = 'none'
    suppliesIsWorking = false
    window.__currentAbortId = null
  }
}

/**
 * Создаёт DOM-элемент строки таблицы поставок.
 * @param {Object} order - Данные поставки
 * @returns {HTMLTableRowElement|null} Созданный элемент tr
 */
function createSuppliesRow(order) {
  const tr = document.createElement('tr')
  tr.className = order.recommendationType ? 'row-' + order.recommendationType : ''
  tr.dataset.storeId = order.storeId || '_'
  tr.dataset.shipment = order.shipmentNum || ''

  const marketplaceIcon = order.marketplace === 'wb'
    ? '<span class="marketplace-tag wb-tag">WB</span>'
    : '<span class="marketplace-tag ozon-tag">Ozon</span>'

  let actionsHtml = '<div class="action-grid">'
  if (order.canDemand) actionsHtml += '<button class="btn btn-demand action-btn" onclick="supplySingleAction(\'' + order.shipmentNum + '\',\'demand\')" title="Создать отгрузку">📦</button>'
  if (order.canCancel) actionsHtml += '<button class="btn btn-cancel action-btn" onclick="supplySingleAction(\'' + order.shipmentNum + '\',\'cancel\')" title="Отменить">✗</button>'
  // Если кнопок нет — показываем индикатор статуса
  if (!order.canDemand && !order.canCancel) {
    var recType = order.recommendationType || ''
    if (recType === 'ok' || recType === 'action_cancel_demand') {
      actionsHtml += '<span class="status-ok-icon" title="' + esc(order.recommendation || '') + '">✅</span>'
    } else if (recType === 'waiting' || recType === 'waiting_pickup') {
      actionsHtml += '<span class="status-wait-icon" title="' + esc(order.recommendation || '') + '">⏳</span>'
    } else {
      actionsHtml += '<span class="status-no">—</span>'
    }
  }
  actionsHtml += '</div>'

  // Перевод статуса маркетплейса
  function translateStatus(status) {
    if (!status) return '—'
    var map = {
      'cancel': 'Отменён', 'cancelled': 'Отменён',
      'sale': 'Продан', 'delivered': 'Доставлен',
      'return': 'Возврат', 'returning': 'Возвращается',
      'returned': 'Возвращён',
      'awaiting_delivery': 'Ожидает доставки',
      'awaiting_packaging': 'Ожидает упаковки',
      'awaiting_deliver': 'Ожидает отгрузки',
      'delivering': 'Доставляется',
      'accepted': 'Принят',
      'pickup': 'Собран, ожидает отправки'
    }
    return map[status.toLowerCase()] || status
}

  // Отображаем только номер заказа МС и номер маркета второй строкой
  var orderName = order.orderName || '-'
  var marketplaceNum = order.shipmentNum || ''
  var descSub = marketplaceNum ? '<br><span style="font-size:0.85em;opacity:0.7">' + esc(marketplaceNum) + '</span>' : ''
  var displayDesc = esc(orderName)

  // Индекс для обработчика чекбокса
  var supplyIdx = suppliesData.indexOf(order)
  tr.innerHTML = `
    <td><input type="checkbox" class="supply-checkbox" data-shipment="${esc(order.shipmentNum)}" data-index="${supplyIdx}" ${order.enabled !== false ? 'checked' : ''} onchange="toggleSupplyEnabled(${supplyIdx}, this)"></td>
    <td>${esc(displayDesc)}${descSub}</td>
    <td>${marketplaceIcon}</td>
    <td>${esc(order.storeName || '—')}</td>
    <td>${fmtSum(order.sum)}</td>
    <td class="date-cell">${formatDate(order.orderMoment)}</td>
    <td>${order.hasDemand ? esc(order.demandName || 'Есть') : '<span class="status-no">—</span>'}</td>
    <td>${esc(getSuppliesStatusText(order))}</td>
    <td class="rec-cell" title="${esc(order.recommendation)}">${esc(order.recommendation)}</td>
    <td class="action-cell">${actionsHtml}</td>
  `
  return tr
}

/**
 * Возвращает читаемый статус заказа поставки для отображения в таблице.
 *
 * Согласован с decision matrix в lib/supplies.js:
 *   - Отменён → всегда "Отменён", рекомендация укажет действие
 *   - Доставлен + demand = "Принят" (поставка уже создана в МС)
 *   - Доставлен + нет demand = "Доставлен" (ждёт оформления отгрузки)
 *   - Возврат → "Возврат"
 *   - Есть demand + не отменён/не возврат → "Принят"
 *   - Найден, но без статуса → "В обработке"
 *   - Не найден → "Не найден"
 *
 * @param {Object} order - Объект поставки
 * @returns {string} Текст статуса
 */
function getSuppliesStatusText(order) {
  // Отменён на маркете
  if (order.marketplaceIsCancelled) return 'Отменён'

  // Возврат (выше приоритет, чем "Доставлен")
  if (order.marketplaceIsReturn) return 'Возврат'

  // Доставлен/реализован на маркете
  if (order.marketplaceIsDelivered) {
    if (order.hasDemand) return 'Принят'
    return 'Доставлен'
  }

  // Найден в кэше маркета — если уже есть demand, считаем принятым
  if (order.marketplaceFound) {
    if (order.hasDemand) return 'Принят'
    return 'В обработке'
  }

  // Заказ не найден в кэшах маркета, но demand есть
  if (order.hasDemand) return 'Принят'

  // Не найден в кэшах маркета
  return 'Не найден'
}

/**
 * Повторно ищет в МойСклад все заказы со статусом «Не найден».
 * Обновляет строки в таблице и пересчитывает статистику.
 *
 * @async
 * @param {{silent?: boolean}} [options] - silent: без промежуточных сообщений (авто-перепроверка после скана)
 * @returns {Promise<{updated: number, total: number}>} Сколько обновлено из скольких
 */
async function refreshNotFoundOrders(options = {}) {
  const silent = Boolean(options.silent)
  const notFound = []
  ordersData.forEach((o, i) => {
    if (o.enabled && (o.statusName === 'Не найден' || o.status === 'not_found')) {
      notFound.push({ shipmentNum: o.shipmentNum, index: i })
    }
  })

  if (notFound.length === 0) {
    if (!silent) showStatus('Нет заказов для обновления')
    return { updated: 0, total: 0 }
  }

  const token = loadToken()
  if (!token) {
    if (!silent) showStatus('Ошибка: не задан токен МойСклад')
    return { updated: 0, total: notFound.length }
  }

  let updated = 0
  const total = notFound.length
  if (!silent) showStatus(`Обновление 0/${total}...`)

  for (const item of notFound) {
    try {
      const response = await fetch('/api/process', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-token': token
        },
        body: JSON.stringify({ numbers: [item.shipmentNum] })
      })

      const result = await response.json()
      if (result.error) throw new Error(result.error)

      const freshOrder = result.orders?.[0]
      if (freshOrder) {
        ordersData[item.index] = { ...ordersData[item.index], ...freshOrder, enabled: true }
        updateSingleRow(ordersData[item.index], item.index)
        updated++
      }
    } catch (_e) {
      // Оставляем как «Не найден»
    }

    if (!silent) showStatus(`Обновление ${updated}/${total}...`)
  }

  realtimeMode = false
  updateTotals()
  renderCurrentStats(true)
  if (!silent) showStatus(`✅ Обновлено ${updated} из ${total}`)
  return { updated, total }
}

/**
 * Добавляет строку с поставкой в таблицу (append mode для SSE).
 * @param {Object} order - Данные поставки
 * @returns {void}
 */
function appendSuppliesRow(order) {
  const tbody = document.getElementById('suppliesTableBody')
  if (!tbody) return
  var tr = createSuppliesRow(order)
  if (tr) tbody.appendChild(tr)
}

/**
 * Рассчитывает статистику поставок по отфильтрованным данным (с учётом фильтров).
 * Включает суммы отгрузок, возвратов, отмен и калькулятор.
 * @returns {{ total: number, wb: number, ozon: number, withDemand: number, withoutDemand: number,
 *            demandSum: number, returnSum: number, cancelSum: number, errorSum: number,
 *            paymentSum: number }}
 */
function calculateSuppliesStats() {
  var data = getFilteredSuppliesData()
  var stats = {
    total: data.length, wb: 0, ozon: 0,
    withDemand: 0, withoutDemand: 0,
    demandSum: 0, returnSum: 0, cancelSum: 0,
    errorSum: 0, paymentSum: 0
  }
  data.forEach(function(o) {
    if (o.marketplace === 'wb') stats.wb++
    else if (o.marketplace === 'ozon') stats.ozon++
    var sum = Number(o.sum) || 0
    if (o.hasDemand) {
      stats.withDemand++
      stats.demandSum += sum
    } else {
      stats.withoutDemand++
    }
    // Для поставок считаем потенциальные суммы:
    // Если рекомендуется отмена — cancelSum
    if (o.recommendationType === 'action_cancel') {
      stats.cancelSum += sum
    }
    // Если рекомендуется возврат — returnSum
    if (o.recommendationType === 'action_return') {
      stats.returnSum += sum
    }
    // Если рекомендуется отгрузка — demandSum уже учтена выше
  })
  return stats
}

/**
 * Рассчитывает расхождения для поставок.
 * @returns {{ wbCount: number, ozonCount: number, cancelledOnMarketplace: number, cancelledInMs: number, deliveredOnMarketplace: number, deliveredInMs: number, totalMismatches: number }}
 */
function calculateSuppliesMismatches() {
  var data = getFilteredSuppliesData()
  var result = { wbCount: 0, ozonCount: 0, cancelledOnMarketplace: 0, cancelledInMs: 0, deliveredOnMarketplace: 0, deliveredInMs: 0, totalMismatches: 0 }
  data.forEach(function(o) {
    if (o.marketplace === 'wb') result.wbCount++
    else if (o.marketplace === 'ozon') result.ozonCount++
    // Отменённые на маркете, но без отмены в МС (и ещё не отгружены)
    if (o.marketplaceIsCancelled && !o.hasDemand && !o.isCancelled) {
      result.cancelledOnMarketplace++
      result.totalMismatches++
    }
    // Отменённые в МС, но не отменённые на маркете
    if (o.isCancelled && !o.marketplaceIsCancelled) {
      result.cancelledInMs++
      result.totalMismatches++
    }
    // Доставленные на маркете, но без отгрузки в МС
    if (o.marketplaceIsDelivered && !o.hasDemand) {
      result.deliveredOnMarketplace++
      result.totalMismatches++
    }
    // Отгруженные в МС, но не доставленные на маркете
    if (o.hasDemand && !o.marketplaceIsDelivered) {
      result.deliveredInMs++
      result.totalMismatches++
    }
  })
  return result
}

/**
 * Отображает блок контроля статусов для поставок.
 * @returns {void}
 */
function renderSuppliesMismatchStats() {
  const el = document.getElementById('suppliesMismatchOutput')
  if (!el) return
  var s = calculateSuppliesMismatches()

  var html = '<div class="mismatch-body">'
  html += '<div class="stat-row"><span class="stat-label">Заказы WB:</span><span class="stat-value">' + s.wbCount + '</span></div>'
  html += '<div class="stat-row"><span class="stat-label">Заказы Ozon:</span><span class="stat-value">' + s.ozonCount + '</span></div>'
  html += '<div class="mismatch-separator"></div>'

  if (s.totalMismatches > 0) {
    html += '<div class="stat-row mismatch-error"><span class="stat-label">↳ Отменён на маркете, ждёт в МС:</span><span class="stat-value">' + s.cancelledOnMarketplace + '</span></div>'
    if (s.cancelledInMs > 0) {
      html += '<div class="stat-row mismatch-warn"><span class="stat-label">↳ Отменён в МС, нет на маркете:</span><span class="stat-value">' + s.cancelledInMs + '</span></div>'
    }
    html += '<div class="stat-row mismatch-warn"><span class="stat-label">↳ Доставлен на маркете, нет отгрузки:</span><span class="stat-value">' + s.deliveredOnMarketplace + '</span></div>'
    if (s.deliveredInMs > 0) {
      html += '<div class="stat-row mismatch-warn"><span class="stat-label">↳ Отгружен в МС, нет доставки на маркете:</span><span class="stat-value">' + s.deliveredInMs + '</span></div>'
    }
  } else {
    html += '<div class="stat-row"><span class="stat-value mismatch-ok-text">✓ Нет расхождений</span></div>'
  }
  html += '</div>'
  el.innerHTML = html
}

/**
 * Отображает статистику поставок в элементе suppliesStatsOutput с калькулятором сумм.
 * Рассчитывает данные из calculateSuppliesStats().
 * @returns {void}
 */
function renderSuppliesStats() {
  const el = document.getElementById('suppliesStatsOutput')
  if (!el) return
  var stats = calculateSuppliesStats()

  var fmt = function(n) { return (n || 0).toLocaleString() }
  var fmtSum = function(n) { return n ? fmt(n) + ' ₽' : '-' }

  var html = ''
  html += '<div class="stat-row"><span class="stat-label">Всего:</span><span class="stat-value">' + stats.total + '</span></div>'
  html += '<div class="stat-row"><span class="stat-label">WB:</span><span class="stat-value">' + stats.wb + '</span></div>'
  html += '<div class="stat-row"><span class="stat-label">Ozon:</span><span class="stat-value">' + stats.ozon + '</span></div>'
  html += '<div class="stat-row"><span class="stat-label">С отгрузкой:</span><span class="stat-value">' + stats.withDemand + '</span><span class="stat-sum">' + fmtSum(stats.demandSum) + '</span></div>'
  html += '<div class="stat-row"><span class="stat-label">Без отгрузки:</span><span class="stat-value">' + stats.withoutDemand + '</span></div>'

  // Калькулятор
  var totalAccounted = stats.demandSum + stats.returnSum + stats.cancelSum + stats.errorSum
  var isMatch = totalAccounted > 0
  html += '<div class="calculator">'
  html += '<div class="calc-divider"></div>'
  html += '<div class="calc-formula">'
  html += '<span class="calc-sum">' + fmtSum(stats.demandSum) + '</span>'
  if (stats.returnSum > 0) html += '<span class="calc-op"> + </span><span class="calc-sum">' + fmtSum(stats.returnSum) + '</span>'
  if (stats.cancelSum > 0) html += '<span class="calc-op"> + </span><span class="calc-sum">' + fmtSum(stats.cancelSum) + '</span>'
  html += '</div>'

  el.innerHTML = html

  renderSuppliesMismatchStats()
}

// ─── Supplies Date Filter ───

/**
 * Переключает отображение попапа фильтра по дате для поставок.
 * @returns {void}
 */


/**
 * Обновляет блок "После сканирования" на вкладке Поставки (statsFinalOutputSupplies).
 * Показывает выполнение с таймером.
 * @param {boolean} [showTimer=true] - Показывать таймер выполнения
 * @returns {void}
 */
function hideFinalStatsSupplies(showTimer = true) {
  const container = document.getElementById('statsFinalOutputSupplies')
  if (!container) return
  if (showTimer) {
    container.classList.remove('idle')
    container.innerHTML = `
      <div class="terminal-line info">Сканирование поставок...</div>
      <div class="terminal-line time-line">Время: <span id="operationTimer">0:00</span></div>
      <div class="terminal-status">
        <div class="terminal-status-dot pulse"></div>
        <span>Обработка</span>
      </div>
    `
  } else {
    container.classList.add('idle')
    container.innerHTML = '<div class="terminal-message">Ожидание сканирования</div>'
  }
}

/**
 * Показывает результаты сканирования поставок в блоке statsFinalOutputSupplies.
 * @param {{ total?: number, created?: number, errors?: number }} stats - Статистика
 * @param {number} [elapsedTime=0] - Затраченное время в секундах
 * @returns {void}
 */
function showFinalStatsSupplies(stats = {}, elapsedTime = 0) {
  const container = document.getElementById('statsFinalOutputSupplies')
  if (!container) return
  const total = stats.total || 0
  const errors = stats.errors || 0
  const timeStr = getFormattedTime(elapsedTime)
  container.classList.remove('idle')

  var filterHtml = ''
  if (stats.filterStats) {
    filterHtml = `
    <div class="terminal-line" style="font-size:0.85em;opacity:0.7;border-top:1px solid rgba(255,255,255,0.1);padding-top:4px;margin-top:4px">
      Всего из API: ${stats.filterStats.totalFromAPI}
      | Не прошли статус: ${stats.filterStats.skippedStatus}
      | Не прошли описание: ${stats.filterStats.skippedDesc}
    </div>`
  }

  container.innerHTML = `
    <div class="terminal-line info">Сканирование завершено</div>
    <div class="terminal-line success">Найдено: ${total}</div>
    ${errors > 0 ? `<div class="terminal-line error">Ошибок: ${errors}</div>` : ''}
    <div class="terminal-line time-line">Затрачено: ${timeStr}</div>
    ${filterHtml}
    <div class="terminal-status">
      <div class="terminal-status-dot"></div>
      <span>Готово</span>
    </div>
  `
}

/**
 * Переключает индивидуальный чекбокс поставки по индексу в suppliesData.
 * @param {number} index - Индекс в suppliesData
 * @param {HTMLElement} el - DOM-элемент чекбокса
 * @returns {void}
 */
function toggleSupplyEnabled(index, el) {
  if (index >= 0 && index < suppliesData.length) {
    suppliesData[index].enabled = el.checked
  }
  renderSuppliesStats()
}

/**
 * Устанавливает состояние чекбоксов только для отфильтрованных (видимых) строк поставок.
 * Как toggleAll на вкладке Склад.
 * @param {boolean} checked - Новое состояние чекбокса
 * @returns {void}
 */
function toggleAllSupplies(checked) {
  const filtered = getFilteredSuppliesData()
  const filteredSet = new Set(filtered.map(function(o) { return o.shipmentNum }))
  suppliesData.forEach(function(o) {
    if (filteredSet.has(o.shipmentNum)) o.enabled = checked
  })
  renderSuppliesTable()
  renderSuppliesStats()
}

// ─── Фильтры таблицы поставок ───

/** @type {Object<string, boolean>} Состояние фильтра складов: storeId → true/false */
let suppliesStoreFilterActive = false
let suppliesStoreFilterState = {}

/**
 * Применяет фильтр маркетплейсов (WB/Ozon) к таблице поставок.
 * Скрывает строки, у которых маркетплейс отключён в чекбоксах.
 * @returns {void}
 */
function applySuppliesMarketplaceFilter() {
  renderSuppliesTable()
  renderSuppliesStats()
}

/**
 * Строит список чекбоксов складов в выпадающем фильтре.
 * Собирает уникальные storeId из suppliesData и обновляет #storeFilterDropdown.
 * @returns {void}
 */
function buildStoreFilterDropdown() {
  const el = document.getElementById('storeFilterDropdown')
  if (!el) return

  // Текущий фильтр маркетплейсов
  const showWb = document.getElementById('filterWb').checked
  const showOzon = document.getElementById('filterOzon').checked

  // Собираем уникальные склады только с учётом фильтра маркетплейсов
  /** @type {Object<string, {name: string, count: number}>} */
  const stores = {}
  suppliesData.forEach(function(o) {
    // Пропускаем заказы скрытые фильтром маркетплейса
    if ((o.marketplace === 'wb' && !showWb) || (o.marketplace === 'ozon' && !showOzon)) return
    const id = o.storeId || '_'
    if (!stores[id]) stores[id] = { name: o.storeName || '—', count: 0 }
    stores[id].count++
  })

  // Если фильтр ещё не инициализирован — включить все
  if (!suppliesStoreFilterActive) {
    suppliesStoreFilterState = {}
    Object.keys(stores).forEach(function(id) { suppliesStoreFilterState[id] = true })
    suppliesStoreFilterActive = true
  }

  // Сортируем: сначала WB/Ozon (по названию), потом остальные
  const sorted = Object.entries(stores).sort(function(a, b) { return a[1].name.localeCompare(b[1].name) })

  let html = '<div class="store-filter-header">Фильтр по складам</div>'
  sorted.forEach(function(entry) {
    const id = entry[0]
    const info = entry[1]
    const checked = suppliesStoreFilterState[id] !== false
    html += '<label class="store-filter-item"><input type="checkbox" data-store-id="' + id + '" ' +
      (checked ? 'checked' : '') + ' onchange="applySuppliesStoreFilter()"> ' +
      esc(info.name) + ' (' + info.count + ')</label>'
  })

  el.innerHTML = html
}

/**
 * Переключает видимость выпадающего фильтра складов.
 * @returns {void}
 */
function toggleStoreFilter() {
  const el = document.getElementById('storeFilterDropdown')
  if (!el) return
  const visible = el.style.display !== 'none'
  if (!visible) buildStoreFilterDropdown()
  el.style.display = visible ? 'none' : 'block'
}

/**
 * Возвращает отфильтрованные данные поставок (по маркетплейсу, складу, дате).
 * @returns {Array<Object>} Отфильтрованный массив
 */
function getFilteredSuppliesData() {
  var data = [...suppliesData]
  
  // Фильтр маркетплейсов
  var showWb = document.getElementById('filterWb').checked
  var showOzon = document.getElementById('filterOzon').checked
  data = data.filter(function(o) {
    if (o.marketplace === 'wb' && !showWb) return false
    if (o.marketplace === 'ozon' && !showOzon) return false
    return true
  })
  
  // Фильтр складов
  data = data.filter(function(o) {
    var storeId = o.storeId || '_'
    return suppliesStoreFilterState[storeId] !== false
  })
  
  return data
}

/**
 * Применяет фильтр складов к таблице поставок.
 * Скрывает строки с отключёнными складами.
 * @returns {void}
 */
function applySuppliesStoreFilter() {
  // Собираем текущее состояние чекбоксов
  document.querySelectorAll('#storeFilterDropdown input[data-store-id]').forEach(function(cb) {
    suppliesStoreFilterState[cb.dataset.storeId] = cb.checked
  })
  renderSuppliesTable()
  renderSuppliesStats()
}

// Клик вне дропдауна складов — закрыть
document.addEventListener('click', function(e) {
  const dd = document.getElementById('storeFilterDropdown')
  if (dd && dd.style.display !== 'none') {
    const trigger = document.querySelector('.store-filter-trigger')
    if (!e.target.closest('.store-header')) {
      dd.style.display = 'none'
    }
  }
})

/**
 * Выполняет массовую операцию над выбранными поставками.
 * Собирает отмеченные shipment-ы и отправляет POST /api/batch/stream.
 *
 * @async
 * @param {string} action - Тип действия ('demand' | 'cancel' | 'return')
 * @returns {Promise<void>}
 */
async function supplyBatchAction(action) {
  const token = loadToken()
  if (!token) {
    showStatus('Ошибка: Токен МС не найден.')
    return
  }

  // Берём только отфильтрованные + отмеченные чекбоксами (как в Складе)
  let filtered = getFilteredSuppliesData().filter(function(o) { return o.enabled !== false })

  // Для массовой отгрузки Озон — пропускаем заказы со статусом "Ожидает упаковки"
  if (action === 'demand') {
    filtered = filtered.filter(function(o) {
      return !(o.marketplace === 'ozon' && o.marketplaceStatus === 'awaiting_packaging')
    })
  }

  // Отправляем только те заказы, которые реально можно обработать (уже проверено decision matrix supplies.js).
  // Сервер всё равно перепроверяет через checkOrder, но это избегает лишних API-запросов
  // и путаницы, когда на сервере заказ не находится по номеру отправления.
  if (action === 'cancel') {
    filtered = filtered.filter(function(o) { return o.canCancel === true })
  } else if (action === 'demand') {
    filtered = filtered.filter(function(o) { return o.canDemand === true })
  }

  const numbers = filtered.map(function(o) { return o.shipmentNum })

  if (numbers.length === 0) {
    showStatus('Нет отмеченных поставок')
    return
  }

  showProgress(true)
  startOperationTimer()

  const abortId = Math.random().toString(36).substring(2, 15)

  // Подсветка всех обрабатываемых строк анимацией
  numbers.forEach(function(n) {
    var row = document.querySelector('#suppliesTableBody tr[data-shipment="' + n + '"]')
    if (row) row.classList.add('processing')
  })

  // Успешно обработанные поставки — удаляются из списка после завершения операции
  var processedShipments = new Set()

  try {
    const response = await fetch('/api/batch/stream', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        token: token,
        numbers: numbers,
        action: action,
        abortId: abortId
      })
    })

    if (!response.ok) {
      const errData = await response.json().catch(() => ({}))
      hideProgress(false, errData.error || 'Ошибка')
      return
    }

    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''

    while (true) {
      const { done, value } = await reader.read()
      if (done) break

      buffer += decoder.decode(value, { stream: true })
      const lines = buffer.split('\n')
      buffer = lines.pop() || ''

      for (const line of lines) {
        if (line.startsWith('data: ')) {
          try {
            const data = JSON.parse(line.slice(6))

            if (data.type === 'progress') {
              var result = data.result
              var stats = data.stats || { created: 0, skipped: 0, errors: 0 }

              if (result && result.shipmentNum) {
                // --- Найти заказ в suppliesData по номеру отправления ---
                var idx = suppliesData.findIndex(function(o) {
                  return o.shipmentNum === result.shipmentNum
                })

                if (idx !== -1) {
                  // --- Обновить поля suppliesData по статусу результата ---
                  if (result.status === 'created') {
                    processedShipments.add(result.shipmentNum)
                    if (action === 'demand') {
                      suppliesData[idx].hasDemand = true
                      suppliesData[idx].demandName = result.demandName || null
                      suppliesData[idx].canDemand = false
                      suppliesData[idx].recommendation = '✅ Отгрузка создана'
                      suppliesData[idx].recommendationType = 'ok'
                    } else if (action === 'cancel') {
                      suppliesData[idx].canCancel = false
                      suppliesData[idx].recommendation = '✗ Заказ отменён'
                      suppliesData[idx].recommendationType = 'ok'
                    }
                  } else if (result.status === 'error') {
                    suppliesData[idx].lastAction = 'error'
                    suppliesData[idx].recommendation = '❌ ' + (result.error || 'Ошибка')
                    suppliesData[idx].recommendationType = 'error'
                  }
                  // result.status === 'skipped' — данные не меняем, только логируем

                  // --- Добавить строку в statsFinalOutputSupplies ---
                  var suppliesFinalEl = document.getElementById('statsFinalOutputSupplies')
                  if (suppliesFinalEl) {
                    suppliesFinalEl.classList.remove('idle')
                    var lineClass = 'terminal-line'
                    var icon = ''
                    if (result.status === 'created') {
                      lineClass += ' success'
                      icon = '📦'
                    } else if (result.status === 'error') {
                      lineClass += ' error'
                      icon = '❌'
                    } else {
                      lineClass += ' warning'
                      icon = '⏭'
                    }
                    var detail = ''
                    if (result.status === 'created' && action === 'demand' && result.demandName) {
                      detail = ' — ' + result.demandName
                    } else if (result.status === 'error' && result.error) {
                      detail = ' — ' + result.error
                    }
                    suppliesFinalEl.innerHTML += '<div class="' + lineClass + '">' + icon + ' ' + result.shipmentNum + detail + '</div>'
                  }

                  // --- Перерисовать строку таблицы ---
                  var oldTr = document.querySelector('#suppliesTableBody tr[data-shipment="' + result.shipmentNum + '"]')
                  if (oldTr) {
                    var newTr = createSuppliesRow(suppliesData[idx])
                    if (newTr) {
                      oldTr.replaceWith(newTr)
                      // Анимация завершения
                      newTr.classList.remove('processing')
                      newTr.classList.add('completed')
                      setTimeout(function() { newTr.classList.remove('completed') }, 2000)
                    }
                  }
                }
              }

              // --- Обновить счётчик ---
              document.getElementById('statusText').textContent =
                'Обработано ' + data.index + '/' + data.total + ' (✅ ' + stats.created + ' ⏭ ' + stats.skipped + ' ❌ ' + stats.errors + ')'

              // --- Обновить статистику поставок инкрементально ---
              renderSuppliesStats()
            } else if (data.type === 'done') {
              // Снимаем анимацию обработки со всех строк
              document.querySelectorAll('#suppliesTableBody tr.processing').forEach(function(el) { el.classList.remove('processing') })
              const elapsed = stopOperationTimer()
              const stats = data.stats || { created: 0, skipped: 0, errors: 0 }
              hideProgress(true, 'Готово: ' + stats.created)
              // Показываем результат в панели поставок (не в statsFinalOutput Склада)
              var suppliesFinalEl = document.getElementById('statsFinalOutputSupplies')
              if (suppliesFinalEl) {
                suppliesFinalEl.classList.remove('idle')
                suppliesFinalEl.innerHTML =
                  '<div class="terminal-line info">Массовая операция: ' + (stats.created > 0 ? 'выполнена' : 'завершена') + '</div>' +
                  '<div class="terminal-line success">Создано: ' + stats.created + '</div>' +
                  '<div class="terminal-line warning">Пропущено: ' + stats.skipped + '</div>' +
                  (stats.errors > 0 ? '<div class="terminal-line error">Ошибок: ' + stats.errors + '</div>' : '') +
                  '<div class="terminal-line time-line">Затрачено: ' + getFormattedTime(elapsed) + '</div>'
              }
              // Обновить статистику поставок после массовой операции
              renderSuppliesStats()
              // Удалить успешно обработанные строки из списка поставок
              // (как при одиночных действиях supplySingleAction): отменённые и
              // отгруженные больше не требуют действий и не должны засорять список.
              // Строки с ошибками остаются с пометкой ❌ для повторной обработки.
              if (processedShipments.size > 0) {
                suppliesData = suppliesData.filter(function(o) {
                  return !processedShipments.has(o.shipmentNum)
                })
                saveSuppliesState()
                renderSuppliesTable()
                renderSuppliesStats()
              }
            } else if (data.type === 'aborted') {
              document.querySelectorAll('#suppliesTableBody tr.processing').forEach(function(el) { el.classList.remove('processing') })
              const elapsed = stopOperationTimer()
              hideProgress(false, 'Прервано')
            } else if (data.type === 'error') {
              document.querySelectorAll('#suppliesTableBody tr.processing').forEach(function(el) { el.classList.remove('processing') })
              hideProgress(false, data.error || 'Ошибка')
              return
            }
          } catch (e) {
            console.error('Supply batch SSE parse error:', e)
          }
        }
      }
    }
  } catch (e) {
    document.querySelectorAll('#suppliesTableBody tr.processing').forEach(function(el) { el.classList.remove('processing') })
    hideProgress(false, 'Ошибка: ' + e.message)
    stopOperationTimer()
  }
}

/**
 * Выполняет одиночное действие над поставкой (отгрузка/отмена/возврат).
 * Отправляет POST /api/batch/stream с одним номером или вызывает
 * соответствующий эндпоинт.
 *
 * @async
 * @param {string} shipmentNum - Номер отгрузки
 * @param {string} action - Тип действия ('demand' | 'cancel' | 'return')
 * @returns {Promise<void>}
 */
async function supplySingleAction(shipmentNum, action) {
  const token = loadToken()
  if (!token) {
    showStatus('Ошибка: Токен МС не найден.')
    return
  }

  // Подсвечиваем обрабатываемую строку
  var row = document.querySelector('#suppliesTableBody tr[data-shipment="' + shipmentNum + '"]')
  if (row) row.classList.add('processing')

  showProgress(true)
  startOperationTimer()

  try {
    const response = await fetch('/api/batch/stream', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        token: token,
        numbers: [shipmentNum],
        action: action
      })
    })

    if (!response.ok) {
      const errData = await response.json().catch(() => ({}))
      hideProgress(false, errData.error || 'Ошибка')
      return
    }

    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''

    while (true) {
      const { done, value } = await reader.read()
      if (done) break

      buffer += decoder.decode(value, { stream: true })
      const lines = buffer.split('\n')
      buffer = lines.pop() || ''

      for (const line of lines) {
        if (line.startsWith('data: ')) {
          try {
            const data = JSON.parse(line.slice(6))

            if (data.type === 'progress') {
              document.getElementById('statusText').textContent =
                `Обработка: ${shipmentNum} — ${data.result?.status || ''}`
            } else if (data.type === 'done') {
              const elapsed = stopOperationTimer()
              const stats = data.stats || { created: 0, skipped: 0, errors: 0 }
              hideProgress(true, 'Готово')
              showBatchResults(stats, elapsed)

              // Заказ обработан — удаляем из таблицы поставок и обновляем UI
              if (stats.errors === 0 && suppliesData.length > 0) {
                var actionLabel = action === 'cancel' ? 'Отменён' : action === 'demand' ? 'Отгружен' : 'Обработан'
                suppliesData = suppliesData.filter(function(o) {
                  return o.shipmentNum !== shipmentNum
                })
                saveSuppliesState()
                renderSuppliesTable()
                renderSuppliesStats()

                var statusEl = document.getElementById('statusText')
                if (statusEl) statusEl.textContent = 'Заказ ' + shipmentNum + ' ' + actionLabel.toLowerCase() + '. Осталось: ' + suppliesData.length
              }
            } else if (data.type === 'aborted') {
              stopOperationTimer()
              hideProgress(false, 'Прервано')
            } else if (data.type === 'error') {
              hideProgress(false, data.error || 'Ошибка')
              stopOperationTimer()
              return
            }
          } catch (e) {
            console.error('Supply single SSE parse error:', e)
          }
        }
      }
    }
  } catch (e) {
    hideProgress(false, 'Ошибка: ' + e.message)
    stopOperationTimer()
  }
}

/**
 * Переносит отмеченные (чекбоксы) и отображаемые (после фильтров) номера
 * поставок на вкладку «Склад», заполняя поле ввода.
 * Сортировка таблицы не влияет на порядок номеров — они передаются как есть.
 *
 * @returns {void}
 */
function transferToSklad() {
  // Собрать отмеченные номера из отфильтрованных данных поставок
  var filtered = getFilteredSuppliesData().filter(function(o) {
    return o.enabled !== false
  })
  var numbers = filtered.map(function(o) { return o.shipmentNum })

  if (numbers.length === 0) {
    showStatus('Нет отмеченных поставок')
    return
  }

  // Заполнить textarea на вкладке Склад
  var input = document.getElementById('numbersInput')
  if (input) {
    input.value = numbers.join('\n')
  }

  // Переключиться на вкладку Склад
  switchTab('sklad')
}

/**
 * Экспортирует отфильтрованные данные таблицы в XLSX с многоуровневой структурой.
 * Для каждого заказа с N товарами — N строк; ячейки A–J объединены по вертикали,
 * колонки K–O содержат товарные позиции (артикул, наименование, кол-во, цена, сумма).
 *
 * @returns {void}
 */
function exportTableToXLSX() {
  // Получаем отфильтрованные (с учётом фильтров, но без пагинации) данные
  var data = getFilteredData()
  if (!data || data.length === 0) {
    showStatus('Нет данных для экспорта')
    return
  }

  // ─── Построение многоуровневого массива rows и merges ───
  var header = [
    'Номер заказа покупателя', 'Номер заказа', 'Сумма заказа',
    'Отгрузка', 'Платёж', 'Сумма платежа', 'Возврат',
    'Статус', 'Склад', 'Дата',
    'Артикул', 'Наименование', 'Кол-во', 'Цена', 'Сумма'
  ]
  var rows = [header]
  var merges = [] // массив { s: { r, c }, e: { r, c } }

  data.forEach(function(order) {
    if (!order) return
    var orderVals = [
      order.extractedShipmentNum || order.shipmentNum || '—',
      order.orderName || '—',
      order.sum != null ? order.sum : '—',
      order.demandName || '—',
      order.paymentName || (order.paid ? 'Платёж' : '—'),
      order.paid != null ? order.paid : '—',
      order.returnSum != null ? order.returnSum : '—',
      order.statusName || 'Новый',
      order.storeName || '—',
      order.orderMoment ? formatDate(order.orderMoment) : '—'
    ]

    // Собираем все позиции (заказа + отгрузки)
    var orderPos = order.orderPositions || []
    var demandPos = order.demandPositions || []
    var allPositions = orderPos.concat(demandPos)

    var startRow = rows.length // текущая строка (0-indexed, header уже добавлен)

    if (allPositions.length > 0) {
      // Для каждой позиции — отдельная строка
      allPositions.forEach(function(p) {
        var posRow = orderVals.slice() // копия значений заказа
        posRow.push(
          p.code || '',
          p.name || '',
          p.quantity != null ? p.quantity : 0,
          p.price != null ? p.price : 0,
          p.sum != null ? p.sum : (p.price || 0) * (p.quantity || 0)
        )
        rows.push(posRow)
      })
    } else {
      // Нет позиций — одна строка, K–O пустые
      var emptyRow = orderVals.slice()
      emptyRow.push('', '', '', '', '')
      rows.push(emptyRow)
    }

    var endRow = rows.length - 1

    // Объединяем ячейки A–J если строк > 1
    if (endRow > startRow) {
      for (var c = 0; c <= 9; c++) {
        merges.push({ s: { r: startRow, c: c }, e: { r: endRow, c: c } })
      }
    }
  })

  // ─── Создание листа ───
  var wb = XLSX.utils.book_new()
  var ws = XLSX.utils.aoa_to_sheet(rows)

  // Добавляем объединения
  if (merges.length > 0) {
    ws['!merges'] = merges
  }

  // Ширина колонок
  ws['!cols'] = [
    { wch: 22 }, // A — Номер заказа покупателя
    { wch: 40 }, // B — Номер заказа
    { wch: 14 }, // C — Сумма заказа
    { wch: 20 }, // D — Отгрузка
    { wch: 20 }, // E — Платёж
    { wch: 16 }, // F — Сумма платежа
    { wch: 14 }, // G — Возврат
    { wch: 20 }, // H — Статус
    { wch: 18 }, // I — Склад
    { wch: 14 }, // J — Дата
    { wch: 16 }, // K — Артикул
    { wch: 36 }, // L — Наименование
    { wch: 10 }, // M — Кол-во
    { wch: 12 }, // N — Цена
    { wch: 14 }  // O — Сумма
  ]

  // ─── Стили ───
  var headerStyle = {
    fill: { patternType: 'solid', fgColor: { rgb: '003366' } },
    font: { name: 'Calibri', sz: 11, bold: true, color: { rgb: 'FFFFFF' } },
    alignment: { horizontal: 'center', vertical: 'center', wrapText: true },
    border: {
      top: { style: 'thin', color: { rgb: 'CCCCCC' } },
      bottom: { style: 'thin', color: { rgb: 'CCCCCC' } },
      left: { style: 'thin', color: { rgb: 'CCCCCC' } },
      right: { style: 'thin', color: { rgb: 'CCCCCC' } }
    }
  }
  var orderStyle = {
    fill: { patternType: 'solid', fgColor: { rgb: 'FFFFFF' } },
    font: { name: 'Calibri', sz: 11, color: { rgb: '003366' } },
    alignment: { vertical: 'center', wrapText: true },
    border: {
      top: { style: 'thin', color: { rgb: 'CCCCCC' } },
      bottom: { style: 'thin', color: { rgb: 'CCCCCC' } },
      left: { style: 'thin', color: { rgb: 'CCCCCC' } },
      right: { style: 'thin', color: { rgb: 'CCCCCC' } }
    }
  }
  var itemStyle = {
    fill: { patternType: 'solid', fgColor: { rgb: 'F5F5F5' } },
    font: { name: 'Calibri', sz: 11, color: { rgb: '333333' } },
    alignment: { vertical: 'center', wrapText: true },
    border: {
      top: { style: 'thin', color: { rgb: 'CCCCCC' } },
      bottom: { style: 'thin', color: { rgb: 'CCCCCC' } },
      left: { style: 'thin', color: { rgb: 'CCCCCC' } },
      right: { style: 'thin', color: { rgb: 'CCCCCC' } }
    }
  }
  var orderNumStyle = JSON.parse(JSON.stringify(orderStyle))
  orderNumStyle.alignment = { horizontal: 'right', vertical: 'center' }
  var itemNumStyle = JSON.parse(JSON.stringify(itemStyle))
  itemNumStyle.alignment = { horizontal: 'right', vertical: 'center' }

  function applyStyles() {
    var range = XLSX.utils.decode_range(ws['!ref'])
    if (!range) return
    for (var R = range.s.r; R <= range.e.r; R++) {
      for (var C = range.s.c; C <= range.e.c; C++) {
        var addr = XLSX.utils.encode_cell({ r: R, c: C })
        if (!ws[addr]) continue

        // Определяем, является ли строка товарной (содержит данные в колонке K)
        var isItemRow = R > 0 && ws[XLSX.utils.encode_cell({ r: R, c: 10 })] && ws[XLSX.utils.encode_cell({ r: R, c: 10 })].v !== ''
        // Строка заказа — строка с данными, но без артикула (или первая строка merge-блока)
        // Определяем: если это не header, не itemRow, и есть данные в A
        var isOrderRow = R > 0 && !isItemRow

        // Определяем, какие ячейки — числовые
        var colLetter = XLSX.utils.encode_col(C)
        var isNumericCol = colLetter === 'C' || colLetter === 'F' || colLetter === 'G' || colLetter === 'N' || colLetter === 'O'

        if (R === 0) {
          ws[addr].s = JSON.parse(JSON.stringify(headerStyle))
        } else if (isItemRow) {
          ws[addr].s = isNumericCol
            ? JSON.parse(JSON.stringify(itemNumStyle))
            : JSON.parse(JSON.stringify(itemStyle))
          if (isNumericCol && typeof ws[addr].v === 'number') {
            ws[addr].z = '#,##0.00'
          }
        } else {
          // Строка заказа (данные заказа, без товаров или объединённая)
          ws[addr].s = isNumericCol
            ? JSON.parse(JSON.stringify(orderNumStyle))
            : JSON.parse(JSON.stringify(orderStyle))
          if (isNumericCol && typeof ws[addr].v === 'number') {
            ws[addr].z = '#,##0.00'
          }
        }
      }
    }
  }

  applyStyles()

  XLSX.utils.book_append_sheet(wb, ws, 'Склад')
  XLSX.writeFile(wb, 'sklad_export.xlsx')

  var totalRows = rows.length - 1 // минус заголовок
  showStatus('Таблица сохранена: sklad_export.xlsx (' + totalRows + ' строк, ' + data.length + ' заказов)')
}

/**
 * Экранирует HTML-спецсимволы для безопасной вставки в innerHTML.
 *
 * @param {string} str - Строка для экранирования
 * @returns {string} Экранированная строка
 */
function escapeHtml(str) {
  if (!str) return ''
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;')
}

// ═══════════════════════════════════════════════════════════════
// Ozon Report Comparison Utilities
// ═══════════════════════════════════════════════════════════════

/**
 * Принудительно обновляет кэш Ozon (возвраты + постинги) через SSE.
 * Показывает прогресс и результат пользователю.
 *
 * @async
 * @returns {Promise<void>}
 */
async function refreshOzonCache() {
  const ozonBtn = document.querySelector('.compare-row .btn-ozon[onclick="refreshOzonCache()"]')
  if (ozonBtn) ozonBtn.disabled = true

  showStatus('Обновление кэша Ozon...')

  try {
    const ozonClientId = localStorage.getItem('ozon_client_id')
    const ozonApiKey = localStorage.getItem('ozon_api_key')
    if (!ozonClientId || !ozonApiKey) {
      await showAlert('Не заданы Ozon Client-Id и Api-Key. Добавьте их в «Токены».', 'Нет токенов Ozon')
      showStatus('')
      if (ozonBtn) ozonBtn.disabled = false
      return
    }

    const msToken = localStorage.getItem('msToken') || ''
    const wbToken = localStorage.getItem('wbToken') || ''

    const response = await fetch(
      '/sse/ozon-all/stream?token=' + encodeURIComponent(msToken) +
      '&wbToken=' + encodeURIComponent(wbToken),
      {
        headers: {
          'x-api-token': msToken,
          'x-wb-token': wbToken,
          'x-ozon-client-id': ozonClientId,
          'x-ozon-api-key': ozonApiKey
        }
      }
    )

    if (!response.ok) {
      throw new Error('Сервер вернул ошибку: ' + response.status)
    }

    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''

    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })

      const lines = buffer.split('\n')
      buffer = lines.pop() || ''

      for (const line of lines) {
        if (line.startsWith('data: ')) {
          try {
            const data = JSON.parse(line.slice(6))
            if (data.type === 'progress') {
              showStatus('Обновление Ozon: ' + (data.name || data.step || '...'))
            } else if (data.type === 'done') {
              showStatus('✅ Кэш Ozon обновлён')
              if (ozonBtn) ozonBtn.disabled = false
              return
            } else if (data.type === 'error') {
              showStatus('❌ Ошибка: ' + (data.message || 'неизвестно'))
              if (ozonBtn) ozonBtn.disabled = false
              return
            }
          } catch (_) {}
        }
      }
    }

    showStatus('✅ Кэш Ozon обновлён')
  } catch (err) {
    showStatus('❌ Ошибка обновления Ozon: ' + err.message)
  }
  if (ozonBtn) ozonBtn.disabled = false
}

/**
 * Парсит загруженный XLSX-файл отчёта Ozon.
 * Читает лист 'Начисления' и возвращает массив строк.
 *
 * @param {File} file - XLSX-файл отчёта Ozon
 * @returns {Promise<Array<Array<string|number>>>} Массив строк (header: 1)
 * @throws {Error} Если файл не удалось прочитать или нет листа 'Начисления'
 */
async function parseReportFile(file) {
  if (typeof XLSX === 'undefined') {
    throw new Error('Библиотека XLSX не загружена. Проверьте lib/xlsx.full.min.js')
  }

  let data
  try {
    data = new Uint8Array(await file.arrayBuffer())
  } catch (err) {
    throw new Error('Ошибка чтения файла: ' + err.message)
  }

  try {
    const wb = XLSX.read(data, { type: 'array' })
    const ws = wb.Sheets['Начисления']
    if (!ws) throw new Error('Лист "Начисления" не найден в отчёте Ozon')
    return XLSX.utils.sheet_to_json(ws, { header: 1, defval: '' })
  } catch (err) {
    throw new Error('Ошибка парсинга XLSX: ' + err.message)
  }
}

/**
 * Парсит XLSX-отчёт выбранной площадки.
 * @param {File} file - XLSX-файл отчёта
 * @param {'ozon'|'wb'} marketplace - Площадка отчёта
 * @returns {Promise<Array<Array<string|number>>>} Строки рабочего листа
 * @throws {Error} Если файл не удалось прочитать или лист отсутствует
 */
async function parseMarketplaceReportFile(file, marketplace) {
  if (marketplace === 'ozon') return parseReportFile(file)
  if (typeof XLSX === 'undefined') throw new Error('Библиотека XLSX не загружена. Проверьте lib/xlsx.full.min.js')
  const data = new Uint8Array(await file.arrayBuffer())
  const wb = XLSX.read(data, { type: 'array' })
  const ws = wb.Sheets.Sheet1
  if (!ws) throw new Error('Лист "Sheet1" не найден в отчёте Wildberries')
  return XLSX.utils.sheet_to_json(ws, { header: 1, defval: '' })
}

/**
 * Определяет версию формата отчёта Ozon по структуре строк.
 *
 * v1 (до августа 2026): строка 0 = заголовок (~25 колонок A–Y), данные со строки 1.
 * v2 (с августа 2026):  строка 0 = период, строка 1 = заголовок (~16 колонок A–P), данные со строки 2.
 * v3 (с октября 2026): как v2, но в заголовке есть «Количество» и «Предельная цена», а суммы позиций — в P.
 *
 * @param {Array<Array<string|number>>} rows - Массив строк из XLSX
 * @returns {1|2|3} Версия формата
 */
function detectReportVersion(rows) {
  // v3: отличаем по новым названиям колонок, общим с v2 «ID начисления» и «Сумма итого» недостаточно.
  for (let i = 0; i < Math.min(rows.length, 3); i++) {
    if (reportIsV3Header(rows[i])) return 3
  }
  const first = rows[0] || []
  if (first.some(cell => reportHeaderMatch(cell, 'Операция')) && first.some(cell => reportHeaderMatch(cell, 'Номер'))) return 1
  const second = rows[1] || []
  if (second.some(cell => reportHeaderMatch(cell, 'Тип начисления') || reportHeaderMatch(cell, 'Группа услуг'))) {
    return 2 // v2: вторая строка — заголовок из ≤18 колонок (A–P = 16)
  }
  if (reportHeaderMatch(second[1], 'Доставка покупателю') || reportHeaderMatch(second[1], 'Выручка')) return 1
  if (rows.length >= 2 && second.length <= 18) return 2
  return 1 // v1: вторая строка — данные из ~25 колонок
}

/**
 * Узнаёт v3 по сочетанию новых заголовков, не общих с v2.
 * @param {Array<string|number>|undefined} row - Строка возможного заголовка.
 * @returns {boolean} True, если строка содержит набор колонок v3.
 */
function reportIsV3Header(row) {
  const cells = row || []
  return cells.some(cell => reportHeaderMatch(cell, 'Количество')) &&
    cells.some(cell => reportHeaderMatch(cell, 'Предельная цена')) &&
    cells.some(cell => reportHeaderStartsWith(cell, 'Сумма итого'))
}

/**
 * Совпадает ли ячейка заголовка с названием колонки с учётом поломанной кириллицы.
 * Нормализуются обе стороны, чтобы смешанный «ID начисления» тоже совпадал.
 * @param {*} cell - Ячейка заголовка
 * @param {string} name - Ожидаемое название колонки
 * @returns {boolean}
 */
function reportHeaderMatch(cell, name) {
  const raw = String(cell == null ? '' : cell).trim()
  return raw === name || fixCyrillicEncoding(raw).trim() === fixCyrillicEncoding(name).trim()
}

/**
 * Начинается ли ячейка заголовка с указанного префикса (с учётом битой кириллицы).
 * @param {*} cell - Ячейка заголовка
 * @param {string} prefix - Ожидаемый префикс
 * @returns {boolean}
 */
function reportHeaderStartsWith(cell, prefix) {
  const raw = String(cell == null ? '' : cell).trim()
  return raw.startsWith(prefix) || fixCyrillicEncoding(raw).trim().startsWith(prefix)
}

/**
 * Индекс строки заголовка для версии формата.
 * @param {Array<Array<string|number>>} rows - Массив строк из XLSX
 * @param {1|2|3} version - Версия формата
 * @returns {number} Индекс строки заголовка
 */
function reportHeaderIndex(rows, version) {
  if (version === 1) return 0
  if (version === 2) return 1
  for (let i = 0; i < Math.min(rows.length, 3); i++) {
    if (reportIsV3Header(rows[i])) return i
  }
  return 1
}

/**
 * Колонки v3 по названиям из заголовка, чтобы перестановка столбцов Ozon не ломала разбор.
 * @param {Array<string|number>} header - Строка заголовка
 * @returns {{key: number, group: number, platform: number, scheme: number, sum: number}} Индексы колонок
 */
function reportV3Columns(header) {
  const cells = header || []
  const find = (...names) => cells.findIndex(cell => names.some(name => reportHeaderMatch(cell, name)))
  return {
    key: find('ID начисления', 'Номер'),
    group: find('Группа услуг'),
    platform: find('Платформа продажи', 'Площадка'),
    scheme: find('Схема работы', 'Схема'),
    sum: cells.findIndex(cell => reportHeaderStartsWith(cell, 'Сумма итого'))
  }
}

/**
 * Определяет версию формата отчёта Ozon по объекту File (асинхронно).
 * Читает только первые строки XLSX, не парсит весь файл.
 *
 * @async
 * @param {File} file - XLSX-файл отчёта Ozon
 * @returns {Promise<1|2|3>} Версия формата
 */
async function detectReportVersionFromFile(file) {
  try {
    const data = new Uint8Array(await file.arrayBuffer())
    const wb = XLSX.read(data, { type: 'array' })
    const ws = wb.Sheets['Начисления']
    if (!ws) return 1
    const rows = XLSX.utils.sheet_to_json(ws, { header: 1, defval: '' })
    return detectReportVersion(rows)
  } catch (_e) {
    return 1
  }
}

/**
 * Исправляет кодировку кириллицы, повреждённую xlsx-библиотекой.
 *
 * Баг xlsx@0.18.5: при чтении inline-строк из XLSX теряется старший байт
 * UTF-16 для символов кириллицы. Например, Д (U+0414) превращается в \u0014.
 *
 * @param {string} str - Строка с повреждённой кириллицей
 * @returns {string} - Восстановленная строка
 */
function fixCyrillicEncoding(str) {
  const s = String(str)
  let result = ''
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i)
    // Диапазон 0x10-0x4F — младшие байты кириллицы А-я (U+0410-U+044F)
    // Пропускаем пробел 0x20, запятую 0x2C, дефис 0x2D — они настоящие ASCII
    if (code >= 0x10 && code <= 0x4F && code !== 0x20 && code !== 0x2C && code !== 0x2D) {
      result += String.fromCharCode(code | 0x0400)
    } else {
      result += s[i]
    }
  }
  return result
}

/**
 * Очищает ключ заказа от невидимых Unicode-символов (разделители, управляющие).
 *
 * @param {*} rawKey - Сырой ключ (может быть null/undefined/числом)
 * @returns {string} Очищенный ключ или пустая строка
 */
function cleanOrderKey(rawKey) {
  return (rawKey == null ? '' : String(rawKey))
    .replace(/[\p{Z}\p{C}]+/gu, '')
    .trim()
}

/**
 * Возвращает отображаемое название площадки.
 * @param {'ozon'|'wb'} marketplace - Код площадки
 * @returns {string} Название площадки
 */
function marketplaceName(marketplace) {
  return marketplace === 'wb' ? 'Wildberries' : 'Ozon'
}

/**
 * Преобразует денежную ячейку XLSX в число.
 * @param {*} value - Значение ячейки
 * @returns {number} Числовое значение или ноль
 */
function parseReportSum(value) {
  if (typeof value === 'number') return value
  return parseFloat(String(value || '').replace(/\s/g, '').replace(',', '.')) || 0
}

/**
 * Строит карту WB: K=«Продажа», BB=номер сборочного задания, P=сумма реализации.
 * @param {Array<Array<string|number>>} rows - Строки листа Sheet1
 * @returns {{ map: Object, orderNumbers: string[], fboOrderNumbers: string[], totalJ: number, totalJPos: number, rowsCount: number }} Карта отчёта WB
 */
function buildWbReportMap(rows) {
  const map = {}
  const orderNumbers = []
  let totalJ = 0
  let totalRealized = 0
  let rowsCount = 0
  for (let i = 1; i < rows.length; i++) {
    const row = rows[i]
    if (String(row[10] || '').trim() !== 'Продажа') continue
    const orderKey = cleanOrderKey(row[53])
    // O — цена розничная: именно её сверяем с суммой заказа МС.
    const sum = parseReportSum(row[14])
    // P — фактическая сумма «Вайлдберриз реализовал Товар (Пр)» для отчёта.
    const realizedSum = parseReportSum(row[15])
    if (!orderKey || sum === 0) continue
    if (!map[orderKey]) {
      map[orderKey] = { jTotal: 0, jPos: 0, realizedTotal: 0, rows: [] }
      orderNumbers.push(orderKey)
    }
    map[orderKey].jTotal += sum
    map[orderKey].jPos += sum
    map[orderKey].realizedTotal += realizedSum
    map[orderKey].rows.push(row)
    totalJ += sum
    totalRealized += realizedSum
    rowsCount++
  }
  return { map, orderNumbers, fboOrderNumbers: [], totalJ, totalJPos: totalJ, totalRealized, rowsCount }
}

/**
 * Объединяет карты файлов, дедуплицируя одинаковые суммы и выявляя конфликты.
 * @param {Array<{name: string, result: Object}>} reports - Карты отдельных файлов
 * @returns {{ map: Object, orderNumbers: string[], fboOrderNumbers: string[], totalJ: number, totalJPos: number, rowsCount: number, conflicts: Array<Object>, sourceFiles: string[] }} Объединённый результат
 */
function mergeReportMaps(reports) {
  const map = {}
  const orderNumbers = []
  const fboOrderNumbers = []
  const conflicts = []
  let totalJ = 0
  let totalRealized = 0
  let rowsCount = 0
  for (const report of reports) {
    for (const fboOrderNumber of report.result.fboOrderNumbers || []) {
      if (!fboOrderNumbers.includes(fboOrderNumber)) fboOrderNumbers.push(fboOrderNumber)
    }
    for (const orderKey of report.result.orderNumbers) {
      const entry = report.result.map[orderKey]
      if (map[orderKey]) {
        if (Math.abs(map[orderKey].jPos - entry.jPos) > 0.02) conflicts.push({ orderKey, firstSource: map[orderKey].source, secondSource: report.name, firstSum: map[orderKey].jPos, secondSum: entry.jPos })
        continue
      }
      map[orderKey] = { ...entry, source: report.name }
      orderNumbers.push(orderKey)
      totalJ += entry.jTotal
      totalRealized += entry.realizedTotal || 0
      rowsCount += entry.rows.length
    }
  }
  return { map, orderNumbers, fboOrderNumbers, totalJ, totalJPos: totalJ, totalRealized, rowsCount, conflicts, sourceFiles: reports.map(report => report.name) }
}

/**
 * Строит map отчёта Ozon по номеру заказа.
 * Поддерживает три формата:
 *   v1 (до августа 2026):  B=операция, E=склад, C=№заказа, J=сумма
 *   v2 (с августа 2026):   D=операция, C=группа, K=площадка, L=схема, A=№заказа, I=цена × H=кол-во = сумма
 *   v3 (с октября 2026):   C=группа «Продажи», K=площадка, L=схема, A=№заказа, P=«Сумма итого, руб.»
 *
 * @param {Array<Array<string|number>>} rows - Массив строк из XLSX (header: 1)
 * @param {1|2|3} [version] - Версия формата. Если не указана — автоопределение.
 * @returns {{ map: Object<string, {jTotal: number, jPos: number, rows: Array}>, orderNumbers: string[], fboOrderNumbers: string[], totalJ: number, totalJPos: number, rowsCount: number, version: number }}
 */
function buildReportMap(rows, version) {
  const ver = version || detectReportVersion(rows)
  const map = {}
  const orderNumbers = []
  const fboOrderNumbers = []
  let totalJ = 0
  let totalJPos = 0
  let rowsCount = 0

  const headerIndex = reportHeaderIndex(rows, ver)
  const dataStart = headerIndex + 1 // v1: 1, v2: 2, v3: заголовок может съехать
  const v3Columns = ver === 3 ? reportV3Columns(rows[headerIndex]) : null
  if (v3Columns && Object.values(v3Columns).some(index => index < 0)) {
    return { map, orderNumbers, fboOrderNumbers, totalJ, totalJPos, rowsCount, version: ver }
  }

  for (let i = dataStart; i < rows.length; i++) {
    const row = rows[i]

    if (ver === 3) {
      // ── v3: C=группа "Продажи", K=площадка "Ozon", L=схема, A=№заказа, P=«Сумма итого, руб.» ──
      if (!reportHeaderMatch(row[v3Columns.group], 'Продажи')) continue

      const platform = String(row[v3Columns.platform] || '').toLowerCase()
      if (platform && !platform.includes('ozon')) continue

      const scheme = String(row[v3Columns.scheme] || '').toLowerCase()
      const rawKey = cleanOrderKey(row[v3Columns.key])

      // FBO: собираем отдельно
      if (scheme === 'fbo') {
        if (rawKey && !fboOrderNumbers.includes(rawKey)) {
          fboOrderNumbers.push(rawKey)
        }
        continue
      }

      // FBS: участвует в сравнении. Строка «Сумма итого» уже равна цене продажи позиции.
      if (!scheme.includes('fbs')) continue
      const jVal = Math.round(parseReportSum(row[v3Columns.sum]) * 100) / 100
      if (jVal === 0) continue
      if (!rawKey) continue

      if (!map[rawKey]) {
        map[rawKey] = { jTotal: 0, jPos: 0, rows: [] }
        orderNumbers.push(rawKey)
      }
      map[rawKey].jTotal += jVal
      if (jVal > 0) map[rawKey].jPos += jVal
      map[rawKey].rows.push(row)
      totalJ += jVal
      if (jVal > 0) totalJPos += jVal
      rowsCount++
    } else if (ver === 1) {
      // ── v1: B=операция "Доставка покупателю", E=склад FBS/FBO, C=номер заказа, J=сумма ──
      if (fixCyrillicEncoding(row[1]) !== 'Доставка покупателю') continue

      const colE = String(row[4] || '').toLowerCase()
      const rawKey = cleanOrderKey(row[2])

      // FBO: собираем номера заказов для списка техподдержки, не участвуют в сравнении
      if (colE === 'fbo') {
        if (rawKey && !fboOrderNumbers.includes(rawKey)) {
          fboOrderNumbers.push(rawKey)
        }
        continue
      }

      // FBS: участвует в сравнении
      if (colE !== 'fbs') continue
      const jVal = typeof row[9] === 'number' ? row[9] : parseFloat(String(row[9]).replace(',', '.')) || 0
      if (jVal === 0) continue

      const orderKey = rawKey
      if (!orderKey) continue

      if (!map[orderKey]) {
        map[orderKey] = { jTotal: 0, jPos: 0, rows: [] }
        orderNumbers.push(orderKey)
      }
      map[orderKey].jTotal += jVal
      if (jVal > 0) map[orderKey].jPos += jVal
      map[orderKey].rows.push(row)
      totalJ += jVal
      if (jVal > 0) totalJPos += jVal
      rowsCount++
    } else {
      // ── v2: D=операция "Выручка", C=группа "Продажи", K=площадка "Ozon", L=схема, A=номер заказа, P=сумма ──
      const operation = fixCyrillicEncoding(row[3]) // колонка D — Тип начисления
      if (operation !== 'Выручка') continue

      const group = fixCyrillicEncoding(row[2]) // колонка C — Группа услуг
      if (group !== 'Продажи') continue

      // Колонки K (платформа) и L (схема) — ASCII-коды, не применяем fixCyrillicEncoding
      const platform = String(row[10] || '').toLowerCase()
      if (!platform.includes('ozon')) continue

      const scheme = String(row[11] || '').toLowerCase()
      const rawKey = cleanOrderKey(row[0]) // колонка A — ID начисления (номер заказа)

      // FBO: собираем отдельно
      if (scheme === 'fbo') {
        if (rawKey && !fboOrderNumbers.includes(rawKey)) {
          fboOrderNumbers.push(rawKey)
        }
        continue
      }

      // FBS: участвует в сравнении
      if (!scheme.includes('fbs')) continue

      // Выручка: сумма = цена продажи (колонка I) × количество (колонка H)
      // Колонка P — Сумма итого (net, после комиссий), не подходит для сверки с МС
      const price = typeof row[8] === 'number' ? row[8] : parseFloat(String(row[8]).replace(',', '.')) || 0
      const qty = typeof row[7] === 'number' ? row[7] : parseInt(String(row[7]), 10) || 1
      const jVal = price * qty
      if (jVal === 0) continue

      const orderKey = rawKey
      if (!orderKey) continue

      if (!map[orderKey]) {
        map[orderKey] = { jTotal: 0, jPos: 0, rows: [] }
        orderNumbers.push(orderKey)
      }
      map[orderKey].jTotal += jVal
      if (jVal > 0) map[orderKey].jPos += jVal
      map[orderKey].rows.push(row)
      totalJ += jVal
      if (jVal > 0) totalJPos += jVal
      rowsCount++
    }
  }

  return { map, orderNumbers, fboOrderNumbers, totalJ, totalJPos, rowsCount, version: ver }
}

/**
 * Загружает и парсит выбранные файлы отчёта площадки, строит карту заказов.
 * Сохраняет результат в window._reportMap / _reportMeta / _fboOrderNumbers
 * и возвращает построенную карту (reportMap). Переиспользуется при полном
 * рескане (runComparison) и при автосравнении по уже загруженному списку
 * заказов (change-хэндлер file-инпутов). При отсутствии файлов, конфликте
 * сумм между файлами или пустом отчёте показывает showAlert и возвращает null.
 *
 * @async
 * @returns {Promise<Object|null>} Карта отчёта reportMap либо null при ошибке/пустоте
 */
async function loadSelectedReport() {
  const files = window._selectedReportFiles || []
  const marketplace = window._selectedMarketplace || 'ozon'
  if (files.length === 0) {
    await showAlert('Сначала выберите XLSX-отчёт Ozon или Wildberries', 'Файлы не выбраны')
    return null
  }

  const reports = []
  let rows = []
  let version = marketplace === 'ozon' ? 1 : 0
  for (const file of files) {
    const fileRows = await parseMarketplaceReportFile(file, marketplace)
    const fileVersion = marketplace === 'ozon' ? detectReportVersion(fileRows) : 0
    const result = marketplace === 'ozon' ? buildReportMap(fileRows, fileVersion) : buildWbReportMap(fileRows)
    if (reports.length === 0) {
      rows = fileRows
      version = fileVersion
    }
    reports.push({ name: file.name, result, version: fileVersion })
  }
  const reportResult = mergeReportMaps(reports)
  if (reportResult.conflicts.length > 0) {
    const conflict = reportResult.conflicts[0]
    await showAlert('Заказ ' + conflict.orderKey + ' имеет разные суммы в файлах «' + conflict.firstSource + '» и «' + conflict.secondSource + '». Сверка не запущена.', 'Конфликт отчётов')
    return null
  }

  if (reportResult.orderNumbers.length === 0) {
    // Собираем отладочную информацию
    const debugLines = []
    if (rows.length > 0) {
      debugLines.push('Формат: v' + version + ' (' + (version === 1 ? 'до августа 2026' : version === 2 ? 'с августа 2026' : 'с октября 2026') + ')')
      const headerRow = rows[reportHeaderIndex(rows, version)]
      debugLines.push('Колонок в заголовке: ' + (headerRow ? headerRow.length : '?'))
      debugLines.push('Всего строк: ' + rows.length)
      // Показываем первые строки данных
      const dataStart = reportHeaderIndex(rows, version) + 1
      const maxSample = Math.min(dataStart + 4, rows.length)
      for (let ri = dataStart; ri < maxSample; ri++) {
        const r = rows[ri]
        if (version === 1) {
          const bRaw = r[1]
          const bStr = fixCyrillicEncoding(String(bRaw ?? ''))
          debugLines.push(
            'Строка ' + (ri + 1) + ': B=' + JSON.stringify(bStr) +
            ' | E=' + JSON.stringify(r[4]) +
            ' | C=' + JSON.stringify(r[2]) +
            ' | J=' + JSON.stringify(r[9])
          )
        } else if (version === 3) {
          const columns = reportV3Columns(headerRow)
          debugLines.push(
            'Строка ' + (ri + 1) + ': C=' + JSON.stringify(fixCyrillicEncoding(String(r[columns.group] == null ? '' : r[columns.group]))) +
            ' | K=' + JSON.stringify(r[columns.platform]) +
            ' | L=' + JSON.stringify(r[columns.scheme]) +
            ' | A=' + JSON.stringify(r[columns.key]) +
            ' | P=' + JSON.stringify(r[columns.sum])
          )
        } else {
          debugLines.push(
            'Строка ' + (ri + 1) + ': D=' + JSON.stringify(fixCyrillicEncoding(String(r[3] || ''))) +
            ' | C=' + JSON.stringify(fixCyrillicEncoding(String(r[2] || ''))) +
            ' | K=' + JSON.stringify(fixCyrillicEncoding(String(r[10] || ''))) +
            ' | L=' + JSON.stringify(fixCyrillicEncoding(String(r[11] || ''))) +
            ' | A=' + JSON.stringify(r[0]) +
            ' | P=' + JSON.stringify(r[15])
          )
        }
      }
    } else {
      debugLines.push('Нет строк в отчёте')
    }
    await showAlert(
      'Не найдено заказов в отчёте. Проверьте формат файла.\n\n' +
      'Ожидаемые колонки для v1 (до августа 2026):\n' +
      '  B = "Доставка покупателю"\n' +
      '  E = "FBS"\n' +
      '  C = номер заказа\n' +
      '  J = сумма (не ноль)\n\n' +
      'Ожидаемые колонки для v2 (с августа 2026):\n' +
      '  D = "Выручка"\n' +
      '  C = "Продажи"\n' +
      '  K = "Ozon"\n' +
      '  L = "FBS"\n' +
      '  P = сумма итого\n\n' +
      'Ожидаемые колонки для v3 (с октября 2026):\n' +
      '  C = "Продажи"\n' +
      '  K = "Ozon"\n' +
      '  L = "FBS"\n' +
      '  A = ID начисления\n' +
      '  P = «Сумма итого, руб.»\n\n' +
      '--- Отладка ---\n' +
      debugLines.join('\n'),
      'Нет данных для сравнения'
    )
    return null
  }

  // Сохраняем map для сравнения
  window._reportMap = reportResult.map
  window._reportMeta = {
    totalJ: reportResult.totalJ,
    totalJPos: reportResult.totalJPos,
    totalRealized: reportResult.totalRealized || 0,
    rowsCount: reportResult.rowsCount,
    version: marketplace === 'ozon' ? reports[0].version : 0,
    marketplace,
    sourceFiles: reportResult.sourceFiles
  }
  // Сохраняем FBO номера для вывода в отчёте
  window._fboOrderNumbers = reportResult.fboOrderNumbers || []

  return reportResult.map
}

/**
 * Запускает сравнение скана МойСклад с загруженным отчётом Ozon.
 * 1. Проверяет выбран ли файл отчёта
 * 2. Строит карту отчёта через loadSelectedReport()
 * 3. Заполняет поле ввода номерами заказов из отчёта
 * 4. Устанавливает флаг ожидания сравнения
 * 5. Запускает checkNumbers() — после SSE done сработает compareWithReport()
 *
 * @async
 * @returns {Promise<void>}
 */
async function runComparison() {
  // Если запрошено повторное сравнение после массовых действий
  if (window._pendingRecompare) {
    window._pendingRecompare = false
    await recompareAfterActions()
    return
  }

  const files = window._selectedReportFiles || []
  if (files.length === 0) {
    await showAlert('Сначала выберите XLSX-отчёт Ozon или Wildberries', 'Файлы не выбраны')
    return
  }

  // Если есть данные поиска — спросить
  if (ordersData.length > 0) {
    const confirmed = await showConfirm(
      'Будут очищены текущие данные и запущен поиск по номерам из отчёта.\nПродолжить?',
      'Очистить данные?'
    )
    if (!confirmed) return
  }

  try {
    // Парсинг выбранных файлов и построение карты — в переиспользуемой loadSelectedReport().
    // Возвращает null при отсутствии файлов/конфликте/пустом отчёте (loadSelectedReport
    // сама показывает showAlert), поэтому здесь достаточно раннего выхода.
    const reportMap = await loadSelectedReport()
    if (!reportMap) return

    // Заполняем поле ввода номерами заказов из отчёта (ключи карты = номера заказов)
    const input = document.getElementById('numbersInput')
    if (input) {
      input.value = Object.keys(reportMap).join('\n')
    }

    // Устанавливаем флаг: после завершения поиска запустить сравнение
    window._pendingComparison = true

    // Запускаем поиск
    await checkNumbers()
  } catch (err) {
    await showAlert('Ошибка при обработке отчёта: ' + err.message, 'Ошибка')
    window._pendingComparison = false
  }
}

/**
 * Сравнивает данные поиска (ordersData) с map отчёта Ozon.
 * Для каждого заказа определяет категорию и вычисляет разницу.
 *
 * @param {Object<string, {jTotal: number, jPos: number}>} reportMap - Map отчёта, построенный buildReportMap
 * @returns {{ summary: Object, details: Array<Object> }} Результат сравнения
 */
/**
 * Форматирует сумму для текстовых заметок сравнения.
 *
 * @param {number} value - Сумма в рублях
 * @returns {string} Строка вида «1 234 ₽»
 */
function fmtMoney(value) {
  return (Number(value) || 0).toLocaleString('ru-RU') + ' ₽'
}

function compareWithReport(reportMap) {
  // Допустимая погрешность для сравнения сумм (2 копейки — округление)
  const TOLERANCE = 0.02

  // Дубли отправлений Ozon (сумма заказа включает чужие отправления группы)
  const duplicateMap = computeOzonDuplicates()

  const details = []
  let totalD = 0
  let totalJPos = 0
  let totalDiff = 0
  let okCount = 0
  let mismatchCount = 0
  let missingCount = 0
  let partialCount = 0
  let partialOkCount = 0
  let returnCount = 0
  let marketplaceReturnNoMsCount = 0
  let duplicateCount = 0
  let duplicateSum = 0

  // Дубли отправлений Ozon — требуют исправления в МС
  const duplicateDetails = []

  // Данные о частичных возвратах для детального анализа
  const partialDetails = []

  // Заказы, требующие ручной проверки в МС
  const reviewList = []

  // Полный возврат определяется не только суммой: API может вернуть неполную
  // или округлённую returnSum. Частичный возврат сохраняем, если есть сумма
  // возврата, но нет явного признака полного возврата.
  const isFullReturn = (order, sum) => {
    if (order.isCancelled) return true
    const statusName = [
      order.statusName,
      order.ozonStatus,
      order.returnName
    ].filter(Boolean).join(' ').toLowerCase()
    const explicitFullReturn = Boolean(
      order.isFullReturn || order.fullReturn || order.status === 'full-return' ||
      /полный возврат|возврат всей|100\s*%/.test(statusName)
    )
    const returnSum = Number(order.returnSum) || 0
    return Boolean(order.hasReturn && (
      explicitFullReturn ||
      returnSum <= TOLERANCE ||
      returnSum >= sum - TOLERANCE
    ))
  }

  for (const order of ordersData) {
    if (!order.enabled) continue

    // Номер заказа — очищаем так же как в buildReportMap (cleanOrderKey)
    const orderKey = cleanOrderKey(String(order.shipmentNum).split('\n')[0])
    const entry = reportMap[orderKey]

    const reviewReason = getReviewReason(order)
    if (reviewReason) {
      reviewList.push({ orderKey, reason: reviewReason })
    }

    const sumD = order.sum || 0
    totalD += sumD

    let jPos = entry ? entry.jPos : 0
    const realizedTotal = entry ? entry.realizedTotal || 0 : 0
    let diff = sumD - jPos
    let status = ''
    let note = ''

    // Есть ли возврат на площадке (даже если в МС он не создан)
    const hasMarketplaceReturn = !!(order.returnType || order.ozonReturnInfo ||
      (order.ozonReturns && order.ozonReturns.length > 0))

    const fullReturn = isFullReturn(order, sumD) || (
      entry && hasMarketplaceReturn && !order.hasReturn && jPos <= TOLERANCE
    )

    // Дубль отправлений Ozon: в заказе МС сумма всей группы, а не своего отправления.
    // Расхождением D−J+ не считается — выносим в отдельную категорию «исправить в МС».
    const dupInfo = duplicateMap.get(order.shipmentNum)
    const isDuplicate = !!dupInfo && !!entry && !fullReturn

    if (fullReturn) {
      // Полные отмены/возвраты уже обработаны и не являются расхождениями.
      status = 'return'
      returnCount++
      totalJPos += jPos
      note = order.isCancelled ? 'Отменён в МС' : 'Полный возврат'
    } else if (isDuplicate) {
      status = 'duplicate'
      duplicateCount++
      duplicateSum += dupInfo.excess
      totalJPos += jPos
      duplicateDetails.push({
        orderKey,
        actual: dupInfo.actual,
        expected: dupInfo.expected,
        excess: dupInfo.excess,
        duplicatesOf: dupInfo.duplicatesOf,
        jPos,
        groupId: dupInfo.groupId
      })
      note = `Дубль: в МС ${fmtMoney(dupInfo.actual)}, по отправлению ${fmtMoney(dupInfo.expected)} — лишнее ${fmtMoney(dupInfo.excess)}`
    } else if (!entry) {
      // Заказ есть в МС, но не найден в отчёте
      status = 'missing-in-report'
      missingCount++
      totalJPos += 0
      totalDiff += sumD
      note = 'Нет в отчёте ' + marketplaceName(window._reportMeta?.marketplace || 'ozon')
      diff = sumD
    } else if (order.hasReturn && !order.isCancelled && (order.returnSum || 0) > 0 && (order.returnSum || 0) < (order.sum || 0) - TOLERANCE) {
      // Частичный возврат: часть заказа возвращена, часть оплачена — и на
      // оплаченную часть уже создан платёж. Такой заказ закрыт по деньгам
      // (оплата + возврат = сумма), поэтому расхождением не является:
      // отчёт Ozon/WB показывает в J только проданные позиции, методика
      // подсчёта различается — не засоряем таблицу частичных.
      const retF = Number(order.returnSum) || 0
      const paid = Number(order.paid) || 0
      const settled = paid + retF >= sumD - TOLERANCE
      const adjustedDiff = diff - retF
      totalJPos += jPos

      if (settled || Math.abs(adjustedDiff) <= TOLERANCE) {
        status = 'partial-ok'
        partialOkCount++
        note = `Частичный возврат ${fmtMoney(retF)} учтён (закрыт по деньгам)`
      } else {
        status = 'partial'
        partialCount++
        totalDiff += adjustedDiff
        partialDetails.push({
          orderKey,
          sumD,
          retF,
          payG: paid,
          jPos,
          diff: adjustedDiff
        })
        note = `Частичный возврат ${fmtMoney(retF)}; расхождение ${fmtMoney(adjustedDiff)}`
      }
    } else if (!order.hasReturn && hasMarketplaceReturn) {
      // Возвращён на площадке (Ozon/WB), но в МС возврат не создан
      status = 'marketplace-return'
      marketplaceReturnNoMsCount++
      totalJPos += jPos
      totalDiff += diff
      note = 'Возвращён на площадке — есть J+ в отчёте, но возврат в МС не оформлен'
    } else if (Math.abs(diff) < TOLERANCE) {
      // Разница в пределах 2 копеек — считаем совпадением (округление)
      status = 'ok'
      okCount++
      totalJPos += jPos
      note = 'Совпадает'
    } else {
      // Реальное расхождение без возврата/отмены — аномалия
      status = 'mismatch'
      mismatchCount++
      totalJPos += jPos
      totalDiff += diff
      note = 'Расхождение на ' + (diff > 0 ? '+' : '') + Math.round(Math.abs(diff) * 100) / 100 + ' ₽'
    }

    details.push({
      orderKey,
      sumD,
      retF: order.returnSum || 0,
      payG: order.paid || 0,
      jPos,
      realizedTotal,
      diff,
      status,
      note,
      hasReturn: order.hasReturn,
      isCancelled: order.isCancelled,
      statusName: order.statusName || '',
      orderName: order.orderName || '',
      storeName: order.storeName || '',
      // Данные о позициях для детального разбора
      orderPositions: order.orderPositions || [],
      demandPositions: order.demandPositions || [],
      // Данные о возврате на площадке (Ozon — ClientReturn, WB — returnType и т.д.)
      returnType: order.returnType || '',
      ozonReturnInfo: order.ozonReturnInfo || '',
      ozonReturns: order.ozonReturns || [],
      ozonOrderId: order.ozonOrderId || '',
      marketplaceReturnPrice: order.marketplaceReturnPrice || 0,
      ozonStatus: order.ozonStatus || '',
      wbReturnInfo: order.wbReturnInfo || '',
      hasMarketplaceReturn: hasMarketplaceReturn
    })
  }

  // Формируем повествовательную сводку как в report-comparison.md
  let narrative = ''
  if (totalD > 0) {
    narrative += `Результат анализа расхождений:\n`
    narrative += `${totalD.toLocaleString('ru-RU')} = общая сумма D по всем ${details.length} заказам скана.\n\n`
    narrative += `${totalJPos.toLocaleString('ru-RU')} = J+ отчёта по заказам, совпавшим со сканом`

    if (partialOkCount > 0) {
      narrative += `\n\nЧастичные возвраты (${partialOkCount}) учтены: разница D − J равна сумме возврата,\n`
      narrative += `поэтому в расхождения не включаются.`
    }
    if (partialDetails.length > 0) {
      narrative += `\n\nРазница: ${totalDiff.toLocaleString('ru-RU')} ₽\n\n`
      narrative += `Откуда ${totalDiff.toLocaleString('ru-RU')}?\n`
      narrative += `Это частичные возвраты (${partialDetails.length}), где разница D − J\n`
      narrative += `не совпадает с суммой возврата (учтён возврат, но есть остаток):\n\n`
    }
  }

  const summary = {
    totalD,
    totalJPos,
    totalDiff,
    okCount,
    mismatchCount,
    missingCount,
    partialCount,
    partialOkCount,
    returnCount,
    marketplaceReturnNoMsCount,
    total: details.length,
    narrative,
    partialDetails,
    reviewList,
    duplicateCount,
    duplicateSum,
    duplicateDetails
  }

  return { summary, details }
}

/**
 * Рендерит панель результатов сравнения в модал #comparisonModalContent.
 * Показывает сводку (Total D, J+, разница, счётчики), цветовые блоки,
 * повествовательный блок с анализом расхождений, таблицу частичных возвратов,
 * детальную таблицу и секцию after-actions (если есть).
 *
 * @param {{ summary: Object, details: Array<Object> }} stats - результат сравнения
 * @returns {void}
 */
function renderComparisonPanel(stats) {
  const { summary, details } = stats
  const output = document.getElementById('comparisonModalContent')
  if (!output) return

  const fmt = (n) => (n || 0).toLocaleString('ru-RU')
  const fmtSum = (n) => {
    if (n == null || n === 0) return '—'
    return (n > 0 ? '' : '') + fmt(Math.abs(n)) + ' ₽'
  }
  // Форматирует разницу со знаком, чтобы направление расхождения было видно.
  const fmtDiff = (n) => {
    if (n == null) return '—'
    const sign = n > 0 ? '+' : (n < 0 ? '-' : '')
    return sign + fmt(Math.abs(n)) + ' ₽'
  }
  const marketplace = window._reportMeta?.marketplace || 'ozon'
  const marketplaceTitle = marketplaceName(marketplace)
  const sources = window._reportMeta?.sourceFiles || []
  const reportRealizedTotal = window._reportMeta?.totalRealized || 0
  const panelTitle = document.getElementById('comparisonPanelTitle')
  const modalTitle = document.getElementById('comparisonModalTitle')
  if (panelTitle) panelTitle.textContent = 'Сравнение с отчётом ' + marketplaceTitle
  if (modalTitle) modalTitle.textContent = '📊 Сравнение с отчётом ' + marketplaceTitle

  // Показываем кнопки
  const btnView = document.getElementById('btnViewComparison')
  if (btnView) btnView.style.display = ''
  // Скрываем старую инлайн-панель
  const oldPanel = document.getElementById('comparisonPanel')
  if (oldPanel) oldPanel.style.display = 'none'

  // ── Сводка (2 колонки) ──
  let html = '<div class="comparison-summary-grid">'
  html += '<div class="comparison-summary-item"><div class="label">Площадка</div><div class="value">' + escapeHtml(marketplaceTitle) + '</div></div>'
  html += '<div class="comparison-summary-item"><div class="label">Файлы-источники</div><div class="value">' + escapeHtml(sources.join(', ')) + '</div></div>'

  // Total D
  html += '<div class="comparison-summary-item">'
  html += '<div class="label">💰 Total D (МойСклад)</div>'
  html += '<div class="value">' + fmt(summary.totalD) + ' ₽</div>'
  html += '</div>'

  // Total J+
  html += '<div class="comparison-summary-item">'
  html += '<div class="label">📄 Сумма отчёта для сверки (O)</div>'
  html += '<div class="value">' + fmt(summary.totalJPos) + ' ₽</div>'
  html += '</div>'
  if (marketplace === 'wb') {
    html += '<div class="comparison-summary-item"><div class="label">💳 WB реализовано (P)</div><div class="value">' + fmt(reportRealizedTotal) + ' ₽</div></div>'
  }

  // Разница
  const diffClass = Math.abs(summary.totalDiff) < 1 ? 'ok' : 'diff'
  html += '<div class="comparison-summary-item">'
  html += '<div class="label">⚖️ Разница (D − J+)</div>'
  html += '<div class="value ' + diffClass + '">' + fmt(summary.totalDiff) + ' ₽</div>'
  html += '</div>'

  // Совпало: полные отмены и возвраты считаются обработанными.
  html += '<div class="comparison-summary-item">'
  html += '<div class="label"><span class="comparison-status-ok"></span> Совпало</div>'
  html += '<div class="value ok">' + (summary.okCount + summary.returnCount + (summary.partialOkCount || 0)) + '</div>'
  html += '</div>'

  // Расхождения / Частичные
  html += '<div class="comparison-summary-item">'
  html += '<div class="label"><span class="comparison-status-partial"></span> Расхождений / Частичных</div>'
  html += '<div class="value diff">' + (summary.mismatchCount + summary.partialCount) + '</div>'
  html += '</div>'

  // Не найдено в отчёте
  html += '<div class="comparison-summary-item">'
  html += '<div class="label"><span class="comparison-status-missing"></span> Не найдено в отчёте</div>'
  html += '<div class="value missing">' + summary.missingCount + '</div>'
  html += '</div>'

  // Полные возвраты и отмены — отдельная информационная категория, не расхождение.
  html += '<div class="comparison-summary-item">'
  html += '<div class="label"><span class="comparison-status-return"></span> Полных возвратов (отмены) — ОК</div>'
  html += '<div class="value">' + summary.returnCount + '</div>'
  html += '</div>'

  // Возвращено на площадке, нет в МС
  if (summary.marketplaceReturnNoMsCount > 0) {
    html += '<div class="comparison-summary-item">'
    html += '<div class="label"><span class="comparison-status-partial"></span> 🔄 Возврат на площадке, нет в МС</div>'
    html += '<div class="value diff">' + summary.marketplaceReturnNoMsCount + '</div>'
    html += '</div>'
  }

  // Дубли отправлений Ozon — нужно исправить в МС
  const duplicateDetails = summary.duplicateDetails || []
  if (duplicateDetails.length > 0) {
    html += '<div class="comparison-summary-item">'
    html += '<div class="label" style="color:var(--error)">⧉ Дубли отправлений — исправить</div>'
    html += '<div class="value missing">' + duplicateDetails.length + '</div>'
    html += '</div>'
  }

  // Требует ручной проверки
  const reviewList = summary.reviewList || []
  if (reviewList.length > 0) {
    html += '<div class="comparison-summary-item">'
    html += '<div class="label" style="color:var(--warning)">⚠ Требует проверки</div>'
    html += '<div class="value diff">' + reviewList.length + '</div>'
    html += '</div>'
  }

  // Всего заказов
  html += '<div class="comparison-summary-item">'
  html += '<div class="label">📦 Всего заказов в скане</div>'
  html += '<div class="value">' + summary.total + '</div>'
  html += '</div>'

  html += '</div>' // .comparison-summary-grid

  // ── Дубли отправлений Ozon: нужно исправить в МойСклад ──
  if (duplicateDetails.length > 0) {
    html += '<div class="cmp-block-diff cmp-block-duplicate">'
    html += '<strong style="color:var(--error)">⧉ Дубли отправлений Ozon</strong> — заказов: <strong>' + duplicateDetails.length + '</strong>'
    html += ' · лишнее в МС: <strong>' + fmtMoney(summary.duplicateSum) + '</strong><br>'
    html += '<span class="comparison-diff-caption">В заказе МС записаны товары других отправлений той же группы Ozon. Нужно исправить в МойСклад: убрать лишние позиции или разбить заказ по отправлениям.</span>'
    html += '<table class="comparison-table"><thead><tr>'
    html += '<th>Отправление</th><th>В МС</th><th>Должно быть</th><th>Лишнее</th><th>Дублирует</th>'
    html += '</tr></thead><tbody>'
    for (const d of duplicateDetails) {
      html += '<tr>'
      html += '<td>' + esc(d.orderKey) + '</td>'
      html += '<td>' + fmtMoney(d.actual) + '</td>'
      html += '<td>' + fmtMoney(d.expected) + '</td>'
      html += '<td class="value diff">' + fmtMoney(d.excess) + '</td>'
      html += '<td>' + esc((d.duplicatesOf || []).join(', ') || '—') + '</td>'
      html += '</tr>'
    }
    html += '</tbody></table>'
    html += '</div>'
  }

  // ── Заказы, требующие ручной проверки в МС ──
  if (reviewList.length > 0) {
    html += '<div class="cmp-block-diff">'
    html += '<strong style="color:var(--warning)">⚠ Требует проверки в МС</strong> — заказов: <strong>' + reviewList.length + '</strong><br>'
    html += '<span class="comparison-diff-caption">Данные скана расходятся с состоянием МойСклад. Обновите строку ⟳ или проверьте вручную.</span>'
    html += '<table class="comparison-table"><thead><tr><th>Заказ</th><th>Причина</th></tr></thead><tbody>'
    for (const rv of reviewList) {
      html += '<tr><td>' + esc(rv.orderKey) + '</td><td>' + esc(rv.reason) + '</td></tr>'
    }
    html += '</tbody></table>'
    html += '</div>'
  }

  // ── Реальные расхождения: mismatch / partial / missing / возврат на площадке ──
  // Единый источник списка проблемных заказов для таблицы Δ и детального разбора.
  const problemDetails = details.filter(d =>
    d.status === 'mismatch' || d.status === 'partial' || d.status === 'missing-in-report' || d.status === 'marketplace-return'
  )

  if (problemDetails.length === 0) {
    // Расхождений нет — явное сообщение вместо пустых секций и дублей
    html += '<div class="cmp-block-total comparison-no-diff"><strong>✅ Расхождений нет</strong></div>'
  } else {
    // ── Заказы, образующие реальное расхождение (таблица Δ) ──
    const diffOrders = problemDetails.filter(d => d.status === 'mismatch' || d.status === 'partial')
    if (diffOrders.length > 0) {
      html += '<div class="cmp-block-diff">'
      html += '<strong>⚠️ Расхождение</strong> — D − J+ = <strong>' + fmtDiff(summary.totalDiff) + '</strong> · заказов: <strong>' + diffOrders.length + '</strong><br>'
      html += '<span class="comparison-diff-caption">Полные отмены и полные возвраты в список не включены.</span>'
      html += '<table class="comparison-table"><thead><tr>'
      html += '<th>№ заказа покупателя</th><th>D (скан)</th><th>J+ (отчёт)</th><th>Δ (D − J+)</th>'
      html += '</tr></thead><tbody>'
      for (const d of diffOrders) {
        html += '<tr>'
        html += '<td>' + escapeHtml(d.orderKey) + '</td>'
        html += '<td>' + fmtSum(d.sumD) + '</td>'
        html += '<td>' + fmtSum(d.jPos) + '</td>'
        html += '<td class="' + (d.diff < 0 ? 'diff-neg' : 'diff-pos') + '">' + fmtDiff(d.diff) + '</td>'
        html += '</tr>'
      }
      html += '</tbody></table></div>'
    }
  }

  // ── Повествовательный блок ──
  if (summary.narrative) {
    html += '<div class="comparison-narrative">' + esc(summary.narrative) + '</div>'
  }

  // ── Таблица частичных возвратов ──
  if (summary.partialDetails && summary.partialDetails.length > 0) {
    html += '<div class="cmp-block-diff">'
    html += '<strong>📋 Таблица частичных возвратов</strong><br>'
    html += '<table class="comparison-table">'
    html += '<thead><tr>'
    html += '<th>Заказ</th><th>D (скан)</th><th>F (возврат)</th><th>G (платёж)</th><th>J+ (отчёт)</th><th>Разрыв</th>'
    html += '</tr></thead><tbody>'
    for (const pd of summary.partialDetails) {
      html += '<tr>'
      html += '<td>' + esc(pd.orderKey) + '</td>'
      html += '<td>' + fmtSum(pd.sumD) + '</td>'
      html += '<td>' + fmtSum(pd.retF) + '</td>'
      html += '<td>' + fmtSum(pd.payG) + '</td>'
      html += '<td>' + fmtSum(pd.jPos) + '</td>'
      html += '<td>' + fmtSum(pd.diff) + '</td>'
      html += '</tr>'
    }
    // Итоговая строка
    const pSum = (fn) => summary.partialDetails.reduce((s, d) => s + fn(d), 0)
    html += '<tr style="font-weight:700;border-top:2px solid rgba(255,255,255,0.15)">'
    html += '<td>Итого</td>'
    html += '<td>' + fmtSum(pSum(d => d.sumD)) + '</td>'
    html += '<td>' + fmtSum(pSum(d => d.retF)) + '</td>'
    html += '<td>' + fmtSum(pSum(d => d.payG)) + '</td>'
    html += '<td>' + fmtSum(pSum(d => d.jPos)) + '</td>'
    html += '<td>' + fmtSum(pSum(d => d.diff)) + '</td>'
    html += '</tr>'
    html += '</tbody></table>'
    html += '</div>'
  }

  // ── Детальный разбор по заказам с расхождениями ──
  // problemDetails уже вычислен выше (единый источник проблемных заказов).
  if (problemDetails.length > 0) {
    html += '<div class="cmp-section cmp-detail-breakdown">'
    html += '<h4>🔍 Детальный разбор по заказам</h4>'
    html += '<p style="font-size:0.8rem;color:var(--text-muted);margin-bottom:8px;">'
    html += 'Показаны заказы с расхождениями. '
    html += '<span class="item-shipped-label">🟢 Отгружено</span> · '
    html += '<span class="item-cancelled-label">🔴 Не отгружено / отменено</span>'
    html += '</p>'

    for (const d of problemDetails) {
      // Определяем статусный класс для заголовка
      let headerClass = 'cmp-order-header'
      if (d.status === 'return' || d.isCancelled) headerClass += ' order-cancelled'
      else if (d.status === 'partial') headerClass += ' order-partial'
      else if (d.status === 'mismatch') headerClass += ' order-mismatch'
      else if (d.status === 'missing-in-report') headerClass += ' order-missing'
      else if (d.status === 'marketplace-return') headerClass += ' order-mismatch'

      // Собираем позиции: demandPositions — отгружено (зелёный),
      // orderPositions без demandPositions — не отгружено (красный)
      const shippedCodes = new Set(
        (d.demandPositions || []).map(p => p.code).filter(Boolean)
      )

      html += '<details open class="cmp-order-detail">'
      html += '<summary class="' + headerClass + '">'
      html += '<span class="order-key">' + escapeHtml(d.orderKey) + '</span>'
      // Бейдж возврата на площадке (если есть)
      if (d.hasMarketplaceReturn && !d.hasReturn) {
        html += '<span class="order-mp-return-badge">🔄 Возвращён на площадке</span>'
      }
      html += '<span class="order-note">' + escapeHtml(d.note) + '</span>'
      html += '<span class="order-sums">'
      html += 'D: <strong>' + fmtSum(d.sumD) + '</strong> · '
      html += 'J+: <strong>' + fmtSum(d.jPos) + '</strong> · '
      html += '<span class="' + (d.diff < 0 ? 'diff-neg' : 'diff-pos') + '">Δ ' + fmtSum(d.diff) + '</span>'
      html += '</span>'
      if (d.orderName) html += '<span class="order-name-small">' + escapeHtml(d.orderName) + '</span>'
      html += '</summary>'

      // Отгруженные позиции (demandPositions) — зелёные
      const shipped = d.demandPositions || []
      // Неотгруженные позиции (orderPositions, которых нет в demand) — красные
      const ordered = d.orderPositions || []
      const notShipped = ordered.filter(p =>
        !p.code || !shippedCodes.has(p.code)
      )

      const hasAnyItems = shipped.length > 0 || notShipped.length > 0

      if (hasAnyItems) {
        html += '<table class="cmp-items-table">'
        html += '<thead><tr>'
        html += '<th>Статус</th><th>Код</th><th>Наименование</th>'
        html += '<th>Цена</th><th>Кол-во</th><th>Сумма</th>'
        html += '</tr></thead><tbody>'

        // Зелёные — отгружено
        for (const p of shipped) {
          const sum = (p.price || 0) * (p.quantity || 0)
          html += '<tr class="item-shipped">'
          html += '<td class="item-status-icon">🟢</td>'
          html += '<td>' + escapeHtml(p.code || '—') + '</td>'
          html += '<td>' + escapeHtml(p.name || '—') + '</td>'
          html += '<td>' + fmt(p.price || 0) + ' ₽</td>'
          html += '<td>' + (p.quantity || 0) + '</td>'
          html += '<td><strong>' + fmt(sum) + ' ₽</strong></td>'
          html += '</tr>'
        }

        // Красные — не отгружено (не найдено в demandPositions)
        for (const p of notShipped) {
          const sum = (p.price || 0) * (p.quantity || 0)
          html += '<tr class="item-cancelled">'
          html += '<td class="item-status-icon">🔴</td>'
          html += '<td>' + escapeHtml(p.code || '—') + '</td>'
          html += '<td>' + escapeHtml(p.name || '—') + '</td>'
          html += '<td>' + fmt(p.price || 0) + ' ₽</td>'
          html += '<td>' + (p.quantity || 0) + '</td>'
          html += '<td><strong>' + fmt(sum) + ' ₽</strong></td>'
          html += '</tr>'
        }

        html += '</tbody></table>'
      } else {
        // Если нет позиций — показываем развёрнутую информацию о заказе
        html += '<div class="cmp-no-items">'
        html += '<span>D = ' + fmtSum(d.sumD) + '</span> · '
        html += '<span>Возврат: ' + fmtSum(d.retF) + '</span> · '
        html += '<span>Оплата: ' + fmtSum(d.payG) + '</span> · '
        html += '<span>J+ = ' + fmtSum(d.jPos) + '</span>'
        if (d.statusName) html += ' · <span class="status-badge">' + escapeHtml(d.statusName) + '</span>'
        html += '</div>'
      }

      // ── Блок информации о возврате на площадке ──
      if (d.hasMarketplaceReturn && !d.hasReturn) {
        html += '<div class="cmp-mp-return-info">'
        html += '<span class="cmp-mp-return-icon">🔄</span> '
        html += '<strong>Возврат на площадке:</strong> '
        if (d.returnType === 'ClientReturn') html += 'возврат клиента Ozon'
        else if (d.returnType) html += escapeHtml(d.returnType)
        else html += 'зафиксирован'
        if (d.ozonReturnInfo) html += ' · ' + escapeHtml(d.ozonReturnInfo)
        if (d.ozonReturns && d.ozonReturns.length > 0) {
          html += '<div style="margin-top:4px;font-size:0.8rem;color:var(--text-muted);">'
          for (var ri = 0; ri < d.ozonReturns.length; ri++) {
            var ret = d.ozonReturns[ri]
            html += '📦 ' + escapeHtml(ret.product_name || '') +
              ' — статус: ' + escapeHtml(ret.status_display || ret.status_sys || '?')
            if (ret.product_price) html += ' · ' + Number(ret.product_price).toLocaleString('ru-RU') + ' ₽'
            html += '<br>'
          }
          html += '</div>'
        }
        html += '</div>'
      }

      html += '</details>'
    }

    html += '</div>'
  }

  // ── FBO cписок ──
  const fboNumbers = window._fboOrderNumbers || []
  if (fboNumbers.length > 0) {
    html += '<div class="cmp-section">'
    html += '<h4>📋 FBO заказы</h4>'
    html += '<p style="font-size:0.8rem;color:var(--text-muted);margin-bottom:6px;">По каким FBS отправлениям были проданы эти FBO заказы?</p>'
    html += '<code style="font-size:0.8rem;word-break:break-all;color:#eab308;">' + escapeHtml(fboNumbers.join(', ')) + '</code>'
    html += '</div>'
  }

  // ── Секция after-actions (Stage 3) ──
  if (window._comparisonDiffLog && window._comparisonDiffLog.length > 0) {
    const diffLog = window._comparisonDiffLog
    html += '<div class="cmp-section cmp-section-actions">'
    html += '<h4>📋 После массовых действий</h4>'
    html += '<p>Изменено <strong>' + diffLog.length + '</strong> заказов после массовой операции (повторное нажатие «Сравнить»):</p>'
    html += '<table class="cmp-diff-table">'
    html += '<tr><th>Заказ</th><th>Изменения</th></tr>'
    for (const item of diffLog) {
      html += '<tr><td>' + escapeHtml(item.orderKey) + '</td><td>'
      for (const change of item.changes) {
        html += '<div>' + escapeHtml(change) + '</div>'
      }
      html += '</td></tr>'
    }
    html += '</table>'

    // Было/Стало
    if (window._comparisonBaselineStats) {
      const bs = window._comparisonBaselineStats
      html += '<div class="cmp-before-after">'
      html += '<div class="cmp-before">'
      html += '<h5>📌 До действий</h5>'
      html += '<p>Total D: ' + fmt(bs.totalD) + ' ₽</p>'
      html += '<p>Total J+: ' + fmt(bs.totalJPos) + ' ₽</p>'
      html += '<p>Разница: ' + fmt(bs.totalDiff) + ' ₽ ⚠️</p>'
      html += '</div>'
      html += '<div class="cmp-after">'
      html += '<h5>✅ После действий</h5>'
      html += '<p>Total D: ' + fmt(summary.totalD) + ' ₽</p>'
      html += '<p>Total J+: ' + fmt(summary.totalJPos) + ' ₽</p>'
      html += '<p>Разница: ' + fmt(summary.totalDiff) + ' ₽ ⚠️</p>'
      html += '</div>'
      html += '</div>'

      // Легенда
      const deltaDiff = summary.totalDiff - bs.totalDiff
      const paidCount = diffLog.filter(i => i.changes.some(c => c.includes('Оплата') && c.includes('создана'))).length
      let paidSum = 0
      for (const item of diffLog) {
        const payMatch = item.changes.find(c => c.includes('Сумма оплаты'))
        if (payMatch) {
          const m = payMatch.match(/→\s*([\d\s]+)/)
          if (m) paidSum += parseInt(m[1].replace(/\s/g, '')) || 0
        }
      }
      let retSum = 0
      for (const item of diffLog) {
        const retMatch = item.changes.find(c => c.includes('Сумма возврата'))
        if (retMatch) {
          const m = retMatch.match(/→\s*([\d\s]+)/)
          if (m) retSum += parseInt(m[1].replace(/\s/g, '')) || 0
        }
      }

      html += '<div class="cmp-legend">'
      html += '<strong>Что произошло:</strong>'
      html += '<ul>'
      if (paidCount > 0) html += '<li>Создано <strong>' + paidCount + '</strong> платежей на сумму <strong>' + fmt(paidSum) + ' ₽</strong></li>'
      if (retSum > 0) html += '<li>Создано возвратов на сумму <strong>' + fmt(retSum) + ' ₽</strong></li>'
      html += '<li>Разница: <strong>' + fmt(bs.totalDiff) + ' ₽ → ' + fmt(summary.totalDiff) + ' ₽</strong> (' + (deltaDiff >= 0 ? '+' : '') + fmt(Math.abs(deltaDiff)) + ' ₽)</li>'
      html += '</ul>'
      html += '</div>'
    }

    html += '</div>'
  }

  output.innerHTML = html
}

/**
 * Открывает модал сравнения. Если контент пуст — рендерит заново.
 * @returns {void}
 */
function openComparisonModal() {
  // Всегда пересчитываем сравнение на текущем состоянии ordersData
  if (window._reportMap) {
    window._lastComparisonResult = compareWithReport(window._reportMap)
    renderComparisonPanel(window._lastComparisonResult)
  }
  const modal = document.getElementById('comparisonModal')
  if (modal) modal.classList.add('show')
}

/**
 * Закрывает модал сравнения.
 * @returns {void}
 */
function closeComparisonModal() {
  const modal = document.getElementById('comparisonModal')
  if (modal) modal.classList.remove('show')
}

/**
 * Скачивает отчёт сравнения в формате XLSX с тремя листами:
 *   «Сравнение»     — сводная таблица по заказам,
 *   «Детальный разбор» — постатейная детализация с товарными позициями,
 *   «Итоги»         — сводка, анализ, частичные возвраты, дисбаланс калькулятора.
 *
 * @returns {void}
 */
function downloadComparisonReport() {
  const lastResult = window._lastComparisonResult
  if (!lastResult || !lastResult.details || lastResult.details.length === 0) {
    showStatus('Нет данных для скачивания — выполните сравнение')
    return
  }

  const { summary, details } = lastResult

  const fmtNum = (n) => (n || 0).toLocaleString('ru-RU')
  const fmtSum = (n) => {
    if (n == null || n === 0) return '—'
    return fmtNum(Math.abs(n)) + ' ₽'
  }

  // ─── Общие стили ───
  var styleHeader = {
    fill: { patternType: 'solid', fgColor: { rgb: '003366' } },
    font: { name: 'Calibri', sz: 11, bold: true, color: { rgb: 'FFFFFF' } },
    alignment: { horizontal: 'center', vertical: 'center', wrapText: true },
    border: { top: { style: 'thin', color: { rgb: 'CCCCCC' } }, bottom: { style: 'thin', color: { rgb: 'CCCCCC' } }, left: { style: 'thin', color: { rgb: 'CCCCCC' } }, right: { style: 'thin', color: { rgb: 'CCCCCC' } } }
  }
  var styleCell = {
    font: { name: 'Calibri', sz: 11, color: { rgb: '003366' } },
    alignment: { vertical: 'center', wrapText: true },
    border: { top: { style: 'thin', color: { rgb: 'CCCCCC' } }, bottom: { style: 'thin', color: { rgb: 'CCCCCC' } }, left: { style: 'thin', color: { rgb: 'CCCCCC' } }, right: { style: 'thin', color: { rgb: 'CCCCCC' } } }
  }
  var styleSectionTitle = {
    fill: { patternType: 'solid', fgColor: { rgb: '1a3a6b' } },
    font: { name: 'Calibri', sz: 12, bold: true, color: { rgb: 'FFFFFF' } },
    alignment: { vertical: 'center' },
    border: { top: { style: 'thin', color: { rgb: 'CCCCCC' } }, bottom: { style: 'thin', color: { rgb: 'CCCCCC' } }, left: { style: 'thin', color: { rgb: 'CCCCCC' } }, right: { style: 'thin', color: { rgb: 'CCCCCC' } } }
  }
  var styleGreen = {
    fill: { patternType: 'solid', fgColor: { rgb: 'C6EFCE' } },
    font: { name: 'Calibri', sz: 11, color: { rgb: '006100' } },
    alignment: { vertical: 'center' },
    border: { top: { style: 'thin', color: { rgb: 'CCCCCC' } }, bottom: { style: 'thin', color: { rgb: 'CCCCCC' } }, left: { style: 'thin', color: { rgb: 'CCCCCC' } }, right: { style: 'thin', color: { rgb: 'CCCCCC' } } }
  }
  var styleRed = {
    fill: { patternType: 'solid', fgColor: { rgb: 'FFC7CE' } },
    font: { name: 'Calibri', sz: 11, color: { rgb: '9C0006' } },
    alignment: { vertical: 'center' },
    border: { top: { style: 'thin', color: { rgb: 'CCCCCC' } }, bottom: { style: 'thin', color: { rgb: 'CCCCCC' } }, left: { style: 'thin', color: { rgb: 'CCCCCC' } }, right: { style: 'thin', color: { rgb: 'CCCCCC' } } }
  }
  var styleYellow = {
    fill: { patternType: 'solid', fgColor: { rgb: 'FFEB9C' } },
    font: { name: 'Calibri', sz: 11, bold: true, color: { rgb: '9C6500' } },
    alignment: { vertical: 'center' },
    border: { top: { style: 'thin', color: { rgb: 'CCCCCC' } }, bottom: { style: 'thin', color: { rgb: 'CCCCCC' } }, left: { style: 'thin', color: { rgb: 'CCCCCC' } }, right: { style: 'thin', color: { rgb: 'CCCCCC' } } }
  }
  var styleOrderHeader = {
    fill: { patternType: 'solid', fgColor: { rgb: 'E8EAF6' } },
    font: { name: 'Calibri', sz: 11, bold: true, color: { rgb: '1a237e' } },
    alignment: { vertical: 'center' },
    border: { top: { style: 'thin', color: { rgb: '999999' } }, bottom: { style: 'thin', color: { rgb: '999999' } }, left: { style: 'thin', color: { rgb: '999999' } }, right: { style: 'thin', color: { rgb: '999999' } } }
  }

  // ─── Вспомогательная: применить стиль к диапазону ───
  function applyRangeStyle(ws, startRow, endRow, startCol, endCol, style) {
    for (var R = startRow; R <= endRow; R++) {
      for (var C = startCol; C <= endCol; C++) {
        var addr = XLSX.utils.encode_cell({ r: R, c: C })
        if (ws[addr]) ws[addr].s = JSON.parse(JSON.stringify(style))
      }
    }
  }

  // ─── Вспомогательная: применить стили к строкам по карте ───
  function applyRowStyles(ws, rowStyles) {
    if (!ws['!ref']) return
    var range = XLSX.utils.decode_range(ws['!ref'])
    for (var R = range.s.r; R <= range.e.r; R++) {
      var s = rowStyles[R]
      if (!s) continue
      for (var C = range.s.c; C <= range.e.c; C++) {
        var addr = XLSX.utils.encode_cell({ r: R, c: C })
        if (ws[addr]) ws[addr].s = JSON.parse(JSON.stringify(s))
      }
    }
  }

  // ═══════════════════════════════════════════════════════════════
  // Лист 1: «Сравнение» — сводная таблица по заказам
  // ═══════════════════════════════════════════════════════════════
  const rowsCompare = []
  const compareRowStyles = {}
  var cr = 0

  // Заголовок
  const marketplace = window._reportMeta?.marketplace || 'ozon'
  const sources = window._reportMeta?.sourceFiles || []
  const reportRealizedTotal = window._reportMeta?.totalRealized || 0
  rowsCompare.push(['Площадка', marketplaceName(marketplace)])
  rowsCompare.push(['Файлы-источники', sources.join(', ')])
  rowsCompare.push([])
  rowsCompare.push(['Номер заказа', 'D (МС)', 'F (возврат)', 'G (платёж)', marketplace === 'wb' ? 'O (цена розничная)' : 'Сумма отчёта', marketplace === 'wb' ? 'P (реализовано WB)' : '', 'Разница', 'Статус', 'Примечание', 'Позиций в заказе', 'Отгружено'])
  cr = 3
  compareRowStyles[cr] = styleHeader; cr++

  // Данные
  for (const d of details) {
    var shippedCount = (d.demandPositions || []).length
    var orderedCount = (d.orderPositions || []).length
    rowsCompare.push([d.orderKey, d.sumD, d.retF, d.payG, d.jPos, marketplace === 'wb' ? d.realizedTotal : '', d.diff, d.status, d.note, orderedCount, shippedCount])
    // Выбираем стиль строки по статусу
    var rs = styleCell
    if (d.status === 'ok') {
      rs = styleGreen
    } else if (d.status === 'return' || d.isCancelled) {
      rs = styleYellow
    } else if (d.status === 'missing-in-report') {
      rs = styleRed
    }
    compareRowStyles[cr] = rs; cr++
  }

  const wsCompare = XLSX.utils.aoa_to_sheet(rowsCompare)
  wsCompare['!cols'] = [
    { wch: 26 }, { wch: 14 }, { wch: 14 }, { wch: 14 },
    { wch: 14 }, { wch: 14 }, { wch: 20 }, { wch: 28 },
    { wch: 16 }, { wch: 14 }
  ]
  applyRowStyles(wsCompare, compareRowStyles)

  // ═══════════════════════════════════════════════════════════════
  // Лист 2: «Детальный разбор» — постатейная детализация с товарами
  // ═══════════════════════════════════════════════════════════════
  const rowsDetail = []
  const detailRowStyles = {}
  var dr = 0

  // Заголовок листа
  rowsDetail.push(['ДЕТАЛЬНЫЙ РАЗБОР ПО ЗАКАЗАМ — товарные позиции'])
  detailRowStyles[dr] = styleSectionTitle; dr++

  rowsDetail.push(['Показаны заказы с расхождениями. Отгружено 🟢 / Не отгружено 🔴'])
  detailRowStyles[dr] = {
    font: { name: 'Calibri', sz: 10, italic: true, color: { rgb: '666666' } }
  }; dr++

  // Заголовки колонок для детального разбора
  var detailCols = ['Статус', 'Код', 'Наименование', 'Цена', 'Кол-во', 'Сумма']
  var numDetailCols = detailCols.length

  // Фильтруем только проблемные заказы
  const problemDetails = details.filter(d =>
    d.status === 'mismatch' || d.status === 'partial' || d.status === 'missing-in-report' || d.status === 'marketplace-return'
  )

  if (problemDetails.length === 0) {
    rowsDetail.push(['Нет заказов с расхождениями — все совпадают.'])
    detailRowStyles[dr] = styleGreen; dr++
  }

  for (const d of problemDetails) {
    // Пустая строка-разделитель
    rowsDetail.push([''])
    dr++

    // Заголовок заказа (объединённый стиль на всю ширину)
    var diffSign = d.diff > 0 ? '+' : (d.diff < 0 ? '-' : '')
    var orderTitle = 'Заказ: ' + d.orderKey +
      ' | D: ' + fmtSum(d.sumD) +
      ' | J+: ' + fmtSum(d.jPos) +
      ' | Δ: ' + diffSign + fmtSum(d.diff) +
      ' | ' + d.note
    if (d.orderName) orderTitle += ' | № ' + d.orderName
    if (d.hasMarketplaceReturn && !d.hasReturn) {
      orderTitle += ' | 🔄 Возвращён на площадке (нет в МС)'
      if (d.ozonReturnInfo) orderTitle += ' | ' + d.ozonReturnInfo
    }
    var titleRow = [orderTitle]
    // Заполняем до длины колонок
    while (titleRow.length < numDetailCols) titleRow.push('')
    rowsDetail.push(titleRow)
    detailRowStyles[dr] = styleOrderHeader; dr++

    // Заголовки таблицы товаров
    rowsDetail.push(detailCols.slice())
    detailRowStyles[dr] = {
      fill: { patternType: 'solid', fgColor: { rgb: 'D5D8DC' } },
      font: { name: 'Calibri', sz: 10, bold: true, color: { rgb: '333333' } },
      alignment: { horizontal: 'center', vertical: 'center' },
      border: { top: { style: 'thin', color: { rgb: '999999' } }, bottom: { style: 'thin', color: { rgb: '999999' } }, left: { style: 'thin', color: { rgb: '999999' } }, right: { style: 'thin', color: { rgb: '999999' } } }
    }; dr++

    const shippedCodes = new Set(
      (d.demandPositions || []).map(p => p.code).filter(Boolean)
    )
    var shipped = d.demandPositions || []
    var ordered = d.orderPositions || []
    var notShipped = ordered.filter(p => !p.code || !shippedCodes.has(p.code))

    var hasAnyItems = shipped.length > 0 || notShipped.length > 0

    if (!hasAnyItems) {
      // Нет позиций — показываем суммы
      var noItemsRow = ['D = ' + fmtSum(d.sumD) + ' · Возврат: ' + fmtSum(d.retF) + ' · Оплата: ' + fmtSum(d.payG) + ' · J+ = ' + fmtSum(d.jPos)]
      while (noItemsRow.length < numDetailCols) noItemsRow.push('')
      rowsDetail.push(noItemsRow)
      detailRowStyles[dr] = {
        font: { name: 'Calibri', sz: 10, italic: true, color: { rgb: '888888' } }
      }; dr++
    } else {
      // Отгруженные — зелёные
      for (const p of shipped) {
        var itemSum = (p.price || 0) * (p.quantity || 0)
        rowsDetail.push(['🟢 Отгружено', p.code || '—', p.name || '—', p.price || 0, p.quantity || 0, itemSum])
        detailRowStyles[dr] = styleGreen; dr++
      }
      // Не отгруженные — красные
      for (const p of notShipped) {
        var itemSum2 = (p.price || 0) * (p.quantity || 0)
        rowsDetail.push(['🔴 Не отгружено', p.code || '—', p.name || '—', p.price || 0, p.quantity || 0, itemSum2])
        detailRowStyles[dr] = styleRed; dr++
      }
    }

    // ── Информация о возврате на площадке (в XLSX) ──
    if (d.hasMarketplaceReturn && !d.hasReturn) {
      var mpReturnText = '🔄 Возврат на площадке'
      if (d.returnType === 'ClientReturn') mpReturnText += ' (возврат клиента Ozon)'
      else if (d.returnType) mpReturnText += ' (' + d.returnType + ')'
      var mpRow = [mpReturnText]
      while (mpRow.length < numDetailCols) mpRow.push('')
      rowsDetail.push(mpRow)
      detailRowStyles[dr] = styleYellow; dr++

      if (d.ozonReturns && d.ozonReturns.length > 0) {
        for (var ri = 0; ri < d.ozonReturns.length; ri++) {
          var ret = d.ozonReturns[ri]
          var retText = '📦 ' + (ret.product_name || '') +
            ' — статус: ' + (ret.status_display || ret.status_sys || '?') +
            (ret.product_price ? ' · ' + fmtNum(ret.product_price) + ' ₽' : '')
          var retRow = [retText]
          while (retRow.length < numDetailCols) retRow.push('')
          rowsDetail.push(retRow)
          detailRowStyles[dr] = {
            font: { name: 'Calibri', sz: 10, color: { rgb: '9C6500' } },
            alignment: { vertical: 'center' }
          }; dr++
        }
      }
    }
  }

  const wsDetail = XLSX.utils.aoa_to_sheet(rowsDetail)
  wsDetail['!cols'] = [
    { wch: 18 }, { wch: 22 }, { wch: 52 }, { wch: 14 }, { wch: 10 }, { wch: 16 }
  ]
  applyRowStyles(wsDetail, detailRowStyles)

  // ═══════════════════════════════════════════════════════════════
  // Лист 3: «Итоги» — сводка, анализ, частичные, дисбаланс, FBO
  // ═══════════════════════════════════════════════════════════════
  const rowsSummary = []
  const summaryRowStyles = {}
  var sr = 0

  function summarySectionTitle(text) {
    rowsSummary.push([text, ''])
    summaryRowStyles[sr] = styleSectionTitle; sr++
  }
  function summaryDataRow(label, value) {
    rowsSummary.push([label, value])
    summaryRowStyles[sr] = styleCell; sr++
  }
  function summaryBlankRow() {
    rowsSummary.push([])
    sr++
  }

  // ── Итоги ──
  summarySectionTitle('💰 ИТОГОВЫЕ СУММЫ')
  summaryDataRow('Площадка:', marketplaceName(marketplace))
  summaryDataRow('Файлы-источники:', sources.join(', '))
  summaryDataRow('Total D (МойСклад):', fmtNum(summary.totalD) + ' ₽')
  summaryDataRow('Сумма отчёта для сверки (O):', fmtNum(summary.totalJPos) + ' ₽')
  if (marketplace === 'wb') {
  summaryDataRow('WB реализовано (P):', fmtNum(reportRealizedTotal) + ' ₽')
  }
  var diffIcon = Math.abs(summary.totalDiff) < 1 ? '✅' : '⚠️'
  summaryDataRow('Разница (D − J+):', fmtNum(summary.totalDiff) + ' ₽ ' + diffIcon)
  summaryBlankRow()

  // ── Анализ ──
  summarySectionTitle('📊 АНАЛИЗ')
   summaryDataRow('✅ Совпало (включая полные возвраты):', String(summary.okCount + summary.returnCount))
  if (summary.mismatchCount + summary.partialCount > 0) {
    summaryDataRow('⚠️ Расхождений / частичных:', String(summary.mismatchCount + summary.partialCount))
  }
  if (summary.missingCount > 0) {
    summaryDataRow('❌ Не найдено в отчёте:', String(summary.missingCount))
  }
  if (summary.returnCount > 0) {
     summaryDataRow('🔄 Полных возвратов (отмен) — учтены как ОК:', String(summary.returnCount))
  }
  summaryBlankRow()

  // ── Разбивка по статусам (как в калькуляторе) ──
  const calcStats = calculateStats(ordersData)
  summarySectionTitle('📊 РАЗБИВКА ПО СТАТУСАМ (КАЛЬКУЛЯТОР)')
  summaryDataRow('Отгрузок:', String(calcStats.demandCount) + ' · ' + fmtNum(calcStats.demandSum) + ' ₽')
  summaryDataRow('Оплачено:', String(calcStats.paymentCount) + ' · ' + fmtNum(calcStats.paymentSum) + ' ₽')
  if (calcStats.returnCount > 0) summaryDataRow('Возвраты:', String(calcStats.returnCount) + ' · ' + fmtNum(calcStats.returnSum) + ' ₽')
  if (calcStats.cancelledCount > 0) summaryDataRow('Отмены:', String(calcStats.cancelledCount) + ' · ' + fmtNum(calcStats.cancelledSum) + ' ₽')
  if (calcStats.errorCount > 0) summaryDataRow('Ошибки:', String(calcStats.errorCount) + ' · ' + fmtNum(calcStats.errorSum) + ' ₽')
  if (calcStats.notFoundCount > 0) summaryDataRow('Не найдено:', String(calcStats.notFoundCount))
  summaryDataRow('Пояснение:', 'Отгрузки = Оплачено + Возвраты + Отмены. Возвраты и отмены уже обработаны и не создают расхождение.')
  summaryBlankRow()

  // ── Частичные возвраты ──
  if (summary.partialDetails && summary.partialDetails.length > 0) {
    summarySectionTitle('📋 ЧАСТИЧНЫЕ ВОЗВРАТЫ')
    rowsSummary.push(['Заказ', 'D (скан)', 'F (возврат)', 'G (платёж)', 'J+ (отчёт)', 'Разрыв'])
    summaryRowStyles[sr] = {
      fill: { patternType: 'solid', fgColor: { rgb: 'D5D8DC' } },
      font: { name: 'Calibri', sz: 10, bold: true, color: { rgb: '333333' } },
      alignment: { horizontal: 'center', vertical: 'center' },
      border: { top: { style: 'thin', color: { rgb: '999999' } }, bottom: { style: 'thin', color: { rgb: '999999' } }, left: { style: 'thin', color: { rgb: '999999' } }, right: { style: 'thin', color: { rgb: '999999' } } }
    }; sr++
    for (const pd of summary.partialDetails) {
      rowsSummary.push([pd.orderKey, pd.sumD, pd.retF, pd.payG, pd.jPos, pd.diff])
      summaryRowStyles[sr] = styleCell; sr++
    }
    // Итоговая строка
    var totalRow = [
      'Итого',
      summary.partialDetails.reduce((s, d) => s + d.sumD, 0),
      summary.partialDetails.reduce((s, d) => s + d.retF, 0),
      summary.partialDetails.reduce((s, d) => s + d.payG, 0),
      summary.partialDetails.reduce((s, d) => s + d.jPos, 0),
      summary.partialDetails.reduce((s, d) => s + d.diff, 0)
    ]
    rowsSummary.push(totalRow)
    summaryRowStyles[sr] = {
      fill: { patternType: 'solid', fgColor: { rgb: 'E8EAF6' } },
      font: { name: 'Calibri', sz: 11, bold: true, color: { rgb: '1a237e' } },
      alignment: { vertical: 'center' },
      border: { top: { style: 'medium', color: { rgb: '003366' } }, bottom: { style: 'medium', color: { rgb: '003366' } }, left: { style: 'thin', color: { rgb: 'CCCCCC' } }, right: { style: 'thin', color: { rgb: 'CCCCCC' } } }
    }; sr++
    summaryBlankRow()
  }

  // ── ДИСБАЛАНС КАЛЬКУЛЯТОРА ──
  // Заказы с отгрузкой (hasDemand), но без оплаты/возврата/отмены/ошибки
  var calcGapOrders = []
  if (typeof ordersData !== 'undefined' && ordersData.length > 0) {
    for (var ci = 0; ci < ordersData.length; ci++) {
      var co = ordersData[ci]
      if (!co.enabled) continue
      if (co.hasDemand && !co.hasPayment && !co.hasReturn && !co.isCancelled && !(co.lastAction && co.lastAction.includes('_error'))) {
        calcGapOrders.push({
          shipmentNum: String(co.shipmentNum).split('\n')[0].trim(),
          sum: co.sum || 0,
          statusName: co.statusName || '',
          orderName: co.orderName || '',
          // Позиции из сохранённого кэша
          positions: co.orderPositions || []
        })
      }
    }
  }

  if (calcGapOrders.length > 0) {
    var gapTotalSum = calcGapOrders.reduce(function(s, o) { return s + (o && o.sum || 0) }, 0)
    summarySectionTitle('⚠️ ДИСБАЛАНС КАЛЬКУЛЯТОРА')
    summaryDataRow('Найдено заказов с отгрузкой, но без оплаты/возврата/отмены:', String(calcGapOrders.length))
    summaryDataRow('Общая сумма дисбаланса:', fmtNum(gapTotalSum) + ' ₽')
    summaryBlankRow()

    // Заголовки таблицы
    rowsSummary.push(['Номер заказа', '№ заказа', 'Сумма', 'Статус', 'Товары'])
    summaryRowStyles[sr] = {
      fill: { patternType: 'solid', fgColor: { rgb: 'FFA500' } },
      font: { name: 'Calibri', sz: 11, bold: true, color: { rgb: 'FFFFFF' } },
      alignment: { horizontal: 'center', vertical: 'center' },
      border: { top: { style: 'thin', color: { rgb: 'CCCCCC' } }, bottom: { style: 'thin', color: { rgb: 'CCCCCC' } }, left: { style: 'thin', color: { rgb: 'CCCCCC' } }, right: { style: 'thin', color: { rgb: 'CCCCCC' } } }
    }; sr++

    for (var gi = 0; gi < calcGapOrders.length; gi++) {
      var go = calcGapOrders[gi]
      // Собираем строку с товарами
      var itemsStr = ''
      if (go.positions && go.positions.length > 0) {
        itemsStr = go.positions.map(function(p) {
          return (p.code || '') + ' — ' + (p.name || '') + ' × ' + (p.quantity || 0) + ' = ' + fmtNum((p.price || 0) * (p.quantity || 0)) + ' ₽'
        }).join('\n')
      }
      rowsSummary.push([go.shipmentNum, go.orderName, go.sum, go.statusName, itemsStr])
      summaryRowStyles[sr] = styleYellow; sr++
    }

    // Итог
    rowsSummary.push(['Итого', '', gapTotalSum, calcGapOrders.length + ' заказов', ''])
    summaryRowStyles[sr] = {
      fill: { patternType: 'solid', fgColor: { rgb: 'FFA500' } },
      font: { name: 'Calibri', sz: 11, bold: true, color: { rgb: 'FFFFFF' } },
      alignment: { vertical: 'center' },
      border: { top: { style: 'medium', color: { rgb: 'CC6600' } }, bottom: { style: 'medium', color: { rgb: 'CC6600' } }, left: { style: 'thin', color: { rgb: 'CCCCCC' } }, right: { style: 'thin', color: { rgb: 'CCCCCC' } } }
    }; sr++
    summaryBlankRow()
  }

  // ── FBO список ──
  var fboNumbers = window._fboOrderNumbers || []
  if (fboNumbers.length > 0) {
    summarySectionTitle('📋 FBO ЗАКАЗЫ')
    summaryDataRow('По каким FBS отправлениям были проданы эти FBO заказы?', '')
    rowsSummary.push([fboNumbers.join(', '), ''])
    summaryRowStyles[sr] = {
      font: { name: 'Consolas', sz: 10, color: { rgb: 'eab308' } },
      alignment: { wrapText: true }
    }; sr++
    summaryBlankRow()
  }

  // ── After-actions diffLog ──
  if (window._comparisonDiffLog && window._comparisonDiffLog.length > 0) {
    summarySectionTitle('📋 ПОСЛЕ МАССОВЫХ ДЕЙСТВИЙ')
    rowsSummary.push(['Заказ', 'Изменения'])
    summaryRowStyles[sr] = {
      fill: { patternType: 'solid', fgColor: { rgb: 'D5D8DC' } },
      font: { name: 'Calibri', sz: 10, bold: true, color: { rgb: '333333' } },
      alignment: { horizontal: 'center', vertical: 'center' },
      border: { top: { style: 'thin', color: { rgb: '999999' } }, bottom: { style: 'thin', color: { rgb: '999999' } }, left: { style: 'thin', color: { rgb: '999999' } }, right: { style: 'thin', color: { rgb: '999999' } } }
    }; sr++
    for (var li = 0; li < window._comparisonDiffLog.length; li++) {
      var item = window._comparisonDiffLog[li]
      for (var ci2 = 0; ci2 < item.changes.length; ci2++) {
        rowsSummary.push([item.orderKey, item.changes[ci2]])
        summaryRowStyles[sr] = styleCell; sr++
      }
    }
  }

  var wsSummary = XLSX.utils.aoa_to_sheet(rowsSummary)
  wsSummary['!cols'] = [
    { wch: 36 }, { wch: 28 }, { wch: 14 }, { wch: 14 }, { wch: 14 }, { wch: 14 }
  ]
  applyRowStyles(wsSummary, summaryRowStyles)

  // ═══════════════════════════════════════════════════════════════
  // Собираем книгу
  // ═══════════════════════════════════════════════════════════════
  const wb = XLSX.utils.book_new()
  XLSX.utils.book_append_sheet(wb, wsCompare, 'Сравнение')
  XLSX.utils.book_append_sheet(wb, wsDetail, 'Детальный разбор')
  XLSX.utils.book_append_sheet(wb, wsSummary, 'Итоги')
  XLSX.writeFile(wb, 'comparison_ozon_report.xlsx')
  showStatus('Отчёт сравнения сохранён: comparison_ozon_report.xlsx (' + details.length + ' заказов, ' + calcGapOrders.length + ' в дисбалансе, 3 листа)')
}

/**
 * Повторное сравнение после массовых действий (без API-сканирования).
 * Сравнивает сохранённый baseline (снапшот до действий) с текущим ordersData,
 * формирует diffLog с изменениями и обновляет модал сравнения.
 *
 * @async
 * @returns {Promise<void>}
 */
async function recompareAfterActions() {
  if (!window._comparisonBaseline || !window._lastComparisonResult) {
    await showAlert('Нет данных для повторного сравнения. Выполните обычное сравнение сначала.', 'Нет базовых данных')
    return
  }

  const baseline = window._comparisonBaseline
  const current = ordersData
  const diffLog = []

  // Сравниваем каждый заказ из baseline с текущим состоянием
  for (const baseOrder of baseline) {
    if (!baseOrder.enabled) continue

    const shipmentNum = String(baseOrder.shipmentNum).split('\n')[0].trim()
    const currentOrder = current.find(o => String(o.shipmentNum).split('\n')[0].trim() === shipmentNum)
    if (!currentOrder) continue

    const changes = []

    if (baseOrder.hasDemand !== currentOrder.hasDemand) {
      changes.push(currentOrder.hasDemand ? 'создана отгрузка' : 'отгрузка удалена')
    }
    if (baseOrder.hasPayment !== currentOrder.hasPayment) {
      changes.push(currentOrder.hasPayment ? 'создан платёж' : 'платёж удалён')
    }
    if (baseOrder.hasReturn !== currentOrder.hasReturn) {
      changes.push(currentOrder.hasReturn ? 'создан возврат' : 'возврат удалён')
    }
    if (baseOrder.isCancelled !== currentOrder.isCancelled) {
      changes.push(currentOrder.isCancelled ? 'отменён' : 'отмена снята')
    }

    // Проверяем изменение сумм
    if (Math.abs((baseOrder.returnSum || 0) - (currentOrder.returnSum || 0)) > 0.01) {
      changes.push('сумма возврата изменена: ' + (currentOrder.returnSum || 0).toLocaleString('ru-RU') + ' ₽')
    }
    if (Math.abs((baseOrder.paid || 0) - (currentOrder.paid || 0)) > 0.01) {
      changes.push('оплачено изменено: ' + (currentOrder.paid || 0).toLocaleString('ru-RU') + ' ₽')
    }

    if (changes.length > 0) {
      diffLog.push({ orderKey: shipmentNum, changes })
    }
  }

  window._comparisonDiffLog = diffLog

  // Обновляем детали с учётом текущего состояния заказов
  const lastResult = window._lastComparisonResult
  const updatedDetails = lastResult.details.map(d => {
    const currentOrder = current.find(o => String(o.shipmentNum).split('\n')[0].trim() === d.orderKey)
    if (!currentOrder) return d

    // Пересчитываем diff с учётом новых данных
    const newSumD = currentOrder.sum || 0
    const newRetF = currentOrder.returnSum || 0
    const newPayG = currentOrder.paid || 0
    const newDiff = newSumD - d.jPos

    return {
      ...d,
      sumD: newSumD,
      retF: newRetF,
      payG: newPayG,
      diff: newDiff,
      hasReturn: currentOrder.hasReturn,
      isCancelled: currentOrder.isCancelled,
      statusName: currentOrder.statusName || ''
    }
  })

  // Пересчитываем сводку
  let totalD = 0
  let totalJPos = 0
  let totalDiff = 0
  let okCount = 0
  let mismatchCount = 0

  for (const d of updatedDetails) {
    totalD += d.sumD
    totalJPos += d.jPos
    totalDiff += d.diff
    if (d.status === 'ok') okCount++
    if (d.status === 'mismatch') mismatchCount++
  }

  const updatedSummary = {
    ...lastResult.summary,
    totalD,
    totalJPos,
    totalDiff,
    okCount,
    mismatchCount,
    total: updatedDetails.length
  }

  const updatedResult = { summary: updatedSummary, details: updatedDetails }
  window._lastComparisonResult = updatedResult

  // Рендерим обновлённый модал
  renderComparisonPanel(updatedResult)
}
