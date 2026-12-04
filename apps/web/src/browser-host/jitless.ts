// The child runs under script-src 'self' with no eval. Zod compiles fast parsers with new Function and probes for it
// first; the probe is caught, but the browser still reports a CSP violation. Zod reads this shared config object once,
// when its first module loads, so main.tsx imports this module before anything that imports Zod.
const shared = globalThis as { __zod_globalConfig?: Record<string, unknown> }
shared.__zod_globalConfig = Object.assign(shared.__zod_globalConfig ?? {}, { jitless: true })

export {}
