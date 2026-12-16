---
title: dsh-dreaming-memory：用本地 Embedding 把记忆召回从 importance top-k 升级到混合检索(3)
date: 2026-12-16
category: tech
topic: dsh
summary: 引入本地 BGE Embedding 与 BM25，按语义相关度、关键词、重要性、近因重排后注入上下文；index.json 仍是真相源
cover: dreaming-memory-hybrid-recall.png
---

> **摘要**：前两篇打通了离线巩固与运行安全。本篇补上检索侧：用本地 OpenAI 兼容的 BGE Embedding 做向量召回，叠加 BM25，再与 importance、时间近因混合重排。向量索引是派生数据，关掉 Embedding 仍可回退到原来的 importance top-k。

[第一篇](../dreaming-memory/) 把「空闲巩固 → 结构化记忆 → 按需注入」跑通了；[第二篇](../dreaming-memory-safety/) 给巩固流水线加了中断、熔断和审计。当时检索故意停在很薄的一层：按 `status` / `type` / `importance` 过滤后取 top-k。这能保证完全离线、不引入 embedding 依赖，但也留下一个明显缺口——**进上下文的不一定是当前问题最相关的记忆**。

本篇记录我们怎么把这一层换成混合检索。

![混合召回流程：过滤 → 向量/BM25 → 重排 → 注入](../../assets/dreaming-memory-hybrid-recall.png)

## 背景：importance top-k 卡在哪里

MVP 的 `retrieve` 逻辑很短：只保留 `active`，可选按 type 过滤，再按 importance 降序截断。Injector 把结果格式化成 `# Relevant Memory` 段塞进 prompt。

它解决的是「不全量注入」。没解决的是「和当前对话相关」。两条典型失败：

1. **高分但跑题**：某条 `user_preference` importance 很高，却和这次问题无关，仍然占掉 top-k 名额。
2. **相关但排不上**：用户换了一种说法问起约定，内容语义对得上，importance 一般，就被挤掉。

第一篇「后续工作」里写过检索升级的三层：BM25、向量召回、混合重排。这次把这三层一次落地，并把本地 Embedding 定成可选能力——不装、不开、挂了，巩固链路照常跑，召回退回旧行为。

## 这次做了什么

目标可以压成一句话：**query 进来时，按相关度挑记忆；没有 query 或 Embedding 不可用时，行为与 M4 一致。**

具体改动：

1. **Embedding 客户端**：走 OpenAI 兼容的 `POST /v1/embeddings`，对接本机 BGE（默认 `BAAI/bge-small-zh-v1.5`）。Query 侧按 BGE-zh 惯例加检索指令前缀，document 侧不加。
2. **派生索引**：`store/embeddings.npz` 存向量；`store/bm25.json` 存词项统计。两者都从 `index.json` 派生，和 `memory.md` 同级。
3. **混合召回**：过滤 → 向量 top-N + BM25 top-N → 合并 → 加权重排 → 注入。
4. **同步时机**：pipeline 写完 / 渲染完后增量同步索引；也提供全量 `rebuild-index`。同步失败只打日志，不阻断巩固。

巩固侧去重仍用 Jaccard，本篇只动召回，两者解耦。

## 解决了什么问题

| 问题 | 做法 |
| --- | --- |
| 只按重要性排序，和当前问题脱节 | query embedding + 余弦近邻 |
| 专有名词、编号、术语用词一变就丢 | BM25 精确通道 |
| 语义近但过时的旧记忆压过新约定 | 近因衰减进入重排 |
| 引入向量后担心真相源分裂 | `index.json` 唯一真相源；向量/BM25 可重建 |
| Embedding 成为硬依赖 | `mode=off` / 通道失败 → importance 回退 |

一句话：巩固侧继续「写得克制、可审计」；召回侧补上「按当前问题挑」。

## 流程

召回路径如图所示：query 同时走向量与 BM25；`index.json` 先做 status / type / importance 过滤；两路候选合并后加权重排，再交给 Injector。

写入侧仍是原来的巩固 pipeline。多出来的一步是 run 结束后的索引同步：

![index.json 真相源与派生索引同步](../../assets/dreaming-memory-index-sync.png)

配置上 Embedding 有三种模式：`off`（关闭语义通道）、`local`（本机 BGE 服务）、`remote`（任意 OpenAI 兼容端点）。`enabled` 由 mode 推导：`off` 即关闭。

## 算法

### 1. 向量召回：BGE + 余弦相似度

BGE（BAAI General Embedding）把短文本映射到固定维稠密向量。本机用 `bge-small-zh-v1.5`，对 Mac 一类机器更友好。服务暴露标准 embeddings 接口；客户端对 query 加前缀：

```text
为这个句子生成表示以用于检索：{query}
```

document（记忆 `content`）不加前缀。入库前对向量做 L2 归一化，检索时用点积，等价于余弦相似度，取 `vector_top_n`（默认 20）。

### 2. BM25：词项统计通道

BM25 是经典的概率检索打分。我们对中英文做简易分词（英文/数字整词，中文按字），在 active 记忆上维护 df / tf / 平均文档长度，查询时按 Okapi BM25 打分，取 `bm25_top_n`。

它不需要神经网络，擅长命中 `PROJ-8842`、`API_KEY_ROTATE_POLICY_V3` 这类实体与编号——向量模型有时反而会「平滑掉」精确匹配。

### 3. 混合重排

两路召回合并去重后，用可配置权重打最终分：

![混合重排：语义 · BM25 · importance · 近因](../../assets/dreaming-memory-rerank.png)

\[
score = w_{sem}\hat{s}_{sem} + w_{bm25}\hat{s}_{bm25} + w_{imp}\cdot importance + w_{rec}\cdot recency
\]

- \(\hat{s}_{sem}\)、\(\hat{s}_{bm25}\) 各自在本轮候选里 min-max 到 \([0,1]\)，避免量纲打架。
- 某一通道缺失（比如 Embedding 挂了、只有 BM25）时，该通道权重置 0，其余权重重新归一。
- `recency`：按 `updated_at` 做指数衰减，半衰期默认 30 天：

\[
recency = \exp\!\left(-\frac{\ln 2 \cdot age\_days}{half\_life\_days}\right)
\]

默认权重大致是语义 0.45、BM25 0.25、importance 0.20、近因 0.10。这是 Generative Agents 里「相关性 × 重要性 × 近因」思路的可配置版本：把相关性拆成语义与关键词两路。

两路都空时，直接退回 importance 排序——和升级前行为对齐，方便回归测试。

### 4. 注入时带什么

Injector 仍然只注入 top-k，不会全库塞进 prompt。每条带上 `type`、`importance`，以及重排后的 `score`。记忆本身是短 content，不是长文档切块，所以没有再做 Contextual Retrieval 式的 chunk 扩写；type 与来源字段用来保留一点定位信息。

## 和「向量库当记忆系统」的边界

第一篇特意写过：不要把向量数据库当成记忆系统。这次引入 Embedding，边界仍然清楚：

- **真相源**是结构化、可 git 的 `index.json`，不是向量文件。
- 向量索引坏了可以删掉重建；删掉 `index.json` 才是丢记忆。
- Embedding 可选。巩固、脱敏、冲突、审计都不依赖它。
- 召回结果进入 prompt 前已经过 type / status / importance 过滤，不是裸 ANN。

向量在这里只是检索通道，不是记忆本体。

## 小结

升级前后的召回可以对照成：

| | 升级前 | 升级后 |
| --- | --- | --- |
| 排序依据 | importance | 语义 + BM25 + importance + 近因 |
| 是否需要 query | 否 | hybrid 需要；无 query 则回退 |
| 额外依赖 | 无 | 可选本地/远程 Embedding |
| 持久化 | 仅 index.json + memory.md | 另加可重建的 embeddings.npz / bm25.json |

巩固侧（怎么写记忆）前两篇已经写完；本篇补的是召回侧（怎么按当前问题取记忆）。两边合在一起，才比较接近第一篇说的那句话：记忆系统的质量，取决于写得是否克制、原文是否可查、错误能否软修正、**检索能否命中**。

## 参考资料

- [dsh-dreaming-memory：给 Agent 装上离线长期记忆的 Harness 插件(1)](../dreaming-memory/)
- [dsh-dreaming-memory：给后台记忆整理加上中断、费用熔断与审计日志(2)](../dreaming-memory-safety/)
- [Agent 记忆架构](../agent-memory-architecture/)
- [Anthropic《Introducing Contextual Retrieval》](https://www.anthropic.com/news/contextual-retrieval)
- [BGE · FlagEmbedding](https://github.com/FlagOpen/FlagEmbedding)
- [Okapi BM25](https://en.wikipedia.org/wiki/Okapi_BM25)
