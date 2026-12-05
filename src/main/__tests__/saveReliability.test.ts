import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { registerDayIpc } from '../ipc/dayIpc'
import { registerHistoryIpc } from '../ipc/historyIpc'
import { registerItemSalesIpc } from '../ipc/itemSalesIpc'
import { drainQueue, syncTableToCache } from '../store/syncEngine'
import {
  cacheItems, closeDatabase, enqueueWrite, getCachedExpensesByDate, getCachedRefillSalesByDate,
  getCachedStockMovements, getLastSyncedAt, getLocalDb, getPendingCount,
} from '../store/localDb'

const mocks = vi.hoisted(() => ({
  home: '', online: false, handle: vi.fn(), getClient: vi.fn(),
}))
vi.mock('electron', () => ({
  app: { getPath: () => mocks.home },
  net: { isOnline: () => mocks.online },
  ipcMain: { handle: mocks.handle },
  BrowserWindow: { getAllWindows: () => [] },
}))
vi.mock('../supabase/client', () => ({
  getSupabase: mocks.getClient,
  withSupabaseRetry: async (work: (client: unknown) => unknown) => work(await mocks.getClient()),
  isJwtExpiredError: () => false,
  resetSupabaseClient: vi.fn(),
}))

type Row = Record<string, unknown>
type Operation = 'select' | 'insert' | 'upsert' | 'delete'
type CloudError = { code: string; message: string }

class Cloud {
  tables = new Map<string, Row[]>()
  before?: (table: string, op: Operation) => Promise<CloudError | undefined> | CloudError | undefined

  rows(table: string): Row[] {
    if (!this.tables.has(table)) this.tables.set(table, [])
    return this.tables.get(table)!
  }

  from(table: string) {
    let operation: Operation = 'select'
    let payload: Row = {}
    let conflict = 'id'
    let single = false
    const filters: ((row: Row) => boolean)[] = []
    const query = {
      select: () => query,
      order: () => query,
      range: () => query,
      maybeSingle: () => { single = true; return query },
      eq: (key: string, value: unknown) => { filters.push(row => row[key] === value); return query },
      in: (key: string, values: unknown[]) => { filters.push(row => values.includes(row[key])); return query },
      not: (key: string, _operator: string, values: string) => {
        filters.push(row => !values.slice(1, -1).split(',').includes(String(row[key])))
        return query
      },
      insert: (row: Row) => { operation = 'insert'; payload = row; return query },
      upsert: (row: Row, options: { onConflict: string }) => {
        operation = 'upsert'; payload = row; conflict = options.onConflict; return query
      },
      delete: () => { operation = 'delete'; return query },
      then: (resolve: (result: { data?: Row | Row[]; error?: CloudError }) => unknown) => {
        const execute = async () => {
          const error = await this.before?.(table, operation)
          if (error) return { error }
          const rows = this.rows(table)
          const matches = (row: Row) => filters.every(filter => filter(row))
          if (operation === 'select') {
            const data = rows.filter(matches).map(row => ({ ...row }))
            return { data: single ? data[0] : data }
          }
          if (operation === 'delete') {
            this.tables.set(table, rows.filter(row => !matches(row)))
            return {}
          }
          const found = rows.find(row => row[conflict] === payload[conflict] && payload[conflict] !== undefined)
          if (found) {
            if (operation === 'insert') return { error: { code: '23505', message: 'duplicate key' } }
          } else {
            rows.push({ id: 'generated-' + table + '-' + rows.length, ...payload })
          }
          return {}
        }
        return execute().then(resolve)
      },
    }
    return query
  }
}

function invoke(channel: string, ...args: unknown[]) {
  const handler = mocks.handle.mock.calls.find(([name]) => name === channel)?.[1]
  if (!handler) throw new Error('Missing IPC handler for ' + channel)
  return handler(null, ...args)
}

const date = '2026-06-01'
const sale = { sn: 1, container: 'Bottle_1', water: 'Pure', qty: 2, price: 10, mode: 'PICKUP' }
const expense = { desc: 'Fuel', amount: 15, remarks: '' }
const retail = { itemId: 'product', item: 'Cap', qty: 2, price: 4, date, buyerId: 'buyer' }
let cloud: Cloud

beforeEach(() => {
  mocks.home = mkdtempSync(join(tmpdir(), 'ag-reliability-'))
  mocks.online = false
  cloud = new Cloud()
  mocks.getClient.mockReset().mockResolvedValue(cloud)
  mocks.handle.mockClear()
  registerDayIpc()
  registerHistoryIpc()
  registerItemSalesIpc()
  cacheItems([{
    id: 'product', name: 'Cap', code: null, category_id: null, category_name: null,
    packing: null, dealer_price: 0, srp: 4, batch_note: null, batch_date: null,
    low_stock_threshold: null, created_at: null, updated_at: null,
  }])
})

afterEach(() => {
  closeDatabase()
  rmSync(mocks.home, { recursive: true, force: true })
})

describe('day saves and sync', () => {
  it('preserves expenses for an omitted argument and clears only when explicitly requested', async () => {
    expect((await invoke('day:saveExpenses', date, [expense])).ok).toBe(true)
    expect((await invoke('saveDay', date, [sale])).data.syncPending).toBe(true)
    expect(getCachedExpensesByDate(date)).toMatchObject([{ description: 'Fuel' }])
    mocks.online = true
    await drainQueue()
    expect(cloud.rows('daily_expenses')).toMatchObject([{ total: 15 }])
    const expenseId = cloud.rows('daily_expenses')[0].id
    expect((await invoke('saveDay', date, [{ ...sale, qty: 3 }])).data.syncPending).toBe(false)
    expect(cloud.rows('daily_expenses')[0].id).toBe(expenseId)
    expect(cloud.rows('refill_sales')).toMatchObject([{ quantity: 3, container_type_id: expect.any(String) }])

    mocks.online = false
    await invoke('day:saveExpenses', date, [])
    mocks.online = true
    const history = await invoke('history:listDays')
    expect(history.data).toMatchObject([{ rowCount: 1, totalAmount: 30, totalExpenses: 0, expenses: [] }])
    await drainQueue()
    expect(cloud.rows('daily_expenses')).toEqual([])
    expect(cloud.rows('refill_sales')).toHaveLength(1)
    await invoke('day:saveExpenses', date, [expense])
    await invoke('saveDay', date, [sale], [])
    expect(cloud.rows('daily_expenses')).toEqual([])
  })

  it('preserves the stored ordering of legacy delete-first queue entries', async () => {
    cloud.rows('daily_expenses').push({ id: 'old', date, total: 1 })
    enqueueWrite('daily_expenses', 'delete', { _deleteByDate: date })
    enqueueWrite('daily_expenses', 'insert', { date, total: 9 })
    await drainQueue()
    expect(cloud.rows('daily_expenses')).toMatchObject([{ total: 9 }])
    expect(cloud.rows('daily_expenses')).toHaveLength(1)
  })

  it('rolls back both tables if a joint local save fails', async () => {
    await invoke('saveDay', date, [sale], [expense])
    const pending = getPendingCount()
    getLocalDb().exec("CREATE TRIGGER reject_expense BEFORE INSERT ON daily_expenses_cache BEGIN SELECT RAISE(ABORT, 'test failure'); END")
    expect((await invoke('saveDay', date, [{ ...sale, qty: 5 }], [expense])).ok).toBe(false)
    expect(getCachedRefillSalesByDate(date)).toMatchObject([{ quantity: 2 }])
    expect(getCachedExpensesByDate(date)).toHaveLength(1)
    expect(getPendingCount()).toBe(pending)
  })

  it('holds cleanup on insert failure and replays only the newest save after auth recovers', async () => {
    cloud.rows('refill_sales').push({ id: 'old', date, quantity: 1 })
    await invoke('saveDay', date, [sale])
    mocks.getClient.mockRejectedValueOnce(new Error('auth unavailable'))
    await drainQueue()
    cloud.before = (table, op) => table === 'refill_sales' && op === 'insert'
      ? { code: '57014', message: 'temporary failure' } : undefined
    await drainQueue()
    expect(cloud.rows('refill_sales')).toMatchObject([{ id: 'old' }])
    expect(cloud.rows('refill_sales')).toHaveLength(1)
    await invoke('saveDay', date, [{ ...sale, qty: 7 }])
    closeDatabase()
    cloud.before = undefined
    await drainQueue()
    expect(cloud.rows('refill_sales')).toMatchObject([{ quantity: 7 }])
    expect(cloud.rows('refill_sales')).toHaveLength(1)
    expect(getPendingCount()).toBe(0)
  })

  it('discards a refresh started before a local write and leaves freshness unset on failed reads', async () => {
    let started!: () => void
    let release!: () => void
    const inFlight = new Promise<void>(resolve => { started = resolve })
    const blocked = new Promise<void>(resolve => { release = resolve })
    cloud.before = async () => { started(); await blocked; return undefined }
    const refresh = syncTableToCache('refill_sales')
    await inFlight
    await invoke('saveDay', date, [sale])
    release()
    await refresh
    expect(getCachedRefillSalesByDate(date)).toMatchObject([{ quantity: 2 }])
    expect(getLastSyncedAt('refill_sales')).toBeNull()
    cloud.before = () => ({ code: '57014', message: 'read failed' })
    await syncTableToCache('daily_expenses')
    expect(getLastSyncedAt('daily_expenses')).toBeNull()
  })
})

describe('paired retail sales', () => {
  it('records online and offline sales with one movement each', async () => {
    mocks.online = true
    expect((await invoke('itemSales:save', retail)).ok).toBe(true)
    mocks.online = false
    expect((await invoke('itemSales:save', { ...retail, qty: 3 })).ok).toBe(true)
    expect((await invoke('itemSales:save', { ...retail, itemId: 'missing', item: 'Missing' })).ok).toBe(false)
    expect(getCachedStockMovements()).toHaveLength(2)
    await drainQueue()
    expect(cloud.rows('item_sales')).toHaveLength(2)
    expect(cloud.rows('stock_movements')).toHaveLength(2)
    for (const row of cloud.rows('item_sales')) {
      expect(cloud.rows('stock_movements')).toContainEqual(expect.objectContaining({
        id: row.stock_movement_id, quantity: row.quantity, direction: 'out',
      }))
    }
  })

  it('keeps a linked movement after an uncertain result and retries the same sale ID', async () => {
    await invoke('itemSales:save', retail)
    cloud.before = (table, op) => {
      if (table !== 'item_sales' || op !== 'insert') return
      const queued = getLocalDb().prepare("SELECT payload FROM sync_queue WHERE table_name = 'item_sales'").get() as { payload: string }
      const { _retailPair, ...committed } = JSON.parse(queued.payload)
      cloud.rows('item_sales').push(committed)
      return { code: '40003', message: 'outcome unknown' }
    }
    await drainQueue()
    expect(getPendingCount()).toBe(1)
    expect(cloud.rows('stock_movements')).toHaveLength(1)
    getLocalDb().prepare("UPDATE sync_queue SET last_attempt_at = '2000-01-01' WHERE status = 'error'").run()
    cloud.before = undefined
    await drainQueue()
    expect(getPendingCount()).toBe(0)
    expect(cloud.rows('item_sales')).toHaveLength(1)
    expect(cloud.rows('stock_movements')).toHaveLength(1)
  })

  it('does not send a sale after its stock movement is rejected', async () => {
    mocks.online = true
    cloud.before = (table, op) => table === 'stock_movements' && op === 'insert'
      ? { code: '23503', message: 'item removed' } : undefined
    expect(await invoke('itemSales:save', retail)).toMatchObject({ ok: false, error: 'item removed' })
    expect(cloud.rows('item_sales')).toHaveLength(0)
    expect(getCachedStockMovements()).toHaveLength(0)
    expect(getPendingCount()).toBe(0)
  })

  it('removes a rejected sale and persists movement cleanup across restart', async () => {
    mocks.online = true
    cloud.before = (table, op) => table === 'item_sales' && op === 'insert'
      ? { code: '23503', message: 'item removed' } : undefined
    expect(await invoke('itemSales:save', retail)).toMatchObject({ ok: false, error: 'item removed' })
    expect(getCachedStockMovements()).toHaveLength(0)
    expect(cloud.rows('item_sales')).toHaveLength(0)
    expect(getPendingCount()).toBe(1)
    closeDatabase()
    await drainQueue()
    expect(cloud.rows('stock_movements')).toHaveLength(0)
    expect(getPendingCount()).toBe(0)
  })
})
