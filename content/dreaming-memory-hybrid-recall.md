---
title: dsh-dreaming-memory：借助本地Embedding，将记忆召回从 importance top-k 升级为混合检索（三）
date: 2026-12-16
category: tech
topic: dsh
summary: 引入本地BGE Embedding与BM25检索，融合语义相关度、关键词匹配、记忆重要性、时间近因做多维度重排，再将筛选后的记忆注入上下文；index.json始终作为记忆唯一真相源。
hidesummary: true
---

> 引入本地BGE Embedding与BM25检索，融合语义相关度、关键词匹配、记忆重要性、时间近因做多维度重排，再将筛选后的记忆注入上下文；`index.json`始终作为记忆唯一真相源。

## 1、背景

前两篇文章分别完成了 Agent 长期记忆基础能力与运行安全能力的建设：[第一篇](../dreaming-memory/) 搭建起**空闲巩固 → 结构化记忆存储 → 按需注入上下文**的完整记忆链路；[第二篇](../dreaming-memory-safety/) 则为记忆巩固流水线补齐了中断保护、熔断机制以及完整审计日志。

在之前的设计中，为保障完全离线运行、避免引入 Embedding 外部依赖，检索模块做了轻量化处理：仅基于记忆状态、类型、重要性做过滤，选取优先级最高的 top‑k 条目注入上下文。但该方案存在固有缺陷：筛选出来的记忆并不一定匹配当前对话的实际诉求。因此本文将对检索层做整体替换，落地混合检索方案，解决记忆匹配不准的问题。

![混合召回整体流程：过滤筛选 → 向量召回 + BM25关键词召回 → 候选结果合并重排 → 记忆注入上下文](../../assets/dreaming-memory-hybrid-recall.png)

## 2、importance top-k 的固有局限

早期MVP版本的记忆召回逻辑：只读取处于`active`状态的记忆，可按需按记忆类型过滤，再依照`importance`重要性降序截断取top-k；Injector模块会把选中的记忆格式化，以`# Relevant Memory`片段写入Prompt。

这套方式可以严格控制注入上下文的记忆总量，但完全不感知当前对话的主题，会出现两类典型偏差：

1. **高重要性、低相关性**：部分用户偏好类记忆`importance`打分很高，但和当前提问毫无关联，依然挤占top-k的候选名额；
2. **高相关性、低排序权重**：用户换一种表述询问已存在的历史约定，内容语义完全匹配，但记忆本身`importance`分数普通，无法进入top-k被注入上下文。

在第一篇文章的后续规划中，就明确了检索层的三层升级方向：BM25关键词检索、向量语义召回、多信号混合重排。本次迭代一次性落地这三项能力，并且把Embedding设置为可选项：如果没有安装对应服务、功能被关闭或者远端服务异常，记忆巩固流水线不受任何影响，召回逻辑自动回退到旧版本行为。

## 3、改动范围与设计目标

核心目标概括：存在用户查询Query时，优先依据内容相关度挑选记忆；无Query输入或者Embedding不可用，完全兼容M4版本原有行为。

主要模块变更：

1. **Embedding客户端**：调用兼容OpenAI协议的`POST /v1/embeddings`接口对接本地BGE模型，默认使用`BAAI/bge-small-zh-v1.5`。遵循BGE中文模型最佳实践：查询Query拼接检索专用指令前缀，记忆文档侧不增加前缀；
2. **派生索引文件**：`store/embeddings.npz`存储向量数据，`store/bm25.json`保存BM25词项统计；两份文件全部由`index.json`派生生成，与`memory.md`存放在同一目录；
3. **混合召回链路**：前置过滤 → 向量top-N召回 + BM25 top-N召回 → 候选合并 → 多维度加权重排 → 上下文注入；
4. **索引同步机制**：记忆流水线完成写入、渲染之后，执行增量同步更新索引；同时提供全量重建索引`rebuild-index`命令。索引同步发生异常仅留存错误日志，不会阻断记忆巩固主流程；

补充：记忆巩固阶段的去重逻辑依旧采用Jaccard相似度计算，本次改动仅修改召回读取路径，巩固写入与召回读取两者完全解耦互不干扰。

## 4、核心设计约束

| 约束要求 | 实现方案 |
| --- | --- |
| 排序不能只依靠记忆重要性 | Query向量 + 余弦相似度做语义匹配 |
| 专有名词、编号、技术术语需要精准命中 | BM25关键词检索通道兜底 |
| 语义相近但已经过时的记忆，不能覆盖新的约定 | 将时间近因衰减纳入重排打分 |
| 引入向量能力后，不能分裂记忆真相源 | `index.json`是唯一真相源；向量索引、BM25索引随时可以删除重建 |
| Embedding不能成为强制硬依赖 | 设置`mode=off`模式，或者接口调用失败，直接回退`importance`排序逻辑 |

原则：记忆巩固环节依旧保持书写克制、全程可审计；记忆召回环节面向当前提问挑选匹配条目。

## 5、召回链路与索引同步

召回执行路径：用户Query同时分发至向量检索、BM25检索两条通道；先读取`index.json`，基于记忆状态`status`、类型`type`、基础重要性`importance`完成前置过滤；两路召回得到候选集合合并去重，执行加权重排，再交由Injector模块处理注入。

记忆写入依旧沿用原有巩固流水线。每次任务`run`结束，会额外触发派生索引同步更新。

![index.json 真相源与派生索引同步关系](../../assets/dreaming-memory-index-sync.png)

Embedding功能提供三种配置模式：

- `off`：关闭语义检索通道；
- `local`：调用本机部署的BGE Embedding服务；
- `remote`：对接任意符合OpenAI兼容规范的远端Embedding接口。

开关状态`enabled`由`mode`字段推导，配置为`off`即完全关闭语义相关能力。

## 6、算法细节说明

### 向量召回：BGE模型 + 余弦相似度

BGE（BAAI General Embedding）将文本映射为固定维度的稠密语义向量；本项目默认选用轻量的`bge-small-zh-v1.5`，硬件资源开销低，适合本地轻量化设备部署。服务对外暴露标准Embedding接口。

客户端处理规则：

- Query查询语句增加检索指令前缀：`为这个句子生成表示以用于检索：{query}`；
- 记忆文档`content`不添加任何前缀；
- 入库存储向量前做L2归一化；检索时直接使用点积运算（等价余弦相似度），默认取出`vector_top_n=20`条候选记忆。

### BM25：关键词检索通道

BM25是经典概率检索打分算法。实现层面对中英文做简易分词：英文、数字完整保留为词单元，中文按字符切分。仅针对`active`状态记忆维护文档词频tf、逆文档频率df、文档平均长度；查询时按Okapi BM25公式打分，取出`bm25_top_n`条候选。

该通道完全不依赖神经网络，非常适合匹配项目编号、密钥策略标识符这类专有实体；稠密向量检索往往会弱化这类字面精确匹配能力。

### 混合重排打分

向量、BM25两路召回结果合并去重后，通过可配置权重计算记忆最终得分：

![混合重排：语义 · BM25 · importance · 近因](../../assets/dreaming-memory-rerank.png)

\[
score = w_{sem}\hat{s}_{sem} + w_{bm25}\hat{s}_{bm25} + w_{imp}\cdot importance + w_{rec}\cdot recency
\]

- \(\hat{s}_{sem}\)、\(\hat{s}_{bm25}\)：分别是本轮候选集合内，语义相似度、BM25得分经过min-max归一化，映射至\([0,1]\)区间；
- 如果某一条检索通道无结果/被关闭，该通道权重置为0，其余权重自动重新归一；
- `recency`时间近因：基于记忆`updated_at`更新时间做指数衰减，默认半衰期30天：

\[
recency = \exp\left(-\frac{\ln 2 \cdot age\_days}{half\_life\_days}\right)
\]

默认权重分配：语义0.45，BM25关键词0.25，importance重要性0.20，时间近因0.10。这套设计对应Generative Agents经典公式「相关性 × 重要性 × 近因」，把相关性进一步拆分为语义相似度与关键词精确匹配两个独立信号。

极端场景：向量与BM25两路都没有返回候选，系统直接回退为仅`importance`重要性排序，和升级前行为保持一致，方便回归测试验证功能正确性。

### 记忆注入上下文

Injector模块依旧只向Prompt注入重排后的top-k条记忆，不会把完整记忆库全部塞进上下文。每一条记忆附带`type`类型、原始`importance`、混合重排之后的`score`分数。记忆存储单元本身是简短`content`摘要，没有长文档分块，因此没有采用Contextual Retrieval的块扩展改写策略；保留`type`与来源字段用于溯源定位记忆条目。

## 7、和向量数据库记忆方案的边界区分

系列第一篇就提出观点：不要直接把向量数据库当作Agent记忆本体。引入Embedding向量能力之后，边界依旧清晰：

1. 结构化、支持Git版本管理的`index.json`才是记忆真相源，向量存储文件不是；
2. 向量索引文件损坏可以直接删除，执行重建索引恢复；一旦删除`index.json`，记忆数据才会真正丢失；
3. Embedding属于可选附加能力；记忆巩固、脱敏、冲突处理、审计日志整套流程完全不依赖向量服务；
4. 召回候选集合在送入Prompt之前，已经经过`status`/`type`/`importance`多层过滤，不是向量ANN检索的裸输出结果；

向量在这里仅仅承担检索匹配通道，不承担记忆本体存储。

## 8、升级前后对比

| 维度 | 升级前 | 升级后 |
| --- | --- | --- |
| 排序依据 | 仅importance重要性 | 语义相似度 + BM25关键词 + importance + 时间近因 |
| 是否依赖Query | 不需要 | 混合检索需要Query；无Query自动回退旧逻辑 |
| 额外外部依赖 | 无 | 可选本地/远程Embedding服务 |
| 持久化文件 | `index.json` + `memory.md` | 在原有基础上，增加可重建的 `embeddings.npz` / `bm25.json` |

## 9、小结

前两篇文章阐述记忆巩固侧如何写入、整理记忆；本文补齐召回侧，讲解如何根据用户当下问题筛选相关记忆。记忆内容写入克制可溯源，错误可以软修正，同时检索可以精准命中历史信息，三者共同构成Agent完整的长期记忆闭环。

## 10、参考资料

1. [dsh-dreaming-memory：给Agent装上离线长期记忆的Harness插件(1)](../dreaming-memory/)
2. [dsh-dreaming-memory：给后台记忆整理加上中断、费用熔断与审计日志(2)](../dreaming-memory-safety/)
3. [Agent 记忆架构](../agent-memory-architecture/)
4. [Anthropic《Introducing Contextual Retrieval》](https://www.anthropic.com/news/contextual-retrieval)
5. [BGE · FlagEmbedding](https://github.com/FlagOpen/FlagEmbedding)
6. [Okapi BM25](https://en.wikipedia.org/wiki/Okapi_BM25)
