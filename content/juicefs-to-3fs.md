---
title: 从 JuiceFS 到 3FS：大模型训练为什么需要新的存储架构？
date: 2027-01-01
category: tech
topic: deepseek-3fs
summary: 从训练样本如何进入 GPU 讲起，说明随机读取、GPU 等待和缓存边界，再对照 JuiceFS 与 Alluxio 的路径，介绍 3FS 的架构思路以及 NVMe、PCIe、DMA、RDMA 为什么会出现
hidesummary: true
---

# 从 JuiceFS 到 3FS：大模型训练为什么需要新的存储架构？

在之前的文章中，我们从 Kubernetes 的存储挂载开始，逐步了解了 FUSE、CSI、Alluxio、JuiceFS，以及底层的 TiKV 和 SeaweedFS。

我们已经知道，当一个业务 Pod 读取文件时，JuiceFS 如何查询元数据，找到对应的数据对象，并将数据返回给应用程序。

但是，当业务 Pod 中运行的是一个大模型训练任务时，情况又会发生什么变化？

假设一台服务器拥有 8 张 GPU，整个集群拥有上千张 GPU，它们同时从存储系统中读取训练数据。

- GPU 需要多快的数据读取速度？
- 存储系统能否持续提供这么多数据？
- 如果增加缓存，能否解决所有性能问题？
- 为什么 DeepSeek 还要自己开发一套分布式文件系统？

带着这些问题，我们从大模型训练的过程开始。

## 1. 大模型训练的数据从哪里来？

假设我们现在需要训练一个中文大语言模型。

首先，需要准备大量的训练数据，例如：

- 维基百科
- 新闻文章
- 技术文档
- 书籍
- 开源代码
- 网页内容

这些原始数据通常需要经过清洗、去重、分词等预处理，才能用于模型训练。

例如，有这样一句话：

> 上海申花是一支足球俱乐部。

经过分词器（Tokenizer）处理后，可能会被拆分为多个 Token。

为了方便理解，假设分词结果如下。

| Token | Token ID（示意） |
|---|---:|
| 上海 | 1024 |
| 申花 | 8562 |
| 是 | 32 |
| 一支 | 156 |
| 足球 | 2684 |
| 俱乐部 | 9865 |
| 。 | 12 |

最终，这句话就可以转换成一组数字。

```python
[1024, 8562, 32, 156, 2684, 9865, 12]
```

大量这样的数字序列经过组织后，可以保存到训练数据文件中。

```mermaid
flowchart TB
    A["原始数据<br/>网页、书籍、代码、新闻"]
    B["数据清洗与去重"]
    C["Tokenizer 分词"]
    D["Token ID 数字序列"]
    E["训练样本组织与索引构建"]
    F["分布式文件系统"]

    A --> B --> C --> D --> E --> F
    F --> G["train-00.bin"]
    F --> H["train-01.bin"]
    F --> I["train-02.bin"]

    style A fill:#EDF5FF,stroke:#9CBADF
    style B fill:#EDF5FF,stroke:#9CBADF
    style C fill:#EDF5FF,stroke:#9CBADF
    style D fill:#EDF5FF,stroke:#9CBADF
    style E fill:#FFF3E7,stroke:#CEAB87
    style F fill:#E7F6F0,stroke:#91BEAC
    style G fill:#E7F6F0,stroke:#91BEAC
    style H fill:#E7F6F0,stroke:#91BEAC
    style I fill:#E7F6F0,stroke:#91BEAC
```

这里的分布式文件系统，可以是 JuiceFS，也可以是 3FS。

### 1.1 训练样本如何保存？

假设目前有 100 万条训练样本。

我们可以将每条样本保存为一个独立文件，也可以将大量样本合并到若干个大文件中，再通过索引记录每条样本的位置。

后者能够减少大量小文件带来的元数据操作。

例如，建立这样一份索引。

| 样本编号 | 所属文件 | 文件偏移量 | 数据长度 |
|---|---|---:|---:|
| 17 | train-00.bin | 2 MiB | 16 KiB |
| 36 | train-00.bin | 5 MiB | 16 KiB |
| 8002 | train-09.bin | 96 MiB | 16 KiB |
| 9527 | train-12.bin | 128 MiB | 16 KiB |

如果训练程序需要读取第 8002 条样本，就可以执行类似下面的操作。

```python
with open("train-09.bin", "rb") as f:
    f.seek(96 * 1024 * 1024)
    data = f.read(16 * 1024)
```

程序直接跳到文件的指定位置，读取 16 KiB 数据。

这里有一个非常重要的知识点。

**训练数据的索引与文件系统的元数据是两个不同层次的概念。**

```mermaid
flowchart TB
    A["训练程序<br/>我要读取第 8002 条样本"]
    B["训练数据索引"]
    C["train-09.bin<br/>偏移量 96 MiB，长度 16 KiB"]
    D["JuiceFS 文件系统"]
    E["TiKV<br/>查询 Chunk、Slice、Block 映射"]
    F["SeaweedFS<br/>读取实际数据对象"]

    A --> B --> C --> D
    D -->|"查询元数据"| E
    D -->|"读取数据"| F

    style A fill:#EDF5FF,stroke:#9CBADF
    style B fill:#EDF5FF,stroke:#9CBADF
    style C fill:#FFF3E7,stroke:#CEAB87
    style D fill:#E7F6F0,stroke:#91BEAC
    style E fill:#E7F6F0,stroke:#91BEAC
    style F fill:#E7F6F0,stroke:#91BEAC
```

训练程序负责找到样本对应的文件和偏移量。

JuiceFS 负责找到这个文件范围对应的实际数据。

JuiceFS 无需理解 Token、训练样本或者大模型的概念。

## 2. GPU 是如何获取训练数据的？

我们经常听到 GPU 训练大模型，那么 GPU 会自己去访问 JuiceFS 吗？

在常见的训练架构中，读取文件、处理样本的工作主要由运行在 CPU 上的程序完成。

GPU 主要负责模型计算。

一台典型的 AI 训练服务器可以简化为以下结构。

```mermaid
flowchart TB
    subgraph S["分布式存储系统"]
        FS["JuiceFS / 3FS"]
        DATA["训练数据文件"]
        FS --- DATA
    end

    subgraph HOST["AI 计算服务器"]
        subgraph CPU["CPU 与主机内存"]
            C["文件系统客户端"]
            D["DataLoader"]
            P["数据处理与组批"]
            M["内存 RAM<br/>准备好的训练数据"]
            C --> D --> P --> M
        end

        subgraph GPU["GPU"]
            V["显存 VRAM"]
            G["模型计算"]
            V --> G
        end

        M -->|"数据传输"| V
    end

    FS -->|"网络读取"| C

    style S fill:#E7F6F0,stroke:#91BEAC
    style HOST fill:#F7FAFE,stroke:#AABFD6
    style CPU fill:#EDF5FF,stroke:#9CBADF
    style GPU fill:#FFF3E7,stroke:#CEAB87
```

![从共享存储到 GPU 的批次加载过程](../../assets/juicefs-to-3fs-chapter-02.png)

一次典型的训练数据读取过程如下。

1. CPU 上的训练程序决定需要哪些样本。
2. DataLoader 通过文件系统读取这些样本。
3. 数据进入计算服务器的主机内存。
4. CPU 对数据进行必要的处理、整理和组批。
5. 将训练数据传输到 GPU 显存。
6. GPU 开始进行模型计算。

这里需要区分两个概念。

| 对比项 | 主机内存 | GPU 显存 |
|---|---|---|
| 英文 | RAM | VRAM |
| 主要使用者 | CPU | GPU |
| 主要用途 | 程序运行、数据处理、缓存 | 模型参数、训练数据、计算结果 |
| 常见技术 | DDR4、DDR5 | HBM 等 |

在这一阶段，我们先采用这种经典的数据路径理解训练过程。后续还会学习能够缩短部分数据传输路径的技术。

## 3. 什么是 Dataset、DataLoader、Batch 和 Epoch？

在了解存储系统之前，有必要先理解训练程序是如何消费数据的。

假设我们有一个包含 100 万条样本的数据集。

### 3.1 Dataset

Dataset 即数据集。

它主要负责回答两个问题：

- 总共有多少条训练样本？
- 给定一个样本编号，如何获取这条样本？

可以简单理解为下面这样的接口。

```python
dataset[0]
dataset[100]
dataset[8002]
```

当访问 `dataset[8002]` 时，底层就可能执行第一章所介绍的索引查询和文件读取操作。

### 3.2 DataLoader

DataLoader 即数据加载器。

它负责组织数据的读取、并行处理和组批，并持续向训练程序提供数据。

例如，使用 PyTorch：

```python
loader = DataLoader(
    dataset,
    batch_size=32,
    shuffle=True,
    num_workers=4
)
```

| 参数 | 含义 |
|---|---|
| dataset | 需要读取的数据集 |
| batch_size=32 | 每批读取 32 条样本 |
| shuffle=True | 打乱样本顺序 |
| num_workers=4 | 使用 4 个加载工作进程 |

PyTorch 还可以通过多进程加载和预取等机制，提前准备后续批次。[PyTorch · Dataset、Sampler 与 DataLoader](https://docs.pytorch.org/docs/stable/data.html)

### 3.3 Batch

Batch 即批次。

通常训练程序会一次取出多条样本，组成一个批次交给 GPU。

假设有 12 条样本，Batch Size 为 4。

| Batch | 包含的样本 |
|---|---|
| Batch 1 | 1、2、3、4 |
| Batch 2 | 5、6、7、8 |
| Batch 3 | 9、10、11、12 |

GPU 每次处理一个批次。

### 3.4 Epoch

Epoch 即训练轮次。

在完整遍历数据集的训练方式下，将所有训练样本遍历一遍，称为一个 Epoch。

假设：

- Dataset 包含 100 万条样本。
- Batch Size 为 100。
- 训练 3 个 Epoch。

那么每个 Epoch 需要读取 10000 个 Batch，整个训练过程需要读取 30000 个 Batch。

暂时忽略分布式切分和梯度累积等细节。

```mermaid
flowchart TB
    A["Dataset<br/>100 万条训练样本"]
    B["Sampler<br/>决定样本读取顺序"]
    C["DataLoader<br/>并行加载与组批"]

    A --> B --> C

    C --> D["Batch 1<br/>100 条"]
    C --> E["Batch 2<br/>100 条"]
    C --> F["Batch 10000<br/>100 条"]

    D --> G["GPU 训练"]
    E --> G
    F --> G

    G --> H["完成一个 Epoch"]

    style A fill:#EDF5FF,stroke:#9CBADF
    style B fill:#EDF5FF,stroke:#9CBADF
    style C fill:#EDF5FF,stroke:#9CBADF
    style G fill:#FFF3E7,stroke:#CEAB87
    style H fill:#E7F6F0,stroke:#91BEAC
```

## 4. 为什么大模型训练会产生大量随机读取？

这一点非常重要，也是理解 3FS 设计思路的关键。

假设我们的训练数据按照来源顺序存放。

| 样本编号 | 数据内容 |
|---|---|
| 1～10000 | 新闻文章 |
| 10001～20000 | 计算机技术文章 |
| 20001～30000 | 开源代码 |
| 30001～40000 | 医学文献 |
| 40001～50000 | 历史书籍 |

如果训练程序严格按照文件顺序读取，那么模型可能会连续看到大量同一类型的数据。

为了让不同来源的样本得到更充分的混合，训练程序通常会打乱样本的读取顺序。

这个过程称为 **Shuffle**。

### 4.1 顺序读取与随机读取

假设一个文件中保存了 12 条训练样本。

顺序读取时：

| 批次 | 样本编号 |
|---|---|
| Batch 1 | 1 → 2 → 3 → 4 |
| Batch 2 | 5 → 6 → 7 → 8 |
| Batch 3 | 9 → 10 → 11 → 12 |

打乱顺序后：

| 批次 | 样本编号 |
|---|---|
| Batch 1 | 9 → 2 → 7 → 12 |
| Batch 2 | 5 → 10 → 3 → 8 |
| Batch 3 | 1 → 6 → 11 → 4 |

从文件系统的视角来看，读取位置发生了很大的变化。

训练程序可能刚读取完一个文件开头的数据，下一次又需要读取文件末尾的数据，随后再跳转到另外一个文件。

这就形成了大量随机 I/O。

### 4.2 为什么随机读取会给存储带来压力？

假设需要读取 1 GiB 数据。

| 读取方式 | 单次读取大小 | 请求次数 |
|---|---:|---:|
| 大块顺序读取 | 4 MiB | 256 |
| 小块随机读取 | 16 KiB | 65536 |
| 小块随机读取 | 4 KiB | 262144 |

即使读取的总数据量完全相同，存储系统需要处理的请求数量也可能相差上千倍。

这就涉及你之前学习 `juicefs stats` 时已经接触过的两个指标。

- **带宽（Throughput）**：每秒能够传输多少数据。
- **IOPS**：每秒能够处理多少次 I/O 操作。

需要注意，随机读取与小块读取是两个独立的维度。上表通过组合不同的读取方式，展示实际业务中可能出现的请求数量差异。

训练框架也可以通过打乱文件顺序、内存缓冲区混洗等方式减少物理随机读取。

下面用一组 12 条样本的图，对照随机读取、按文件连续读取，以及在主机内存里混洗。

![上方显示样本在各文件中的位置，下方显示五次读取的先后顺序](../../assets/juicefs-to-3fs-shuffle-01.png)

![按 02、00、01 的顺序访问文件，每个文件内部连续读取四条样本](../../assets/juicefs-to-3fs-shuffle-02.png)

![前两个文件填满八个缓冲位置，第三个文件等待空位](../../assets/juicefs-to-3fs-shuffle-03.png)

![抽出 11、2、9、4 组成第一批，剩余 10、12、1、3 留在内存](../../assets/juicefs-to-3fs-shuffle-04.png)

![从左到右对照文件读取顺序、主机内存混洗过程和 GPU 收到的三个批次](../../assets/juicefs-to-3fs-shuffle-05.png)

3FS 希望解决的一个重要问题，就是让训练程序直接随机访问大量样本时，仍然能够获得较高的吞吐能力。[DeepSeek · 3FS 项目介绍及生产负载](https://github.com/deepseek-ai/3FS)

## 5. 为什么 GPU 会等待存储？

假设 GPU 处理一个 Batch 需要 80 毫秒。

DataLoader 准备一个 Batch 需要 60 毫秒。

理想情况下，当 GPU 正在处理 Batch 1 时，DataLoader 已经开始准备 Batch 2。

### 5.1 理想情况

| 时间 | DataLoader | GPU |
|---|---|---|
| 0～60 ms | 准备 Batch 2 | 计算 Batch 1 |
| 60～80 ms | Batch 2 已就绪 | 计算 Batch 1 |
| 80～140 ms | 准备 Batch 3 | 计算 Batch 2 |
| 140～160 ms | Batch 3 已就绪 | 计算 Batch 2 |

GPU 完成当前任务后，下一批数据已经准备好了。

整个训练过程可以持续运行。

### 5.2 存储性能不足

假设由于存储读取性能下降，DataLoader 准备一个 Batch 需要 120 毫秒。

| 时间 | DataLoader | GPU |
|---|---|---|
| 0～80 ms | 准备 Batch 2 | 计算 Batch 1 |
| 80～120 ms | 继续准备 Batch 2 | **等待数据** |
| 120～200 ms | 准备 Batch 3 | 计算 Batch 2 |
| 200～240 ms | 继续准备 Batch 3 | **等待数据** |

每经过 120 毫秒，GPU 就有 40 毫秒处于等待状态。

在这个简化模型中，GPU 用于计算的时间占比只有：

\[
\frac{80}{120}\times100\%=66.7\%
\]

如果此时将 GPU 更换成性能高一倍的型号，计算一个 Batch 只需要 40 毫秒。

但是 DataLoader 仍然需要 120 毫秒。

训练速度几乎没有提升。

**GPU 的计算能力越强，对整个数据供应链路的要求就越高。**

### 5.3 当 GPU 数量增加到 1024 张

我们再做一个假设，每张 GPU 对应一个训练进程。

| 参数 | 假设值 |
|---|---:|
| GPU 数量 | 1024 |
| 每个进程每批需要读取的数据 | 4 MiB |
| 每批计算时间 | 80 ms |
| 单条样本大小 | 16 KiB |

单个进程需要的读取带宽为：

\[
4MiB \div 0.08s=50MiB/s
\]

整个集群需要的读取带宽为：

\[
1024\times50MiB/s=50GiB/s
\]

假设每条样本单独发起一次读取，那么整个集群每秒还需要完成约 328 万次应用层读取请求。

实际的底层磁盘 IOPS 会受到缓存、请求合并和数据拆分的影响。

这还没有考虑：

- 其他训练任务同时运行。
- 多个 GPU 节点之间的同步等待。
- 模型 Checkpoint 写入。
- 数据预处理任务。
- 网络拥塞和存储节点故障。

这就是大规模 AI 训练给存储系统带来的挑战。

## 6. JuiceFS 和 Alluxio 在训练中发挥什么作用？

现在，我们回到之前已经学习过的存储架构。

```mermaid
flowchart TB
    A["AI 训练 Pod"]
    B["DataLoader"]

    A --> B

    subgraph A1["路径一 · Alluxio 缓存加速"]
        C["Alluxio FUSE"]
        D["Alluxio Worker"]
        E["本地 SSD / 内存缓存"]
        C --> D --> E
    end

    subgraph A2["路径二 · JuiceFS 共享文件系统"]
        F["JuiceFS FUSE / SDK"]
        G["TiKV<br/>元数据"]
        F -->|"查询映射"| G
    end

    B --> C
    B --> F

    H["SeaweedFS<br/>底层对象存储"]

    D -->|"缓存未命中，回源"| H
    F -->|"读取数据对象"| H

    style A1 fill:#EDF5FF,stroke:#9CBADF
    style A2 fill:#E7F6F0,stroke:#91BEAC
    style H fill:#FFF3E7,stroke:#CEAB87
```

![Alluxio 缓存和 JuiceFS 共享文件访问路径](../../assets/juicefs-to-3fs-chapter-06.png)

这里沿用之前介绍过的两条独立访问路径。

### 6.1 JuiceFS 的作用

JuiceFS 将底层对象存储组织成一个具有文件系统访问语义的共享存储空间。

训练程序可以直接使用：

```python
open("/jfs/dataset/train.bin", "rb")
```

底层由 JuiceFS 负责：

1. 解析文件路径。
2. 查询 TiKV 中的元数据。
3. 找到对应的数据对象。
4. 从 SeaweedFS 读取数据。
5. 返回给训练程序。

训练程序无需感知对象存储的具体实现。

### 6.2 Alluxio 的作用

假设大量训练任务反复读取同一份数据集。

每次都从底层对象存储读取，可能会产生较大的网络和后端存储压力。

Alluxio 可以将热点数据缓存在 Worker 的内存或者本地 SSD 上。

```mermaid
flowchart TB
    A["训练程序读取数据"]
    B["Alluxio Worker"]
    C{"缓存是否命中？"}
    D["直接从缓存返回"]
    E["访问 SeaweedFS"]
    F["读取并按策略缓存数据"]
    G["返回训练程序"]

    A --> B --> C
    C -->|"命中"| D
    C -->|"未命中"| E
    E --> F
    D --> G
    F --> G

    style B fill:#EDF5FF,stroke:#9CBADF
    style C fill:#FFF3E7,stroke:#CEAB87
    style D fill:#E7F6F0,stroke:#91BEAC
    style E fill:#FFF3E7,stroke:#CEAB87
    style G fill:#E7F6F0,stroke:#91BEAC
```

当缓存命中率足够高时，这种架构能够有效减少对底层存储的访问。

那么，继续增加缓存容量，是不是就可以解决 AI 训练中的所有存储性能问题？

## 7. 哪些情况下缓存的收益会下降？

### 7.1 一个简单的缓存实验

假设有四个数据块。

A、B、C、D。

缓存只能保存两个数据块，采用 LRU 淘汰策略，即优先淘汰最久没有被访问的数据。

训练程序依次读取：

**A → B → C → D → A → B → C → D**

看看会发生什么。

| 读取次数 | 读取数据 | 读取后的缓存 | 是否命中 |
|---:|---|---|---|
| 1 | A | A | ❌ |
| 2 | B | A、B | ❌ |
| 3 | C | B、C | ❌ |
| 4 | D | C、D | ❌ |
| 5 | A | D、A | ❌ |
| 6 | B | A、B | ❌ |
| 7 | C | B、C | ❌ |
| 8 | D | C、D | ❌ |

虽然所有数据都读取了两次，但是缓存命中率为 **0%**。

为什么？

因为当程序再次访问某个数据块时，它已经被淘汰了。

### 7.2 当训练数据达到 PB 级别

假设：

- 训练数据集大小为 1 PB。
- Alluxio 缓存容量为 100 TB。
- 训练程序随机读取整个数据集。
- 大部分样本在一个 Epoch 中只被读取一次。

缓存只能容纳约十分之一的数据集。

当训练程序再次读取某条样本时，这条样本可能早已被淘汰。

此时，大量请求仍然需要访问底层存储。

当然，容量比例并不能直接决定缓存命中率。如果存在多个任务共享热点数据、频繁复用索引文件等情况，缓存依然非常有效。

### 7.3 操作系统的预读也可能失效

Linux 有一种常见的优化机制，称为预读（Read Ahead）。

假设程序正在读取一个文件的第 1 个数据块。

操作系统可能会推测，程序接下来还会读取第 2、3、4 个数据块，于是提前将它们读入内存。

对于顺序读取，这种方式非常有效。

但是训练程序的实际访问顺序可能是：

**1 → 9527 → 36 → 8002 → 128**

提前读取的第 2、3、4 个数据块可能根本不会被使用。

这不仅浪费内存，还可能消耗额外的磁盘和网络带宽。

不过，DataLoader 的预取仍然可能非常有效，因为它掌握了接下来需要读取的样本编号。

这两种预取机制所掌握的信息不同。

---

到这里，实际上已经引出了 3FS 的一个重要设计思路。

> 如果训练数据规模非常大，缓存复用率又比较低，那么能否让每一次访问底层存储本身就足够快？

## 8. DeepSeek 面临什么样的存储挑战？

除了训练样本读取，DeepSeek 还需要处理其他类型的存储负载。

### 8.1 大规模随机读取

大量 GPU 服务器同时读取不同位置的训练样本。

存储系统需要具备：

- 高聚合读取带宽。
- 高并发处理能力。
- 较低的请求延迟。
- 稳定的尾延迟。

尾延迟指的是少数特别慢的请求所经历的时间。

例如，1000 个训练进程中，999 个进程已经完成数据读取，剩下一个进程还在等待。

当训练任务到达同步点时，其他进程也可能需要等待它。

### 8.2 Checkpoint 集中写入

大模型训练可能持续数天甚至数月。

为了避免服务器故障导致训练进度丢失，训练程序需要周期性保存模型参数、优化器状态等信息。

这个过程称为 **Checkpoint**。

```mermaid
flowchart LR
    A["开始训练"] --> B["训练阶段 1"]
    B --> C["保存 Checkpoint"]
    C --> D["训练阶段 2"]
    D --> E["发生故障"]
    E -.->|"恢复训练状态"| C

    style B fill:#EDF5FF,stroke:#9CBADF
    style C fill:#E7F6F0,stroke:#91BEAC
    style D fill:#EDF5FF,stroke:#9CBADF
    style E fill:#FFF3E7,stroke:#CEAB87
```

假设一次 Checkpoint 需要保存 4 TiB 数据，希望在 20 秒内完成。

那么存储系统需要提供：

\[
4096GiB\div20s=204.8GiB/s
\]

这还没有计算多副本等机制带来的额外内部流量。

### 8.3 数据预处理

数据预处理可能涉及大量：

- 文件创建。
- 文件删除。
- 目录遍历。
- 文件重命名。
- 临时文件读写。

这些操作会给元数据系统带来很大的压力。

### 8.4 不同业务对存储的要求

| 业务场景 | 访问特征 | 核心要求 |
|---|---|---|
| 模型训练 | 大量并发随机读取 | 高 IOPS、高带宽 |
| Checkpoint | 周期性集中写入 | 高写入带宽 |
| 数据预处理 | 大量文件操作 | 高元数据处理能力 |
| 模型推理 KVCache | 高频数据加载与卸载 | 低延迟、高带宽 |

这些业务也是 DeepSeek 官方介绍的 3FS 主要应用场景。[DeepSeek · 3FS 项目介绍及生产负载](https://github.com/deepseek-ai/3FS)

## 9. 3FS 的整体解决思路

3FS 全称为 **Fire-Flyer File System**，是 DeepSeek 开源的高性能分布式文件系统。

它采用存算分离架构，将大量存储服务器上的 SSD 组织成一个统一的共享文件系统，通过高速网络向计算服务器提供数据访问能力。

### 9.1 3FS 整体架构

现阶段，我们只关注四个核心组件。

```mermaid
flowchart TB
    subgraph COMPUTE["计算集群 · Compute Cluster"]
        A["AI 训练任务"]
        B["DataLoader"]
        C["3FS Client"]
        A --> B --> C
    end

    subgraph CONTROL["管理与元数据服务"]
        D["Cluster Manager<br/>集群管理与路由"]
        E["Metadata Service<br/>目录与文件布局"]
        F["FoundationDB<br/>持久化元数据"]
        D --> F
        E --> F
    end

    subgraph STORAGE["存储集群 · Storage Cluster"]
        G["Storage Service A"]
        H["Storage Service B"]
        I["Storage Service C"]
        J["NVMe SSD"]
        K["NVMe SSD"]
        L["NVMe SSD"]
        G --> J
        H --> K
        I --> L
    end

    C -->|"获取路由信息"| D
    C -->|"查询文件元数据"| E
    C -->|"RDMA 读写"| G
    C -->|"RDMA 读写"| H
    C -->|"RDMA 读写"| I

    style COMPUTE fill:#EDF5FF,stroke:#9CBADF
    style CONTROL fill:#FFF3E7,stroke:#CEAB87
    style STORAGE fill:#E7F6F0,stroke:#91BEAC
```

该图展示普通文件访问的核心架构，暂时省略纠删码、后台维护以及 KVCache 专用接口。

![3FS 客户端查询路由、获取文件布局并读取样本](../../assets/juicefs-to-3fs-chapter-09.png)

#### Client

运行在计算节点，负责接收应用程序的文件访问请求。

可以先将其理解为类似 JuiceFS 客户端的角色。

#### Cluster Manager

负责管理整个存储集群。

包括：

- 哪些存储节点在线。
- 哪些存储节点发生故障。
- 数据副本如何组织。
- 客户端应该访问哪些存储目标。

#### Metadata Service

负责处理文件和目录相关的操作。

例如：

```bash
mkdir
open
ls
rename
```

其背后使用 FoundationDB 等事务型键值存储保存元数据。

#### Storage Service

运行在存储服务器上。

负责管理本机 SSD、数据块、数据读写以及副本维护。

这也是 3FS 和我们之前学习的 JuiceFS 在架构上的重要区别之一。[DeepSeek · 3FS Design Notes](https://github.com/deepseek-ai/3FS/blob/main/docs/design_notes.md)

### 9.2 JuiceFS 与 3FS 的架构对比

```mermaid
flowchart TB
    subgraph J["JuiceFS 架构"]
        J1["应用程序"]
        J2["JuiceFS Client"]
        J3["TiKV"]
        J4["SeaweedFS"]
        J5["底层存储设备"]

        J1 --> J2
        J2 -->|"元数据"| J3
        J2 -->|"数据对象"| J4
        J4 --> J5
    end

    subgraph F["3FS 架构"]
        F1["应用程序"]
        F2["3FS Client"]
        F3["Metadata Service"]
        F4["FoundationDB"]
        F5["Storage Service"]
        F6["NVMe SSD"]

        F1 --> F2
        F2 -->|"元数据"| F3
        F3 --> F4
        F2 -->|"RDMA"| F5
        F5 --> F6
    end

    style J fill:#EDF5FF,stroke:#9CBADF
    style F fill:#E7F6F0,stroke:#91BEAC
    J5 ~~~ F1
```

| 对比维度 | JuiceFS（当前部署） | 3FS |
|---|---|---|
| 文件系统入口 | FUSE、SDK | FUSE、USRBIO、Native Client |
| 元数据存储 | TiKV | FoundationDB |
| 数据存储 | SeaweedFS | Storage Service 管理 SSD |
| 数据组织 | Chunk、Slice、Block | Chunk、Target、Chain |
| 数据传输 | 对象存储接口 | RDMA 高速数据路径 |
| 数据冗余 | 由底层存储提供 | CRAQ、纠删码等 |
| 客户端缓存 | 多种缓存策略 | 减少对客户端数据缓存的依赖 |
| 设计侧重点 | 共享文件访问与存储解耦 | 大规模 AI 负载与高并发吞吐 |

可以发现，两者都采用了元数据与数据分离的设计。

主要区别在于实际数据由谁管理，以及如何组织数据的读写路径。

### 9.3 3FS 如何获得如此高的带宽？

假设我们有一块 NVMe SSD，顺序读取带宽为 7 GB/s。

如果一台存储服务器拥有 20 块这样的 SSD，理论聚合读取带宽就是：

\[
20\times7=140GB/s
\]

如果拥有 100 台这样的存储服务器：

\[
100\times140GB/s=14TB/s
\]

如果拥有 200 台：

\[
200\times140GB/s=28TB/s
\]

当然，这只是所有磁盘理论带宽的简单相加，实际吞吐还受到网络、PCIe、CPU、内存、请求模式等因素的限制。

3FS 的重要目标，就是尽可能发挥这些设备的聚合性能。

通过合理的数据布局，将不同数据块分散到多个存储节点，让大量计算节点能够并行读取。

```mermaid
flowchart TB
    A["训练任务<br/>并发读取多个数据块"]

    A --> B["Chunk 0"]
    A --> C["Chunk 1"]
    A --> D["Chunk 2"]
    A --> E["Chunk 3"]

    B --> F["存储节点 A"]
    C --> G["存储节点 B"]
    D --> H["存储节点 C"]
    E --> I["存储节点 D"]

    F --> J["SSD"]
    G --> K["SSD"]
    H --> L["SSD"]
    I --> M["SSD"]

    style A fill:#EDF5FF,stroke:#9CBADF
    style F fill:#E7F6F0,stroke:#91BEAC
    style G fill:#E7F6F0,stroke:#91BEAC
    style H fill:#E7F6F0,stroke:#91BEAC
    style I fill:#E7F6F0,stroke:#91BEAC
```

这就涉及后续需要学习的两个核心概念：

- **Striping（条带化）**，将数据分散到多个存储目标，以获得并行访问能力。
- **CRAQ（链式复制与分摊查询）**，在维护副本一致性的同时，让多个副本分担读取压力。

## 10. 从 3FS 架构引出 NVMe、PCIe、DMA 和 RDMA

现在，我们已经知道 3FS 将大量 SSD 组织成分布式存储系统。

但是，还有一个非常基础的问题没有解决。

**存储服务器上的一份数据，究竟是如何进入计算服务器的内存，最终交给 GPU 的？**

我们将视角从整个存储集群缩小到两台服务器。

```mermaid
flowchart TB
    subgraph STORAGE["存储服务器 · Storage Node"]
        direction TB
        S1["3FS Storage Service"]
        S2["NVMe SSD"]
        S3["主机内存 RAM"]
        S4["RDMA 网卡 RNIC"]

        S1 -->|"提交 NVMe 读取命令"| S2
        S2 -->|"PCIe · DMA"| S3
        S3 -->|"PCIe · DMA"| S4
    end

    subgraph NETWORK["高速网络"]
        N["InfiniBand / RoCE"]
    end

    subgraph COMPUTE["计算服务器 · Compute Node"]
        direction TB
        C1["RDMA 网卡 RNIC"]
        C2["主机内存 RAM"]
        C3["DataLoader 数据处理"]
        C4["GPU 显存"]
        C5["GPU 模型计算"]

        C1 -->|"PCIe · DMA"| C2
        C2 --> C3
        C3 -->|"传输训练数据"| C4
        C4 --> C5
    end

    S4 -->|"RDMA 数据传输"| N
    N --> C1

    style STORAGE fill:#E7F6F0,stroke:#91BEAC
    style NETWORK fill:#FFF3E7,stroke:#CEAB87
    style COMPUTE fill:#EDF5FF,stroke:#9CBADF
```

![样本 8002 从 NVMe SSD 经 RDMA 传到计算节点和 GPU](../../assets/juicefs-to-3fs-chapter-10.png)

这张图主要展示数据返回方向，省略了请求控制、完成通知和部分软件缓冲区。

图中出现了四个非常重要的概念。

### 10.1 NVMe

**解决如何高效访问 SSD 的问题。**

NVMe 是一种面向非易失性存储设备的访问协议。

它定义了主机如何向 SSD 提交读取、写入等命令，以及如何获得操作完成的通知。

### 10.2 PCIe

**解决服务器内部高速设备如何连接和通信的问题。**

一台服务器内部通常有很多高速设备：

- GPU。
- NVMe SSD。
- 高速网卡。

这些设备通常通过 PCIe 与主机系统连接。

### 10.3 DMA

**解决设备如何高效地与内存交换数据的问题。**

DMA 全称 Direct Memory Access，直接内存访问。

CPU 可以负责准备并提交任务，由设备直接将大量数据搬运到指定内存区域，减少 CPU 在数据复制上的工作。

### 10.4 RDMA

**解决不同服务器之间如何高效搬运数据的问题。**

RDMA 全称 Remote Direct Memory Access，远程直接内存访问。

通过支持 RDMA 的网卡，可以在两台服务器已授权的内存区域之间传输数据，减少传统网络数据路径中的部分 CPU 和内核开销。[NVIDIA · RDMA 编程手册](https://docs.nvidia.com/rdma-aware-networks-programming-user-manual-1-7.pdf)

### 10.5 四者之间的关系

| 技术 | 所属领域 | 解决的问题 |
|---|---|---|
| NVMe | 存储协议 | 如何访问 SSD |
| PCIe | 硬件互连 | 设备如何与主机连接 |
| DMA | 本机数据传输 | 设备如何直接访问内存 |
| RDMA | 跨机器数据传输 | 如何高效访问远端内存 |

注意，这四个概念并非四个依次经过的硬件设备。

例如，在一次 SSD 读取过程中，SSD 可以按照 NVMe 命令读取数据，通过 PCIe 进行 DMA，将数据写入主机内存。

一次操作中就同时涉及了三个概念。

## 11. 总结

回顾我们之前学习的 JuiceFS，以及本篇初步认识的 3FS，可以发现 AI 存储系统需要解决的问题正在逐渐深入。

| 层次 | 需要解决的问题 | 相关技术 |
|---|---|---|
| 业务层 | 如何持续向 GPU 提供训练数据 | DataLoader |
| 容器层 | 如何将存储挂载到业务 Pod | CSI、PV、PVC |
| 文件系统层 | 如何提供统一的文件访问能力 | FUSE、JuiceFS、3FS |
| 元数据层 | 如何找到文件及其数据块 | TiKV、FoundationDB |
| 缓存层 | 如何加速重复访问 | Alluxio、Page Cache |
| 分布式存储层 | 如何组织大量存储设备 | Striping、CRAQ |
| 网络层 | 如何高效跨服务器传输数据 | RDMA |
| 硬件互连层 | 服务器内部设备如何通信 | PCIe、DMA |
| 物理存储层 | 如何高效读取和保存数据 | NVMe SSD |

JuiceFS、Alluxio 和 3FS 都有各自适合的应用场景。

如果业务存在大量热点数据，缓存命中率很高，现有架构已经能够满足训练任务的需求，那么引入 3FS 未必能够带来足够的收益。

如果面对 PB 级数据集、大规模并发随机读取、低缓存复用率以及昂贵的 GPU 等待成本，那么 3FS 的设计就非常值得研究。

**衡量一套 AI 存储系统的价值，最终还是要看它能否让昂贵的 GPU 持续、高效地工作。**

---

## 下一篇学习内容

### 《一台 AI 服务器的内部架构：CPU、内存、PCIe 与 DMA》

下一篇我们暂时把 Kubernetes、JuiceFS、3FS 和分布式网络全部拿掉。

只保留一台物理服务器。

重点解决以下问题：

1. CPU、内存、硬盘分别承担什么职责？
2. CPU 为什么不能直接在 SSD 上进行计算？
3. 主板上的各个设备是如何连接的？
4. 什么是总线？为什么需要 PCIe？
5. PCIe 4.0、5.0、x4、x16 分别代表什么？
6. 一份数据从 SSD 进入内存，需要 CPU 亲自搬运吗？
7. DMA 是如何工作的？
8. 为什么一台服务器插入多块 GPU、SSD 和网卡后，性能可能无法线性增长？

从这一篇开始，我们将正式进入计算机硬件的世界，为后续学习 NVMe、RDMA 和 3FS 打好基础。

## 参考资料

- [LEIBGO · AI 存储专题](https://leibgo.github.io/tech/ai-storage/)
- [PyTorch · Dataset、Sampler 与 DataLoader](https://docs.pytorch.org/docs/stable/data.html)
- [DeepSeek · 3FS 项目介绍及生产负载](https://github.com/deepseek-ai/3FS)
- [DeepSeek · 3FS Design Notes，main 分支基础架构](https://github.com/deepseek-ai/3FS/blob/main/docs/design_notes.md)
- [SPDK · NVMe 规范与 I/O 路径](https://spdk.io/doc/nvme_spec.html)
- [NVIDIA · RDMA 编程手册](https://docs.nvidia.com/rdma-aware-networks-programming-user-manual-1-7.pdf)
- [延伸阅读 · DeepSeek 3FS 是如何设计和实现的](https://gaocegege.com/Blog/genai/deepseek-3fs)
