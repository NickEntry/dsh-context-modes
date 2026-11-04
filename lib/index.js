/**
 * index.js — 插件主体：上下文管理模式（全量保留 / 规则路由）+ 世界书。
 *
 * 三条实现原则：
 *  1. 只用宿主真实存在的通道，不猜 API。可选服务（ctx.compaction、ctx.tokenMeter）
 *     都做存在性检查，缺失时降级并在状态里如实标注。
 *  2. 所有注册都走 ctx.*，由 Cordis 在卸载时自动回收（不手写 removeListener）。
 *  3. 任何失败都不抛到宿主 —— 记日志 + 计入状态，让插件活着。
 */

import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'

import * as lorebook from './lorebook.js'
import * as router from './router.js'
import * as modes from './modes.js'
import * as watermark from './watermark.js'
import { installExtractiveBackend } from './extractive.js'

export const name = 'dsh-context-modes'

/**
 * 只声明真正硬依赖的服务。
 * ctx.compaction / ctx.tokenMeter 是可选能力，不写进 inject，
 * 否则便携安装里缺服务会让插件一直 pending。
 */
export const inject = ['systemPrompt', 'tools']

const DEFAULTS = {
  mode: 1,
  allowRuntimeSwitch: true,
  dataDir: '',
  worldbook: {
    enabled: true,
    paths: [],
    inject: true,
    defaultScanDepth: 4,
    unnamedLabel: '(未命名条目)',
  },
  mode1: {
    hardLimitRatio: 0.9,
    emergencyRatio: 0.98,
    delegateCompaction: true,
    assumedWindow: 0,
  },
  mode2: {
    smallThreshold: 2000,
    largeThreshold: 8000,
    hugeThreshold: 32000,
    truncateHead: 1000,
    truncateTail: 1000,
    descriptorMax: 60,
    injectAnchor: true,
    defaultForm: 'F1',
  },
  watermark: {
    // 触发确定性截断的比例
    pruneRatio: 0.7,
    // null = 退回 mode1.hardLimitRatio / mode1.emergencyRatio
    compactRatio: null,
    emergencyRatio: null,
    minGainRatio: 0.02,
    measure: 'auto',
    delegateInMode2: false,
    modes: { 1: true, 2: true },
  },
  backend: {
    // 压缩后端：host 用宿主自带的，extractive 在没有别的实现时接管，off 不管
    compaction: 'extractive',
    // 交给后端的基础配置（原样透传，键名与宿主一致）
    thresholdRatio: null,
    headroomTokens: null,
    retainRatio: null,
    retainTokens: null,
    maxTokens: null,
    auto: null,
  },
  metrics: {
    enabled: true,
    charsPerToken: 3.5,
  },
}

/** 深度合并（只合并普通对象，数组整体替换）。 */
function mergeConfig(base, patch) {
  if (!patch || typeof patch !== 'object') return base
  const out = Array.isArray(base) ? [...base] : { ...base }
  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined || v === null) continue
    if (
      v &&
      typeof v === 'object' &&
      !Array.isArray(v) &&
      base?.[k] &&
      typeof base[k] === 'object' &&
      !Array.isArray(base[k])
    ) {
      out[k] = mergeConfig(base[k], v)
    } else {
      out[k] = v
    }
  }
  return out
}

/** 解析数据目录：配置 > $DSH_HOME/context-modes > ~/.dsh/context-modes。 */
function resolveDataDir(config) {
  const explicit = String(config?.dataDir ?? '').trim()
  if (explicit) return explicit
  const home = String(process.env.DSH_HOME ?? '').trim()
  if (home) return path.join(home, 'context-modes')
  return path.join(os.homedir(), '.dsh', 'context-modes')
}

function ensureDir(dir) {
  try {
    fs.mkdirSync(dir, { recursive: true })
    return true
  } catch {
    return false
  }
}

/** 追加一行 JSONL，失败不抛。 */
function appendJsonl(file, obj) {
  try {
    fs.appendFileSync(file, `${JSON.stringify(obj)}\n`, 'utf8')
    return true
  } catch {
    return false
  }
}

/** 读取 JSONL（容忍坏行）。 */
function readJsonl(file) {
  try {
    const text = fs.readFileSync(file, 'utf8')
    const rows = []
    for (const line of text.split('\n')) {
      const t = line.trim()
      if (!t) continue
      try {
        rows.push(JSON.parse(t))
      } catch {
        /* 坏行跳过 */
      }
    }
    return rows
  } catch {
    return []
  }
}

/** 归档层：指针 → 原文，按内容寻址，永不自动删除。 */
class ArchiveStore {
  constructor(dir) {
    this.dir = dir
    this.blobsDir = path.join(dir, 'archive')
    this.indexFile = path.join(dir, 'archive-index.jsonl')
    this.index = new Map()
    ensureDir(this.blobsDir)
    for (const row of readJsonl(this.indexFile)) {
      if (row?.ref) this.index.set(row.ref, row)
    }
  }

  /** 写入时刻落盘（先存再决定形态，避免判断出错导致原文永久丢失）。 */
  put(entry, content) {
    try {
      if (!this.index.has(entry.ref)) {
        fs.writeFileSync(path.join(this.blobsDir, `${safeName(entry.ref)}.txt`), content, 'utf8')
        this.index.set(entry.ref, entry)
        appendJsonl(this.indexFile, entry)
      }
      return true
    } catch {
      return false
    }
  }

  get(ref) {
    const meta = this.index.get(ref)
    if (!meta) return null
    try {
      const content = fs.readFileSync(path.join(this.blobsDir, `${safeName(ref)}.txt`), 'utf8')
      return { meta, content }
    } catch {
      return null
    }
  }

  search(query, limit = 10) {
    const q = String(query ?? '').toLowerCase()
    const hits = []
    for (const meta of this.index.values()) {
      const hay = `${meta.descriptor} ${meta.path} ${meta.source} ${meta.ref}`.toLowerCase()
      if (!q || hay.includes(q)) hits.push(meta)
      if (hits.length >= limit) break
    }
    return hits
  }

  stat() {
    let tokens = 0
    let chars = 0
    for (const m of this.index.values()) {
      tokens += Number(m.tokens) || 0
      chars += Number(m.chars) || 0
    }
    return { entries: this.index.size, tokens, chars }
  }
}

function safeName(ref) {
  return String(ref).replace(/[^A-Za-z0-9._-]/g, '_')
}

/** 会话级状态：计量与重复读取计数。 */
class SessionState {
  constructor(session, sessionId) {
    this.sessionId = sessionId
    this.session = session
    this.events = []
    this.indexBuilt = false
    this.metrics = {
      promptTokens: 0,
      cachedTokens: 0,
      completionTokens: 0,
      turns: 0,
      toolCalls: 0,
      toolFailures: 0,
      forms: {},
      readsByPath: new Map(),
      fetches: 0,
      growthSamples: [],
    }
    this.lastUserText = ''
    this.injectedAnchors = new Set()
    this.lastWorldbookSignature = null
    // 水位线状态
    this.meterOk = true
    this.meterFailures = 0
    this.meterNote = ''
    this.surfaceGeneration = null
    this.invalidations = 0
    this.pruneRuns = 0
    this.pruneCharsRemoved = 0
    this.pruneIneffective = 0
    this.watermarkLast = null
    this.watermarkRatios = []
  }

  /**
   * 拉取全部历史事件。优先用我们自己的增量日志；
   * 若为空（插件在会话中途加载），退回 session.snapshotEvents()。
   * 后者在宿主里标记为 deprecated，所以只做一次并记一次告警。
   */
  ensureEvents(log) {
    if (this.indexBuilt) return
    this.indexBuilt = true
    if (this.events.length === 0 && this.session && typeof this.session.snapshotEvents === 'function') {
      try {
        const all = this.session.snapshotEvents()
        if (Array.isArray(all)) this.events = [...all]
        log('已通过 snapshotEvents() 回填历史（宿主标记该 API 为 deprecated，仅加载时用一次）')
      } catch (err) {
        log('snapshotEvents() 回填失败:', err?.message ?? err)
      }
    }
  }

  onEvent(event) {
    if (!event || typeof event.type !== 'string') return
    this.events.push(event)
    const d = event.data ?? {}
    switch (event.type) {
      case 'user/message':
        if (String(d?.source?.kind ?? '') === 'user') {
          this.lastUserText = lorebook.messageText(d)
        }
        break
      case 'turn/end':
        this.metrics.turns += 1
        break
      case 'assistant/message': {
        const u = d?.usage
        if (u) {
          this.metrics.promptTokens += Number(u.prompt_tokens ?? u.input_tokens ?? 0) || 0
          this.metrics.completionTokens += Number(u.completion_tokens ?? u.output_tokens ?? 0) || 0
          const cached = Number(
            u?.prompt_tokens_details?.cached_tokens ?? u?.cache_read_input_tokens ?? 0,
          )
          this.metrics.cachedTokens += cached || 0
        }
        break
      }
      case 'tool/call':
        this.metrics.toolCalls += 1
        break
      case 'tool/result':
        if (d?.message?.isError === true) this.metrics.toolFailures += 1
        break
      default:
        break
    }
  }

  growthPerTurn() {
    const s = this.metrics.growthSamples
    if (s.length < 2) return 0
    const n = Math.min(10, s.length - 1)
    return (s[s.length - 1] - s[s.length - 1 - n]) / n
  }

  snapshot() {
    const m = this.metrics
    return {
      growthPerTurn: this.growthPerTurn(),
      cacheHitRatio: m.promptTokens > 0 ? m.cachedTokens / m.promptTokens : 1,
      repeatReadRatio:
        m.readsByPath.size > 0
          ? [...m.readsByPath.values()].filter((c) => c > 1).length / m.readsByPath.size
          : 0,
      toolFailureRatio: m.toolCalls > 0 ? m.toolFailures / m.toolCalls : 0,
      fetchPerTurn: m.turns > 0 ? m.fetches / m.turns : 0,
    }
  }
}

/** 插件主体。 */
export function apply(ctx, rawConfig) {
  const config = mergeConfig(DEFAULTS, rawConfig)
  const dataDir = resolveDataDir(config)
  ensureDir(dataDir)

  // 水位线：新键优先，缺省时退回 mode1 的旧键（既有 profile 不必改写法）
  const wm = watermark.resolveWatermark(config.watermark, {
    hardLimitRatio: config.mode1?.hardLimitRatio,
    emergencyRatio: config.mode1?.emergencyRatio,
  })

  const state = {
    mode: clampMode(config.mode),
    archive: new ArchiveStore(dataDir),
    worldbook: { books: [], entries: [], warnings: [], errors: [], loadedAt: 0 },
    sessions: new Map(),
    counters: {
      routed: 0,
      routedByForm: { F1: 0, F2: 0, F3: 0, F4: 0, F5: 0 },
      anchorsInjected: 0,
      worldbookInjections: 0,
      safetyValveTriggers: 0,
      prunePasses: 0,
      pruneNodes: 0,
      pruneCharsRemoved: 0,
      watermarkHolds: 0,
    },
    backend: { attempted: false, installed: false, reason: '未尝试' },
    warnings: [],
    capabilities: {},
  }

  const log = (...a) => console.log('[dsh-context-modes]', ...a)

  // ---- 能力探测：缺失的服务不假装存在 ----
  state.capabilities = {
    compaction: typeof ctx?.compaction?.compactIfNeeded === 'function',
    tokenMeter: typeof ctx?.tokenMeter?.measure === 'function',
    pruner: typeof ctx?.toolResultPruner?.pruneSession === 'function',
    sessions: typeof ctx?.sessions?.get === 'function',
  }

  // ---- 世界书 ----
  loadWorldbook()

  function loadWorldbook() {
    const wb = config.worldbook
    if (!wb.enabled || !Array.isArray(wb.paths) || wb.paths.length === 0) {
      state.worldbook = {
        books: [],
        entries: [],
        warnings: wb.paths?.length ? [] : ['未配置世界书路径'],
        errors: [],
        loadedAt: Date.now(),
      }
      return state.worldbook
    }
    const res = lorebook.loadWorldbooks(wb.paths, { unnamedLabel: wb.unnamedLabel })
    state.worldbook = { ...res, loadedAt: Date.now() }
    for (const e of res.errors) log('世界书错误:', e)
    for (const w of res.warnings) log('世界书告警:', w)
    log(`世界书已加载：${res.books.length} 本 / ${res.entries.length} 条`)
    return state.worldbook
  }

  function matchWorldbook(history) {
    if (!config.worldbook.enabled || !config.worldbook.inject) {
      return { active: [], skipped: [], warnings: [] }
    }
    return lorebook.matchEntries(state.worldbook.entries, history, {
      defaultScanDepth: config.worldbook.defaultScanDepth,
    })
  }

  // ---- 系统提示词 ----
  // 用函数式 text，运行时切模式不需要重新注册（也就不会破坏缓存前缀）。
  if (typeof ctx?.systemPrompt?.section === 'function') {
    try {
      ctx.systemPrompt.section({
        name: 'dsh-context-modes/mode1',
        order: 100,
        text: () => (state.mode === 1 ? modes.SAFETY_VALVE_PROMPT : ''),
      })
      ctx.systemPrompt.section({
        name: 'dsh-context-modes/mode2',
        order: 101,
        text: () => (state.mode === 2 ? modes.RULE_ROUTING_PROMPT : ''),
      })
      ctx.systemPrompt.section({
        name: 'dsh-context-modes/worldbook-before',
        order: -50,
        text: () => renderWorldbookFor('beforeSystem'),
      })
      ctx.systemPrompt.section({
        name: 'dsh-context-modes/worldbook-after',
        order: 150,
        text: () => renderWorldbookFor('afterSystem'),
      })
    } catch (err) {
      state.warnings.push(`注册提示词片段失败: ${err?.message ?? err}`)
      log('注册提示词片段失败:', err?.message ?? err)
    }
  } else {
    state.warnings.push('ctx.systemPrompt.section 不可用，固定提示词与世界书注入被禁用')
  }

  /** 提示词层世界书：用最近一次命中的结果（每轮 pre-step 刷新）。 */
  let lastWorldbookHit = { active: [], skipped: [], warnings: [] }
  function renderWorldbookFor(bucketName) {
    if (!config.worldbook.inject) return ''
    const buckets = lorebook.bucketByPosition(lastWorldbookHit.active)
    const list = buckets[bucketName] ?? []
    if (list.length === 0) return ''
    return list.map((e) => lorebook.renderInjection(e)).join('\n\n')
  }

  // ---- 会话状态维护 ----
  function stateFor(session) {
    const sid = String(session?.id ?? 'unknown')
    let st = state.sessions.get(sid)
    if (!st) {
      st = new SessionState(session, sid)
      state.sessions.set(sid, st)
      log('登记会话', sid)
    }
    st.session = session
    return st
  }

  if (typeof ctx?.on === 'function') {
    ctx.on('session/event', (session, event) => {
      try {
        const st = stateFor(session)
        st.onEvent(event)
        // 压缩/截断会遮蔽 surface 上的历史 —— 包括我们注入的锚点与世界书。
        // 原始事件是 append-only，被遮蔽后仍在日志里，所以不能靠扫事件判断
        // 「锚点还在不在」；这里主动把去重记账清掉，下一轮重新注入。
        if (typeof event?.type === 'string' && event.type.startsWith('compaction/')) {
          invalidateSurfaceDedup(st, event.type)
        }
      } catch (err) {
        log('session/event 处理失败:', err?.message ?? err)
      }
    })
  }

  /** 清掉与 surface 位置绑定的去重记账。 */
  function invalidateSurfaceDedup(st, why) {
    if (st.injectedAnchors.size > 0 || st.lastWorldbookSignature !== null) {
      st.invalidations += 1
      log(`surface 变动（${why}），锚点与世界书去重记账已重置`)
    }
    st.injectedAnchors.clear()
    st.lastWorldbookSignature = null
  }

  // ---- 模式 2：写入时刻路由（tools/post-execute 是唯一合法改写点）----
  if (typeof ctx?.on === 'function') {
    ctx.on('tools/post-execute', async (exec, result, next) => {
      if (state.mode !== 2) return next()
      try {
        if (result?.isError === true) return next() // protected：失败结果永不路由
        const text = blocksToText(result?.content)
        if (!text) return next()
        const source = String(exec?.name ?? 'toolResult')
        const st = stateFor(exec?.agent?.session)

        // 重复读取计数：同一路径的第 2 次及以后读取 → F4
        const readPath = readTargetPath(exec)
        let readCount = 0
        if (readPath) {
          readCount = (st.metrics.readsByPath.get(readPath) ?? 0) + 1
          st.metrics.readsByPath.set(readPath, readCount)
        }

        const decision = router.route(
          {
            source: `toolResult:${source}`,
            text,
            path: readPath,
            readCount,
            protected: false,
          },
          config.mode2,
        )
        if (decision.form === 'F1') return next()

        const materialized = router.materialize(
          { source: `toolResult:${source}`, text, path: readPath },
          decision,
          { ...config.mode2, charsPerToken: config.metrics.charsPerToken },
        )
        const entry = router.makeArchiveEntry(
          { source: `toolResult:${source}`, text, path: readPath },
          materialized,
          { sessionId: st.sessionId, now: Date.now() },
        )
        state.archive.put(entry, text)
        state.counters.routed += 1
        state.counters.routedByForm[materialized.form] =
          (state.counters.routedByForm[materialized.form] ?? 0) + 1
        st.metrics.forms[materialized.form] = (st.metrics.forms[materialized.form] ?? 0) + 1
        log(
          `路由 ${source}${readPath ? `(${readPath}×${readCount})` : ''}: ` +
            `${decision.form} (${decision.reason}) → ${materialized.ref}`,
        )

        return {
          kind: 'accept',
          content: [{ type: 'text', text: materialized.text }],
        }
      } catch (err) {
        state.warnings.push(`post-execute 路由失败: ${err?.message ?? err}`)
        return next()
      }
    })
  }

  /** 从工具参数里取被读取/查看的目标路径，用于重复读取检测。 */
  function readTargetPath(exec) {
    const a = exec?.arguments
    if (!a || typeof a !== 'object') return ''
    for (const key of ['path', 'file_path', 'filePath', 'target', 'url']) {
      const v = a[key]
      if (typeof v === 'string' && v.trim()) return v.trim()
    }
    return ''
  }

  // ---- 每轮：世界书匹配 + 任务锚点 + 水位线 ----
  if (typeof ctx?.on === 'function') {
    // prepend：宿主的压力压缩也挂在这条事件上，先跑我们这一档，
    // 确定性截断把压力压下去之后，后面那一档就自然不触发了。
    const preStep = async (payload, next) => {
      try {
        const session = payload?.agent?.session
        const st = stateFor(session)
        st.ensureEvents(log)

        const history = recentHistory(st)
        lastWorldbookHit = matchWorldbook(history)

        if (config.worldbook.inject && typeof payload?.agent?.inject === 'function') {
          injectWorldbookIntoHistory(payload.agent, st)
        }

        // 任务锚点：任何掩码/截断/归档之后，必须在压缩后上下文注入当前任务陈述。
        // 内容从最后一条 user 消息直接截取，不自己概括（概括会引入偏差）。
        if (state.mode === 2 && config.mode2.injectAnchor && st.lastUserText) {
          const anchor = router.makeTaskAnchor(st.lastUserText)
          if (anchor && !anchorAlreadyPresent(st, anchor)) {
            payload.agent.inject?.({ content: anchor, source: { kind: 'dsh-context-modes' } })
            rememberAnchor(st, anchor)
            state.counters.anchorsInjected += 1
            log('注入任务锚点')
          }
        }

        // surface 换代（压缩替换过历史）说明位置问过的账全作废
        syncSurfaceGeneration(st, payload?.agent)

        await runWatermark(payload, st)

        st.metrics.growthSamples.push(estimatedUsed(st))
      } catch (err) {
        state.warnings.push(`pre-step 失败: ${err?.message ?? err}`)
      }
      return next()
    }
    try {
      ctx.on('agent/pre-step', preStep, { prepend: true })
    } catch {
      // 老版本 Cordis 不支持 options：退回普通注册，只是不再保证先于宿主那一档
      ctx.on('agent/pre-step', preStep)
    }
  }

  /** 用宿主的替换代数判断 surface 有没有被换过；宿主不给这个字段就跳过。 */
  function syncSurfaceGeneration(st, agent) {
    const gen = agent?.session?.surface?.replaceGeneration
    if (!Number.isFinite(gen)) return
    if (st.surfaceGeneration === null) {
      st.surfaceGeneration = gen
      return
    }
    if (gen !== st.surfaceGeneration) {
      st.surfaceGeneration = gen
      invalidateSurfaceDedup(st, `replaceGeneration ${gen}`)
    }
  }

  function recentHistory(st, limit = 60) {
    const out = []
    for (const ev of st.events.slice(-limit * 3)) {
      if (
        ev.type === 'user/message' ||
        ev.type === 'assistant/message' ||
        ev.type === 'tool/result'
      ) {
        out.push({
          role: ev.type.split('/')[0],
          content: lorebook.messageText(ev?.data?.message ?? ev?.data),
        })
      }
    }
    return out.slice(-limit)
  }

  function anchorAlreadyPresent(st, anchor) {
    // 主判据：插件自己的记账。inject() 产生的消息要等下一轮才落盘为
    // user/message，靠扫事件会有一个空窗期，导致同一锚点被重复注入。
    if (st.injectedAnchors.has(anchor)) return true
    // 次判据：事件扫描，覆盖「进程重启后回填历史」的情形
    const recent = st.events.slice(-6)
    if (recent.some((ev) => lorebook.messageText(ev?.data?.message ?? ev?.data).includes(anchor))) {
      st.injectedAnchors.add(anchor)
      return true
    }
    return false
  }

  function rememberAnchor(st, anchor) {
    st.injectedAnchors.add(anchor)
    // 锚点会随最后一条用户消息变化；只保留最近 8 条，避免无界增长
    if (st.injectedAnchors.size > 8) {
      const first = st.injectedAnchors.values().next().value
      st.injectedAnchors.delete(first)
    }
  }

  function injectWorldbookIntoHistory(agent, st) {
    const buckets = lorebook.bucketByPosition(lastWorldbookHit.active)
    const tail = [...buckets.topOfChat, ...buckets.bottomOfChat, ...buckets.atDepth]
    if (tail.length === 0) return
    // 只在窗口变化时注入，避免每步重复注入（幂等保护）
    const signature = tail.map((e) => e.id).join(',')
    if (st.lastWorldbookSignature === signature) return
    st.lastWorldbookSignature = signature
    for (const entry of tail) {
      try {
        agent.inject?.({
          content: lorebook.renderInjection(entry),
          source: { kind: 'dsh-context-modes' },
        })
        state.counters.worldbookInjections += 1
      } catch (err) {
        state.warnings.push(`世界书历史注入失败（${entry.label}）: ${err?.message ?? err}`)
      }
    }
    log(`世界书历史注入 ${tail.length} 条`)
  }

  function estimatedUsed(st) {
    let chars = 0
    for (const ev of st.events) {
      if (
        ev.type === 'user/message' ||
        ev.type === 'assistant/message' ||
        ev.type === 'tool/result'
      ) {
        chars += lorebook.messageText(ev?.data?.message ?? ev?.data).length
      }
    }
    return Math.round(chars / (config.metrics.charsPerToken || 3.5))
  }

  /**
   * 水位线：一轮一次。
   *
   * 先按当前用量定档；该截断就截断（不调模型，只切工具输出的中段）；
   * 截完重新取数再定一次档；仍然超线、且这一档允许委托时，
   * 才交给宿主的压缩后端（那一步才可能调模型）。
   */
  async function runWatermark(payload, st) {
    const cfg = wm.cfg
    if (!cfg.enabled || !cfg.modes[state.mode]) return
    const agent = payload?.agent
    const before = measureUsage(st, agent)
    if (!before.window) {
      st.watermarkLast = { ...before, rung: 'hold', note: '宿主未报窗口，水位线不生效', cfg }
      return
    }
    st.watermarkRatios.push(before.ratio)
    if (st.watermarkRatios.length > 50) st.watermarkRatios.shift()

    let rung = watermark.decide({ ratio: before.ratio, cfg })
    let after = before
    let prunedNodes = 0
    let gain = 0
    let gainNote = ''

    if (rung !== 'hold' && state.capabilities.pruner) {
      const res = safePrune(agent?.session)
      if (res && Array.isArray(res.pruned) && res.pruned.length > 0) {
        prunedNodes = res.pruned.length
        state.counters.prunePasses += 1
        state.counters.pruneNodes += prunedNodes
        state.counters.pruneCharsRemoved += Number(res.charsRemoved) || 0
        st.pruneRuns += 1
        st.pruneCharsRemoved += Number(res.charsRemoved) || 0
        after = measureUsage(st, agent, Number(res.charsRemoved) || 0)
        gain = watermark.gainOf(before.used, after.used)
        gainNote = `截断 ${prunedNodes} 个工具输出，省 ${(gain * 100).toFixed(1)}%`
        if (!watermark.gainAcceptable(gain, cfg)) {
          st.pruneIneffective += 1
          state.warnings.push(
            `截断收益 ${(gain * 100).toFixed(1)}% 低于 minGainRatio ` +
              `${(cfg.minGainRatio * 100).toFixed(1)}% —— 水位线在这条任务上没意义，` +
              `建议调高 pruneRatio 或关掉确定性截断`,
          )
        }
        rung = watermark.decide({ ratio: after.ratio, cfg })
      }
    }

    st.watermarkLast = { ...after, rung, cfg, before, prunedNodes, gain, note: gainNote }

    if (rung === 'hold') {
      state.counters.watermarkHolds += 1
      return
    }
    log(`水位线：${watermark.describeDecision({ ...after, rung, cfg, note: gainNote })}`)

    if (!watermark.mayDelegate({ rung, mode: state.mode, cfg })) return
    if (state.mode === 1 && config.mode1.delegateCompaction === false) return
    if (!state.capabilities.compaction) return

    state.counters.safetyValveTriggers += 1
    const trigger = watermark.triggerFor(rung)
    try {
      await ctx.compaction.compactIfNeeded(
        agent,
        trigger,
        payload?.signal ?? new AbortController().signal,
      )
    } catch (err) {
      state.warnings.push(`压缩委托失败（${trigger}）：${err?.message ?? err}`)
    }
  }

  /**
   * 取当前用量。优先宿主 token meter（可能锚定在真实 usage 上），
   * 失败或没装就退回字符估算 —— 两条路都要说清是哪一条。
   * @param {number} knownDropChars 本步已知被截掉的字符数（估算路径下用来折算）
   */
  function measureUsage(st, agent, knownDropChars = 0) {
    const window = resolveWindow(agent)
    if (!window) return { used: 0, window: 0, ratio: 0, source: 'none' }

    if (wm.cfg.measure !== 'estimate' && st.meterOk && state.capabilities.tokenMeter) {
      try {
        const m = ctx.tokenMeter.measure(agent.session)
        const total = Number(m?.totalTokens)
        if (Number.isFinite(total) && total > 0) {
          return {
            used: total,
            window,
            ratio: total / window,
            source: meterSourceLabel(m?.baseline?.kind),
          }
        }
      } catch (err) {
        // 已知故障：meter 的适配器少一个方法会抛 TypeError。
        // 只降级一次，之后不再每步都试，也不刷日志。
        st.meterOk = false
        st.meterFailures += 1
        st.meterNote = `token meter 调用失败，已改用字符估算：${err?.message ?? err}`
        state.warnings.push(st.meterNote)
      }
    }

    const cpt = config.metrics.charsPerToken || 3.5
    const dropped = knownDropChars > 0 ? Math.round(knownDropChars / cpt) : 0
    const used = Math.max(0, estimatedUsed(st) - dropped)
    return {
      used,
      window,
      ratio: used / window,
      source: `estimate${dropped > 0 ? '/prune-adjusted' : ''}${st.meterOk ? '' : '/meter-failed'}`,
    }
  }

  /** 确定性截断：不调模型，只把过大的工具输出换成「头 + 省略标记 + 尾」。 */
  function safePrune(session) {
    if (!session) return null
    try {
      return ctx.toolResultPruner.pruneSession(session)
    } catch (err) {
      state.warnings.push(`截断失败：${err?.message ?? err}`)
      return null
    }
  }

  /**
   * 说清这一步的用量是从哪来的。
   * 0.2.2 起 token meter 多了一种 baseline：'none'（没有任何锚可用）。
   * 它和 'estimated'（自身启发式）不是一回事，别混成一句写。
   */
  function meterSourceLabel(kind) {
    if (kind === 'usage') return 'meter/usage'
    if (kind === 'none') return 'meter/no-baseline'
    return 'meter/heuristic'
  }

  function resolveWindow(agent) {
    try {
      const rc = agent?.session?.requestContext?.()
      if (rc?.contextWindow) return Number(rc.contextWindow)
    } catch {
      /* ignore */
    }
    return Number(config.mode1.assumedWindow ?? 0) || 0
  }

  // ---- 工具面 ----
  registerTools()

  function registerTools() {
    if (typeof ctx?.tools?.register !== 'function') {
      state.warnings.push('ctx.tools.register 不可用，工具面未注册')
      return
    }
    const T = (name, description, properties, required, run) => {
      try {
        ctx.tools.register({
          name,
          description,
          parameters: { type: 'object', additionalProperties: false, properties },
          output: {
            schema: {
              type: 'object',
              additionalProperties: true,
              properties: { text: { type: 'string' } },
            },
            render: (_args, value) => [{ type: 'text', text: String(value?.text ?? '') }],
          },
          async execute(args, exec) {
            const text = await run(args ?? {}, exec)
            return { text: String(text ?? '') }
          },
        })
      } catch (err) {
        state.warnings.push(`注册工具 ${name} 失败: ${err?.message ?? err}`)
      }
    }

    T(
      'ctx_mode',
      '查看或切换上下文管理模式（1 全量保留 / 2 规则路由）。切换只影响当前进程，不写盘。',
      {
        mode: { type: 'number', description: '要切换到的模式号（1-2）。省略则只查看当前模式。' },
        reason: { type: 'string', description: '切换原因，写入日志。' },
      },
      [],
      async (args) => {
        if (args.mode == null) return describeModes()
        if (!config.allowRuntimeSwitch) return '运行时切换被禁用（allowRuntimeSwitch=false）'
        const next = clampMode(args.mode)
        const prev = state.mode
        state.mode = next
        appendJsonl(path.join(dataDir, 'mode-switch.jsonl'), {
          at: Date.now(),
          from: prev,
          to: next,
          reason: String(args.reason ?? ''),
        })
        return `模式已切换：${MODE_LINE(prev)} → ${MODE_LINE(next)}\n${modes.MODE_SUMMARY[next]}\n${capabilityNotes()}`
      },
    )

    T(
      'ctx_status',
      '查看插件运行状态：模式、计量、健康度、能力探测、归档统计。',
      {},
      [],
      async () => {
        const lines = []
        lines.push(`当前模式：${MODE_LINE(state.mode)}`)
        lines.push(modes.MODE_SUMMARY[state.mode])
        lines.push('')
        const arch = state.archive.stat()
        lines.push(`数据目录：${dataDir}`)
        lines.push(`归档：${arch.entries} 条 / ${arch.tokens} tok / ${arch.chars} 字`)
        lines.push(`世界书：${state.worldbook.books.length} 本 / ${state.worldbook.entries.length} 条`)
        lines.push('')
        lines.push('计数：')
        for (const [k, v] of Object.entries(state.counters)) {
          lines.push(`  ${k} = ${typeof v === 'object' ? JSON.stringify(v) : v}`)
        }
        lines.push('')
        lines.push(watermarkNotes())
        lines.push('')
        lines.push(capabilityNotes())
        if (state.warnings.length) {
          lines.push('')
          lines.push(`告警 ${state.warnings.length} 条（最近 10）：`)
          for (const w of state.warnings.slice(-10)) lines.push(`  ! ${w}`)
        }
        lines.push('')
        lines.push('会话：')
        if (state.sessions.size === 0) lines.push('  （尚无）')
        for (const [sid, st] of state.sessions) {
          const health = modes.healthReport(st.snapshot())
          const m = st.metrics
          lines.push(`  ${sid}: 轮=${m.turns} 健康=${health.verdict}`)
          lines.push(
            `      计量 prompt=${m.promptTokens} cached=${m.cachedTokens}` +
              ` completion=${m.completionTokens} 工具=${m.toolCalls} 失败=${m.toolFailures}` +
              ` 回灌=${m.fetches}`,
          )
          lines.push(`      形态 ${JSON.stringify(m.forms)}`)
          lines.push(
            `      水位线 ${watermark.describeDecision(st.watermarkLast)}` +
              `｜截断 ${st.pruneRuns} 次 / ${st.pruneCharsRemoved} 字` +
              `｜surface 重置 ${st.invalidations} 次` +
              (st.pruneIneffective ? `｜无效截断 ${st.pruneIneffective} 次` : '') +
              (st.meterOk ? '' : `｜meter 失败 ${st.meterFailures} 次`),
          )
          if (st.meterNote) lines.push(`      ! ${st.meterNote}`)
          for (const row of health.rows) {
            if (row.level === 'green') continue
            lines.push(`      ${row.level.toUpperCase()} ${row.name} = ${row.value}`)
            const action = modes.RED_ACTIONS[row.name]
            if (action) lines.push(`         → ${action}`)
          }
        }
        return lines.join('\n')
      },
    )

    T(
      'fetch_archive',
      '按引用取回归档原文，追加到上下文尾部（确定性：ref 存在则必然返回完整原文）。',
      { ref: { type: 'string', description: '归档引用号，如 ref#1a2b-3c', required: true } },
      ['ref'],
      async (args, exec) => {
        const ref = String(args.ref ?? '').trim()
        const hit = state.archive.get(ref)
        if (!hit) return `ref 不存在：${ref}（引用式回灌不做相似度匹配，不做模糊查找）`
        const st = stateFor(exec?.agent?.session)
        st.metrics.fetches += 1
        const ok = exec?.agent?.inject?.({
          content: `[归档原文 ${ref} | ${hit.meta.tokens} tok | ${hit.meta.source}]\n${hit.content}`,
          source: { kind: 'dsh-context-modes' },
        })
        return `已取回 ${ref}（${hit.content.length} 字）${ok === false ? '；注入失败' : '，已追加到尾部'}`
      },
    )

    T(
      'search_archive',
      '搜索归档，返回指针列表（不返回全文）。',
      {
        query: { type: 'string', description: '关键词', required: true },
        limit: { type: 'number', description: '返回条数上限，默认 10' },
      },
      ['query'],
      async (args) => {
        const hits = state.archive.search(String(args.query ?? ''), Number(args.limit ?? 10) || 10)
        if (hits.length === 0) return '无命中（归档为空或关键词不匹配）'
        return hits
          .map((h) => `${h.ref} | ${h.tokens}tok | ${h.source} | ${h.form} | ${h.descriptor}`)
          .join('\n')
      },
    )

    T('archive_stat', '归档统计：条目数 / 总 token / 总字数。', {}, [], async () => {
      const s = state.archive.stat()
      return `归档 ${s.entries} 条 / ${s.tokens} tok / ${s.chars} 字（永不自动删除）`
    })

    T(
      'worldbook_status',
      '查看世界书加载与匹配状态；可选传入一段文本做干跑匹配。',
      {
        probe: { type: 'string', description: '干跑文本：按 scanDepth 规则对这段文本做一次匹配（可选）' },
        reload: { type: 'boolean', description: '是否重新从磁盘加载世界书（默认 false）' },
      },
      [],
      async (args) => {
        if (args.reload === true) loadWorldbook()
        const lines = []
        lines.push(
          `世界书：${state.worldbook.books.length} 本 / ${state.worldbook.entries.length} 条` +
            `（加载于 ${new Date(state.worldbook.loadedAt).toISOString()}）`,
        )
        for (const b of state.worldbook.books) {
          lines.push(`  《${b.name || '(未命名)'}》 ${b.entryCount} 条 enabled=${b.enabled}`)
        }
        if (state.worldbook.errors.length) {
          lines.push('错误：')
          for (const e of state.worldbook.errors) lines.push(`  ! ${e}`)
        }
        if (state.worldbook.warnings.length) {
          lines.push(`告警 ${state.worldbook.warnings.length} 条（最近 5）：`)
          for (const w of state.worldbook.warnings.slice(-5)) lines.push(`  ! ${w}`)
        }
        if (args.probe != null) {
          const res = lorebook.matchEntries(state.worldbook.entries, [String(args.probe)], {
            defaultScanDepth: config.worldbook.defaultScanDepth,
          })
          lines.push('')
          lines.push(`干跑匹配（scanDepth=${config.worldbook.defaultScanDepth}）：`)
          lines.push(lorebook.describeMatch(res))
        }
        lines.push('')
        lines.push(`字段支持：${lorebook.POSITIONS.join(' | ')}`)
        return lines.join('\n')
      },
    )

    T('ctx_help', '说明两个模式的分工与选择方式（只读）。', {}, [], async () => describeModes())
  }

  function describeModes() {
    const lines = []
    lines.push(`当前模式：${MODE_LINE(state.mode)}`)
    lines.push('')
    for (const m of [1, 2]) {
      lines.push(`${modes.MODE_LABEL[m]}${m === state.mode ? '  ← 当前' : ''}`)
      lines.push(`  ${modes.MODE_SUMMARY[m]}`)
    }
    lines.push('')
    lines.push('选择判据：')
    lines.push('  任务预计轮数 × 每轮 token < 窗口 × 0.85 ?')
    lines.push('    是 → 模式 1（不要因为「应该压缩」而压缩）')
    lines.push('    否 → 内容类型可预判？')
    lines.push('      是（大量工具输出、大文件、日志）→ 模式 2')
    lines.push('      否 → 本插件当前只提供 1/2 两档；继续长跑需要宿主或后续版本提供语义层决策')
    lines.push('')
    lines.push('用 ctx_mode 切换，例如：ctx_mode({ mode: 2, reason: "工具输出占大头" })')
    lines.push('')
    lines.push(capabilityNotes())
    return lines.join('\n')
  }

  function capabilityNotes() {
    const c = state.capabilities
    const miss = []
    if (!c.compaction) miss.push('ctx.compaction（委托压缩 不可用）')
    if (!c.tokenMeter) miss.push('ctx.tokenMeter（用量改为字符估算）')
    if (!c.pruner) miss.push('ctx.toolResultPruner（确定性截断 不可用）')
    const backend = `压缩后端：${state.backend.installed ? '提取式（本插件接管）' : state.backend.reason}`
    if (miss.length === 0) return `${backend}\n能力探测：全部通道可用。`
    return `${backend}\n能力探测：缺失 ${miss.length} 项\n  - ${miss.join('\n  - ')}`
  }

  /** 水位线状态块。 */
  function watermarkNotes() {
    const cfg = wm.cfg
    const out = []
    out.push(
      `水位线：${cfg.enabled ? '启用' : '关闭'}｜取数 ${cfg.measure}｜` +
        `截断 ${(cfg.pruneRatio * 100).toFixed(1)}% / 委托 ${(cfg.compactRatio * 100).toFixed(1)}% / ` +
        `紧急 ${(cfg.emergencyRatio * 100).toFixed(1)}%`,
    )
    if (cfg.compactRatio === Number(config.mode1?.hardLimitRatio) || cfg.emergencyRatio === Number(config.mode1?.emergencyRatio)) {
      out.push('  档位来自旧键 mode1.hardLimitRatio / emergencyRatio（未显式配置 watermark.compactRatio）')
    }
    out.push(`  模式 2 委托压缩：${cfg.delegateInMode2 ? '允许' : '不允许（本模式只做确定性截断）'}`)
    for (const c of wm.coerce) out.push(`  ! 配置已收敛：${c}`)
    return out.join('\n')
  }

  log(
    `已加载｜模式=${state.mode}｜世界书 ${state.worldbook.entries.length} 条｜` +
      `归档 ${state.archive.stat().entries} 条｜compaction=${state.capabilities.compaction}` +
      `｜pruner=${state.capabilities.pruner}｜水位线=${wm.cfg.enabled ? 'on' : 'off'}`,
  )
  for (const c of wm.coerce) log(`水位线配置已收敛：${c}`)

  // ---- 压缩后端（可选，异步）----
  // 只在没有别的实现时接管；失败不抛，只改状态，让插件活着。
  if (config.backend?.compaction === 'extractive') {
    state.backend = { attempted: true, installed: false, reason: '接管中…' }
    installExtractiveBackend({ ctx, config, log })
      .then((res) => {
        state.backend = { attempted: true, ...res }
        log(`压缩后端：${res.reason}`)
      })
      .catch((err) => {
        state.backend = { attempted: true, installed: false, reason: `接管异常：${err?.message ?? err}` }
        log('压缩后端接管异常:', err?.message ?? err)
      })
  }
}

function clampMode(v) {
  const n = Number(v)
  if (!Number.isFinite(n)) return 1
  return Math.min(2, Math.max(1, Math.trunc(n)))
}

function MODE_LINE(m) {
  return `${m}（${modes.MODE_LABEL[m]}）`
}

/** ContentBlock[] → 文本。 */
function blocksToText(blocks) {
  if (!Array.isArray(blocks)) return ''
  return blocks
    .map((b) => {
      if (b == null) return ''
      if (typeof b === 'string') return b
      if (b.type === 'text') return String(b.text ?? '')
      return ''
    })
    .join('')
}

export default { name, inject, apply }
