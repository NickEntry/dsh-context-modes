/**
 * lorebook.js — 世界书（kelivo JSON 格式）加载与匹配。
 *
 * 字段集严格对齐 /workspace/世界书示例-kelivo.json：
 *   id, name, enabled, priority, position, content, injectDepth, role,
 *   keywords, useRegex, caseSensitive, scanDepth, constantActive
 *
 * 顶层：{ version, type:"lorebook", data:{ id, name, description, enabled, entries[] } }
 *
 * 本模块是纯逻辑（除 readWorldbookFile），不依赖 Cordis，可单独在 Node 里跑测试。
 */

import fs from 'node:fs'

/** 注入位置枚举（与 kelivo 示例一致）。 */
export const POSITIONS = Object.freeze([
  'BEFORE_SYSTEM_PROMPT',
  'AFTER_SYSTEM_PROMPT',
  'TOP_OF_CHAT',
  'BOTTOM_OF_CHAT',
  'AT_DEPTH',
])

/** 注入角色枚举。 */
export const ROLES = Object.freeze(['USER', 'ASSISTANT', 'SYSTEM'])

const DEFAULT_SCAN_DEPTH = 4
const MAX_SCAN_DEPTH = 200

/**
 * 归一化位置：未知值回落到 AFTER_SYSTEM_PROMPT 并记一条告警。
 * 缺省（undefined / 空串）是正常情况，不告警；写了个不认识的值才告警。
 * @param {unknown} value 原始 position
 * @param {string[]} warnings 告警收集器
 * @param {string} label 条目名，用于把告警指到具体条目
 * @returns {string} 受支持的 position
 */
function normalizePosition(value, warnings, label) {
  const raw = String(value ?? '').trim()
  if (!raw) return 'AFTER_SYSTEM_PROMPT'
  const p = raw.toUpperCase()
  if (POSITIONS.includes(p)) return p
  warnings.push(`${label}: position "${raw}" 不是受支持的值（${POSITIONS.join(' / ')}），已回落到 AFTER_SYSTEM_PROMPT`)
  return 'AFTER_SYSTEM_PROMPT'
}

/**
 * 归一化角色：未知值回落到 USER 并记一条告警。
 * @param {unknown} value 原始 role
 * @param {string[]} warnings 告警收集器
 * @param {string} label 条目名
 * @returns {string} 受支持的角色
 */
function normalizeRole(value, warnings, label) {
  const raw = String(value ?? '').trim()
  if (!raw) return 'USER'
  const r = raw.toUpperCase()
  if (ROLES.includes(r)) return r
  warnings.push(`${label}: role "${raw}" 不是受支持的值（${ROLES.join(' / ')}），已回落到 USER`)
  return 'USER'
}

function toInt(value, fallback) {
  const n = Number(value)
  return Number.isFinite(n) ? Math.trunc(n) : fallback
}

function clamp(value, lo, hi) {
  return Math.min(hi, Math.max(lo, value))
}

/**
 * 归一化一个条目：补齐缺省字段、丢弃结构性错误。
 * @returns {{entry: object|null, warnings: string[]}}
 */
export function normalizeEntry(raw, index, opts = {}) {
  const warnings = []
  const errors = []
  const at = `entries[${index}]`
  const rawName = raw && typeof raw === 'object' && !Array.isArray(raw) ? String(raw.name ?? '').trim() : ''
  const label = rawName || String(opts.unnamedLabel ?? '(未命名条目)')

  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    errors.push(`${at} 不是对象，条目已丢弃`)
    return { entry: null, warnings, errors }
  }

  const content = typeof raw.content === 'string' ? raw.content : ''
  if (!content.trim()) {
    errors.push(`${at}（${label}）缺少必需字段 content，条目已丢弃`)
    return { entry: null, warnings, errors }
  }

  const keywords = Array.isArray(raw.keywords)
    ? raw.keywords.map((k) => String(k ?? '')).filter((k) => k.length > 0)
    : []

  const constantActive = raw.constantActive === true
  const enabled = raw.enabled !== false

  if (!enabled) {
    // 保留但标记，便于探针统计；注入阶段会被过滤
    warnings.push(`${at}（${label}）enabled=false，仅登记不注入`)
  }
  if (!constantActive && keywords.length === 0) {
    warnings.push(`${at}（${label}）既非常驻也无关键词，永远不会激活`)
  }

  return {
    entry: {
      id: String(raw.id ?? `anon-${index}`),
      // 原始 entries 数组下标：面板编辑/删除时按它回写，不猜内容
      rawIndex: index,
      name: String(raw.name ?? ''),
      label,
      enabled,
      priority: toInt(raw.priority, 0),
      position: normalizePosition(raw.position, warnings, label),
      content,
      injectDepth: clamp(toInt(raw.injectDepth, DEFAULT_SCAN_DEPTH), 0, MAX_SCAN_DEPTH),
      role: normalizeRole(raw.role, warnings, label),
      keywords,
      useRegex: raw.useRegex === true,
      caseSensitive: raw.caseSensitive === true,
      scanDepth: clamp(toInt(raw.scanDepth, DEFAULT_SCAN_DEPTH), 0, MAX_SCAN_DEPTH),
      constantActive,
      sourceBook: String(opts.bookName ?? ''),
    },
    warnings,
    errors,
  }
}

/**
 * 归一化一本世界书。返回 {book, entries, warnings, errors}。
 */
export function normalizeBook(raw, opts = {}) {
  const errors = []
  const warnings = []
  if (!raw || typeof raw !== 'object') {
    return { book: null, entries: [], warnings, errors: ['根节点不是对象'] }
  }
  const data = raw.data && typeof raw.data === 'object' ? raw.data : raw
  if (raw.type && String(raw.type) !== 'lorebook') {
    warnings.push(`type="${raw.type}" 不是 lorebook，仍按 lorebook 解析`)
  }
  if (!Array.isArray(data.entries)) {
    return {
      book: null,
      entries: [],
      warnings,
      errors: ['data.entries 缺失或不是数组'],
    }
  }

  const entries = []
  data.entries.forEach((rawEntry, i) => {
    const { entry, warnings: w, errors: e } = normalizeEntry(rawEntry, i, {
      bookName: data.name,
      unnamedLabel: opts.unnamedLabel,
    })
    warnings.push(...w)
    errors.push(...e)
    if (entry) entries.push(entry)
  })

  return {
    book: {
      id: String(data.id ?? ''),
      name: String(data.name ?? ''),
      description: String(data.description ?? ''),
      enabled: data.enabled !== false,
      entryCount: entries.length,
    },
    entries,
    warnings,
    errors,
  }
}

/**
 * 从磁盘读一本世界书。允许 JSON 里带 // 或 /* *\/ 注释（示例文件里没有，但手写常犯）。
 * @returns {{ok: boolean, path: string, raw?: object, error?: string}}
 */
export function readWorldbookFile(path) {
  try {
    const text = fs.readFileSync(path, 'utf8')
    const cleaned = stripJsonComments(text)
    return { ok: true, path, raw: JSON.parse(cleaned) }
  } catch (err) {
    return { ok: false, path, error: String(err?.message ?? err) }
  }
}

/** 极简 JSON 注释剥离：只处理不在字符串里的 // 与 /* *\/。 */
export function stripJsonComments(text) {
  let out = ''
  let inString = false
  let escaped = false
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i]
    const n = text[i + 1]
    if (inString) {
      out += c
      if (escaped) escaped = false
      else if (c === '\\') escaped = true
      else if (c === '"') inString = false
      continue
    }
    if (c === '"') {
      inString = true
      out += c
      continue
    }
    if (c === '/' && n === '/') {
      const nl = text.indexOf('\n', i)
      i = nl === -1 ? text.length : nl - 1
      continue
    }
    if (c === '/' && n === '*') {
      const end = text.indexOf('*/', i + 2)
      i = end === -1 ? text.length : end + 1
      continue
    }
    out += c
  }
  return out
}

/**
 * 加载多本世界书，按数组顺序后者覆盖前者（同 name+position 视为同一条目）。
 * @returns {{books: object[], entries: object[], warnings: string[], errors: string[]}}
 */
export function loadWorldbooks(paths, opts = {}) {
  const books = []
  const byKey = new Map()
  const warnings = []
  const errors = []

  for (const p of paths || []) {
    const read = readWorldbookFile(p)
    if (!read.ok) {
      errors.push(`读取失败 ${p}: ${read.error}`)
      continue
    }
    const norm = normalizeBook(read.raw, opts)
    warnings.push(...norm.warnings.map((w) => `${p}: ${w}`))
    errors.push(...norm.errors.map((e) => `${p}: ${e}`))
    if (!norm.book) continue
    if (!norm.book.enabled) {
      warnings.push(`${p}: 整本世界书 enabled=false，仅登记不注入`)
    }
    norm.book.path = p
    books.push(norm.book)
    for (const entry of norm.entries) {
      entry.sourcePath = p
      byKey.set(`${entry.name}\u0000${entry.position}`, entry)
    }
  }

  return { books, entries: [...byKey.values()], warnings, errors }
}

/** 把消息内容拍平成可扫描的文本。兼容字符串 / 数组块 / 对象。 */
export function messageText(msg) {
  if (msg == null) return ''
  if (typeof msg === 'string') return msg
  if (Array.isArray(msg)) return msg.map(messageText).join('\n')
  if (typeof msg === 'object') {
    if (typeof msg.text === 'string') return msg.text
    if (typeof msg.content === 'string') return msg.content
    if (Array.isArray(msg.content)) return messageText(msg.content)
    if (msg.message) return messageText(msg.message)
  }
  return ''
}

/**
 * 编译一条条目的关键词匹配器。正则非法时不抛错，返回 null 并给告警。
 */
export function compileEntryMatcher(entry) {
  if (entry.constantActive) return { kind: 'constant' }
  if (entry.keywords.length === 0) return { kind: 'never' }

  if (entry.useRegex) {
    const flags = entry.caseSensitive ? '' : 'i'
    const compiled = []
    for (const kw of entry.keywords) {
      try {
        compiled.push(new RegExp(kw, flags))
      } catch (err) {
        return { kind: 'error', reason: `正则非法 "${kw}": ${err.message}` }
      }
    }
    return { kind: 'regex', regexes: compiled }
  }

  const needles = entry.keywords.map((k) => (entry.caseSensitive ? k : k.toLowerCase()))
  return { kind: 'literal', needles, caseSensitive: entry.caseSensitive }
}

/**
 * 一条条目是否命中。
 * @param {object} entry
 * @param {string} haystack 扫描窗口内的合并文本
 */
export function entryMatches(entry, matcher, haystack) {
  if (!entry.enabled) return false
  if (matcher.kind === 'constant') return true
  if (matcher.kind === 'never' || matcher.kind === 'error') return false
  if (matcher.kind === 'regex') return matcher.regexes.some((re) => re.test(haystack))
  const text = matcher.caseSensitive ? haystack : haystack.toLowerCase()
  return matcher.needles.some((n) => text.includes(n))
}

/**
 * 计算匹配结果。
 * @param {object[]} entries 归一化条目
 * @param {object[]} history 消息数组，最旧 → 最新；元素可为 {role, content} 或纯文本
 * @param {object} opts { defaultScanDepth }
 * @returns {{active: object[], skipped: object[], warnings: string[]}}
 */
export function matchEntries(entries, history, opts = {}) {
  const defaultScanDepth = clamp(
    toInt(opts.defaultScanDepth, DEFAULT_SCAN_DEPTH),
    0,
    MAX_SCAN_DEPTH,
  )
  const msgs = Array.isArray(history) ? history : []
  const active = []
  const skipped = []
  const warnings = []

  for (const entry of entries) {
    const matcher = compileEntryMatcher(entry)
    if (matcher.kind === 'error') {
      warnings.push(`${entry.label}: ${matcher.reason}，已按不命中处理`)
      skipped.push({ entry, reason: 'regex-error' })
      continue
    }
    if (!entry.enabled) {
      skipped.push({ entry, reason: 'disabled' })
      continue
    }
    if (matcher.kind === 'never') {
      skipped.push({ entry, reason: 'no-keyword-no-constant' })
      continue
    }
    if (matcher.kind === 'constant') {
      active.push({ entry, reason: 'constant' })
      continue
    }

    // 扫描深度：条目自身 scanDepth 优先，其次 defaultScanDepth
    const depth = clamp(entry.scanDepth || defaultScanDepth, 1, MAX_SCAN_DEPTH)
    const window = msgs.slice(Math.max(0, msgs.length - depth))
    const haystack = window.map(messageText).join('\n')
    if (entryMatches(entry, matcher, haystack)) {
      active.push({ entry, reason: 'keyword', scanned: window.length })
    } else {
      skipped.push({ entry, reason: 'no-match', scanned: window.length })
    }
  }

  active.sort((a, b) => a.entry.priority - b.entry.priority)
  return { active, skipped, warnings }
}

/**
 * 把命中条目按 position 分桶。
 * @returns {{beforeSystem: object[], afterSystem: object[], topOfChat: object[], bottomOfChat: object[], atDepth: object[]}}
 */
export function bucketByPosition(active) {
  const buckets = {
    beforeSystem: [],
    afterSystem: [],
    topOfChat: [],
    bottomOfChat: [],
    atDepth: [],
  }
  for (const hit of active) {
    switch (hit.entry.position) {
      case 'BEFORE_SYSTEM_PROMPT':
        buckets.beforeSystem.push(hit.entry)
        break
      case 'AFTER_SYSTEM_PROMPT':
        buckets.afterSystem.push(hit.entry)
        break
      case 'TOP_OF_CHAT':
        buckets.topOfChat.push(hit.entry)
        break
      case 'BOTTOM_OF_CHAT':
        buckets.bottomOfChat.push(hit.entry)
        break
      case 'AT_DEPTH':
        buckets.atDepth.push(hit.entry)
        break
      default:
        buckets.afterSystem.push(hit.entry)
    }
  }
  return buckets
}

/** 渲染一个注入块（含来源标注，便于事后诊断是哪本书哪条命中的）。 */
export function renderInjection(entry) {
  const head = `[世界书:${entry.sourceBook || '未命名'}#${entry.label}]`
  return `${head}\n${entry.content}`
}

/** 汇总一次匹配的可读报告（供 ctx_worldbook 工具与探针使用）。 */
export function describeMatch(result) {
  const lines = []
  lines.push(`命中 ${result.active.length} 条 / 跳过 ${result.skipped.length} 条`)
  for (const hit of result.active) {
    lines.push(
      `  ✔ [${hit.entry.position}/${hit.entry.role}] ${hit.entry.label}` +
        `（${hit.reason}${hit.scanned != null ? `, scan=${hit.scanned}` : ''}）`,
    )
  }
  for (const miss of result.skipped) {
    lines.push(`  ✘ ${miss.entry.label}（${miss.reason}${miss.scanned != null ? `, scan=${miss.scanned}` : ''}）`)
  }
  return lines.join('\n')
}
