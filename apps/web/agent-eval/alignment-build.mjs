import { build } from 'esbuild'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { studiodBuildOptions } from '../../../services/studiod/build-options.mjs'

// A private sibling of the normal bundle uses the same assets and external modules. No runtime flag in the shipped app.
// Both hooks wrap the real implementation. Record only skill names, never the prompt or the app-server handshake.
export async function alignmentBuild(root, dataDir) {
  const outfile = join(root, 'services/studiod/dist', `eval-${randomUUID()}.mjs`)
  const path = name => JSON.stringify(join(dataDir, name))
  const catalog = JSON.stringify(join(root, 'apps/web/agent-eval/alignment-catalog.ts'))
  await build({
    ...studiodBuildOptions(),
    entryPoints: [join(root, 'services/studiod/src/main.ts')], outfile,
    plugins: [{ name: 'alignment', setup(builder) {
      function wrap(filter, name, wrapper) {
        builder.onLoad({ filter }, async ({ path }) => {
          const source = await readFile(path, 'utf8')
          const declaration = 'export function ' + name + '('
          if (!source.includes(declaration)) throw new Error('Missing evaluation hook ' + name)
          return { loader: 'ts', contents: source.replace(declaration, 'function original(') + '\n' + wrapper }
        })
      }
      wrap(/studiod[/\\]src[/\\]providers\.ts$/, 'createProviderManager', `
        import { alignmentCatalog } from ${catalog}
        import { writeFileSync, existsSync } from 'node:fs'
        export function createProviderManager(opts) {
          const manager = original(opts)
          return { ...manager, async list(flags = {}) {
            const result = await manager.list(flags)
            if (!existsSync(${path('model-docs.json')})) writeFileSync(${path('model-docs.json')}, JSON.stringify(result.providerTypes))
            return alignmentCatalog(result, flags)
          } }
        }`)
      wrap(/codex[/\\]src[/\\]prompt\.ts$/, 'buildPrompt', `
        import { appendFileSync } from 'node:fs'
        export function buildPrompt(input) {
          const prompt = original(input)
          const block = prompt.split('<selected-skills>')[1]?.split('</selected-skills>')[0] ?? ''
          const names = (input.skills ?? []).filter(name => block.includes(JSON.stringify(name)))
          appendFileSync(${path('selection.jsonl')}, JSON.stringify({ sessionId: input.sessionId, turnId: input.turnId, names }) + '\\n')
          return prompt
        }`)
    } }],
  })
  return outfile
}
