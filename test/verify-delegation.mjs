/**
 * verify-delegation.mjs — 用「具备 compaction 能力」的 mock 宿主验证委托路径。
 *
 * 离线验证的重点不是 DSH 真的会压缩，而是：
 *   - 我们调用的方法名与参数形状正确（compactIfNeeded(agent, trigger, signal)）
 *   - 未超阈值时不触发；缺能力时不静默、如实报告
 *   - 引用式回灌是逐字节确定性的
 *
 * 用法：node test/verify-delegation.mjs
 */

import plugin from '../lib/index.js'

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
      async compactIfNeeded(agent, trigger, signal) {
        calls.push({ fn: 'compactIfNeeded', trigger })
        if (opts.compactIfNeededThrows) throw new Error('boom')
        return null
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
  plugin.apply(h.ctx, {
    mode: 1,
    dataDir: '/tmp/dsh-ctxmodes-deleg-1',
    worldbook: { paths: [] },
    mode1: { hardLimitRatio: 0.000001, emergencyRatio: 0.0000001, delegateCompaction: true, assumedWindow: 100 },
  })
  const session = { id: 's1', snapshotEvents: () => [], requestContext: () => ({ contextWindow: 100 }) }
  seedSession(h.emit, session)
  const agent = { session, inject: (m) => { h.injected.push(m); return true } }
  for (const fn of h.listeners.get('agent/pre-step') ?? []) {
    await fn({ agent, messages: [], turn: 2, step: 1, signal: new AbortController().signal }, async () => ({ kind: 'enter', messages: [] }))
  }
  const call = h.calls.find((c) => c.fn === 'compactIfNeeded')
  ok('安全阀调用了 compactIfNeeded', Boolean(call), JSON.stringify(h.calls))
  ok(
    'compactIfNeeded 的 trigger 是 pressure 或 context-overflow',
    call && ['pressure', 'context-overflow'].includes(call.trigger),
    call?.trigger,
  )
}

{
  const h = makeHost()
  plugin.apply(h.ctx, {
    mode: 1, dataDir: '/tmp/dsh-ctxmodes-deleg-2', worldbook: { paths: [] },
    mode1: { hardLimitRatio: 0.99, emergencyRatio: 0.999, delegateCompaction: true },
  })
  const session = { id: 's2', snapshotEvents: () => [], requestContext: () => ({ contextWindow: 1000000 }) }
  seedSession(h.emit, session)
  const agent = { session, inject: () => true }
  for (const fn of h.listeners.get('agent/pre-step') ?? []) {
    await fn({ agent, messages: [], turn: 2, step: 1, signal: new AbortController().signal }, async () => ({ kind: 'enter', messages: [] }))
  }
  ok('用量远低于阈值时不触发安全阀', h.calls.length === 0, JSON.stringify(h.calls))
}

{
  const h = makeHost({ withCompaction: false })
  plugin.apply(h.ctx, {
    mode: 1, dataDir: '/tmp/dsh-ctxmodes-deleg-3', worldbook: { paths: [] },
    mode1: { hardLimitRatio: 0.000001, delegateCompaction: true, assumedWindow: 10 },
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
  // compactIfNeeded 抛错 → 记告警，不抛给宿主
  const h = makeHost({ compactIfNeededThrows: true })
  plugin.apply(h.ctx, {
    mode: 1, dataDir: '/tmp/dsh-ctxmodes-deleg-3b', worldbook: { paths: [] },
    mode1: { hardLimitRatio: 0.000001, delegateCompaction: true, assumedWindow: 10 },
  })
  const session = { id: 's3b', snapshotEvents: () => [] }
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
  ok('compactIfNeeded 抛错时不冒泡到宿主', threw === null, threw?.message)
  const status = await callTool(h.tools, 'ctx_status', {}, { agent })
  ok('压缩失败被记为告警并在状态里可见', status.includes('安全阀压缩失败'), status.split('\n').filter((l) => l.includes('!')).join(' | '))
}

{
  // 无 requestContext 时用 assumedWindow 兜底
  const h = makeHost()
  plugin.apply(h.ctx, {
    mode: 1, dataDir: '/tmp/dsh-ctxmodes-deleg-3c', worldbook: { paths: [] },
    mode1: { hardLimitRatio: 0.5, emergencyRatio: 0.9, delegateCompaction: true, assumedWindow: 50 },
  })
  const session = { id: 's3c', snapshotEvents: () => [] }
  seedSession(h.emit, session)
  const agent = { session, inject: () => true }
  for (const fn of h.listeners.get('agent/pre-step') ?? []) {
    await fn({ agent, messages: [], turn: 2, step: 1, signal: new AbortController().signal }, async () => ({ kind: 'enter', messages: [] }))
  }
  ok('宿主不报窗口时用 assumedWindow 兜底', h.calls.length === 1, JSON.stringify(h.calls))
}

// ═══════════════════════════════════════════════
section('B. 引用式回灌（确定性）')

{
  const h = makeHost()
  plugin.apply(h.ctx, {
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
  plugin.apply(h.ctx, {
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
  plugin.apply(h.ctx, {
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
  plugin.apply(h.ctx, {
    mode: 1,
    dataDir: '/tmp/dsh-ctxmodes-deleg-14',
    worldbook: { paths: ['./test/fixtures/worldbook-example.json'], inject: true, defaultScanDepth: 4 },
  })
  const session = { id: 's14', snapshotEvents: () => [] }
  // 用「条目3」（TOP_OF_CHAT，关键词5）与「条目4」（AT_DEPTH，这是关键词）——
  // 它们走 agent.inject() 历史注入通道。
  // 「条目2」是 BEFORE_SYSTEM_PROMPT，走 systemPrompt 通道，不在本节断言范围内。
  h.emit('session/event', session, {
    type: 'user/message', seq: 0, time: 1,
    data: { role: 'user', content: '这里有关键词5', source: { kind: 'user' } },
  })
  const agent = { session, inject: (m) => { h.injected.push(m); return true } }
  for (const fn of h.listeners.get('agent/pre-step') ?? []) {
    await fn({ agent, messages: [], turn: 1, step: 1, signal: new AbortController().signal }, async () => ({ kind: 'enter', messages: [] }))
  }
  const hit = h.injected.find((m) => String(m?.content ?? '').includes('世界书:'))
  ok('关键词命中的条目被注入历史', Boolean(hit), JSON.stringify(h.injected).slice(0, 200))
  ok(
    '注入块标注了来源书与条目名',
    String(hit?.content ?? '').includes('世界书示例') && String(hit?.content ?? '').includes('条目3'),
    String(hit?.content ?? '').slice(0, 120),
  )
  ok('历史注入声明了来源 kind', hit?.source?.kind === 'dsh-context-modes', JSON.stringify(hit?.source))

  // 幂等：同一条目不重复注入
  const before = h.injected.length
  for (const fn of h.listeners.get('agent/pre-step') ?? []) {
    await fn({ agent, messages: [], turn: 1, step: 1, signal: new AbortController().signal }, async () => ({ kind: 'enter', messages: [] }))
  }
  ok('同一窗口内世界书不重复注入（幂等）', h.injected.length === before, `before=${before} after=${h.injected.length}`)
}

{
  // BEFORE_SYSTEM_PROMPT / AFTER_SYSTEM_PROMPT 走提示词层：用 section.text() 取值验证
  const h = makeHost()
  plugin.apply(h.ctx, {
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
  for (const fn of h.listeners.get('agent/pre-step') ?? []) {
    await fn({ agent, messages: [], turn: 1, step: 1, signal: new AbortController().signal }, async () => ({ kind: 'enter', messages: [] }))
  }
  const secBefore = h.sections.find((s) => s.name === 'dsh-context-modes/worldbook-before')
  const secAfter = h.sections.find((s) => s.name === 'dsh-context-modes/worldbook-after')
  const textBefore = typeof secBefore?.text === 'function' ? secBefore.text() : ''
  const textAfter = typeof secAfter?.text === 'function' ? secAfter.text() : ''
  ok('BEFORE_SYSTEM_PROMPT 条目进入提示词层', textBefore.includes('条目2'), textBefore.slice(0, 120))
  ok('AFTER_SYSTEM_PROMPT 常驻条目进入提示词层', textAfter.includes('这里是条目名称示例'), textAfter.slice(0, 120))
  ok('提示词层顺序为 before=-50 / after=150', secBefore?.order === -50 && secAfter?.order === 150, `${secBefore?.order}/${secAfter?.order}`)
}

// ═══════════════════════════════════════════════
console.log('\n══════════════════════════════════════')
console.log(`通过 ${pass} / 失败 ${fail}`)
if (failures.length) {
  console.log('\n失败清单：')
  for (const f of failures) console.log(`  ✘ ${f}`)
}
process.exit(fail === 0 ? 0 : 1)
