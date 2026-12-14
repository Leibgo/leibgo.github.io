---
title: dsh-dreaming-memory：给 Agent 装上离线长期记忆的 Harness 插件(1)
date: 2026-12-13
category: tech
topic: agent
summary: 借鉴 songe 的空闲巩固思路，不改模型权重，把对话整理成可读可回滚的结构化记忆
cover: dreaming-memory-architecture.png
---

> **摘要**：本地离线运行的记忆整理插件，不改模型权重。在电脑空闲时读取 DSH 聊天记录，脱敏抽取后写成 `index.json`（真相源）和 `memory.md`（可读视图），下次对话时按需注入。核心链路已完成（M1–M4），空闲调度与适配器协议尚未完成（M5–M6）。

## 概述

[dsh-dreaming-memory](https://github.com/Leibgo/dsh-dreaming-memory) 是一个本地离线运行的记忆整理插件。在电脑空闲时，它增量读取 DeepSeek Harness（DSH）的聊天记录，脱敏后抽取重要信息，写进可读、可版本控制、可人工审核的文件，下次对话时按需注入上下文。

它不训练模型，不改权重，不训练 LoRA。产物是两份文件：`index.json` 是唯一真相源，`memory.md` 是从它渲染出来的派生视图。两者都能用 git 追踪、diff、回滚。

## 设计动机

上一篇 [Agent 记忆架构](../agent-memory-architecture/) 把记忆分成三层：短期记忆是工作台，长期记忆是笔记本，原始对话是底稿。三层各有用途，不能混为一谈。

那篇文章还列出十类伪学习陷阱，工程实践中最常见的五条是：

- 把向量数据库当记忆系统。
- 只留摘要、删掉原始记录。
- 每轮都滚动摘要，误差递归累积。
- 在线写入过多，把噪声当事实。
- 纠错时直接删除覆盖，无法证伪。

这些陷阱指向同一个结论：记忆系统的质量不取决于"存了多少"，而取决于写得是否克制、原文是否可查、错误能否软修正、检索能否命中。

dsh-dreaming-memory 正是围绕这四条设计的：不做向量检索，不做滚动摘要，在 Agent 空闲时离线读取原始对话，抽取结构化事实，写进可审计的文件。

## 灵感来源：songe 的空闲巩固

[songe](https://github.com/sous-labs/songe) 是一个本地模型训练引擎。它在 Agent 和模型服务器之间架一层 OpenAI 兼容代理，录制所有对话；Agent 空闲时把对话变成 lessons，生成 practice 场景，自蒸馏训练一个 LoRA adapter，再用你自己的对话做校验——只有新版本比旧版本更好才会启用。

直接沿用了以下四个设计点：

- **空闲触发**：只在 Agent 安静、内存够、电量够时运行，用户返回后立即停止。
- **原始数据全量保留**：对话是 lessons 的来源，删了就无法证伪。
- **密钥脱敏**：对话里的密码、token 永远不会被学习。
- **预算上限**：夜间训练有费用和调用次数上限，超出即停止。

但 songe 改的是模型权重。它假设本机有一个可训练 LoRA 的模型，需要 NVIDIA/AMD GPU 或 Apple Silicon。

dsh-dreaming-memory 借了它的"空闲巩固"外壳，换了一个内核：不改模型，只整理外部记忆。两种方案解决同一个问题——让 Agent 从自己的对话中学习——代价和适用范围不同：

| | songe | dsh-dreaming-memory |
| --- | --- | --- |
| 学到什么 | 模型权重（LoRA adapter） | 外部记忆文件（index.json + memory.md） |
| 需要 GPU | 是（NVIDIA/AMD/Apple Silicon） | 否，只需能调 LLM API |
| 产物 | 合并后的模型权重 | 可读、可 diff、可回滚的文本 |
| 可审计性 | before/after 回答对比 | git diff + source_refs 溯源 |
| 撤销 | 回退到旧版本 | git revert 或改 index.json |
| 适用场景 | 有本地模型、想让它变好 | 用任意 LLM、想让上下文更准 |

收益是零 GPU 门槛、完全可读的产物、精确到单条记忆的溯源与回滚；代价是记忆不改变模型本身的能力，只改变每次对话注入的上下文。

## 架构

整体是一条单向 pipeline，从原始会话日志流到注入上下文：

![dsh-dreaming-memory 架构图](../../assets/dreaming-memory-architecture.png)

### 一条单向 pipeline

pipeline 逐 session、逐 batch 处理。每个 session 的处理分为七步：

1. **增量读取**：按 per-session cursor 读取 cursor 之后的新消息，不全量扫描。cursor 使用全局递增的事件 seq，持久化在 `dreaming-cursors.json`。
2. **输入层脱敏**：整个 session 的消息一次性脱敏。Redactor 用正则扫描 API key、密码、token、私钥、cookie、手机号、身份证、AWS key、GitHub token、JWT，命中片段替换成 `[REDACTED:name]`。
3. **分批抽取**：按 `batch_size` 分批调用 LLM。Extractor 向模型提供一段对话、六种 type 枚举和输出约束，要求只输出 JSON 数组，每批 yield 出来。
4. **打分**：Scorer 按 type 查询默认 importance 表，命中纠错信号（"不要/别/记住/务必"等）时加 0.1，低置信度时减 0.1，clamp 到 [0, 1]。
5. **去重与冲突**：在同 type 的已有条目中查找 Jaccard 相似度最高的一条。完全相同则合并 `source_refs`；相似度 > 0.75 则合并并保留最新内容；> 0.85 但内容不同则标记冲突，新条目 `pending_confirmation`、旧条目 `superseded`，等待人工确认。
6. **写入**：写之前再做一次输出层脱敏校验，命中密钥则拒写并记录日志。通过后写入 `index.json`，再调用 `render_markdown()` 重建 `memory.md`。
7. **过期与降权**：session 处理完成后扫描一遍 active 记忆，`expires_at` 过期的标记为 expired，低置信度的 importance 降低一档。

### 数据模型

Writer 只写 `index.json`，`memory.md` 每次从它重新渲染。直接修改 `index.json`，下次 render 自动同步；回滚 `index.json` 后重新 render 即可恢复 `memory.md`。这样 git diff 只反映数据变化，不包含渲染噪声。

每条记忆是一个 JSON 对象：

```json
{
  "id": "hash(type:content) 前 16 位",
  "type": "user_preference | project_convention | important_decision | long_term_goal | todo | fact",
  "content": "简洁陈述句",
  "source_refs": ["session_id:message_id", ...],
  "confidence": 0.0,
  "importance": 0.0,
  "status": "active | pending_confirmation | expired | superseded",
  "created_at": "ISO8601",
  "updated_at": "ISO8601",
  "expires_at": "null 或 ISO8601",
  "conflicts_with": ["memory_id", ...],
  "tags": ["可选标签"]
}
```

其中三个字段需要单独说明：`id` 用 `hash(type:content)` 生成，重复抽取同一条信息不会产生新 id，保证幂等；`source_refs` 指向原始对话消息，能溯源到具体哪一条；`conflicts_with` 让两条矛盾的记忆互相指向。

## 关键设计取舍

以下四条决定了它与"向量库 + 滚动摘要"方案的差异。

### 每批写入后推进 cursor

不等待整轮完成再提交：每批抽取完成后立即写 `index.json`、推进 cursor。LLM 重试耗尽之类的致命错误会终止整个 run，但已写入的批次保留，失败批次及之后的 cursor 不推进，下次重试时从断点继续。

### 冲突不静默覆盖

这是上一篇"纠错时直接删除覆盖"的直接对策。高相似度但方向相反的记忆标记 `pending_confirmation`，旧条目标记 `superseded` 但保留，`conflicts_with` 字段互相指向，人工确认后才决定取舍。

### 双层脱敏

输入层在喂给模型前替换密钥，降低模型接触面；输出层在写入前再扫描一遍，兜底模型漏过或重组出来的密钥。验收标准「密钥不入库」由输出层保证。

### 抽取受 schema 约束

Extractor 的输出必须符合 `schemas/memory.schema.json`：type 只能是六种枚举之一，confidence 必须在 [0, 1]。不支持 JSON mode 的模型依靠 prompt 约束和容错解析（去除 fence、提取 `[...]` 片段）兜底。

## 实现进度

核心链路已经可运行：读日志 → 脱敏 → 抽取 → 打分 → 去重 → 写入 → 注入。六个里程碑中已完成前四项。

| 里程碑 | 做了什么 | 状态 |
| --- | --- | --- |
| M1 | 适配器读 `~/.dsh/sessions/.../session.v4.jsonl.zstd`，解压 zstd 压缩的 JSONL，按事件 type 映射 user/assistant/system/tool 角色，按 seq 过滤增量 | ✅ |
| M2 | 双层脱敏 + schema 抽取 + 写 `index.json` + 渲染 `memory.md`。Extractor 接 OpenAI 兼容 API，支持 deepseek / openai_compatible / local / mock 四种 provider | ✅ |
| M3 | 查表打分 + 纠错信号加权；Jaccard 去重（无 embedding 依赖，可离线运行）；冲突标 pending 不静默覆盖；Evaluator 扫 `expires_at`、低置信度降权 | ✅ |
| M4 | Retriever 按 importance + type 过滤取 top-k，Injector 注入 `# Relevant Memory` 段；评测脚本比较"有记忆 vs 无记忆"的回答质量 | ✅ |
| M5 | IdleScheduler 骨架已实现（检测 idle 时间 + 内存/电量，满足则运行，用户返回时暂停），尚未接入 DSH 插件的 UI 触发 | ⏳ |
| M6 | ChatLogAdapter Protocol 已定义（list_sessions / read_messages / get_cursor / save_cursor），目前只有 DeepSeekHarnessAdapter 一个实现 | ⏳ |

### 两层结构：JS 外壳 + Python 内核

项目分为两层，职责互不重叠：

| 层 | 负责什么 |
| --- | --- |
| JS 外壳<br>`index.js` / `client.js` | 与宿主交互：注册 HTTP 路由（读配置、写配置、触发运行）、用 `spawn` 启动 Python 子进程、在 DSH 侧边栏渲染「记忆整理」面板 |
| Python 内核<br>`core/`、`adapters/`、`__main__.py`、`run_from_config.py` | 真正的 pipeline：读会话日志、脱敏、调 LLM 抽取、打分、去重、写 `index.json`、渲染 `memory.md` |

两层相互独立。pipeline 本身是 CLI，可以直接 `python -m dreaming --config config.yaml run --once` 运行，不依赖 DSH 插件机制。JS 层的存在只是因为插件体系要求：要在侧边栏提供面板、通过按钮触发、在 UI 中修改配置，就需要按 Host/Client 插件规范编写 JS。脱离 DSH 后 JS 层没有意义，但 pipeline 仍可通过命令行运行。

## 后续工作

后续工作分为三部分：运行安全、检索质量、巩固质量。

### 运行安全与可观测

当前 pipeline 一旦触发就会执行到结束，既没有中断手段，也没有费用感知。以下四项功能补上这个缺口：

1. **中断按钮**：UI 上提供「停止」，点击后终止正在运行的 Python 进程。pipeline 在批次边界检查中断信号，已写入的批次保留，未处理的不推进 cursor。
2. **审计日志**：每次 run 记录时间、session 数、消息数、批次数、LLM 调用次数、token 数、耗时、是否成功，持久化到 `store/audit.jsonl`，UI 提供按时间、状态过滤的查询入口。
3. **费用统计**：从 LLM 响应的 usage 字段累计 input/output token，按配置单价计算费用，单次 run 和累计都展示。
4. **熔断**：配置 `budget_limit`（费用上限）和 `max_requests_per_run`（请求次数上限），run 中实时累计，任一阈值触发即中断，不推进 cursor，下次运行时继续。

这四项借鉴了 songe 的 nightly budget 思路：空闲巩固可以运行，但必须有预算约束。它们已经在[下一篇](../dreaming-memory-safety/)里实现，具体做法见那篇。

### 检索升级

当前 Retriever 只做 importance + type 过滤取 top-k，没有语义检索。这是有意的 MVP 选择：不引入 embedding 依赖，保证完全离线可运行。

后续可以增加三层：

- **BM25 关键词检索**：基于词项统计，不需要嵌入模型，擅长精确命中实体、编号、术语，作为可解释的检索起点。
- **向量召回**：把 content 转稠密向量，用余弦相似度查找近邻。需要额外依赖，但能命中语义相关、用词不同的记忆。
- **混合检索 + 重排**：先按查询类型路由，再混合 BM25 和向量召回，最后重排。Generative Agents 的经典评分是"重要性 × 时间近因 × 相关性"。

新增检索通道时，需要注意上一篇提到的 Anthropic《Introducing Contextual Retrieval》：chunk 容易丢失原文档的定位信息，检索结果需要带上来源上下文，而不是只提供一句孤立的 content。

### 巩固质量

当前的离线巩固只包含抽取、去重和冲突标记。songe 中"把零散记忆合成更通用规则"这一步尚未实现：合并多条 fact 成一条规则、把多次 user_preference 收敛成偏好画像。

另一项 songe 已实现、本项目尚未实现的能力是：用下游任务表现校准巩固质量。songe 用你自己的对话做校验，新版本只有在更多 moments 上表现更好时才会启用。记忆系统可以采用同样的做法：抽取后执行一轮评测对话，比较"有这条记忆 vs 没这条记忆"的回答质量，表现没有提升的降权或标记为 expired。

这也是上一篇"把 LLM-as-judge 当最终裁决"陷阱的边界——LLM 判断可以使用，但不能作为唯一裁决，需要与 `source_refs` 溯源、人工审核配合使用。

## 参考资料

- [Agent 记忆架构（上一篇）](../agent-memory-architecture/)
- [songe · A training engine for your local model](https://github.com/sous-labs/songe)
- [Anthropic《The components of agent memory》](https://www.anthropic.com/research/components-of-agent-memory)
- [Anthropic《Introducing Contextual Retrieval》](https://www.anthropic.com/news/contextual-retrieval)
