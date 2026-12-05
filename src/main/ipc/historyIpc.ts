import { ipcMain } from 'electron'
import type { IpcResult, HistoryDay, SaleRow, SaleMode } from '../../shared/types'
import { withSupabaseRetry } from '../supabase/client'
import { isOnline } from '../store/syncEngine'
import { getCachedHistoryDays, getCachedRefillSalesByDate, getCachedExpensesByDate, getLocalWriteVersion, getUnresolvedDates, hasPendingSyncForDate } from '../store/localDb'

const MONTHS = ['JAN','FEB','MAR','APR','MAY','JUN','JUL','AUG','SEP','OCT','NOV','DEC']

// ── In-memory cache ──────────────────────────────────────────────────────────
let historyCache: { version: string; days: HistoryDay[] } | null = null
let refresh: { version: string; work: Promise<IpcResult<HistoryDay[]>> } | null = null
let invalidations = 0

export function invalidateHistoryCache(): void {
  invalidations++
  historyCache = null
}

function historyVersion(): string {
  return [invalidations, getLocalWriteVersion('refill_sales'), getLocalWriteVersion('daily_expenses')].join(':')
}

function refreshHistory(version: string): Promise<IpcResult<HistoryDay[]>> {
  if (refresh?.version === version) return refresh.work
  const work = refreshHistoryCacheFromSupabase(version).finally(() => {
    if (refresh?.work === work) refresh = null
  })
  refresh = { version, work }
  return work
}

export function registerHistoryIpc(): void {
  ipcMain.handle('history:listDays', async (): Promise<IpcResult<HistoryDay[]>> => {
    try {
      if (!isOnline()) return buildHistoryFromCache()
      const version = historyVersion()
      if (historyCache?.version === version) {
        void refreshHistory(version).catch(error => console.warn('[history] Refresh failed:', error))
        return { ok: true, data: overlayLocalDays(historyCache.days) }
      }
      const result = await refreshHistory(version)
      if (result.ok) return result
    } catch (error) {
      console.warn('[history:listDays] Falling back to local cache:', error)
    }
    return buildHistoryFromCache()
  })

  /** Load full SaleRow[] for a given date */
  ipcMain.handle('history:loadDay', async (_event, date: string): Promise<IpcResult<SaleRow[]>> => {
    try {
      if (!isOnline() || hasPendingSyncForDate('refill_sales', date)) return loadCachedSales(date)
      const version = getLocalWriteVersion('refill_sales')
      return await withSupabaseRetry(async (sb) => {
        const { data, error } = await sb
          .from('refill_sales')
          .select('sn, container_type_raw, water_type_raw, quantity, mode, unit_price')
          .eq('date', date)
          .order('sn', { ascending: true })

        if (error || getLocalWriteVersion('refill_sales') !== version || hasPendingSyncForDate('refill_sales', date)) {
          return loadCachedSales(date)
        }

        const rows: SaleRow[] = (data || []).map((r, idx) => {
          let mode: SaleMode = 'PICKUP'
          if (r.mode === 'deliver') mode = 'DELIVER'
          return {
            sn: r.sn || idx + 1,
            container: r.container_type_raw || '',
            water: r.water_type_raw || '',
            qty: Number(r.quantity) || 0,
            mode,
            price: Number(r.unit_price) || 0
          }
        })

        return { ok: true, data: rows }
      })
    } catch (e: unknown) {
      // ── Offline fallback ────────────────────────────────────────────────
      console.warn('[history:loadDay] Offline fallback:', String(e))
      return loadCachedSales(date)
    }
  })
}

function loadCachedSales(date: string): IpcResult<SaleRow[]> {
  return { ok: true, data: getCachedRefillSalesByDate(date).map((row, index) => ({
    sn: Number(row.sn) || index + 1,
    container: String(row.container_type_raw || ''),
    water: String(row.water_type_raw || ''),
    qty: Number(row.quantity) || 0,
    mode: row.mode === 'deliver' ? 'DELIVER' : 'PICKUP',
    price: Number(row.unit_price) || 0,
  })) }
}

function overlayLocalDays(cloud: HistoryDay[]): HistoryDay[] {
  const sales = getUnresolvedDates('refill_sales')
  const expenses = getUnresolvedDates('daily_expenses')
  const touched = new Set([...sales, ...expenses])
  if (touched.size === 0) return cloud
  const result = new Map(cloud.map(day => [day.date, day]))
  for (const date of touched) {
    const d = new Date(date + 'T00:00:00')
    const old = result.get(date)
    const localSales = sales.has(date) ? getCachedRefillSalesByDate(date) : undefined
    const localExpenses = expenses.has(date) ? cachedExpenses(date) : undefined
    const rowCount = localSales?.length ?? old?.rowCount ?? 0
    const totalAmount = localSales?.reduce((sum, row) => sum + (Number(row.total) || 0), 0) ?? old?.totalAmount ?? 0
    const entries = localExpenses ?? old?.expenses ?? []
    const totalExpenses = entries.reduce((sum, entry) => sum + entry.amount, 0)
    if (!rowCount && !entries.length) {
      result.delete(date)
      continue
    }
    result.set(date, {
      date, sheetName: MONTHS[d.getMonth()] + String(d.getDate()).padStart(2, '0'),
      filePath: old?.filePath ?? 'local://' + date, isRed: d.getDay() === 0,
      rowCount, totalAmount, totalExpenses, netProfit: totalAmount - totalExpenses, expenses: entries,
    })
  }
  return [...result.values()].sort((a, b) => b.date.localeCompare(a.date))
}

function cachedExpenses(date: string) {
  return getCachedExpensesByDate(date).map(row => ({
    desc: String(row.description || ''), amount: Number(row.total) || 0, remarks: String(row.remarks || ''),
  }))
}

// ── Supabase fetch + aggregate ─────────────────────────────────────────────────
async function refreshHistoryCacheFromSupabase(version: string): Promise<IpcResult<HistoryDay[]>> {
  return withSupabaseRetry(async (sb) => {
    const pageSize = 1000

    // 1. Sales (paginated)
    let salesData: any[] = []
    let page = 0
    while (true) {
      const { data: chunk, error } = await sb
        .from('refill_sales')
        .select('date, quantity, unit_price, total')
        .order('date')
        .order('id')
        .range(page * pageSize, (page + 1) * pageSize - 1)
      if (error) return { ok: false, error: error.message }
      if (!chunk || chunk.length === 0) break
      salesData = salesData.concat(chunk)
      if (chunk.length < pageSize) break
      page++
    }

    // 2. Expenses (paginated)
    let expData: any[] = []
    let expPage = 0
    while (true) {
      const { data: chunk, error } = await sb
        .from('daily_expenses')
        .select('date, description, total, remarks')
        .order('date')
        .order('id')
        .range(expPage * pageSize, (expPage + 1) * pageSize - 1)
      if (error) return { ok: false, error: error.message }
      if (!chunk || chunk.length === 0) break
      expData = expData.concat(chunk)
      if (chunk.length < pageSize) break
      expPage++
    }

    // Aggregate sales by date
    const salesByDate = new Map<string, { rowCount: number; totalAmount: number }>()
    for (const row of salesData) {
      const existing = salesByDate.get(row.date) || { rowCount: 0, totalAmount: 0 }
      existing.rowCount++
      existing.totalAmount += Number(row.total) || (Number(row.quantity) * Number(row.unit_price || 0))
      salesByDate.set(row.date, existing)
    }

    // Aggregate expenses by date
    const expByDate = new Map<string, { totalExpenses: number; expenses: { desc: string; amount: number; remarks: string }[] }>()
    for (const row of expData) {
      const existing = expByDate.get(row.date) || { totalExpenses: 0, expenses: [] }
      const amt = Number(row.total) || 0
      existing.totalExpenses += amt
      existing.expenses.push({ desc: row.description || '', amount: amt, remarks: row.remarks || '' })
      expByDate.set(row.date, existing)
    }

    const allDates = new Set([...salesByDate.keys(), ...expByDate.keys()])
    const days: HistoryDay[] = []

    for (const date of allDates) {
      const s = salesByDate.get(date) || { rowCount: 0, totalAmount: 0 }
      const e = expByDate.get(date) || { totalExpenses: 0, expenses: [] }
      const d = new Date(date + 'T00:00:00')
      const mon = MONTHS[d.getMonth()]
      const day = String(d.getDate()).padStart(2, '0')
      days.push({
        date,
        sheetName: `${mon}${day}`,
        rowCount: s.rowCount,
        totalAmount: s.totalAmount,
        totalExpenses: e.totalExpenses,
        netProfit: s.totalAmount - e.totalExpenses,
        expenses: e.expenses,
        filePath: `supabase://${date}`,
        isRed: d.getDay() === 0
      })
    }

    days.sort((a, b) => b.date.localeCompare(a.date))
    if (historyVersion() !== version) return buildHistoryFromCache()
    historyCache = { version, days }
    return { ok: true, data: overlayLocalDays(days) }
  })
}

// ── Build history from local cache ───────────────────────────────────────────
function buildHistoryFromCache(): IpcResult<HistoryDay[]> {
  const MONTHS = ['JAN','FEB','MAR','APR','MAY','JUN','JUL','AUG','SEP','OCT','NOV','DEC']
  try {
    const days = getCachedHistoryDays()
    const result: HistoryDay[] = days.map(d => {
      const dObj = new Date(d.date + 'T00:00:00')
      const mon = MONTHS[dObj.getMonth()]
      const dayPad = String(dObj.getDate()).padStart(2, '0')
      return {
        date: d.date,
        sheetName: `${mon}${dayPad}`,
        rowCount: d.rowCount,
        totalAmount: d.totalAmount,
        totalExpenses: d.totalExpenses,
        netProfit: d.totalAmount - d.totalExpenses,
        expenses: cachedExpenses(d.date),
        filePath: `local://${d.date}`,
        isRed: dObj.getDay() === 0
      }
    })
    return { ok: true, data: result }
  } catch (e: unknown) {
    return { ok: false, error: 'Offline and no local cache available: ' + String(e) }
  }
}
