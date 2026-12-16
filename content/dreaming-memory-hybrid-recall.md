---
title: dsh-dreaming-memory：用本地 Embedding 把记忆召回从 importance top-k 升级到混合检索(3)
date: 2026-12-16
category: tech
topic: dsh
summary: 引入本地 BGE Embedding 与 BM25，按语义相关度、关键词、重要性、近因重排后注入上下文；index.json 仍是真相源
cover: dreaming-memory-hybrid-recall.png
---

> **摘要**：前两篇完成了离线巩固与运行安全。本篇补齐检索侧：以本地 OpenAI 兼容的 BGE Embedding 做向量召回，叠加 BM25，再与 importance、时间近因混合重排。向量索引为派生数据；关闭 Embedding 时回退到 importance top-k。

[第一篇](../dreaming-memory/) 打通了「空闲巩固 → 结构化记忆 → 按需注入」；[第二篇](../dreaming-memory-safety/) 为巩固流水线补上中断、熔断与审计。当时的检索层刻意保持很薄：按 `status` / `type` / `importance` 过滤后取 top-k，以保证可完全离线、不引入 embedding 依赖。代价是注入结果未必对应当前问题。

本篇说明如何将该层替换为混合检索。

![混合召回流程：过滤 → 向量/BM25 → 重排 → 注入](../../assets/dreaming-memory-hybrid-recall.png)

## importance top-k 的局限

MVP 的 `retrieve` 只保留 `active` 条目，可选按 type 过滤，再按 importance 降序截断；Injector 将其格式化为 `# Relevant Memory` 写入 prompt。

该策略控制了注入规模，但未按当前对话选题。两类典型偏差：

1. **高 importance、低相关**：例如某条 `user_preference` 分数很高，却与当前问题无关，仍占用 top-k 名额。
2. **高相关、低排序**：用户换表述问起既有约定，语义可命中，但 importance 一般，进不了 top-k。

第一篇「后续工作」已列出检索升级的三层：BM25、向量召回、混合重排。本版将三层一并落地，并把本地 Embedding 设为可选：未安装、未启用或服务不可用时，巩固链路照常运行，召回回退到升级前行为。

## 改动范围

设计目标可以概括为：存在 query 时按相关度选取记忆；无 query 或 Embedding 不可用时，行为与 M4 一致。

主要组成：

1. **Embedding 客户端**：调用 OpenAI 兼容的 `POST /v1/embeddings`，对接本机 BGE（默认 `BAAI/bge-small-zh-v1.5`）。Query 侧按 BGE-zh 惯例添加检索指令前缀，document 侧不加。
2. **派生索引**：`store/embeddings.npz` 存放向量，`store/bm25.json` 存放词项统计；二者均由 `index.json` 派生，与 `memory.md` 同级。
3. **混合召回**：过滤 → 向量 top-N + BM25 top-N → 合并 → 加权重排 → 注入。
4. **索引同步**：pipeline 写入并渲染完成后增量同步；另提供全量 `rebuild-index`。同步失败仅记录日志，不阻断巩固。

巩固侧去重仍使用 Jaccard；本篇仅改动召回路径，二者保持解耦。

## 设计约束

| 约束 | 对应做法 |
| --- | --- |
| 排序不能只依赖重要性 | query embedding + 余弦近邻 |
| 专有名词、编号、术语需可精确命中 | BM25 通道 |
| 语义相近但过时的条目不应压过新约定 | 近因衰减进入重排 |
| 引入向量后真相源不得分裂 | `index.json` 为唯一真相源；向量/BM25 可重建 |
| Embedding 不得成为硬依赖 | `mode=off` 或通道失败时回退 importance |

巩固侧继续强调写得克制、可审计；召回侧按当前问题选取条目。

## 召回与索引同步

召回路径：query 并行进入向量与 BM25；`index.json` 先按 status / type / importance 过滤；两路候选合并后加权重排，再交给 Injector。

写入侧仍是原有巩固 pipeline。run 结束后增加索引同步：

![index.json 真相源与派生索引同步](../../assets/dreaming-memory-index-sync.png)

Embedding 配置支持三种模式：`off`（关闭语义通道）、`local`（本机 BGE 服务）、`remote`（任意 OpenAI 兼容端点）。`enabled` 由 mode 推导，`off` 即关闭。

## 算法说明

### 向量召回：BGE 与余弦相似度

BGE（BAAI General Embedding）将短文本映射为固定维稠密向量。本机默认使用 `bge-small-zh-v1.5`，资源占用更适合轻量设备。服务暴露标准 embeddings 接口；客户端对 query 添加前缀：

```text
为这个句子生成表示以用于检索：{query}
```

记忆 `content` 作为 document 不加前缀。入库前对向量做 L2 归一化，检索时用点积（等价于余弦相似度），取 `vector_top_n`（默认 20）。

### BM25：词项统计通道

BM25 是经典的概率检索打分。实现上对中英文做简易分词（英文/数字整词，中文按字），在 active 记忆上维护 df / tf / 平均文档长度，查询时按 Okapi BM25 打分，取 `bm25_top_n`。

该通道不依赖神经网络，适合命中 `PROJ-8842`、`API_KEY_ROTATE_POLICY_V3` 等实体与编号；稠密向量有时会弱化这类精确匹配。

### 混合重排

两路召回合并去重后，按可配置权重计算最终分：

![混合重排：语义 · BM25 · importance · 近因](../../assets/dreaming-memory-rerank.png)

\[
score = w_{sem}\hat{s}_{sem} + w_{bm25}\hat{s}_{bm25} + w_{imp}\cdot importance + w_{rec}\cdot recency
\]

- \(\hat{s}_{sem}\)、\(\hat{s}_{bm25}\) 在本轮候选内各自 min-max 到 \([0,1]\)，统一量纲。
- 某一通道缺失时，该通道权重置 0，其余权重重新归一。
- `recency` 按 `updated_at` 做指数衰减，半衰期默认 30 天：

\[
recency = \exp\!\left(-\frac{\ln 2 \cdot age\_days}{half\_life\_days}\right)
\]

默认权重约为语义 0.45、BM25 0.25、importance 0.20、近因 0.10，对应 Generative Agents 中「相关性 × 重要性 × 近因」的可配置拆分：相关性再分为语义与关键词两路。

两路皆空时，回退到 importance 排序，与升级前行为对齐，便于回归测试。

### 注入内容

Injector 仍只注入 top-k，不把全库写入 prompt。每条携带 `type`、`importance` 与重排后的 `score`。记忆本身是短 content，而非长文档切块，因此未再做 Contextual Retrieval 式的 chunk 扩写；type 与来源字段用于保留定位信息。

## 与向量库记忆方案的边界

第一篇已指出：不宜把向量数据库当作记忆系统本身。引入 Embedding 后，边界仍然明确：

- **真相源**是结构化、可用 git 管理的 `index.json`，不是向量文件。
- 向量索引损坏后可删除重建；删除 `index.json` 才会丢失记忆。
- Embedding 可选；巩固、脱敏、冲突处理与审计均不依赖它。
- 召回结果进入 prompt 前已经过 type / status / importance 过滤，并非裸 ANN 结果。

向量在此只承担检索通道，不承担记忆本体。

## 前后对照

| | 升级前 | 升级后 |
| --- | --- | --- |
| 排序依据 | importance | 语义 + BM25 + importance + 近因 |
| 是否需要 query | 否 | hybrid 需要；无 query 则回退 |
| 额外依赖 | 无 | 可选本地/远程 Embedding |
| 持久化 | 仅 index.json + memory.md | 另加可重建的 embeddings.npz / bm25.json |

前两篇写清了巩固侧如何写入记忆；本篇补齐召回侧如何按当前问题选取记忆。写得克制、原文可查、错误可软修正，再加上检索可命中，才构成完整的长期记忆闭环。

## 参考资料

- [dsh-dreaming-memory：给 Agent 装上离线长期记忆的 Harness 插件(1)](../dreaming-memory/)
- [dsh-dreaming-memory：给后台记忆整理加上中断、费用熔断与审计日志(2)](../dreaming-memory-safety/)
- [Agent 记忆架构](../agent-memory-architecture/)
- [Anthropic《Introducing Contextual Retrieval》](https://www.anthropic.com/news/contextual-retrieval)
- [BGE · FlagEmbedding](https://github.com/FlagOpen/FlagEmbedding)
- [Okapi BM25](https://en.wikipedia.org/wiki/Okapi_BM25)
