import { OsPlatform, type BuildChannel, type HelloResult } from '@vis/protocol'

/** Build and system facts studiod adds to its handshake (RFC 0063). */
export type RuntimeInfo = Pick<HelloResult, 'buildChannel' | 'osPlatform' | 'osVersionMajor'>

/** Leaves out what is not known, so a client never mistakes a placeholder for a fact. */
export function runtimeInfo(input: { buildChannel: BuildChannel; platform: string; osVersionMajor: number | undefined }): RuntimeInfo {
  const platform = OsPlatform.safeParse(input.platform)
  return {
    buildChannel: input.buildChannel,
    ...(platform.success ? { osPlatform: platform.data } : {}),
    ...(input.osVersionMajor === undefined ? {} : { osVersionMajor: input.osVersionMajor }),
  }
}
