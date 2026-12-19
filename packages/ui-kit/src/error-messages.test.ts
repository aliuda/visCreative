/// <reference types="node" />
import { readdirSync, readFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import { describe, expect, it } from 'vitest'
import { reasons, type Params } from './error-messages'
import { describeError } from './errors'

it('keeps ambiguous submission wording alongside the localized proxy status', () => {
  const error = { code: 'submit_unconfirmed', message: 'Proxy failed', data: { reason: 'generation.transport_proxy', params: { httpStatus: 407 } } }
  expect(describeError(error, 'en')).toBe('Cannot confirm submission result; not resubmitted to avoid duplicate generation. The proxy connection failed. Check your proxy settings and access permissions (HTTP 407)')
  expect(describeError(error, 'zh-CN')).toBe('提交结果无法确认，未重新提交以免重复生成。代理连接失败，请检查代理设置和访问权限（HTTP 407）')
})

it('explains a missing Antigravity sign-in in both languages, alone and inside delivery and model-list errors', () => {
  const message = 'Antigravity is not signed in. Run agy in a terminal to sign in, set GEMINI_API_KEY or configure Enterprise ADC, then retry'
  const zh = 'Antigravity 尚未登录。请在终端运行 agy 登录，或设置 GEMINI_API_KEY / 企业版 ADC 后重试'
  expect(describeError({ message }, 'en')).toBe(message)
  expect(describeError({ message }, 'zh-CN')).toBe(zh)
  const rejected = { message: `Could not deliver the message to the Agent: ${message}`, data: { reason: 'session.dispatch_rejected', params: { detail: message } } }
  expect(describeError(rejected, 'zh-CN')).toBe(`消息未能交给 Agent：${zh}`)
  expect(describeError(rejected, 'en')).toBe(`Could not deliver the message to the Agent: ${message}`)
  expect(describeError({ message, data: { reason: 'session.models_unavailable', params: { detail: message } } }, 'zh-CN')).toBe(`无法读取模型列表：${zh}`)
})

it('localizes an unreadable import source with the Agent hint only for Agent imports', () => {
  const error = (importer: string) => ({ code: 'forbidden', data: { reason: 'asset.file_unreadable', params: { path: '/x/a.png', importer } } })
  expect(describeError(error('agent'), 'en')).toBe('Permission denied reading /x/a.png. Agents can import only files in the working directory or the project assets directory; ask the author to import other local files from the canvas')
  expect(describeError(error('agent'), 'zh-CN')).toBe('没有权限读取文件 /x/a.png。Agent 只能导入工作目录或项目 assets 目录内的文件，其他本地文件请作者在画布上导入')
  expect(describeError(error('author'), 'en')).toBe('Permission denied reading /x/a.png. Check the file permissions or system privacy settings')
  expect(describeError(error('author'), 'zh-CN')).toBe('没有权限读取文件 /x/a.png，请检查文件权限或系统隐私设置')
})

const root = fileURLToPath(new URL('../../../', import.meta.url))
const directories = ['packages/domain', 'packages/storage/src/idempotency.ts', 'packages/storage/src/work-messages.ts', 'services', 'packages/canvas/core', 'packages/generation', 'packages/assets', 'packages/library/core', 'packages/workbench/core', 'apps/web/src/host', 'packages/ui-kit/src/errors.ts']

it.each([
  ['generation.prompt_required', 'This operation requires a prompt', '这个操作需要填写提示词'],
  ['generation.prompt_unsupported', 'This operation does not accept a prompt', '这个操作不接受提示词'],
] as const)('localizes the operation prompt rule %s', (reason, en, zh) => {
  const error = { data: { code: 'invalid_params', reason } }
  expect(describeError(error, 'en')).toBe(en)
  expect(describeError(error, 'zh-CN')).toBe(zh)
})

function sources(dir: string): string[] {
  if (dir.endsWith('.ts')) return [dir]
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    if (['node_modules', 'dist'].includes(entry.name)) return []
    const path = join(dir, entry.name)
    return entry.isDirectory() ? sources(path) : /\.ts$/.test(path) && !/\.test\.ts$/.test(path) ? [path] : []
  })
}

describe('Backend error dictionary (0018)', () => {
  it.each(['zh-CN', 'en'] as const)('keeps canvas reason keys sorted in %s', locale => {
    const keys = Object.keys(reasons[locale]).filter(key => key.startsWith('canvas.'))
    expect(keys).toEqual([...keys].sort())
  })

  it.each([
    ['generation.audio_reference_count', { max: 10 }],
    ['generation.audio_reference_duration', { minMs: 2000, maxMs: 30000 }],
    ['generation.audio_reference_total_duration', { totalMs: 30000 }],
    ['generation.video_reference_count', { max: 7 }],
    ['generation.video_reference_duration', { minMs: 1250, maxMs: 18750 }],
    ['generation.video_reference_total_duration', { totalMs: 41250 }],
    ['generation.video_reference_size', { maxBytes: 64 * 1024 ** 2 }],
    ['generation.video_reference_fps', { minFps: 12, maxFps: 120 }],
    ['generation.video_reference_dimensions', { minAspect: 0.25, maxAspect: 4, minPixels: 123456, maxPixels: 9876543 }],
  ] as const)('renders model-specific limits for %s in both languages', (reason, params) => {
    for (const locale of ['en', 'zh-CN'] as const) {
      const changed = Object.fromEntries(Object.entries(params).map(([key, value]) => [key, value * 2]))
      const original = reasons[locale][reason](params)
      expect(original).not.toContain('undefined')
      expect(original).not.toContain('NaN')
      expect(reasons[locale][reason](changed)).not.toBe(original)
      for (const key of Object.keys(params)) {
        expect(reasons[locale][reason]({ ...params, [key]: changed[key]! })).not.toBe(original)
      }
    }
  })

  it('renders hosting test failure without error params or a result step', () => {
    for (const locale of ['en', 'zh-CN'] as const) {
      const message = reasons[locale]['hosting.test_failed']({})
      expect(message).not.toContain('undefined')
      for (const step of ['upload', 'read', 'delete', 'config']) {
        expect(reasons[locale]['hosting.test_failed']({ step })).toBe(message)
      }
    }
  })

  it('explains invalid MCP arguments even when the tool name is missing', () => {
    const error = { data: { reason: 'mcp.invalid_arguments' } }
    expect(describeError(error, 'en')).toBe('The MCP tool arguments are invalid')
    expect(describeError(error, 'zh-CN')).toBe('MCP 工具的参数无效')
  })

  it('every reason has Chinese and English functions that render with parameters', () => {
    expect(Object.keys(reasons.en).sort()).toEqual(Object.keys(reasons['zh-CN']).sort())
    const params: Params = new Proxy({}, { get: () => 2 })
    for (const locale of ['zh-CN', 'en'] as const) {
      for (const [reason, translate] of Object.entries(reasons[locale])) {
        expect(typeof translate, reason).toBe('function')
        const text = translate(params)
        expect(typeof text, reason).toBe('string')
        expect(text.length, reason).toBeGreaterThan(0)
        if (locale === 'en') expect(text, reason).not.toMatch(/[㐀-鿿]/)
      }
    }
  })

  it('English does not forward potentially Chinese low-level diagnostics; Chinese retains diagnostics', () => {
    for (const reason of ['runtime.invalid_params', 'session.models_unavailable', 'generation.invalid_params', 'asset.media_probe_failed', 'asset.frame_extraction_failed'] as const) {
      // english-exempt: Chinese diagnostic fixture verifies that English UI suppresses untranslated diagnostics.
      const error = { message: '底层错误', data: { reason, params: { detail: '未安装 Agent' } } }
      expect(describeError(error, 'en')).not.toMatch(/[㐀-鿿]/)
      expect(describeError(error, 'zh-CN')).toContain('未安装 Agent')
    }
  })

  it('all backend reason literals have dictionary entries', () => {
    const found = new Set<string>()
    for (const file of directories.flatMap(dir => sources(join(root, dir)))) {
      const source = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true)
      const collect = (node: ts.Node | undefined) => {
        if (!node) return
        if (ts.isStringLiteral(node) && /^[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)+$/.test(node.text)) found.add(node.text)
        ts.forEachChild(node, collect)
      }
      const visit = (node: ts.Node) => {
        if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.getText(source) === 'VisError.of') collect(node.arguments[1])
        if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'invalid') {
          collect(node.arguments[basename(file) === 'zip.ts' ? 0 : 1])
        }
        if (ts.isNewExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'ProviderError') collect(node.arguments?.[2])
        if (ts.isPropertyAssignment(node) && node.name.getText(source) === 'reason') collect(node.initializer)
        if (ts.isVariableDeclaration(node) && node.name.getText(source) === 'textReasons') collect(node.initializer)
        ts.forEachChild(node, visit)
      }
      visit(source)
    }
    expect(found.size).toBeGreaterThan(0)
    for (const reason of found) expect(Object.hasOwn(reasons.en, reason), reason).toBe(true)
  })

  it('upload limits and invalid archives use actionable English notices', () => {
    expect(reasons.en['upload.too_large']({ maxBytes: 2 * 1024 ** 3 })).toBe('File is too large (max 2 GB)')
    expect(reasons.en['skill.zip.end_record']({ path: '' })).toBe('This isn\'t a valid zip archive')
  })

  it('parameterized reasons take precedence over raw messages and error codes', () => {
    // english-exempt: Chinese diagnostic fixture verifies that localized reasons take precedence over raw messages.
    const error = { message: '原始错误', data: { code: 'not_found', reason: 'space.missing_id', params: { spaceId: 'demo' } } }
    expect(describeError(error, 'zh-CN')).toBe('空间 demo 不存在')
    expect(describeError(error, 'en')).toBe('Project demo does not exist')
  })

  it.each([
    ['Enter an absolute path', '请输入绝对路径'],
    ['Directory does not exist or is not readable and writable', '目录不存在或不可读写'],
    ['Permanent deletion is not complete; try again', '永久删除尚未完成，请重试'],
    ['Project directory has moved or is inaccessible', '项目目录已移动或无法访问'],
    ['Project directory contains the application data directory', '项目目录包含应用数据目录', 'The project directory contains the application data directory'],
    ['Generation service demo configuration is invalid; cannot confirm the job result', '生成服务 demo 的配置已失效，无法确认任务结果'],
    ['Generation service demo is unavailable; cannot confirm the job result', '生成服务 demo 已不可用，无法确认任务结果'],
    ['Generation service returned running, inconsistent with the completed record', '生成服务返回 running，与已完成的记录不符'],
    ['Cannot confirm submission result; not resubmitted to avoid duplicate generation', '提交结果无法确认，未重新提交以免重复生成'],
    ['Generation service cannot find this job; outputs cannot be downloaded', '生成服务找不到该任务，产物无法下载'],
    ['Simulated generation failure', '模拟生成失败'],
    ['Ark returned no usable images', 'Ark 未返回可用图片'],
    ['Ark video generation timed out', 'Ark 视频生成超时'],
    ['Configure Ark API Key first', '请先配置 Ark API Key'],
    ['Ark query temporarily failed', 'Ark 查询暂时失败'],
    ['Ark request failed (HTTP 429)', 'Ark 请求失败（HTTP 429）'],
    ['Ark output download failed (HTTP 503)', 'Ark 产物下载失败（HTTP 503）'],
    ['Cannot find Chrome for rendering; install Google Chrome', '找不到 Chrome，无法渲染；请安装 Google Chrome'],
    ['Codex startup failed: Cannot start Codex: ENOENT', 'Codex 启动失败：无法启动 Codex：ENOENT'],
    ['Waiting for DeepSeek Harness startup exceeded 60 seconds', '等待 DeepSeek Harness 启动超过 60 秒'],
    ['DeepSeek Harness rejected this message: connection reset', 'DeepSeek Harness 拒绝了这条消息：connection reset'],
    ['Page did not define window.vis = { duration, seek(t) } within 5 seconds', '页面在 5 秒内没有定义 window.vis = { duration, seek(t) }'],
    ['Invalid duration: window.vis.duration must be a number from 0 to 30 seconds; got 40', '时长无效：window.vis.duration 应为 0–30 秒的数字，实际 40'],
    ['Cannot find ffmpeg.exe; install ffmpeg first', '找不到 ffmpeg.exe，请先安装 ffmpeg'],
    ['Error at frame 10 (0.50 seconds)\nPage error: example', '第 10 帧（0.50 秒）出错\nPage error: example'],
  ])('localizes legacy backend text %s without changing diagnostics', (message, chinese, english = message) => {
    expect(describeError({ code: 'provider_error', message }, 'zh-CN')).toBe(chinese)
    expect(describeError({ code: 'provider_error', message }, 'en')).toBe(english)
  })

  it('skill problem reasons retain the approved Chinese text and interpolate names and levels', () => {
    expect(reasons['zh-CN']['skill.metadata_missing_name']({})).toBe('缺少 SKILL.md 的 name')
    expect(reasons['zh-CN']['skill.metadata_missing_description']({})).toBe('缺少 SKILL.md 的 description')
    expect(reasons['zh-CN']['skill.duplicate_name']({ name: 'demo' })).toBe('名称重复：demo')
    expect(reasons.en['skill.duplicate_name']({ name: 'demo' })).toBe('Duplicate name: demo')
    expect(reasons['zh-CN']['skill.metadata_not_found']({ levels: 3 })).toBe('向下 3 层内未找到 SKILL.md')
    expect(reasons.en['skill.metadata_not_found']({ levels: 3 })).toBe('No SKILL.md found within 3 levels')
  })
})

it('localizes a missing transparent WebM encoder in both languages', () => {
  const error = { code: 'generation.render_alpha_encoder_missing', message: 'This ffmpeg lacks libvpx-vp9; transparent WebM rendering is unavailable' }
  expect(describeError(error, 'en')).toBe(error.message)
  expect(describeError(error, 'zh-CN')).toBe('此 ffmpeg 缺少 libvpx-vp9，无法渲染透明 WebM')
})

it('localizes missing author render libraries with their filename and installation folder in both languages', () => {
  const error = { code: 'render.lib_missing', message: 'Missing library', data: { reason: 'render.lib_missing', params: { name: 'gsap.js' } } }
  expect(describeError(error, 'en')).toBe('Render library "gsap.js" is missing or unavailable. Add the library to the render-libs folder in the application data directory and retry')
  expect(describeError(error, 'zh-CN')).toBe('渲染库“gsap.js”缺失或不可用。请将该库放入应用数据目录的 render-libs 文件夹后重试')
})


it('localizes render library failures from their text when a view drops the error data', () => {
  expect(describeError({ message: 'Render library "gsap.js" is missing or unavailable. Add the library to the render-libs folder and retry' }, 'zh-CN')).toContain('gsap.js')
  expect(describeError({ message: 'Render library "gsap.js" is missing or unavailable. Add the library to the render-libs folder and retry' }, 'zh-CN')).toContain('缺失')
  expect(describeError({ message: 'Render library "three.x.js" cannot be provided. Author libraries must be single .js files that do not use a built-in library name' }, 'zh-CN')).toContain('内置库')
})

it('localizes missing ProRes and expired delivery files in both languages', () => {
  expect(describeError({ message: 'This ffmpeg lacks prores_ks; MOV ProRes 4444 export is unavailable' }, 'zh-CN')).toContain('无法导出')
  expect(describeError({ data: { reason: 'media.export_user_only' } }, 'en')).toBe('Only the user can export MOV delivery files')
  expect(describeError({ message: 'The MOV export is unavailable or has expired; export it again' }, 'zh-CN')).toContain('重新导出')
})

it('explains an old ffmpeg release in both author languages', () => {
  const error = { message: 'fallback', data: { code: 'unavailable', reason: 'media.ffmpeg_version_unsupported', params: { version: '6.1.2', required: 7 } } }
  expect(describeError(error, 'en')).toBe('Found ffmpeg 6.1.2. Timeline export requires ffmpeg 7 or newer. Update ffmpeg and restart visCreative to export.')
  expect(describeError(error, 'zh-CN')).toBe('检测到 ffmpeg 6.1.2，剪辑导出需要 ffmpeg 7 或更高版本，请更新 ffmpeg 并重启 visCreative')
})

it('localizes version errors retained in background media-task text fields', () => {
  const error = { code: 'media.ffmpeg_version_unsupported', message: 'Found ffmpeg 6.1.2. Timeline export requires ffmpeg 7 or newer. Update ffmpeg and restart visCreative to export.' }
  expect(describeError(error, 'zh-CN')).toBe('检测到 ffmpeg 6.1.2，剪辑导出需要 ffmpeg 7 或更高版本，请更新 ffmpeg 并重启 visCreative')
  expect(describeError(error, 'en')).toBe(error.message)
})


it.each(['hosting.upload_failed', 'hosting.store_failed'] as const)('renders generic localized hosting failure %s without parameters', reason => {
  for (const locale of ['en', 'zh-CN'] as const) {
    const message = reasons[locale][reason]({})
    expect(message).not.toContain('undefined')
    expect(message).not.toContain('testSK')
    expect(reasons[locale][reason]({ detail: 'testSK', url: 'https://private.invalid', accessKeyId: 'testAK' })).toBe(message)
  }
})

it.each([
  ['cloud.role_forbidden', 'forbidden', 'Your role in this cloud project does not allow this action', '你在此云端项目中的角色无权执行此操作'],
  ['cloud.unavailable', 'unavailable', 'The cloud service is temporarily unavailable; try again later', '云端服务暂时不可用，请稍后再试'],
  ['cloud.access_ended', 'forbidden', 'You no longer have access to this cloud project', '你已无法访问这个云端项目'],
  ['cloud.undo_not_yours', 'revision_conflict', 'You can only undo your own changes', '只能撤销你自己的修改'],
  ['cloud.method_unknown', 'method_not_found', 'This cloud service does not support this action', '当前云端服务不支持这个操作'],
  ['cloud.request_failed', 'unavailable', 'Could not complete this cloud action. Please try again', '云端操作未能完成，请重试'],
  ['cloud.credentials_unavailable', 'unavailable', "Can't access your system keychain or Credential Manager. Check or unlock it and try again", '无法访问系统钥匙串或凭据管理器，请检查或解锁后再试'],
  ['cloud.already_signed_in', 'busy', "You're already signed in to your cloud account", '你已登录云端账号'],
  ['cloud.comment_forbidden', 'forbidden', 'Only the author of this comment can edit or delete it', '只有评论作者本人可以编辑或删除'],
  ['cloud.capacity', 'unavailable', 'The cloud service is busy right now. Try again shortly', '云端服务当前繁忙，请稍后再试'],
  ['cloud.restarting', 'unavailable', 'The cloud service is restarting. Reconnect in a moment', '云端服务正在重启，请稍后重新连接'],
  ['cloud.feature_pending', 'unavailable', 'This feature is not available in cloud projects yet', '云端项目暂不支持这个功能'],
] as const)('localizes the cloud reason %s (RFC 0053, RFC 0055)', (reason, code, en, zh) => {
  const error = { message: 'Refused', data: { code, reason } }
  expect(describeError(error, 'en')).toBe(en)
  expect(describeError(error, 'zh-CN')).toBe(zh)
})

it.each([
  'cloud.storage_quota', 'cloud.file_too_large', 'cloud.export_quota', 'cloud.transfer_limit', 'cloud.project_limit',
  'cloud.package_invalid', 'cloud.package_too_new', 'cloud.package_too_large', 'cloud.data_expired',
  'cloud.parts_missing', 'cloud.part_size', 'cloud.hash_mismatch', 'cloud.media_invalid',
])('renders the cloud transfer reason %s in both locales', reason => {
  const error = { error: { code: 'invalid_params', reason, message: 'Developer message', params: { check: 'size' } } }
  const en = describeError(error, 'en')
  const zh = describeError(error, 'zh-CN')
  expect(en).toMatch(/[a-z]/i)
  expect(zh).toMatch(/[\u3400-\u9fff]/)
  for (const locale of ['en', 'zh-CN'] as const) {
    expect(describeError(error, locale)).not.toBe(reasons[locale]['cloud.request_failed']({}))
    expect(describeError({ data: { reason: 'cloud.future_failure' } }, locale)).toBe(reasons[locale]['cloud.request_failed']({}))
  }
})

describe('cloud transfer reasons (W4 §3.6)', () => {
  const text = (reason: string, params: Params, locale: 'en' | 'zh-CN') => reasons[locale][reason as keyof typeof reasons['en']](params)

  it('never shows internal validator tokens and words the actionable checks', () => {
    for (const locale of ['en', 'zh-CN'] as const) {
      for (const check of ['rows', 'manifest', 'blobs:size', 'database:integrity', 'decode', 'kind', 'size']) {
        expect(text('cloud.package_invalid', { check }, locale)).not.toContain(check)
        expect(text('cloud.media_invalid', { check }, locale)).not.toContain(check)
      }
    }
    expect(text('cloud.media_invalid', { check: 'kind' }, 'en')).toBe('This file type isn’t supported. Upload an image, video, audio or 3D model file')
    expect(text('cloud.media_invalid', { check: 'size' }, 'zh-CN')).toBe('这个文件是空的，无法上传')
  })

  it('formats file limits with the shared byte units', () => {
    expect(text('cloud.file_too_large', { kind: 'video', limit: 2 * 2 ** 30 }, 'en')).toBe('This file is too large. Files of this type can be up to 2 GB')
    expect(text('cloud.file_too_large', { kind: 'image', limit: 50 * 2 ** 20 }, 'zh-CN')).toBe('这个文件太大，此类文件上限为 50 MB')
    for (const limit of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) expect(text('cloud.file_too_large', { limit }, 'en')).toBe('This file is over the size limit for its type')
  })

  it('says a zero limit turns the feature off instead of advising to wait or free space', () => {
    for (const locale of ['en', 'zh-CN'] as const) {
      const off = [
        text('cloud.storage_quota', { usedBytes: 10, limitBytes: 0, neededBytes: 5 }, locale),
        text('cloud.export_quota', { usedMinutes: 0, limitMinutes: 0 }, locale),
        text('cloud.transfer_limit', { limit: 0 }, locale),
        text('cloud.project_limit', { limit: 0 }, locale),
      ]
      for (const message of off) expect(message).not.toMatch(/Free up space|midnight|Wait for|腾出空间|零点|等一项/)
    }
    expect(text('cloud.export_quota', { usedMinutes: 0, limitMinutes: 0 }, 'en')).not.toContain('0 of 0')
  })

  it('uses the figures the cloud sends and falls back without them', () => {
    expect(text('cloud.storage_quota', { usedBytes: 9 * 2 ** 30, limitBytes: 10 * 2 ** 30, neededBytes: 2 * 2 ** 30 }, 'en')).toBe('Your team doesn’t have enough cloud storage (9 GB of 10 GB used, 2 GB more needed). Free up space and try again')
    expect(text('cloud.storage_quota', { limitBytes: 7 }, 'en')).toBe('Your team doesn’t have enough cloud storage. Free up space and try again')
    expect(text('cloud.export_quota', { usedMinutes: 60, limitMinutes: 60 }, 'zh-CN')).toBe('团队今天的导出时长已用完（已用 60 / 60 分钟），UTC 零点后重置')
    expect(text('cloud.transfer_limit', { limit: 1 }, 'en')).toBe('Your team can run at most 1 project transfer at once. Wait for one to finish and try again')
    expect(text('cloud.project_limit', { limit: 200 }, 'en')).toBe('Your team has reached its limit of 200 projects')
    expect(text('cloud.project_limit', { limit: '200' }, 'en')).toBe('Your team has reached its project limit')
  })

  it('leaves the closing stop to the sentence that wraps it', () => {
    const cloud = ['cloud.storage_quota', 'cloud.file_too_large', 'cloud.export_quota', 'cloud.transfer_limit', 'cloud.project_limit',
      'cloud.package_invalid', 'cloud.package_too_new', 'cloud.package_too_large', 'cloud.data_expired',
      'cloud.parts_missing', 'cloud.part_size', 'cloud.hash_mismatch', 'cloud.media_invalid']
    for (const locale of ['en', 'zh-CN'] as const) for (const reason of cloud) expect(text(reason, {}, locale)).not.toMatch(/[。.]$/)
  })
})

describe('cloud MCP export reasons (C019 C3b)', () => {
  const text = (reason: string, params: Params, locale: 'en' | 'zh-CN') => reasons[locale][reason as keyof typeof reasons['en']](params)
  // ui-kit may not depend on protocol, so the reason table is read from its source
  const exportReasons = () => {
    const file = join(root, 'packages/protocol/src/cloud-mcp.ts')
    const source = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true)
    const keys: string[] = []
    const visit = (node: ts.Node) => {
      if (ts.isVariableDeclaration(node) && node.name.getText(source) === 'MCP_EXPORT_REASONS') {
        let value: ts.Node | undefined = node.initializer
        while (value && !ts.isObjectLiteralExpression(value)) value = ts.isSatisfiesExpression(value) || ts.isAsExpression(value) ? value.expression : undefined
        for (const property of value && ts.isObjectLiteralExpression(value) ? value.properties : []) {
          if (ts.isPropertyAssignment(property) && ts.isStringLiteral(property.name)) keys.push(property.name.text)
        }
      }
      ts.forEachChild(node, visit)
    }
    visit(source)
    return keys
  }

  it('localizes every reason an export tool can answer with', () => {
    const keys = exportReasons()
    expect(keys.length).toBeGreaterThanOrEqual(16)
    for (const reason of keys) {
      for (const locale of ['en', 'zh-CN'] as const) {
        expect(Object.hasOwn(reasons[locale], reason), `${locale} ${reason}`).toBe(true)
        const error = { error: { code: 'conflict', reason, message: 'Developer message' } }
        expect(describeError(error, locale), `${locale} ${reason}`).not.toBe(reasons[locale]['cloud.request_failed']({}))
      }
    }
  })

  it('calls it the Agent in both languages, never by a translated term', () => {
    for (const reason of ['cloud.exports_off', 'cloud.mcp_export_open', 'cloud.mcp_export_daily'] as const) {
      expect(text(reason, {}, 'zh-CN')).toContain('Agent')
      expect(text(reason, { limit: 3 }, 'en')).toContain('Agent')
      for (const locale of ['en', 'zh-CN'] as const) expect(text(reason, { limit: 3 }, locale)).not.toContain('智能体')
    }
  })

  it('names the daily limit only when it is a real figure', () => {
    expect(text('cloud.mcp_export_daily', { limit: 3, retryAfterMs: 1000 }, 'en')).toBe('This Agent grant has used its 3 exports for today. The count resets at midnight UTC')
    expect(text('cloud.mcp_export_daily', { limit: 3 }, 'zh-CN')).toBe('这个 Agent 授权今天的 3 次导出已用完，UTC 零点后重置')
    expect(text('cloud.mcp_export_daily', { limit: 1 }, 'en')).toBe('This Agent grant has used its 1 export for today. The count resets at midnight UTC')
    for (const limit of [undefined, -1, Number.NaN, '3']) {
      const params = limit === undefined ? {} : { limit } as Params
      expect(text('cloud.mcp_export_daily', params, 'en')).toBe('This Agent grant has used today’s exports. The count resets at midnight UTC')
      expect(text('cloud.mcp_export_daily', params, 'zh-CN')).not.toMatch(/NaN|undefined|-1/)
    }
  })

  it('never shows the params an export refusal carries besides its own figures', () => {
    for (const reason of ['cloud.exports_off', 'cloud.request_mismatch', 'cloud.revision_conflict', 'cloud.timeline_empty', 'cloud.mcp_export_open', 'cloud.expired', 'cloud.export_failed', 'cloud.rate_limited'] as const) {
      for (const locale of ['en', 'zh-CN'] as const) {
        const plain = text(reason, {}, locale)
        expect(text(reason, { exportId: 'c'.repeat(64), detail: 'ffmpeg: /tmp/x', url: 'https://x.invalid' }, locale)).toBe(plain)
        expect(plain).not.toMatch(/[。.]$/)
      }
    }
  })
})

it('describes out-of-range inspection times without export instructions', () => {
  const error = { code: 'invalid_params', data: { reason: 'timeline.range_outside' } }
  expect(describeError(error, 'en')).toBe('That time or range is outside the timeline')
  expect(describeError(error, 'zh-CN')).toBe('时间点或范围超出了剪辑时长')
})
