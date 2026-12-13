---
title: dsh-dreaming-memory：给 Agent 装上离线长期记忆的 Harness 插件(1)
date: 2026-12-13
category: tech
topic: agent
summary: 借鉴 songe 的空闲巩固思路，不改模型权重，把对话整理成可读可回滚的结构化记忆
cover: dreaming-memory-architecture.png
---

## 这是什么

[dsh-dreaming-memory](https://github.com/Leibgo/dsh-dreaming-memory) 是一个本地离线运行的记忆整理插件。电脑空闲时，它增量回看 DeepSeek Harness（DSH）的聊天记录，脱敏后抽取重要信息，写入一份可读、可版本控制、可人工审核的 `memory.md`，下次对话按需注入上下文。

它不训练模型，不改权重，不训练 LoRA。产物是一份结构化的 `index.json`（唯一真相源）加上一份 `memory.md`（派生视图），两者都能用 git 追踪、diff、回滚。

这篇文章记录它的设计动机、架构、当前实现进度和待办。

## 背景：Agent 记忆不是向量库

上一篇文章 [Agent 记忆架构](../agent-memory-architecture/) 梳理了三层记忆结构：短期记忆是工作台，长期记忆是笔记本，原始对话记录是底稿。三层各有各的用处，不能混为一谈。

那篇文章列了十类伪学习陷阱，其中几条在工程里反复踩到：

- 把向量数据库当记忆系统。
- 只留摘要、删掉原始记录。
- 每轮都滚动摘要，误差递归累积。
- 在线写入过多，把噪声当事实。
- 纠错时直接删除覆盖，无法证伪。

这些陷阱的共同指向是：记忆系统的质量不取决于"存了多少"，而取决于写得是否克制、原文是否可查、错误能否软修正、检索能否命中。

dsh-dreaming-memory 想解决的就是这几个问题。它不做向量检索，不做滚动摘要，而是在 Agent 空闲时离线读取原始对话，抽取结构化事实，写入可审计的文件。

## 灵感来源：songe

[ songe](https://github.com/sous-labs/songe) 是一个本地模型训练引擎。它在 Agent 和模型服务器之间架一层 OpenAI 兼容代理，录制所有对话；Agent 空闲时，把对话变成 lessons，生成 practice 场景，自蒸馏训练一个 LoRA adapter，再用你自己的对话做校验——只有新版本比旧版本更好才会被启用。

songe 有几个设计点直接启发了这个项目：

- **空闲触发**：只在 Agent 安静、内存够、电量够时跑，用户回来立即停。
- **原始数据全量保留**：对话是 lessons 的来源，删了就无法证伪。
- **密钥脱敏**：对话里的密码、token 永远不会被学习。
- **预算上限**：夜间训练有费用和调用次数上限，超了就停。

但 songe 改的是模型权重。它假设你有一个本地模型可以训练 LoRA，需要 NVIDIA/AMD GPU 或 Apple Silicon。

dsh-dreaming-memory 借了 songe 的"空闲巩固"外壳，换了一个内核：不改模型，只整理外部记忆。两条路解决的是同一个问题——让 Agent 从自己的对话里学到东西——但代价和适用范围不同。

| | songe | dsh-dreaming-memory |
| --- | --- | --- |
| 学到什么 | 模型权重（LoRA adapter） | 外部记忆文件（index.json + memory.md） |
| 需要 GPU | 是（NVIDIA/AMD/Apple Silicon） | 否，只需能调 LLM API |
| 产物 | 合并后的模型权重 | 可读、可 diff、可回滚的文本 |
| 可审计性 | before/after 回答对比 | git diff + source_refs 溯源 |
| 撤销 | 回退到旧版本 | git revert 或改 index.json |
| 适用场景 | 有本地模型、想让它变好 | 用任意 LLM、想让上下文更准 |

这条路的代价是：记忆不会改变模型本身的能力，只改变每次对话注入的上下文。换来的是零 GPU 门槛、完全可读的产物、和精确到单条记忆的溯源与回滚。

## 架构

整体是一条单向 pipeline，从原始会话日志流到注入上下文：

![dsh-dreaming-memory 架构图](../../assets/dreaming-memory-architecture.png)

### 数据流

pipeline 逐 session 逐 batch 处理。每个 session 内部：

1. **增量读取**：Adapter 按 per-session cursor 读 cursor 之后的新消息，不全量扫描。cursor 用事件 seq（全局递增），持久化到 `dreaming-cursors.json`。
2. **输入层脱敏**：整个 session 的消息一次性脱敏。Redactor 用正则模式扫 API key、密码、token、私钥、cookie、手机号、身份证、AWS key、GitHub token、JWT，命中的片段替换成 `[REDACTED:name]`。
3. **分批抽取**：脱敏后的消息按 batch_size 分批，每批调 LLM 抽取。Extractor 给模型一段对话 + 六种 type 枚举 + 输出约束，要求只输出 JSON 数组。每批 yield 出来，让 pipeline 可以逐批写入。
4. **打分**：Scorer 按 type 查默认 importance 表，命中纠错信号（"不要/别/记住/务必"等）加 0.1，低置信度降 0.1，clamp 到 [0, 1]。
5. **去重 + 冲突检测**：同 type 的已有条目里找 Jaccard 相似度最高的。完全相同就合并 source_refs；相似度 > 0.75 合并、保留最新内容；相似度 > 0.85 但内容不同标冲突，新条目 `pending_confirmation`，旧条目 `superseded`，等人确认。
6. **写入**：Writer 写入前再做一次输出层脱敏校验（兜底模型可能漏过或重组的密钥），命中拒写并记日志。通过校验的写入 `index.json`，再调 `render_markdown()` 重建 `memory.md`。
7. **过期/降权**：session 处理完后扫一遍 active 记忆，`expires_at` 过期的标 expired，低置信度的 importance 降一档。

### 关键设计决策

**index.json 是唯一真相源，memory.md 是派生视图。** writer 只写 index.json，memory.md 每次从 index.json 重新渲染。直接改 index.json 即可，下次 render 自动同步。这样 git diff 清晰，回滚 index.json 后重新 render 就能恢复 memory.md。

**每批写完就推进 cursor。** 不是跑完整轮才提交，而是每批抽取完立刻写 index.json + 推进 cursor。LLM 重试耗尽等致命错误会终止整个 run，但已写入的批次保留，失败批次及后续的 cursor 不推进，下次重跑从断点继续。

**冲突不静默覆盖。** 这是上一篇文章里"纠错时直接删除覆盖"陷阱的直接对策。高相似度但方向相反的记忆标 `pending_confirmation`，旧条目标 `superseded` 但保留，`conflicts_with` 字段互相指向。人工确认后才决定取舍。

**双层脱敏。** 输入层在喂给模型前替换密钥，降低模型接触面；输出层在写入前再扫一遍，兜底模型可能漏过或重组出来的密钥。验收标准"密钥不入库"靠输出层保证。

**抽取受 schema 约束。** Extractor 的输出必须符合 `schemas/memory.schema.json`，type 只能是六种枚举之一，confidence 必须在 [0, 1]。不支持 JSON mode 的模型靠 prompt 约束 + 容错解析（去 fence、找 `[...]` 片段）兜底。

### Memory schema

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

`id` 用 `hash(type:content)` 生成，重复抽取同一条信息不会产生新 id，保证幂等。`source_refs` 指向原始对话消息，溯源到具体哪条消息说的。

## 当前实现进度

按里程碑划分：

- **M1** ✅ 适配器读取 DSH 聊天记录 + per-session cursor 增量。DeepSeekHarnessAdapter 遍历 `~/.dsh/sessions/<encoded-cwd>/session-<uuid>/session.v4.jsonl.zstd`，解压 zstd 压缩的 JSONL，按事件 type 映射到 user/assistant/system/tool 角色，按 seq 过滤增量。
- **M2** ✅ 双层脱敏 + schema 抽取 + 写 `index.json` + 渲染 `memory.md`。Extractor 接 OpenAI 兼容 API，支持 deepseek/openai_compatible/local/mock 四种 provider。Writer 写 index.json 后 render memory.md，按 type 分节、按 importance 降序。
- **M3** ✅ 打分、去重、冲突标记、过期降权。Scorer 查表 + 纠错信号加权；Deduper 用 Jaccard 相似度（无 embedding 依赖，离线可跑）；Conflict 标 pending_confirmation 不静默覆盖；Evaluator 扫 expires_at 和低置信度降权。
- **M4** ✅ 检索注入 + 评测脚本骨架。Retriever 按 importance + type 过滤取 top-k，Injector 格式化成 `# Relevant Memory` 段注入 prompt。评测脚本比较"有记忆 vs 无记忆"回答质量。
- **M5** ⏳ 空闲调度 + git 回滚 + 文档。IdleScheduler 骨架已写（检测 idle 时间 + 内存/电量，满足则跑，用户回来暂停），但还没接进 DSH 插件的 UI 触发。
- **M6** ⏳ 开源适配器协议。ChatLogAdapter Protocol 已定义（list_sessions / read_messages / get_cursor / save_cursor），但目前只有 DeepSeekHarnessAdapter 一个实现。

### 作为 DSH 插件运行

这个项目是两层结构。

**JS 层（index.js + client.js）是 DSH 插件的外壳**，负责跟宿主打交道。index.js 是 Host 插件，注册 HTTP 路由（读配置、写配置、触发运行），收到「立即运行」请求时用 `spawn` 起一个 Python 子进程跑 pipeline。client.js 是 Client 插件，在 DSH 侧边栏画一个「记忆整理」面板，提供配置表单、运行按钮、结果展示。这一层本身不做任何记忆整理逻辑，只是 UI + 进程调度 + 配置读写。

**Python 层（core/ + adapters/ + `__main__.py` + `run_from_config.py`）是 pipeline 本体**，负责读会话日志、脱敏、调 LLM 抽取、打分、去重、写 `index.json`、渲染 `memory.md`。JS 层通过 `spawn('python3', ['run_from_config.py', configPath])` 把活全交给它。

两层是独立的。pipeline 本身是一个 CLI，可以直接 `python -m dreaming --config config.yaml run --once` 跑，不依赖 DSH 插件机制。JS 层的存在只是因为 DSH 的插件体系要求：想在侧边栏加面板、点按钮触发、在 UI 上改配置，就得按 DSH 的 Host/Client 插件规范写 JS。脱离 DSH，JS 层没有意义，但 pipeline 照样能用命令行跑。

## 待办

### 运行安全与可观测

当前 pipeline 一旦触发就跑到底，没有中断手段，也没有费用感知。四个功能解决这个隐患：

1. **中断按钮**：UI 上提供「停止」按钮，点击后 kill 掉正在跑的 python 进程。pipeline 在批次边界检查中断信号，已写入的批次保留，未处理的不推进 cursor。
2. **审计日志查询**：每次 run 记录审计日志（时间、session 数、消息数、批次数、LLM 调用次数、token 数、耗时、是否成功），持久化到 `store/audit.jsonl`。UI 提供按时间/状态过滤的查询入口。
3. **费用统计**：从 LLM 响应的 usage 字段累计 input/output token，按配置单价算费用，单次 run 和累计都展示。
4. **熔断机制**：配置 `budget_limit`（费用上限）和 `max_requests_per_run`（请求次数上限），run 过程中实时累计，任一阈值触发即中断，不推进 cursor，下次可续跑。

这四项借鉴了 songe 的 nightly budget 思路——空闲巩固可以跑，但不能跑飞。

### 检索升级

当前 Retriever 只做 importance + type 过滤取 top-k，没有语义检索。这是刻意的 MVP 选择：不引入 embedding 依赖，保证完全离线可跑。

后续可以加：

- **BM25 关键词检索**：基于词项统计，不需要嵌入模型，擅长精确命中实体、编号、术语，作为可解释的检索起点。
- **向量召回**：嵌入模型把 content 转稠密向量，余弦相似度找近邻。需要额外依赖，但能命中语义相关但用词不同的记忆。
- **混合检索 + 重排**：先按查询类型路由，再混合 BM25 和向量召回，最后重排。Generative Agents 的经典评分是"重要性 × 时间近因 × 相关性"。

加检索通道时不能忘了上一篇文章里 Anthropic《Introducing Contextual Retrieval》的提醒：chunk 容易丢失原文档的定位信息，检索结果要带上来源上下文，而不是只扔一句孤立的 content 进 prompt。

### 巩固质量

当前离线巩固只做抽取 + 去重 + 冲突标记。songe 的"把零散记忆合成更通用规则"这一步还没实现——合并多条 fact 成一条规则、把多次 user_preference 收敛成偏好画像。

还有一个 songe 做了但这里没做的：**用下游任务表现校准巩固质量**。songe 用你自己的对话做 check，新版本只有在更多 moments 上表现更好才会被启用。记忆系统可以借鉴：抽取后跑一轮评测对话，比较"有这条记忆 vs 没这条记忆"的回答质量，质量没提升的记忆降权或标 expired。

这是上一篇文章里"把 LLM-as-judge 当最终裁决"陷阱的边界——LLM 判断可以有，但不能是唯一裁决，要和 source_refs 溯源、人工审核一起用。

## 资料

- [Agent 记忆架构（上一篇文章）](../agent-memory-architecture/)
- [songe · A training engine for your local model](https://github.com/sous-labs/songe)
- [Anthropic《The components of agent memory》](https://www.anthropic.com/research/components-of-agent-memory)
- [Anthropic《Introducing Contextual Retrieval》](https://www.anthropic.com/news/contextual-retrieval)
