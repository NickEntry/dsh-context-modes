# dsh-context-modes

DeepSeek Harness 插件：**上下文管理模式（两档）** + **世界书**（kelivo JSON 格式）。

- **模式 1 · 全量保留** —— 什么都不做，但有一个安全阀。
- **模式 2 · 规则路由** —— 内容进来时就决定它的形态，永不事后改写。

用途：验证「长线任务里，上下文该不该被改写、由谁在什么时刻决定形态」这条路线在真实宿主上是否稳定。

> 关于本插件的更大设计背景，见文末「姊妹仓库」。

---

## 1. 安装

### 1.1 从本地目录安装

```sh
dsh plugin --profile <你的profile> add /path/to/dsh-context-modes
```

安装后 `dsh` 会把 `dsh-context-modes` 追加到 profile 的 `dsh.profile.bundles`。

验证层是否生效（不启动宿主）：

```sh
dsh --profile <你的profile> --dump-config    # 应出现 "# == dsh-context-modes" 这一层
dsh --profile <你的profile>
```

### 1.2 用 `--patch` 覆盖层试装（不改 profile）

```sh
dsh web --patch ./cordis.patch.yml
```

### 1.3 运行时检查

进入会话后让模型调用：

```
ctx_status      # 状态、计量、健康度、能力探测
ctx_help        # 两档模式的分工与选择判据
```

---

## 2. 两档模式

| 模式 | 名称 | 决策者 | 决策时机 | 本插件中的落点 |
|---|---|---|---|---|
| 1 | 全量保留 | — | — | 只注入安全阀说明；越过水位线时先确定性截断，再委托 `ctx.compaction` 压缩 |
| 2 | 规则路由 | 确定性规则 | **写入时刻** | `tools/post-execute` 改写 tool result 的 content；越过水位线时对过大工具输出再截一次 |

两档共用同一条**水位线**（§2.4）：先做不调模型的确定性截断，压不下去才考虑委托压缩。

切换：

```
ctx_mode({ mode: 2, reason: "工具输出占大头" })
```

两档的固定提示词是**函数式注册**，切换时不重新注册、不改稳定前缀的字节数——稳定前缀逐字节不变是缓存命中的前提。

### 2.1 模式 1：全量保留

所有内容以原始形态进入上下文，不做转储、截断、摘要、屏蔽。历史只追加。

**适用**：短任务（预计轮数 × 每轮 token < 窗口 × 0.85）；需要完全可复现的调试场景；模式 2 的对照组。

**为什么它必须存在**：它是模式 2 的对照组。任何新策略上线，先用模式 1 跑一遍基线，才能量化「省了多少 / 贵了多少 / 成功率变化」。没有基线就没有结论。

**溢出兜底**：模式 1 不做主动管理，但不能没有安全阀——一次超限就是整轮失败。越过水位线时先做一次确定性截断（不调模型），仍越线才委托宿主的 compaction 引擎，并记录告警。

### 2.2 模式 2：规则路由

由确定性规则在**写入时刻**决定每条内容的形态，一次定终身，永不事后改写。

**核心价值不是省钱，是两件事**：

1. **容量** —— 让任务处理远超窗口的数据量
2. **零幻觉** —— 全程 extractive，原文一个字不改，不引入摘要幻觉

#### 内容形态

| # | 形态 | 表示 | 幻觉风险 | 上下文成本 |
|---|---|---|---|---|
| F1 | 全文 | 原始内容 | 无 | 100% |
| F2 | 截断 + 尾注 | 头 N + 尾 M + `[… 已归档 8.2k tok ref#a3f9]` | 无 | 可配 |
| F3 | masking 占位符 | `[output masked: 8.2k tok, ref#a3f9]` | 无 | ~10 token |
| F4 | 仅指针 | `[archived ref#a3f9 \| 8.2k tok \| tool:read_file \| src/x.ts:120-380 \| 一句话描述]` | 无 | ~40 token |
| F5 | 索引摘要 | 一行描述，不含内容 | 无 | ~20 token |

**这里没有「用摘要替换原文」这一档。** 摘要在本设计里只承担索引职责，不承担内容职责。

#### 路由规则

优先级从上到下，命中即停。所有阈值都是建议初值，必须实测调整。

| 优先级 | 条件 | 形态 |
|---|---|---|
| 1 | 来源 = user / system / 工具定义 | F1（**永不自动路由**） |
| 2 | 内容被标记 protected（报错、异常、非零退出码、TODO、用户强调） | F1 |
| 3 | base64 / data URI / 高熵二进制 | F4 |
| 4 | 同一路径 / URL 的第 2 次及以后读取 | F4 |
| 5 | 空输出或纯重复行 | F3 |
| 6 | 长度 > `hugeThreshold`（32k） | F4 |
| 7 | 长度 > `largeThreshold`（8k） | F2（头 1k + 尾 1k） |
| 8 | 长度 > `smallThreshold`（2k） | F2 或 F3（按内容类型） |
| 9 | 其他 | F1 |

#### protected：不可路由标记

以下内容**只能 F1**，无论多大：

- 报错信息、异常栈、非零退出码
- 失败的尝试及其原因
- 用户明确说「记住这个」的内容
- 未完成的 TODO、未验证的假设

理由：自我压缩有信息损失偏差，倾向把失败总结得很漂亮，而失败细节往往最有价值。这条规则的作用是**从机制上禁止改写这类内容**，而不是依赖模型自觉。

#### 完整流程

```
内容产生（工具返回 / 网页抓取 / 文件读取）
    │
    ├─ 1. 全文写入归档（无条件，永不跳过）
    ├─ 2. 规则匹配（优先级表）
    ├─ 3. 生成形态（F1–F5）
    ├─ 4. 生成描述符（一行，≤ 60 字）
    └─ 5. 追加到上下文（只追加，不改已有消息）
```

**关键：第 1 步在规则匹配之前。** 先存再决定形态，避免「判断出错导致原文永久丢失」。

### 2.3 任务锚点

**任何掩码 / 截断 / 归档操作之后，必须在压缩后上下文的头部注入一条当前任务陈述。**

纯位置规则（「保留最近 N 轮」）在 20k 上下文即失效：模型取回了正确的归档原文，却转头去回答历史里的旧问题。这不是召回失败，是 context distraction——注意力被历史主导。

修复方式是补一条任务陈述，极简即可：

```
历史已结清。当前任务：<用一句话复述最后一条用户指令>
```

实现约束：

- 锚点放在**压缩块之后、当前轮之前**
- 内容从**最后一条 user 消息**提取，不要自己概括（概括会引入偏差）
- 锚点本身计入 token 预算，成本可忽略（一句话）

本插件在模式 2 下自动注入，且做了幂等保护（同一条锚点不重复注入）。

**压缩会把锚点一起遮蔽，所以幂等记账必须能被重置。** 会话日志是 append-only 的：被压缩掉的原始事件仍在日志里，只靠"扫事件流找锚点"判断不出它还在不在当前上下文里。插件用两条判据重置记账：

- 见到 `compaction/start`、`compaction/prune` 一类事件（说明 surface 被替换过）
- 宿主的 `session.surface.replaceGeneration` 换代

重置之后下一轮会重新注入锚点。少了这一步，第一次压缩之后上下文里就再也没有任务陈述了——而那正是 §2.3 存在的原因。

---

## 2.4 水位线（两档通用）

水位线只回答一个问题：**当前用量该走哪一档**。档位从低到高：

| 档 | 触发线 | 动作 | 是否调模型 |
|---|---|---|---|
| 不动 | < `pruneRatio` | 什么都不做 | 否 |
| 确定性截断 | ≥ `pruneRatio` | 把过大的工具输出换成「头 + 省略标记 + 尾」 | **否** |
| 委托压缩 | ≥ `compactRatio` | 交给 `ctx.compaction` | 看后端 |
| 紧急 | ≥ `emergencyRatio` | 同上，trigger 记为 `context-overflow` | 看后端 |

关键在顺序：**先截断，截完重新取数，再决定要不要委托。** 确定性截断不调模型，常常一步就把压力压回线下，于是后面的摘要式压缩根本不触发——这比"先摘要、再来修剪工具输出"便宜得多。

取数两条路，都要说清是哪一条：

- `ctx.tokenMeter.measure(session)`：可能锚定在最近一次真实 provider usage 上（`baseline.kind === 'usage'`），这是首选
- 字符估算（`charsPerToken`）：meter 缺失或抛错时的退路。已知故障是 meter 的适配器少一个方法会抛 TypeError，插件只降级一次、之后不再每步重试

参数写在 `watermark:` 块里（见 `cordis.patch.yml`）。`compactRatio` / `emergencyRatio` 留空时退回 `mode1.hardLimitRatio` / `mode1.emergencyRatio`，老 profile 不用改写。

**模式 2 默认不委托摘要式压缩**（`watermark.delegateInMode2: false`）：本模式的承诺是全程 extractive，硬塞一个摘要进去等于自己拆自己的台。需要给模式 2 配安全阀时再打开。

**`minGainRatio` 不是开关。** 截断已经落地了，事后"不认账"没有意义；这个值只决定要不要告警。省得太少说明水位线在这条任务上没意义——该调的是水位线，不是把截断撤掉。

---

## 2.5 提取式检查点（可选后端）

宿主的压缩后端（`ctx.compaction`）是可以换的。本插件带一个替换实现：把"调模型写摘要"换成"切片"。

```
[压缩前]  一整段历史（含大段工具输出）
[压缩后]  头 1000 字 + 省略标记 + 尾 1000 字     ← 一个字都没有生成
```
内容产生（工具返回 / 网页抓取 / 文件读取）
    │
    ├─ 1. 全文写入归档（无条件，永不跳过）
    ├─ 2. 规则匹配（优先级表）
    ├─ 3. 生成形态（F1–F5）
    ├─ 4. 生成描述符（一行，≤ 60 字）
    └─ 5. 追加到上下文（只追加，不改已有消息）
```

**关键：第 1 步在规则匹配之前。** 先存再决定形态，避免「判断出错导致原文永久丢失」。

上面这条是**写入时刻**的路径，不会改动已有消息。水位线（§2.4）是另一条：它按用量决定要不要对**已经写进去**的过大工具输出再做一次确定性截断，同样一个字都不生成，原文同样还在归档里。两条路径互不覆盖——写入时刻已经截过的结果不会再被截第二次（低于截断预算）。

---

## 3. 归档与回灌

### 3.1 归档条目

```text
ArchiveEntry {
  ref            // 内容寻址（确定性，同内容同 ref）
  chars, tokens
  source         // toolResult:read_file ...
  path, range
  descriptor     // 一行描述，承担索引职责
  form           // F1–F5
  protected
  createdAt
  sessionId
}
```

### 3.2 回灌语义

```text
fetch_archive(ref) → 追加一条新消息，内容为完整原文
```

三条硬规则：

1. **只能追加到尾部**，不能插回原位。插入会破坏从该位置起的所有缓存。
2. **回灌是确定性的**：ref 存在则必然返回完整原文，ref 不存在则明确报错。不做相似度匹配，不做模糊查找。
3. **原文可能出现两次**（当初的指针 + 现在的全文）。用 ref 去重展示，但不要试图删除第一次出现的位置——那会破坏缓存。

**为什么必须是引用而不是检索**：

```text
检索式：query → 相似度 → 可能返回片段，可能召回失败
引用式：ref   → 直接寻址 → 必然返回完整原文
```

检索失败不会报错，它静默地让模型基于缺失信息继续推理，然后编一个看起来合理的答案。

### 3.3 归档三条原则

1. **默认永远存**，不存在「是否存储」的开关。存储不占上下文、不花钱。
2. **永不自动删除**。需要控制的是索引查询成本，不是存储量。
3. **分层**：热（本会话最近）/ 温（本会话全部）/ 冷（跨会话历史，需显式展开）。

### 3.4 归档安全

归档层是新的泄露面。工具输出会混入凭据，一旦进归档就同时存在于上下文、磁盘、索引、导出包。

必须做三件事：

1. **写入时刻脱敏**：模式匹配 `ghp_` / `sk-` / `AKIA` / `BEGIN PRIVATE KEY` / `://user:pass@` / JWT 三段式 → 替换占位符
2. **静态加密**，密钥不进归档目录
3. **导出时二次扫描**，默认剔除归档原文，只留指针与描述

脱敏必须在写入时刻做，事后清理一定漏。

> ⚠️ **本插件尚未实现脱敏**，见 §7 已知缺口。

---

## 4. 世界书（kelivo JSON 格式）

字段支持**完整对齐** kelivo 的世界书格式。

| 字段 | 支持 | 语义 |
|---|---|---|
| `id` / `name` / `description` / `enabled` | ✅ | 书级元数据 |
| `entries[].id` / `name` | ✅ | 条目标识；`name` 为空时用 `worldbook.unnamedLabel` 兜底 |
| `entries[].enabled` | ✅ | false 时只登记不注入 |
| `entries[].priority` | ✅ | 命中结果按升序排序 |
| `entries[].content` | ✅ | 注入内容 |
| `entries[].constantActive` | ✅ | true 时常驻激活，不参与关键词匹配 |
| `entries[].keywords` | ✅ | 关键词列表 |
| `entries[].useRegex` | ✅ | 正则匹配；**正则非法时降级为不命中并告警，不抛错** |
| `entries[].caseSensitive` | ✅ | 仅对字面 / 正则匹配生效 |
| `entries[].scanDepth` | ✅ | 回看最近 N 条消息；未配置时用 `defaultScanDepth` |
| `entries[].injectDepth` | ✅ | 解析并保留；注入位置实现见 §4.2 |
| `entries[].role` | ✅ | `USER` / `ASSISTANT` / `SYSTEM`，解析并保留 |
| `entries[].position` | ✅ | 五种位置全部支持，见 §4.2 |

### 4.1 配置

```yaml
- insert:
    - id: context-modes
      name: 'dsh-context-modes'
      inject: [systemPrompt, tools]
      config:
        mode: 2
        worldbook:
          enabled: true
          paths:
            - /abs/path/your-worldbook.json
          inject: true
          defaultScanDepth: 4
```

`paths` 可挂多本；同 `name` + `position` 的条目视为同一条，**后者覆盖前者**。

### 4.2 注入位置 → 实现通道

| `position` | 实现通道 | 保真度 |
|---|---|---|
| `BEFORE_SYSTEM_PROMPT` | `ctx.systemPrompt.section({ order: -50 })` | ✅ 精确 |
| `AFTER_SYSTEM_PROMPT` | `ctx.systemPrompt.section({ order: 150 })` | ✅ 精确 |
| `TOP_OF_CHAT` | `agent.inject()`（追加为 user 消息） | ⚠️ 见 §6.2 |
| `BOTTOM_OF_CHAT` | `agent.inject()`（追加为 user 消息） | ⚠️ 见 §6.2 |
| `AT_DEPTH` | `agent.inject()`（追加为 user 消息） | ⚠️ 见 §6.2 |

### 4.3 检查

```
worldbook_status({ reload: true })
worldbook_status({ probe: "关键词3" })     # 对一段文本干跑匹配，打印命中 / 跳过与原因
```

---

## 5. 工具面（7 个）

| 工具 | 用途 |
|---|---|
| `ctx_mode` | 查看 / 切换模式（1 或 2） |
| `ctx_status` | 状态、计量、健康度、能力探测、告警 |
| `ctx_help` | 两档模式分工与选择判据 |
| `fetch_archive` | 按 ref 取回原文，追加到尾部（确定性，不做模糊匹配） |
| `search_archive` | 搜归档，返回指针列表（不返回全文） |
| `archive_stat` | 归档统计：条目数 / 总 token / 总字数 |
| `worldbook_status` | 世界书加载与干跑匹配 |

---

## 6. 未实现项与保真度偏差（如实报告）

**凡宿主没有提供合法通道的能力，插件不伪造、不静默失败，而是明确返回未实现或如实标注。**

### 6.1 委托压缩依赖宿主 compaction

委托那一档在 `ctx.compaction` 缺失时**不生效**，`ctx_status` 会在「能力探测」段落里直接写出来。此时确定性截断仍然可用（那是我们自己的路径，不需要宿主提供压缩服务）。插件不会假装做了压缩。

### 6.1.1 确定性截断依赖宿主 pruner

确定性截断那一档用的是宿主的 `ctx.toolResultPruner`（`dsh-compaction-tool-result-pruner`）——它本身就是"头 + 省略标记 + 尾"，只是触发时机不同：宿主只在压缩触发后才修剪，本插件把它提前到自己的水位线。缺这个服务时该档跳过，状态里如实标注。

**它的预算归它自己管**（`thresholdChars 8192 / headChars 4096 / tailChars 1024`），不是本插件的配置项。想调这两个数，改的是那一行的配置；本插件的 `F2` 头尾参数只管**写入时刻**那一条路径。两处都改同一批工具输出会让"显示"和"动作"各用一份数，不要同时调。

### 6.2 世界书历史内注入的保真度偏差

`TOP_OF_CHAT` / `BOTTOM_OF_CHAT` / `AT_DEPTH` 在 kelivo 里是**按位置插入到对话历史**。

DSH 没有「把消息插到历史中段」的通道：

- `agent.inject()` 追加为 user 角色消息，只能落到**尾部**（文档：appends durable context the NEXT model request sees）；
- 历史中段插入只能靠 `compactRegion` 的 replace，而它必须覆盖一段完整区间，会把被覆盖的内容一并吞掉。

本插件的处理：这三类位置统一走 `agent.inject()`，落到**压缩块之后、当前轮之前**。

这与 kelivo 的 `AT_DEPTH` 语义**不等价**：`AT_DEPTH=3` 期望插到倒数第 3 条消息处，本实现只能插到尾部。`injectDepth` 因此只被解析与保留，不参与定位。这是已知偏差，不是 bug。

### 6.3 `role` 字段不生效于历史内注入

`agent.inject()` 固定产生 user 角色消息。`entries[].role = ASSISTANT` 在 `TOP_OF_CHAT` / `AT_DEPTH` 等位置无法兑现。提示词层（`BEFORE_SYSTEM_PROMPT` / `AFTER_SYSTEM_PROMPT`）没有角色概念，也不受影响。

### 6.4 token 计量是字符估算

宿主没有稳定暴露 tokenizer 给插件，`ctx.tokenMeter` 本身也是启发式（四字符一 token，官方标注对 CJK 与 JSON Schema 偏低）。本插件的取数顺序是 **meter 优先、字符估算兜底**，两条路都不等于精确 token 数，`ctx_status` 会写明这一步用的是哪一条。

### 6.5 归档层无脱敏

见 §3.4。归档会落盘工具输出原文，凭据可能随之进磁盘。

### 6.6 提取式后端未在真实宿主上跑过

§2.5 那条后端路径的**类机制**已经拿真的 0.2.1-rc.2 宿主包验过（能继承、能接管、`summarize()` 返回形状被接受、检查点比原文小），但**没有在完整的 dsh 宿主里跑过一次真实压缩**——开发机上没有能跑起来的宿主。要升级这条证据，得在一台装好 dsh 的机器上触发一次真实压缩，确认 `compaction/summary` 落地的节点里装的是头尾切片而不是模型写的摘要。

---

## 7. 离线自检

```sh
node test/run-tests.mjs           # 纯逻辑 + mock 宿主加载 + 工具面 + 泄露检查
node test/verify-delegation.mjs   # 带 compaction 能力的 mock 宿主：委托路径与参数形状
node test/verify-watermark.mjs    # 水位线档位、截断先于委托、meter 降级、锚点重置

# 可选：拿真的宿主包验「接管压缩后端」这条路（需要一份装了宿主包的目录）
DSH_PKGS=/path/to/host node test/verify-watermark.mjs
```

**`run-tests.mjs`** 覆盖：世界书全字段解析与匹配行为（含 scanDepth 边界、非法正则、坏书容错）、路由规则全 9 条优先级、形态生成确定性、surrogate pair 安全、任务锚点（含幂等）、覆盖率校验、两档提示词的静态性、7 个工具在 mock 宿主上的注册与调用、缺可选服务时的降级路径、事件流计量、`post-execute` 改写与 protected 放行，以及**发布物内容检查**（见下）。

**`verify-delegation.mjs`** 覆盖宿主委托的**参数形状**（最容易写错、也最难在真机前发现的部分）：

- 委托 → `compactIfNeeded(agent, trigger, signal)`，`trigger` 取值合法；未超阈值时不触发；缺 `ctx.compaction` 时不抛错且在状态里如实报告；压缩抛错时不冒泡到宿主
- 宿主不报窗口时用 `assumedWindow` 兜底
- 引用式回灌 → `fetch_archive(ref)` 返回**逐字节原文**、`search_archive` 只返回指针不含全文
- 二次读取同一路径 → 指针（F4）
- 健康度红灯带动作提示
- 世界书关键词命中注入历史，且同一窗口内不重复注入

**`verify-watermark.mjs`** 覆盖水位线与提取式检查点：

- 档位判定单调、边界含等于、非数不抛；写反的配置被收敛并如实报告
- 过截断线 → 只截断不调模型；截断后重新取数；压下去了就不委托
- 越过紧急线 → 委托一次，`trigger` 为 `context-overflow`
- 模式 2 默认不委托，显式打开后才委托
- meter 抛错只降级一次、不刷日志、不冒泡；状态里写明已改用字符估算
- 宿主不报窗口时水位线不生效（不猜窗口）
- 收益低于 `minGainRatio` 只告警
- **压缩换过 surface 之后锚点被重新注入**（靠 `compaction/*` 事件与 `replaceGeneration` 两条判据）
- 设了 `DSH_PKGS` 时：拿真宿主类验接管与 `summarize()` 返回形状

### 7.1 验证等级说明（诚实标注）

打底 **218 项**（147 + 26 + 45），是 **Level 3–4（工具执行 + 自动化验证）**：逻辑在 Node 里真的跑过，委托调用的参数形状被断言过，发布物内容也被扫描过。

把 `DSH_PKGS` 指到一棵真宿主包树时再加 11 项：拿真类跑「继承 / 接管 / `summarize()` 返回形状 / 检查点比原文小」。那棵树里还带 `semver` 时再加 2 项：用宿主同一份 semver 核对 `engines.dsh` 该放行的放行、该挡的挡住。已经在三棵树上跑过：`0.1.5-rc.1`、`0.2.1-rc.2`、`0.2.2-rc.1`。

**它们不是 Level 5（运行时验证）**：开发机上没有能跑起来的 dsh 宿主，也没有 `dsh` CLI，所以**「插件能被 DSH 真正加载并跑通一次会话」尚未验证**。要升到 Level 5，需要在装有 dsh 的机器上执行 §1.1 的安装步骤，并确认 `--dump-config` 出现该层、宿主启动日志出现 `已加载｜模式=…｜水位线=on`。

这条限制写在这里而不是省略，因为「离线测试通过」与「宿主里能用」是两件不同的事。

---

## 8. 平台与版本兼容

**先认准上游。** 宿主是 [`deepseek-ai/deepseek-harness`](https://github.com/deepseek-ai/deepseek-harness)（官方，MIT）；下面两个手机端项目都是第三方，各有自己的作者，都不是官方项目：

| 项目 | 上游作者 | 锁定的 dsh 版本 | 运行方式 |
|---|---|---|---|
| [DSH Mobile](https://github.com/Soodok/Deepseek-Harness-Local-Android)（仓库名 `Deepseek-Harness-Local-Android`） | `Soodok` | `0.2.1-rc.2` | bionic Node 打进 APK，不套容器 |
| [dsh-go](https://github.com/ccch1mneyyy/dsh-go) | `ccch1mneyyy` | `0.2.1-rc.4`（`runtime/build-runtime.sh` 里的 `DSH_VERSION`） | PRoot + Ubuntu 24.04 里的 Node |

npm 上 `@deepseek-ai/dsh` 现在三条线并存：`next` = **`0.2.2-rc.1`**、`latest` = `0.2.1-rc.5`、`alpha` = `0.2.2-alpha.3`。**桌面端和网页端跑的是同一个包**，装到哪条线取决于它自己更新到哪一步，所以插件得同时覆盖这三条。

**本插件的声明**：

```
engines.dsh: ^0.1.5-rc.1 || ^0.2.0-rc.2 || ^0.2.1-rc.2 || ^0.2.2-alpha.3
```

逐版本实算（用宿主自己那份 `semver` 7.8.5）：

| 版本 | 结果 |
|---|---|
| `0.1.5-rc.1` / `0.1.5` / `0.1.6` | 放行 |
| `0.2.0-rc.2` / `0.2.0` | 放行 |
| `0.2.1-rc.2` / `rc.4` / `rc.5` / `0.2.1` | 放行 |
| `0.2.2-alpha.3` / `0.2.2-rc.1` / `0.2.2` | 放行 |
| `0.2.3` 起的正式版（`<0.3.0`） | 放行 |
| `0.1.4` / `0.2.0-rc.1` / `0.2.1-rc.1` / `0.2.3-rc.1` / `0.3.0` | 挡掉 |

**为什么写成四段 `^` 串起来**：semver 规定预发布版本只有在区间里存在**同一个 major.minor.patch** 的预发布比较器时才满足。`>=0.2.0-rc.2 <0.2.2` 看上去完全正确，实际会把 `0.2.1-rc.2/rc.4/rc.5` 全部判成不兼容；`^0.2.1-rc.2` 又够不着 `0.2.2-alpha.3`。每个要覆盖的预发布元组都得有自己那一段。这条是拿宿主用的同一个 `semver` 逐个版本跑出来的，不是推理。

**已知边角**：`0.2.3-rc.1` 这种「下一段的预发布」会被挡掉，而同一线的正式版 `0.2.3` 放行——同一个规则的下游表现，不是笔误。真要在那种版本上跑，用 `dsh plugin allow-version` 显式豁免。

**三条线上的实测对齐情况**（把 `dsh-compaction`、`dsh-compaction-basic`、`dsh-compaction-tool-result-pruner`、`dsh-token-meter` 四个包摊开逐文件比）：

- `0.2.1-rc.2` ↔ `0.2.1-rc.5`：`lib/types/*.d.ts` 与 `lib/index.js` **逐字节相同**
- `0.2.1-rc.2` ↔ `0.2.2-rc.1`：压缩 seam 与 pruner **逐字节相同**；`compaction-basic` 与 `token-meter` 有差异，但都落在**文档注释与 private 成员**上——我们要用的 `protected summarize(input, agent, signal?)`、`measure(session, requestHeader?)`、`TokenMeasurement.totalTokens / baseline` 一字未动。另外 `0.2.2-rc.1` 的 token meter 多了一种 `baseline.kind === 'none'`，插件把它单独标成 `meter/no-baseline`，不再和 `meter/heuristic` 混成一句
- `0.1.5-rc.1`：符号与签名全在（见附录 B），只是没有 `headroomTokens` 这个键

**为什么清单里有 0.1.5-rc.1**：本机 Desktop 宿主就是它，而它在旧声明下会被预检 `disabled`。放行它的依据是逐符号核对 + 在 0.1.5-rc.1 的真包上跑通提取式后端的接管（§7 第三套件），不是"看着像能跑"。

真要复核，把 `DSH_PKGS` 指到某个版本的 `node_modules` 跑一遍 §7 的第三套件即可，几分钟的事。

**不要用 fork 当基准。** 这两个手机项目都各自带补丁（dsh-go 甚至有 `runtime/patches/pins.json`，版本对不上直接构建失败），但它们补的是运行层，不是 dsh 的插件接口。判断兼容性看官方 npm 包的版本，不看 App 的版本号。

### 8.1 装在哪

桌面端 / 网页端 / 手机端装的是同一个包，只是入口不同：

1. **桌面端**：`cd ~/.dsh/profiles/desktop && pnpm add -w --save-prod github:NickEntry/dsh-context-modes#<commit>`，然后把包名追加进同目录 `package.json` 的 `dsh.profile.bundles`，重启 Desktop，在新会话里调 `ctx_status`。注意 `dsh plugin --profile desktop add …` 那条命令在 workspace 根目录下会失败，原因见附录 A
2. **网页端**：同上，profile 换成 `web`
3. **手机端**：DSH Mobile 的「社区插件」按 npm 包名搜（要发 npm 才搜得到）；dsh-go 用 `github:` 装，工具界面走网页版。两边的兼容性过滤读的都是 `engines.dsh`

装完在会话里确认这三行：`已加载｜模式=…｜水位线=on`、`水位线：…`、`能力探测：…`。

**只做这一步就够。** 水位线、确定性截断、F2、世界书都在这一条安装路径里，不需要改 profile。

**要用提取式检查点（§2.5）才需要多做一步**：把自带的压缩后端（`@deepseek-ai/dsh-compaction-basic`）关掉，本插件会自动接管空位。没关掉时它只报告「已被占用，不抢」，不会硬抢——那样连自带的摘要压缩也不会坏。

---

## 9. 已知缺口

1. **脱敏未实现**（§3.4）。上生产前必须补写入时刻的模式匹配脱敏。
2. **模式 2 只有两条规则路径是硬的**。重复读取依赖工具参数里出现 `path` / `url` 之类的字段；不同宿主的工具命名不同，需要按实际工具面调 `readTargetPath` 的候选键。
3. **世界书只支持静态文件**。没有实现条目热更新（`worldbook_status({reload:true})` 可手动重载）。
4. **token 计量是估算**，未接入 `ctx.tokenMeter`。
5. **健康度里的部分指标不可得**。语义停滞、目标偏移需要 embedding 或第二个模型调用，本插件不做，因此这两项不出现在报告里（而不是填 0 假装健康）。

---

## 10. 姊妹仓库

本插件是更大方案的前置验证件，验证的是「上下文管理模式」这条路线在真实宿主上的可落地性与稳定性。

完整设计文档与对照实验数据（含尚未公开的更激进档位与其实验结论）维护在私密仓库中，不随本仓库发布。

---

## 11. 许可

MIT，见 [LICENSE](./LICENSE)。

---

## 附录 A：安装命令的正确写法（实测踩坑）

`dsh plugin --profile web add <spec>` 在 profile 目录是 pnpm workspace 根时会失败：

```
ERR_PNPM_ADDING_TO_ROOT
```

原因在 dsh 侧：`@deepseek-ai/dsh-plugin-manager` 的 `runProfilePnpm()` 直接 `execa('pnpm', [...options.args, ...args])`，**参数里没有 `-w`**。（我核对的是 0.2.1-rc.2 的包；本机如果是别的版本，未必逐字相同。）profile 目录由 dsh 自己初始化成 workspace 根，所以这条命令对自家目录反而用不了。

**等价的写法**（在 profile 目录里执行）：

```sh
cd ~/.dsh/profiles/web
pnpm add -w --save-prod github:NickEntry/dsh-context-modes
```

然后把包名追加进同一目录 `package.json` 的 `dsh.profile.bundles` 数组末尾，重启宿主。

还有一条只对**带 `prepare` 脚本**的 git 插件成立：pnpm 9 在无 tty 时不打印「要放行的构建键」，dsh 的报错提示就卡在拿不到那个键。本插件没有 `prepare`，不触发这条。

验证：

```sh
dsh --profile web --dump-config      # 输出里应有 "# == dsh-context-modes" 一层
```

**若某个 profile 因为别的 bundle 报错而整份配置为空**，那是那个 bundle 的问题，与本插件无关：dsh 0.1.5-rc.1 起要求列在 `dsh.profile.bundles` 里的包必须在 `package.json` 里声明 `dsh.bundle.patch` 清单，缺了会让整个 profile 装配失败。要么给它补声明，要么把它从 bundles 里移除。

---

## 附录 B：0.1.5-rc.1（旧宿主）上有什么、缺什么

按 npm 上 0.1.5-rc.1 的包逐个核对过符号与签名：

| 需要的通道 | 0.1.5-rc.1 | 0.2.1-rc.2 |
|---|---|---|
| `compaction.compactIfNeeded / compactNow / compactRegion` | ✅ 签名逐字相同 | ✅ |
| `BasicCompactionEngine.summarize()` 子类钩子 | ✅ | ✅ |
| `toolResultPruner.pruneSession` | ✅ | ✅ |
| `tokenMeter.measure(session, requestHeader?)` | ✅ 签名相同 | ✅ |
| `tools/post-execute`（写入时刻路由） | ✅ 签名相同 | ✅ |
| `agent/pre-step` 载荷 / `agent.inject` | ✅ | ✅ |
| `session.surface.replaceGeneration` | ✅ | ✅ |
| 后端配置里的 `headroomTokens` | ❌ 没有这个键 | ✅ |

所以 0.1.5-rc.1 上：水位线、确定性截断、委托压缩、写入时刻路由都能跑；**只有 `backend.headroomTokens` 这个透传键传不过去**（插件现在会跳过 null，不会因此构造失败）。提取式后端也在 0.1.5-rc.1 的真实包上验过一遍（`DSH_PKGS=<0.1.5 的包树>`）。
