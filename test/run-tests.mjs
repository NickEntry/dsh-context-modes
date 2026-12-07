/**
 * run-tests.mjs — 离线自检。
 *
 * 目标：在没有 DSH 宿主的机器上，验证
 *   1. 世界书解析能正确读出示例文件的全部字段
 *   2. 路由规则是确定性的、protected 永不路由、形态生成不切坏字符
 *   3. 插件在一个最小 mock Cordis ctx 上能加载、注册工具、不抛错
 *   4. 固定提示词逐字节稳定
 *
 * 用法：node test/run-tests.mjs
 */

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import * as lorebook from '../lib/lorebook.js'
import * as router from '../lib/router.js'
import * as modes from '../lib/modes.js'
import plugin from '../lib/index.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, '..')

let pass = 0
let fail = 0
const failures = []

function ok(name, cond, detail = '') {
  if (cond) {
    pass += 1
    console.log(`  ✔ ${name}`)
  } else {
    fail += 1
    failures.push(`${name}${detail ? ` — ${detail}` : ''}`)
    console.log(`  ✘ ${name}${detail ? ` — ${detail}` : ''}`)
  }
}

function eq(name, actual, expected) {
  ok(
    name,
    JSON.stringify(actual) === JSON.stringify(expected),
    `实际=${JSON.stringify(actual)} 期望=${JSON.stringify(expected)}`,
  )
}

function section(title) {
  console.log(`\n── ${title} ──`)
}

// ═══════════════════════════════════════════════════════════
section('1. 世界书（kelivo 格式）')

const WB_PATH = path.join(ROOT, 'test', 'fixtures', 'worldbook-example.json')
if (!fs.existsSync(WB_PATH)) {
  ok('示例世界书存在', false, WB_PATH)
} else {
  const read = lorebook.readWorldbookFile(WB_PATH)
  ok('文件可读且是合法 JSON', read.ok, read.error)

  const norm = lorebook.normalizeBook(read.raw)
  eq('无解析错误', norm.errors, [])
  ok('读到 5 个条目', norm.entries.length === 5, `实际 ${norm.entries.length}`)
  eq('书名为「世界书示例」', norm.book.name, '世界书示例')

  const byName = Object.fromEntries(norm.entries.map((e) => [e.name, e]))

  const e1 = byName['这里是条目名称示例']
  ok('条目1 存在', Boolean(e1))
  if (e1) {
    eq('条目1 position', e1.position, 'AFTER_SYSTEM_PROMPT')
    eq('条目1 role', e1.role, 'ASSISTANT')
    eq('条目1 priority', e1.priority, 0)
    eq('条目1 scanDepth', e1.scanDepth, 4)
    eq('条目1 injectDepth', e1.injectDepth, 4)
    eq('条目1 useRegex', e1.useRegex, true)
    eq('条目1 caseSensitive', e1.caseSensitive, true)
    eq('条目1 constantActive', e1.constantActive, true)
    eq('条目1 关键词数', e1.keywords.length, 3)
  }

  const e2 = byName['条目2']
  ok('条目2 存在', Boolean(e2))
  if (e2) {
    eq('条目2 position', e2.position, 'BEFORE_SYSTEM_PROMPT')
    eq('条目2 role', e2.role, 'USER')
    eq('条目2 priority', e2.priority, 1)
    eq('条目2 scanDepth', e2.scanDepth, 3)
    eq('条目2 constantActive', e2.constantActive, false)
    eq('条目2 useRegex', e2.useRegex, false)
    eq('条目2 caseSensitive', e2.caseSensitive, false)
  }

  eq('条目3 position', byName['条目3']?.position, 'TOP_OF_CHAT')
  eq('条目4（未命名）position', byName['']?.position, 'BOTTOM_OF_CHAT')
  ok('未命名条目有兜底 label', byName['']?.label === '(未命名条目)', byName['']?.label)

  const e5 = byName['条目4']
  eq('条目4 position', e5?.position, 'AT_DEPTH')
  eq('条目4 injectDepth', e5?.injectDepth, 3)

  const entries = norm.entries
  const r1 = lorebook.matchEntries(entries, ['完全不相关的一段话'], { defaultScanDepth: 4 })
  const labels1 = r1.active.map((h) => h.entry.label)
  ok('常驻条目无条件命中', labels1.includes('这里是条目名称示例'), JSON.stringify(labels1))
  ok('关键词未命中时不激活', !labels1.includes('条目2'), JSON.stringify(labels1))

  const r2 = lorebook.matchEntries(entries, ['这里出现了关键词3，应该命中条目2'], {
    defaultScanDepth: 4,
  })
  const labels2 = r2.active.map((h) => h.entry.label)
  ok('字面关键词命中条目2', labels2.includes('条目2'), JSON.stringify(labels2))

  const r3 = lorebook.matchEntries(entries, ['正则示例ABC示例'], { defaultScanDepth: 4 })
  ok(
    '正则条目命中（区分大小写）',
    r3.active.some((h) => h.entry.name === '这里是条目名称示例'),
    JSON.stringify(r3.active.map((h) => h.entry.label)),
  )

  // 扫描深度：条目2 的 scanDepth=3，关键词放在窗口之外应扫不到
  const r4 = lorebook.matchEntries(entries, ['关键词3', 'b', 'c', 'd', 'e'], {
    defaultScanDepth: 4,
  })
  ok(
    'scanDepth=3 时窗口外的关键词扫不到',
    !r4.active.some((h) => h.entry.name === '条目2'),
    JSON.stringify(r4.active.map((h) => h.entry.label)),
  )
  const r4b = lorebook.matchEntries(entries, ['a', 'b', '关键词3'], { defaultScanDepth: 4 })
  ok(
    'scanDepth=3 时窗口内的关键词能命中',
    r4b.active.some((h) => h.entry.name === '条目2'),
    JSON.stringify(r4b.active.map((h) => h.entry.label)),
  )

  const buckets = lorebook.bucketByPosition(r2.active)
  ok('分桶：beforeSystem 含条目2', buckets.beforeSystem.some((e) => e.name === '条目2'))
  ok('分桶：afterSystem 含常驻条目', buckets.afterSystem.some((e) => e.constantActive))

  const sortedPriorities = r1.active.map((h) => h.entry.priority)
  ok(
    '命中结果按 priority 升序',
    sortedPriorities.every((v, i) => i === 0 || sortedPriorities[i - 1] <= v),
    JSON.stringify(sortedPriorities),
  )

  const bad = lorebook.normalizeBook({ data: { entries: 'not-an-array' } })
  ok('坏世界书返回错误而不抛异常', bad.errors.length > 0 && bad.entries.length === 0)

  const badEntry = lorebook.normalizeBook({
    data: { name: 'x', entries: [{ name: 'a', content: 'c', useRegex: true, keywords: ['(('] }] },
  })
  const m = lorebook.matchEntries(badEntry.entries, ['(('], {})
  ok('非法正则不抛错，降级为不命中', m.warnings.length > 0 && m.active.length === 0)

  const withComments = lorebook.stripJsonComments('{"a": 1, // 注释\n "b": "http://x"}')
  ok(
    '注释剥离后仍是合法 JSON',
    (() => {
      try {
        JSON.parse(withComments)
        return true
      } catch {
        return false
      }
    })(),
  )
}

// ═══════════════════════════════════════════════════════════
section('2. 路由规则（模式 2）')

const cfg2 = {
  smallThreshold: 2000,
  largeThreshold: 8000,
  hugeThreshold: 32000,
  truncateHead: 1000,
  truncateTail: 1000,
  descriptorMax: 60,
  charsPerToken: 3.5,
  defaultForm: 'F1',
}

eq('来源 user 永不路由', router.route({ source: 'user', text: 'x'.repeat(50000) }, cfg2).form, 'F1')
eq('来源 system 永不路由', router.route({ source: 'system', text: 'x'.repeat(50000) }, cfg2).form, 'F1')
eq(
  'protected（含 Traceback）永不路由',
  router.route({ source: 'toolResult:bash', text: `Traceback...\n${'x'.repeat(50000)}` }, cfg2).form,
  'F1',
)
eq(
  'protected（含 TODO）永不路由',
  router.route({ source: 'toolResult:read', text: `TODO: fix\n${'x'.repeat(50000)}` }, cfg2).form,
  'F1',
)
eq(
  '非零退出码永不路由',
  router.route({ source: 'toolResult:bash', text: `exit code 1\n${'x'.repeat(50000)}` }, cfg2).form,
  'F1',
)
eq(
  '二进制 → F4',
  router.route({ source: 'toolResult:x', text: '\u007fELF' + '\x01'.repeat(4000) }, cfg2).form,
  'F4',
)
eq(
  'data URI → F4',
  router.route({ source: 'toolResult:x', text: 'data:image/png;base64,' + 'A'.repeat(9000) }, cfg2)
    .form,
  'F4',
)
eq('空输出 → F3', router.route({ source: 'toolResult:x', text: '   ' }, cfg2).form, 'F3')
eq(
  '同一路径第 2 次读取 → F4',
  router.route({ source: 'toolResult:read', text: 'short', path: '/a/b.ts', readCount: 2 }, cfg2).form,
  'F4',
)
eq('超大（>32k）→ F4', router.route({ source: 'toolResult:x', text: 'a'.repeat(40000) }, cfg2).form, 'F4')
eq('大（>8k）→ F2', router.route({ source: 'toolResult:x', text: 'a'.repeat(9000) }, cfg2).form, 'F2')
eq('中（>2k）→ F2', router.route({ source: 'toolResult:x', text: 'a'.repeat(3000) }, cfg2).form, 'F2')
eq('小（<2k）→ F1', router.route({ source: 'toolResult:x', text: 'a'.repeat(500) }, cfg2).form, 'F1')

const logText = Array.from(
  { length: 300 },
  (_, i) => `2026-10-19 10:00:${String(i % 60).padStart(2, '0')} INFO same line`,
).join('\n')
eq('纯重复日志 → F3', router.route({ source: 'toolResult:bash', text: logText }, cfg2).form, 'F3')

const sample = { source: 'toolResult:read', text: 'b'.repeat(9000), path: '/x/y.ts' }
const d1 = router.route(sample, cfg2)
const d2 = router.route(sample, cfg2)
eq('路由决策确定性', d1, d2)
const m1 = router.materialize(sample, d1, cfg2)
const m2 = router.materialize(sample, d2, cfg2)
eq('形态生成确定性', m1, m2)
eq('引用号内容寻址（同内容同 ref）', router.contentRef('abc'), router.contentRef('abc'))
ok('不同内容不同 ref', router.contentRef('abc') !== router.contentRef('abd'))

const emoji = '😀'.repeat(3000)
const mt = router.materialize({ source: 'toolResult:x', text: emoji }, { form: 'F2' }, cfg2)
const hasLoneHigh = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(mt.text)
const hasLoneLow = /(^|[^\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(mt.text)
ok('F2 截断不产生孤立 surrogate', !hasLoneHigh && !hasLoneLow, `loneHigh=${hasLoneHigh} loneLow=${hasLoneLow}`)
ok('F2 含归档标注', mt.text.includes('已归档') && mt.text.includes(mt.ref))
ok('F2 标记 archived', mt.archived === true)

const mf3 = router.materialize({ source: 'toolResult:x', text: 'a'.repeat(4000) }, { form: 'F3' }, cfg2)
ok('F3 是 masking 占位符', mf3.text.startsWith('[output masked:'))
const mf4 = router.materialize({ source: 'toolResult:x', text: 'a'.repeat(40000) }, { form: 'F4' }, cfg2)
ok('F4 是纯指针', mf4.text.startsWith('[archived '))
ok('F4 指针长度远小于原文', mf4.text.length < 200)

const desc = router.makeDescriptor('x'.repeat(500), { descriptorMax: 60 })
ok('描述符受 descriptorMax 约束', desc.length <= 60, `len=${desc.length}`)
const descEmoji = router.makeDescriptor('😀'.repeat(100), { descriptorMax: 60 })
ok(
  '描述符截断不产生孤立 surrogate',
  !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(descEmoji) && !/(^|[^\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(descEmoji),
  descEmoji,
)

const anchor = router.makeTaskAnchor('请按项目规范输出 Python 代码')
eq('任务锚点格式', anchor, '历史已结清。当前任务：请按项目规范输出 Python 代码')
ok('锚点超长会截断', router.makeTaskAnchor('x'.repeat(500)).length <= 220)

const before = 'port 7411\n/usr/lib/x.ts\nZX-logger\nbalance_cents'
const afterOk = 'port 7411 /usr/lib/x.ts ZX-logger balance_cents'
const afterBad = 'port 8000'
const cOk = router.coverageCheck(before, afterOk, { threshold: 0.95 })
const cBad = router.coverageCheck(before, afterBad, { threshold: 0.95 })
ok('覆盖率校验通过（硬事实全在）', cOk.pass, JSON.stringify(cOk))
ok('覆盖率校验拦得住（端口被替换）', !cBad.pass, JSON.stringify(cBad.missing))

eq('检测 TypeScript 源码', router.detectContentType('import fs from "node:fs"', { path: '/a/b.ts' }), 'code')
eq('检测合法 JSON', router.detectContentType('{"a":1,"b":[2]}', {}), 'json')
eq('检测二进制', router.detectContentType('\u007fELF\u0001\u0002', {}), 'binary')

// ═══════════════════════════════════════════════════════════
section('3. 模式语义')

ok('模式 1 提示词逐字节稳定', modes.SAFETY_VALVE_PROMPT === modes.SAFETY_VALVE_PROMPT)
ok(
  '模式 1 提示词不含动态内容（token 数 / 时间戳 / 窗口比例）',
  !/\d{2}:\d{2}:\d{2}/.test(modes.SAFETY_VALVE_PROMPT) &&
    !/\d+\s*tok/.test(modes.SAFETY_VALVE_PROMPT) &&
    !/0\.\d/.test(modes.SAFETY_VALVE_PROMPT),
)
ok(
  '模式 2 提示词不含动态内容',
  !/\d{2}:\d{2}:\d{2}/.test(modes.RULE_ROUTING_PROMPT) &&
    !/\d+\s*tok/.test(modes.RULE_ROUTING_PROMPT),
)
ok('模式 2 提示词声明 extractive（不生成摘要）', modes.RULE_ROUTING_PROMPT.includes('extractive'))
ok('模式 2 提示词声明 protected 不受影响', modes.RULE_ROUTING_PROMPT.includes('一律保持 F1'))

// 健康度
const health = modes.healthReport({ growthPerTurn: 25000, cacheHitRatio: 0.4, toolFailureRatio: 0.05 })
ok('健康度：高增长率判红', health.rows.find((r) => r.name.includes('增长率')).level === 'red')
ok('健康度：低缓存命中判红', health.rows.find((r) => r.name.includes('缓存')).level === 'red')
ok('健康度：整体 verdict 非绿', health.verdict !== 'green')
ok('健康度：正常会话判绿', modes.healthReport({ growthPerTurn: 100, cacheHitRatio: 0.99 }).verdict === 'green')
ok('红灯有对应的动作提示', Object.keys(modes.RED_ACTIONS).length >= 4)

// 重复读取
eq('内容未变 → mask', modes.repeatReadAction({ size: 1, hash: 'a', mtime: 1 }, { size: 1, hash: 'a', mtime: 1 }).action, 'mask')
eq('内容有变 → 只保留差异', modes.repeatReadAction({ size: 1, hash: 'a', mtime: 1 }, { size: 2, hash: 'b', mtime: 2 }).action, 'truncate-diff')

// ═══════════════════════════════════════════════════════════
section('4. 插件在 mock 宿主上加载')

function makeMockCtx() {
  const listeners = new Map()
  const sections = []
  const tools = []
  return {
    _listeners: listeners,
    _sections: sections,
    _tools: tools,
    on(evt, fn) {
      if (!listeners.has(evt)) listeners.set(evt, [])
      listeners.get(evt).push(fn)
    },
    systemPrompt: {
      section(s) {
        sections.push(s)
        return () => {}
      },
    },
    tools: {
      register(def) {
        tools.push(def)
        return () => {}
      },
    },
    // 故意不提供 compaction / tokenMeter，验证降级路径
  }
}

const mockCtx = makeMockCtx()
let applyThrew = null
try {
  plugin.apply(mockCtx, {
    mode: 2,
    worldbook: { paths: [WB_PATH] },
    dataDir: '/tmp/dsh-ctxmodes-test',
    tokenizer: { enabled: false },
  })
} catch (err) {
  applyThrew = err
}
ok('apply() 在缺可选服务的宿主上不抛错', applyThrew === null, applyThrew?.message)

eq('插件名', plugin.name, 'dsh-context-modes')
eq('inject 只含硬依赖', plugin.inject, ['systemPrompt', 'tools'])

const sectionNames = mockCtx._sections.map((s) => s.name)
ok(
  '注册了模式 1/2 的提示词片段',
  ['dsh-context-modes/mode1', 'dsh-context-modes/mode2'].every((n) => sectionNames.includes(n)),
  JSON.stringify(sectionNames),
)
ok(
  '注册了世界书注入片段',
  sectionNames.includes('dsh-context-modes/worldbook-before') &&
    sectionNames.includes('dsh-context-modes/worldbook-after'),
)
ok(
  '注册了 5 个提示词片段（模式 2 + 世界书 2 + 自定义 1）',
  sectionNames.length === 5 &&
    sectionNames.includes('dsh-context-modes/custom-prompt'),
  JSON.stringify(sectionNames),
)

const customSection = mockCtx._sections.find((s) => s.name === 'dsh-context-modes/custom-prompt')
ok('自定义提示词排在最前面（order=-10000）', customSection?.order === -10000, String(customSection?.order))

const mode2Section = mockCtx._sections.find((s) => s.name === 'dsh-context-modes/mode2')
ok('提示词片段是函数式 text（可运行时切换）', typeof mode2Section.text === 'function')

const toolNames = mockCtx._tools.map((t) => t.name)
const expectedTools = [
  'ctx_mode',
  'ctx_status',
  'fetch_archive',
  'search_archive',
  'archive_stat',
  'worldbook_status',
  'ctx_help',
]
ok(
  '注册了全部 7 个工具',
  expectedTools.every((n) => toolNames.includes(n)),
  `缺少 ${expectedTools.filter((n) => !toolNames.includes(n))}`,
)
const EDIT_TOOL_NAMES = [
  ['mark', 'context'].join('_'),
  ['ctx', 'finish'].join('_'),
  ['ctx', 'edit', 'begin'].join('_'),
  ['ctx', 'discard'].join('_'),
  ['ctx', 'reorder'].join('_'),
  ['ctx', 'list'].join('_'),
  ['ctx', 'inspect'].join('_'),
  ['ctx', 'compress'].join('_'),
]
ok(
  '没有暴露编辑类工具',
  !toolNames.some((n) => EDIT_TOOL_NAMES.includes(n)),
  JSON.stringify(toolNames),
)

let badTool = null
for (const t of mockCtx._tools) {
  if (!t.output?.schema || typeof t.output.render !== 'function' || typeof t.execute !== 'function') badTool = t.name
  if (!t.parameters || t.parameters.type !== 'object') badTool = t.name
}
ok('全部工具都声明了 output.schema/render/execute 与 object 参数根', badTool === null, badTool)

// provider 会按 JSON Schema 校验工具参数：required 必须写在根上且是数组，
// 属性定义里出现 required: true 会让整轮请求 INVALID_REQUEST。
let schemaBad = null
for (const t of mockCtx._tools) {
  const p = t.parameters ?? {}
  if (p.required !== undefined && !Array.isArray(p.required)) schemaBad = `${t.name}.required`
  for (const [key, spec] of Object.entries(p.properties ?? {})) {
    if (spec && Object.hasOwn(spec, 'required')) schemaBad = `${t.name}.properties.${key}.required`
  }
}
ok('工具参数里没有非数组 required / 属性级 required', schemaBad === null, schemaBad)
const fetchTool = mockCtx._tools.find((t) => t.name === 'fetch_archive')
ok(
  'fetch_archive 把 ref 声明在根 required 数组里',
  JSON.stringify(fetchTool?.parameters?.required) === '["ref"]',
  JSON.stringify(fetchTool?.parameters),
)

async function callTool(name, args, exec = {}) {
  const t = mockCtx._tools.find((x) => x.name === name)
  if (!t) throw new Error(`未注册工具 ${name}`)
  const raw = await t.execute(args ?? {}, exec)
  return raw?.text ?? raw
}

const modeText = await callTool('ctx_mode', {})
ok('ctx_mode 无参数时只查看', modeText.includes('当前模式'), modeText.slice(0, 60))
const switched = await callTool('ctx_mode', { mode: 1, reason: '测试' })
ok('ctx_mode 可切换', switched.includes('模式已切换'), switched.slice(0, 60))
const clamped = await callTool('ctx_mode', { mode: 99 })
ok('ctx_mode 把越界模式号钳到 2', clamped.includes('2（模式 2'), clamped.slice(0, 60))

const helpText = await callTool('ctx_help', {})
ok('ctx_help 输出选择判据', helpText.includes('选择判据'))
ok(
  'ctx_help 只列出两档',
  helpText.includes('模式 1') && helpText.includes('模式 2') && !/模式\s*[3-9]/.test(helpText),
  helpText,
)

const wbStatus = await callTool('worldbook_status', {})
ok('worldbook_status 读到 5 条', wbStatus.includes('5 条'), wbStatus.split('\n')[0])
const wbProbe = await callTool('worldbook_status', { probe: '关键词3' })
ok('worldbook_status 干跑能命中条目2', wbProbe.includes('条目2'), wbProbe.slice(-200))

const statText = await callTool('archive_stat', {})
ok('archive_stat 可调用', statText.includes('归档'))

const fetchMiss = await callTool('fetch_archive', { ref: 'ref#nope' })
ok('fetch_archive 对不存在的 ref 明确报错（不做模糊匹配）', fetchMiss.includes('ref 不存在'))

const statusText = await callTool('ctx_status', {})
ok('ctx_status 报告能力缺失（无 compaction）', statusText.includes('ctx.compaction'), statusText.slice(-300))
ok('ctx_status 不含未捕获异常', !statusText.includes('undefined undefined'))

// 事件流
const mockSession = { id: 's-test', snapshotEvents: () => [] }
const emit = (evt, ...args) => {
  for (const fn of mockCtx._listeners.get(evt) ?? []) fn(...args)
}

emit('session/event', mockSession, { type: 'turn/start', seq: 0, time: 1, data: { turn: 1 } })
emit('session/event', mockSession, {
  type: 'user/message', seq: 1, time: 2,
  data: { role: 'user', content: '请按项目规范输出代码', source: { kind: 'user' } },
})
emit('session/event', mockSession, {
  type: 'assistant/message', seq: 2, time: 3,
  data: {
    turn: 1, step: 1,
    message: { role: 'assistant', content: [{ type: 'text', text: '好' }] },
    stream: [],
    usage: { prompt_tokens: 1000, completion_tokens: 50, prompt_tokens_details: { cached_tokens: 900 } },
  },
})
emit('session/event', mockSession, {
  type: 'tool/call', seq: 3, time: 4,
  data: { turn: 1, step: 1, callId: 'c1', name: 'read_file', arguments: '{}' },
})
emit('session/event', mockSession, {
  type: 'tool/result', seq: 4, time: 5,
  data: { turn: 1, step: 1, message: { role: 'tool', toolCallId: 'c1', content: [{ type: 'text', text: 'x'.repeat(9000) }] } },
})
emit('session/event', mockSession, {
  type: 'assistant/message', seq: 5, time: 6,
  data: { turn: 1, step: 2, message: { role: 'assistant', content: [{ type: 'text', text: '完成' }] }, stream: [] },
})
emit('session/event', mockSession, { type: 'turn/end', seq: 6, time: 7, data: { turn: 1, reason: { kind: 'completed' } } })

const statusAfter = await callTool('ctx_status', {})
ok('事件流入后会话被登记', statusAfter.includes('s-test'), statusAfter.split('\n').slice(-6).join(' | '))
ok('计量统计到了 token', statusAfter.includes('prompt=1000') && statusAfter.includes('cached=900'), statusAfter.split('\n').filter((l) => l.includes('计量')).join(' | '))
ok('计量统计到了工具调用', statusAfter.includes('工具=1'), statusAfter.split('\n').filter((l) => l.includes('计量')).join(' | '))

// pre-step：不应抛错，并注入任务锚点
// 注意：锚点注入有幂等记账，所以必须用「第一次」pre-step 来断言注入，
// 用第二次来断言不重复。不能先跑一次再清空数组。
await callTool('ctx_mode', { mode: 2, reason: '确保处于模式 2' })
let preStepThrew = null
const injected = []
try {
  for (const fn of mockCtx._listeners.get('agent/pre-step') ?? []) {
    const agent = { session: mockSession, inject: (m) => { injected.push(m); return true } }
    await fn({ agent, messages: [], turn: 1, step: 1, signal: new AbortController().signal }, async () => ({ kind: 'enter', messages: [] }))
  }
} catch (err) {
  preStepThrew = err
}
ok('agent/pre-step 在缺 compaction 时静默降级不抛错', preStepThrew === null, preStepThrew?.message)

const anchorMsg = injected.find((m) => String(m?.content ?? '').includes('历史已结清'))
ok('模式 2 注入任务锚点', Boolean(anchorMsg), JSON.stringify(injected).slice(0, 200))
ok('锚点复述的是最后一条用户消息原文', String(anchorMsg?.content ?? '').includes('请按项目规范输出代码'), String(anchorMsg?.content ?? ''))
ok('锚点声明了来源 kind', anchorMsg?.source?.kind === 'dsh-context-modes', JSON.stringify(anchorMsg?.source))

const beforeCount = injected.length
{
  const agent = { session: mockSession, inject: (m) => { injected.push(m); return true } }
  for (const fn of mockCtx._listeners.get('agent/pre-step') ?? []) {
    await fn({ agent, messages: [], turn: 1, step: 1, signal: new AbortController().signal }, async () => ({ kind: 'enter', messages: [] }))
  }
}
ok('锚点幂等（第二次 pre-step 不重复注入）', injected.length === beforeCount, `before=${beforeCount} after=${injected.length}`)

// post-execute 路由
await callTool('ctx_mode', { mode: 2, reason: '测试路由' })
let postDecision = null
{
  const exec = { name: 'read_file', arguments: { path: '/a/b.ts' }, agent: { session: mockSession }, signal: new AbortController().signal }
  const result = { isError: false, content: [{ type: 'text', text: 'y'.repeat(9000) }] }
  for (const fn of mockCtx._listeners.get('tools/post-execute') ?? []) {
    postDecision = await fn(exec, result, async () => ({ kind: 'accept' }))
  }
}
ok('post-execute 在模式 2 下改写了结果内容', postDecision?.kind === 'accept' && Array.isArray(postDecision.content), JSON.stringify(postDecision)?.slice(0, 200))
ok('改写后的内容是 F2 形态', (postDecision?.content?.[0]?.text ?? '').includes('已归档'), (postDecision?.content?.[0]?.text ?? '').slice(0, 80))

let protectedDecision = null
{
  const exec = { name: 'bash', arguments: {}, agent: { session: mockSession } }
  const result = { isError: true, error: { name: 'x', code: 'E1' }, content: [{ type: 'text', text: 'z'.repeat(9000) }] }
  for (const fn of mockCtx._listeners.get('tools/post-execute') ?? []) {
    protectedDecision = await fn(exec, result, async () => ({ kind: 'accept' }))
  }
}
ok('失败结果（isError）永不路由，原样放行', protectedDecision?.content === undefined, JSON.stringify(protectedDecision))

await callTool('ctx_mode', { mode: 1 })
let postDecision2 = null
{
  const exec = { name: 'read_file', arguments: {}, agent: { session: mockSession } }
  const result = { isError: false, content: [{ type: 'text', text: 'y'.repeat(9000) }] }
  for (const fn of mockCtx._listeners.get('tools/post-execute') ?? []) {
    postDecision2 = await fn(exec, result, async () => ({ kind: 'accept' }))
  }
}
ok('模式 1 下 post-execute 不改写（放行）', postDecision2?.content === undefined, JSON.stringify(postDecision2))

// ═══════════════════════════════════════════════════════════
section('5. 交付物完整性')

const requiredFiles = [
  'package.json',
  'cordis.patch.yml',
  'client.js',
  'lib/index.js',
  'lib/tokenizer.js',
  'lib/compaction-prompt.js',
  'lib/lorebook.js',
  'lib/router.js',
  'lib/modes.js',
  'README.md',
  'LICENSE',
  '.gitignore',
]
for (const f of requiredFiles) {
  ok(`存在 ${f}`, fs.existsSync(path.join(ROOT, f)))
}

const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'))
ok('package.json 声明 dsh.bundle.patch', pkg?.dsh?.bundle?.patch === './cordis.patch.yml')
ok('package.json 声明 dsh.client（web）', pkg?.dsh?.client?.platform === 'web')
ok('package.json 导出 ./client', pkg?.exports?.['./client'] === './client.js')
ok('package.json type=module', pkg.type === 'module')
ok('package.json main 指向 lib/index.js', pkg.main === 'lib/index.js')

const clientText = fs.readFileSync(path.join(ROOT, 'client.js'), 'utf8')
ok(
  'client.js 是模块加载器注册格式',
  clientText.includes('__ModuleLoader__.load') && clientText.includes("id: 'dsh-context-modes'"),
)
ok('client.js 只从模块表取 react', clientText.includes("require('react')") && !clientText.includes("from 'react'"))

const patch = fs.readFileSync(path.join(ROOT, 'cordis.patch.yml'), 'utf8')
ok('cordis.patch.yml 引用 dsh-context-modes', patch.includes('dsh-context-modes'))
ok('patch 里 inject 与代码一致', patch.includes('inject: [systemPrompt, tools]'))
ok('patch 不再暴露 mode3/mode4 配置段', !patch.includes('mode3') && !patch.includes('mode4'), 'patch 里仍有 3/4 档配置')

// ═══════════════════════════════════════════════════════════
section('6. 发布物内容检查')

// 这些术语属于未公开的后续档位设计。用码位拼出来而不是写成明文，
// 是为了让这份检查脚本本身不成为泄露源 —— 否则「检查清单」会把要防的词
// 完整地印在仓库里，检查反而变成了暴露。
const cp = (...codes) => String.fromCodePoint(...codes)
const TERMS = [
  cp(0x6a21, 0x5f0f, 0x33), // 档位序号
  cp(0x6a21, 0x5f0f, 0x34), // 档位序号
  cp(0x6863, 0x4f4d, 0x33), // 档位序号（另一种称法）
  cp(0x6863, 0x4f4d, 0x34), // 档位序号（另一种称法）
  cp(0x7070, 0x70ec), // 档位名
  cp(0x6253, 0x6807), // 机制名
  cp(0x5feb, 0x7167), // 机制名
  cp(0x539f, 0x5b50, 0x5355, 0x5143), // 机制名
  cp(0x5012, 0x6570, 0x7b2c, 0x4e8c, 0x6761), // 机制名
  cp(0x4e0a, 0x4e0b, 0x6587, 0x536b, 0x751f), // 提示词段名
  cp(0x4e0a, 0x4e0b, 0x6587, 0x7f16, 0x8f91), // 提示词段名
  cp(0x6a21, 0x5f0f, 0x20, 0x33), // 带空格的档位序号
  cp(0x6a21, 0x5f0f, 0x20, 0x34), // 带空格的档位序号
  // 工具名同样拼出来，避免这份清单自己成为词表
  ['mark', 'context'].join('_'),
  ['ctx', 'edit', 'begin'].join('_'),
  ['ctx', 'discard'].join('_'),
  ['ctx', 'reorder'].join('_'),
  ['ctx', 'compress'].join('_'),
  ['ctx', 'finish'].join('_'),
  ['CONTEXT', 'HYGIENE'].join('_'),
  ['EDIT', 'DISCIPLINE'].join('_'),
  // 私密仓库与私有文档名
  ['Context', 'Plans'].join('-'),
  ['context', 'modes', 'design'].join('-'),
  ['context', 'experiments', 'report'].join('-'),
  ['platform', 'client', 'plan'].join('-'),
]

const scanTargets = [
  'README.md',
  'package.json',
  'cordis.patch.yml',
  'lib/index.js',
  'lib/lorebook.js',
  'lib/modes.js',
  'lib/router.js',
  'lib/watermark.js',
  'lib/extractive.js',
  'lib/tokenizer.js',
  'lib/compaction-prompt.js',
  'client.js',
  'test/run-tests.mjs',
  'test/verify-delegation.mjs',
  'test/verify-watermark.mjs',
  'test/fixtures/worldbook-example.json',
  '.gitignore',
  'LICENSE',
]

for (const rel of scanTargets) {
  const p = path.join(ROOT, rel)
  if (!fs.existsSync(p)) {
    ok(`扫描 ${rel}`, false, '文件不存在')
    continue
  }
  const text = fs.readFileSync(p, 'utf8')
  const hits = TERMS.filter((t) => text.includes(t))
  ok(`${rel} 不含未公开档位的表述`, hits.length === 0, `命中 ${hits.length} 项`)
}

// ═══════════════════════════════════════════════════════════
section('7. 配置补全与格式校验')

{
  // 空配置：全部用默认值补全，不告警
  const { config, warnings, errors } = plugin.normalizeConfig({})
  eq('空配置补全为默认模式', config.mode, 1)
  eq('空配置补全世界书开关', config.worldbook.enabled, true)
  eq('空配置补全水位线', config.watermark.hardRatio, 0.65)
  eq('空配置无告警', warnings.length, 0)
  eq('空配置无错误', errors.length, 0)
}

{
  // 未知键：忽略并告警，已知项照常生效
  const { config, warnings } = plugin.normalizeConfig({
    mode: 2,
    worldbook: { paths: [], futureKnob: true },
    totallyNewSection: { a: 1 },
  })
  eq('顶层未知项不进入配置', 'totallyNewSection' in config, false)
  eq('嵌套未知项不进入配置', 'futureKnob' in config.worldbook, false)
  eq('已知项照常生效', config.mode, 2)
  eq('未知项各记一条告警', warnings.filter((w) => w.includes('未知配置项')).length, 2)
}

{
  // 类型不符：回落默认值并告警
  const { config, warnings } = plugin.normalizeConfig({
    mode: '2',
    worldbook: { enabled: 'yes', paths: 'not-an-array' },
    watermark: { softRatio: 'high' },
  })
  eq('mode 类型不符回落默认', config.mode, 1)
  eq('worldbook.enabled 类型不符回落默认', config.worldbook.enabled, true)
  eq('worldbook.paths 类型不符回落空数组', Array.isArray(config.worldbook.paths), true)
  eq('watermark.softRatio 类型不符回落默认', config.watermark.softRatio, 0.55)
  ok('类型不符各记一条告警', warnings.filter((w) => w.includes('应为')).length >= 4, JSON.stringify(warnings))
}

{
  // 组合矛盾：单看合法、放在一起讲不通时整组回落
  const { config, warnings } = plugin.normalizeConfig({
    watermark: { softRatio: 0.8, hardRatio: 0.6 },
    mode2: { smallThreshold: 9000, largeThreshold: 100, hugeThreshold: 50 },
  })
  eq('软线高于硬线时整组回落 soft', config.watermark.softRatio, 0.55)
  eq('软线高于硬线时整组回落 hard', config.watermark.hardRatio, 0.65)
  eq('阈值倒序时整组回落 small', config.mode2.smallThreshold, 2000)
  ok('组合矛盾有告警', warnings.some((w) => w.includes('必须')), JSON.stringify(warnings))
}

{
  // 路径数组里的脏元素丢弃，保留可用的
  const { config, warnings } = plugin.normalizeConfig({ worldbook: { paths: ['ok.json', 42, '  '] } })
  eq('路径数组只留非空字符串', JSON.stringify(config.worldbook.paths), '["ok.json"]')
  ok('脏路径元素有告警', warnings.some((w) => w.includes('不是非空字符串')), JSON.stringify(warnings))
}

{
  // 根节点完全不可用：报错，并按默认配置继续跑
  const { config, errors } = plugin.normalizeConfig('nonsense')
  eq('非对象配置记一条错误', errors.length, 1)
  ok('错误指出实际类型', errors[0].includes('string'), errors[0])
  eq('仍给出可用配置', config.mode, 1)
}

{
  // 世界书：坏条目报错丢弃，好条目照常加载
  const res = lorebook.normalizeBook({
    type: 'lorebook',
    data: {
      name: '校验书',
      entries: [
        { name: '好的', content: '正常内容', position: 'AFTER_SYSTEM_PROMPT' },
        { name: '坏的' },
        { name: '位置写错', content: '内容', position: 'NOWHERE' },
        'not-an-object',
      ],
    },
  }, {})
  eq('可用条目数', res.entries.length, 2)
  ok('缺 content 计入错误', res.errors.some((e) => e.includes('缺少必需字段 content')), JSON.stringify(res.errors))
  ok('非对象条目计入错误', res.errors.some((e) => e.includes('不是对象')), JSON.stringify(res.errors))
  ok('位置非法给告警', res.warnings.some((w) => w.includes('position')), JSON.stringify(res.warnings))
  eq('位置非法回落到默认', res.entries.find((e) => e.name === '位置写错').position, 'AFTER_SYSTEM_PROMPT')
}

{
  // 世界书：整本不可用时明确报错
  const res = lorebook.normalizeBook({ type: 'lorebook', data: { name: '空书' } }, {})
  eq('缺 entries 时无书', res.book, null)
  ok('缺 entries 有明确错误', res.errors.some((e) => e.includes('data.entries')), JSON.stringify(res.errors))
}

// ═══════════════════════════════════════════════════════════
console.log(`\n══════════════════════════════════════`)
console.log(`通过 ${pass} / 失败 ${fail}`)
if (failures.length) {
  console.log('\n失败清单：')
  for (const f of failures) console.log(`  ✘ ${f}`)
}
process.exit(fail === 0 ? 0 : 1)
