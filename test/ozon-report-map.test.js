/**
 * @file ozon-report-map.test.js — Тесты разбора XLSX-отчёта Ozon (v1/v2/v3).
 *
 * buildReportMap/detectReportVersion объявлены в public/app.js без экспорта,
 * поэтому весь файл выполняется в vm.Sandbox с моками браузерного окружения.
 *
 * @group frontend
 * @group ozon-report
 */

'use strict'

const vm = require('vm')
const fs = require('fs')
const path = require('path')

function createSandbox() {
  return {
    document: {
      getElementById: () => null,
      querySelectorAll: () => [],
      createElement: () => ({
        innerHTML: '',
        classList: { add: () => {}, remove: () => {} },
        style: {},
        appendChild: () => {},
        addEventListener: () => {},
        setAttribute: () => {},
        getAttribute: () => null
      }),
      addEventListener: () => {},
      querySelector: () => null,
      createTextNode: () => ({}),
      documentElement: { style: {} }
    },
    window: {
      _pendingRecompare: false,
      addEventListener: () => {},
      removeEventListener: () => {},
      location: { pathname: '', search: '', hash: '', href: '' },
      EventSource: function() { this.addEventListener = () => {}; this.close = () => {}; this.onmessage = () => {}; this.onerror = () => {} }
    },
    navigator: { platform: 'win32' },
    fetch: () => Promise.resolve({ json: () => Promise.resolve({}), ok: true }),
    localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {}, clear: () => {} },
    sessionStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {}, clear: () => {} },
    EventSource: function() { this.addEventListener = () => {}; this.close = () => {}; this.onmessage = () => {}; this.onerror = () => {} },
    XLSX: undefined,
    setTimeout: setTimeout,
    clearTimeout: clearTimeout,
    setInterval: setInterval,
    clearInterval: clearInterval,
    console: { log: () => {}, error: () => {}, warn: () => {}, info: () => {} },
    parseInt: parseInt,
    parseFloat: parseFloat,
    encodeURIComponent: encodeURIComponent,
    decodeURIComponent: decodeURIComponent,
    JSON: JSON,
    Math: Math,
    Date: Date,
    Set: Set,
    Map: Map,
    RegExp: RegExp,
    Array: Array,
    Object: Object,
    String: String,
    Number: Number,
    Boolean: Boolean,
    isNaN: isNaN,
    isFinite: isFinite,
    Error: Error,
    TypeError: TypeError,
    RangeError: RangeError,
    SyntaxError: SyntaxError,
    Promise: Promise,
    WeakMap: WeakMap,
    WeakSet: WeakSet,
    Proxy: Proxy,
    Reflect: Reflect,
    Symbol: Symbol,
    BigInt: BigInt
  }
}

/** Загружает app.js в изолированный контекст и возвращает его. */
function loadApp() {
  const appCode = fs.readFileSync(path.resolve(__dirname, '..', 'public', 'app.js'), 'utf-8')
  const context = vm.createContext(createSandbox())
  vm.runInContext(appCode, context, { filename: 'app.js' })
  return context
}

const V3_HEADER = ['ID начисления', 'Дата начисления', 'Группа услуг', 'Тип начисления', 'Артикул', 'SKU', 'Название товара', 'Количество', 'Предельная цена', 'Дата принятия', 'Платформа продажи', 'Схема работы', 'Ставка', 'Индекс', 'Время', 'Сумма итого, руб.']

function v3Row(group, type, sum, scheme = 'FBS', key = '0166128624-0065-4') {
  return [key, 46300, group, type, '9GQ0', '4400390854', 'Крестовина', 1, 1840, 46289, 'Ozon', scheme, 0, '', '', sum]
}

describe('buildReportMap — Ozon', () => {
  let app

  beforeEach(() => {
    app = loadApp()
  })

  it('v1: суммирует «Доставку покупателю», FBO уходит в отдельный список', () => {
    const result = app.buildReportMap([
      ['№', 'Операция', 'Номер', 'Дата', 'Схема'],
      ['', 'Доставка покупателю', '0001-0001-1', '', 'FBS', '', '', '', '', 100],
      ['', 'Доставка покупателю', '0001-0001-1', '', 'FBS', '', '', '', '', 200],
      ['', 'Доставка покупателю', '0002-0002-1', '', 'FBO', '', '', '', '', 300],
      ['', 'Комиссия', '0001-0001-1', '', 'FBS', '', '', '', '', -30]
    ], 1)

    expect(result.map['0001-0001-1'].jPos).toBe(300)
    expect(result.map['0001-0001-1'].jTotal).toBe(300)
    expect(result.fboOrderNumbers).toEqual(['0002-0002-1'])
    expect(result.rowsCount).toBe(2)
  })

  it('v1: заголовок сохраняет версию, если первая строка данных — комиссия', () => {
    const result = app.buildReportMap([
      ['№', 'Операция', 'Номер', 'Дата', 'Схема'],
      ['', 'Комиссия', '0001-0001-1', '', 'FBS', '', '', '', '', -30],
      ['', 'Доставка покупателю', '0001-0001-1', '', 'FBS', '', '', '', '', 100]
    ])

    expect(result.version).toBe(1)
    expect(result.map['0001-0001-1'].jPos).toBe(100)
  })

  it('v2: сумма = цена × количество, комиссия не входит', () => {
    const result = app.buildReportMap([
      ['Период'],
      ['ID начисления', '', '', 'Тип начисления', '', '', '', 'Кол-во', 'Цена', '', 'Площадка', 'Схема'],
      ['0002-0002-1', '', 'Продажи', 'Выручка', '', '', '', 1, 100, '', 'Ozon', 'FBS'],
      ['0002-0002-1', '', 'Продажи', 'Выручка', '', '', '', 2, 100, '', 'Ozon', 'FBS'],
      ['0002-0002-1', '', 'Продажи', 'Комиссия', '', '', '', 1, -30, '', 'Ozon', 'FBS']
    ], 2)

    expect(result.map['0002-0002-1'].jPos).toBe(300)
  })

  it('v2: колонка «Сумма итого» не переключает формат на v3', () => {
    const result = app.buildReportMap([
      ['Период'],
      ['ID начисления', '', '', 'Тип начисления', '', '', '', 'Кол-во', 'Цена продажи', '', 'Площадка', 'Схема', '', '', '', 'Сумма итого'],
      ['0004-0004-1', '', 'Продажи', 'Выручка', '', '', '', 3, 100, '', 'Ozon', 'FBS', '', '', '', 250]
    ])

    expect(result.version).toBe(2)
    expect(result.map['0004-0004-1'].jPos).toBe(300)
  })

  it('v3: продажи складываются из «Сумма итого» группы «Продажи», услуги и возвраты не входят', () => {
    const result = app.buildReportMap([
      ['Период: 05.10.2026-01.11.2026'],
      V3_HEADER,
      v3Row('Продажи', 'Сумма реализации', 910.48),
      v3Row('Продажи', 'Программы партнёров', 9.1),
      v3Row('Продажи', 'Баллы за скидки', 920.42),
      v3Row('Услуги маркетплейса и штрафы', 'Вознаграждение за продажу', -864.8),
      v3Row('Возвраты', 'Возврат суммы реализации', -100)
    ])

    expect(result.version).toBe(3)
    expect(result.map['0166128624-0065-4'].jPos).toBe(1840)
    expect(result.map['0166128624-0065-4'].jTotal).toBe(1840)
    expect(result.rowsCount).toBe(3)
  })

  it('v3: колонки ищутся по заголовку, а не по позиции', () => {
    const result = app.buildReportMap([
      ['Период'],
      ['Сумма итого, руб.', 'Тип начисления', 'Группа услуг', 'Платформа продажи', 'ID начисления', 'Схема работы', 'Количество', 'Предельная цена'],
      [120.5, 'Баллы за скидки', 'Продажи', 'Ozon', '0003-0003-1', 'FBS', 1, 120.5]
    ])

    expect(result.map['0003-0003-1'].jPos).toBe(120.5)
  })

  it('v3: восстанавливает смешанный заголовок ID с битой кириллицей', () => {
    const broken = value => Array.from(value, char => {
      const code = char.charCodeAt(0)
      return code >= 0x410 && code <= 0x44f ? String.fromCharCode(code & 0xff) : char
    }).join('')
    const header = V3_HEADER.map(broken)
    const row = v3Row('Продажи', 'Сумма реализации', 100, 'FBS', '0006-0006-1').map(value =>
      typeof value === 'string' ? broken(value) : value
    )
    const result = app.buildReportMap([['Период'], header, row])

    expect(result.version).toBe(3)
    expect(result.map['0006-0006-1'].jPos).toBe(100)
  })

  it('v3: FBO не участвует в сверке, попадает в список техподдержки', () => {
    const result = app.buildReportMap([
      ['Период'],
      V3_HEADER,
      v3Row('Продажи', 'Сумма реализации', 500, 'FBO', '0777-0777-1')
    ])

    expect(result.map['0777-0777-1']).toBeUndefined()
    expect(result.fboOrderNumbers).toEqual(['0777-0777-1'])
  })

  it('detectReportVersion: v1/v2/v3 по структуре строк', () => {
    const v1Rows = [new Array(25).fill('x'), new Array(25).fill('y')]
    v1Rows[1][1] = 'Доставка покупателю'
    expect(app.detectReportVersion(v1Rows)).toBe(1)
    expect(app.detectReportVersion([
      new Array(25).fill('заголовок'),
      ['', 'Доставка покупателю', '0001-0001-1', '', 'FBS', '', '', '', '', 100]
    ])).toBe(1)
    expect(app.detectReportVersion([['Период'], new Array(16).fill('x')])).toBe(2)
    expect(app.detectReportVersion([['Период'], V3_HEADER])).toBe(3)
  })
})

describe('Детали «Текущего состояния»', () => {
  let app

  beforeEach(() => {
    app = loadApp()
  })

  it('дубль показывает отправление, лишнюю сумму и какое отправление задвоено', () => {
    vm.runInContext(`
      ordersData = [
        { enabled: true, shipmentNum: '0150124894-0591-1', ozonOrderId: 39672916494, sum: 13160,
          ozonProducts: [{ price: '6580.0000', quantity: 1 }] },
        { enabled: true, shipmentNum: '0150124894-0591-3', ozonOrderId: 39672916494, sum: 0,
          ozonProducts: [{ price: '6580.0000', quantity: 1 }] }
      ]
      computeOzonDuplicates()
    `, app)

    const html = vm.runInContext('renderStatsDetails("duplicates", ordersData)', app)

    expect(html).toContain('0150124894-0591-1')
    expect(html).toContain('0150124894-0591-3')
    expect(html).toContain('Ozon разбил заказ')
    expect(html).toContain('6')
    expect(html).toContain('Лишнее')
  })

  it('ненайденный в МС заказ называет причину, а не «нулевую сумму»', () => {
    const reason = vm.runInContext(
      'getReviewReason({ status: "not_found", statusName: "Не найден", sum: 0 })',
      app
    )

    expect(reason).toContain('не найден в МС')
    expect(reason).not.toContain('Нулевая')
  })

  it('авто-перепроверка ненайденных возвращает счётчики и не падает без токена', async () => {
    vm.runInContext(`
      ordersData = [{ enabled: true, shipmentNum: '82753279-0575-1', status: 'not_found', sum: 0 }]
    `, app)

    const result = await vm.runInContext('refreshNotFoundOrders({ silent: true })', app)

    expect(result).toEqual({ updated: 0, total: 1 })
  })
})
