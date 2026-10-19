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
| 1 | 全量保留 | — | — | 只注入安全阀说明；逼近窗口时委托 `ctx.compaction` 强制压缩 |
| 2 | 规则路由 | 确定性规则 | **写入时刻** | `tools/post-execute` 改写 tool result 的 content |

切换：

```
ctx_mode({ mode: 2, reason: "工具输出占大头" })
```

两档的固定提示词是**函数式注册**，切换时不重新注册、不改稳定前缀的字节数——稳定前缀逐字节不变是缓存命中的前提。

### 2.1 模式 1：全量保留

所有内容以原始形态进入上下文，不做转储、截断、摘要、屏蔽。历史只追加。

**适用**：短任务（预计轮数 × 每轮 token < 窗口 × 0.85）；需要完全可复现的调试场景；模式 2 的对照组。

**为什么它必须存在**：它是模式 2 的对照组。任何新策略上线，先用模式 1 跑一遍基线，才能量化「省了多少 / 贵了多少 / 成功率变化」。没有基线就没有结论。

**溢出兜底**：模式 1 不做主动管理，但不能没有安全阀——一次超限就是整轮失败。当估算用量超过 `hardLimitRatio` 时委托宿主的 compaction 引擎做一次强制压缩，并记录告警。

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

### 6.1 模式 1 安全阀依赖宿主 compaction

模式 1 的溢出兜底在 `ctx.compaction` 缺失时**不生效**，`ctx_status` 会在「能力探测」段落里直接写出来。此时插件不会假装做了压缩。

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

宿主没有稳定的 tokenizer 暴露给插件。本插件按 `charsPerToken`（默认 3.5）估算，并在 `ctx_status` 里明确标注。

### 6.5 归档层无脱敏

见 §3.4。归档会落盘工具输出原文，凭据可能随之进磁盘。

---

## 7. 离线自检

```sh
node test/run-tests.mjs           # 纯逻辑 + mock 宿主加载 + 工具面 + 泄露检查
node test/verify-delegation.mjs   # 带 compaction 能力的 mock 宿主：委托路径与参数形状
```

**`run-tests.mjs`** 覆盖：世界书全字段解析与匹配行为（含 scanDepth 边界、非法正则、坏书容错）、路由规则全 9 条优先级、形态生成确定性、surrogate pair 安全、任务锚点（含幂等）、覆盖率校验、两档提示词的静态性、7 个工具在 mock 宿主上的注册与调用、缺可选服务时的降级路径、事件流计量、`post-execute` 改写与 protected 放行，以及**发布物内容检查**（见下）。

**`verify-delegation.mjs`** 覆盖宿主委托的**参数形状**（最容易写错、也最难在真机前发现的部分）：

- 模式 1 安全阀 → `compactIfNeeded(agent, trigger, signal)`，`trigger` 取值合法；未超阈值时不触发；缺 `ctx.compaction` 时不抛错且在状态里如实报告；压缩抛错时不冒泡到宿主
- 宿主不报窗口时用 `assumedWindow` 兜底
- 引用式回灌 → `fetch_archive(ref)` 返回**逐字节原文**、`search_archive` 只返回指针不含全文
- 二次读取同一路径 → 指针（F4）
- 健康度红灯带动作提示
- 世界书关键词命中注入历史，且同一窗口内不重复注入

### 7.1 验证等级说明（诚实标注）

上面两个套件共 **170 项**，是 **Level 3–4（工具执行 + 自动化验证）**：逻辑在 Node 里真的跑过，委托调用的参数形状被断言过，发布物内容也被扫描过。

**它们不是 Level 5（运行时验证）**：开发机上没有安装 DSH 宿主，也没有 `dsh` CLI，所以**「插件能被 DSH 真正加载并跑通一次会话」尚未验证**。要升到 Level 5，需要在装有 dsh 的机器上执行 §1.1 的安装步骤，并确认 `--dump-config` 出现该层、宿主启动日志出现 `已加载｜模式=…`。

这条限制写在这里而不是省略，因为「离线测试通过」与「宿主里能用」是两件不同的事。

---

## 8. 已知缺口

1. **脱敏未实现**（§3.4）。上生产前必须补写入时刻的模式匹配脱敏。
2. **模式 2 只有两条规则路径是硬的**。重复读取依赖工具参数里出现 `path` / `url` 之类的字段；不同宿主的工具命名不同，需要按实际工具面调 `readTargetPath` 的候选键。
3. **世界书只支持静态文件**。没有实现条目热更新（`worldbook_status({reload:true})` 可手动重载）。
4. **token 计量是估算**，未接入 `ctx.tokenMeter`。
5. **健康度里的部分指标不可得**。语义停滞、目标偏移需要 embedding 或第二个模型调用，本插件不做，因此这两项不出现在报告里（而不是填 0 假装健康）。

---

## 9. 姊妹仓库

本插件是更大方案的前置验证件，验证的是「上下文管理模式」这条路线在真实宿主上的可落地性与稳定性。

完整设计文档与对照实验数据（含尚未公开的更激进档位与其实验结论）维护在私密仓库中，不随本仓库发布。

---

## 10. 许可

MIT，见 [LICENSE](./LICENSE)。
