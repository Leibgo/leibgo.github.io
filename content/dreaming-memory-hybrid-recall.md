---
title: dsh-dreaming-memory：借助本地 Embedding，将记忆召回从 importance top-k 升级为混合检索（3）
date: 2026-12-16
category: tech
topic: dsh
summary: 引入本地 BGE Embedding 与 BM25 检索，融合语义相关性、关键词匹配、记忆重要性、时间近因做多维度重排，最终将记忆注入对话上下文；index.json 始终作为记忆唯一真相源。
cover: dreaming-memory-hybrid-recall.png
---

# dsh-dreaming-memory：借助本地 Embedding，将记忆召回从 importance top-k 升级为混合检索（3）

## 摘要

前两篇文章完成记忆系统的离线巩固能力与运行期安全保障。本文聚焦检索模块的升级：基于本地兼容 OpenAI 协议的 BGE Embedding 实现向量召回，叠加 BM25 关键词检索，结合记忆重要性、时间近因完成加权重排。向量索引属于派生数据；当 Embedding 服务不可用时，系统自动回退至原有的 importance top-k 检索逻辑。

[本系列第一篇](../dreaming-memory/) 实现了「空闲巩固 → 结构化记忆存储 → 按需注入上下文」完整链路；[第二篇](../dreaming-memory-safety/) 为记忆巩固流水线补充了中断恢复、熔断保护与审计日志能力。当时的检索层刻意做轻量化处理：仅依据 status、type、importance 过滤后取 top-k 结果，以此保证完全离线可用，不依赖 Embedding 组件。但该方案的短板也很明显：召回的记忆不一定匹配当前对话的实际问题。本篇将对检索层做完整的混合检索改造。

![混合召回流程：过滤 → 向量/BM25 → 重排 → 注入](../../assets/dreaming-memory-hybrid-recall.png)

## importance top-k 检索的固有局限

早期 MVP 版本的检索逻辑非常简单：仅保留状态为 active 的记忆条目，可按需按类型过滤，直接依据 importance 字段降序截断取 top-k；Injector 模块将筛选后的记忆格式化，以 `# Relevant Memory` 片段写入 Prompt。

这套方案可以严格控制注入上下文的记忆规模，但完全不感知当前对话主题，会产生两类典型召回偏差：

1. 高重要性，但低相关性：例如某条用户偏好记忆 importance 打分很高，但和当前提问毫无关联，依然会挤占有限的 top-k 名额；
2. 高相关性，但排序靠后：用户换表达方式询问历史约定，内容语义高度匹配，但记忆本身 importance 数值偏低，无法进入 top-k 候选集。

在第一篇的后续规划中，已经明确检索需要完成三层迭代：BM25 关键词检索、向量语义召回、多信号混合重排。本次版本一次性落地全部能力，同时把本地 Embedding 设计为可选项：没有安装、主动关闭或者 Embedding 服务异常时，记忆巩固流水线完全不受影响，召回逻辑自动降级为旧版行为。

## 改动范围

设计目标概括：存在查询 Query 时，优先依据内容相关性筛选记忆；无查询或者 Embedding 能力不可用，行为与 M4 版本完全保持一致。

主要新增组件如下：

1. Embedding 客户端：调用兼容 OpenAI 接口规范的 `POST /v1/embeddings` 端点，对接本地部署 BGE 模型，默认选用 `BAAI/bge-small-zh-v1.5`。遵循 BGE 中文模型最佳实践：查询 Query 添加检索专用前缀，记忆文档片段不添加任何前缀。
2. 派生索引文件：`store/embeddings.npz` 存储向量数据，`store/bm25.json` 存储 BM25 词项统计；两份索引全部由 `index.json` 派生生成，与 `memory.md` 存放在同一目录。
3. 混合召回链路：记忆过滤 → 向量 top-N 召回 + BM25 top-N 召回 → 候选结果合并去重 → 多维度加权重排 → 注入 Prompt 上下文。
4. 索引同步机制：记忆流水线完成写入、渲染后自动增量同步索引；同时提供手动全量重建命令 `rebuild-index`。索引同步失败仅记录日志，不会阻断记忆巩固主流程。

提示：记忆巩固阶段的去重逻辑依旧使用 Jaccard 相似度；本次迭代仅修改召回路径，巩固与召回模块保持解耦。

## 核心设计约束

| 约束目标 | 实现方案 |
| --- | --- |
| 排序不能仅依赖人工标记的重要性 | 引入 Query Embedding，基于余弦相似度做语义近邻检索 |
| 专有名词、编号、技术术语可以精准命中 | 增设 BM25 关键词检索通道 |
| 语义匹配但内容已经过时的记忆，不能覆盖更新的约定 | 将时间近因衰减因子纳入重排打分 |
| 引入向量后不能分裂记忆真相源 | `index.json` 为唯一记忆真相源；向量、BM25 索引均可随时重建 |
| Embedding 不能成为强制硬依赖 | 设置 `mode=off` 开关；通道调用失败自动回退 importance 排序 |

记忆巩固侧继续坚持精简写入、全程可审计；召回侧则面向当前对话 Query，挑选真正相关的记忆条目。

## 召回链路与索引同步

检索流程：查询 Query 并行送入向量检索通道与 BM25 检索通道；同时读取 `index.json`，基于状态、类型、重要性完成前置过滤；两路检索候选集合合并去重后，执行加权混合重排，最终交由 Injector 模块处理。

记忆写入依旧沿用原有巩固流水线；单次运行结束之后新增索引同步步骤：

![index.json 真相源与派生索引同步关系](../../assets/dreaming-memory-index-sync.png)

`index.json` 是唯一真相源，支持 git 版本管理；`memory.md`、`embeddings.npz`、`bm25.json` 全部属于派生产物。删除派生索引文件可以直接重建，只有删除 `index.json` 才会真正丢失记忆数据。

Embedding 支持三种工作模式：

- `off`：关闭全部语义检索通道；
- `local`：对接本机部署的 BGE Embedding 服务；
- `remote`：对接任意兼容 OpenAI 规范的远程 Embedding 接口。

enabled 状态由 mode 参数推导，设置为 `off` 即完全关闭语义能力。

## 算法实现细节

### 向量召回：BGE 模型与余弦相似度

BGE（BAAI General Embedding）将自然语言文本映射为固定维度稠密向量。本项目默认选用轻量的 `bge-small-zh-v1.5`，对硬件资源友好，适合本地设备部署。服务对外暴露标准 Embedding 接口。客户端处理文本遵循如下规则：

Query 查询文本添加检索指令前缀：

```text
为这个句子生成表示以用于检索：{query}
```

记忆库内的 document 原始 content 直接送入模型，不添加前缀。

入库前所有向量执行 L2 归一化；检索阶段直接使用点积运算（等价余弦相似度），取 `vector_top_n` 条候选，默认取值 20。

### BM25 词项统计检索通道

BM25 是经典概率检索打分算法。实现中做简易分词适配中英文场景：英文、数字按完整词单元切分，中文按字粒度处理。针对所有 active 状态记忆维护文档词频 tf、逆文档频率 df、文档平均长度；查询阶段执行 Okapi BM25 打分，取出 `bm25_top_n` 候选结果。

该通道完全不依赖神经网络，擅长匹配项目编号、策略标识符这类实体文本；稠密向量检索往往会弱化这类字面精确匹配能力。

### 混合重排策略

向量通道与 BM25 通道召回结果合并、去重之后，使用一组可配置权重计算综合得分：

![混合重排：语义 · BM25 · importance · 近因](../../assets/dreaming-memory-rerank.png)

\[
score = w_{sem}\hat{s}_{sem} + w_{bm25}\hat{s}_{bm25} + w_{imp}\cdot importance + w_{rec}\cdot recency
\]

1. \(\hat{s}_{sem}\)、\(\hat{s}_{bm25}\)：语义分数、BM25 分数，在本轮候选集内部做 min-max 归一化映射至 \([0,1]\) 区间，统一不同通道量纲；
2. 如果某一条检索通道失效无结果，则该通道权重置 0，剩余有效权重重新归一；
3. recency 时间近因因子，基于记忆 `updated_at` 更新时间做指数衰减，默认半衰期 30 天：

\[
recency = \exp\left(-\frac{\ln 2 \cdot age\_days}{half\_life\_days}\right)
\]

系统默认权重配置：语义 0.45、BM25 0.25、importance 0.20、recency 0.10。这套配置对应 Generative Agents 经典公式「相关性 × 重要性 × 近因」的可拆解版本；其中相关性进一步拆分为语义向量、关键词两路信号。

若两路检索均无候选结果，直接回退 importance 降序排序，对齐升级前行为，方便回归测试。

### 记忆注入逻辑

Injector 依旧仅注入重排后 top-k 条记忆，不会把完整记忆库全部塞进 Prompt。每条注入记忆携带 type、importance 与最终重排 score。本项目记忆单元本身就是精简 content，没有做长文档分块，因此没有采用 Contextual Retrieval 的 Chunk 扩写方案；保留 type 和来源字段用于问题定位追溯。

## 和向量数据库记忆方案的边界

系列第一篇就提出一个观点：不应该直接把向量数据库当作 Agent 记忆本体。引入 Embedding 之后边界依旧清晰：

1. 真相源是结构化、可 Git 版本管理的 `index.json`，而非向量文件；
2. 向量索引损坏可以直接删除重建；只有删除 `index.json` 才会丢失记忆；
3. Embedding 属于可选组件；记忆巩固、脱敏、冲突处理、审计日志全部不依赖向量能力；
4. 送入 Prompt 之前，检索结果已经经过 type/status/importance 前置过滤，不是向量 ANN 裸输出结果。

向量在这里只承担检索通道，记忆本体仍然保存在结构化 JSON 中。

## 升级前后对比

| 维度 | 升级前 | 升级后 |
| --- | --- | --- |
| 排序依据 | 仅 importance 重要性 | 语义向量 + BM25 关键词 + importance + 时间近因 |
| 是否依赖查询 Query | 不需要 Query | 混合检索需要 Query；无 Query 自动回退旧逻辑 |
| 额外依赖 | 无 | 可选本地/远程 Embedding 服务 |
| 持久化产物 | index.json + memory.md | 在原有基础上增加可重建的 embeddings.npz / bm25.json |

前两篇解决「如何可靠写入记忆」，本篇补齐「如何针对当前问题召回记忆」。克制的写入、完整可追溯原始记录、具备软纠错能力，再加上精准的检索召回，共同组成 Agent 完整长期记忆闭环。

## 参考资料

1. [dsh-dreaming-memory：给 Agent 装上离线长期记忆的 Harness 插件(1)](../dreaming-memory/)
2. [dsh-dreaming-memory：给后台记忆整理加上中断、费用熔断与审计日志(2)](../dreaming-memory-safety/)
3. [Agent 记忆架构](../agent-memory-architecture/)
4. [Anthropic《Introducing Contextual Retrieval》](https://www.anthropic.com/news/contextual-retrieval)
5. [BGE · FlagEmbedding](https://github.com/FlagOpen/FlagEmbedding)
6. [Okapi BM25](https://en.wikipedia.org/wiki/Okapi_BM25)
