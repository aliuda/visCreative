import { once } from 'node:events'
import { createServer, type IncomingHttpHeaders } from 'node:http'
import type { AddressInfo } from 'node:net'
import { TelemetryRow, TelemetrySender } from '@vis/protocol'

type Row = Record<string, unknown> & { event_id: string; occurred_day: string; event_name: string }
export type Reply = { status: number; headers?: Record<string, string>; body?: string } | 'hang' | 'lose_answer'

/** The website's `POST /v1/app-events` as its RFC C020 describes it: checks each row alone, stores it once per day and ID. */
export async function telemetryServer() {
  const stored = new Map<string, Row>()
  const requests: { headers: IncomingHttpHeaders; body: string; url: string; rows: Row[] }[] = []
  const state = {
    /** Overrides the answer to the next requests, by request; undefined is the normal answer */
    reply: undefined as ((request: { sender: Record<string, unknown>; rows: Row[]; bytes: number }) => Reply | undefined) | undefined,
    /** Refuses rows the schema would accept, such as those of a disabled version */
    reject: undefined as ((row: Row) => boolean) | undefined,
  }
  const server = createServer((request, response) => {
    const chunks: Buffer[] = []
    request.on('error', () => {})
    request.on('data', chunk => chunks.push(chunk))
    request.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8')
      const { sender, rows } = JSON.parse(body) as { sender: Record<string, unknown>; rows: Row[] }
      requests.push({ headers: request.headers, body, url: request.url!, rows })
      const reply = state.reply?.({ sender, rows, bytes: Buffer.byteLength(body) })
      if (reply === 'hang') return
      if (reply && reply !== 'lose_answer') { response.writeHead(reply.status, reply.headers).end(reply.body); return }
      if (!TelemetrySender.safeParse(sender).success || !rows.length || rows.length > 50 || Buffer.byteLength(body) > 64 * 1024 || request.headers.origin !== undefined) { response.writeHead(400).end(); return }
      const results = rows.map((row, index) => {
        if (!TelemetryRow.safeParse(row).success || Buffer.byteLength(JSON.stringify(row)) > 1024 || state.reject?.(row)) return { index, status: 'rejected', reason: 'invalid' }
        const key = `${row.occurred_day}/${row.event_id}`
        if (stored.has(key)) return { index, status: 'duplicate' }
        stored.set(key, row)
        return { index, status: 'stored' }
      })
      if (reply === 'lose_answer') { request.socket.destroy(); return }
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ results }))
    })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return {
    endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/app-events`,
    state, requests,
    rows: (name?: string) => [...stored.values()].filter(row => name === undefined || row.event_name === name),
    async close() { server.closeAllConnections(); server.close(); await once(server, 'close') },
  }
}
export type TelemetryServer = Awaited<ReturnType<typeof telemetryServer>>
