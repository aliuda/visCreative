import { sql, type SpaceTx } from '@vis/storage'

type Query = ReturnType<typeof sql>

/** Rows of a raw subquery, read through the transaction handle; columns are the subquery's aliases. */
export function rows<T extends Record<string, unknown>>(tx: SpaceTx, columns: readonly (keyof T & string)[], query: Query): T[] {
  const fields = Object.fromEntries(columns.map(column => [column, sql`${sql.identifier(column)}`]))
  return tx.select(fields).from(sql`(${query})`).all() as T[]
}

export const idList = (ids: readonly string[]) => sql.join(ids.map(id => sql`${id}`), sql`, `)
