// telemetry.db schema (RFC 0063). A separate, disposable file: deleting it loses nothing the author made.
import { index, integer, primaryKey, sqliteTable, text } from 'drizzle-orm/sqlite-core'

/** Acquisition facts, the last active day and the version a 410 switched off. */
export const telemetryMeta = sqliteTable('telemetry_meta', {
  key: text('key').primaryKey(),
  value: text('value').notNull(),
})

/** One row per running operation, with the versions and surface it started under. The first final outcome deletes it. */
export const telemetryLedger = sqliteTable('telemetry_ledger', {
  opId: text('op_id').primaryKey(),
  generation: integer('generation').notNull(),
  operation: text('operation', { mode: 'json' }).notNull(),
  startedAt: integer('started_at').notNull(),
  // An unknown generation can still resume: its outcome waits here until heldUntil
  held: text('held', { mode: 'json' }),
  heldUntil: integer('held_until'),
}, t => [index('telemetry_ledger_started').on(t.startedAt)])

/** First-exposure and first-failure flags of one (app version, surface, operation) key. */
export const telemetryFlags = sqliteTable('telemetry_flags', {
  key: text('key').primaryKey(),
  firstDay: text('first_day').notNull(),
  exposureEventId: text('exposure_event_id').notNull(),
  // dead: the exposure row was refused, evicted or expired, so this key sends no more flags
  exposure: text('exposure', { enum: ['pending', 'acknowledged', 'dead'] }).notNull(),
  affected: integer('affected', { mode: 'boolean' }).notNull(),
  block: integer('block').notNull(),
  attempts: integer('attempts').notNull(),
}, t => [index('telemetry_flags_exposure').on(t.exposureEventId)])

export const telemetryOutbox = sqliteTable('telemetry_outbox', {
  seq: integer('seq').primaryKey({ autoIncrement: true }),
  eventId: text('event_id').notNull().unique(),
  generation: integer('generation').notNull(),
  createdAt: integer('created_at').notNull(),
  flagged: integer('flagged', { mode: 'boolean' }).notNull(),
  bytes: integer('bytes').notNull(),
  payload: text('payload').notNull(),
}, t => [index('telemetry_outbox_evict').on(t.flagged, t.seq, t.bytes)])

/** A first_affected flag waiting for its key's first_exposed row to be acknowledged. */
export const telemetryGates = sqliteTable('telemetry_gates', {
  seq: integer('seq').notNull(),
  key: text('key').notNull(),
  field: text('field', { enum: ['first_affected', 'provider_first_affected'] }).notNull(),
}, t => [primaryKey({ columns: [t.seq, t.key] }), index('telemetry_gates_key').on(t.key)])
