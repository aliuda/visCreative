import type { TelemetryFlag } from '@vis/protocol'
import type { HostedMeta, HostedState, QueuedRow } from './telemetry-queue'

export const TELEMETRY_DB = 'vis-telemetry'
const STORES = ['meta', 'flags', 'rows'] as const

/** Thrown by a change that finds the consent gone; the transaction is rolled back and nothing is stored. */
export class ConsentEnded extends Error {}

export type HostedStore = {
  /** Runs one change on the whole queue. It must be synchronous: IndexedDB commits as soon as nothing is asked of it. */
  update<T>(change: (state: HostedState) => T): Promise<T>
  /** Deletes the database. Resolves also when it could not: rows of an ended consent are never read again. */
  destroy(): Promise<void>
}

const done = (request: IDBOpenDBRequest | IDBRequest) => new Promise<void>(resolve => { request.onsuccess = request.onerror = () => resolve() })

/**
 * The queue in IndexedDB. At most 500 small rows, and an event is rare, so a change loads all of them and writes back what is
 * different. The connection is closed after each one: an open one in another tab would hold up the deletion.
 */
export function createHostedStore(factory: IDBFactory): HostedStore {
  function open(): Promise<IDBDatabase> {
    return new Promise((resolve, reject) => {
      const request = factory.open(TELEMETRY_DB, 1)
      request.onupgradeneeded = () => {
        request.result.createObjectStore('meta')
        request.result.createObjectStore('flags')
        request.result.createObjectStore('rows', { keyPath: 'seq' })
      }
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => reject(request.error)
      request.onblocked = () => reject(new Error('Telemetry database is blocked'))
    })
  }
  return {
    async update<T>(change: (state: HostedState) => T) {
      const db = await open()
      db.onversionchange = () => db.close()
      try {
        return await new Promise<T>((resolve, reject) => {
          const tx = db.transaction(STORES, 'readwrite')
          const [meta, flags, rows] = STORES.map(name => tx.objectStore(name)) as [IDBObjectStore, IDBObjectStore, IDBObjectStore]
          let result: { value: T } | undefined
          let failure: unknown
          tx.oncomplete = () => resolve(result!.value)
          tx.onabort = tx.onerror = () => reject(failure ?? tx.error ?? new Error('Telemetry transaction failed'))
          const loaded = [meta.get('meta'), flags.getAllKeys(), flags.getAll(), rows.getAll()] as [IDBRequest<HostedMeta | undefined>, IDBRequest<IDBValidKey[]>, IDBRequest<TelemetryFlag[]>, IDBRequest<QueuedRow[]>]
          loaded[3].onsuccess = () => {
            // A throw in here would only surface as a page error, so it ends the transaction instead
            try {
              const flagsBefore = new Map(loaded[1].result.map((key, index) => [String(key), loaded[2].result[index]!]))
              const rowsBefore = new Map(loaded[3].result.map(row => [row.seq, row]))
              const state: HostedState = { meta: loaded[0].result && { ...loaded[0].result }, flags: new Map(flagsBefore), rows: [...rowsBefore.values()] }
              result = { value: change(state) }
              if (state.meta) meta.put(state.meta, 'meta')
              for (const key of flagsBefore.keys()) if (!state.flags.has(key)) flags.delete(key)
              for (const [key, flag] of state.flags) if (flagsBefore.get(key) !== flag) flags.put(flag, key)
              const kept = new Set(state.rows.map(row => row.seq))
              for (const seq of rowsBefore.keys()) if (!kept.has(seq)) rows.delete(seq)
              for (const row of state.rows) if (rowsBefore.get(row.seq) !== row) rows.put(row)
            } catch (error) { failure = error; tx.abort() }
          }
        })
      } finally { db.close() }
    },
    async destroy() {
      try { await done(factory.deleteDatabase(TELEMETRY_DB)) } catch { /* storage is unavailable, so there is nothing in it */ }
    },
  }
}
