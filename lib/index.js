/**
 * index.js — 插件主体：上下文管理模式（全量保留 / 规则路由）+ 世界书。
 *
 * 三条实现原则：
 *  1. 可选服务（compaction、tokenMeter、toolResultPruner）只用 ctx.get() 取，
 *     不写成 ctx.xxx 属性访问 —— Cordis 对未声明 inject 的服务访问会直接抛错。
 *     取不到时降级，并在状态里如实标注。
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
import * as tokenizer from './tokenizer.js'
import { COMPACTION_MARK, DEFAULT_COMPACTION_PROMPT } from './compaction-prompt.js'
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
    // 受管目录：默认 $dataDir/worldbook，目录里的 *.json 全部自动加载
    dir: '',
    inject: true,
    defaultScanDepth: 4,
    unnamedLabel: '(未命名条目)',
    // 子 AGENT（session.header.origin='subagent'）用哪几本世界书：
    // inherit=true 时在主 AGENT 的 paths 之上追加 subagent.paths；
    // inherit=false 时子 AGENT 只用 subagent.paths。
    subagent: { inherit: true, paths: [] },
    // 按 agentPreset 精确指定：{ coding: { inherit: false, paths: [...] } }
    presets: {},
  },
  mode1: {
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
    // 软水位线：到线后让本轮自然结束，轮末压缩
    softRatio: 0.55,
    // 硬水位线：到线后先压缩，压不动就停任务
    hardRatio: 0.65,
    // 100% 对应的窗口；0 = 用宿主上报的窗口
    windowTokens: 1048576,
    measure: 'auto',
    delegateInMode2: false,
    modes: { 1: true, 2: true },
  },
  tokenizer: {
    enabled: true,
    // 空 = $dataDir/tokenizer.json
    path: '',
    // 缺失时自动下载（DeepSeek-V3 tokenizer.json）；空字符串关闭
    autoDownload:
      'https://huggingface.co/deepseek-ai/DeepSeek-V4.1-Flash-1017/resolve/main/tokenizer.json',
    // 每条消息除正文外的结构开销（角色、分隔符）
    messageOverheadTokens: 4,
  },
  customPrompt: {
    // 面板里编辑的自定义系统提示词；空内容不注入
    enabled: true,
    // 空 = $dataDir/system-prompt.txt
    file: '',
  },
  compactionPrompt: {
    // 压缩请求（purpose=compaction）用的判据；空内容不注入
    enabled: true,
    // 空 = $dataDir/compaction-prompt.txt
    file: '',
    // append：追加到宿主固定指令之后；replace：替换宿主指令
    mode: 'append',
    // 文件不存在时写入默认判据（删除文件才会重新种）
    seedDefault: true,
  },
  backend: {
    // 压缩后端：host 用宿主自带的，extractive 在没有别的实现时接管，off 不管
    compaction: 'host',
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

/** 允许任意键的对象：值不做形状校验，原样保留。 */
const OPEN_OBJECTS = new Set(['worldbook.presets'])

/**
 * 纯对象判断：数组与 null 都不算。
 * @param {unknown} value 待判断的值
 * @returns {boolean} 是普通对象时为 true
 */
function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * 删掉未知配置项，并把类型不符的值换回默认值。
 *
 * DEFAULTS 里没有的键一律丢弃并告警：新版本加的参数被旧版本读到时不改变行为。
 * 默认值为 null 的项是「原样透传给宿主的空位」，接受任意值。
 * @param {object} node 待清洗的节点，原地修改
 * @param {object} defaults 同层默认值
 * @param {string[]} path 当前路径前缀
 * @param {string[]} warnings 告警收集器
 */
function pruneAndCoerce(node, defaults, path, warnings) {
  for (const key of Object.keys(node)) {
    const full = [...path, key].join('.')
    if (!Object.hasOwn(defaults, key)) {
      delete node[key]
      warnings.push(`未知配置项 ${full} 已忽略`)
      continue
    }
    const def = defaults[key]
    const value = node[key]
    if (def === null || OPEN_OBJECTS.has(full)) continue
    if (Array.isArray(def)) {
      if (!Array.isArray(value)) {
        node[key] = [...def]
        warnings.push(`${full} 应为数组，已回落到默认值`)
      }
      continue
    }
    if (isPlainObject(def)) {
      if (!isPlainObject(value)) {
        node[key] = structuredClone(def)
        warnings.push(`${full} 应为对象，已回落到默认值`)
        continue
      }
      pruneAndCoerce(value, def, [...path, key], warnings)
      continue
    }
    const expected = typeof def
    if (typeof value !== expected) {
      node[key] = def
      warnings.push(`${full} 应为 ${expected}，实际是 ${value === null ? 'null' : typeof value}，已回落到默认值`)
      continue
    }
    if (expected === 'number' && !Number.isFinite(value)) {
      node[key] = def
      warnings.push(`${full} 不是有限数字，已回落到默认值`)
    }
  }
}

/** 只保留非空字符串的路径数组，其余元素丢弃并告警。 */
function cleanPathList(list, at, warnings) {
  const out = []
  for (const item of list ?? []) {
    if (typeof item === 'string' && item.trim()) out.push(item)
    else warnings.push(`${at} 里的 ${JSON.stringify(item)} 不是非空字符串，已忽略`)
  }
  return out
}

/**
 * 跨字段校验：单看每个字段都合法、放在一起却讲不通的组合。
 * 矛盾时整组回落到默认值，而不是挑一个改成能跑的样子。
 * @param {object} config 已清洗的配置，原地修改
 * @param {string[]} warnings 告警收集器
 */
function checkConfigCombinations(config, warnings) {
  const wm = config.watermark
  const okRatio = (v) => Number.isFinite(v) && v > 0 && v <= 1
  if (!okRatio(wm.softRatio) || !okRatio(wm.hardRatio) || wm.softRatio >= wm.hardRatio) {
    warnings.push(
      `watermark.softRatio (${wm.softRatio}) 与 hardRatio (${wm.hardRatio}) 必须满足 0 < soft < hard <= 1，已回落到默认 0.55 / 0.65`,
    )
    wm.softRatio = DEFAULTS.watermark.softRatio
    wm.hardRatio = DEFAULTS.watermark.hardRatio
  }
  if (!['auto', 'meter', 'estimate'].includes(wm.measure)) {
    warnings.push(`watermark.measure "${wm.measure}" 不是 auto / meter / estimate，已回落到 auto`)
    wm.measure = 'auto'
  }

  const m2 = config.mode2
  if (!(m2.smallThreshold < m2.largeThreshold && m2.largeThreshold < m2.hugeThreshold)) {
    warnings.push(
      `mode2 的 small/large/hugeThreshold (${m2.smallThreshold}/${m2.largeThreshold}/${m2.hugeThreshold}) 必须严格递增，已回落到默认值`,
    )
    m2.smallThreshold = DEFAULTS.mode2.smallThreshold
    m2.largeThreshold = DEFAULTS.mode2.largeThreshold
    m2.hugeThreshold = DEFAULTS.mode2.hugeThreshold
  }
  if (m2.defaultForm !== 'F1' && m2.defaultForm !== 'F2') {
    warnings.push(`mode2.defaultForm "${m2.defaultForm}" 不是 F1 / F2，已回落到 F1`)
    m2.defaultForm = 'F1'
  }

  if (!['host', 'extractive', 'off'].includes(config.backend.compaction)) {
    warnings.push(`backend.compaction "${config.backend.compaction}" 不是 host / extractive / off，已回落到 host`)
    config.backend.compaction = 'host'
  }
  if (config.mode !== 1 && config.mode !== 2) {
    warnings.push(`mode ${config.mode} 不是 1 / 2，已回落到 1`)
    config.mode = 1
  }

  const wb = config.worldbook
  wb.paths = cleanPathList(wb.paths, 'worldbook.paths', warnings)
  wb.subagent.paths = cleanPathList(wb.subagent.paths, 'worldbook.subagent.paths', warnings)
  for (const [name, spec] of Object.entries(wb.presets ?? {})) {
    if (!isPlainObject(spec)) {
      delete wb.presets[name]
      warnings.push(`worldbook.presets.${name} 应为对象，已忽略`)
      continue
    }
    if (spec.paths !== undefined) {
      spec.paths = cleanPathList(spec.paths, `worldbook.presets.${name}.paths`, warnings)
    }
  }
}

/**
 * 把用户配置归一化成一份可用的配置。
 *
 * 缺失项用默认值补全；类型不符回落到默认值；未知项忽略；单看合法但组合矛盾时
 * 整组回落。只有根节点根本不是对象才算不可用，那种情况按默认配置继续跑，
 * 并把原因记进 errors。
 * @param {unknown} raw cordis.yml 传进来的原始配置
 * @returns {{config: object, warnings: string[], errors: string[]}}
 */
export function normalizeConfig(raw) {
  const warnings = []
  const errors = []
  if (raw !== undefined && raw !== null && !isPlainObject(raw)) {
    errors.push(`配置根节点必须是对象，实际是 ${Array.isArray(raw) ? 'array' : typeof raw}；已按默认配置运行`)
    return { config: structuredClone(DEFAULTS), warnings, errors }
  }
  const config = mergeConfig(structuredClone(DEFAULTS), raw ?? {})
  pruneAndCoerce(config, DEFAULTS, [], warnings)
  checkConfigCombinations(config, warnings)
  return { config, warnings, errors }
}

/** 解析数据目录：配置 > $DSH_HOME/context-modes > ~/.dsh/context-modes。 */
function resolveDataDir(config) {
  const explicit = String(config?.dataDir ?? '').trim()
  if (explicit) return explicit
  const home = String(process.env.DSH_HOME ?? '').trim()
  if (home) return path.join(home, 'context-modes')
  return path.join(os.homedir(), '.dsh', 'context-modes')
}

/**
 * 合并多个 AbortSignal：任一触发即中止。
 * Node 18 没有 AbortSignal.any，这里自己拼一份。
 * @param {...AbortSignal} signals 待合并的信号
 * @returns {AbortSignal} 合并后的信号
 */
function mergeSignals(...signals) {
  const live = signals.filter((signal) => signal !== undefined && signal !== null)
  if (live.length === 1) return live[0]
  if (typeof AbortSignal.any === 'function') return AbortSignal.any(live)
  const controller = new AbortController()
  for (const signal of live) {
    if (signal.aborted) {
      controller.abort()
      break
    }
    signal.addEventListener('abort', () => controller.abort(), { once: true })
  }
  return controller.signal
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
    this.agent = null
    this.events = []
    // seq → 事件，按 seq 取当前 surface 节点对应的原文，用于 tokenizer 计数
    this.bySeq = new Map()
    // seq → 已算出的 token 数（surface 节点一旦出现内容就固定，可直接缓存）
    this.tokenBySeq = new Map()
    this.tokenizeStats = { counted: 0, reused: 0 }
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
    this.worldbookHit = { active: [], skipped: [], warnings: [] }
    // 水位线状态
    this.meterOk = true
    this.meterFailures = 0
    this.meterNote = ''
    this.surfaceGeneration = null
    this.invalidations = 0
    this.watermarkLast = null
    this.watermarkRatios = []
    this.lastMeasure = null
    this.softArmed = false
    this.stage = 'hold'
    // 压缩调度状态
    this.pendingCompact = null
    this.compacting = false
    this.compactRuns = 0
    this.compactNoops = 0
    this.compactErrors = 0
    this.compactNote = ''
    this.compactSuppressedAt = null
  }

  /**
   * 拉取全部历史事件。优先用我们自己的增量日志；
   * 若为空（插件在会话中途加载），退回 session.snapshotEvents()。
   * 后者在宿主里标记为 deprecated，所以只做一次并记一次告警。
   */
  ensureEvents(log) {
    if (this.indexBuilt) return
    this.indexBuilt = true
    if (!this.session || typeof this.session.snapshotEvents !== 'function') return
    try {
      // 插件可能在会话中途加载：此时监听器已收到若干新事件，但更早的历史还没进
      // bySeq。必须无条件回填一次，否则选压缩区间时 bySeq 是空的。
      const all = this.session.snapshotEvents()
      if (!Array.isArray(all)) return
      const merged = new Map()
      for (const ev of all) {
        if (typeof ev?.seq === 'number') merged.set(ev.seq, ev)
      }
      // 监听器收到、但快照还没包含的最新事件
      for (const ev of this.events) {
        if (typeof ev?.seq === 'number' && !merged.has(ev.seq)) merged.set(ev.seq, ev)
      }
      this.bySeq = merged
      this.events = [...merged.values()].sort((a, b) => a.seq - b.seq)
      log('已通过 snapshotEvents() 回填历史（宿主标记该 API 为 deprecated，仅加载时用一次）')
    } catch (err) {
      log('snapshotEvents() 回填失败:', err?.message ?? err)
    }
  }

  onEvent(event) {
    if (!event || typeof event.type !== 'string') return
    this.events.push(event)
    if (typeof event.seq === 'number') this.bySeq.set(event.seq, event)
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
  const normalized = normalizeConfig(rawConfig)
  const config = normalized.config
  const dataDir = resolveDataDir(config)
  if (!ensureDir(dataDir)) {
    normalized.warnings.push(
      `数据目录不可写：${dataDir}（归档、世界书覆盖、自定义提示词都会退化为不可用）`,
    )
  }

  const wm = watermark.resolveWatermark(config.watermark)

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
      watermarkHolds: 0,
    },
    backend: { attempted: false, installed: false, reason: '未尝试' },
    customPrompt: { text: '', path: '', savedAt: 0 },
    customPromptOrder: -10000,
    compactionPrompt: { text: '', path: '', savedAt: 0, mode: 'append' },
    warnings: [
      ...normalized.warnings,
      ...normalized.errors.map((e) => `配置错误：${e}`),
    ],
    capabilities: {},
  }

  const log = (...a) => console.log('[dsh-context-modes]', ...a)

  /**
   * 可选服务只从这里取。
   * Cordis 对「未在 inject 里声明」的服务属性访问会直接抛
   * `cannot get property "xxx" without inject`；ctx.get 是它的免注入读取口。
   * @param {string} name 服务名
   * @returns {unknown} 服务实例，缺失时 undefined
   */
  const service = (name) => {
    if (typeof ctx?.get === 'function') {
      try {
        const found = ctx.get(name)
        if (found !== undefined) return found
      } catch {
        // 落到下面的属性读取（离线 mock 与老宿主都走这里）
      }
    }
    try {
      return ctx?.[name]
    } catch {
      // 真 Cordis 对未 inject 的服务访问会抛错：当作缺失
      return undefined
    }
  }

  // ---- 能力探测：缺失的服务不假装存在 ----
  function refreshCapabilities(engine) {
    const compaction = engine ?? state.compactionEngine ?? service('compaction')
    state.capabilities = {
      compaction: typeof compaction?.compactIfNeeded === 'function',
      compactionNow: typeof compaction?.compactNow === 'function',
      compactionRegion: typeof compaction?.compactRegion === 'function',
      tokenMeter: typeof service('tokenMeter')?.measure === 'function',
      sessions: typeof service('sessions')?.get === 'function',
    }
  }
  refreshCapabilities()

  /**
   * 取压缩引擎。
   * web profile 把 compaction-basic 挂在 agent 的 preset scope 里（root 是 disabled），
   * 所以必须从 agent 的 scoped ctx 取，而不是 root 的 ctx.get。
   * @param {object} agent 宿主 agent
   * @returns {object|undefined} 压缩服务
   */
  function compactionFor(agent) {
    if (state.agentCompaction) return state.agentCompaction
    try {
      const scoped = agent?.ctx?.get?.('compaction')
      if (scoped) return scoped
    } catch {
      // scope 里没有：继续找
    }
    try {
      const viaPresets = service('agentPresets')?.serviceFor?.(agent, 'compaction')
      if (viaPresets) return viaPresets
    } catch {
      // 老宿主没有这个入口
    }
    return service('compaction')
  }

  // ---- tokenizer：异步加载，缺失时退回宿主 meter / 字符估算 ----
  const tokenPath = String(config.tokenizer.path ?? '').trim() || path.join(dataDir, 'tokenizer.json')
  state.tokenizer = {
    status: 'idle',
    ready: false,
    counter: null,
    info: null,
    error: '',
    downloaded: false,
    loadedAt: 0,
    path: tokenPath,
  }
  // 下载是唯一可能跑很久的异步工作：插件被卸载时中止它，避免关停之后还在写盘。
  const tokenizerAbort = new AbortController()
  if (typeof ctx?.effect === 'function') {
    ctx.effect(() => () => tokenizerAbort.abort(), 'context-modes: tokenizer download')
  }
  // 加载失败只改状态，不让它变成未处理的 rejection。
  void loadTokenizer().catch((err) => {
    state.tokenizer.status = 'error'
    state.tokenizer.error = String(err?.message ?? err)
    state.warnings.push(`tokenizer 加载异常：${state.tokenizer.error}`)
  })

  function readTextFile(file) {
    try {
      return fs.readFileSync(file, 'utf8')
    } catch {
      return null
    }
  }

  /**
   * 下载文本，超时与插件停止任一触发都中止。
   * @param {string} url 下载地址
   * @param {AbortSignal} [outer] 插件卸载信号
   * @returns {Promise<string|null>} 文本，失败或中止时 null
   */
  async function downloadText(url, outer) {
    if (typeof fetch !== 'function') return null
    try {
      const res = await fetch(url, {
        redirect: 'follow',
        signal: outer === undefined ? AbortSignal.timeout(120_000) : mergeSignals(AbortSignal.timeout(120_000), outer),
      })
      if (!res.ok) {
        state.warnings.push(`tokenizer 下载失败：HTTP ${res.status}`)
        return null
      }
      return await res.text()
    } catch (err) {
      if (outer?.aborted) {
        log('tokenizer 下载已取消（插件停止）')
        return null
      }
      state.warnings.push(`tokenizer 下载失败：${err?.message ?? err}`)
      return null
    }
  }

  /** 加载 tokenizer.json（缺失且配置了 autoDownload 时先拉一次）。 */
  async function loadTokenizer() {
    const t = state.tokenizer
    if (!config.tokenizer.enabled) {
      t.status = 'disabled'
      return
    }
    t.status = 'loading'
    try {
      let text = readTextFile(tokenPath)
      if (text == null && config.tokenizer.autoDownload) {
        t.status = 'downloading'
        text = await downloadText(String(config.tokenizer.autoDownload), tokenizerAbort.signal)
        if (text && !tokenizerAbort.signal.aborted) {
          try {
            fs.writeFileSync(tokenPath, text, 'utf8')
            t.downloaded = true
          } catch (err) {
            state.warnings.push(`tokenizer 缓存写盘失败：${err?.message ?? err}`)
          }
        }
      }
      if (tokenizerAbort.signal.aborted) return
      if (text == null) {
        t.status = 'missing'
        t.error = `未找到 ${tokenPath}`
        log(`tokenizer 未就绪：${t.error}（用量改用宿主 meter / 字符估算）`)
        return
      }
      const made = tokenizer.createCounter(JSON.parse(text))
      if (!made.ok) {
        t.status = 'error'
        t.error = made.error
        log('tokenizer 不可用:', made.error)
        return
      }
      t.counter = made.count
      t.info = made.info
      t.ready = true
      t.status = 'ready'
      t.loadedAt = Date.now()
      t.error = ''
      log(
        `tokenizer 就绪：词表 ${made.info.vocabSize} / merges ${made.info.merges} / ` +
          `特殊标记 ${made.info.addedTokens}（${made.info.preTokenizer}）`,
      )
    } catch (err) {
      t.status = 'error'
      t.error = String(err?.message ?? err)
      log('tokenizer 加载失败:', t.error)
    }
  }

  // ---- 世界书 ----
  // ---- 自定义系统提示词（面板编辑，注入在最前面）----
  const customPromptPath =
    String(config.customPrompt.file ?? '').trim() || path.join(dataDir, 'system-prompt.txt')
  state.customPrompt = {
    text: readTextFile(customPromptPath) ?? '',
    path: customPromptPath,
    savedAt: 0,
  }

  /** 空内容（或关闭）时返回空串，宿主不会为它生成提示词片段。 */
  function customPromptText() {
    if (config.customPrompt.enabled === false) return ''
    const text = String(state.customPrompt.text ?? '')
    return text.trim() ? text : ''
  }

  /**
   * 自定义提示词要排在 system prompt 最前面。
   * 宿主的「You are an AI agent powered by DeepSeek Harness.」是命名档位
   * HARNESS_IDENTITY（当前 -1000）；这里读它的实际值再往前挪一位，
   * 这样宿主以后调整该常量也不会把我们的内容甩到后面。
   * 读不到命名档位的老宿主退回 -10000。
   * @returns {number} 本段使用的 order
   */
  function customPromptOrder() {
    try {
      const identity = ctx.systemPrompt?.getSectionOrder?.('HARNESS_IDENTITY')
      if (Number.isFinite(identity)) return Math.min(-10000, identity - 1)
    } catch {
      // 老宿主没有命名档位 API：用固定值
    }
    return -10000
  }

  /**
   * 保存自定义提示词：空内容删除文件（等价于停止注入）。
   * @param {string} text 面板提交的原文
   * @returns {{ok:true}|{ok:false,error:string}}
   */
  function saveCustomPrompt(text) {
    const value = String(text ?? '')
    if (value.length > 256 * 1024) return { ok: false, error: '内容太长（超过 256KB）' }
    try {
      if (value.trim()) {
        fs.writeFileSync(customPromptPath, value, 'utf8')
      } else {
        try {
          fs.unlinkSync(customPromptPath)
        } catch {
          // 文件本来就不存在：空内容本来就是「不注入」
        }
      }
    } catch (err) {
      return { ok: false, error: String(err?.message ?? err) }
    }
    state.customPrompt = { text: value, path: customPromptPath, savedAt: Date.now() }
    log(value.trim() ? '自定义系统提示词已保存' : '自定义系统提示词已清空（不再注入）')
    return { ok: true }
  }

  function customPromptView() {
    return {
      enabled: config.customPrompt.enabled !== false,
      active: customPromptText().length > 0,
      text: state.customPrompt.text ?? '',
      path: customPromptPath,
      savedAt: state.customPrompt.savedAt,
    }
  }

  // ---- 压缩判据（只作用于 purpose=compaction 的那次请求）----
  const compactionPromptPath =
    String(config.compactionPrompt.file ?? '').trim() ||
    path.join(dataDir, 'compaction-prompt.txt')
  const compactionModePath = `${compactionPromptPath}.mode`

  // 文件不存在才种默认值；保存空内容会写成空文件，不会被重新种回来
  if (config.compactionPrompt.seedDefault !== false && !fs.existsSync(compactionPromptPath)) {
    try {
      ensureDir(path.dirname(compactionPromptPath))
      fs.writeFileSync(compactionPromptPath, `${DEFAULT_COMPACTION_PROMPT}\n`, 'utf8')
    } catch (err) {
      state.warnings.push(`压缩判据默认文件写入失败：${err?.message ?? err}`)
    }
  }

  const storedCompactionMode = String(readTextFile(compactionModePath) ?? '').trim()
  state.compactionPrompt = {
    text: readTextFile(compactionPromptPath) ?? '',
    path: compactionPromptPath,
    savedAt: 0,
    mode:
      storedCompactionMode === 'replace' || storedCompactionMode === 'append'
        ? storedCompactionMode
        : config.compactionPrompt.mode === 'replace'
          ? 'replace'
          : 'append',
  }

  /** 压缩判据文本；空内容返回空串（不注入）。 */
  function compactionPromptText() {
    if (config.compactionPrompt.enabled === false) return ''
    const value = String(state.compactionPrompt.text ?? '')
    return value.trim() ? value : ''
  }

  /**
   * 保存压缩判据。空内容写空文件（保留文件，避免下次启动被当成"缺失"重新种）。
   * @param {string} text 面板提交的原文
   * @param {string} mode append | replace
   * @returns {{ok:true}|{ok:false,error:string}}
   */
  function saveCompactionPrompt(text, mode) {
    const value = String(text ?? '')
    if (value.length > 512 * 1024) return { ok: false, error: '内容太长（超过 512KB）' }
    const nextMode = mode === 'replace' ? 'replace' : 'append'
    try {
      fs.writeFileSync(compactionPromptPath, value, 'utf8')
      fs.writeFileSync(compactionModePath, nextMode, 'utf8')
    } catch (err) {
      return { ok: false, error: String(err?.message ?? err) }
    }
    state.compactionPrompt = {
      text: value,
      path: compactionPromptPath,
      savedAt: Date.now(),
      mode: nextMode,
    }
    log(value.trim() ? `压缩判据已保存（${nextMode}）` : '压缩判据已清空（不再注入）')
    return { ok: true }
  }

  function compactionPromptView() {
    return {
      enabled: config.compactionPrompt.enabled !== false,
      active: compactionPromptText().length > 0,
      text: state.compactionPrompt.text ?? '',
      path: compactionPromptPath,
      mode: state.compactionPrompt.mode,
      savedAt: state.compactionPrompt.savedAt,
    }
  }

  /**
   * 把判据注入到压缩请求的最后一条 user 指令里。
   * 只改这一条消息，前面的 system/tools/历史保持原样，KV 缓存前缀不受影响。
   * @param {object} options LLM 请求
   * @returns {void}
   */
  function applyCompactionPrompt(options) {
    const text = compactionPromptText()
    if (!text) return
    const messages = options?.messages
    if (!Array.isArray(messages) || messages.length === 0) return
    const last = messages[messages.length - 1]
    if (!last || last.role !== 'user') return
    const current = lorebook.messageText(last)
    if (current.includes(COMPACTION_MARK)) return
    const body =
      state.compactionPrompt.mode === 'replace'
        ? `${COMPACTION_MARK}\n${text}\n\n只输出检查点正文；不要调用工具；不要提到这次压缩。`
        : `${current}\n\n${COMPACTION_MARK}\n${text}`
    options.messages = [
      ...messages.slice(0, -1),
      { role: 'user', content: [{ type: 'text', text: body }] },
    ]
  }

  // ---- 世界书 ----
  const overridesFile = path.join(dataDir, 'worldbook-overrides.json')
  let overrides = readOverrides()
  // 每本书对「主 AGENT / 子 AGENT」的启用状态（面板里的两个开关）
  const targetsFile = path.join(dataDir, 'worldbook-targets.json')
  let bookTargets = readTargets()
  loadWorldbook()

  /** 世界书条目的稳定键：同一路径同一 id 的条目跨重启保持同一条。 */
  function entryKey(entry) {
    return `${entry.sourcePath ?? ''}|${entry.id ?? ''}|${entry.name ?? ''}|${entry.position ?? ''}`
  }

  /** 读取 UI 里做过的条目开关（不改用户的世界书 JSON 文件）。 */
  function readOverrides() {
    try {
      const json = JSON.parse(fs.readFileSync(overridesFile, 'utf8'))
      return json && typeof json === 'object' ? json : {}
    } catch {
      return {}
    }
  }

  function writeOverrides() {
    try {
      fs.writeFileSync(overridesFile, `${JSON.stringify(overrides, null, 2)}\n`, 'utf8')
      return true
    } catch (err) {
      state.warnings.push(`世界书覆盖写盘失败: ${err?.message ?? err}`)
      return false
    }
  }

  /** 读取每本书的 AGENT / SUBAGENT 开关。 */
  function readTargets() {
    try {
      const json = JSON.parse(fs.readFileSync(targetsFile, 'utf8'))
      return json && typeof json === 'object' ? json : {}
    } catch {
      return {}
    }
  }

  function writeTargets() {
    try {
      fs.writeFileSync(targetsFile, `${JSON.stringify(bookTargets, null, 2)}\n`, 'utf8')
      return true
    } catch (err) {
      state.warnings.push(`世界书归属写盘失败: ${err?.message ?? err}`)
      return false
    }
  }

  /** 默认归属：只挂在 subagent.paths 里的书默认只给子 AGENT。 */
  function defaultBookScope(filePath) {
    const key = path.resolve(String(filePath ?? ''))
    const subOnly = (config.worldbook.subagent?.paths ?? [])
      .map((p) => path.resolve(String(p)))
      .includes(key)
    return subOnly ? { main: false, subagent: true } : { main: true, subagent: true }
  }

  /** 一本书对主/子 AGENT 的当前归属（用户开关优先于默认值）。 */
  function bookScope(filePath) {
    const defaults = defaultBookScope(filePath)
    const stored = bookTargets[path.resolve(String(filePath ?? ''))] ?? {}
    return {
      main: typeof stored.main === 'boolean' ? stored.main : defaults.main,
      subagent: typeof stored.subagent === 'boolean' ? stored.subagent : defaults.subagent,
    }
  }

  /** 受管目录：导入的世界书放这里，目录内所有 .json 自动加载。 */
  function worldbookDir() {
    const configured = String(config.worldbook.dir ?? '').trim()
    return configured || path.join(dataDir, 'worldbook')
  }

  /** 列出受管目录里的世界书文件（按文件名排序）。 */
  function listWorldbookDir() {
    const dir = worldbookDir()
    ensureDir(dir)
    try {
      return fs
        .readdirSync(dir)
        .filter((name) => name.toLowerCase().endsWith('.json'))
        .sort()
        .map((name) => path.join(dir, name))
    } catch {
      return []
    }
  }

  /** 需要加载的全部世界书路径：受管目录 + 主 AGENT + 子 AGENT + 各预设。 */
  function allWorldbookPaths() {
    const set = new Set()
    for (const p of listWorldbookDir()) set.add(p)
    const add = (list) => {
      for (const p of list ?? []) {
        const s = String(p ?? '').trim()
        if (s) set.add(s)
      }
    }
    add(config.worldbook.paths)
    add(config.worldbook.subagent?.paths)
    for (const spec of Object.values(config.worldbook.presets ?? {})) add(spec?.paths)
    return [...set]
  }

  function loadWorldbook() {
    const wb = config.worldbook
    const paths = allWorldbookPaths()
    if (!wb.enabled || paths.length === 0) {
      state.worldbook = {
        books: [],
        entries: [],
        warnings: paths.length ? [] : [`未配置世界书路径（也可以把 JSON 放进 ${worldbookDir()}）`],
        errors: [],
        loadedAt: Date.now(),
        paths,
      }
      return state.worldbook
    }
    const res = lorebook.loadWorldbooks(paths, { unnamedLabel: wb.unnamedLabel })
    const entries = res.entries.map((entry) => {
      const key = entryKey(entry)
      return { ...entry, key, enabled: overrides[key]?.enabled === false ? false : entry.enabled }
    })
    state.worldbook = { ...res, entries, loadedAt: Date.now(), paths }
    for (const e of res.errors) log('世界书错误:', e)
    for (const w of res.warnings) log('世界书告警:', w)
    log(`世界书已加载：${res.books.length} 本 / ${entries.length} 条（路径 ${paths.length} 个）`)
    return state.worldbook
  }

  /**
   * 某个会话该看哪几本世界书。
   * 预设精确匹配优先，其次子 AGENT，最后主 AGENT；
   * 默认（inherit=true）都是「主 AGENT 的书 + 自己的书」。
   * @param {object} session 宿主会话
   * @returns {Set<string>} 路径集合
   */
  function worldbookPathsFor(session) {
    const wb = config.worldbook
    const base = [...listWorldbookDir(), ...(wb.paths ?? []).map(String)]
    const isSubagent = session?.header?.origin === 'subagent' || session?.header?.parentSession != null
    const preset = String(session?.header?.agentPreset ?? '')
    const spec = preset ? wb.presets?.[preset] : undefined
    let wanted
    if (spec) {
      const own = (spec.paths ?? []).map(String)
      wanted = spec.inherit === false ? own : [...base, ...own]
    } else if (isSubagent) {
      const sub = wb.subagent ?? {}
      const own = (sub.paths ?? []).map(String)
      wanted = sub.inherit === false ? own : [...base, ...own]
    } else {
      wanted = base
    }
    // 每本书的 AGENT / SUBAGENT 开关最后过滤一遍
    const out = new Set()
    for (const p of wanted) {
      const scope = bookScope(p)
      if (isSubagent ? scope.subagent : scope.main) out.add(p)
    }
    return out
  }

  /** 按会话过滤出参与匹配的条目。 */
  function entriesForSession(session) {
    const paths = worldbookPathsFor(session)
    return state.worldbook.entries.filter(
      (entry) => !entry.sourcePath || paths.size === 0 || paths.has(entry.sourcePath),
    )
  }

  function matchWorldbook(history, session) {
    if (!config.worldbook.enabled || !config.worldbook.inject) {
      return { active: [], skipped: [], warnings: [] }
    }
    return lorebook.matchEntries(entriesForSession(session), history, {
      defaultScanDepth: config.worldbook.defaultScanDepth,
    })
  }

  // ---- 系统提示词 ----
  // 用函数式 text，运行时切模式不需要重新注册（也就不会破坏缓存前缀）。
  if (typeof ctx?.systemPrompt?.section === 'function') {
    try {
      // 自定义提示词排在最前（比世界书 before 的 -50 更靠前）
      const promptOrder = customPromptOrder()
      state.customPromptOrder = promptOrder
      ctx.systemPrompt.section({
        name: 'dsh-context-modes/custom-prompt',
        order: promptOrder,
        text: () => customPromptText(),
      })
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
        text: (context) => renderWorldbookFor('beforeSystem', context?.session),
      })
      ctx.systemPrompt.section({
        name: 'dsh-context-modes/worldbook-after',
        order: 150,
        text: (context) => renderWorldbookFor('afterSystem', context?.session),
      })
    } catch (err) {
      state.warnings.push(`注册提示词片段失败: ${err?.message ?? err}`)
      log('注册提示词片段失败:', err?.message ?? err)
    }
  } else {
    state.warnings.push('ctx.systemPrompt.section 不可用，固定提示词与世界书注入被禁用')
  }

  /** 落在对话历史里的位置：这些条目进不了系统提示词。 */
  const HISTORY_POSITIONS = new Set(['TOP_OF_CHAT', 'BOTTOM_OF_CHAT', 'AT_DEPTH'])

  /**
   * 该条目是否走提示词层。
   *
   * 只有「常驻且位置在系统提示词前后」的条目能确定落进提示词；其余（关键词
   * 条目、以及任何指定落在对话历史里的条目）都由 pre-step 写进本轮请求。
   * 这条判据在两条通道间二选一，保证不重不漏。
   * @param {object} entry 归一化条目
   * @returns {boolean} 走提示词层为 true
   */
  function wantsPrompt(entry) {
    if (entry.constantActive !== true) return false
    return !HISTORY_POSITIONS.has(entry.position)
  }

  /**
   * 提示词层世界书：只渲染常驻条目，且在本次 assemble 时就地计算。
   *
   * 不能读 st.worldbookHit —— 宿主先调 systemPrompt.assemble()，之后才发
   * agent/pre-step（agent-loop/src/agent.ts:295 早于 :297）。读这份缓存，
   * 提示词拿到的永远是上一轮的命中，首轮为空。
   *
   * 常驻条目（constantActive）不看历史，就地算即得正确结果，首轮也成立。
   * 关键词条目与历史位置的条目由 pre-step 注入本轮请求（见
   * takeWorldbookHistoryMessages），这里不渲染，两条通道因此不会重复。
   */
  function renderWorldbookFor(bucketName, session) {
    if (!config.worldbook.inject || !session) return ''
    const st = state.sessions.get(String(session.id ?? ''))
    if (!st) return ''
    const hit = matchWorldbook(recentHistory(st), session)
    const list = lorebook.bucketByPosition(hit.active.filter((h) => wantsPrompt(h.entry)))[bucketName] ?? []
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
        // 软水位线：本轮自然结束 → 轮末压缩（compaction/* 事件不在这里做任何事）
        if (event?.type === 'turn/end' && st.softArmed && !st.pendingCompact) {
          st.softArmed = false
          st.pendingCompact = {
            stage: 'soft',
            ratio: st.lastMeasure?.ratio ?? 0,
            since: Date.now(),
          }
        }
      } catch (err) {
        log('session/event 处理失败:', err?.message ?? err)
      }
    })

    // agent 进入空闲后执行压缩：compactNow 需要真正空闲的 agent（runMaintenance），
    // 这是唯一能在轮与轮之间安全压缩的时机。
    ctx.on('agent/status', ({ agent, status } = {}) => {
      if (status !== 'idle' || !agent?.session) return
      const st = stateFor(agent.session)
      st.agent = agent
      if (!st.pendingCompact) return
      // 压缩自己会兜住错误；这里再挂一层，避免提前返回路径上的异常变成未处理的 rejection。
      void flushCompaction(st).catch((err) => {
        state.warnings.push(`轮末压缩异常：${err?.message ?? err}`)
      })
    })

    // 软水位线：本轮即将收尾，趁 turn 还开着做轮内压缩（turn-stopping 允许 compactRegion）
    ctx.on('agent/turn-stopping', async ({ agent } = {}) => {
      if (!agent?.session) return
      const st = stateFor(agent.session)
      st.agent = agent
      if (st.softArmed && !st.pendingCompact) {
        st.pendingCompact = { stage: 'soft', ratio: st.lastMeasure?.ratio ?? 0, since: Date.now() }
      }
      if (st.pendingCompact) await compactInline(st, agent)
    })

    // 压缩请求：只在 purpose=compaction 时改写最后一条指令，前缀保持原样
    ctx.on('llm/stream', (options, next) => {
      try {
        if (options?.purpose === 'compaction') applyCompactionPrompt(options)
      } catch (err) {
        state.warnings.push(`压缩判据注入失败：${err?.message ?? err}`)
      }
      return next()
    }, { prepend: true })
  }

  /**
   * 执行一次待办压缩。
   *
   * 调用 compactNow（等价于 /compact），成功后 surface 变短。
   * 只用于 agent 真正空闲时；轮内走 compactInline。
   * @param {object} st 会话状态
   * @returns {Promise<void>}
   */
  async function flushCompaction(st) {
    if (st.compacting || !st.pendingCompact) return
    const agent = st.agent
    if (!agent || agent.status !== 'idle') return
    const engine = compactionFor(agent)
    state.agentCompaction = engine
    refreshCapabilities(engine)
    const pending = st.pendingCompact

    // 同一份 surface 上「没有可压缩区间」只试一次，等下一个事件再试
    const gen = Number(agent.session?.surface?.contentGeneration ?? agent.session?.surface?.replaceGeneration) || 0
    if (st.compactSuppressedAt === gen) {
      st.pendingCompact = null
      return
    }

    const compaction = engine
    if (typeof compaction?.compactNow !== 'function') {
      state.warnings.push('ctx.compaction.compactNow 不可用，水位线压缩无法执行')
      st.pendingCompact = null
      return
    }

    // 模式 2 承诺全程 extractive：只有接管了提取式后端、或显式允许时才走摘要压缩
    if (state.mode === 2 && !wm.cfg.delegateInMode2 && !state.backend.installed) {
      st.compactNote = '模式 2 未启用压缩（delegateInMode2=false）'
      log(st.compactNote)
      st.pendingCompact = null
      return
    }

    st.compacting = true
    try {
      const controller = new AbortController()
      const result = await compaction.compactNow(agent, controller.signal)
      if (result == null) {
        st.compactNoops += 1
        st.compactSuppressedAt = gen
        st.compactNote = '没有可安全压缩的区间'
        log(`水位线压缩（${pending.stage}）：没有可安全压缩的区间`)
      } else {
        st.compactRuns += 1
        state.counters.safetyValveTriggers += 1
        st.compactNote =
          `已压缩 ${result.shadowedSeqs.length} 个 surface 节点` +
          `（约 ${result.shadowedTokenCount} tok）`
        log(
          `水位线压缩（${pending.stage}）完成：` +
            `遮蔽 ${result.shadowedSeqs.length} 个 surface 节点，约 ${result.shadowedTokenCount} tok`,
        )
      }
      st.pendingCompact = null
    } catch (err) {
      st.compactErrors += 1
      st.compactNote = `压缩失败：${err?.message ?? err}`
      state.warnings.push(st.compactNote)
      // busy 时保留待办，等下一次空闲；其他错误清掉，避免每个空闲都重试
      if (err?.code !== 'busy') st.pendingCompact = null
    } finally {
      st.compacting = false
    }
  }

  /** 清掉与 surface 位置绑定的去重记账。 */
  /**
   * 选一段可安全压缩的区间：system 头之外，到「最后一条 user 消息之前」为止。
   * 边界落在轮次之间，所以不会拆散 assistant tool-call 与 tool/result 对。
   * @param {object} st 会话状态
   * @param {object} session 宿主会话
   * @returns {{start:number,end:number}|null} 位置区间
   */
  function selectCompactionRange(st, session) {
    const nodes = session?.surface?.nodes
    if (!Array.isArray(nodes) || nodes.length < 4) return null
    // 区间两端都跳过 system 节点：宿主只接受「system 头之外、消息区间」的压缩
    let first = 0
    while (first < nodes.length && st.bySeq.get(nodes[first])?.type === 'system/message') first += 1
    if (first >= nodes.length) return null
    let lastUser = -1
    for (let i = nodes.length - 1; i >= first; i -= 1) {
      const ev = st.bySeq.get(nodes[i])
      if (ev?.type === 'user/message') {
        lastUser = i
        break
      }
    }
    if (lastUser <= first + 1) return null
    let endIdx = lastUser - 1
    while (endIdx > first && st.bySeq.get(nodes[endIdx])?.type === 'system/message') endIdx -= 1
    if (endIdx <= first) return null
    return { start: nodes[first], end: nodes[endIdx] }
  }

  /**
   * 轮内压缩：在 pre-step / turn-stopping 里直接调 compactRegion。
   * 不依赖 agent 空闲，因此不会被排队消息抢成 busy。
   * @param {object} st 会话状态
   * @param {object} agent 宿主 agent
   * @returns {Promise<boolean>} 是否完成了一次压缩
   */
  async function compactInline(st, agent) {
    if (st.compacting || !st.pendingCompact) return false
    const compaction = state.agentCompaction ?? compactionFor(agent)
    if (typeof compaction?.compactRegion !== 'function') {
      state.warnings.push('agent scope 里没有 ctx.compaction.compactRegion，轮内压缩无法执行')
      st.pendingCompact = null
      return false
    }
    const range = selectCompactionRange(st, agent.session)
    if (!range) {
      st.compactNoops += 1
      st.compactNote = '没有可安全压缩的区间（不足一轮）'
      st.pendingCompact = null
      log(`轮内压缩：${st.compactNote}`)
      return false
    }
    const stage = st.pendingCompact.stage
    st.compacting = true
    try {
      const result = await compaction.compactRegion(
        range.start,
        range.end,
        agent,
        new AbortController().signal,
      )
      st.compactRuns += 1
      state.counters.safetyValveTriggers += 1
      st.compactNote =
        `已压缩 ${result.shadowedSeqs.length} 个 surface 节点（约 ${result.shadowedTokenCount} tok）`
      st.pendingCompact = null
      st.softArmed = false
      st.compactInlineFailedAt = null
      log(`轮内压缩（${stage}）完成：${st.compactNote}`)
      return true
    } catch (err) {
      st.compactErrors += 1
      st.compactNote = `轮内压缩失败：${err?.message ?? err}`
      state.warnings.push(st.compactNote)
      // 保留待办：轮末 idle 时用 compactNow 再试一次（后端自己选合法区间）
      st.compactInlineFailedAt =
        Number(agent.session?.surface?.contentGeneration ?? agent.session?.surface?.replaceGeneration) || 0
      return false
    } finally {
      st.compacting = false
    }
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
        // 归档没落盘就不能路由：指针会指向取不回来的原文，模型拿到的是死链接。
        if (!state.archive.put(entry, text)) {
          state.warnings.push(`归档写入失败，${source} 保持原文`)
          return next()
        }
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
    // prepend：宿主的压力压缩也挂在这条事件上；先跑我们的水位线判定，
    // 轮内压缩成功之后表面变短，后面那一档就不会再触发。
    const preStep = async (payload, next) => {
      let st
      try {
        const agent = payload?.agent
        const session = agent?.session
        st = stateFor(session)
        st.agent = agent
        st.ensureEvents(log)
        state.agentCompaction = compactionFor(agent)
        refreshCapabilities(state.agentCompaction)

        // 上一轮遗留的压缩待办：在轮内边界直接做，不等 agent 空闲
        if (st.pendingCompact && st.compactInlineFailedAt !== surfaceGeneration(session)) {
          await compactInline(st, agent)
        }

        // 本轮刚 claim 的用户消息还没落盘（session.append 在 step() 里才做），
        // 所以要显式拼进扫描窗口，否则关键词对不上用户刚说的那句话。
        const claimed = Array.isArray(payload?.messages) ? payload.messages : []
        const history = [
          ...recentHistory(st),
          ...claimed.map((m) => ({ role: 'user', content: lorebook.messageText(m) })),
        ]
        st.worldbookHit = matchWorldbook(history, session)

        // 关键词条目在这里只算出命中，真正的注入在 decision.messages 里做
        // （见本函数末尾）—— inject() 排的是下一次 pre-step，赶不上本次请求。

        // 任务锚点：任何掩码/截断/归档之后，必须在压缩后上下文注入当前任务陈述。
        // 内容从最后一条 user 消息直接截取，不自己概括（概括会引入偏差）。
        if (state.mode === 2 && config.mode2.injectAnchor && st.lastUserText) {
          const anchor = router.makeTaskAnchor(st.lastUserText)
          if (anchor && !anchorAlreadyPresent(st, anchor)) {
            agent.inject?.({ content: anchor, source: { kind: 'dsh-context-modes' } })
            rememberAnchor(st, anchor)
            state.counters.anchorsInjected += 1
            log('注入任务锚点')
          }
        }

        // surface 换代（压缩替换过历史）说明位置问过的账全作废
        syncSurfaceGeneration(st, agent)

        const verdict = await runWatermark(payload, st)

        // 硬水位线：在发起本次模型请求之前先压缩（轮内边界，compactRegion 合法），
        // 不再 cancel 轮次 —— cancel 会让排队消息立刻开下一轮，compactNow 永远 busy。
        // 压缩失败也不停任务：留待轮末 idle 时用 compactNow 再试一次，避免把会话卡死。
        if (verdict?.action === 'compact') {
          const ok =
            st.compactInlineFailedAt === surfaceGeneration(session)
              ? false
              : await compactInline(st, agent)
          if (!ok) {
            state.warnings.push(
              `水位线压缩未完成（${(verdict.ratio * 100).toFixed(1)}%），继续本轮，轮末再试`,
            )
          }
        }

        st.metrics.growthSamples.push(st.lastMeasure?.used ?? estimatedUsed(st))
      } catch (err) {
        state.warnings.push(`pre-step 失败: ${err?.message ?? err}`)
      }
      const decision = await next()
      // 世界书必须在本次请求里生效，所以改写 decision.messages，而不是 inject()。
      if (st && config.worldbook.inject && decision?.kind === 'enter') {
        try {
          const extra = takeWorldbookHistoryMessages(st)
          if (extra.length > 0) {
            return { ...decision, messages: [...extra, ...decision.messages] }
          }
        } catch (err) {
          state.warnings.push(`世界书历史注入失败: ${err?.message ?? err}`)
        }
      }
      return decision
    }
    try {
      ctx.on('agent/pre-step', preStep, { prepend: true })
    } catch {
      // 老版本 Cordis 不支持 options：退回普通注册，只是不再保证先于宿主那一档
      ctx.on('agent/pre-step', preStep)
    }
  }

  /** 用宿主的替换代数判断 surface 有没有被换过；宿主不给这个字段就跳过。 */
  function surfaceGeneration(session) {
    return Number(session?.surface?.contentGeneration ?? session?.surface?.replaceGeneration) || 0
  }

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
      // 插件自己注入的世界书与锚点不进扫描窗口：否则关键词会在下一轮命中
      // 自己写进去的正文，来回激活。
      const source = ev?.data?.message?.source ?? ev?.data?.source
      if (source && source.kind === 'dsh-context-modes') continue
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

  /**
   * 历史通道条目 → 本轮请求。
   *
   * 宿主没有「往本次请求里插消息」的通道，能改的只有 agent/pre-step 返回的
   * decision.messages。agent.inject() 的语义是排队给**下一次** pre-step，
   * 所以不用它 —— 那正是首轮为空、次轮才补齐的原因。
   *
   * 收两类：位置在对话历史里的条目（含常驻），以及关键词条目。后者即使配成
   * BEFORE/AFTER_SYSTEM_PROMPT 也只能走这里：assemble 早于 pre-step，提示词层
   * 拿不到本轮用户输入（宿主限制，见 README §6.2）。
   *
   * 命中顺序沿用 matchEntries 的 priority 排序。position 只剩语义标注：
   * 落到当前轮之前，插不到历史中段。
   *
   * 同一组命中只注入一次：一个 turn 里每步都会走到这里，签名不变就不再写。
   * @param {object} st 会话状态，已经在本步 pre-step 里刷新过 worldbookHit
   * @returns {object[]} 待注入的 user 消息，本轮请求直接带上
   */
  function takeWorldbookHistoryMessages(st) {
    const hit = st.worldbookHit
    if (!hit || !Array.isArray(hit.active)) return []
    const wanted = hit.active
      .filter((h) => !wantsPrompt(h.entry))
      .map((h) => h.entry)
    if (wanted.length === 0) return []
    const signature = wanted.map((e) => e.id).join(',')
    if (st.lastWorldbookSignature === signature) return []
    st.lastWorldbookSignature = signature
    state.counters.worldbookInjections += wanted.length
    log(`世界书历史注入 ${wanted.length} 条`)
    return wanted.map((entry) => ({
      content: lorebook.renderInjection(entry),
      source: { kind: 'dsh-context-modes' },
    }))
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
   * 取一个 surface 节点的文本。
   * 事件按 seq 存在 bySeq 里，surface 节点只给 seq —— 这样不需要 deprecated 的 eventAt。
   * @param {object} st 会话状态
   * @param {number} seq 事件序号
   * @returns {string} 纯文本；读不到返回空串
   */
  function tokenText(st, seq) {
    const ev = st.bySeq.get(seq)
    if (!ev) return ''
    if (
      ev.type === 'user/message' ||
      ev.type === 'assistant/message' ||
      ev.type === 'tool/result' ||
      ev.type === 'system/message'
    ) {
      return lorebook.messageText(ev?.data?.message ?? ev?.data)
    }
    return ''
  }

  /**
   * 用 tokenizer.json 逐节点计数：只切没切过的节点（按 seq 缓存）。
   * @param {object} st 会话状态
   * @param {object} session 宿主会话
   * @param {object|null} meter token meter 测量结果（提供非文本节点的兜底价格）
   * @returns {number|null} surface token 数；tokenizer 不可用时 null
   */
  function surfaceTokenCount(st, session, meter) {
    const counter = state.tokenizer.ready ? state.tokenizer.counter : null
    const nodes = session?.surface?.nodes
    if (!counter || !Array.isArray(nodes)) return null
    const overhead = Number(config.tokenizer.messageOverheadTokens) || 0
    const priceBySeq = new Map()
    for (const node of meter?.nodes ?? []) priceBySeq.set(node.seq, Number(node.tokens) || 0)

    let total = 0
    for (const seq of nodes) {
      const text = tokenText(st, seq)
      if (text === '') {
        // 图片、附件、读不到的事件：tokenizer 看不见，退回宿主节点价格
        total += priceBySeq.get(seq) ?? 0
        continue
      }
      let tokens = st.tokenBySeq.get(seq)
      if (tokens === undefined) {
        tokens = counter(text) + overhead
        st.tokenBySeq.set(seq, tokens)
        st.tokenizeStats.counted += 1
      }
      total += tokens
    }

    // surface 变短之后清掉已离场的缓存，避免长会话里无界增长
    if (st.tokenBySeq.size > nodes.length * 2 + 1000) {
      const live = new Set(nodes)
      for (const seq of st.tokenBySeq.keys()) if (!live.has(seq)) st.tokenBySeq.delete(seq)
    }
    return total
  }

  /**
   * 水位线：每次 pre-step 一次。
   *
   * 两段（本插件只做压缩，不做工具输出截断）：
   *  1. 到 softRatio：本轮自然结束后压缩；
   *  2. 到 hardRatio：本轮压缩（必要时停任务）。
   *
   * @param {object} payload pre-step 载荷
   * @param {object} st 会话状态
   * @returns {Promise<{action:'hold'|'continue'|'compact', ratio:number}|undefined>} 本步动作
   */
  async function runWatermark(payload, st) {
    const cfg = wm.cfg
    if (!cfg.enabled || !cfg.modes[state.mode]) return
    const agent = payload?.agent
    const m = measureUsage(st, agent)
    st.lastMeasure = m
    if (!m.window) {
      st.watermarkLast = { ...m, stage: 'hold', note: '宿主未报窗口，水位线不生效', cfg }
      return { action: 'hold', ratio: 0 }
    }
    st.watermarkRatios.push(m.ratio)
    if (st.watermarkRatios.length > 50) st.watermarkRatios.shift()

    const stage = m.ratio >= cfg.hardRatio ? 'hard' : m.ratio >= cfg.softRatio ? 'soft' : 'hold'
    st.stage = stage
    // 压缩服务不可用时只记录，不进入压缩分支（否则每轮都报错/中止）
    if (stage !== 'hold' && !state.capabilities.compactionRegion && !state.capabilities.compactionNow) {
      st.watermarkLast = { ...m, stage: 'hold', cfg, note: '压缩服务不可用，水位线跳过' }
      return { action: 'hold', ratio: m.ratio }
    }
    st.watermarkLast = { ...m, stage, cfg }

    if (stage === 'hold') {
      state.counters.watermarkHolds += 1
      st.softArmed = false
      st.pendingCompact = null
      return { action: 'hold', ratio: m.ratio }
    }
    log(`水位线：${watermark.describeDecision({ ...m, stage, cfg })}`)

    if (stage === 'hard') {
      st.softArmed = false
      if (!st.pendingCompact) st.pendingCompact = { stage: 'hard', ratio: m.ratio, since: Date.now() }
      // 不在 pre-step 里 cancel：改由调用方在本步请求前直接 compactRegion
      return { action: 'compact', ratio: m.ratio }
    }

    st.softArmed = true
    return { action: 'continue', ratio: m.ratio }
  }

  /**
   * 取当前用量。
   *
   * 首选 tokenizer.json：逐 surface 节点计数，非文本节点与工具/信封开销用宿主
   * token meter 补齐（meter 的 totalTokens 含这部分，surfaceTokens 不含）。
   * tokenizer 未就绪时退回 meter；meter 也没有才退回字符估算 —— 三条路都写清来源。
   * @param {object} st 会话状态
   * @param {object} agent 宿主 agent
   * @returns {{used:number,window:number,ratio:number,source:string}} 用量
   */
  function measureUsage(st, agent) {
    const window = resolveWindow(agent)
    if (!window) return { used: 0, window: 0, ratio: 0, source: 'none' }

    let meter = null
    if (wm.cfg.measure !== 'estimate' && st.meterOk && state.capabilities.tokenMeter) {
      try {
        const m = service('tokenMeter').measure(agent.session)
        const total = Number(m?.totalTokens)
        if (Number.isFinite(total) && total > 0) {
          meter = {
            total,
            surface: Number(m?.surfaceTokens) || 0,
            nodes: m?.nodes,
            baseline: m?.baseline,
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

    if (state.tokenizer.ready && wm.cfg.measure !== 'meter') {
      const surfaceTokens = surfaceTokenCount(st, agent.session, meter)
      if (surfaceTokens !== null) {
        const overhead = meter ? Math.max(0, meter.total - meter.surface) : 0
        const used = surfaceTokens + overhead
        return {
          used,
          window,
          ratio: used / window,
          source: `tokenizer${meter ? `+${meterSourceLabel(meter.baseline?.kind)}` : ''}`,
          surfaceTokens,
          overhead,
        }
      }
    }

    if (meter) {
      return {
        used: meter.total,
        window,
        ratio: meter.total / window,
        source: meterSourceLabel(meter.baseline?.kind),
      }
    }

    const cpt = config.metrics.charsPerToken || 3.5
    const used = estimatedUsed(st)
    return {
      used,
      window,
      ratio: used / window,
      source: `estimate${st.meterOk ? '' : '/meter-failed'}`,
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

  /**
   * 解析 100% 对应的窗口。
   * 配置了 watermark.windowTokens 就用它（默认 1048576）；配 0 才退回宿主窗口。
   * @param {object} agent 宿主 agent
   * @returns {number} 窗口 token 数；0 表示未知
   */
  function resolveWindow(agent) {
    const configured = Number(wm.cfg.windowTokens)
    if (Number.isFinite(configured) && configured > 0) return configured
    try {
      const rc = agent?.session?.requestContext?.()
      if (rc?.contextWindow) return Number(rc.contextWindow)
    } catch {
      /* ignore */
    }
    return Number(config.mode1.assumedWindow ?? 0) || 0
  }

  // ---- UI 桥：世界书管理（Web 按钮 → Host）----
  // 用 ctx.connection.rpc：普通 JS 包不需要 Typert 代码生成，浏览器侧直接 POST。
  installWorldbookRpc()

  function installWorldbookRpc() {
    if (typeof ctx?.inject !== 'function') return
    try {
      // webServer 必须一起注入：connection.rpc 按「读取者上下文」解析路由，
      // 只注入 connection 时 webServer 看不到，注册会抛
      // "connection: RPC channels require a WebServer"，面板因此 405。
      ctx.inject(['connection', 'webServer'], (c) => {
        const rpc = c?.connection?.rpc
        if (typeof rpc?.handle !== 'function') {
          state.warnings.push('ctx.connection.rpc.handle 不可用，世界书面板只能读工具输出')
          return
        }
        c.effect(() => rpc.handle('/context-modes', handleWorldbookRpc), 'context-modes: worldbook rpc')
      })
    } catch (err) {
      // 非 Web profile 没有 connection：UI 桥不存在是正常降级，不是错误
      if (String(err?.message ?? err).includes('connection')) return
      state.warnings.push(`世界书 UI 桥注册失败：${err?.message ?? err}`)
    }
  }

  /**
   * 世界书面板的 Host 侧入口。
   * 读操作与开关都走这里；写操作只允许 owner 主体。
   * @param {string} endpoint 操作名
   * @param {object} payload 参数
   * @param {AbortSignal} _signal 取消信号（本实现都是同步短操作）
   * @param {object} peer 调用方
   * @returns {{ok:true,value:object}|{ok:false,error:object}} RPC 结果
   */
  function handleWorldbookRpc(endpoint, payload, _signal, peer) {
    const kind = peer?.principal?.kind
    if (kind !== 'owner') {
      return {
        ok: false,
        error: { code: 'context-modes/forbidden', message: '只有 owner 可以管理世界书', details: { kind: kind ?? null } },
      }
    }
    try {
      switch (endpoint) {
        case 'state':
          return { ok: true, value: worldbookView(payload) }
        case 'reload':
          loadWorldbook()
          return { ok: true, value: worldbookView(payload) }
        case 'setEntryEnabled': {
          const id = String(payload?.id ?? '')
          const entry = state.worldbook.entries.find((e) => e.key === id)
          if (!entry) {
            return {
              ok: false,
              error: { code: 'context-modes/not-found', message: `条目不存在：${id}`, details: {} },
            }
          }
          entry.enabled = payload?.enabled !== false
          overrides[id] = { ...(overrides[id] ?? {}), enabled: entry.enabled }
          const saved = writeOverrides()
          return { ok: true, value: { ...worldbookView(payload), saved } }
        }
        case 'import': {
          const imported = importWorldbook(payload)
          if (!imported.ok) {
            return {
              ok: false,
              error: { code: 'context-modes/import', message: imported.error, details: {} },
            }
          }
          loadWorldbook()
          return { ok: true, value: { ...worldbookView(payload), imported: imported.path } }
        }
        case 'remove': {
          const target = String(payload?.path ?? '')
          if (!isManagedWorldbookPath(target)) {
            return {
              ok: false,
              error: { code: 'context-modes/forbidden', message: '只能删除受管目录里的世界书', details: {} },
            }
          }
          try {
            fs.unlinkSync(target)
          } catch (err) {
            return {
              ok: false,
              error: { code: 'context-modes/remove', message: String(err?.message ?? err), details: {} },
            }
          }
          loadWorldbook()
          return { ok: true, value: worldbookView(payload) }
        }
        case 'setBookScope': {
          const target = String(payload?.path ?? '')
          if (!target) {
            return { ok: false, error: { code: 'context-modes/bad-request', message: '缺少 path', details: {} } }
          }
          const key = path.resolve(target)
          const current = bookScope(key)
          bookTargets[key] = {
            main: typeof payload?.main === 'boolean' ? payload.main : current.main,
            subagent: typeof payload?.subagent === 'boolean' ? payload.subagent : current.subagent,
          }
          const saved = writeTargets()
          return { ok: true, value: { ...worldbookView(payload), saved } }
        }
        case 'createEntry': {
          const result = createEntry(payload)
          if (!result.ok) {
            return { ok: false, error: { code: 'context-modes/create-entry', message: result.error, details: {} } }
          }
          loadWorldbook()
          return { ok: true, value: worldbookView(payload) }
        }
        case 'updateEntry': {
          const result = updateEntry(payload)
          if (!result.ok) {
            return { ok: false, error: { code: 'context-modes/update-entry', message: result.error, details: {} } }
          }
          loadWorldbook()
          return { ok: true, value: worldbookView(payload) }
        }
        case 'deleteEntry': {
          const result = deleteEntry(payload)
          if (!result.ok) {
            return { ok: false, error: { code: 'context-modes/delete-entry', message: result.error, details: {} } }
          }
          loadWorldbook()
          return { ok: true, value: worldbookView(payload) }
        }
        case 'deleteBook': {
          const target = String(payload?.path ?? '')
          if (!isManagedWorldbookPath(target)) {
            return {
              ok: false,
              error: { code: 'context-modes/forbidden', message: '只能删除受管目录里的世界书', details: {} },
            }
          }
          try {
            fs.unlinkSync(target)
          } catch (err) {
            return { ok: false, error: { code: 'context-modes/remove', message: String(err?.message ?? err), details: {} } }
          }
          loadWorldbook()
          return { ok: true, value: worldbookView(payload) }
        }
        case 'getCustomPrompt':
          return { ok: true, value: customPromptView() }
        case 'setCustomPrompt': {
          const saved = saveCustomPrompt(payload?.text)
          if (!saved.ok) {
            return {
              ok: false,
              error: { code: 'context-modes/custom-prompt', message: saved.error, details: {} },
            }
          }
          return { ok: true, value: customPromptView() }
        }
        case 'getCompactionPrompt':
          return { ok: true, value: compactionPromptView() }
        case 'setCompactionPrompt': {
          const saved = saveCompactionPrompt(payload?.text, payload?.mode)
          if (!saved.ok) {
            return {
              ok: false,
              error: { code: 'context-modes/compaction-prompt', message: saved.error, details: {} },
            }
          }
          return { ok: true, value: compactionPromptView() }
        }
        default:
          return {
            ok: false,
            error: { code: 'context-modes/unknown', message: `未知操作：${endpoint}`, details: {} },
          }
      }
    } catch (err) {
      return {
        ok: false,
        error: { code: 'context-modes/failed', message: String(err?.message ?? err), details: {} },
      }
    }
  }

  /**
   * 导入一本世界书：校验 → 写进受管目录 → 由 loadWorldbook 统一重载。
   * 只接受 JSON 文本；文件名只取 basename，避免路径穿越。
   * @param {object} payload RPC 载荷（name / content）
   * @returns {{ok:true,path:string}|{ok:false,error:string}}
   */
  function importWorldbook(payload) {
    const content = String(payload?.content ?? '')
    if (!content.trim()) return { ok: false, error: '文件为空' }
    if (content.length > 8 * 1024 * 1024) return { ok: false, error: '文件太大（超过 8MB）' }
    let raw
    try {
      raw = JSON.parse(lorebook.stripJsonComments(content))
    } catch (err) {
      return { ok: false, error: `不是合法 JSON：${err?.message ?? err}` }
    }
    const norm = lorebook.normalizeBook(raw, { unnamedLabel: config.worldbook.unnamedLabel })
    if (norm.errors.length > 0) return { ok: false, error: `世界书解析失败：${norm.errors.join('；')}` }
    if (norm.entries.length === 0) return { ok: false, error: '没有解析到任何条目' }

    const dir = worldbookDir()
    ensureDir(dir)
    const base =
      safeFileBase(payload?.name) || safeFileBase(norm.book?.name) || `worldbook-${Date.now()}`
    let file = path.join(dir, `${base}.json`)
    let n = 1
    while (fs.existsSync(file)) {
      file = path.join(dir, `${base}-${n}.json`)
      n += 1
    }
    try {
      fs.writeFileSync(file, `${JSON.stringify(raw, null, 2)}\n`, 'utf8')
    } catch (err) {
      return { ok: false, error: `写盘失败：${err?.message ?? err}` }
    }
    log(`已导入世界书：${file}`)
    return { ok: true, path: file }
  }

  /** 文件名只保留安全字符：去掉目录、扩展名与非法字符。 */
  function safeFileBase(name) {
    const base = path.basename(String(name ?? '').trim()).replace(/\.json$/i, '')
    return base.replace(/[\\/:*?"<>|\s]+/g, '-').replace(/^\.+/, '').slice(0, 60)
  }

  /**
   * 读一本书的原始结构（保留未知字段与 kelivo 外壳）。
   * @param {string} bookPath 世界书文件
   * @returns {{raw:object,data:object,entries:object[]}|{error:string}}
   */
  function bookRawEntries(bookPath) {
    const read = lorebook.readWorldbookFile(bookPath)
    if (!read.ok) return { error: `读取失败：${read.error}` }
    const raw = read.raw
    const data = raw && typeof raw.data === 'object' && raw.data ? raw.data : raw
    if (!data || !Array.isArray(data.entries)) return { error: '这本书没有 data.entries 数组' }
    return { raw, data, entries: data.entries }
  }

  /** 写回一本书：第一次写之前留一份 .bak。 */
  function writeBookRaw(bookPath, raw) {
    try {
      const backup = `${bookPath}.bak`
      if (!fs.existsSync(backup)) fs.copyFileSync(bookPath, backup)
      fs.writeFileSync(bookPath, `${JSON.stringify(raw, null, 2)}\n`, 'utf8')
      return { ok: true }
    } catch (err) {
      return { ok: false, error: `写盘失败：${err?.message ?? err}` }
    }
  }

  /** 找出条目在原始 entries 数组里的下标。 */
  function resolveRawIndex(bookPath, id, name) {
    const hit = state.worldbook.entries.find(
      (e) =>
        e.sourcePath === bookPath &&
        (e.key === id || e.id === id || (name && e.name === name)),
    )
    return Number.isInteger(hit?.rawIndex) ? hit.rawIndex : -1
  }

  /** 校验并规范化面板提交的条目字段。 */
  function normalizeEntryInput(input) {
    const content = String(input?.content ?? '')
    if (!content.trim()) return { error: '条目内容不能为空' }
    const rawKeywords = Array.isArray(input?.keywords)
      ? input.keywords.map((k) => String(k ?? ''))
      : String(input?.keywords ?? '').split(/[,，\n]/)
    const keywords = rawKeywords.map((k) => k.trim()).filter(Boolean)
    const position = String(input?.position ?? 'TOP_OF_CHAT')
    if (!lorebook.POSITIONS.includes(position)) return { error: `未知位置：${position}` }
    return {
      value: {
        name: String(input?.name ?? '').trim(),
        content,
        keywords,
        position,
        enabled: input?.enabled !== false,
        constantActive: input?.constantActive === true,
        priority: Number.isFinite(Number(input?.priority)) ? Number(input.priority) : 0,
        useRegex: input?.useRegex === true,
        caseSensitive: input?.caseSensitive === true,
      },
    }
  }

  function createEntry(payload) {
    const bookPath = String(payload?.path ?? '')
    if (!bookPath) return { ok: false, error: '缺少书籍路径' }
    const made = normalizeEntryInput(payload?.entry)
    if (made.error) return { ok: false, error: made.error }
    const book = bookRawEntries(bookPath)
    if (book.error) return { ok: false, error: book.error }
    book.entries.push({ id: `e-${Date.now().toString(36)}`, ...made.value })
    return writeBookRaw(bookPath, book.raw)
  }

  function updateEntry(payload) {
    const bookPath = String(payload?.path ?? '')
    if (!bookPath) return { ok: false, error: '缺少书籍路径' }
    const made = normalizeEntryInput(payload?.entry)
    if (made.error) return { ok: false, error: made.error }
    const book = bookRawEntries(bookPath)
    if (book.error) return { ok: false, error: book.error }
    const index = resolveRawIndex(bookPath, String(payload?.id ?? ''), String(payload?.name ?? ''))
    if (index < 0 || index >= book.entries.length) {
      return { ok: false, error: '找不到要编辑的条目（可能已被移动或删除）' }
    }
    book.entries[index] = { ...book.entries[index], ...made.value }
    return writeBookRaw(bookPath, book.raw)
  }

  function deleteEntry(payload) {
    const bookPath = String(payload?.path ?? '')
    if (!bookPath) return { ok: false, error: '缺少书籍路径' }
    const book = bookRawEntries(bookPath)
    if (book.error) return { ok: false, error: book.error }
    const index = resolveRawIndex(bookPath, String(payload?.id ?? ''), String(payload?.name ?? ''))
    if (index < 0 || index >= book.entries.length) return { ok: false, error: '找不到要删除的条目' }
    book.entries.splice(index, 1)
    return writeBookRaw(bookPath, book.raw)
  }

  /** 给 UI 的世界书视图。 */
  function worldbookView(payload) {
    const sessionId = String(payload?.sessionId ?? '')
    const session = sessionId ? state.sessions.get(sessionId)?.session : undefined
    const paths = session ? worldbookPathsFor(session) : new Set(allWorldbookPaths())
    return {
      enabled: config.worldbook.enabled !== false,
      inject: config.worldbook.inject !== false,
      loadedAt: state.worldbook.loadedAt,
      paths: [...paths],
      books: state.worldbook.books.map((b) => ({
        name: b.name,
        path: b.path,
        entryCount: b.entryCount,
        enabled: b.enabled,
        managed: isManagedWorldbookPath(b.path),
        scope: bookScope(b.path),
      })),
      dir: worldbookDir(),
      entries: state.worldbook.entries.map((e) => ({
        id: e.key,
        name: e.name,
        label: e.label,
        book: e.sourceBook,
        path: e.sourcePath,
        position: e.position,
        enabled: e.enabled,
        constantActive: e.constantActive,
        keywords: [...e.keywords],
        keywordCount: e.keywords.length,
        scanDepth: e.scanDepth,
        rawIndex: e.rawIndex,
        content: e.content,
        appliesToSession: !e.sourcePath || paths.size === 0 || paths.has(e.sourcePath),
      })),
      warnings: state.worldbook.warnings.slice(-20),
      errors: state.worldbook.errors.slice(-20),
      tokenizer: {
        status: state.tokenizer.status,
        ready: state.tokenizer.ready,
        error: state.tokenizer.error,
      },
    }
  }

  /** 路径是否位于受管目录内（只有这些文件允许在面板里删除）。 */
  function isManagedWorldbookPath(filePath) {
    if (!filePath) return false
    try {
      const dir = path.resolve(worldbookDir())
      const target = path.resolve(String(filePath))
      return target === dir ? false : target.startsWith(`${dir}${path.sep}`)
    } catch {
      return false
    }
  }

  // ---- 工具面 ----
  registerTools()

  function registerTools() {
    if (typeof ctx?.tools?.register !== 'function') {
      state.warnings.push('ctx.tools.register 不可用，工具面未注册')
      return
    }
    const T = (name, description, properties, required, run) => {
      // 工具参数根必须是合法 JSON Schema：required 是根上的数组，
      // 属性定义里出现 required: true 会被 provider 判成
      // `true is not of type "array"`，整轮请求直接 INVALID_REQUEST。
      const props = {}
      for (const [key, spec] of Object.entries(properties ?? {})) {
        const { required: _drop, ...rest } = spec ?? {}
        props[key] = rest
      }
      const parameters = { type: 'object', additionalProperties: false, properties: props }
      const needed = (required ?? []).filter((key) => Object.hasOwn(props, key))
      if (needed.length > 0) parameters.required = needed
      try {
        ctx.tools.register({
          name,
          description,
          parameters,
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
        lines.push(
          `自定义提示词：${customPromptText() ? '生效' : '未注入'}（order=${state.customPromptOrder}）`,
        )
        lines.push(
          `压缩判据：${compactionPromptText() ? `生效（${state.compactionPrompt.mode}）` : '未注入'}`,
        )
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
              `｜压缩 ${st.compactRuns} 次` +
              (st.compactNoops ? ` / 空转 ${st.compactNoops}` : '') +
              (st.compactErrors ? ` / 失败 ${st.compactErrors}` : '') +
              `｜surface 重置 ${st.invalidations} 次` +
              (st.meterOk ? '' : `｜meter 失败 ${st.meterFailures} 次`),
          )
          if (st.compactNote) lines.push(`      压缩备注：${st.compactNote}`)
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
      { ref: { type: 'string', description: '归档引用号，如 ref#1a2b-3c' } },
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
        query: { type: 'string', description: '关键词' },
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
    if (!c.compactionNow) miss.push('ctx.compaction.compactNow（轮末压缩 不可用）')
    if (!c.compactionRegion) miss.push('ctx.compaction.compactRegion（轮内压缩 不可用）')
    if (!c.tokenMeter) miss.push('ctx.tokenMeter（工具/信封开销转为 0）')
    const backend = `压缩后端：${state.backend.installed ? '提取式（本插件接管）' : state.backend.reason}`
    if (miss.length === 0) return `${backend}\n能力探测：全部通道可用。`
    return `${backend}\n能力探测：缺失 ${miss.length} 项\n  - ${miss.join('\n  - ')}`
  }

  /** 水位线状态块。 */
  function watermarkNotes() {
    const cfg = wm.cfg
    const t = state.tokenizer
    const out = []
    out.push(
      `水位线：${cfg.enabled ? '启用' : '关闭'}｜窗口 ` +
        `${cfg.windowTokens > 0 ? `${cfg.windowTokens} tok` : '宿主上报'}｜取数 ${cfg.measure}`,
    )
    out.push(
      `  轮末压缩 ${(cfg.softRatio * 100).toFixed(1)}%` +
        ` → 压缩并停任务 ${(cfg.hardRatio * 100).toFixed(1)}%`,
    )
    out.push(
      `  tokenizer：${
        t.ready
          ? `就绪（词表 ${t.info?.vocabSize ?? '?'} / merges ${t.info?.merges ?? '?'} / 特殊标记 ${t.info?.addedTokens ?? '?'}）`
          : `${t.status}${t.error ? ` — ${t.error}` : ''}`
      }`,
    )
    out.push(`  模式 2 参与水位线：${cfg.modes[2] ? '是' : '否'}`)
    for (const c of wm.coerce) out.push(`  ! 配置已收敛：${c}`)
    return out.join('\n')
  }

  log(
    `已加载｜模式=${state.mode}｜世界书 ${state.worldbook.entries.length} 条｜` +
      `归档 ${state.archive.stat().entries} 条｜压缩=按 agent scope 解析` +
      `｜水位线=${wm.cfg.enabled ? 'on' : 'off'}`,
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

export default { name, inject, apply, normalizeConfig }
