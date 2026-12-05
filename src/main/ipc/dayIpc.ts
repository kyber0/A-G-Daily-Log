import { ipcMain } from 'electron'
import { randomUUID } from 'crypto'
import type { SaleRow, IpcResult, DayTarget, ExpenseEntry } from '../../shared/types'
import { getSupabase } from '../supabase/client'
import { isOnline, flushOnlineWrites } from '../store/syncEngine'
import { invalidateHistoryCache } from './historyIpc'
import {
  commitDayReplacement,
  applyDaySnapshot,
  getLocalWriteVersion,
  getCachedRefillSalesByDate,
  getCachedExpensesByDate,
  getCachedContainerTypes,
  getCachedWaterTypes,
  hasPendingSyncForDate,
  getDayClosure,
  setDayClosure,
} from '../store/localDb'

export function registerDayIpc(): void {
  ipcMain.handle('loadDay', async (_event, date: string): Promise<IpcResult<SaleRow[]>> => {
    try {
      // If there are pending sync queue writes for this date, Supabase has stale data.
      // Attempt to drain first if online, and fall back to cache if still pending or offline.
      if (hasPendingSyncForDate('refill_sales', date)) {
        if (isOnline()) {
          try { await flushOnlineWrites() } catch {}
        }
        if (hasPendingSyncForDate('refill_sales', date)) {
          return loadDayFromCache(date)
        }
      }

      // ── Online: fetch from Supabase and refresh cache ──────────────────────
      if (isOnline()) {
        try {
          const version = getLocalWriteVersion('refill_sales')
          const sb = await getSupabase()
          const { data, error } = await sb
            .from('refill_sales')
            .select('id, sn, container_type_id, container_type_raw, water_type_id, water_type_raw, quantity, mode, unit_price, total, source_file, source_sheet')
            .eq('date', date)
            .order('sn', { ascending: true })

          if (!error && data && !applyDaySnapshot('refill_sales', date, data.map(row => ({ ...row, date })), version)) {
            return loadDayFromCache(date)
          }

          if (error) {
            console.warn('[loadDay] Supabase error, falling back to cache:', error.message)
            return loadDayFromCache(date)
          }

          const rows: SaleRow[] = (data || []).map((r, idx) => ({
            sn: r.sn || idx + 1,
            container: r.container_type_raw || '',
            water: r.water_type_raw || '',
            qty: Number(r.quantity) || 0,
            mode: (r.mode === 'deliver' ? 'DELIVER' : 'PICKUP') as 'PICKUP' | 'DELIVER',
            price: Number(r.unit_price) || 0
          }))
          return { ok: true, data: rows }
        } catch (onlineErr) {
          console.warn('[loadDay] Online query failed, falling back to cache:', onlineErr)
          return loadDayFromCache(date)
        }
      }

      // ── Offline: read from local cache ─────────────────────────────────────
      return loadDayFromCache(date)
    } catch (e: unknown) {
      console.warn('[loadDay] Exception, falling back to cache:', e)
      return loadDayFromCache(date)
    }
  })

  ipcMain.handle('day:loadExpenses', async (_event, date: string): Promise<IpcResult<ExpenseEntry[]>> => {
    try {
      if (hasPendingSyncForDate('daily_expenses', date)) {
        if (isOnline()) {
          try { await flushOnlineWrites() } catch {}
        }
        if (hasPendingSyncForDate('daily_expenses', date)) {
          return loadExpensesFromCache(date)
        }
      }

      if (isOnline()) {
        try {
          const version = getLocalWriteVersion('daily_expenses')
          const sb = await getSupabase()
          const { data, error } = await sb
            .from('daily_expenses')
            .select('id, sn, description, total, remarks, source_file, source_sheet')
            .eq('date', date)
            .order('sn', { ascending: true })

          if (!error && data && !applyDaySnapshot('daily_expenses', date, data.map(row => ({ ...row, date })), version)) {
            return loadExpensesFromCache(date)
          }

          if (error) {
            console.warn('[day:loadExpenses] Supabase error, falling back to cache:', error.message)
            return loadExpensesFromCache(date)
          }

          const expenses: ExpenseEntry[] = (data || []).map(e => ({
            desc: e.description || '',
            amount: Number(e.total) || 0,
            remarks: e.remarks || ''
          }))
          return { ok: true, data: expenses }
        } catch (onlineErr) {
          console.warn('[day:loadExpenses] Online query failed, falling back to cache:', onlineErr)
          return loadExpensesFromCache(date)
        }
      }

      return loadExpensesFromCache(date)
    } catch (e: unknown) {
      console.warn('[day:loadExpenses] Exception, falling back to cache:', e)
      return loadExpensesFromCache(date)
    }
  })

  ipcMain.handle('day:saveExpenses', async (_event, date: string, expenses: ExpenseEntry[]): Promise<IpcResult<void>> => {
    try {
      commitDayReplacement(date, [{ table: 'daily_expenses', rows: expenseRows(date, expenses) }])
      invalidateHistoryCache()
      await flushOnlineWrites()
      return { ok: true, data: undefined }
    } catch (error) {
      return { ok: false, error: String(error) }
    }
  })

  ipcMain.handle('saveDay', async (_event, date: string, rows: SaleRow[], expenses?: ExpenseEntry[]): Promise<IpcResult<DayTarget>> => {
    try {
      const { source_file, source_sheet } = daySource(date)
      const containers = new Map(getCachedContainerTypes().map(row => [String(row.raw_name).toUpperCase(), row.id]))
      const waters = new Map(getCachedWaterTypes().map(row => [String(row.name).toUpperCase(), row.id]))
      const types = new Map<string, { table: string; row: Record<string, unknown> }>()
      const sales = rows.map((row, index) => {
        const container = row.container.toUpperCase()
        const water = row.water?.toUpperCase()
        if (!containers.has(container)) types.set('container:' + container, { table: 'refill_container_types', row: { raw_name: container } })
        if (water && !waters.has(water)) types.set('water:' + water, { table: 'refill_water_types', row: { name: water } })
        return {
          id: randomUUID(), date, sn: index + 1,
          container_type_id: containers.get(container) ?? null, container_type_raw: row.container,
          water_type_id: waters.get(water) ?? null, water_type_raw: row.water || null,
          quantity: row.qty, mode: row.mode === 'DELIVER' ? 'deliver' : 'pickup',
          unit_price: row.price, total: row.qty * row.price, source_file, source_sheet,
        }
      })
      commitDayReplacement(date, [
        { table: 'refill_sales', rows: sales },
        ...(expenses === undefined ? [] : [{ table: 'daily_expenses' as const, rows: expenseRows(date, expenses) }]),
      ], [...types.values()])
      invalidateHistoryCache()
      await flushOnlineWrites()
      return { ok: true, data: {
        filePath: `supabase://${date}`, sheetName: source_sheet,
        syncPending: hasPendingSyncForDate('refill_sales', date)
          || (expenses !== undefined && hasPendingSyncForDate('daily_expenses', date)),
      } }
    } catch (error) {
      return { ok: false, error: String(error) }
    }
  })

  ipcMain.handle('day:markClosed', async (_event, date: string, reason: string): Promise<IpcResult<DayTarget>> => {
    const d = new Date(date + 'T00:00:00')
    const MONTHS = ['JAN','FEB','MAR','APR','MAY','JUN','JUL','AUG','SEP','OCT','NOV','DEC']
    const mon = MONTHS[d.getMonth()]
    const day = String(d.getDate()).padStart(2, '0')
    // Persist the closure so it survives restarts and overrides Sunday default
    try { setDayClosure(date, true, reason || 'Closed') } catch (e) {
      return { ok: false, error: String(e) }
    }
    return { ok: true, data: { filePath: `supabase://${date}`, sheetName: `${mon}${day}` } }
  })

  ipcMain.handle('day:getStatus', async (_event, date: string): Promise<IpcResult<{ isClosed: boolean; reason: string }>> => {
    try {
      // 1. Check SQLite for any explicit closure/reopen record
      const record = getDayClosure(date)
      if (record !== null) {
        // An explicit decision was stored — respect it (covers Sunday reopens too)
        return { ok: true, data: { isClosed: record.isClosed, reason: record.reason } }
      }
      // 2. No stored record — apply the Sunday rule automatically
      const dayOfWeek = new Date(date + 'T00:00:00').getDay()
      if (dayOfWeek === 0) {
        // Sunday: always closed by default (even if sales exist from a rare open Sunday)
        // User can explicitly reopen via "Unlock & Reopen Day" if needed
        return { ok: true, data: { isClosed: true, reason: 'Sunday' } }
      }
      // Regular weekday with no record — open
      return { ok: true, data: { isClosed: false, reason: '' } }
    } catch (e) {
      console.warn('[day:getStatus] Error reading closure, defaulting to open:', e)
      return { ok: true, data: { isClosed: false, reason: '' } }
    }
  })

  ipcMain.handle('day:unmarkClosed', async (_event, date: string): Promise<IpcResult<DayTarget>> => {
    const d = new Date(date + 'T00:00:00')
    const MONTHS = ['JAN','FEB','MAR','APR','MAY','JUN','JUL','AUG','SEP','OCT','NOV','DEC']
    const mon = MONTHS[d.getMonth()]
    const day = String(d.getDate()).padStart(2, '0')
    // Persist the explicit reopen so it overrides the Sunday auto-close rule next time
    try { setDayClosure(date, false, '') } catch (e) {
      return { ok: false, error: String(e) }
    }
    return { ok: true, data: { filePath: `supabase://${date}`, sheetName: `${mon}${day}` } }
  })
}

// ── Cache read helpers ────────────────────────────────────────────────────────

function loadDayFromCache(date: string): IpcResult<SaleRow[]> {
  const cached = getCachedRefillSalesByDate(date)
  const rows: SaleRow[] = cached.map((r, idx) => ({
    sn: (r.sn as number) || idx + 1,
    container: (r.container_type_raw as string) || '',
    water: (r.water_type_raw as string) || '',
    qty: Number(r.quantity) || 0,
    mode: (r.mode === 'deliver' ? 'DELIVER' : 'PICKUP') as 'PICKUP' | 'DELIVER',
    price: Number(r.unit_price) || 0
  }))
  return { ok: true, data: rows }
}

function loadExpensesFromCache(date: string): IpcResult<ExpenseEntry[]> {
  const cached = getCachedExpensesByDate(date)
  const expenses: ExpenseEntry[] = cached.map(e => ({
    desc: (e.description as string) || '',
    amount: Number(e.total) || 0,
    remarks: (e.remarks as string) || ''
  }))
  return { ok: true, data: expenses }
}

function daySource(date: string) {
  const d = new Date(date + 'T00:00:00')
  const month = ['JAN','FEB','MAR','APR','MAY','JUN','JUL','AUG','SEP','OCT','NOV','DEC'][d.getMonth()]
  const monthNumber = String(d.getMonth() + 1).padStart(2, '0')
  return {
    source_file: `${monthNumber}. DAILY LOG (${month})-${d.getFullYear()}.xlsx`,
    source_sheet: month + String(d.getDate()).padStart(2, '0'),
  }
}

function expenseRows(date: string, expenses: ExpenseEntry[]) {
  const source = daySource(date)
  return expenses.map((expense, index) => ({
    id: randomUUID(), date, sn: index + 1, description: expense.desc || null,
    total: Number(expense.amount) || 0, remarks: expense.remarks || null, ...source,
  }))
}
