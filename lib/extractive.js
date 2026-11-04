/**
 * extractive.js — 提取式检查点：把被遮蔽的一段历史换成「头 + 省略标记 + 尾」。
 *
 * 与摘要式压缩的区别只有一条：这里一个字都不生成。
 * 头尾都是原文的逐字节切片，中段用固定标记替掉，被替掉的原文仍留在会话日志里。
 *
 * 本文件不 import Cordis，也不 import 宿主的任何包 —— 宿主的压缩后端是
 * 运行时动态 import 的，缺了就如实报告，而不是让插件加载失败。
 */

/** 中段省略标记。固定字符串，不做插值，便于回放比对。 */
export const ELISION_MARKER = '\n\n[... 中段已按水位线截断（确定性，未生成任何新文字）；原文仍保留在会话日志中 ...]\n\n'

/** 按码位切片，不切坏代理对。与 router.js 的同名语义保持一致。 */
export function safeSlice(s, start, len) {
  const from = Math.max(0, start)
  let piece = String(s ?? '').slice(from, from + len)
  if (!piece) return piece
  const first = piece.charCodeAt(0)
  if (first >= 0xdc00 && first <= 0xdfff) piece = piece.slice(1)
  const last = piece.charCodeAt(piece.length - 1)
  if (last >= 0xd800 && last <= 0xdbff) piece = piece.slice(0, -1)
  return piece
}

/** Message[] → 纯文本。只取 text 块，别的块（图片等）给一行占位说明。 */
export function messagesToText(messages) {
  if (!Array.isArray(messages)) return ''
  const out = []
  for (const m of messages) {
    if (!m) continue
    const role = String(m.role ?? 'unknown')
    const blocks = Array.isArray(m.content) ? m.content : []
    const parts = []
    for (const b of blocks) {
      if (b == null) continue
      if (typeof b === 'string') parts.push(b)
      else if (b.type === 'text') parts.push(String(b.text ?? ''))
      else parts.push(`[${String(b.type ?? 'block')}]`)
    }
    out.push(`## ${role}\n${parts.join('')}`)
  }
  return out.join('\n\n')
}

/**
 * 生成检查点内容块。
 *
 * @param {object} args
 * @param {string} args.text      被遮蔽区间的原文
 * @param {number} args.headChars 保留头部字符数
 * @param {number} args.tailChars 保留尾部字符数
 * @param {number} args.tokens    原区间的估算 token
 * @returns {Array<{type:'text', text:string}>} 直接作为 summarize() 的 summary 返回
 */
export function buildExtractiveCheckpoint({ text, headChars = 1000, tailChars = 1000, tokens = 0 }) {
  const s = String(text ?? '')
  const head = safeSlice(s, 0, Math.max(0, headChars))
  const tail = safeSlice(s, s.length - Math.max(0, tailChars), Math.max(0, tailChars))
  if (s.length <= head.length + tail.length + ELISION_MARKER.length) {
    // 区间本来就短：不截，否则「压缩」会比原文还长，宿主的收缩校验会直接判失败
    return [{ type: 'text', text: s }]
  }
  const note = `\n\n[... 已省略 ${Math.max(0, s.length - head.length - tail.length)} 字（约 ${tokens} tok） ...]`
  return [{ type: 'text', text: `${head}${note}${ELISION_MARKER}${tail}` }]
}

/** 估算字符 → token。只在宿主 token meter 不可用时兜底。 */
export function estimateTokens(text, charsPerToken = 3.5) {
  const cpt = Number(charsPerToken) > 0 ? Number(charsPerToken) : 3.5
  return Math.max(1, Math.round(String(text ?? '').length / cpt))
}

/**
 * 尝试把宿主的压缩后端换成提取式。
 *
 * 只在 ctx.compaction 空着的时候接管 —— 一个 context 只能挂一个压缩实现，
 * 硬抢会让另一侧（通常是自带的摘要后端）加载失败。
 *
 * @param {object} args
 * @param {object} args.ctx      Cordis 上下文
 * @param {object} args.config   插件配置（取 watermark / mode2 / metrics）
 * @param {Function} args.log
 * @param {Function} [args.loadBase] 取后端基类的方式；默认动态 import 宿主包。
 *   留这个口子是为了能在离线测试里喂真类进来（见 test/verify-watermark.mjs）。
 * @returns {Promise<{installed:boolean, reason:string, engine?:object}>}
 */
export async function installExtractiveBackend({ ctx, config, log, loadBase }) {
  const existing = typeof ctx?.get === 'function' ? ctx.get('compaction') : undefined
  if (existing !== undefined && existing !== null) {
    return { installed: false, reason: 'ctx.compaction 已被占用（宿主自带摘要后端在跑），不抢' }
  }
  let Base
  try {
    if (typeof loadBase === 'function') {
      Base = await loadBase()
    } else {
      const mod = await import('@deepseek-ai/dsh-compaction-basic')
      Base = mod?.BasicCompactionEngine ?? mod?.default
    }
  } catch (err) {
    return { installed: false, reason: `宿主没有 compaction-basic：${err?.message ?? err}` }
  }
  if (typeof Base !== 'function') {
    return { installed: false, reason: 'compaction-basic 没有导出可继承的后端类' }
  }

  const headChars = Number(config?.mode2?.truncateHead ?? 1000)
  const tailChars = Number(config?.mode2?.truncateTail ?? 1000)
  const charsPerToken = Number(config?.metrics?.charsPerToken ?? 3.5)

  class ExtractiveCompactionEngine extends Base {
    /**
     * 唯一需要覆写的钩子：压力判定、保留策略、引用、收缩校验都留在宿主那侧，
     * 这里只把「生成什么」换掉 —— 不生成，只切片。
     */
    async summarize(input, agent, signal) {
      if (signal?.aborted) throw signal.reason ?? new Error('aborted')
      const text = messagesToText(input?.messages)
      const tokens = estimateTokens(text, charsPerToken)
      log?.(`提取式检查点：区间 ${text.length} 字（约 ${tokens} tok）→ 头 ${headChars} + 尾 ${tailChars}`)
      const summary = buildExtractiveCheckpoint({ text, headChars, tailChars, tokens })
      // 没有经过 ctx.llm.stream()，所以是「未标记」那种返回形状：
      // 不带 llmStreamCall，provider/model 如实留空。
      return { summary, provider: '', model: '', rawOutput: [] }
    }
  }

  // 只把后端认识的键传下去：多传一个键会在构造时被判定为未知配置而拒载。
  // null 也要跳过 —— 默认值就是 null，而老版本后端没有 headroomTokens 这个键。
  const baseConfig = {}
  for (const k of [
    'thresholdRatio',
    'headroomTokens',
    'retainRatio',
    'retainTokens',
    'summarizationProvider',
    'summarizationModel',
    'maxTokens',
    'compactionRetries',
    'maxOverflowRetries',
    'modelPolicies',
    'auto',
  ]) {
    const v = config?.backend?.[k]
    if (v !== undefined && v !== null) baseConfig[k] = v
  }

  try {
    const engine = new ExtractiveCompactionEngine(ctx, baseConfig)
    return { installed: true, reason: '已接管 ctx.compaction（提取式检查点）', engine }
  } catch (err) {
    return { installed: false, reason: `接管失败：${err?.message ?? err}` }
  }
}
