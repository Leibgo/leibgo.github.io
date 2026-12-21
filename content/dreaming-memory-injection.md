---
title: dsh-dreaming-memory：长期记忆会话注入实践——双层记忆注入、场景索引扩展与按需检索（第四篇）
date: 2026-12-21
category: tech
topic: dsh
summary: 打通记忆落地会话的最后一公里：通过 scope 划分常驻画像层与按需检索层，利用 applies_when 在写入阶段完成场景索引扩展，基于 agent/pre-step 实现自动注入与会话级去重，并配套 memory_search 工具按需深挖。
cover: dreaming-memory-injection.png
---

# dsh-dreaming-memory：长期记忆会话注入实践——双层记忆注入、场景索引扩展与按需检索（第四篇）

## 摘要

前面三篇文章，已经完成记忆离线巩固、后台运行期安全管控、向量 + BM25 混合检索召回。本文完成整个链路的闭环收尾：**如何将检索得到的记忆，高效、低噪声地注入实时对话上下文**。针对自动注入与工具调用取舍、隐性业务约束召回、会话内部记忆去重与压缩恢复三大核心问题，本文实现一套双层注入架构：通过 `scope` 字段划分常驻画像层与按需检索记忆层；利用 `applies_when` 在记忆写入阶段完成场景索引扩展；依托 DSH 的 `agent/pre-step` 钩子，设置相关性门槛自动追加折叠记忆上下文；同时提供 `memory_search` 工具，供模型主动深挖历史记忆，并配套会话去重、超时降级容错机制，打通记忆落地会话的最后一公里。

系列文章回顾：

- [第一篇](../dreaming-memory/)：搭建「空闲巩固 → `index.json` 真相源」的记忆基础骨架
- [第二篇](../dreaming-memory-safety/)：为记忆后台增加任务中断、熔断与审计能力
- [第三篇](../dreaming-memory-hybrid-recall/)：升级检索策略，实现 BGE 向量 + BM25 + 多维度重排混合召回

前三篇已经实现记忆抽取、存储与检索全链路，但记忆数据还仅停留在 CLI 的 `inject` 输出接口，并未真正融入日常 Agent 会话。本篇重点解决记忆的会话注入问题。

![dsh-dreaming-memory 会话注入整体架构](../../assets/dreaming-memory-injection.png)

## 宿主注入入口选型：为什么选择 `agent/pre-step`

想要把记忆送入对话上下文，首先要梳理 DeepSeek Harness（DSH）宿主提供的各类上下文注入入口，明确各自能力边界与取舍：

| 宿主入口 | 机制特点 | 是否适合长期记忆 |
| --- | --- | --- |
| `systemPrompt.section` | 静态系统提示片段；内容变更会破坏 LLM 前缀缓存 | ❌ 不适合；记忆随会话轮次动态变化 |
| `systemPrompt.context` | 运行时上下文快照；任意内容修改，宿主会完整重发全部快照，旧副本保留于会话历史 | ❌ 不适合；每轮检索结果变动，会造成上下文快速膨胀 |
| `agent/pre-step` 追加消息 | 在每一步推理请求前，追加自定义来源消息；界面展示为折叠上下文，**不会破坏前缀缓存，也不会触发全量快照重发** | ✅ 适合做自动记忆注入 |
| `tools.register` 注册工具 | 注册自定义工具，由模型在推理时自主判断调用时机 | ✅ 适合作为手动深挖记忆的补充通道 |

基于以上对比，方案确定：

1. **自动记忆注入**：基于 `agent/pre-step` 钩子，每轮请求追加一条来源标记为 `source.kind = "dreaming-memory"`、发言者 `speaker = { role: "none" }` 的折叠消息。
2. **按需记忆查询**：通过 `tools.register` 注册 `memory_search` 工具作为补充手段。

## 自动注入 vs 工具调用：二者必须组合使用

单独依靠自动注入、或者只开放工具调用，都会存在明显缺陷。

1. **仅靠手动工具会存在召回盲区**
   很多场景下用户 Query 字面不会出现任何提示词，模型意识不到需要检索历史记忆。举个例子，用户输入「根据流程图画图」，语句中没有任何关键词提示模型读取用户既定绘图风格偏好。完全交给模型调用工具，容易遗漏隐性约束；交给用户手动触发，交互成本过高。
2. **完全依赖自动注入会带来 Token 开销风险**
   每一轮自动注入的记忆条数必须严格管控，否则会消耗大量 Token，甚至干扰当前任务逻辑。当需要回溯大量历史决策、待办事项、复杂技术细节时，应当允许模型主动扩大检索范围。

最终设计为**自动注入为主、工具深挖为辅**的混合模式；通过配置项 `injection.inject_mode` 提供三档开关：

- `auto`（默认）：每轮自动注入记忆，同时注册 `memory_search` 工具
- `tool`：关闭自动注入，仅保留记忆检索工具，由模型按需调用
- `off`：完全关闭记忆注入，注销记忆检索工具

## 解决隐性约束召回：`scope` 分层 + `applies_when` 写入期场景扩展

即使混合检索能力完备，依然会遇到一个棘手难题：**和用户提问字面不匹配的隐性约束，该如何召回？**

举个典型案例：记忆库记录用户绘图规范：配色采用蓝灰色系、节点圆角、字体选用思源黑体。当用户仅输入「根据流程图画图」，Query 文本不含风格相关关键词，普通 RAG 检索极易漏召回该条偏好。

我们在 Memory 数据模型（`schemas/memory.schema.json`、`core/writer.py`）新增两个核心字段，从记忆分层、索引预扩展两个维度同时解决该痛点。

### 1. `scope`：划分常驻画像层与场景记忆层

`scope` 由抽取阶段的 LLM 自动判定，二选一取值：

- **`profile` 画像层**：跨任务稳定的用户习惯、偏好，不需要用户每次重复说明，但执行对应任务时需要默认遵守，例如绘图风格、输出语言、代码编码规范、输出格式约束。

> 画像层**不走 RAG 检索流程**；宿主直接读取 `index.json`，借助文件 `mtime/size` 做缓存，单步通常仅产生一次文件 `stat` 开销。记忆按照重要度 `importance` 降序加载，同时受条目数、总字数双重预算约束，默认上限 12 条 / 1200 字，在整个会话全程常驻生效。

- **`contextual` 场景层**：项目约定、历史重要决策、客观事实、待办事项；仅在讨论对应主题时才生效，需要经过相关性检索之后才注入会话。

兼容历史存量记忆：对于缺少 `scope` 字段的旧记忆，`user_preference` 归类为 `profile` 画像层；其余类型如 `project_convention` 归入 `contextual` 场景层，避免跨项目记忆互相串扰。

### 2. `applies_when`：记忆写入阶段完成文档扩展

当画像层记忆数量超出预算上限，或是规则属于场景层记忆，就需要依靠检索能力处理「用户提问用词和记忆原文不一致」的情况。

如果在每一轮对话时调用 LLM 改写 Query 做扩展，会增加延迟与调用成本。因此我们将扩展逻辑前移：**记忆离线抽取的同时，同步生成 `applies_when` 字段，描述该记忆适用场景，补充同义、相关描述**。

![applies_when 写入时文档扩展机制](../../assets/dreaming-memory-applies-when.png)

构建索引时，`BM25Index`、`IndexSync` 统一调用 `retrieval_text()`，而非直接使用原始 `content` 字段。

```python
# core/writer.py
def retrieval_text(self) -> str:
    """建检索索引用的文本：记忆内容拼接适用场景描述"""
    if self.applies_when:
        return f"{self.content}\n适用场景：{self.applies_when}"
    return self.content
```

- BGE 向量索引、BM25 关键词索引全部使用拼接后的文本构建；一旦 `applies_when` 更新，自动更新 `content_hash`，重新生成 Embedding。
- **真正注入会话上下文时，仅下发精简的 `content` 内容，不会把 `applies_when` 送入 LLM 上下文**，既提升召回效果，又不会浪费会话 Token。

## 自动注入链路：低延迟、无噪声、防重复的工程约束

自动注入模块封装于 `injection.js`，围绕低延迟输出、不引入噪声、避免重复注入三大目标，做四项关键工程设计。

### 1. 单轮仅执行一次，工具循环直接跳过

在 `agent/pre-step` 钩子内部，调用 `scanSession()` 读取会话节点 `session.surface.nodes` 与事件访问器 `eventAt()`，识别本轮真实用户提问。借助 `WeakMap` 记录会话已经处理完成的消息 Key。当模型连续调用工具产生多次 step 迭代时，直接跳过记忆检索，防止同一轮重复执行。

### 2. `strict` 严格相关性门槛，宁缺毋滥

第三篇实现的 `retrieve_scored` 会做分数归一化，无高相关性结果时回退按重要度取 top-k；该逻辑适合 CLI 调试，但放到自动注入场景，闲聊轮次也会硬塞入无关记忆。

因此在 `core/retriever.py` 新增 `strict=True` 模式与 `_strict_gate` 校验规则：

- 关闭基于 importance 的兜底补齐候选池逻辑；
- 记忆候选必须至少满足一条硬门槛：向量语义余弦相似度 ≥ `min_similarity`（默认 0.5），或者 Query 在文档中关键词覆盖率 ≥ `min_bm25_coverage`（默认 0.5）；
- 不满足门槛直接返回空列表，本轮不注入检索层记忆，静默结束。

### 3. 会话级去重；上下文压缩后自动重新注入

每次追加 `<dreaming-memory>` 折叠消息，会把记忆 ID 列表写入 `source.memoryIds`。下一轮执行 `scanSession()` 扫描会话当前可见节点，汇总已经注入的记忆 ID，**只注入全新记忆条目**：

- 同一条记忆，同一个会话只会注入一次；插件重启也不会重复注入。
- 当长对话触发上下文压缩（compaction），旧的记忆注入消息被摘要替换，不再存在会话可见节点中；下一轮会自动重新加载画像层和相关记忆，恢复记忆上下文。

### 4. 超时降级，绝不阻塞主会话

检索子进程调用命令 `python __main__.py recall --strict`，输出单行 JSON；实测耗时约 100ms；设置 4 秒硬超时，和 `AbortSignal` 信号联动。
一旦超时或子进程异常，立刻终止检索进程；本轮依旧保留画像层记忆注入，主对话链路完全不受故障影响。

## `memory_search` 工具与自动注入的边界划分

`memory_search` 工具与自动注入复用同一套后端 `cmd_recall` → `retrieve_scored`，但参数策略做明确区分，职责解耦。

| 维度 | 自动注入（`agent/pre-step`） | `memory_search` 工具调用 |
| --- | --- | --- |
| 触发时机 | 用户每轮发言前置自动运行 | 模型判断信息不足时主动发起调用 |
| 相关性过滤 | 开启 `--strict` 严格门槛，宁缺毋滥 | 关闭 strict，返回完整排序列表 top-k |
| 记忆范围约束 | 受 `injection.types`、`min_importance` 限制 | 开放全部记忆类型（`fact`、`todo` 等），无重要度下限 |
| 会话去重 | 排除本会话已注入、画像层已加载记忆 ID | 不去重，允许重复查阅历史记忆 |
| 默认条数与超时 | 最多 5 条，4 秒超时 | 默认 8 条，上限 20 条，15 秒超时 |

分工总结：

- **自动注入**：无感兜底，追求低噪声，只推送高相关记忆；
- **`memory_search` 工具**：按需深挖，允许访问完整记忆库，适合复杂回溯场景。

## 方案升级前后对比

| 维度 | 升级前（第三篇版本） | 升级后（本篇） |
| --- | --- | --- |
| 记忆注入方式 | 仅 CLI `inject` 输出，未接入真实会话 | `agent/pre-step` 自动注入 + `memory_search` 检索工具 |
| 隐性偏好召回 | 完全依赖 Query 关键词命中，偏好容易丢失 | `scope=profile` 常驻画像层 + `applies_when` 写入期索引扩展 |
| 无关轮次控制 | 无论相关性，强制凑齐 top-k 条目 | strict 硬门槛，无合格候选直接静默跳过 |
| 多轮会话状态 | 无会话状态感知，存在重复注入风险 | `source.memoryIds` 实现会话级去重；压缩后自动重注 |

至此，dsh-dreaming-memory 完成完整工程闭环：**离线记忆巩固 → 后台安全运行保障 → 混合检索召回 → 会话上下文注入**。

## 系列参考链接

1. [dsh-dreaming-memory：给 Agent 装上离线长期记忆的 Harness 插件(1)](../dreaming-memory/)
2. [dsh-dreaming-memory：给后台记忆整理加上中断、费用熔断与审计日志(2)](../dreaming-memory-safety/)
3. [dsh-dreaming-memory：借助本地 Embedding，将记忆召回从 importance top-k 升级为混合检索（3）](../dreaming-memory-hybrid-recall/)
4. [Agent 记忆架构](../agent-memory-architecture/)
