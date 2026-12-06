/**
 * verify-delegation.mjs — 用「具备 compaction 能力」的 mock 宿主验证压缩路径。
 *
 * 离线验证的重点不是 DSH 真的会压缩，而是：
 *   - 硬水位线在 pre-step 里停任务，agent 空闲后才调 compactNow(agent, signal)
 *   - 未超阈值时不触发；缺能力时不静默、如实报告
 *   - 引用式回灌是逐字节确定性的
 *
 * 用法：node test/verify-delegation.mjs
 */

import plugin from '../lib/index.js'
import { COMPACTION_MARK } from '../lib/compaction-prompt.js'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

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

/** 造一个带 compaction 的 mock 宿主。 */
function makeHost(opts = {}) {
  const listeners = new Map()
  const tools = []
  const calls = []
  const injected = []
  const sections = []
  const ctx = {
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
      register(d) {
        tools.push(d)
        return () => {}
      },
    },
  }
  if (opts.withCompaction !== false) {
    ctx.compaction = {
      async compactIfNeeded(agent, trigger) {
        calls.push({ fn: 'compactIfNeeded', trigger })
        return null
      },
      compactNow(agent, signal) {
        calls.push({ fn: 'compactNow' })
        if (opts.compactNowThrows) throw new Error('boom')
        return Promise.resolve(null)
      },
    }
  }
  const emit = (evt, ...args) => {
    for (const fn of listeners.get(evt) ?? []) fn(...args)
  }
  return { ctx, tools, calls, injected, sections, emit, listeners }
}

/** 造一条最小事件流。 */
function seedSession(emit, session) {
  emit('session/event', session, {
    type: 'user/message', seq: 0, time: 1,
    data: { role: 'user', content: 'TASK-ALPHA：请按规范输出代码', source: { kind: 'user' } },
  })
  emit('session/event', session, {
    type: 'assistant/message', seq: 1, time: 2,
    data: { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: '第一步完成' }] }, stream: [] },
  })
  emit('session/event', session, {
    type: 'tool/call', seq: 2, time: 3,
    data: { turn: 1, step: 1, callId: 'c1', name: 'read_file', arguments: '{}' },
  })
  emit('session/event', session, {
    type: 'tool/result', seq: 3, time: 4,
    data: { turn: 1, step: 1, message: { role: 'tool', toolCallId: 'c1', content: [{ type: 'text', text: 'BIG'.repeat(500) }] } },
  })
  emit('session/event', session, {
    type: 'turn/end', seq: 4, time: 5, data: { turn: 1, reason: { kind: 'completed' } },
  })
}

const callTool = async (tools, name, args, exec = {}) => {
  const t = tools.find((x) => x.name === name)
  if (!t) throw new Error(`未注册工具 ${name}`)
  const raw = await t.execute(args ?? {}, exec)
  return raw?.text ?? raw
}

// ═══════════════════════════════════════════════
section('A. 模式 1 安全阀委托形状')

{
  const h = makeHost()
  plugin.apply(h.ctx, { tokenizer: { enabled: false },
    mode: 1,
    dataDir: '/tmp/dsh-ctxmodes-deleg-1',
    worldbook: { paths: [] },
    watermark: { windowTokens: 100 },
  })
  const session = {
    id: 's1',
    snapshotEvents: () => [],
    surface: { nodes: [], replaceGeneration: 0, contentGeneration: 0 },
    requestContext: () => ({ contextWindow: 100 }),
  }
  seedSession(h.emit, session)
  let cancelled = null
  const agent = {
    session,
    status: 'idle',
    inject: (m) => { h.injected.push(m); return true },
    cancel: (cause, options) => { cancelled = { cause, options } },
  }
  for (const fn of h.listeners.get('agent/pre-step') ?? []) {
    await fn({ agent, messages: [], turn: 2, step: 1, signal: new AbortController().signal }, async () => ({ kind: 'enter', messages: [] }))
  }
  ok('越过硬水位线时不立即压缩（先在 pre-step 里停任务）', h.calls.length === 0, JSON.stringify(h.calls))
  ok('停任务用的是 hook cause，并保留排队输入', cancelled?.cause?.kind === 'hook' && cancelled?.options?.keepInbox === true, JSON.stringify(cancelled))

  h.emit('agent/status', { agent, status: 'idle' })
  await new Promise((resolve) => setTimeout(resolve, 20))
  const call = h.calls.find((c) => c.fn === 'compactNow')
  ok('agent 空闲后调用 compactNow', Boolean(call), JSON.stringify(h.calls))
}

{
  const h = makeHost()
  plugin.apply(h.ctx, { tokenizer: { enabled: false },
    mode: 1, dataDir: '/tmp/dsh-ctxmodes-deleg-2', worldbook: { paths: [] },
    watermark: { windowTokens: 1000000 },
  })
  const session = { id: 's2', snapshotEvents: () => [], requestContext: () => ({ contextWindow: 1000000 }) }
  seedSession(h.emit, session)
  const agent = { session, inject: () => true }
  for (const fn of h.listeners.get('agent/pre-step') ?? []) {
    await fn({ agent, messages: [], turn: 2, step: 1, signal: new AbortController().signal }, async () => ({ kind: 'enter', messages: [] }))
  }
  ok('用量远低于阈值时不触发压缩', h.calls.length === 0, JSON.stringify(h.calls))
}

{
  const h = makeHost({ withCompaction: false })
  plugin.apply(h.ctx, { tokenizer: { enabled: false },
    mode: 1, dataDir: '/tmp/dsh-ctxmodes-deleg-3', worldbook: { paths: [] },
    watermark: { windowTokens: 10 },
  })
  const session = { id: 's3', snapshotEvents: () => [] }
  seedSession(h.emit, session)
  const agent = { session, inject: () => true }
  let threw = null
  try {
    for (const fn of h.listeners.get('agent/pre-step') ?? []) {
      await fn({ agent, messages: [], turn: 2, step: 1, signal: new AbortController().signal }, async () => ({ kind: 'enter', messages: [] }))
    }
  } catch (err) {
    threw = err
  }
  ok('缺 compaction 时不抛错', threw === null, threw?.message)
  const status = await callTool(h.tools, 'ctx_status', {}, { agent })
  ok(
    '缺 compaction 时状态里明确写出不可用',
    status.includes('ctx.compaction'),
    status.split('\n').filter((l) => l.includes('compaction')).join(' | '),
  )
}

{
  // compactNow 抛错 → 记告警，不抛给宿主
  const h = makeHost({ compactNowThrows: true })
  plugin.apply(h.ctx, { tokenizer: { enabled: false },
    mode: 1, dataDir: '/tmp/dsh-ctxmodes-deleg-3b', worldbook: { paths: [] },
    watermark: { windowTokens: 10 },
  })
  const session = {
    id: 's3b',
    snapshotEvents: () => [],
    surface: { nodes: [], replaceGeneration: 0, contentGeneration: 0 },
  }
  seedSession(h.emit, session)
  const agent = { session, status: 'idle', inject: () => true }
  let threw = null
  try {
    for (const fn of h.listeners.get('agent/pre-step') ?? []) {
      await fn({ agent, messages: [], turn: 2, step: 1, signal: new AbortController().signal }, async () => ({ kind: 'enter', messages: [] }))
    }
    h.emit('agent/status', { agent, status: 'idle' })
    await new Promise((resolve) => setTimeout(resolve, 20))
  } catch (err) {
    threw = err
  }
  ok('compactNow 抛错时不冒泡到宿主', threw === null, threw?.message)
  const status = await callTool(h.tools, 'ctx_status', {}, { agent })
  ok('压缩失败被记为告警并在状态里可见', status.includes('压缩失败'), status.split('\n').filter((l) => l.includes('!')).join(' | '))
}

{
  // 无 requestContext 时用 assumedWindow 兜底
  const h = makeHost()
  plugin.apply(h.ctx, { tokenizer: { enabled: false },
    mode: 1, dataDir: '/tmp/dsh-ctxmodes-deleg-3c', worldbook: { paths: [] },
    watermark: { windowTokens: 0 },
    mode1: { hardLimitRatio: 0.5, emergencyRatio: 0.9, delegateCompaction: true, assumedWindow: 50 },
  })
  const session = {
    id: 's3c',
    snapshotEvents: () => [],
    surface: { nodes: [], replaceGeneration: 0, contentGeneration: 0 },
  }
  seedSession(h.emit, session)
  const agent = { session, status: 'idle', inject: () => true }
  for (const fn of h.listeners.get('agent/pre-step') ?? []) {
    await fn({ agent, messages: [], turn: 2, step: 1, signal: new AbortController().signal }, async () => ({ kind: 'enter', messages: [] }))
  }
  h.emit('agent/status', { agent, status: 'idle' })
  await new Promise((resolve) => setTimeout(resolve, 20))
  ok('宿主不报窗口时用 assumedWindow 兜底', h.calls.length === 1, JSON.stringify(h.calls))
}

// ═══════════════════════════════════════════════
section('B. 引用式回灌（确定性）')

{
  const h = makeHost()
  plugin.apply(h.ctx, { tokenizer: { enabled: false },
    mode: 2, dataDir: '/tmp/dsh-ctxmodes-deleg-11', worldbook: { paths: [] },
    mode2: { smallThreshold: 100, largeThreshold: 500, hugeThreshold: 5000, truncateHead: 50, truncateTail: 50, charsPerToken: 3.5 },
  })
  const session = { id: 's11', snapshotEvents: () => [] }
  const agent = { session, inject: (m) => { h.injected.push(m); return true } }

  const original = 'Z'.repeat(900)
  let decision = null
  for (const fn of h.listeners.get('tools/post-execute') ?? []) {
    decision = await fn(
      { name: 'read_file', arguments: { path: '/x/y.ts' }, agent, signal: new AbortController().signal },
      { isError: false, content: [{ type: 'text', text: original }] },
      async () => ({ kind: 'accept' }),
    )
  }
  const routed = decision?.content?.[0]?.text ?? ''
  const ref = routed.match(/ref#[\w-]+/)?.[0]
  ok('路由结果里带 ref', Boolean(ref), routed.slice(0, 120))

  const fetchRes = await callTool(h.tools, 'fetch_archive', { ref }, { agent })
  ok('fetch_archive 命中', fetchRes.includes('已取回'), fetchRes.slice(0, 80))
  const back = h.injected.find((m) => String(m?.content ?? '').includes(ref))
  ok('回灌内容是逐字节原文', String(back?.content ?? '').includes(original), '回灌内容与原文不一致')
  ok(
    '回灌标注了 ref 与来源',
    String(back?.content ?? '').includes(ref) && String(back?.content ?? '').includes('toolResult'),
    String(back?.content ?? '').slice(0, 80),
  )

  const searchRes = await callTool(h.tools, 'search_archive', { query: 'y.ts' }, { agent })
  ok('search_archive 能按路径搜到', searchRes.includes(ref), searchRes.slice(0, 160))
  ok('search_archive 只返回指针不含全文', !searchRes.includes(original), '搜索结果里混入了原文')

  const statRes = await callTool(h.tools, 'archive_stat', {}, { agent })
  ok('archive_stat 统计了 token 与字数', /归档 1 条/.test(statRes) && !/归档 0 条/.test(statRes), statRes)
}

{
  // 二次读取同一路径 → F4 指针（重复读取浪费的消除）
  const h = makeHost()
  plugin.apply(h.ctx, { tokenizer: { enabled: false },
    mode: 2, dataDir: '/tmp/dsh-ctxmodes-deleg-12', worldbook: { paths: [] },
    // smallThreshold 必须高于样本长度，否则首次读取就会被路由（那测的就不是「重复」了）
    mode2: { smallThreshold: 2000, largeThreshold: 100000, hugeThreshold: 200000, charsPerToken: 3.5 },
  })
  const session = { id: 's12', snapshotEvents: () => [] }
  const agent = { session, inject: () => true }
  const small = 'A'.repeat(300)

  const runOnce = async () => {
    let d = null
    for (const fn of h.listeners.get('tools/post-execute') ?? []) {
      d = await fn(
        { name: 'read_file', arguments: { path: '/same/file.ts' }, agent, signal: new AbortController().signal },
        { isError: false, content: [{ type: 'text', text: small }] },
        async () => ({ kind: 'accept' }),
      )
    }
    return d
  }
  const first = await runOnce()
  const second = await runOnce()
  ok('首次读取不改写（<2k → F1）', first?.content === undefined, JSON.stringify(first))
  ok('二次读取同一路径 → 指针（F4）', (second?.content?.[0]?.text ?? '').startsWith('[archived '), (second?.content?.[0]?.text ?? '').slice(0, 100))
}

// ═══════════════════════════════════════════════
section('C. 健康度与红灯动作')

{
  const h = makeHost()
  plugin.apply(h.ctx, { tokenizer: { enabled: false },
    mode: 2, dataDir: '/tmp/dsh-ctxmodes-deleg-13', worldbook: { paths: [] },
  })
  const session = { id: 's13', snapshotEvents: () => [] }
  // 制造：低缓存命中 + 高工具失败率
  for (let i = 0; i < 5; i += 1) {
    h.emit('session/event', session, {
      type: 'assistant/message', seq: i, time: i,
      data: { turn: 1, step: i, message: { role: 'assistant', content: [{ type: 'text', text: 'x' }] }, stream: [], usage: { prompt_tokens: 10000, completion_tokens: 10, prompt_tokens_details: { cached_tokens: 100 } } },
    })
    h.emit('session/event', session, {
      type: 'tool/result', seq: 100 + i, time: i,
      data: { turn: 1, step: i, message: { role: 'tool', toolCallId: `c${i}`, isError: true, content: [{ type: 'text', text: 'err' }] } },
    })
    h.emit('session/event', session, {
      type: 'tool/call', seq: 200 + i, time: i,
      data: { turn: 1, step: i, callId: `c${i}`, name: 'x', arguments: '{}' },
    })
  }
  h.emit('session/event', session, { type: 'turn/end', seq: 300, time: 9, data: { turn: 1, reason: { kind: 'completed' } } })
  const status = await callTool(h.tools, 'ctx_status', {}, { agent: { session } })
  ok('健康度报出红灯', /RED/.test(status), status.split('\n').filter((l) => l.includes('RED')).join(' | '))
  ok('红灯带动作提示（不是只报警不给方向）', status.includes('→'), status.split('\n').filter((l) => l.includes('→')).join(' | '))
}

// ═══════════════════════════════════════════════
section('D. 世界书注入通道')

{
  const h = makeHost()
  plugin.apply(h.ctx, { tokenizer: { enabled: false },
    mode: 1,
    dataDir: '/tmp/dsh-ctxmodes-deleg-14',
    worldbook: { paths: ['./test/fixtures/worldbook-example.json'], inject: true, defaultScanDepth: 4 },
  })
  const session = { id: 's14', snapshotEvents: () => [] }
  // 用「条目3」（TOP_OF_CHAT，关键词5）与「条目4」（AT_DEPTH，这是关键词）——
  // 关键词条目统一走 pre-step 的 decision.messages，本轮请求直接带上。
  // 「条目2」虽是 BEFORE_SYSTEM_PROMPT，但它是关键词条目，走同一条通道：
  // 宿主的 systemPrompt.assemble() 早于 agent/pre-step，提示词层拿不到本轮用户输入。
  h.emit('session/event', session, {
    type: 'user/message', seq: 0, time: 1,
    data: { role: 'user', content: '这里有关键词5', source: { kind: 'user' } },
  })
  const agent = { session, inject: (m) => { h.injected.push(m); return true } }
  const runStep = async () => {
    let decision
    for (const fn of h.listeners.get('agent/pre-step') ?? []) {
      decision = await fn(
        { agent, messages: [], turn: 1, step: 1, signal: new AbortController().signal },
        async () => ({ kind: 'enter', messages: [] }),
      )
    }
    return decision
  }
  const first = await runStep()
  const messages = first?.messages ?? []
  const hit = messages.find((m) => String(m?.content ?? '').includes('世界书:'))
  ok('关键词命中的条目进入本轮请求', Boolean(hit), JSON.stringify(messages).slice(0, 200))
  ok(
    '注入块标注了来源书与条目名',
    String(hit?.content ?? '').includes('世界书示例') && String(hit?.content ?? '').includes('条目3'),
    String(hit?.content ?? '').slice(0, 120),
  )
  ok('历史注入声明了来源 kind', hit?.source?.kind === 'dsh-context-modes', JSON.stringify(hit?.source))
  ok('不再走 agent.inject（它排给下一次 pre-step）', h.injected.length === 0, JSON.stringify(h.injected).slice(0, 120))

  // 幂等：同一条目不重复注入
  const again = await runStep()
  ok('同一窗口内世界书不重复注入（幂等）', (again?.messages ?? []).length === 0, `after=${(again?.messages ?? []).length}`)
}

{
  // BEFORE_SYSTEM_PROMPT / AFTER_SYSTEM_PROMPT 走提示词层：用 section.text() 取值验证
  const h = makeHost()
  plugin.apply(h.ctx, { tokenizer: { enabled: false },
    mode: 1,
    dataDir: '/tmp/dsh-ctxmodes-deleg-15',
    worldbook: { paths: ['./test/fixtures/worldbook-example.json'], inject: true, defaultScanDepth: 4 },
  })
  const session = { id: 's15', snapshotEvents: () => [] }
  // 「条目2」关键词3 走 BEFORE_SYSTEM_PROMPT；常驻条目走 AFTER_SYSTEM_PROMPT
  h.emit('session/event', session, {
    type: 'user/message', seq: 0, time: 1,
    data: { role: 'user', content: '这里有关键词3', source: { kind: 'user' } },
  })
  const agent = { session, inject: () => true }
  let decision
  for (const fn of h.listeners.get('agent/pre-step') ?? []) {
    decision = await fn(
      { agent, messages: [], turn: 1, step: 1, signal: new AbortController().signal },
      async () => ({ kind: 'enter', messages: [] }),
    )
  }
  const secBefore = h.sections.find((s) => s.name === 'dsh-context-modes/worldbook-before')
  const secAfter = h.sections.find((s) => s.name === 'dsh-context-modes/worldbook-after')
  const textBefore = typeof secBefore?.text === 'function' ? secBefore.text({ session }) : ''
  const textAfter = typeof secAfter?.text === 'function' ? secAfter.text({ session }) : ''
  ok('AFTER_SYSTEM_PROMPT 常驻条目进入提示词层', textAfter.includes('这里是条目名称示例'), textAfter.slice(0, 120))
  ok('关键词条目不再进提示词层（改走本轮请求）', !textBefore.includes('条目2'), textBefore.slice(0, 120))
  const requested = (decision?.messages ?? []).map((m) => String(m?.content ?? '')).join('\n')
  ok('BEFORE_SYSTEM_PROMPT 的关键词条目落到本轮请求', requested.includes('条目2'), requested.slice(0, 120))
  ok('提示词层顺序为 before=-50 / after=150', secBefore?.order === -50 && secAfter?.order === 150, `${secBefore?.order}/${secAfter?.order}`)
}

{
  // 常驻条目配在对话历史位置上时，仍要落到本轮请求 —— 两条通道各管一段，
  // 不能因为它是常驻就被提示词层挡在门外、又被历史层过滤掉。
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-ctxmodes-wbpos-'))
  const file = path.join(dir, 'book.json')
  fs.writeFileSync(file, JSON.stringify({
    version: 1,
    type: 'lorebook',
    data: {
      id: 'pos-book',
      name: '位置书',
      enabled: true,
      entries: [
        {
          id: 'const-top',
          name: '常驻顶部',
          enabled: true,
          priority: 0,
          position: 'TOP_OF_CHAT',
          content: 'CONST-TOP 正文',
          keywords: [],
          constantActive: true,
        },
      ],
    },
  }, null, 2))

  const h = makeHost()
  plugin.apply(h.ctx, {
    tokenizer: { enabled: false },
    mode: 1,
    dataDir: path.join(dir, 'data'),
    worldbook: { paths: [file], inject: true, defaultScanDepth: 4 },
  })
  const session = { id: 's16', snapshotEvents: () => [] }
  const agent = { session, inject: () => true }
  let decision
  for (const fn of h.listeners.get('agent/pre-step') ?? []) {
    decision = await fn(
      { agent, messages: [], turn: 1, step: 1, signal: new AbortController().signal },
      async () => ({ kind: 'enter', messages: [] }),
    )
  }
  const text = (decision?.messages ?? []).map((m) => String(m?.content ?? '')).join('\n')
  ok('常驻 + TOP_OF_CHAT 落到本轮请求', text.includes('CONST-TOP'), text.slice(0, 120))
  fs.rmSync(dir, { recursive: true, force: true })
}

// ═══════════════════════════════════════════════
section('E. 主 AGENT / 子 AGENT 用不同的世界书')

{
  const h = makeHost()
  plugin.apply(h.ctx, { tokenizer: { enabled: false },
    mode: 1,
    dataDir: '/tmp/dsh-ctxmodes-deleg-16',
    tokenizer: { enabled: false },
    watermark: { windowTokens: 100000 },
    worldbook: {
      paths: ['./test/fixtures/worldbook-main.json'],
      subagent: { inherit: false, paths: ['./test/fixtures/worldbook-sub.json'] },
      inject: true,
    },
  })

  const run = async (session, text) => {
    h.emit('session/event', session, {
      type: 'user/message', seq: 0, time: 1,
      data: { role: 'user', content: text, source: { kind: 'user' } },
    })
    const agent = { session, status: 'idle', inject: (m) => { h.injected.push(m); return true } }
    let decision
    for (const fn of h.listeners.get('agent/pre-step') ?? []) {
      decision = await fn(
        { agent, messages: [], turn: 1, step: 1, signal: new AbortController().signal },
        async () => ({ kind: 'enter', messages: [] }),
      )
    }
    return (decision?.messages ?? []).map((m) => String(m?.content ?? '')).join('\n')
  }

  const mainSession = {
    id: 's-main',
    snapshotEvents: () => [],
    header: { id: 's-main' },
    surface: { nodes: [], replaceGeneration: 0, contentGeneration: 0 },
  }
  const mainInjected = await run(mainSession, '主关键词')
  ok('主 AGENT 注入主书条目', mainInjected.includes('MAIN-ONLY'), mainInjected.slice(0, 120))
  ok('主 AGENT 不注入子书条目', !mainInjected.includes('SUB-ONLY'))

  const subSession = {
    id: 's-sub',
    snapshotEvents: () => [],
    header: { id: 's-sub', origin: 'subagent', parentSession: 's-main' },
    surface: { nodes: [], replaceGeneration: 0, contentGeneration: 0 },
  }
  const subInjected = await run(subSession, '子关键词')
  ok('子 AGENT 注入子书条目', subInjected.includes('SUB-ONLY'), subInjected.slice(-200))
  ok('inherit=false 时子 AGENT 不继承主书', !subInjected.includes('MAIN-ONLY'))
}

// ═══════════════════════════════════════════════
section('F. 世界书导入与默认目录')

{
  const h = makeHost()
  const handlers = new Map()
  h.ctx.inject = (deps, cb) => {
    cb({
      connection: {
        rpc: {
          handle(channel, handler) {
            handlers.set(channel, handler)
            return () => handlers.delete(channel)
          },
        },
      },
      effect(fn) {
        return fn()
      },
    })
  }
  const dataDir = path.join(os.tmpdir(), `dsh-ctxmodes-import-${process.pid}-${Date.now()}`)
  plugin.apply(h.ctx, {
    tokenizer: { enabled: false },
    watermark: { windowTokens: 100000 },
    mode: 1,
    dataDir,
    worldbook: { paths: [] },
  })

  const handle = handlers.get('/context-modes')
  ok('注册了 /context-modes RPC', typeof handle === 'function')
  const owner = { principal: { kind: 'owner' } }
  const book = JSON.stringify({
    data: {
      name: '导入书',
      entries: [{ id: 'i1', name: '导入条目', content: 'IMPORTED', keywords: ['导入词'], position: 'TOP_OF_CHAT' }],
    },
  })
  const imported = await handle('import', { name: '测试书.json', content: book }, undefined, owner)
  ok('导入成功', imported.ok === true, JSON.stringify(imported))
  ok(
    '写入默认受管目录 worldbook/',
    String(imported.value?.imported ?? '').includes(`${path.sep}worldbook${path.sep}`),
    imported.value?.imported,
  )
  const view = await handle('state', {}, undefined, owner)
  ok('导入后 state 含该条目', view.value.entries.some((e) => e.label === '导入条目'), JSON.stringify(view.value?.entries?.map((e) => e.label)))
  ok('受管目录路径回传给 UI', String(view.value?.dir ?? '').endsWith(path.join('worldbook')), view.value?.dir)

  const bookPath = imported.value.imported
  const created = await handle('createEntry', {
    path: bookPath,
    entry: { name: '新条目', content: 'NEW', keywords: '新词, 第二个', position: 'AT_DEPTH' },
  }, undefined, owner)
  ok('新建条目', created.ok === true, JSON.stringify(created).slice(0, 300))
  const newEntry = created.value?.entries?.find((e) => e.label === '新条目')
  ok(
    '新条目字段落库（关键词数组 + 位置）',
    newEntry?.keywords?.length === 2 && newEntry?.position === 'AT_DEPTH',
    JSON.stringify(newEntry),
  )

  const updated = await handle('updateEntry', {
    path: bookPath,
    id: newEntry.id,
    entry: { name: '改过的条目', content: 'UPDATED', keywords: ['x'], position: 'TOP_OF_CHAT' },
  }, undefined, owner)
  ok('编辑条目', updated.ok === true && updated.value.entries.some((e) => e.label === '改过的条目'), JSON.stringify(updated).slice(0, 300))

  const editedEntry = updated.value.entries.find((e) => e.label === '改过的条目')
  const deletedEntry = await handle('deleteEntry', { path: bookPath, id: editedEntry.id }, undefined, owner)
  ok('删除条目', deletedEntry.ok === true && !deletedEntry.value.entries.some((e) => e.label === '改过的条目'))

  const scoped = await handle('setBookScope', { path: bookPath, main: false, subagent: true }, undefined, owner)
  ok(
    '设置 AGENT / SUBAGENT 归属',
    scoped.ok === true && scoped.value.books[0]?.scope?.main === false && scoped.value.books[0]?.scope?.subagent === true,
    JSON.stringify(scoped.value?.books),
  )

  const removed = await handle('deleteBook', { path: bookPath }, undefined, owner)
  ok('删除整本书', removed.ok === true && removed.value.books.length === 0, JSON.stringify(removed).slice(0, 200))

  const denied = await handle('import', { content: book }, undefined, { principal: { kind: 'member' } })
  ok('非 owner 拒绝写', denied.ok === false, JSON.stringify(denied))
}

// ═══════════════════════════════════════════════
section('G. 自定义系统提示词')

{
  const h = makeHost()
  const handlers = new Map()
  h.ctx.inject = (deps, cb) => {
    cb({
      connection: {
        rpc: {
          handle(channel, handler) {
            handlers.set(channel, handler)
            return () => handlers.delete(channel)
          },
        },
      },
      effect(fn) {
        return fn()
      },
    })
  }
  const dataDir = path.join(os.tmpdir(), `dsh-ctxmodes-prompt-${process.pid}-${Date.now()}`)
  plugin.apply(h.ctx, {
    tokenizer: { enabled: false },
    watermark: { windowTokens: 100000 },
    mode: 1,
    dataDir,
    worldbook: { paths: [] },
  })

  const section = h.sections.find((s) => s.name === 'dsh-context-modes/custom-prompt')
  ok('注册了自定义提示词片段', Boolean(section))
  ok('排序在最前面（-10000）', section?.order === -10000, String(section?.order))
  ok('默认空内容不注入', typeof section?.text === 'function' && section.text() === '')

  const handle = handlers.get('/context-modes')
  const owner = { principal: { kind: 'owner' } }
  const initial = await handle('getCustomPrompt', {}, undefined, owner)
  ok('默认状态是未生效', initial.ok === true && initial.value.active === false, JSON.stringify(initial))

  const saved = await handle('setCustomPrompt', { text: '你是测试助手。' }, undefined, owner)
  ok('保存非空内容', saved.ok === true && saved.value.active === true, JSON.stringify(saved))
  ok('保存后片段文本生效', section.text() === '你是测试助手。', section.text())

  const cleared = await handle('setCustomPrompt', { text: '   ' }, undefined, owner)
  ok('保存空白等于停止注入', cleared.ok === true && cleared.value.active === false, JSON.stringify(cleared))
  ok('清空后片段文本为空', section.text() === '', JSON.stringify(section.text()))

  // 持久化：重新 apply 能读回上一次保存的内容
  const h2 = makeHost()
  plugin.apply(h2.ctx, {
    tokenizer: { enabled: false },
    watermark: { windowTokens: 100000 },
    mode: 1,
    dataDir,
    worldbook: { paths: [] },
  })
  const section2 = h2.sections.find((s) => s.name === 'dsh-context-modes/custom-prompt')
  ok('清空后重启仍是空', section2.text() === '')

  // 直接写文件后重新加载
  const { writeFileSync } = await import('node:fs')
  writeFileSync(path.join(dataDir, 'prompt-custom.txt'), '持久化内容', 'utf8')
  const h4 = makeHost()
  plugin.apply(h4.ctx, {
    tokenizer: { enabled: false },
    watermark: { windowTokens: 100000 },
    mode: 1,
    dataDir,
    worldbook: { paths: [] },
    customPrompt: { file: path.join(dataDir, 'prompt-custom.txt') },
  })
  const section4 = h4.sections.find((s) => s.name === 'dsh-context-modes/custom-prompt')
  ok('自定义文件路径可读回', section4.text() === '持久化内容', JSON.stringify(section4.text()))

  // 宿主把 HARNESS_IDENTITY 调得更靠前时，自定义段跟着往前挪
  const h5 = makeHost()
  h5.ctx.systemPrompt.getSectionOrder = (name) => (name === 'HARNESS_IDENTITY' ? -20000 : 0)
  plugin.apply(h5.ctx, {
    tokenizer: { enabled: false },
    watermark: { windowTokens: 100000 },
    mode: 1,
    dataDir,
    worldbook: { paths: [] },
  })
  const section5 = h5.sections.find((s) => s.name === 'dsh-context-modes/custom-prompt')
  ok('比宿主身份段再靠前一位', section5?.order === -20001, String(section5?.order))
}

// ═══════════════════════════════════════════════
section('H. 压缩判据注入（purpose=compaction）')

{
  const h = makeHost()
  const handlers = new Map()
  h.ctx.inject = (deps, cb) => {
    cb({
      connection: {
        rpc: {
          handle(channel, handler) {
            handlers.set(channel, handler)
            return () => handlers.delete(channel)
          },
        },
      },
      effect(fn) {
        return fn()
      },
    })
  }
  const dataDir = path.join(os.tmpdir(), `dsh-ctxmodes-comp-${process.pid}-${Date.now()}`)
  plugin.apply(h.ctx, {
    tokenizer: { enabled: false },
    watermark: { windowTokens: 100000 },
    mode: 1,
    dataDir,
    worldbook: { paths: [] },
  })

  const listener = (h.listeners.get('llm/stream') ?? [])[0]
  ok('注册了 llm/stream 监听', typeof listener === 'function')

  const instruction = 'DSH FIXED INSTRUCTION'
  const makeOptions = (purpose = 'compaction') => ({
    purpose,
    messages: [{ role: 'user', content: [{ type: 'text', text: instruction }] }],
  })

  let options = makeOptions()
  listener(options, () => 'stream')
  const injected = options.messages[options.messages.length - 1].content[0].text
  ok('压缩请求注入了判据', injected.includes(COMPACTION_MARK) && injected.includes('压缩判据'), injected.slice(-80))
  ok('append 模式保留宿主固定指令', injected.startsWith(instruction), injected.slice(0, 40))

  // 重试/重放：同一条消息不会重复追加
  listener(options, () => 'stream')
  const markers = options.messages[options.messages.length - 1].content[0].text.split(COMPACTION_MARK).length - 1
  ok('重复调用不重复注入', markers === 1, String(markers))

  const normal = makeOptions('chat')
  listener(normal, () => 'stream')
  ok('非压缩请求不受影响', normal.messages[0].content[0].text === instruction)

  const handle = handlers.get('/context-modes')
  const owner = { principal: { kind: 'owner' } }
  const replaced = await handle('setCompactionPrompt', { text: '只留下一步。', mode: 'replace' }, undefined, owner)
  ok('保存 replace 模式', replaced.ok === true && replaced.value.mode === 'replace', JSON.stringify(replaced))

  options = makeOptions()
  listener(options, () => 'stream')
  const replacedText = options.messages[options.messages.length - 1].content[0].text
  ok('replace 模式替换宿主指令', !replacedText.includes(instruction) && replacedText.includes('只留下一步。'), replacedText.slice(0, 80))
  ok('replace 模式仍要求只输出正文', replacedText.includes('只输出检查点正文'), replacedText.slice(-60))

  await handle('setCompactionPrompt', { text: '   ', mode: 'append' }, undefined, owner)
  options = makeOptions()
  listener(options, () => 'stream')
  ok('空白判据不注入', options.messages[0].content[0].text === instruction)

  // 持久化：另一个 apply 读到 replace 模式
  const h2 = makeHost()
  plugin.apply(h2.ctx, {
    tokenizer: { enabled: false },
    watermark: { windowTokens: 100000 },
    mode: 1,
    dataDir,
    worldbook: { paths: [] },
  })
  const listener2 = (h2.listeners.get('llm/stream') ?? [])[0]
  const options2 = makeOptions()
  listener2(options2, () => 'stream')
  ok('清空后重启仍不注入', options2.messages[0].content[0].text === instruction)
}

// ═══════════════════════════════════════════════
console.log('\n══════════════════════════════════════')
console.log(`通过 ${pass} / 失败 ${fail}`)
if (failures.length) {
  console.log('\n失败清单：')
  for (const f of failures) console.log(`  ✘ ${f}`)
}
process.exit(fail === 0 ? 0 : 1)
