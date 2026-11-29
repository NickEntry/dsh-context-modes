/**
 * watermark.js — 水位线判定（纯逻辑，无 I/O、无宿主依赖）。
 *
 * 水位线只回答一个问题：当前用量比例该走哪一档。
 * 它不执行任何动作 —— 执行由 index.js 按判定结果分派。
 * 这样离线测试可以直接喂比例进来，不必模拟宿主。
 */

/** 三档：按「什么时候压缩」命名。 */
export const STAGE_LABEL = Object.freeze({
  hold: '不动',
  soft: '轮末压缩',
  hard: '压缩并停任务',
})

export const DEFAULT_WATERMARK = Object.freeze({
  // 总开关
  enabled: true,
  // 软水位线：本轮自然结束后压缩
  softRatio: 0.55,
  // 硬水位线：本步结束后停任务，再压缩
  hardRatio: 0.65,
  // 100% 对应的窗口；0 = 用宿主上报的窗口
  windowTokens: 1048576,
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
export function resolveWatermark(raw) {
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

  cfg.softRatio = clamp01('softRatio', cfg.softRatio, DEFAULT_WATERMARK.softRatio)
  cfg.hardRatio = clamp01('hardRatio', cfg.hardRatio, DEFAULT_WATERMARK.hardRatio)

  // 水位线必须单调：soft ≤ hard，否则后一档永远够不着
  if (cfg.hardRatio < cfg.softRatio) {
    coerce.push(`hardRatio(${cfg.hardRatio}) < softRatio(${cfg.softRatio})，已抬到 softRatio`)
    cfg.hardRatio = cfg.softRatio
  }

  const windowTokens = Number(cfg.windowTokens)
  cfg.windowTokens =
    Number.isFinite(windowTokens) && windowTokens >= 0
      ? Math.trunc(windowTokens)
      : DEFAULT_WATERMARK.windowTokens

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

/** 一行状态，给 ctx_status 用。 */
export function describeDecision(d) {
  if (!d) return '尚未判定'
  const pct = (v) => (Number.isFinite(v) ? `${(v * 100).toFixed(1)}%` : '—')
  if (d.stage) {
    return (
      `${STAGE_LABEL[d.stage] ?? d.stage}｜用量 ${d.used}/${d.window} tok = ${pct(d.ratio)}` +
      `（轮末压缩 ${pct(d.cfg?.softRatio)} / 压缩并停任务 ${pct(d.cfg?.hardRatio)}）` +
      `｜取数 ${d.source}` +
      (d.note ? `｜${d.note}` : '')
    )
  }
  return `用量 ${d.used}/${d.window} tok = ${pct(d.ratio)}｜取数 ${d.source}`
}
