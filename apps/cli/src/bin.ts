import { run } from './main'
import { parseMcpCliArgs, serveMcp } from './mcp'
import { runCloudMcp } from './cloud-mcp'

if (process.argv[2] === 'mcp' && process.argv.slice(3).includes('--cloud')) {
  process.stdin.setEncoding('utf8')
  const code = await runCloudMcp(process.argv.slice(3), process.env, {
    input: process.stdin,
    readSecret,
    stdout: text => process.stdout.write(text),
    stderr: text => process.stderr.write(text),
  })
  await new Promise<void>(resolve => process.stdout.write('', () => resolve()))
  process.exit(code)
}

if (process.argv[2] === 'mcp') {
  // stdout is reserved for MCP messages
  process.stdin.setEncoding('utf8')
  let options: ReturnType<typeof parseMcpCliArgs>
  try {
    options = parseMcpCliArgs(process.argv.slice(3))
  } catch (error) {
    process.stderr.write(`${(error as Error).message}\n`)
    process.exit(2)
  }
  // The flag wins over VIS_MCP_MODE, so a launcher's choice does not depend on what it inherited
  await serveMcp(options.mode === undefined ? process.env : { ...process.env, VIS_MCP_MODE: options.mode }, process.stdin, line => process.stdout.write(line))
  // A piped tools/list can exceed the stdout buffer before stdin closes.
  await new Promise<void>(resolve => process.stdout.write('', () => resolve()))
  process.exit(0)
}

const code = await run(process.argv.slice(2), process.env, {
  stdin: async () => {
    process.stdin.setEncoding('utf8')
    let input = ''
    for await (const chunk of process.stdin) input += chunk
    return input
  },
  stdout: text => process.stdout.write(text),
  stderr: text => process.stderr.write(text),
})
await new Promise<void>(resolve => process.stdout.write('', () => resolve()))
process.exit(code)

/** The login token comes from stdin only: piped whole, or typed on a terminal with echo off. */
async function readSecret(): Promise<string> {
  if (!process.stdin.isTTY) {
    let input = ''
    for await (const chunk of process.stdin) input += chunk
    return input
  }
  process.stderr.write('Paste the access token (input hidden), then press Enter: ')
  process.stdin.setRawMode(true)
  let value = ''
  try {
    for await (const chunk of process.stdin) {
      for (const char of chunk as string) {
        if (char === '\r' || char === '\n') return value
        // Ctrl-C and Ctrl-D abandon the login without storing anything
        if (char === '\u0003' || char === '\u0004') return ''
        if (char === '\u007f' || char === '\b') value = value.slice(0, -1)
        else value += char
      }
    }
    return value
  } finally {
    process.stdin.setRawMode(false)
    process.stderr.write('\n')
  }
}
