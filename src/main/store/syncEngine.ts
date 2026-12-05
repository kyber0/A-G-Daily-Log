import { net, ipcMain, BrowserWindow } from 'electron'
import type { SupabaseClient } from '@supabase/supabase-js'
import { getSupabase, isJwtExpiredError, resetSupabaseClient } from '../supabase/client'
import { runInitialSync } from './initialSync'
import {
  getPendingQueue,
  getQueueItem,
  hasEarlierUnresolvedWrite,
  hasUnresolvedWrites,
  hasUnresolvedMovement,
  getLocalWriteVersion,
  applyDatedSnapshot,
  rejectRetailSale,
  markQueueItem,
  markQueueItemDead,
  getPendingCount,
  getDeadCount,
  getDeadQueueItems,
  retryDeadQueueItem,
  discardDeadQueueItem,
  SyncQueueItem,
  MAX_SYNC_ATTEMPTS,
  getLocalDb,
  cacheItems,
  cacheCategories,
  cacheBuyers,
  cacheStockMovements,
  cacheRestockOrders,
  cacheItemSales,
  cacheRefillSales,
  cacheDailyExpenses,
  cacheDayClosures,
  cacheRefillContainerTypes,
  cacheRefillWaterTypes,
  setLastSyncedAt,
  getLastSyncedAt
} from './localDb'

// ── Connectivity state ────────────────────────────────────────────────────────
let _isOnline: boolean = true
let _syncInterval: ReturnType<typeof setInterval> | null = null
type DrainResult = { synced: number; failed: number; dead: number }
let activeDrain: Promise<DrainResult> | null = null
const orderedDayTables = new Set(['refill_sales', 'daily_expenses', 'day_closures'])

export function isOnline(): boolean {
  return net.isOnline()
}

function notifyRenderer(): void {
  const pending = getPendingCount()
  const dead   = getDeadCount()
  const online = isOnline()
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) {
      win.webContents.send('connectivity:change', { isOnline: online, pendingCount: pending, deadCount: dead })
    }
  }
}

// ── Start background sync scheduler ──────────────────────────────────────────
export function startSyncEngine(): void {
  // Check every 15 seconds — detect reconnect and drain queue
  _syncInterval = setInterval(async () => {
    const nowOnline = isOnline()
    const wasOffline = !_isOnline

    if (nowOnline !== _isOnline) {
      _isOnline = nowOnline
      notifyRenderer()
    }

    if (nowOnline && (wasOffline || getPendingCount() > 0)) {
      try { await drainQueue() } catch (error) { console.warn('[syncEngine] Drain failed:', error) }
      if (wasOffline) {
        runInitialSync().catch(e => console.warn('[syncEngine] initialSync on reconnect error:', e))
      }
    }
  }, 15_000)

  // Proactive token keep-alive: call getSupabase() every 5 minutes so the JWT
  // is always refreshed before it expires, even when the app is idle.
  setInterval(async () => {
    if (!isOnline()) return
    try {
      await getSupabase()
    } catch (e) {
      console.warn('[syncEngine] Background token keep-alive failed:', e)
    }
  }, 5 * 60 * 1000) // every 5 minutes
}

export function stopSyncEngine(): void {
  if (_syncInterval) {
    clearInterval(_syncInterval)
    _syncInterval = null
  }
}

// ── Drain the sync queue ──────────────────────────────────────────────────────
export function drainQueue(): Promise<DrainResult> {
  if (!activeDrain) {
    activeDrain = drainPendingWrites().finally(() => { activeDrain = null })
  }
  return activeDrain
}

export async function flushOnlineWrites(): Promise<void> {
  if (!isOnline()) return
  let timer: ReturnType<typeof setTimeout> | undefined
  const work = activeDrain ? activeDrain.then(() => drainQueue()) : drainQueue()
  try {
    await Promise.race([
      work,
      new Promise<void>(resolve => { timer = setTimeout(resolve, 10_000) }),
    ])
  } catch (error) {
    console.warn('[syncEngine] Local writes remain queued:', error)
  } finally {
    clearTimeout(timer)
  }
}

async function drainPendingWrites(): Promise<DrainResult> {
  let sb: SupabaseClient
  try {
    sb = await getSupabase()
  } catch (error) {
    console.warn('[syncEngine] Queue authentication failed:', error)
    return { synced: 0, failed: 0, dead: 0 }
  }
  const pending = getPendingQueue()
  let synced = 0
  let failed = 0
  let movedToDead = 0

  for (const queued of pending) {
    const item = getQueueItem(queued.id)
    if (!item || (item.status !== 'pending' && item.status !== 'error')) continue
    const payload = parsePayload(item)
    const date = payload.date ?? payload._deleteByDate
    if (typeof date === 'string' && orderedDayTables.has(item.table_name) && hasEarlierUnresolvedWrite(item, date)) continue
    if (item.table_name === 'item_sales' && item.operation === 'insert'
        && typeof payload.stock_movement_id === 'string' && hasUnresolvedMovement(payload.stock_movement_id)) continue
    // Respect exponential back-off: skip items that failed recently
    if (item.attempts > 0 && item.status === 'error') {
      const backoffMs = Math.min(1000 * Math.pow(2, item.attempts - 1), 60_000) // max 1 min
      const lastTs = new Date(item.last_attempt_at ?? item.created_at).getTime()
      if (Date.now() - lastTs < backoffMs) continue
    }

    // Dead-letter: move to 'dead' after too many failures
    if (item.attempts >= MAX_SYNC_ATTEMPTS) {
      markQueueItemDead(item.id, `Exceeded max retry attempts (${MAX_SYNC_ATTEMPTS})`)
      movedToDead++
      console.warn(`[syncEngine] Item ${item.id} (${item.table_name}/${item.operation}) moved to dead-letter after ${item.attempts} attempts.`)
      continue
    }

    try {
      await replayOperation(sb, item)
      markQueueItem(item.id, 'done')
      synced++
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e)
      if (item.operation === 'insert' && typeof payload._retailPair === 'string' && isDefiniteRejection(e)) {
        const isSale = item.table_name === 'item_sales'
        const saleId = isSale ? String(payload.id) : payload._retailPair
        const movementId = isSale ? payload._retailPair : String(payload.id)
        rejectRetailSale(saleId, movementId, String(payload.date), msg, isSale ? undefined : item.id)
        for (const win of BrowserWindow.getAllWindows()) {
          if (!win.isDestroyed()) win.webContents.send('sync:retail-rejected', msg)
        }
        failed++
        continue
      }
      // If it's a JWT error, reset the client and get a fresh one for subsequent items
      if (isJwtExpiredError(e)) {
        console.warn('[syncEngine] JWT expired mid-drain — re-authenticating before next item…')
        resetSupabaseClient()
        try { sb = await getSupabase() } catch (authErr) {
          console.error('[syncEngine] Re-auth failed mid-drain:', authErr)
        }
      }
      markQueueItem(item.id, 'error', msg)
      console.error(`[syncEngine] Failed to replay queue item ${item.id} on ${item.table_name} (attempt ${item.attempts + 1}/${MAX_SYNC_ATTEMPTS}):`, msg)
      failed++
    }
  }

  if (synced > 0 || failed > 0 || movedToDead > 0) {
    notifyRenderer()
    if (movedToDead > 0) {
      // Alert renderer so it can show a warning toast
      for (const win of BrowserWindow.getAllWindows()) {
        if (!win.isDestroyed()) {
          win.webContents.send('sync:dead-items', { count: movedToDead })
        }
      }
    }
  }

  return { synced, failed, dead: movedToDead }
}

function parsePayload(item: SyncQueueItem): Record<string, unknown> {
  return typeof item.payload === 'string' ? JSON.parse(item.payload) : { ...item.payload }
}

function isDefiniteRejection(error: unknown): boolean {
  const code = (error as { code?: string } | null)?.code
  return !!code && /^(22|23|42)[0-9A-Z]{3}$/.test(code) && code !== '23505'
}

async function lookupType(sb: SupabaseClient, table: string, key: string, name: string): Promise<string | undefined> {
  const { data, error } = await sb.from(table).select(`id,${key}`).order('id')
  if (error) throw new Error(error.message)
  return (data as unknown as Record<string, string>[]).find(row => row[key].toUpperCase() === name.toUpperCase())?.id
}

async function replayOperation(sb: SupabaseClient, item: SyncQueueItem): Promise<void> {
  const payload = parsePayload(item)
  const retailPair = payload._retailPair
  delete payload._retailPair
  switch (item.operation) {
    case 'insert': {
      if (item.table_name === 'refill_sales' && payload.id) {
        if (!payload.container_type_id && typeof payload.container_type_raw === 'string') {
          payload.container_type_id = await lookupType(sb, 'refill_container_types', 'raw_name', payload.container_type_raw)
          if (!payload.container_type_id) throw new Error('Container type is not synced yet')
        }
        if (!payload.water_type_id && typeof payload.water_type_raw === 'string') {
          payload.water_type_id = await lookupType(sb, 'refill_water_types', 'name', payload.water_type_raw)
          if (!payload.water_type_id) throw new Error('Water type is not synced yet')
        }
      }
      const { error } = await sb.from(item.table_name).insert(payload)
      if (!error) break
      if (error.code === '23505') {
        if (!payload.id) break // Legacy queued inserts have no client ID.
        const { data, error: readError } = await sb.from(item.table_name).select('*').eq('id', payload.id).maybeSingle()
        if (readError) throw new Error(readError.message)
        const keys = retailPair
          ? ['item_id', 'stock_movement_id', 'direction', 'quantity', 'date', 'unit_price_at_sale', 'discount']
          : ['date', 'sn']
        if (data && keys.every(key => !(key in payload) || data[key] === payload[key]
          || (typeof payload[key] === 'number' && data[key] != null && Number(data[key]) === payload[key]))) break
      }
      throw Object.assign(new Error(error.message), { code: error.code })
    }
    case 'upsert': {
      const typeKey = item.table_name === 'refill_container_types' ? 'raw_name'
        : item.table_name === 'refill_water_types' ? 'name' : undefined
      if (typeKey && typeof payload[typeKey] === 'string'
          && await lookupType(sb, item.table_name, typeKey, String(payload[typeKey]))) break
      const onConflict = typeKey ?? (item.table_name === 'day_closures' ? 'date' : undefined)
      const { error } = await sb.from(item.table_name).upsert(payload, onConflict ? { onConflict, ignoreDuplicates: !!typeKey } : undefined)
      if (error) throw new Error(error.message)
      break
    }
    case 'update': {
      const { id, ...patch } = payload
      if (!id) throw new Error('update operation missing id')
      const { error } = await sb.from(item.table_name).update(patch).eq('id', id)
      if (error) throw new Error(error.message)
      break
    }
    case 'delete': {
      if (payload._deleteByDate) {
        let query = sb.from(item.table_name).delete().eq('date', payload._deleteByDate)
        if (Array.isArray(payload._keepIds) && payload._keepIds.length > 0) {
          const { data, error } = await sb.from(item.table_name).select('id')
            .eq('date', payload._deleteByDate).in('id', payload._keepIds)
          if (error || data?.length !== payload._keepIds.length) {
            throw new Error(error?.message ?? 'Replacement rows are missing. Previous rows were kept.')
          }
          query = query.not('id', 'in', `(${payload._keepIds.join(',')})`)
        }
        const { error } = await query
        if (error) throw new Error(error.message)
        break
      }
      const { id } = payload
      if (!id) throw new Error('delete operation missing id')
      const { error } = await sb.from(item.table_name).delete().eq('id', id)
      if (error) throw new Error(error.message)
      break
    }
  }
}

// ── Full table sync (populate local cache from Supabase) ──────────────────────
export async function syncTableToCache(tableName: string): Promise<void> {
  let sb: SupabaseClient
  try {
    sb = await getSupabase()
  } catch (authErr) {
    console.warn('[syncEngine] syncTableToCache: auth failed, skipping sync for', tableName, authErr)
    return
  }

  // Wrap the actual sync with a single JWT-retry
  try {
    await _syncTable(sb, tableName)
  } catch (e: unknown) {
    if (isJwtExpiredError(e)) {
      console.warn('[syncEngine] syncTableToCache: JWT expired mid-sync for', tableName, '— re-authing and retrying once…')
      resetSupabaseClient()
      try {
        sb = await getSupabase()
        await _syncTable(sb, tableName)
      } catch (retryErr) {
        console.error('[syncEngine] syncTableToCache: retry failed for', tableName, retryErr)
      }
    } else {
      console.error('[syncEngine] syncTableToCache failed for', tableName, e)
    }
  }
}

async function _syncTable(sb: SupabaseClient, tableName: string): Promise<void> {
  const pageSize = 1000
  const version = getLocalWriteVersion(tableName)

  switch (tableName) {
    case 'items': {
      const { data, error } = await sb
        .from('items')
        .select('id, name, code, category_id, packing, dealer_price, srp, batch_note, batch_date, low_stock_threshold, created_at, updated_at, categories(id, name)')
        .order('name', { ascending: true })
      if (error) throw new Error(error.message)
      if (!data || getLocalWriteVersion(tableName) !== version || hasUnresolvedWrites(tableName)) return
      if (data) {
        cacheItems(data.map((i: any) => ({
          id: i.id,
          name: i.name,
          code: i.code || null,
          category_id: i.category_id || null,
          category_name: (i.categories as any)?.name || 'CONTAINERS',
          packing: i.packing || null,
          dealer_price: Number(i.dealer_price) || 0,
          srp: Number(i.srp) || 0,
          batch_note: i.batch_note || null,
          batch_date: i.batch_date || null,
          low_stock_threshold: i.low_stock_threshold ?? null,
          created_at: i.created_at,
          updated_at: i.updated_at
        })))
      }
      setLastSyncedAt('items')
      break
    }

    case 'categories': {
      const { data, error } = await sb.from('categories').select('id, name, sort_order').order('sort_order', { ascending: true })
      if (error) throw new Error(error.message)
      if (!data || getLocalWriteVersion(tableName) !== version || hasUnresolvedWrites(tableName)) return
      if (data) cacheCategories(data.map((c: any) => ({ id: c.id, name: c.name, sort_order: c.sort_order ?? 0 })))
      setLastSyncedAt('categories')
      break
    }

    case 'buyers': {
      const { data, error } = await sb.from('buyers').select('id, name, is_own_shop').order('name', { ascending: true })
      if (error) throw new Error(error.message)
      if (!data || getLocalWriteVersion(tableName) !== version || hasUnresolvedWrites(tableName)) return
      if (data) cacheBuyers(data.map((b: any) => ({ id: b.id, name: b.name, is_own_shop: b.is_own_shop ? 1 : 0 })))
      setLastSyncedAt('buyers')
      break
    }

    case 'stock_movements': {
      let all: any[] = []
      let from = 0
      while (true) {
        const { data: chunk, error } = await sb
          .from('stock_movements')
          .select('id, item_id, direction, quantity, buyer_id, date, source, source_id, note, buyers(name), items(name, code)')
          .order('date', { ascending: true })
          .order('id')
          .range(from, from + pageSize - 1)
        if (error) throw new Error(error.message)
        if (!chunk || chunk.length === 0) break
        all = all.concat(chunk)
        if (chunk.length < pageSize) break
        from += pageSize
      }
      applyDatedSnapshot('stock_movements', all.map((m: any) => ({
        id: m.id,
        item_id: m.item_id,
        item_name: m.items?.name || null,
        item_code: m.items?.code || null,
        direction: m.direction,
        quantity: Number(m.quantity) || 0,
        buyer_id: m.buyer_id || null,
        buyer_name: m.buyers?.name || null,
        date: m.date,
        source: m.source,
        source_id: m.source_id || null,
        note: m.note || null
      })), version, cacheStockMovements)
      break
    }

    case 'restock_orders': {
      const { data, error } = await sb.from('restock_orders').select('id, so_number, order_date, received_date, amount, trucking_fee, note').order('order_date', { ascending: false })
      if (error) throw new Error(error.message)
      if (!data || getLocalWriteVersion(tableName) !== version || hasUnresolvedWrites(tableName)) return
      if (data) cacheRestockOrders(data.map((o: any) => ({
        id: o.id,
        so_number: o.so_number || null,
        order_date: o.order_date,
        received_date: o.received_date || null,
        amount: Number(o.amount) || 0,
        trucking_fee: o.trucking_fee ? Number(o.trucking_fee) : null,
        note: o.note || null
      })))
      setLastSyncedAt('restock_orders')
      break
    }

    case 'item_sales': {
      let all: any[] = []
      let from = 0
      while (true) {
        const { data: chunk, error } = await sb
          .from('item_sales')
          .select('id, item_id, quantity, unit_price_at_sale, discount, date, remarks, stock_movement_id, created_at, items(name, code, srp, categories(name))')
          .order('date', { ascending: true })
          .order('id')
          .range(from, from + pageSize - 1)
        if (error) throw new Error(error.message)
        if (!chunk || chunk.length === 0) break
        all = all.concat(chunk)
        if (chunk.length < pageSize) break
        from += pageSize
      }
      applyDatedSnapshot('item_sales', all.map((r: any) => ({
        id: r.id,
        item_id: r.item_id,
        item_name: r.items?.name || null,
        item_code: r.items?.code || null,
        item_srp: r.items?.srp ? Number(r.items.srp) : null,
        category_name: (r.items as any)?.categories?.name || null,
        quantity: Number(r.quantity) || 0,
        unit_price_at_sale: Number(r.unit_price_at_sale) || 0,
        discount: Number(r.discount) || 0,
        date: r.date,
        remarks: r.remarks || null,
        stock_movement_id: r.stock_movement_id || null,
        created_at: r.created_at
      })), version, cacheItemSales)
      break
    }

    case 'refill_sales': {
      let all: any[] = []
      let from = 0
      while (true) {
        const { data: chunk, error } = await sb
          .from('refill_sales')
          .select('id, date, sn, container_type_id, container_type_raw, water_type_id, water_type_raw, quantity, mode, unit_price, total, source_file, source_sheet')
          .order('date', { ascending: true })
          .order('id')
          .range(from, from + pageSize - 1)
        if (error) throw new Error(error.message)
        if (!chunk || chunk.length === 0) break
        all = all.concat(chunk)
        if (chunk.length < pageSize) break
        from += pageSize
      }
      applyDatedSnapshot('refill_sales', all.map((r: any) => ({ ...r })), version, cacheRefillSales)
      break
    }

    case 'daily_expenses': {
      let all: any[] = []
      let from = 0
      while (true) {
        const { data: chunk, error } = await sb
          .from('daily_expenses')
          .select('id, date, sn, description, total, remarks, source_file, source_sheet')
          .order('date', { ascending: true })
          .order('id')
          .range(from, from + pageSize - 1)
        if (error) throw new Error(error.message)
        if (!chunk || chunk.length === 0) break
        all = all.concat(chunk)
        if (chunk.length < pageSize) break
        from += pageSize
      }
      applyDatedSnapshot('daily_expenses', all.map((r: any) => ({ ...r })), version, cacheDailyExpenses)
      break
    }

    case 'refill_container_types': {
      const { data, error } = await sb.from('refill_container_types').select('id, raw_name')
      if (error) throw new Error(error.message)
      if (!data || getLocalWriteVersion(tableName) !== version || hasUnresolvedWrites(tableName)) return
      if (data) cacheRefillContainerTypes(data.map((r: any) => ({ id: r.id, raw_name: r.raw_name })))
      setLastSyncedAt('refill_container_types')
      break
    }

    case 'refill_water_types': {
      const { data, error } = await sb.from('refill_water_types').select('id, name')
      if (error) throw new Error(error.message)
      if (!data || getLocalWriteVersion(tableName) !== version || hasUnresolvedWrites(tableName)) return
      if (data) cacheRefillWaterTypes(data.map((r: any) => ({ id: r.id, name: r.name })))
      setLastSyncedAt('refill_water_types')
      break
    }

    case 'day_closures': {
      const { data, error } = await sb
        .from('day_closures')
        .select('date, is_closed, reason, updated_at')
        .order('date', { ascending: true })
      if (error) throw new Error(error.message)
      if (data) applyDatedSnapshot('day_closures', data.map(row => ({
        date: row.date, is_closed: row.is_closed === true || row.is_closed === 1,
        reason: row.reason || '', updated_at: row.updated_at || new Date().toISOString(),
      })), version, cacheDayClosures)
      break
    }
  }
}

// ── IPC registration ──────────────────────────────────────────────────────────
export function registerConnectivityIpc(): void {
  ipcMain.handle('connectivity:status', (): { isOnline: boolean; pendingCount: number; deadCount: number } => {
    return { isOnline: isOnline(), pendingCount: getPendingCount(), deadCount: getDeadCount() }
  })

  ipcMain.handle('sync:now', async (): Promise<{ synced: number; failed: number; dead: number }> => {
    if (!isOnline()) return { synced: 0, failed: 0, dead: 0 }
    runInitialSync().catch(() => {})
    return drainQueue()
  })

  // ── Dead-letter queue management ────────────────────────────────────────────
  ipcMain.handle('sync:deadItems', (): SyncQueueItem[] => {
    return getDeadQueueItems()
  })

  ipcMain.handle('sync:retryDead', (_e, id: string): void => {
    if (typeof id === 'string' && id.length > 0) retryDeadQueueItem(id)
  })

  ipcMain.handle('sync:discardDead', (_e, id: string): void => {
    if (typeof id === 'string' && id.length > 0) discardDeadQueueItem(id)
  })
}
