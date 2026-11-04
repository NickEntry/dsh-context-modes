/**
 * modes.js — 模式语义层：固定提示词、来源标签、健康度指标。
 *
 * 本文件是纯逻辑，不 import Cordis，便于离线测试。
 */

export const MODES = Object.freeze({
  1: 'full-retention',
  2: 'rule-routing',
})

export const MODE_LABEL = Object.freeze({
  1: '模式 1 · 全量保留',
  2: '模式 2 · 规则路由',
})

export const MODE_SUMMARY = Object.freeze({
  1: '什么都不做，但有一个安全阀。',
  2: '内容进来时就决定它的形态，永不事后改写。',
})

/** 来源标签。没有它，规则路由无从下手（无法「只归档工具输出、不动用户输入」）。 */
export const SOURCE_KINDS = Object.freeze([
  'system',
  'instructionInjection',
  'history',
  'toolCall',
  'toolResult',
  'memory',
  'worldBook',
  'skills',
  'workspace',
  'search',
])

/** 模式 1 的安全阀说明。逐字节静态，属于稳定前缀。 */
export const SAFETY_VALVE_PROMPT = `## 上下文安全阀

当前为「全量保留」模式：不主动压缩、不转储、不摘要。历史只追加。
用量越过水位线时，先对过大的工具输出做一次确定性截断（保留头尾，中段换成省略标记，不生成任何新文字）；
仍越线才委托宿主的压缩后端。两者都是安全机制，不属于模式语义。`

/** 模式 2 的路由说明。同样逐字节静态。 */
export const RULE_ROUTING_PROMPT = `## 上下文路由（写入时刻）

工具输出在写入上下文的时刻按确定性规则决定形态，这是主要决策点。
形态从 F1（全文）到 F5（索引摘要），全程 extractive，不生成摘要，不引入摘要幻觉。
当用量越过水位线时，允许对过大的工具输出再做一次确定性截断：保留头尾，中段换成省略标记。
这一步同样不生成任何新文字，只是把原文换成一个更短的表示；被截掉的原文始终可取回。
被压缩的原文一律写入归档；需要原文时用 fetch_archive(ref) 取回（只能追加到尾部）。
错误、异常、非零退出码、待办、用户硬性约束一律保持 F1，不受任何规则影响。`

/** 健康度阈值（可调，默认取自运行时经验值）。 */
export const HEALTH_THRESHOLDS = Object.freeze({
  growthPerTurnGreen: 8000,
  growthPerTurnYellow: 20000,
  cacheHitGreen: 0.85,
  cacheHitYellow: 0.6,
  repeatReadGreen: 0.1,
  repeatReadYellow: 0.3,
  toolFailureGreen: 0.1,
  toolFailureYellow: 0.3,
  fetchPerTurnGreen: 0.2,
  fetchPerTurnYellow: 0.5,
})

/**
 * 运行时健康度指标。输入一次会话的计量读数，输出红黄绿。
 * 这是共享设施，跨模式通用，也是决定「是否该换模式」的依据。
 */
export function healthReport(snapshot) {
  const T = HEALTH_THRESHOLDS
  const rows = []

  /** 越大越好（invert）或越大越差。 */
  const push = (name, value, green, yellow, invert = false) => {
    let level = 'green'
    if (invert) {
      if (value < green) level = 'red'
      else if (value < yellow) level = 'yellow'
    } else if (value > yellow) {
      level = 'red'
    } else if (value > green) {
      level = 'yellow'
    }
    rows.push({ name, value, level })
  }

  push('上下文增长率(Δtok/轮)', snapshot.growthPerTurn ?? 0, T.growthPerTurnGreen, T.growthPerTurnYellow)
  push('缓存命中率', snapshot.cacheHitRatio ?? 1, T.cacheHitGreen, T.cacheHitYellow, true)
  push('重复读取率', snapshot.repeatReadRatio ?? 0, T.repeatReadGreen, T.repeatReadYellow)
  push('工具失败率', snapshot.toolFailureRatio ?? 0, T.toolFailureGreen, T.toolFailureYellow)
  push('回灌频次(fetch/轮)', snapshot.fetchPerTurn ?? 0, T.fetchPerTurnGreen, T.fetchPerTurnYellow)

  const red = rows.filter((r) => r.level === 'red')
  return {
    rows,
    red,
    verdict: red.length === 0 ? 'green' : red.length <= 2 ? 'yellow' : 'red',
  }
}

/** 红灯对应的动作提示。 */
export const RED_ACTIONS = Object.freeze({
  '上下文增长率(Δtok/轮)': '形态路由失效或稳定前缀被动 —— 检查是否有动态内容进了头部',
  '缓存命中率': '稳定前缀被改动，或编辑发生在中段以后 —— 检查 prompt 前缀是否逐字节稳定',
  '重复读取率': '上下文里的信息没被有效利用 —— 检查指针描述是否足够，或归档检索是否失败',
  '工具失败率': '工具环境异常 —— 先排查工具本身，不要急着改上下文策略',
  '回灌频次(fetch/轮)': '模型在不看指针的情况下盲目取回 —— 检查描述符是否含「来源 + 位置 + 一句话内容」',
})

/**
 * 模式 2 的重复读取处理。
 * 消掉 agent 循环里最常见的浪费：反复读同一个文件确认同一件事。
 */
export function repeatReadAction(previous, current) {
  const same =
    previous &&
    current &&
    previous.size === current.size &&
    previous.hash === current.hash &&
    previous.mtime === current.mtime
  if (same) return { action: 'mask', note: '内容未变，见归档指针' }
  return { action: 'truncate-diff', note: '内容有变化，只保留差异部分' }
}
