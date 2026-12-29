---
title: JuiceFS 内部实现与读写原理
date: 2026-12-28
category: tech
topic: ai-storage
summary: 从客户端收到 FUSE 请求讲起，梳理 JuiceFS 的 Chunk / Slice / Block 拆分、TiKV 元数据与 SeaweedFS 数据对象的映射、读写流程、随机写与 Compaction 以及关键性能参数
hidesummary: true
---

# JuiceFS 内部实现与读写原理

> 从客户端收到 FUSE 请求讲起，梳理 JuiceFS 的 Chunk / Slice / Block 拆分、TiKV 元数据与 SeaweedFS 数据对象的映射、读写流程、随机写与 Compaction 以及关键性能参数。

## 一、整体架构

JuiceFS 的核心设计是**元数据与文件数据分离存储，由客户端负责组织和协调两者**。下面以 TiKV 作为元数据引擎、SeaweedFS 通过 S3 接口提供对象存储为例，暂不考虑额外的 Alluxio 缓存层。

![JuiceFS 整体架构](../../assets/juicefs-io-architecture.png)

| 组件 | 职责 |
|---|---|
| 业务 Pod | 发起标准 POSIX 文件操作 |
| Linux VFS | 提供统一的文件系统接口 |
| FUSE | 将内核文件系统请求转发给用户态进程 |
| JuiceFS Client | 实现文件系统逻辑、数据拆分、缓存、读写调度 |
| TiKV | 保存目录结构、文件属性、数据索引等元数据 |
| SeaweedFS | 保存实际文件内容拆分后的数据对象 |

JuiceFS Client 基于 `go-fuse` 实现 low-level FUSE 接口，直接使用 inode 操作文件，减少路径与 inode 之间的重复转换。

这里需要特别注意：**TiKV 和 SeaweedFS 是由 JuiceFS Client 分别访问的两个独立后端。文件内容不需要经过 TiKV 转发。**

## 二、JuiceFS 如何拆分文件

这是理解 JuiceFS 的关键。JuiceFS 将文件划分为三个层级。

| 层级 | 大小 | 性质 | 作用 |
|---|---|---|---|
| File | 可变 | 逻辑文件 | 应用看到的完整文件 |
| Chunk | 64 MiB | 逻辑单元 | 根据文件偏移量快速定位 |
| Slice | 可变 | 逻辑写入单元 | 管理一次或多次连续写入的数据 |
| Block | 默认最大 4 MiB | 实际存储单元 | 作为对象上传到对象存储 |

一个 Chunk 可以包含多个 Slice，一个 Slice 可以包含多个 Block。

![File、Chunk、Slice、Block](../../assets/juicefs-io-split.png)

### 2.1 Chunk：负责定位

Chunk 按照文件偏移量，以固定的 64 MiB 进行逻辑划分。例如，一个 256 MiB 的文件会划分为四个 Chunk。

| Chunk | 文件偏移范围 |
|---|---|
| Chunk 0 | 0～64 MiB |
| Chunk 1 | 64～128 MiB |
| Chunk 2 | 128～192 MiB |
| Chunk 3 | 192～256 MiB |

当应用读取文件偏移量为 150 MiB 的数据时，客户端可以直接计算：

```text
Chunk Index = 150 / 64 = 2（向下取整）

Chunk Offset = 150 % 64 = 22 MiB
```

因此，直接查找 Chunk 2 内偏移 22 MiB 的数据即可。Chunk 的主要作用是**缩小元数据查找范围**。

### 2.2 Slice：负责管理写入

Slice 是 JuiceFS 最值得理解的设计，它具有以下特点：

- 大小不固定。
- 一个 Chunk 可以包含多个 Slice。
- 连续写入可以合并到已有的缓冲中。
- 不连续写入可能创建新的 Slice。
- 不同 Slice 可以存在逻辑范围重叠。
- 重叠部分以后提交的 Slice 为准。

Slice 的存在使 JuiceFS 能够在底层对象不可变的情况下，支持文件的随机修改。

### 2.3 Block：负责实际存储

Block 是 JuiceFS 上传到对象存储的基本单位，默认最大为 4 MiB，不足 4 MiB 时按照实际大小存储。例如，一个 10 MiB 的 Slice 会被拆分为三个 Block，最终形成三个独立的对象。

| Block | 大小 |
|---|---:|
| Block 0 | 4 MiB |
| Block 1 | 4 MiB |
| Block 2 | 2 MiB |

**Chunk 负责定位，Slice 负责描述写入，Block 负责存储数据。**

## 三、元数据到底存储了什么

假设业务 Pod 中存在一个 128 MiB 的文件 `/data/train/model.bin`，那么 TiKV 和 SeaweedFS 分别保存什么？

### 3.1 TiKV 保存文件的组织关系

JuiceFS 使用 inode 作为文件的内部标识，其中最核心的三种元数据结构是：

| 结构 | 映射关系 | 用途 |
|---|---|---|
| Edge | 父 inode + 文件名 → 子 inode、类型 | 维护目录树 |
| Node | inode → Attr | 保存文件属性 |
| Chunk | inode + Chunk Index → Slice List | 保存文件数据索引 |

例如，以下使用假设的 inode 编号进行说明。

**Edge 表示目录关系**

| 父 inode | 名称 | 子 inode |
|---:|---|---:|
| 1 | data | 10 |
| 10 | train | 20 |
| 20 | model.bin | 30 |

**Node 表示文件属性**

| inode | 类型 | 大小 | 权限 |
|---:|---|---:|---|
| 10 | 目录 | 4096 B | 755 |
| 20 | 目录 | 4096 B | 755 |
| 30 | 普通文件 | 128 MiB | 644 |

**Chunk 表示文件数据分布**

| inode | Chunk Index | Slice List |
|---:|---:|---|
| 30 | 0 | Slice 100 |
| 30 | 1 | Slice 101、Slice 102 |

这里展示的是逻辑映射关系，TiKV 中实际采用编码后的 Key-Value 结构保存。

### 3.2 Slice 内部结构

官方文档给出的 Slice 元数据结构如下。

```go
type Slice struct {
    Pos  uint32
    ID   uint64
    Size uint32
    Off  uint32
    Len  uint32
}
```

| 字段 | 含义 |
|---|---|
| Pos | 数据在 Chunk 中的起始位置 |
| ID | 全局唯一的 Slice ID |
| Size | Slice 原始数据总大小 |
| Off | 有效数据在 Slice 内的起始位置 |
| Len | 当前有效数据长度 |

每条 Slice 元数据编码后占用 24 字节，其中 `Pos` 和 `Off` 是两个容易混淆的概念：

- `Pos` 面向逻辑文件，表示数据应该放在哪里。
- `Off` 面向已有 Slice，表示从该 Slice 的哪里开始取数据。

这两个字段是实现覆盖写的重要基础。

### 3.3 SeaweedFS 保存实际数据

SeaweedFS 中保存的是 Block 对应的数据对象，整体映射关系如下：

![TiKV 与 SeaweedFS 的映射关系](../../assets/juicefs-io-layout.png)

图中的虚线表示逻辑映射，由 JuiceFS Client 负责解析。这也解释了为什么直接进入对象存储，通常看不到原始的文件目录和文件名。

## 四、文件写入流程

以业务 Pod 顺序写入一个 1 GiB 的模型文件为例。

### 4.1 完整写入过程

![完整写入过程](../../assets/juicefs-io-flush.png)

以上展示默认模式下的简化流程，实际运行过程中，客户端也可能在 `close` 之前自动启动上传。

### 4.2 第一步，写入内存缓冲区

应用调用：

```c
write(fd, buf, 1024 * 1024);
```

JuiceFS Client 收到数据后：

1. 根据 offset 计算 Chunk Index。
2. 查找可以继续写入的 Slice。
3. 必要时创建新的 Slice。
4. 将数据写入客户端内存缓冲区。
5. 返回写入结果。

因此，应用感知到的 `write()` 延迟通常非常低。但需要注意：**`write()` 返回成功，并不意味着数据已经上传到 SeaweedFS。**

### 4.3 第二步，触发 Flush

以下情况可能触发数据持久化：

- Slice 达到一定大小。
- Slice 数量过多。
- 数据在缓冲区停留时间过长。
- 应用调用 `fsync()`。
- 应用关闭文件。

### 4.4 第三步，上传 Block

默认模式下，客户端将 Slice 拆分为多个 Block，并发上传到对象存储。当相关 Block 上传成功后，再向元数据引擎提交对应的 Slice 映射。

这一顺序非常重要：**先完成数据对象上传，再提交指向这些对象的文件数据索引。**

### 4.5 写入一个 1 GiB 文件会发生什么

假设采用理想顺序写入，每个 Chunk 形成一个完整 Slice，没有提前 Flush、压缩及加密。

| 层级 | 单位大小 | 数量 |
|---|---:|---:|
| File | 1 GiB | 1 |
| Chunk | 64 MiB | 16 |
| Slice | 64 MiB | 16 |
| Block | 4 MiB | 256 |
| 对象存储 PUT | 4 MiB | 256 次 |
| Slice 元数据提交 | 每个 Slice 一次 | 16 次 |

因此，理想情况下：

```text
Slice 元数据提交次数 : 对象 PUT 次数 ≈ 1 : 16
```

这也是官方性能测试中观察到的比例。实际元数据事务还包括文件创建等其他操作。

## 五、文件读取流程

读取过程与写入过程相对应，客户端需要先确定数据位置，再获取实际内容。

![文件读取流程](../../assets/juicefs-io-read.png)

### 5.1 定位文件数据

假设应用已经打开一个文件，现在需要读取：

```text
文件 inode = 30
Offset = 70 MiB
Length = 1 MiB
```

客户端计算：

```text
Chunk Index = 1
Chunk Offset = 6 MiB
```

接下来：

1. 获取 `(inode=30, index=1)` 对应的 Slice 列表。
2. 判断哪些 Slice 覆盖了 6～7 MiB 的范围。
3. 计算对应的 Block 及 Block 内偏移量。
4. 从缓存或对象存储读取数据。
5. 将数据返回给应用。

JuiceFS 可以读取整个 Block，也可以通过对象存储的 Range GET 仅读取部分数据。

### 5.2 多级缓存

从业务应用到对象存储，主要涉及以下几个缓存位置。

| 缓存层 | 所在位置 | 主要作用 |
|---|---|---|
| Page Cache | Linux 内核内存 | 缓存文件页面 |
| Metadata Cache | JuiceFS Client 内存 | 减少元数据引擎访问 |
| Buffer | JuiceFS Client 内存 | 管理读写缓冲和预读数据 |
| Block Cache | 节点本地磁盘、SSD | 缓存对象存储中的数据块 |

缓存命中时，可以减少对后端存储的访问。

其中，客户端内存中的 Buffer 同时服务于写入和读取两个方向。

**1. 写缓冲（Write Buffer）：攒批合并，异步上传**

- 矛盾点：应用程序通常喜欢频繁地写小数据（比如写几 KB），但底层的对象存储（如 S3、OSS，以及本文中的 SeaweedFS）适合一次传大文件块（JuiceFS 默认以 4 MiB 为一个 Block），且每次请求延迟很高。
- Buffer 的作用：
  - 应用写下来的小数据先放进客户端内存的 Buffer 里，不立刻发给对象存储。
  - 等攒够了一个完整的块（或达到刷盘条件），再合并成一个大块异步上传。
  - 网络慢或上传失败时，Buffer 也能暂存数据，配合重试，避免拖慢应用写入速度。

**2. 读缓冲和预读（Read Buffer & Prefetch）：掩盖网络延迟**

- 矛盾点：从远端对象存储读数据很慢，如果应用读一点、等一点，会非常卡。
- Buffer 的作用：
  - 预读（Prefetch）：当客户端发现应用在顺序读取文件时，会提前猜到应用接下来要读后面的内容，直接从对象存储把一大块数据拉进内存的 Buffer 备着。
  - 读缓冲：应用来读数据时，如果数据已经在 Buffer 里，直接内存命中返回；如果没命中，则缓冲远端的读取流，平滑突发读取。

### 5.3 预读机制

在顺序读取大文件时，客户端可以提前获取后续可能访问的数据，例如：

![顺序预读](../../assets/juicefs-io-readahead.png)

这样应用下一次读取时，数据可能已经位于缓存中。但是对于高度随机的读取，提前下载整个 Block 可能造成读放大以及缓存频繁淘汰。

## 六、随机写如何实现

**这是 JuiceFS 内部设计中最精妙的部分之一**。底层对象存储通常无法直接修改一个对象中间的部分字节，而文件系统必须支持随机覆盖写。JuiceFS 通过新增 Slice 和更新元数据映射来解决这个问题。

### 6.1 初始状态

假设一个文件大小为 12 MiB，已经完成持久化。

| 文件范围 | 所属 Slice | 对应对象 |
|---|---|---|
| 0～4 MiB | Slice 100 | Block 0 |
| 4～8 MiB | Slice 100 | Block 1 |
| 8～12 MiB | Slice 100 | Block 2 |

### 6.2 修改文件中间的 2 MiB

现在应用需要覆盖文件的 4～6 MiB。JuiceFS 可以创建一个新的 Slice 101，将这 2 MiB 数据作为新对象上传，然后追加 Slice 元数据。

![随机覆盖写](../../assets/juicefs-io-overwrite.png)

读取时，客户端根据新旧 Slice 的覆盖关系计算出最终有效范围。

| Pos | Slice ID | Size | Off | Len |
|---:|---:|---:|---:|---:|
| 0 | 100 | 12 | 0 | 4 |
| 4 | 101 | 2 | 0 | 2 |
| 6 | 100 | 12 | 6 | 6 |

以上单位为 MiB，表中展示的是合并后的有效读取视图。原来的三个 Block 仍然存在，本次覆盖写只需要新增一个 2 MiB 的对象。这样便避免了下载旧对象、局部修改、重新上传整个旧对象所产生的额外开销。

### 6.3 随机写带来的问题

如果频繁进行随机覆盖写，就会产生：

- 大量小 Slice。
- 大量小对象。
- 更多元数据更新。
- 更复杂的 Slice 合并计算。
- 更多对象存储访问请求。
- 数据碎片和空间占用增加。

因此，JuiceFS 需要引入 Compaction 机制。

## 七、Compaction 碎片整理

当一个 Chunk 内部的 Slice 过多时，JuiceFS 会在后台尝试合并碎片。

![Compaction 碎片整理](../../assets/juicefs-io-compaction.png)

Compaction 的主要收益是降低后续读取成本。

| 对比项 | 合并前 | 合并后 |
|---|---|---|
| Slice 数量 | 多 | 少 |
| 数据碎片 | 多 | 少 |
| 元数据解析 | 复杂 | 简单 |
| 读取请求数量 | 可能较多 | 通常减少 |
| 后台资源开销 | 较低 | 合并时增加 |

Compaction 本身也会消耗对象存储带宽和计算资源，对于大量随机写场景，还需要关注后台合并产生的额外 IO。

## 八、默认写入模式与 Writeback 模式

JuiceFS 有两种值得区分的写入方式。

### 8.1 默认模式

![默认模式](../../assets/juicefs-io-default.png)

### 8.2 Writeback 回写模式

通过挂载参数 `--writeback` 开启。

![Writeback 回写模式](../../assets/juicefs-io-writeback.png)

| 对比项 | 默认模式 | Writeback 模式 |
|---|---|---|
| Write 返回 | 通常写入内存后 | 通常写入内存后 |
| Flush 数据要求 | 完成远端上传 | 可以先写入本地缓存 |
| 对象存储上传 | Flush 完成前 | 可后台异步执行 |
| Flush 延迟 | 相对较高 | 相对较低 |
| 对本地磁盘依赖 | 较低 | 高 |
| 节点故障风险 | 相对较低 | 未上传数据存在丢失风险 |
| 跨节点读取 | 数据提交时已上传 | 可能暂时无法读取新对象 |

回写模式通过放宽数据上传的完成时机来换取写入性能。对于 Kubernetes 环境，尤其要注意节点故障、缓存目录生命周期以及未上传数据的可靠性。

## 九、为什么不同 IO 模式的性能差异很大

| IO 场景 | 性能特点 | 主要原因 |
|---|---|---|
| 大文件顺序写 | 较好 | Slice 连续、Block 较满、适合并发上传 |
| 大文件顺序读 | 较好 | 预读有效、吞吐量高 |
| 大文件随机写 | 相对较差 | Slice 碎片、元数据更新、Compaction |
| 大文件随机读 | 取决于访问分布 | 可能产生读放大 |
| 大量小文件写 | 容易遇到瓶颈 | Create、Write 和对象 PUT 次数多 |
| 大量小文件读 | 依赖缓存 | 元数据查询和对象请求开销突出 |
| 重复读取热点数据 | 较好 | 本地缓存命中率高 |

例如，假设需要写入相同的 1 GiB 数据。

| 指标 | 一个 1 GiB 文件 | 8192 个 128 KiB 文件 |
|---|---:|---:|
| 文件数量 | 1 | 8192 |
| 数据总量 | 1 GiB | 1 GiB |
| 理想对象 PUT 次数 | 256 | 8192 |
| 文件创建次数 | 1 | 8192 |
| 理想 Slice 提交次数 | 16 | 8192 |

相同的数据量，小文件场景的对象 PUT 次数可以达到大文件场景的 **32 倍**。这也是 AI 数据集包含海量小图片、小文本文件时，存储系统容易遇到性能瓶颈的原因之一。

## 十、核心性能参数

以下默认值引用自 JuiceFS 官方文档，实际部署需要结合 JuiceFS 版本确认。

| 参数 | 文档默认值 | 作用 |
|---|---:|---|
| `--buffer-size` | 300 MiB | 客户端读写内存缓冲区 |
| `--max-uploads` | 20 | 对象存储并发上传数量 |
| `--prefetch` | — | 控制数据预取并发度 |
| `--cache-size` | — | 控制本地磁盘缓存容量 |
| `--writeback` | 关闭 | 开启客户端异步回写 |

### 10.1 为什么 Buffer 不足会导致写入阻塞？

假设：

- 应用写入速度为 1 GiB/s。
- 对象存储上传速度为 500 MiB/s。
- 客户端持续接收写请求。

那么未完成上传的数据就会不断积压。当 Buffer 使用量达到一定阈值后，JuiceFS 会主动降低写入速度，甚至暂停写入，等待缓冲区释放。

增加 Buffer 可以吸收短时间的突发写入，但持续写入的吞吐量最终仍然受后端上传能力限制。

## 十一、结合 Kubernetes 理解完整链路

将之前讨论的 CSI、PV、PVC、FUSE 与这次的内部实现串联起来，可以划分为三个阶段。

![Kubernetes 存储供给、挂载与读写](../../assets/juicefs-io-kubernetes.png)

其中第二阶段的 Mount Pod 内 JuiceFS Client，与第三阶段处理 IO 的 JuiceFS Client 是同一个挂载进程。

| 阶段 | 核心组件 | 解决的问题 |
|---|---|---|
| 存储供给 | PV、PVC、CSI Controller | 应用使用哪块存储 |
| 存储挂载 | Kubelet、CSI Node、Mount Pod | 应用如何访问存储 |
| 文件读写 | FUSE、JuiceFS Client | 文件操作如何实现 |
| 元数据管理 | TiKV | 文件在哪里、如何组织 |
| 数据持久化 | SeaweedFS | 文件内容如何保存 |

挂载完成后，正常的文件数据读写不需要经过 CSI Controller 或 Kubelet 转发。

## 十二、总结

如果只记住这两篇文章中最重要的内容，我认为是以下六点：

1. **元数据与数据分离。** TiKV 管理文件关系和数据索引，SeaweedFS 保存实际数据。
2. **JuiceFS Client 是核心。** 文件拆分、缓存管理、读写调度和数据重组均由客户端完成。
3. **Chunk、Slice、Block 各司其职。** Chunk 定位，Slice 描述写入，Block 实际存储。
4. **写入采用缓冲机制。** Write 返回与远端持久化完成是两个不同的时间点。
5. **随机覆盖写通过新增数据和修改映射实现。** 读取时合并有效范围，后台通过 Compaction 整理碎片。
6. **性能取决于 IO 模式。** 顺序读写、随机读写、海量小文件对元数据引擎、缓存和对象存储的要求各不相同。

用一句话概括 JuiceFS 的内部实现：

> **JuiceFS 通过元数据引擎维护文件系统语义，通过对象存储承载不可变数据块，再由客户端将两者组织成应用可以直接读写的 POSIX 文件系统。**

## 参考资料

- [JuiceFS 社区版 · 内部实现](https://juicefs.com/docs/zh/community/internals/)
- [JuiceFS 社区版 · 读写请求处理流程](https://juicefs.com/docs/zh/community/internals/io_processing/)
