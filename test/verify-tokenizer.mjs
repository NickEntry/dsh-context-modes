/**
 * verify-tokenizer.mjs — 验证 tokenizer.json 计数与增量缓存。
 *
 * 用一份最小的 ByteLevel BPE 词表锁定行为：
 *   - 合并优先级按 merges 顺序，不做反向猜测
 *   - added_tokens 命中固定算 1 个 token
 *   - 不支持的模型/归一化器明确报错，而不是静默算错
 *   - 同一段文本重复计数走缓存，结果稳定
 *
 * 用法：node test/verify-tokenizer.mjs
 */

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import * as tokenizer from '../lib/tokenizer.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, '..')
const FIXTURE = path.join(ROOT, 'test', 'fixtures', 'tokenizer-mini.json')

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
const eq = (name, actual, expected) =>
  ok(name, actual === expected, `实际=${JSON.stringify(actual)} 期望=${JSON.stringify(expected)}`)
const section = (t) => console.log(`\n── ${t} ──`)

section('A. 加载与校验')

const json = JSON.parse(fs.readFileSync(FIXTURE, 'utf8'))
const made = tokenizer.createCounter(json)
ok('最小 BPE 词表可加载', made.ok, made.ok ? '' : made.error)
if (!made.ok) {
  console.log(`\n无法继续：${made.error}`)
  process.exit(1)
}

eq('词表大小', made.info.vocabSize, 265)
eq('merges 数量', made.info.merges, 9)
eq('added_tokens 数量', made.info.addedTokens, 1)
eq('pre_tokenizer 步骤', made.info.preTokenizer, 'bytes')

section('B. 计数')

eq('hello 合并成 1 个 token', made.count('hello'), 1)
eq('hello world = 1 + 1', made.count('hello world'), 2)
eq('world 无合并前缀时逐字符', made.count('world'), 5)
eq('空串是 0', made.count(''), 0)
eq('纯 ASCII 大写不合并', made.count('XYZ'), 3)
eq('added_token 单独算 1 个', made.count('<|special|>'), 1)
eq('added_token 与正文分开算（空格 + hello 各 1）', made.count('<|special|> hello'), 3)
eq('重复计数结果稳定', made.count('hello world'), made.count('hello world'))
eq('中文按 UTF-8 字节计', made.count('你好'), 6)

section('C. 不支持的输入明确拒绝')

const notBpe = tokenizer.createCounter({ model: { type: 'WordPiece', vocab: {} } })
ok('非 BPE 模型被拒绝', notBpe.ok === false && notBpe.error.includes('BPE'), notBpe.error)

const badNorm = tokenizer.createCounter({
  model: { type: 'BPE', vocab: { a: 0 }, merges: [] },
  normalizer: { type: 'NFKC' },
})
ok('不认识的归一化器被拒绝', badNorm.ok === false && badNorm.error.includes('normalizer'), badNorm.error)

const badPre = tokenizer.createCounter({
  model: { type: 'BPE', vocab: { a: 0 }, merges: [] },
  pre_tokenizer: { type: 'Metaspace' },
})
ok('不认识的 pre_tokenizer 被拒绝', badPre.ok === false && badPre.error.includes('pre_tokenizer'), badPre.error)

const missing = tokenizer.loadCounter(path.join(ROOT, 'test', 'fixtures', 'nope.json'), {
  readFileSync: () => null,
})
ok('文件缺失时返回失败而不是抛错', missing.ok === false)

section('D. 增量缓存（插件按 seq 缓存，这里验证纯函数可复用）')

const counts = new Map()
const countOnce = (text) => {
  if (!counts.has(text)) counts.set(text, made.count(text))
  return counts.get(text)
}
eq('同段文本第一次计数', countOnce('hello world'), 2)
eq('同段文本第二次命中缓存', countOnce('hello world'), 2)

console.log('\n══════════════════════════════════════')
console.log(`通过 ${pass} / 失败 ${fail}`)
if (failures.length) {
  console.log('\n失败清单：')
  for (const f of failures) console.log(`  ✘ ${f}`)
}
process.exit(fail === 0 ? 0 : 1)
