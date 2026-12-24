import { randomFillSync } from 'node:crypto'

// ULIDs with type prefixes (see 0002 "Conventions"): time-ordered, never-reused identifiers
export const ID_PREFIXES = {
  session: 'ses',
  agentInstance: 'ain',
  message: 'msg',
  turn: 'trn',
  transcriptItem: 'itm',
  node: 'node',
  slot: 'slot',
  asset: 'ast',
  assetVersion: 'astv',
  snapshot: 'snap',
  job: 'job',
  attempt: 'att',
  binding: 'bind',
  operation: 'op',
  space: 'spc',
  workItem: 'work',
  workMessage: 'wmsg',
} as const
export type IdKind = keyof typeof ID_PREFIXES

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'

const encode = (value: number, length: number): string =>
  length ? encode(Math.floor(value / 32), length - 1) + CROCKFORD[value % 32] : ''

// Lists sort by ID, so IDs of one kind made in the same millisecond must increase. The first 6 of the 16 random
// characters then count up; the last 10 stay random, because some callers use only the end of an ID.
const latest = new Map<string, { now: number; head: number }>()

export function ulid(now: number = Date.now(), sequence = ''): string {
  const bytes = randomFillSync(new Uint8Array(16))
  const last = latest.get(sequence)
  // A fresh head starts in the lower half of its range, which leaves room to count up
  const head = last?.now === now ? last.head + 1 : bytes.subarray(0, 6).reduce((value, b, i) => value * 32 + b % (i ? 32 : 16), 0)
  latest.set(sequence, { now, head })
  return encode(now, 10) + encode(head, 6) + Array.from(bytes.subarray(6), b => CROCKFORD[b % 32]).join('')
}

export function newId(kind: IdKind, now?: number): string {
  return `${ID_PREFIXES[kind]}_${ulid(now, kind)}`
}
