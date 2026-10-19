/**
 * router.js — 规则驱动选择性保留与转储的确定性规则层。
 *
 * 实现内容形态 F1–F5、路由优先级、protected 不可路由、归档条目结构。
 *
 * 设计约束：
 *  - 纯函数，无 I/O、无 LLM 调用（全程无摘要生成）
 *  - 确定性：同一输入两次调用必须给出完全相同的形态决策
 *  - 一切长度以「字符」计量，token 数由调用方按 charsPerToken 折算
 */

/** 五种内容形态（信息保真度从高到低）。 */
export const FORMS = Object.freeze({
  F1: 'F1', // 全文
  F2: 'F2', // 截断 + 尾注
  F3: 'F3', // masking 占位符
  F4: 'F4', // 仅指针
  F5: 'F5', // 索引摘要（一行描述，不承担内容职责）
})

/** 形态的中文说明，用于日志与工具输出。 */
export const FORM_LABEL = Object.freeze({
  F1: '全文',
  F2: '截断+尾注',
  F3: 'masking 占位符',
  F4: '仅指针',
  F5: '索引摘要',
})

/** protected 模式：报错 / 异常 / 非零退出 / TODO / 用户强调。 */
export const PROTECTED_PATTERNS = Object.freeze([
  /\b(?:Error|ERROR|Exception|EXCEPTION|Traceback|traceback)\b/,
  /^\s*at\s+\S+\(/m, // 栈帧
  /\bE[A-Z]{3,}\b/, // node 风格错误码 ENOENT / EACCES
  /\b(?:exit(?:ed)?|exit code|退出码|返回码)\D{0,4}(?!0\b)\d+/i,
  /\b(?:FAILED|FAIL|failed|failure)\b/,
  /\b(?:panic|fatal|FATAL)\b/,
  /\bTODO\b|\bFIXME\b|\bXXX\b|待办|未验证|尚未完成/,
  /记住这个|请记住|务必记住|必须记住/,
  /^\s*(?:error|err):/im,
  /non-zero exit/i,
])

/** 二进制魔数（高熵内容 → F4）。 */
const BINARY_MAGIC = [
  '\\x89PNG',
  '\u0000\u0000\u0001\u0000',
  'GIF8',
  '%PDF',
  'PK\u0003\u0004',
  '\u007fELF',
  '\u0000asm',
]

/** 行模式识别用的关键字。 */
const LOG_LINE = /^\[?(?:\d{4}-\d{2}-\d{2}|\d{2}:\d{2}:\d{2})[^\n]*$/;
const JSON_START = /^\s*[[{]/;

/**
 * 检测内容是否像 base64 / data URI / 高熵二进制。
 * 纯启发式：base64 字符占比 + 无空白长度 + 魔数。
 */
export function looksBinary(text) {
  if (typeof text !== 'string' || text.length === 0) return false
  if (/^data:[a-z-]+\/[a-z0-9.+-]+;base64,/i.test(text)) return true
  for (const magic of BINARY_MAGIC) {
    if (text.startsWith(magic)) return true
  }
  const sample = text.slice(0, 2048)
  if (!sample.includes('\n') && sample.length >= 256) {
    const b64 = sample.match(/[A-Za-z0-9+/=]/g)
    const ratio = b64 ? b64.length / sample.length : 0
    // base64 使用 64 个符号，字符种类必然丰富。
    // 单字符重复串（如 "aaaa…"）字符占比也是 1.0，但种类只有 1 —— 用种类下限排除这种误判。
    const distinct = new Set(sample).size
    if (ratio > 0.96 && distinct >= 16) return true
  }
  return false
}

/** 熵粗估：不同字符数 / 长度（二进制与自然语言差异明显）。 */
export function charEntropy(text) {
  const sample = String(text ?? '').slice(0, 4096)
  if (!sample) return 0
  const seen = new Set()
  for (const ch of sample) seen.add(ch)
  return seen.size / sample.length
}

/**
 * 识别内容类型。
 * @returns {'code'|'log'|'json'|'text'|'binary'}
 */
export function detectContentType(text, hint = {}) {
  if (looksBinary(text)) return 'binary'
  const ext = String(hint.path ?? hint.source ?? '').toLowerCase()
  if (/\.(?:ts|tsx|js|jsx|mjs|cjs|py|rs|go|java|kt|kts|c|h|cpp|hpp|cs|rb|php|swift|scala|sh|bash|zsh|lua|sql)$/.test(ext)) {
    return 'code'
  }
  const trimmed = String(text ?? '').trim()
  if (JSON_START.test(trimmed)) {
    try {
      JSON.parse(trimmed)
      return 'json'
    } catch {
      /* 不是合法 JSON，继续判断 */
    }
  }
  const lines = String(text ?? '').split('\n')
  if (lines.length >= 8) {
    const logLines = lines.filter((l) => LOG_LINE.test(l)).length
    if (logLines / lines.length > 0.4) return 'log'
  }
  if (/^\s*(?:import|export|from|def |class |func |package |use |#include|public |private )/m.test(trimmed)) {
    return 'code'
  }
  return 'text'
}

/**
 * 重复行占比（用于把纯重复输出判为 F3）。
 */
export function duplicateRatio(text) {
  const lines = String(text ?? '')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.length > 0)
  if (lines.length < 4) return 0
  const uniq = new Set(lines)
  return 1 - uniq.size / lines.length
}

/**
 * 是否 protected。命中即禁止任何自动路由。
 */
export function isProtected(text) {
  const s = String(text ?? '')
  if (!s) return false
  return PROTECTED_PATTERNS.some((re) => re.test(s))
}

/** 一行描述符（≤ descriptorMax 字），承担索引职责，不含内容。 */
export function makeDescriptor(text, opts = {}) {
  const max = Number.isFinite(opts.descriptorMax) ? opts.descriptorMax : 60
  const flat = String(text ?? '')
    .replace(/\s+/g, ' ')
    .trim()
  if (flat.length <= max) return flat
  // 必须走 safeSlice：直接 slice 会在 emoji/星形平面字符处留下孤立代理对，
  // 而这段文本要进上下文与日志，坏字符会一路传下去。
  return `${safeSlice(flat, 0, Math.max(1, max - 1))}…`
}

/**
 * 按码位安全切片：绝不切出孤立代理对。
 * @param {string} s
 * @param {number} start 起始码元下标
 * @param {number} len   期望的码元长度
 */
export function safeSlice(s, start, len) {
  const from = Math.max(0, start)
  let piece = s.slice(from, from + len)
  if (!piece) return piece
  // 首字符是低代理 → 它的高代理伙伴被切掉了，丢弃它
  const first = piece.charCodeAt(0)
  if (first >= 0xdc00 && first <= 0xdfff) piece = piece.slice(1)
  // 末字符是高代理 → 它的低代理伙伴被切掉了，丢弃它
  const last = piece.charCodeAt(piece.length - 1)
  if (last >= 0xd800 && last <= 0xdbff) piece = piece.slice(0, -1)
  return piece
}

/** 头尾截断（按字符，保证不切坏 surrogate pair）。 */
export function truncateHeadTail(text, headChars, tailChars) {
  const s = String(text ?? '')
  const head = safeSlice(s, 0, headChars)
  const tail = safeSlice(s, s.length - tailChars, tailChars)
  return { head, tail }
}

/**
 * 路由优先级表。命中即停。
 *
 * 输入 ctx：
 *   { source, text, path, refSeqs, protected:boolean, emptyOutput:boolean, readCount }
 * 返回 { form, ruleId, reason }
 */
export function route(ctx, cfg = {}) {
  const smallThreshold = cfg.smallThreshold ?? 2000
  const largeThreshold = cfg.largeThreshold ?? 8000
  const hugeThreshold = cfg.hugeThreshold ?? 32000
  const defaultForm = cfg.defaultForm ?? FORMS.F1

  const text = String(ctx.text ?? '')
  const len = text.length
  const source = String(ctx.source ?? 'unknown')

  // 优先级 1：来源 = user / system / 工具定义 → 永不自动路由
  if (source === 'user' || source === 'system' || source === 'tool-definition') {
    return { form: FORMS.F1, ruleId: 1, reason: `来源 ${source} 永不自动路由` }
  }

  // 优先级 2：protected
  if (ctx.protected === true || isProtected(text)) {
    return { form: FORMS.F1, ruleId: 2, reason: 'protected（失败/错误/异常/待办）' }
  }

  // 优先级 3：二进制 / data URI / 高熵
  if (looksBinary(text)) {
    return { form: FORMS.F4, ruleId: 3, reason: '二进制或高熵内容' }
  }

  // 优先级 4：同一路径的第 2 次及以后读取
  if (Number(ctx.readCount) >= 2 && ctx.path) {
    return {
      form: FORMS.F4,
      ruleId: 4,
      reason: `同一路径第 ${ctx.readCount} 次读取`,
      repeat: ctx.repeatInfo ?? null,
    }
  }

  // 优先级 5：空输出或纯重复行
  if (ctx.emptyOutput === true || text.trim().length === 0) {
    return { form: FORMS.F3, ruleId: 5, reason: '空输出' }
  }
  if (duplicateRatio(text) >= 0.6 && len > smallThreshold) {
    return { form: FORMS.F3, ruleId: 5, reason: '纯重复行' }
  }

  // 优先级 6/7/8：按长度
  if (len > hugeThreshold) return { form: FORMS.F4, ruleId: 6, reason: `长度 > ${hugeThreshold}` }
  if (len > largeThreshold) return { form: FORMS.F2, ruleId: 7, reason: `长度 > ${largeThreshold}` }
  if (len > smallThreshold) {
    const type = detectContentType(text, ctx)
    if (type === 'log') return { form: FORMS.F3, ruleId: 8, reason: '中长日志 → 掩码' }
    return { form: FORMS.F2, ruleId: 8, reason: `长度 > ${smallThreshold}（${type}）` }
  }

  // 优先级 9：其他
  return { form: defaultForm, ruleId: 9, reason: '未命中任何压缩规则' }
}

/** 归档引用号：内容寻址（djb2 + 长度），确定性、可复现。 */
export function contentRef(text) {
  const s = String(text ?? '')
  let h = 5381
  for (let i = 0; i < s.length; i += 1) {
    h = ((h << 5) + h + s.charCodeAt(i)) | 0
  }
  return `ref#${(h >>> 0).toString(16)}-${s.length.toString(36)}`
}

/**
 * 生成形态文本。
 *
 * @param {object} ctx  同 route()
 * @param {object} decision route() 的返回值
 * @param {object} cfg   阈值配置
 * @returns {{form, text, archived:boolean, descriptor:string, ref:string, tokens:number}}
 */
export function materialize(ctx, decision, cfg = {}) {
  const text = String(ctx.text ?? '')
  const ref = contentRef(text)
  const charsPerToken = cfg.charsPerToken ?? 3.5
  const tokens = Math.max(1, Math.round(text.length / charsPerToken))
  const descriptor = makeDescriptor(text, cfg)
  const source = String(ctx.source ?? 'unknown')
  const location = ctx.path ? `${ctx.path}${ctx.range ? `:${ctx.range}` : ''}` : ''
  const form = decision.form

  const base = { form, descriptor, ref, tokens, archived: false }

  switch (form) {
    case FORMS.F1:
      return { ...base, text }

    case FORMS.F2: {
      const { head, tail } = truncateHeadTail(
        text,
        cfg.truncateHead ?? 1000,
        cfg.truncateTail ?? 1000,
      )
      const omitted = text.length - head.length - tail.length
      const note = `[… 已归档 ${tokens} tok（${omitted} 字）${ref}${location ? ` | ${source} | ${location}` : ` | ${source}`} | ${descriptor}]`
      return { ...base, text: `${head}\n${note}\n${tail}`, archived: true }
    }

    case FORMS.F3:
      return {
        ...base,
        text: `[output masked: ${tokens} tok, ${ref}${location ? `, ${location}` : ''}, ${source} | ${descriptor}]`,
        archived: true,
      }

    case FORMS.F4:
      return {
        ...base,
        text: `[archived ${ref} | ${tokens} tok | ${source}${location ? ` | ${location}` : ''} | ${descriptor}]`,
        archived: true,
      }

    case FORMS.F5:
      return {
        ...base,
        text: `[index ${ref} | ${tokens} tok | ${source} | ${descriptor}]`,
        archived: true,
      }

    default:
      return { ...base, text }
  }
}

/**
 * 完整的「路由 + 生成」一步到位（模式 2 的写入时刻决策）。
 */
export function routeAndMaterialize(ctx, cfg = {}) {
  const decision = route(ctx, cfg)
  const materialized = materialize(ctx, decision, cfg)
  return { decision, materialized }
}

/**
 * 归档条目结构。调用方负责真正落盘。
 */
export function makeArchiveEntry(ctx, materialized, meta = {}) {
  return {
    ref: materialized.ref,
    chars: String(ctx.text ?? '').length,
    tokens: materialized.tokens,
    source: String(ctx.source ?? 'unknown'),
    path: ctx.path ? String(ctx.path) : '',
    range: ctx.range ? String(ctx.range) : '',
    descriptor: materialized.descriptor,
    form: materialized.form,
    protected: ctx.protected === true || isProtected(String(ctx.text ?? '')),
    createdAt: Number.isFinite(meta.now) ? meta.now : Date.now(),
    contentHash: materialized.ref,
    sessionId: meta.sessionId ? String(meta.sessionId) : '',
    messageId: meta.messageId ? String(meta.messageId) : '',
  }
}

/**
 * 任务锚点：从最后一条用户消息提取一句话任务陈述。
 * 不自己概括 —— 直接截取原文（概括会引入偏差）。
 */
export function makeTaskAnchor(lastUserText, maxChars = 200) {
  const flat = String(lastUserText ?? '')
    .replace(/\s+/g, ' ')
    .trim()
  if (!flat) return ''
  const clipped = flat.length > maxChars ? `${flat.slice(0, maxChars)}…` : flat
  return `历史已结清。当前任务：${clipped}`
}

/**
 * 覆盖率校验：从被压缩内容中抽硬事实，检查压缩后是否仍可见。
 * 只做「在场检查」，不做语义判断 —— 这正是它客观的原因。
 */
export function coverageCheck(beforeText, afterText, opts = {}) {
  const facts = extractHardFacts(beforeText, opts)
  const after = String(afterText ?? '')
  const missing = facts.filter((f) => !after.includes(f.value))
  const total = facts.length
  const ratio = total === 0 ? 1 : 1 - missing.length / total
  return {
    total,
    missing,
    ratio,
    pass: ratio >= (opts.threshold ?? 0.95),
  }
}

/** 抽硬事实：路径、命令、URL、错误码、数字、标识符。 */
export function extractHardFacts(text, opts = {}) {
  const s = String(text ?? '')
  const limit = opts.limit ?? 80
  const found = []
  const push = (value, kind) => {
    if (!value) return
    const v = String(value)
    if (v.length < 2) return
    if (found.some((f) => f.value === v)) return
    found.push({ value: v, kind })
  }

  for (const m of s.matchAll(/(?:[A-Za-z]:)?(?:\/[\w.@-]+){2,}/g)) push(m[0], 'path')
  for (const m of s.matchAll(/https?:\/\/[^\s"'<>)]+/g)) push(m[0], 'url')
  for (const m of s.matchAll(/\b[A-Z][A-Z0-9_]{3,}\b/g)) push(m[0], 'const')
  for (const m of s.matchAll(/\b\d+(?:\.\d+)?(?:k|K|m|M|s|ms|%)?\b/g)) push(m[0], 'number')
  for (const m of s.matchAll(/\b[a-z_][a-z0-9_]{6,}\b/g)) push(m[0], 'ident')

  return found.slice(0, limit)
}
