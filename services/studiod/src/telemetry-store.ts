import { randomUUID } from 'node:crypto'
import { activeDay, countOutcome, TELEMETRY_LIMITS as LIMITS, TELEMETRY_SCHEMA_VERSION, telemetryCutoff, TelemetryRow, utcDay, type SetupAnswer, type TelemetryOutcome } from '@vis/protocol'
import { and, asc, eq, gt, lte, notInArray, or, sql, telemetrySchema as t, type TelemetryDb } from '@vis/storage'

/** The release and surface an operation started under. */
export type Identity = { app_version: string; studiod_version: string; build_channel: 'preview' | 'release'; client_surface?: string }
export type Operation = {
  event: 'startup_finished' | 'generation_finished' | 'project_operation_finished' | 'export_finished'
  /** Flag key: what one profile counts as exposed to. Local renders have their own, so they never stand in for generation. */
  key: string
  /** Second, separately named flag pair per provider */
  providerKey?: string
  identity: Identity
  props: Record<string, unknown>
  /** Queue only the first exposure and the first failure */
  flaggedOnly?: boolean
}
export type Result = { outcome: TelemetryOutcome; props?: Record<string, unknown> }
export type Acquisition = { version: string; cohort: 'fresh' | 'preexisting' | 'reset' }

type Tx = Pick<TelemetryDb, 'select' | 'insert' | 'update' | 'delete'>
type GateField = (typeof t.telemetryGates.$inferSelect)['field']

/**
 * RFC 0063: ledger, flags and queue of one profile. Every public method is one transaction, so a crash leaves a flag and
 * its row together or neither. All of it throws on a storage error; the caller turns telemetry off.
 */
export function createTelemetryStore(db: TelemetryDb, facts: { osPlatform?: string | undefined; osVersionMajor?: number | undefined }) {
  const write = <T>(run: (tx: Tx) => T): T => db.transaction(run, { behavior: 'immediate' })
  const readMeta = (tx: Tx, key: string) => tx.select().from(t.telemetryMeta).where(eq(t.telemetryMeta.key, key)).get()?.value
  const writeMeta = (tx: Tx, key: string, value: string) =>
    tx.insert(t.telemetryMeta).values({ key, value }).onConflictDoUpdate({ target: t.telemetryMeta.key, set: { value } }).run()

  /** An exposure the server will never count: nothing that depends on it may be sent, now or later. */
  function kill(tx: Tx, key: string) {
    tx.update(t.telemetryFlags).set({ exposure: 'dead' }).where(eq(t.telemetryFlags.key, key)).run()
    for (const gate of tx.select().from(t.telemetryGates).where(eq(t.telemetryGates.key, key)).all()) {
      tx.delete(t.telemetryGates).where(and(eq(t.telemetryGates.seq, gate.seq), eq(t.telemetryGates.key, key))).run()
      const row = tx.select().from(t.telemetryOutbox).where(eq(t.telemetryOutbox.seq, gate.seq)).get()
      if (!row) continue
      const payload = { ...JSON.parse(row.payload), [gate.field]: false }
      const flagged = isFlagged(payload)
      if (!flagged && !payload.in_cap) { remove(tx, row.seq); continue }
      const text = JSON.stringify(payload)
      tx.update(t.telemetryOutbox).set({ payload: text, bytes: Buffer.byteLength(text), flagged }).where(eq(t.telemetryOutbox.seq, row.seq)).run()
    }
  }
  function remove(tx: Tx, seq: number) {
    tx.delete(t.telemetryOutbox).where(eq(t.telemetryOutbox.seq, seq)).run()
    tx.delete(t.telemetryGates).where(eq(t.telemetryGates.seq, seq)).run()
  }
  /** Drops a queued row that will never be counted, with every flag that would have needed it. */
  function drop(tx: Tx, row: { seq: number; eventId: string }) {
    remove(tx, row.seq)
    for (const flag of tx.select().from(t.telemetryFlags).where(eq(t.telemetryFlags.exposureEventId, row.eventId)).all()) if (flag.exposure === 'pending') kill(tx, flag.key)
  }

  function enqueue(tx: Tx, payload: Record<string, unknown>, at: number, generation: number, gates: { key: string; field: GateField }[] = []) {
    // The schema is the allow-list: a value it does not list never reaches the file
    const text = JSON.stringify(TelemetryRow.parse(payload))
    const bytes = Buffer.byteLength(text)
    if (bytes > LIMITS.rowBytes) throw new Error('Telemetry row is too large')
    const { seq } = tx.insert(t.telemetryOutbox).values({ eventId: payload.event_id as string, generation, createdAt: at, flagged: isFlagged(payload), bytes, payload: text }).returning({ seq: t.telemetryOutbox.seq }).get()
    for (const gate of gates) tx.insert(t.telemetryGates).values({ seq, ...gate }).run()
    for (;;) {
      const size = queueSize(tx)
      if (size.rows <= LIMITS.queueRows && size.bytes <= LIMITS.queueBytes) return
      const oldest = tx.select({ seq: t.telemetryOutbox.seq, eventId: t.telemetryOutbox.eventId }).from(t.telemetryOutbox).orderBy(asc(t.telemetryOutbox.flagged), asc(t.telemetryOutbox.seq)).limit(1).get()!
      drop(tx, oldest)
    }
  }
  const queueSize = (tx: Tx) => tx.select({ rows: sql<number>`count(*)`, bytes: sql<number>`coalesce(sum(${t.telemetryOutbox.bytes}), 0)` }).from(t.telemetryOutbox).get()!

  const base = (event: string, identity: Identity, at: number) => ({
    event_id: randomUUID(), event_name: event, schema_version: TELEMETRY_SCHEMA_VERSION, occurred_day: utcDay(at), ...identity, execution_host: 'local_studiod',
    ...(facts.osPlatform ? { os_platform: facts.osPlatform } : {}), ...(facts.osVersionMajor ? { os_version_major: facts.osVersionMajor } : {}),
  })

  // A vendor completion counts twice, even after the reporting cap. Reuse the statements on this
  // store's SQLite connection, but read the flags anew inside every write transaction.
  function prepareFlags(tx: Tx) {
    const read = tx.select().from(t.telemetryFlags).where(eq(t.telemetryFlags.key, sql.placeholder('key'))).prepare()
    const write = tx.insert(t.telemetryFlags).values({
      key: sql.placeholder('key'), firstDay: sql.placeholder('firstDay'), exposureEventId: sql.placeholder('exposureEventId'),
      exposure: sql.placeholder('exposure'), affected: sql.placeholder('affected'), block: sql.placeholder('block'), attempts: sql.placeholder('attempts'),
    }).onConflictDoUpdate({
      target: t.telemetryFlags.key,
      set: { affected: sql`excluded.affected`, block: sql`excluded.block`, attempts: sql`excluded.attempts` },
    }).prepare()
    return { read, write }
  }
  let flags: ReturnType<typeof prepareFlags> | undefined

  /** Counts one outcome against a key and says which flags its row carries. */
  function flag(tx: Tx, key: string, eventId: string, outcome: TelemetryOutcome, day: string) {
    flags ??= prepareFlags(tx)
    const known = flags.read.get({ key })
    const { flag, ...counted } = countOutcome(known, eventId, outcome, day)
    flags.write.run({ key, ...flag })
    return counted
  }

  function report(tx: Tx, operation: Operation, result: Result, at: number, generation: number) {
    const { identity } = operation
    const row = base(operation.event, identity, at)
    const scope = `${identity.app_version}|${identity.client_surface ?? '-'}|`
    const main = flag(tx, scope + operation.key, row.event_id, result.outcome, row.occurred_day)
    const provider = operation.providerKey ? flag(tx, scope + operation.providerKey, row.event_id, result.outcome, row.occurred_day) : undefined
    const flagged = main.firstExposed || main.firstAffected || !!provider && (provider.firstExposed || provider.firstAffected)
    if (!flagged && (operation.flaggedOnly || !main.inCap)) return
    enqueue(tx, {
      ...row, ...operation.props, ...result.props, outcome: result.outcome,
      first_exposed: main.firstExposed, first_affected: main.firstAffected, exposure_age: main.age, in_cap: main.inCap,
      ...(provider ? { provider_first_exposed: provider.firstExposed, provider_first_affected: provider.firstAffected, provider_exposure_age: provider.age } : {}),
    }, at, generation, [
      ...(main.waits ? [{ key: scope + operation.key, field: 'first_affected' as const }] : []),
      ...(provider?.waits ? [{ key: scope + operation.providerKey!, field: 'provider_first_affected' as const }] : []),
    ])
  }

  /** What an open operation has already become because its time ran out, whenever somebody looks. */
  function overdue(row: typeof t.telemetryLedger.$inferSelect, at: number): Result | undefined {
    const held = row.held as Result | null
    if (held && row.heldUntil !== null && row.heldUntil <= at) return held
    return row.startedAt <= telemetryCutoff(at) ? held ?? { outcome: 'not_observed' } : undefined
  }
  /** The open ledger row of an operation. One that is overdue closes as it stands, and what came too late is not used. */
  function openRow(tx: Tx, opId: string, at: number) {
    const row = tx.select().from(t.telemetryLedger).where(eq(t.telemetryLedger.opId, opId)).get()
    const late = row && overdue(row, at)
    if (!late) return row
    closeLedger(tx, row, late, at)
    return undefined
  }
  function clear(tx: Tx) {
    for (const table of [t.telemetryGates, t.telemetryOutbox, t.telemetryLedger, t.telemetryFlags, t.telemetryMeta]) tx.delete(table).run()
  }

  function closeLedger(tx: Tx, row: typeof t.telemetryLedger.$inferSelect, result: Result, at: number) {
    tx.delete(t.telemetryLedger).where(eq(t.telemetryLedger.opId, row.opId)).run()
    report(tx, row.operation as Operation, result, at, row.generation)
  }

  return {
    /**
     * The whole file belongs to one consent. What an earlier one left behind, because the file could not be deleted, is
     * emptied before anything reads it: rows, flags, acquisition and activity alike. Acquisition is then written once per
     * consent and survives upgrades.
     */
    initialize(generation: number, acquisition: () => Acquisition, at: number) {
      write(tx => {
        if (readMeta(tx, 'consent_generation') === String(generation)) return
        clear(tx)
        const { version, cohort } = acquisition()
        writeMeta(tx, 'consent_generation', String(generation))
        writeMeta(tx, 'acquired_day', utcDay(at))
        writeMeta(tx, 'acquired_version', version)
        writeMeta(tx, 'cohort_kind', cohort)
      })
    },
    begin(opId: string, operation: Operation, generation: number, at: number) {
      write(tx => tx.insert(t.telemetryLedger).values({ opId, generation, operation, startedAt: at }).onConflictDoNothing().run())
    },
    /** The first final outcome wins; one without a ledger row belongs to work from before the consent, or already reported. */
    finish(opId: string, result: (startedAt: number) => Result, at: number) {
      write(tx => {
        const row = openRow(tx, opId, at)
        if (row) closeLedger(tx, row, result(row.startedAt), at)
      })
    },
    hold(opId: string, result: (startedAt: number) => Result, at: number) {
      write(tx => {
        const row = openRow(tx, opId, at)
        if (row && row.heldUntil === null) tx.update(t.telemetryLedger).set({ held: result(row.startedAt), heldUntil: at + LIMITS.unknownHoldMs }).where(eq(t.telemetryLedger.opId, opId)).run()
      })
    },
    /** A held operation that runs again waits for its new outcome. */
    resume(opId: string, at: number) {
      write(tx => {
        if (openRow(tx, opId, at)?.heldUntil) tx.update(t.telemetryLedger).set({ held: null, heldUntil: null }).where(eq(t.telemetryLedger.opId, opId)).run()
      })
    },
    abandon(opId: string) {
      write(tx => tx.delete(t.telemetryLedger).where(eq(t.telemetryLedger.opId, opId)).run())
    },
    /** An operation whose start and end are one moment. */
    observe(operation: Operation, result: Result, generation: number, at: number) {
      write(tx => report(tx, operation, result, at, generation))
    },
    setupSnapshot(identity: Identity, answers: { vendor_provider: SetupAnswer; ffmpeg: SetupAnswer; agents: SetupAnswer }, generation: number, at: number) {
      write(tx => {
        if (readMeta(tx, 'setup_version') === identity.app_version) return
        writeMeta(tx, 'setup_version', identity.app_version)
        enqueue(tx, { ...base('setup_snapshot', identity, at), ...answers }, at, generation)
      })
    },
    dayActive(identity: Identity, generation: number, at: number) {
      write(tx => {
        const day = utcDay(at)
        const last = readMeta(tx, 'last_active_day')
        if (last !== undefined && last >= day) return
        writeMeta(tx, 'last_active_day', day)
        const acquired = readMeta(tx, 'acquired_day')!
        enqueue(tx, {
          ...base('day_active', identity, at), acquired_version: readMeta(tx, 'acquired_version'), cohort_kind: readMeta(tx, 'cohort_kind'), ...activeDay(acquired, last, day),
        }, at, generation)
      })
    },
    /** Time passing is what closes these: a hold that ran out, a start without an end, a row too old to send. */
    sweep(at: number) {
      write(tx => {
        for (const row of tx.select().from(t.telemetryLedger).where(or(lte(t.telemetryLedger.heldUntil, at), lte(t.telemetryLedger.startedAt, telemetryCutoff(at)))).all()) closeLedger(tx, row, overdue(row, at)!, at)
        for (const row of tx.select({ seq: t.telemetryOutbox.seq, eventId: t.telemetryOutbox.eventId }).from(t.telemetryOutbox).where(lte(t.telemetryOutbox.createdAt, telemetryCutoff(at))).all()) drop(tx, row)
      })
    },
    /** The next rows to send, oldest first. A failure whose exposure is not acknowledged yet stays behind. */
    batch(generation: number, envelopeBytes: number, at: number): { seq: number; payload: string }[] {
      const rows = db.select({ seq: t.telemetryOutbox.seq, payload: t.telemetryOutbox.payload, bytes: t.telemetryOutbox.bytes }).from(t.telemetryOutbox)
        .where(and(eq(t.telemetryOutbox.generation, generation), gt(t.telemetryOutbox.createdAt, telemetryCutoff(at)), notInArray(t.telemetryOutbox.seq, db.select({ seq: t.telemetryGates.seq }).from(t.telemetryGates))))
        .orderBy(asc(t.telemetryOutbox.seq)).limit(LIMITS.batchRows).all()
      let bytes = envelopeBytes
      return rows.filter(row => (bytes += row.bytes + 1) <= LIMITS.batchBytes)
    },
    settle(results: readonly { seq: number; stored: boolean }[]) {
      write(tx => {
        for (const { seq, stored } of results) {
          const row = tx.select({ seq: t.telemetryOutbox.seq, eventId: t.telemetryOutbox.eventId }).from(t.telemetryOutbox).where(eq(t.telemetryOutbox.seq, seq)).get()
          if (!row) continue
          if (!stored) { drop(tx, row); continue }
          remove(tx, seq)
          for (const { key } of tx.select({ key: t.telemetryFlags.key }).from(t.telemetryFlags).where(and(eq(t.telemetryFlags.exposureEventId, row.eventId), eq(t.telemetryFlags.exposure, 'pending'))).all()) {
            tx.update(t.telemetryFlags).set({ exposure: 'acknowledged' }).where(eq(t.telemetryFlags.key, key)).run()
            tx.delete(t.telemetryGates).where(eq(t.telemetryGates.key, key)).run()
          }
        }
      })
    },
    /**
     * Forgets everything that was going to be sent. The flags stay: rows already delivered count this profile as exposed,
     * and a second first exposure would count it twice. Exposures that were still queued never happened for the server.
     */
    purgeQueue() {
      write(tx => {
        tx.delete(t.telemetryGates).run()
        tx.delete(t.telemetryOutbox).run()
        tx.delete(t.telemetryLedger).run()
        tx.update(t.telemetryFlags).set({ exposure: 'dead' }).where(eq(t.telemetryFlags.exposure, 'pending')).run()
      })
    },
    /** Withdrawn consent: empties every table, so that nothing is left even if the file cannot be deleted. */
    erase() {
      write(clear)
      db.$client.pragma('wal_checkpoint(TRUNCATE)')
    },
    queued: (at: number) => db.select({ rows: sql<number>`count(*)` }).from(t.telemetryOutbox).where(gt(t.telemetryOutbox.createdAt, telemetryCutoff(at))).get()!.rows,
    preview: (at: number) => db.select({ payload: t.telemetryOutbox.payload }).from(t.telemetryOutbox).where(gt(t.telemetryOutbox.createdAt, telemetryCutoff(at))).orderBy(asc(t.telemetryOutbox.seq)).limit(LIMITS.batchRows).all().map(row => JSON.parse(row.payload) as TelemetryRow),
    /** Moves the log into the file. It can sync the disk, so it never runs inside a product operation. */
    checkpoint() { db.$client.pragma('wal_checkpoint(TRUNCATE)') },
    close() { db.$client.close() },
  }
}
export type TelemetryStore = ReturnType<typeof createTelemetryStore>

const isFlagged = (payload: Record<string, unknown>) => ['first_exposed', 'first_affected', 'provider_first_exposed', 'provider_first_affected'].some(name => payload[name] === true)
