/**
 * tokenizer.js — HuggingFace `tokenizer.json` 的纯 JS 计数实现（ByteLevel BPE）。
 *
 * 只做一件事：给定文本，返回它会被切成多少个 token。
 * 不生成 token 字符串、不调用模型、不依赖宿主包，也不做任何 I/O ——
 * 读文件由调用方负责，这样离线测试可以直接喂一个 JSON 对象进来。
 *
 * 支持范围（与 DeepSeek-V3 的 tokenizer.json 对齐）：
 *  - model.type = "BPE"（merges 为字符串数组，或旧版的二元组数组）
 *  - pre_tokenizer：Sequence / Split / ByteLevel（唯一会做的改写是切分与字节映射）
 *  - added_tokens：命中即算 1 个 token（特殊标记、占位标记）
 *  - normalizer：只接受空序列；出现别的归一化器就明确报不支持，
 *    宁可退回字符估算，也不静默算错。
 *
 * 计数结果按「已切好的片段」做记忆化，调用方再按事件 seq 缓存，
 * 于是每轮只重新切新增的消息（增量判断）。
 */

/** GPT-2 的 byte → unicode 字符表（ByteLevel 的标准映射）。 */
const BYTE_TO_CHAR = (() => {
  const bytes = []
  for (let i = 0x21; i <= 0x7e; i += 1) bytes.push(i)
  for (let i = 0xa1; i <= 0xac; i += 1) bytes.push(i)
  for (let i = 0xae; i <= 0xff; i += 1) bytes.push(i)
  const chars = [...bytes]
  let extra = 0
  for (let b = 0; b < 256; b += 1) {
    if (!bytes.includes(b)) {
      bytes.push(b)
      chars.push(256 + extra)
      extra += 1
    }
  }
  const table = new Array(256)
  for (let i = 0; i < bytes.length; i += 1) table[bytes[i]] = String.fromCharCode(chars[i])
  return table
})()

const UTF8 = new TextEncoder()
const GPT2_SPLIT =
  /'s|'t|'re|'ve|'m|'ll|'d| ?\p{L}+| ?\p{N}+| ?[^\s\p{L}\p{N}]+|\s+(?!\S)|\s+/gu

/** 把一段文本按字节映射成 ByteLevel 的字符序列。 */
function byteLevel(text) {
  const bytes = UTF8.encode(text)
  let out = ''
  for (let i = 0; i < bytes.length; i += 1) out += BYTE_TO_CHAR[bytes[i]]
  return out
}

/**
 * 为 added_tokens 建前缀树，避免用 800 多个分支的正则去扫长文本。
 * @param {string[]} contents 特殊标记原文
 * @returns {{root: object|null}}
 */
function buildTrie(contents) {
  if (contents.length === 0) return { root: null }
  const root = { next: new Map(), end: false }
  for (const content of contents) {
    let node = root
    for (const ch of content) {
      let child = node.next.get(ch)
      if (!child) {
        child = { next: new Map(), end: false }
        node.next.set(ch, child)
      }
      node = child
    }
    node.end = true
  }
  return { root }
}

/**
 * 在 text[index] 处找最长的特殊标记；返回长度，未命中返回 0。
 * @param {{root: object|null}} trie 前缀树
 * @param {string} text 待扫描文本
 * @param {number} index 起始位置（按 UTF-16 码元）
 * @returns {number}
 */
function longestSpecialAt(trie, text, index) {
  let node = trie.root
  let matched = 0
  let i = index
  while (i < text.length) {
    const child = node.next.get(text[i])
    if (!child) break
    node = child
    i += 1
    if (node.end) matched = i - index
  }
  return matched
}

/**
 * HF `Split`（Isolated）：匹配到的片段各自独立成片，未匹配的文本照原样保留。
 * @param {string[]} pieces 当前片段
 * @param {RegExp} re 已带 g 标志的正则
 * @returns {string[]}
 */
function splitIsolated(pieces, re) {
  const out = []
  for (const piece of pieces) {
    let last = 0
    for (const m of piece.matchAll(re)) {
      const text = m[0]
      if (!text) continue
      if (m.index > last) out.push(piece.slice(last, m.index))
      out.push(text)
      last = m.index + text.length
    }
    if (last < piece.length) out.push(piece.slice(last))
  }
  return out
}

/** 解析 tokenizer.json 里的 pre_tokenizer 描述。 */
function compilePreTokenizer(spec) {
  const steps = []
  const visit = (node) => {
    if (node == null) return
    const type = String(node.type ?? '')
    switch (type) {
      case 'Sequence':
        for (const child of node.pretokenizers ?? []) visit(child)
        return
      case 'Split': {
        const pattern = node.pattern?.Regex
        if (typeof pattern !== 'string') throw new Error('Split 只支持 Regex 模式')
        const behavior = String(node.behavior ?? 'Isolated')
        if (node.invert === true) throw new Error('Split.invert 不支持')
        if (behavior !== 'Isolated') throw new Error(`Split.behavior=${behavior} 不支持`)
        steps.push({ kind: 'split', re: new RegExp(pattern, 'gu') })
        return
      }
      case 'ByteLevel':
        if (node.use_regex !== false) steps.push({ kind: 'split', re: GPT2_SPLIT })
        steps.push({ kind: 'bytes' })
        return
      default:
        throw new Error(`pre_tokenizer.type=${type || '(空)'} 不支持`)
    }
  }
  visit(spec)
  return steps
}

/** 解析 normalizer：只接受空序列（DeepSeek 的 tokenizer.json 就是空的）。 */
function assertNeutralNormalizer(spec) {
  if (spec == null) return
  const type = String(spec.type ?? '')
  if (type === 'Sequence') {
    if ((spec.normalizers ?? []).length === 0) return
    throw new Error('normalizer 只支持空 Sequence')
  }
  if (type === 'Precompiled' || type === 'BertNormalizer') throw new Error(`normalizer.type=${type} 不支持`)
  throw new Error(`normalizer.type=${type || '(空)'} 不支持`)
}

/**
 * 从 tokenizer.json 的内容建一个计数器。
 *
 * @param {object} json 已解析的 tokenizer.json
 * @returns {{ok:true, count:(text:string)=>number, info:object}|{ok:false, error:string}}
 */
export function createCounter(json) {
  try {
    assertNeutralNormalizer(json?.normalizer)
    const model = json?.model ?? {}
    if (model.type !== 'BPE') return { ok: false, error: `model.type=${model.type ?? '(空)'} 不是 BPE` }
    if (!model.vocab || typeof model.vocab !== 'object') return { ok: false, error: '缺少 model.vocab' }

    const vocab = new Map(Object.entries(model.vocab))
    const ranks = new Map()
    const merges = model.merges ?? []
    for (let i = 0; i < merges.length; i += 1) {
      const row = merges[i]
      const key = Array.isArray(row) ? row.join(' ') : String(row)
      if (!ranks.has(key)) ranks.set(key, i)
    }

    const added = Array.isArray(json?.added_tokens) ? json.added_tokens : []
    // added_tokens 的 id 在 vocab 之外（128000+），所以不能拿 vocab 过滤：
    // 每个特殊标记命中后固定算 1 个 token。
    const specials = [...new Set(added.map((t) => String(t?.content ?? '')).filter(Boolean))]
    const specialTrie = buildTrie(specials)

    const steps = compilePreTokenizer(json?.pre_tokenizer)
    const pieceCache = new Map()
    const CACHE_LIMIT = 200_000

    const bpeCount = (piece) => {
      if (piece.length === 0) return 0
      const cached = pieceCache.get(piece)
      if (cached !== undefined) return cached
      let parts = Array.from(piece)
      if (parts.length === 1) {
        const n = vocab.has(parts[0]) ? 1 : model.byte_fallback === true ? 1 : 1
        pieceCache.set(piece, n)
        return n
      }
      while (parts.length > 1) {
        let bestRank = Infinity
        let bestIdx = -1
        for (let i = 0; i < parts.length - 1; i += 1) {
          const rank = ranks.get(`${parts[i]} ${parts[i + 1]}`)
          if (rank !== undefined && rank < bestRank) {
            bestRank = rank
            bestIdx = i
          }
        }
        if (bestIdx < 0) break
        const merged = parts[bestIdx] + parts[bestIdx + 1]
        const next = []
        for (let i = 0; i < parts.length; i += 1) {
          if (i === bestIdx) {
            next.push(merged)
            i += 1
          } else {
            next.push(parts[i])
          }
        }
        parts = next
      }
      if (pieceCache.size >= CACHE_LIMIT) pieceCache.clear()
      pieceCache.set(piece, parts.length)
      return parts.length
    }

    /** 一段不含特殊标记的文本 → token 数。 */
    const countPlain = (text) => {
      if (!text) return 0
      let pieces = [text]
      for (const step of steps) {
        if (step.kind === 'split') pieces = splitIsolated(pieces, step.re)
        else if (step.kind === 'bytes') pieces = pieces.map(byteLevel)
      }
      let total = 0
      for (const piece of pieces) total += bpeCount(piece)
      return total
    }

    const count = (text) => {
      const s = String(text ?? '')
      if (!s) return 0
      if (!specialTrie.root) return countPlain(s)
      let total = 0
      let plainStart = 0
      let i = 0
      while (i < s.length) {
        const match = longestSpecialAt(specialTrie, s, i)
        if (match === 0) {
          i += 1
          continue
        }
        if (i > plainStart) total += countPlain(s.slice(plainStart, i))
        total += 1
        i += match
        plainStart = i
      }
      if (plainStart < s.length) total += countPlain(s.slice(plainStart))
      return total
    }

    return {
      ok: true,
      count,
      info: {
        vocabSize: vocab.size,
        merges: ranks.size,
        addedTokens: specials.length,
        preTokenizer: steps.map((s) => s.kind).join('→') || '(无)',
      },
    }
  } catch (err) {
    return { ok: false, error: err?.message ?? String(err) }
  }
}

/**
 * 从磁盘读取 tokenizer.json 并建计数器的同步版本。
 * @param {string} filePath tokenizer.json 路径
 * @param {{readFileSync?:Function}} [io] 便于测试注入
 * @returns {{ok:true, count:(text:string)=>number, info:object, bytes:number}|{ok:false, error:string}}
 */
export function loadCounter(filePath, io = {}) {
  const read = io.readFileSync ?? (async () => null)
  try {
    const text = read(filePath)
    if (typeof text !== 'string') return { ok: false, error: `读不到 ${filePath}` }
    const json = JSON.parse(text)
    const made = createCounter(json)
    if (!made.ok) return made
    return { ...made, bytes: text.length }
  } catch (err) {
    return { ok: false, error: `加载 tokenizer 失败：${err?.message ?? err}` }
  }
}
