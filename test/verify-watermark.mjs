/**
 * verify-watermark.mjs — 用带 token meter / pruner / compaction 的 mock 宿主验证水位线。
 *
 * 离线验证的重点：
 *   - 档位判定单调、边界不抖
 *   - 确定性截断先于委托发生，截完重新取数
 *   - meter 抛错时降级一次、不刷日志、不抛到宿主
 *   - 委托只在允许的模式与档位发生，trigger 取值合法
 *   - 压缩换过 surface 之后，锚点去重记账被清掉（否则锚点被遮蔽后不再补注）
 *
 * 用法：bun test/verify-watermark.mjs（或 node）
 */

import plugin from '../lib/index.js'
import * as watermark from '../lib/watermark.js'
import { buildExtractiveCheckpoint, messagesToText, ELISION_MARKER } from '../lib/extractive.js'

/**
 * 统一测试配置：关掉 tokenizer（不下载、走 meter 路径），窗口固定 100000。
 * @param {object} h mock 宿主
 * @param {object} cfg 测试覆盖项
 */
const applyPlugin = (h, cfg = {}) =>
  plugin.apply(h.ctx, {
    tokenizer: { enabled: false },
    watermark: { windowTokens: 100000 },
    ...cfg,
    tokenizer: { enabled: false, ...(cfg.tokenizer ?? {}) },
    watermark: { windowTokens: 100000, ...(cfg.watermark ?? {}) },
  })

let pass = 0
let fail = 0
const failures = []
const ok = (name, cond, detail = '') => {
  if (cond) {
    pass += 1
    console.log(`  ✔ ${name}`)
  } else {
    fail += 1
    failures.push(`${name}${detail ? ` — ${detail}` : ''}`)
    console.log(`  ✘ ${name}${detail ? ` — ${detail}` : ''}`)
  }
}
const section = (t) => console.log(`\n── ${t} ──`)

// ═══════════════════════════════════════════════
section('A. 档位判定（纯逻辑）')

{
  const { cfg } = watermark.resolveWatermark({ pruneRatio: 0.6, compactRatio: 0.8, emergencyRatio: 0.95 })
  ok('低于最低档 → hold', watermark.decide({ ratio: 0.1, cfg }) === 'hold')
  ok('等于截断线 → prune（含等于，避免边界抖动）', watermark.decide({ ratio: 0.6, cfg }) === 'prune')
  ok('过截断线 → prune', watermark.decide({ ratio: 0.7, cfg }) === 'prune')
  ok('等于委托线 → delegate', watermark.decide({ ratio: 0.8, cfg }) === 'delegate')
  ok('过紧急线 → emergency', watermark.decide({ ratio: 0.99, cfg }) === 'emergency')
  ok('比例不是数 → hold 而不是抛', watermark.decide({ ratio: Number.NaN, cfg }) === 'hold')
  ok('总开关关掉 → hold', watermark.decide({ ratio: 0.99, cfg: { ...cfg, enabled: false } }) === 'hold')
}

{
  // 档位必须单调：写反了要被夹住，而不是让某一档永远够不着
  const { cfg, coerce } = watermark.resolveWatermark({
    pruneRatio: 0.9,
    compactRatio: 0.5,
    emergencyRatio: 0.3,
  })
  ok('非单调配置被收敛', coerce.length >= 2, JSON.stringify(coerce))
  ok('收敛后 prune ≤ compact ≤ emergency', cfg.pruneRatio <= cfg.compactRatio && cfg.compactRatio <= cfg.emergencyRatio)
}

{
  const { cfg } = watermark.resolveWatermark({}, { hardLimitRatio: 0.91, emergencyRatio: 0.97 })
  ok('缺省时退回旧键 hardLimitRatio', cfg.compactRatio === 0.91, String(cfg.compactRatio))
  ok('缺省时退回旧键 emergencyRatio', cfg.emergencyRatio === 0.97, String(cfg.emergencyRatio))
}

{
  const { cfg } = watermark.resolveWatermark({})
  ok('默认不允许模式 2 委托摘要压缩', watermark.mayDelegate({ rung: 'delegate', mode: 2, cfg }) === false)
  ok('默认允许模式 1 委托', watermark.mayDelegate({ rung: 'delegate', mode: 1, cfg }) === true)
  ok('hold 档永不委托', watermark.mayDelegate({ rung: 'hold', mode: 1, cfg }) === false)
  ok('trigger 取值只有两种', ['pressure', 'context-overflow'].includes(watermark.triggerFor('delegate')) && watermark.triggerFor('emergency') === 'context-overflow')
  ok('收益低于下限判为不可接受', watermark.gainAcceptable(0.001, cfg) === false && watermark.gainAcceptable(0.5, cfg) === true)
}

// ═══════════════════════════════════════════════
section('B. 提取式检查点（纯逻辑）')

{
  const body = `HEAD${'x'.repeat(5000)}TAIL`
  const blocks = buildExtractiveCheckpoint({ text: body, headChars: 100, tailChars: 50, tokens: 1400 })
  const text = blocks[0].text
  ok('返回一个 text 块', blocks.length === 1 && blocks[0].type === 'text')
  ok('头尾都来自原文', text.startsWith('HEAD') && text.endsWith('TAIL'))
  ok('中段换成省略标记', text.includes(ELISION_MARKER))
  ok('长度显著小于原文', text.length < body.length / 10, `${text.length} vs ${body.length}`)
  ok('没有生成任何新句子（标记之外全是原文切片）', !/[。！？]/.test(text.replace(ELISION_MARKER, '')))
}

{
  // 区间本来就短：不能截，否则「压缩」比原文还长，宿主的收缩校验会判失败
  const short = 'short body'
  const blocks = buildExtractiveCheckpoint({ text: short, headChars: 1000, tailChars: 1000, tokens: 3 })
  ok('短区间原样返回，不加标记', blocks[0].text === short)
}

{
  const text = messagesToText([
    { role: 'user', content: [{ type: 'text', text: '干这个' }] },
    { role: 'assistant', content: [{ type: 'text', text: '好' }, { type: 'image' }] },
  ])
  ok('消息转文字带角色', text.includes('## user') && text.includes('## assistant'))
  ok('非文字块给占位而不是丢掉', text.includes('[image]'), text)
}

// ═══════════════════════════════════════════════
section('C. 水位线在宿主上的行为')

/** 造一个带 meter / pruner / compaction 的 mock 宿主。 */
function makeHost(opts = {}) {
  const listeners = new Map()
  const tools = []
  const calls = { compact: [], prune: [] }
  const injected = []
  const ctx = {
    on(evt, fn) {
      if (!listeners.has(evt)) listeners.set(evt, [])
      listeners.get(evt).push(fn)
    },
    systemPrompt: { section: (s) => (() => {}) && s },
    tools: {
      register(d) {
        tools.push(d)
        return () => {}
      },
    },
  }
  ctx.tokenMeter = {
    measure(session) {
      calls.measureCount = (calls.measureCount ?? 0) + 1
      if (opts.meterThrows) throw new Error('this.adapters.get(...)?.adapter.imageRequestPricing is not a function')
      const used = typeof opts.used === 'function' ? opts.used(calls.measureCount) : (opts.used ?? 100)
      return { totalTokens: used, baseline: opts.baseline ?? { kind: 'usage' } }
    },
  }
  if (opts.withPruner !== false) {
    ctx.toolResultPruner = {
      pruneSession() {
        calls.prune.push(Date.now())
        return { pruned: opts.pruned ?? [{ originalSeq: 1, replacementSeq: 2, charsBefore: 9000, charsAfter: 1000 }], charsRemoved: opts.charsRemoved ?? 8000 }
      },
    }
  }
  if (opts.withCompaction !== false) {
    ctx.compaction = {
      async compactIfNeeded(agent, trigger) {
        calls.compact.push({ fn: 'compactIfNeeded', trigger })
        return null
      },
      compactNow() {
        calls.compact.push({ fn: 'compactNow' })
        return Promise.resolve({ shadowedSeqs: [1, 2], shadowedTokenCount: 1000 })
      },
    }
  }
  const emit = (evt, ...args) => {
    for (const fn of listeners.get(evt) ?? []) fn(...args)
  }
  return { ctx, calls, injected, emit, listeners, tools }
}

/** 调插件注册的工具（ctx_status 之类）。 */
function callTool(h, name, args = {}, exec = {}) {
  const t = h.tools.find((x) => x.name === name)
  if (!t) throw new Error(`未注册工具 ${name}`)
  return Promise.resolve(t.execute(args, exec)).then((r) => r?.text ?? r)
}

/** 造一个会话：窗口固定，事件流里塞够字符让估算路径也有话说。 */
function makeSession(id, window, chars = 4000) {
  return {
    id,
    requestContext: () => ({ contextWindow: window }),
    snapshotEvents: () => [],
    surface: { replaceGeneration: 0, contentGeneration: 0, nodes: [] },
    _chars: chars,
  }
}

async function runPreStep(h, agent) {
  for (const fn of h.listeners.get('agent/pre-step') ?? []) {
    await fn({ agent, messages: [], turn: 1, step: 1, signal: new AbortController().signal }, async () => ({ kind: 'enter', messages: [] }))
  }
}

function seed(h, session, text) {
  h.emit('session/event', session, {
    type: 'user/message', seq: 0, time: 1,
    data: { role: 'user', content: text, source: { kind: 'user' } },
  })
}

{
  // 低位：不动
  const h = makeHost({ used: 100 })
  applyPlugin(h, { mode: 1, dataDir: '/tmp/dsh-wm-1', worldbook: { paths: [] } })
  const session = makeSession('w1', 100000)
  seed(h, session, '任务')
  await runPreStep(h, { session, inject: () => true })
  ok('用量很低时：不截断、不压缩', h.calls.prune.length === 0 && h.calls.compact.length === 0)
}

{
  // 中位：先确定性截断，截完掉到委托线以下 → 不调模型
  const h = makeHost({ used: (n) => (n === 1 ? 75000 : 20000) })
  applyPlugin(h, { mode: 1, dataDir: '/tmp/dsh-wm-2', worldbook: { paths: [] } })
  const session = makeSession('w2', 100000)
  seed(h, session, '任务')
  await runPreStep(h, { session, inject: () => true })
  ok('过截断线 → 调用了确定性截断', h.calls.prune.length === 1, JSON.stringify(h.calls.prune.length))
  ok('截断后重新取数（本步量了两次）', h.calls.measureCount === 2, String(h.calls.measureCount))
  ok('截断已把用量压到委托线以下 → 不委托压缩', h.calls.compact.length === 0, JSON.stringify(h.calls.compact))
}

{
  // 硬水位线：pre-step 停任务，空闲后才压缩
  const h = makeHost({ used: 99000 })
  applyPlugin(h, { mode: 1, dataDir: '/tmp/dsh-wm-3', worldbook: { paths: [] } })
  const session = makeSession('w3', 100000)
  seed(h, session, '任务')
  const agent = { session, status: 'idle', inject: () => true }
  await runPreStep(h, agent)
  ok('越过硬水位线 → 本步不调模型压缩', h.calls.compact.length === 0, JSON.stringify(h.calls.compact))
  h.emit('agent/status', { agent, status: 'idle' })
  await new Promise((resolve) => setTimeout(resolve, 20))
  ok(
    'agent 空闲后压缩一次（compactNow）',
    h.calls.compact.length === 1 && h.calls.compact[0]?.fn === 'compactNow',
    JSON.stringify(h.calls.compact),
  )
}

{
  // 模式 2 默认不调摘要压缩：只做确定性截断 + 停任务
  const h = makeHost({ used: 96000 })
  applyPlugin(h, { mode: 2, dataDir: '/tmp/dsh-wm-4', worldbook: { paths: [] } })
  const session = makeSession('w4', 100000)
  seed(h, session, '任务')
  const agent = { session, status: 'idle', inject: () => true }
  await runPreStep(h, agent)
  h.emit('agent/status', { agent, status: 'idle' })
  await new Promise((resolve) => setTimeout(resolve, 20))
  ok(
    '模式 2 越过硬水位线也只截断，不调摘要压缩',
    h.calls.prune.length === 1 && h.calls.compact.length === 0,
    JSON.stringify(h.calls),
  )
}

{
  // 模式 2 显式打开 delegateInMode2 → 才调摘要压缩
  const h = makeHost({ used: 96000 })
  applyPlugin(h, {
    mode: 2, dataDir: '/tmp/dsh-wm-5', worldbook: { paths: [] },
    watermark: { delegateInMode2: true },
  })
  const session = makeSession('w5', 100000)
  seed(h, session, '任务')
  const agent = { session, status: 'idle', inject: () => true }
  await runPreStep(h, agent)
  h.emit('agent/status', { agent, status: 'idle' })
  await new Promise((resolve) => setTimeout(resolve, 20))
  ok('显式允许后模式 2 才调 compactNow', h.calls.compact.length === 1, JSON.stringify(h.calls.compact))
}

{
  // meter 抛错：降级一次，不抛到宿主，状态里说明
  const h = makeHost({ meterThrows: true, used: 100 })
  applyPlugin(h, { mode: 1, dataDir: '/tmp/dsh-wm-6', worldbook: { paths: [] } })
  const session = makeSession('w6', 1000)
  seed(h, session, '任务'.repeat(200))
  let threw = null
  try {
    await runPreStep(h, { session, inject: () => true })
    await runPreStep(h, { session, inject: () => true })
  } catch (err) {
    threw = err
  }
  ok('meter 抛错不冒泡到宿主', threw === null, threw?.message)
  ok('meter 只试一次，失败后不再每步重试', h.calls.measureCount === 1, String(h.calls.measureCount))
  const status = await callTool(h, 'ctx_status', {}, { agent: { session } })
  ok('状态里写明已改用字符估算', status.includes('token meter 调用失败'), status.split('\n').filter((l) => l.includes('meter')).slice(0, 2).join(' | '))
}

{
  // 宿主不报窗口 → 水位线不生效，且如实标注
  const h = makeHost({ used: 999999 })
  applyPlugin(h, {
    mode: 1, dataDir: '/tmp/dsh-wm-7', worldbook: { paths: [] },
    watermark: { windowTokens: 0 },
  })
  const session = { id: 'w7', snapshotEvents: () => [] }
  seed(h, session, '任务')
  await runPreStep(h, { session, inject: () => true })
  ok('没有窗口时不截断也不压缩（不猜）', h.calls.prune.length === 0 && h.calls.compact.length === 0)
  const status = await callTool(h, 'ctx_status', {}, { agent: { session } })
  ok('状态里写明宿主未报窗口', status.includes('宿主未报窗口'), status.split('\n').filter((l) => l.includes('水位线')).join(' | '))
}

{
  // 收益不达标：只记告警
  const h = makeHost({ used: 75000, charsRemoved: 10 })
  applyPlugin(h, { mode: 1, dataDir: '/tmp/dsh-wm-8', worldbook: { paths: [] } })
  const session = makeSession('w8', 100000)
  seed(h, session, '任务')
  await runPreStep(h, { session, inject: () => true })
  const status = await callTool(h, 'ctx_status', {}, { agent: { session } })
  ok('无效截断被记为告警', status.includes('minGainRatio'), status.split('\n').filter((l) => l.includes('minGainRatio')).join(' | '))
}

// ═══════════════════════════════════════════════
section('D. 压缩换过 surface 之后，锚点要重新注入')

{
  const h = makeHost({ used: 100 })
  applyPlugin(h, { mode: 2, dataDir: '/tmp/dsh-wm-9', worldbook: { paths: [] } })
  const session = makeSession('w9', 100000)
  const agent = { session, inject: (m) => { h.injected.push(m); return true } }
  h.emit('session/event', session, {
    type: 'user/message', seq: 0, time: 1,
    data: { role: 'user', content: '按规范输出代码', source: { kind: 'user' } },
  })

  await runPreStep(h, agent)
  const first = h.injected.filter((m) => String(m.content).includes('历史已结清')).length
  ok('第一次 pre-step 注入锚点', first === 1, String(first))

  await runPreStep(h, agent)
  ok('同一 surface 内不重复注入', h.injected.filter((m) => String(m.content).includes('历史已结清')).length === 1)

  // 宿主压缩落地：surface 被替换过，锚点也一起被遮蔽了
  h.emit('session/event', session, { type: 'compaction/start', seq: 10, time: 2, data: { turn: 1 } })
  h.emit('session/event', session, { type: 'compaction/end', seq: 11, time: 3, data: { turn: 1 } })
  await runPreStep(h, agent)
  ok(
    '压缩之后锚点被重新注入（事件流是 append-only，扫事件判不出来）',
    h.injected.filter((m) => String(m.content).includes('历史已结清')).length === 2,
    String(h.injected.length),
  )
}

{
  // 宿主给 replaceGeneration 时，靠代数换代也能识别
  const h = makeHost({ used: 100 })
  applyPlugin(h, { mode: 2, dataDir: '/tmp/dsh-wm-10', worldbook: { paths: [] } })
  const session = makeSession('w10', 100000)
  const agent = { session, inject: () => true }
  h.emit('session/event', session, {
    type: 'user/message', seq: 0, time: 1,
    data: { role: 'user', content: '按规范输出代码', source: { kind: 'user' } },
  })
  await runPreStep(h, agent)
  const status1 = await callTool(h, 'ctx_status', {}, { agent })
  const resets1 = Number(status1.match(/surface 重置 (\d+) 次/)?.[1] ?? -1)
  session.surface.replaceGeneration = 3
  await runPreStep(h, agent)
  const status2 = await callTool(h, 'ctx_status', {}, { agent })
  const resets2 = Number(status2.match(/surface 重置 (\d+) 次/)?.[1] ?? -1)
  ok('replaceGeneration 换代被识别为一次 surface 重置', resets2 === resets1 + 1, `${resets1} → ${resets2}`)
}

// ═══════════════════════════════════════════════
section('E. 状态输出（朋友在手机上能看到什么）')

{
  const h = makeHost({ used: 100 })
  applyPlugin(h, {
    mode: 1, dataDir: '/tmp/dsh-wm-11', worldbook: { paths: [] },
    watermark: { pruneRatio: 0.5, softRatio: 0.65, hardRatio: 0.9 },
  })
  const session = makeSession('w11', 100000)
  const status = await callTool(h, 'ctx_status', {}, { agent: { session } })
  ok(
    '状态里打印水位线档位',
    status.includes('65.0%') && status.includes('90.0%'),
    status.split('\n').filter((l) => l.includes('%')).join(' | '),
  )
  ok('状态里写明 tokenizer 状态', status.includes('tokenizer：'), '')
  ok('状态里写明模式 2 是否参与', status.includes('模式 2 参与水位线'), '')
  ok('状态里报告压缩后端', status.includes('压缩后端'), '')
}



// ═══════════════════════════════════════════════
// F. 真类冒烟（可选）：用真的宿主包验证「接管压缩后端」这条路
//
// 需要一份装了宿主包的目录：DSH_PKGS=/path/to/host bun test/verify-watermark.mjs
// 目录里应有 node_modules/@deepseek-ai/{cordis,dsh-compaction-basic,...}（版本 0.2.1-rc.2）。
// 没设就跳过，并把「跳过」写出来，而不是假装通过。
section('F. 真类冒烟（需要 DSH_PKGS）')

const PKGS = String(process.env.DSH_PKGS ?? '').trim()
if (!PKGS) {
  console.log('  · 跳过：未设置 DSH_PKGS（离线 mock 覆盖不到真类，这里如实标注）')
} else {
  const { pathToFileURL } = await import('node:url')
  const imp = (p) => import(pathToFileURL(`${PKGS}/node_modules/${p}`).href)
  const { Context } = await imp('@deepseek-ai/cordis/lib/index.js')
  const baseMod = await imp('@deepseek-ai/dsh-compaction-basic/lib/index.js')
  const Base = baseMod.BasicCompactionEngine ?? baseMod.default
  const { installExtractiveBackend } = await import('../lib/extractive.js')

  ok('宿主导出的基类可继承', typeof Base === 'function', typeof Base)

  const occupied = new Context()
  const hostEngine = new Base(occupied, { auto: false })
  const refused = await installExtractiveBackend({
    ctx: occupied,
    config: { mode2: { truncateHead: 100, truncateTail: 100 }, metrics: { charsPerToken: 3.5 }, backend: {} },
    log: () => {},
    loadBase: async () => Base,
  })
  ok('ctx.compaction 被占用时不抢', refused.installed === false, refused.reason)
  ok('占用判据用的是 ctx.get，不是实例比较', occupied.get('compaction')?.constructor?.name === 'BasicCompactionEngine')

  const free = new Context()
  const res = await installExtractiveBackend({
    ctx: free,
    config: { mode2: { truncateHead: 200, truncateTail: 100 }, metrics: { charsPerToken: 3.5 }, backend: {} },
    log: () => {},
    loadBase: async () => Base,
  })
  ok('空位时接管成功', res.installed === true, res.reason)
  ok('接管后 ctx.compaction 有实现', free.get('compaction') !== undefined && free.get('compaction') !== null)

  const region = `HEAD${'y'.repeat(20000)}TAIL`
  const out = await res.engine.summarize(
    { messages: [{ role: 'user', content: [{ type: 'text', text: region }] }] },
    { session: { id: 's' }, options: {} },
  )
  ok('真基类接受我们的返回形状', Array.isArray(out.summary) && out.summary[0]?.type === 'text', JSON.stringify(out).slice(0, 120))
  ok('没有声称走过模型（无 llmStreamCall 标记）', out.llmStreamCall === undefined)
  ok('provider/model 如实留空，不冒充一次调用', out.provider === '' && out.model === '')
  ok('检查点比被遮蔽的区间小（宿主会做收缩校验）', out.summary[0].text.length < region.length / 10, `${out.summary[0].text.length} vs ${region.length}`)
  ok('头尾仍是原文切片', out.summary[0].text.includes('HEAD') && out.summary[0].text.endsWith('TAIL'))

  // 兼容区间：用宿主同一份 semver 验，避免自己另写一套判断而走偏
  const { readFileSync } = await import('node:fs')
  const { fileURLToPath } = await import('node:url')
  const path = await import('node:path')
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
  const manifest = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'))
  const range = manifest.engines?.dsh ?? ''
  ok('package.json 声明了 engines.dsh', range.length > 0, JSON.stringify(manifest.engines))
  let satisfies = null
  try {
    const semver = await imp('semver/index.js')
    satisfies = semver.satisfies ?? semver.default?.satisfies
  } catch (err) {
    console.log(`  · 宿主树里没有 semver，跳过区间核对：${err?.message ?? err}`)
  }
  if (typeof satisfies === 'function') {
    const mustPass = ['0.1.5-rc.1', '0.2.0-rc.2', '0.2.1-rc.2', '0.2.1-rc.4', '0.2.1-rc.5', '0.2.2-alpha.3', '0.2.2-rc.1']
    const mustFail = ['0.1.4', '0.3.0']
    const bad = mustPass.filter((v) => !satisfies(v, range))
    const leak = mustFail.filter((v) => satisfies(v, range))
    ok(`engines.dsh 放行应放行的版本（${mustPass.length} 个）`, bad.length === 0, bad.join(','))
    ok('engines.dsh 挡住应挡住的版本', leak.length === 0, leak.join(','))
  }
}

console.log('\n══════════════════════════════════════')
console.log(`通过 ${pass} / 失败 ${fail}`)
if (failures.length) {
  console.log('\n失败清单：')
  for (const f of failures) console.log(`  ✘ ${f}`)
}
process.exit(fail === 0 ? 0 : 1)
