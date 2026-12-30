import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { VisError } from '@vis/domain'
import { sameSecret } from './auth'
import { listenLocal } from './server'
import { createAdmissionGate, type AdmissionGate } from './admission'
import type { Transfers } from './transfers'

function fail(res: ServerResponse, status: number, code: string, message: string, reason: string, params?: unknown) {
  res.shouldKeepAlive = false
  res.writeHead(status, { 'Connection': 'close', 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
  res.end(JSON.stringify({ error: { code, message, reason, params } }))
}

/** Host-to-daemon byte stream. Only the local web host attaches this process's UI credential. */
export async function listenCloudUploads(socketPath: string, token: string, transfers: Pick<Transfers, 'receive'>, admission: Pick<AdmissionGate, 'run'> = createAdmissionGate()) {
  // Counted from the first byte (RFC 0065): the upload is work before the transfer it belongs to knows of it
  const server = createServer((req, res) => {
    admission.run(() => receive(req, res)).catch(() => fail(res, 503, 'unavailable', 'The app is updating', 'runtime.upgrading'))
  })
  async function receive(req: IncomingMessage, res: ServerResponse) {
    const match = /^\/cloud-uploads\/([a-f0-9-]{36})$/.exec(req.url ?? '')
    if (req.headersDistinct.authorization?.length !== 1 || !sameSecret(req.headers.authorization ?? '', 'Bearer ' + token)) return fail(res, 403, 'forbidden', 'Invalid local credential', 'cloud.access_ended')
    if (!match) return fail(res, 404, 'not_found', 'Upload does not exist', 'cloud.request_failed')
    if (req.method !== 'POST') return fail(res, 405, 'invalid_params', 'Upload requires POST', 'cloud.request_failed')
    try {
      await transfers.receive(match[1]!, req, req.headers['content-length'] === undefined ? undefined : Number(req.headers['content-length']))
      res.writeHead(204, { 'Cache-Control': 'no-store' })
      res.end()
    } catch (error) {
      const problem = error instanceof VisError ? error : undefined
      const status = Number(problem?.details?.cloudStatus)
      fail(res, status >= 400 && status <= 599 ? status : problem?.code === 'invalid_params' ? 400 : problem?.code === 'forbidden' ? 403 : problem?.code === 'invalid_transition' ? 409 : 503,
        String(problem?.details?.cloudCode ?? problem?.code ?? 'unavailable'), problem?.message ?? 'Upload interrupted',
        String(problem?.details?.reason ?? 'cloud.request_failed'), problem?.details?.params)
    }
  }
  await listenLocal(server, socketPath + '.uploads')
  return server
}
