/**
 * watermark.js — 水位线判定（纯逻辑，无 I/O、无宿主依赖）。
 *
 * 水位线只回答一个问题：当前用量比例该走哪一档。
 * 它不执行任何动作 —— 执行由 index.js 按判定结果分派。
 * 这样离线测试可以直接喂比例进来，不必模拟宿主。
 */

/** 四档，从低到高。 */
export const RUNGS = Object.freeze(['hold', 'prune', 'delegate', 'emergency'])

/** 档位说明，用于日志与状态输出。 */
export const RUNG_LABEL = Object.freeze({
  hold: '不动',
  prune: '确定性截断',
  delegate: '委托宿主压缩',
  emergency: '紧急压缩',
})

/** 新三档：按「什么时候压缩」命名。 */
export const STAGE_LABEL = Object.freeze({
  hold: '不动',
  soft: '轮末压缩',
  hard: '停任务并压缩',
})

export const DEFAULT_WATERMARK = Object.freeze({
  // 总开关
  enabled: true,
  // 触发确定性截断的比例（不调模型，只截过大工具输出的中段）
  pruneRatio: 0.5,
  // 软水位线：本轮自然结束后压缩
  softRatio: 0.55,
  // 硬水位线：本步结束后停任务，再压缩
  hardRatio: 0.65,
  // 100% 对应的窗口；0 = 用宿主上报的窗口
  windowTokens: 1048576,
  // 触发委托宿主压缩的比例（留空则退回 mode1.hardLimitRatio）
  compactRatio: null,
  // 紧急档：记为 context-overflow
  emergencyRatio: null,
  // 一次截断至少要省下的比例；省不到只记告警，不影响已落地的截断
  minGainRatio: 0.02,
  // 取数方式：auto 优先宿主 token meter，失败后退回字符估算
  measure: 'auto',
  // 哪几档启用（键是模式号）
  modes: { 1: true, 2: true },
  // 模式 2 是否允许委托宿主做摘要式压缩（默认不允许：模式 2 承诺全程 extractive）
  delegateInMode2: false,
  // 什么时候可见：'silent' 时不写日志
  logLevel: 'summary',
})

/** 把配置收敛成可用的形状。返回值里的 coerce 记录被夹住的地方，供状态输出如实报告。 */
export function resolveWatermark(raw, fallback = {}) {
  const cfg = { ...DEFAULT_WATERMARK, ...(raw ?? {}) }
  const coerce = []

  const clamp01 = (name, v, def) => {
    const n = Number(v)
    if (!Number.isFinite(n)) return def
    if (n <= 0) {
      coerce.push(`${name}=${v} 非正，已按 ${def} 处理`)
      return def
    }
    if (n > 1) {
      coerce.push(`${name}=${v} > 1，已夹到 1`)
      return 1
    }
    return n
  }

  cfg.pruneRatio = clamp01('pruneRatio', cfg.pruneRatio, DEFAULT_WATERMARK.pruneRatio)
  cfg.softRatio = clamp01('softRatio', cfg.softRatio, DEFAULT_WATERMARK.softRatio)
  cfg.hardRatio = clamp01('hardRatio', cfg.hardRatio, DEFAULT_WATERMARK.hardRatio)

  // 水位线必须单调：prune ≤ soft ≤ hard，否则后面的档永远够不着
  if (cfg.softRatio < cfg.pruneRatio) {
    coerce.push(`softRatio(${cfg.softRatio}) < pruneRatio(${cfg.pruneRatio})，已抬到 pruneRatio`)
    cfg.softRatio = cfg.pruneRatio
  }
  if (cfg.hardRatio < cfg.softRatio) {
    coerce.push(`hardRatio(${cfg.hardRatio}) < softRatio(${cfg.softRatio})，已抬到 softRatio`)
    cfg.hardRatio = cfg.softRatio
  }

  const windowTokens = Number(cfg.windowTokens)
  cfg.windowTokens =
    Number.isFinite(windowTokens) && windowTokens >= 0
      ? Math.trunc(windowTokens)
      : DEFAULT_WATERMARK.windowTokens

  // compactRatio / emergencyRatio 未显式给出时，退回模式 1 的旧键，保持既有行为
  const hardFallback = Number(fallback.hardLimitRatio)
  const emergencyFallback = Number(fallback.emergencyRatio)
  cfg.compactRatio = clamp01(
    'compactRatio',
    cfg.compactRatio ?? (Number.isFinite(hardFallback) ? hardFallback : 0.85),
    0.85,
  )
  cfg.emergencyRatio = clamp01(
    'emergencyRatio',
    cfg.emergencyRatio ?? (Number.isFinite(emergencyFallback) ? emergencyFallback : 0.98),
    0.98,
  )

  // 档位必须单调，否则后面的档永远够不着
  if (cfg.compactRatio < cfg.pruneRatio) {
    coerce.push(
      `compactRatio(${cfg.compactRatio}) < pruneRatio(${cfg.pruneRatio})，已抬到 pruneRatio`,
    )
    cfg.compactRatio = cfg.pruneRatio
  }
  if (cfg.emergencyRatio < cfg.compactRatio) {
    coerce.push(
      `emergencyRatio(${cfg.emergencyRatio}) < compactRatio(${cfg.compactRatio})，已抬到 compactRatio`,
    )
    cfg.emergencyRatio = cfg.compactRatio
  }

  const m = Number(cfg.minGainRatio)
  cfg.minGainRatio = Number.isFinite(m) && m > 0 ? m : 0
  if (!['auto', 'meter', 'estimate'].includes(cfg.measure)) {
    coerce.push(`measure=${cfg.measure} 不认识，已按 auto 处理`)
    cfg.measure = 'auto'
  }

  cfg.modes = {
    1: cfg.modes?.[1] !== false,
    2: cfg.modes?.[2] !== false,
  }

  return { cfg, coerce }
}

/**
 * 判定当前比例该走哪一档。
 * @param {{ratio:number, cfg:object}} args
 * @returns {'hold'|'prune'|'delegate'|'emergency'}
 */
export function decide({ ratio, cfg }) {
  if (!cfg || cfg.enabled === false) return 'hold'
  const r = Number(ratio)
  if (!Number.isFinite(r)) return 'hold'
  if (r >= cfg.emergencyRatio) return 'emergency'
  if (r >= cfg.compactRatio) return 'delegate'
  if (r >= cfg.pruneRatio) return 'prune'
  return 'hold'
}

/** 该档是否允许委托宿主压缩（模式与开关的组合判据）。 */
export function mayDelegate({ rung, mode, cfg }) {
  if (rung !== 'delegate' && rung !== 'emergency') return false
  if (mode === 2 && cfg.delegateInMode2 !== true) return false
  return true
}

/** 委托时用的 trigger 取值。宿主只认这两个。 */
export function triggerFor(rung) {
  return rung === 'emergency' ? 'context-overflow' : 'pressure'
}

/** 截断收益是否达标。未达标不是失败，只说明水位线在这条任务上没意义。 */
export function gainOf(before, after) {
  const b = Number(before)
  const a = Number(after)
  if (!Number.isFinite(b) || b <= 0) return 0
  if (!Number.isFinite(a)) return 0
  return Math.max(0, (b - a) / b)
}

export function gainAcceptable(gain, cfg) {
  return gain >= (cfg?.minGainRatio ?? 0)
}

/** 一行状态，给 ctx_status 用。 */
export function describeDecision(d) {
  if (!d) return '尚未判定'
  const pct = (v) => (Number.isFinite(v) ? `${(v * 100).toFixed(1)}%` : '—')
  if (d.stage) {
    return (
      `${STAGE_LABEL[d.stage] ?? d.stage}｜用量 ${d.used}/${d.window} tok = ${pct(d.ratio)}` +
      `（截断 ${pct(d.cfg?.pruneRatio)} / 轮末 ${pct(d.cfg?.softRatio)} / 停任务 ${pct(d.cfg?.hardRatio)}）` +
      `｜取数 ${d.source}` +
      (d.note ? `｜${d.note}` : '')
    )
  }
  return (
    `${RUNG_LABEL[d.rung] ?? d.rung}｜用量 ${d.used}/${d.window} tok = ${pct(d.ratio)}` +
    `（截断 ${pct(d.cfg?.pruneRatio)} / 委托 ${pct(d.cfg?.compactRatio)} / 紧急 ${pct(d.cfg?.emergencyRatio)}）` +
    `｜取数 ${d.source}` +
    (d.note ? `｜${d.note}` : '')
  )
}
