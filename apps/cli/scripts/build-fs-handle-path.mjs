// Builds the fs-handle-path N-API helper (RFC C019 §9.2 step 3) for this machine and copies it next to the bundled CLI.
// It uses the node-gyp that ships with npm, so the repository gains no dependency; Windows needs the MSVC build tools,
// macOS the Xcode command line tools. Linux needs no helper: the bridge reads /proc/self/fd there.
// Without the helper, `vis mcp --cloud` refuses every --upload-root and does not list asset_upload.
import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const cli = join(dirname(fileURLToPath(import.meta.url)), '..')
const source = join(cli, 'native', 'fs-handle-path')

if (process.platform !== 'win32' && process.platform !== 'darwin') {
  console.log(`fs-handle-path is not needed on ${process.platform}`)
  process.exit(0)
}

const candidates = [
  process.env.npm_config_node_gyp,
  join(dirname(process.execPath), 'node_modules', 'npm', 'node_modules', 'node-gyp', 'bin', 'node-gyp.js'),
  join(dirname(process.execPath), '..', 'lib', 'node_modules', 'npm', 'node_modules', 'node-gyp', 'bin', 'node-gyp.js'),
].filter(Boolean)
const gyp = candidates.find(path => existsSync(path))
if (!gyp) {
  console.error('Cannot find node-gyp; install npm with Node or set npm_config_node_gyp')
  process.exit(1)
}

const result = spawnSync(process.execPath, [gyp, 'rebuild', '--release'], { cwd: source, stdio: 'inherit' })
if (result.status !== 0) process.exit(result.status ?? 1)

const built = join(source, 'build', 'Release', 'fs_handle_path.node')
mkdirSync(join(cli, 'dist'), { recursive: true })
copyFileSync(built, join(cli, 'dist', 'fs-handle-path.node'))
console.log(`Built ${built} and copied it to dist/fs-handle-path.node`)
