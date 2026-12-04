import { spawn } from 'node:child_process'
import { studiodChildEnv } from './studiod-env.ts'

const child = spawn(process.execPath, process.argv.slice(2), { env: studiodChildEnv(process.env), stdio: 'inherit' })
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => child.kill(signal))
child.on('exit', code => { process.exitCode = code ?? 0 })
