import { generateKeyPairSync, sign, type KeyObject } from 'node:crypto'

function der(tag: number, ...values: Buffer[]): Buffer {
  const content = Buffer.concat(values)
  const length = content.length
  const size = length < 128 ? [length] : length < 256 ? [0x81, length] : [0x82, length >> 8, length & 0xff]
  return Buffer.concat([Buffer.from([tag, ...size]), content])
}

const sequence = (...values: Buffer[]) => der(0x30, ...values)
const oid = (hex: string) => der(0x06, Buffer.from(hex, 'hex'))
const integer = (value: number) => der(0x02, Buffer.from([value]))
const name = (commonName: string) => sequence(der(0x31, sequence(oid('550403'), der(0x0c, Buffer.from(commonName)))))
const sha256WithEcdsa = sequence(oid('2a8648ce3d040302'))
const critical = der(0x01, Buffer.from([0xff]))

function time(date: Date): Buffer {
  const value = date.toISOString().replace(/[-:T]/g, '').replace(/\.\d+Z$/, 'Z')
  return date.getUTCFullYear() < 2050 ? der(0x17, Buffer.from(value.slice(2))) : der(0x18, Buffer.from(value))
}

/** Encode only the X.509 fields needed by the loopback fixture. The CA and server key are new for each test run. */
export function createLoopbackTls() {
  const ca = generateKeyPairSync('ec', { namedCurve: 'P-256' })
  const leaf = generateKeyPairSync('ec', { namedCurve: 'P-256' })
  const issuer = name('vis loopback test CA')
  const now = Date.now()
  const validity = sequence(time(new Date(now - 86_400_000)), time(new Date(now + 86_400_000)))
  function certificate(serial: number, subject: Buffer, publicKey: KeyObject, extensions: Buffer[]) {
    const tbs = sequence(der(0xa0, integer(2)), integer(serial), sha256WithEcdsa, issuer, validity, subject,
      publicKey.export({ type: 'spki', format: 'der' }), der(0xa3, sequence(...extensions)))
    const signature = der(0x03, Buffer.from([0]), sign('sha256', tbs, ca.privateKey))
    const encoded = sequence(tbs, sha256WithEcdsa, signature).toString('base64').match(/.{1,64}/g)!.join('\n')
    return `-----BEGIN CERTIFICATE-----\n${encoded}\n-----END CERTIFICATE-----\n`
  }
  return {
    ca: certificate(1, issuer, ca.publicKey, [
      sequence(oid('551d13'), critical, der(0x04, sequence(critical))), // Basic constraints: CA
      sequence(oid('551d0f'), critical, der(0x04, der(0x03, Buffer.from([1, 0x06])))), // Key and CRL signing
    ]),
    cert: certificate(2, name('localhost'), leaf.publicKey, [
      sequence(oid('551d11'), der(0x04, sequence(der(0x82, Buffer.from('localhost')), der(0x87, Buffer.from([127, 0, 0, 1]))))),
    ]),
    key: leaf.privateKey.export({ format: 'pem', type: 'pkcs8' }),
  }
}
