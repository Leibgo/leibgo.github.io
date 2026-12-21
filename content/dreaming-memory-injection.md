---
title: dsh-dreaming-memory：将长期记忆注入会话——双层注入、场景扩展与按需检索（4）
date: 2026-12-21
category: tech
topic: dsh
summary: 打通记忆落地会话的最后一公里：基于 agent/pre-step 实现画像层常驻与检索层自动注入，引入 scope 与 applies_when 解决隐性约束召回，并配套 memory_search 工具与会话级去重机制。
cover: dreaming-memory-injection.png
---

# dsh-dreaming-memory：将长期记忆注入会话——双层注入、场景扩展与按需检索（4）

## 摘要

前三篇文章依次完成了记忆的离线巩固、运行期安全保障与混合检索召回。本文补齐闭环的最后一环——**如何把检索到的记忆真正注入当前对话上下文**。围绕「自动注入 vs 手动工具」「隐性约束召回」「会话内去重与压缩重注」三个核心问题，本篇落地了双层注入架构：通过 `scope` 拆分常驻画像层与按需检索层，通过 `applies_when` 在写入阶段完成文档扩展，在 DSH 的 `agent/pre-step` 钩子中按严格相关性门槛自动追加折叠上下文消息，并注册 `memory_search` 工具供模型按需深挖。

[第一篇](../dreaming-memory/) 建立了「空闲巩固 → `index.json` 真相源」的基础骨架；[第二篇](../dreaming-memory-safety/) 为后台运行补上中断、熔断与审计；[第三篇](../dreaming-memory-hybrid-recall/) 将检索升级为「BGE 向量 + BM25 + 多维度重排」。到这里，抽取和检索的链路都已经跑通，但还缺最后一步：记忆依然停留在 CLI 的 `inject` 输出里，还没有真正进入用户的日常会话。

![dsh-dreaming-memory 会话注入架构](../../assets/dreaming-memory-injection.png)

## 宿主入口的选择：为什么是 `agent/pre-step`

在把记忆塞进会话之前，首先要明确 DeepSeek Harness（DSH）宿主提供了哪些注入入口，以及各自的边界：

| 宿主入口 | 机制特点 | 是否适合承载长期记忆 |
| --- | --- | --- |
| `systemPrompt.section` | 静态系统提示段，改动会破坏 LLM 前缀缓存 | 不适合，记忆内容随会话与轮次动态变化 |
| `systemPrompt.context` | 运行时上下文快照；任意一段变化，宿主会重发整份快照且旧副本留在历史中 | 不适合，每轮检索结果变化会导致上下文迅速膨胀 |
| `agent/pre-step` 追加消息 | 每步请求前向本步待提交消息追加自定义来源消息，界面呈折叠上下文行 | **适合自动注入**，不破坏前缀缓存，也不触发整份快照重发 |
| `tools.register` | 注册工具，由模型在推理过程中按需决定是否调用 | **适合手动深挖**，作为自动注入的补充通道 |

因此，自动注入最终落在 `agent/pre-step`，每轮追加一条 `source.kind = "dreaming-memory"`、`speaker = { role: "none" }` 的折叠消息；同时通过 `tools.register` 注册 `memory_search` 工具。

## 自动注入还是手动工具：两者结合

只选其中一种都会留下明显盲区：

1. **只靠手动工具不行**：模型在面对隐性约束时，根本想不到要去查记忆。例如用户说「根据流程图画图」，这句话里没有任何词提示模型「去查一下用户的绘图风格偏好」。如果让用户每次手动触发，交互成本又太高。
2. **只靠自动注入也不够**：每轮自动注入的条数必须严格控制，否则既消耗 Token 又会干扰当前任务。遇到需要翻查大量历史决策、待办或技术细节的场景，仍需要模型自己按需扩大检索范围。

最终采用**以自动注入为主、工具深挖为辅**的组合，并通过 `injection.inject_mode` 提供三档开关：

- `auto`（默认）：每轮自动注入 + 注册 `memory_search` 工具；
- `tool`：关闭自动注入，仅保留 `memory_search` 工具由模型按需调用；
- `off`：完全关闭记忆注入与工具注册。

## 解决隐性约束：`scope` 分层与 `applies_when` 场景扩展

即便启用了混合检索，依然有一个绕不开的问题：**与当前 Query 字面无关的隐性约束如何召回？**

例如历史记忆里记录了「配色用蓝灰色系，节点圆角，字体用思源黑体」，而用户本轮只说「根据流程图画图」。正文里没有「流程图」也没有「画图」，单纯依赖 RAG 很容易漏召回。

为此，我们在 `Memory` 结构（`schemas/memory.schema.json`、`core/writer.py`）中新增了两个字段，从「分层」和「索引扩展」两个方向同时解决：

### 1. `scope`：区分常驻画像与按需记忆

`scope` 取值二选一，在离线抽取阶段由 LLM 判断：

- **`profile`（画像层）**：跨任务稳定、用户不会每次重复、但做相关事时默认就该遵守的偏好或习惯（如绘图风格、回答语言、代码风格、输出格式）。这一层**不经过 RAG**，由宿主侧直接读取 `index.json`（按文件 `mtime/size` 缓存，单步通常只有一次 `stat` 开销），按 `importance` 降序、受条数和字数双预算限制（默认上限 12 条 / 1200 字），在每个会话里常驻。
- **`contextual`（场景层）**：项目约定、重要决策、客观事实、待办等只在讨论特定话题时才需要的记忆，仅在与本轮 Query 足够相关时通过检索注入。

对历史旧数据（缺少 `scope` 字段）做了兼容兜底：`user_preference` 默认归入 `profile`，其余类型（包括 `project_convention`，避免跨项目串台）默认归入 `contextual`。

### 2. `applies_when`：写入时文档扩展

如果画像层条目超出预算，或者某条偏具体场景的规则落在 `contextual` 层，就需要靠检索接住「用词不一致」的 Query。

与其在每轮对话时额外调一次 LLM 做 Query 改写（增加延迟与费用），不如把扩展动作前移到**离线写入阶段**：在 `Extractor` 抽取记忆的那一次 LLM 调用中，顺带生成一句 `applies_when`，描述这条记忆在哪些场景下适用，并尽量覆盖同义说法（如「用户要求画图、画流程图、架构图、时序图或任何图表时」）。

![applies_when 写入时文档扩展机制](../../assets/dreaming-memory-applies-when.png)

建索引时，`BM25Index` 与 `IndexSync` 统一使用 `retrieval_text()` 而不是裸 `content`：

```python
# core/writer.py
def retrieval_text(self) -> str:
    """建检索索引用的文本：content + 适用场景。"""
    if self.applies_when:
        return f"{self.content}\n适用场景：{self.applies_when}"
    return self.content
```

- BM25 与 BGE 向量索引都基于拼接后的文本构建，`applies_when` 发生变更时会自动触发 `content_hash` 更新与重新 embedding；
- 真正注入会话时，依然只发送精简的 `content`，不把 `applies_when` 塞给模型，既提升召回率又不浪费对话上下文 Token。

## 自动注入链路与工程约束

自动注入模块独立封装在 `injection.js` 中，围绕低延迟、零噪声、不重复三个目标做了四处关键设计：

### 1. 每轮只触发一次，工具循环跳过

在 `agent/pre-step` 中，先通过 `scanSession()` 读取 `session.surface.nodes` 和 `eventAt()`，定位最新一条真人发言作为本轮 Query，并用 `WeakMap` 记录每个会话已处理过的消息 key。同一轮内模型连续调用工具产生多次 step 时，直接跳过，避免重复检索。

### 2. 严格相关性门槛（`strict` 模式）

第三篇的 `retrieve_scored` 会对候选集做 min-max 归一化，并在无命中时回退到 `importance top-k`。这在 CLI 测试时没问题，但用于自动注入会把毫不相干的高分记忆硬塞进闲聊轮次。

因此 `core/retriever.py` 新增了 `strict=True` 模式与 `_strict_gate` 校验：

- **不做 importance 兜底，也不补齐候选池**；
- 候选记忆必须至少通过两个绝对门槛之一：**原始语义余弦 ≥ `min_similarity`（默认 0.5）**，或 **Query 词在文档中的覆盖率 ≥ `min_bm25_coverage`（默认 0.5）**；
- 没过门槛则返回空列表，本轮静默跳过检索层注入。

### 3. 会话级去重与压缩后自动重注

每次追加 `<dreaming-memory>` 消息时，都会把本轮注入的记忆 id 列表写入 `source.memoryIds`。下一轮 `scanSession()` 扫描当前会话**仍然可见**的节点，汇总已存在的 `memoryIds`，只注入新增条目：

- 同一条记忆在同一个会话里只注入一次，插件重启后也不会重复；
- 当长对话触发压缩（compaction）、早先的注入消息被摘要替换掉后，对应节点不再出现在可见表面里，下一轮会自动把画像层和相关记忆重新注入回来。

### 4. 超时降级，绝不阻塞主对话

检索层通过子进程调用 `python __main__.py recall --strict`（输出单行 JSON，实测耗时约 100ms），并设置 4 秒硬超时与 `AbortSignal` 联动。一旦超时或异常，立即终止子进程，本轮仅保留画像层注入，主对话链路完全不受影响。

## `memory_search` 工具与自动注入的边界

`memory_search` 与自动注入复用同一套 `cmd_recall` → `retrieve_scored` 后端，但在参数策略上刻意拉开边界：

| 维度 | 自动注入（`agent/pre-step`） | `memory_search` 工具 |
| --- | --- | --- |
| 触发时机 | 每轮用户发言第一步自动执行 | 模型判断上下文不足时主动调用 |
| 相关性过滤（`--strict`） | 开启（过绝对门槛才注入，宁缺毋滥） | 关闭（尽量返回排序后的 top-k） |
| 记忆类型范围（`--all-types`） | 受 `injection.types` 与 `min_importance` 约束 | 全类型开放（含 `fact`、`todo`），不限 `min_importance` |
| 会话去重（`--exclude`） | 排除会话内已注入及已进画像层的 id | 不排除，允许模型重新查阅完整结果 |
| 默认条数与超时 | 最多 5 条 · 4 秒超时 | 默认 8 条（上限 20）· 15 秒超时 |

两者分工清晰：自动注入负责「无感兜底 + 低噪声」，`memory_search` 负责「按需深挖 + 全库可见」。

## 升级前后对比

| 维度 | 升级前（第 3 篇） | 升级后（本篇） |
| --- | --- | --- |
| 注入方式 | 仅 CLI `inject` 格式化输出，未接入会话 | `agent/pre-step` 自动注入 + `memory_search` 工具 |
| 隐性偏好召回 | 依赖 Query 命中，容易漏掉全局偏好 | `scope=profile` 常驻画像层 + `applies_when` 写入时索引扩展 |
| 无关轮次控制 | 无论是否相关均凑满 top-k | `strict` 绝对门槛，不相关则静默跳过 |
| 多轮去重与压缩恢复 | 无会话状态感知 | 基于 `source.memoryIds` 会话级去重，压缩后自动重注 |

至此，`dsh-dreaming-memory` 完成了从「离线抽取 → 安全保障 → 混合召回 → 会话注入」的完整工程闭环。

## 参考资料

1. [dsh-dreaming-memory：给 Agent 装上离线长期记忆的 Harness 插件(1)](../dreaming-memory/)
2. [dsh-dreaming-memory：给后台记忆整理加上中断、费用熔断与审计日志(2)](../dreaming-memory-safety/)
3. [dsh-dreaming-memory：借助本地 Embedding，将记忆召回从 importance top-k 升级为混合检索（3）](../dreaming-memory-hybrid-recall/)
4. [Agent 记忆架构](../agent-memory-architecture/)
