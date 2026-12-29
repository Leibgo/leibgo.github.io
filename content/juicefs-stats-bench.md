---
title: 读懂 juicefs stats：用一次基准测试拆解读写性能
date: 2026-12-29
category: tech
topic: ai-storage
summary: 对照一次 juicefs bench -p 4 的实时指标，说明带宽、请求数和延迟怎么读，以及大文件和小文件的表现为什么差这么多
hidesummary: true
---

# 读懂 juicefs stats：用一次基准测试拆解读写性能

> 对照一次 `juicefs bench -p 4` 的实时指标，说明带宽、请求数和延迟怎么读，以及大文件和小文件的表现为什么差这么多。

## 一、常用的 JuiceFS 命令

以下是社区版的常用命令，`META-URL` 是元数据引擎的连接地址。

| 命令 | 作用 |
|---|---|
| `juicefs format META-URL NAME --storage s3 --bucket URL` | 创建文件系统 |
| `juicefs mount META-URL /mnt/jfs -d`、`juicefs umount /mnt/jfs` | 后台挂载、卸载 |
| `juicefs config META-URL` | 查看或修改配置 |
| `juicefs status META-URL` | 查看文件系统状态和客户端会话 |
| `juicefs stats /mnt/jfs -l 1` | 每秒输出一行性能指标 |
| `juicefs profile /mnt/jfs` | 按操作类型统计次数和耗时 |
| `juicefs info PATH`、`juicefs summary PATH` | 查看文件信息和目录占用 |
| `juicefs quota list META-URL` | 查看配额，配合 `set`、`delete` 管理 |
| `juicefs warmup PATH` | 把数据预热到本地缓存 |
| `juicefs rmr PATH` | 快速递归删除目录 |
| `juicefs clone SRC DST` | 只复制元数据，克隆文件或目录 |
| `juicefs sync SRC DST` | 在不同存储之间同步数据 |
| `juicefs fsck META-URL`、`juicefs gc META-URL` | 检查一致性、扫描泄漏对象 |
| `juicefs dump META-URL FILE`、`juicefs load META-URL FILE` | 导出、导入元数据 |
| `juicefs bench /mnt/jfs -p 4` | 测试大文件和小文件的读写 |

## 二、怎么看 juicefs stats

![juicefs bench 期间的 juicefs stats 输出，来源：JuiceFS 官方文档](../../assets/juicefs-bench-stats.png)

运行 `juicefs bench /mnt/jfs -p 4` 的同时执行 `juicefs stats /mnt/jfs -l 1`，得到上图。每一行对应一秒，橙色框标出四个阶段。

| 区域 | 列 | 含义 |
|---|---|---|
| usage | `cpu`、`mem`、`buf` | 客户端的 CPU、内存和读写缓冲区占用。缓冲区默认 300 MiB。`cache` 是内部指标，可以忽略 |
| fuse | `ops`、`read`、`write` | FUSE 请求数和读写带宽 |
| meta | `ops`、`txn`、`retry` | 元数据请求数、写事务数和写事务重试数 |
| blockcache | `read`、`write` | 本地数据缓存的读写带宽 |
| object | `get`、`get_c`、`put`、`put_c`、`del_c` | 对象存储读写带宽和请求次数 |

### 2.1 带宽和流量

流量是传了多少数据，单位是字节；带宽是单位时间传了多少数据，单位是 MiB/s 这类速率。`juicefs stats` 里的 `read`、`write`、`get`、`put` 都是每秒的数据量，所以看到 `631M` 就读作这一秒约 631 MiB/s。官方文档里 blockcache 写作"每秒读写流量"，意思和带宽一样。想知道一段时间总共传了多少，把这几行加起来就行。

### 2.2 get 和 get_c

`get` 是 GET 请求这一秒取回的数据量，`get_c` 是 GET 请求这一秒的次数，`_c` 指 count。`put` 和 `put_c` 同理。

两者相除就是平均每次请求的大小。阶段 2 有一行 `get = 776M`、`get_c = 194`，平均每次约 4 MiB，正好是一个完整的 Block。如果数据量不大而次数很多，说明请求偏小，性能容易被单次请求的固定开销拖住。

### 2.3 lat

`lat` 是 latency，表示左邻那一列请求在这一秒内的平均耗时，单位毫秒。`get_c = 194` 后面的 `62.4`，就是这 194 次 GET 平均每次耗时 62.4 ms。

颜色用来区分快慢：10 ms 以下为绿色，10～100 ms 为黄色，100 ms 以上为红色。它只是平均值，偶发的慢请求会被摊平，排查长尾时还要看监控系统里的 P99。

### 2.4 用请求数和延迟估算并发

\[
\text{平均并发数} \approx \text{每秒请求数} \times \text{平均延迟（秒）}
\]

这是利特尔定律（Little's law）。阶段 1 有一行 `put_c = 163`、`lat = 128`，PUT 并发就是 `163 × 0.128 ≈ 21`。

这里算出的一路并发，是对应那一层的一个尚未返回的请求。PUT 的一路就是一个正在上传的对象。一次用户请求可能拆成多个 FUSE 请求，多个 FUSE 请求又会合成一个 PUT，所以各层的并发数要分开看。这个估算依赖平均值，适合判断通道是否占满，不能代替对峰值排队的观察。

## 三、juicefs bench 做了什么

`-p 4` 表示 4 个线程并发，一共 4 个大文件和 400 个小文件。每个线程依次：

1. 写 1 个 1 GiB 大文件，再读回来。
2. 写 100 个 128 KiB 小文件，读回来，再逐个 `stat`。

最后删除测试目录。每次读取前，bench 会清理内核页缓存。

大文件每次读写 1 MiB，由 bench 的 `--block-size` 决定。这个参数只管测试程序的调用粒度，和 `juicefs format --block-size=4M` 设置的对象存储块大小是两回事。小文件只有 128 KiB，一次就写完。

## 四、阶段 1：大文件写入

写入带宽约 600 MiB/s。其中一行为 FUSE 5055 次/s、631 MiB/s、平均 0.04 ms；PUT 163 次/s、652 MiB/s、平均 128 ms；元数据 `txn` 9 次/s。

```text
应用 write()        1 MiB
内核 FUSE           拆成每个最多 128 KiB
JuiceFS 客户端      在缓冲区里按偏移合并
对象存储 PUT        4 MiB
```

FUSE 单次请求默认最多 128 KiB，`631M / 5055` 正好约 128 KiB。客户端收到后按偏移填进缓冲区，攒满 4 MiB 再上传，所以 `652M / 163 = 4M`。数据进了缓冲区 FUSE 就返回，延迟只有几十微秒。

创建文件时，客户端先在元数据引擎里建立文件记录。一段连续数据（Slice）的 Block 全部上传后，客户端再提交一次元数据，记录数据位置并更新文件大小。顺序写时，每个 64 MiB 的 Chunk 通常是一个 Slice，含 16 个 Block，所以 `txn` 和 `put_c` 接近 1:16。详见[《JuiceFS 内部实现与读写原理》](../../posts/juicefs-io/)。

PUT 并发是 `163 × 0.128 ≈ 21`，接近默认上限 `--max-uploads=20`，上传通道基本占满。要继续提高带宽，可以调大上传并发或降低 PUT 延迟。

## 五、阶段 2：大文件读取

读取带宽约 750 MiB/s，GET 带宽与之接近。完整的 4 MiB 数据块在写入时默认不进本地缓存，第一次读取只能回源，因此 blockcache `read` 为 0。客户端一边读一边把数据写进缓存，blockcache `write` 有几百 MiB/s。

FUSE 延迟约 0.2 ms，而 GET 要 60 ms 左右，差距由顺序预读抹平。这一段 `txn` 为 0，只有每秒 20 次左右的元数据读取。

## 六、阶段 3：小文件写入

去掉前后交接的行，稳定时每秒写入约 13 MiB，CPU 约 20%。以其中一行为例：

| FUSE `ops` / `lat` | 元数据 `txn` | `put_c` / `lat` | blockcache `write` |
|---|---|---|---|
| 674 / 6.06 ms | 224 | 112 / 35.7 ms | 14M |

`14M / 112 = 128 KiB`，每个文件单独成为一个对象。平均每个文件对应 1 次 PUT、2 次元数据写事务（创建文件和提交写入）和约 6 次 FUSE 操作。

缓冲区只合并同一个文件里的连续写入，不同文件的数据不会拼成一个对象。bench 写完就关闭文件，关闭会触发 `flush`，客户端要把数据传完并提交元数据后才返回，保证 `close()` 成功时数据已经存进对象存储。FUSE 平均延迟升到 6 ms 以上，主要是 `flush` 在全部操作里的占比变高了。官方对这次测试的 `profile` 统计里，`write` 平均 45 微秒，`flush` 平均约 19 ms。

PUT 并发是 `112 × 0.0357 ≈ 4`，和 4 个测试线程对得上：每个线程要等当前文件关闭，才会写下一个。这时客户端和上传通道都有余量，吞吐量卡在每个文件的往返耗时上，增加并发通常能提速。

开启 `--writeback` 也能缩短 `flush` 的等待，数据写进本地缓存就返回，代价是节点故障可能丢失未上传的数据。

blockcache `write` 和写入带宽一致。小于一个 Block 的数据上传时，JuiceFS 默认会同时写入本地缓存。

## 七、阶段 4：小文件读取和清理

FUSE 读取 50M，其中 47M 来自本地缓存，400 个小文件在一秒内读完。随后测试目录被删除，元数据先清理掉，对象存储上的数据块由后台慢慢删除，`del_c` 因此持续了十几秒，每秒约 120 次。

`juicefs stats` 只给各层的聚合值。想确认具体是哪个操作慢，可以保存挂载点下的 `.accesslog`，再用 `juicefs profile FILE --interval 0` 汇总。

## 参考资料

- [JuiceFS 社区版 · 命令参考](https://juicefs.com/docs/zh/community/command_reference/)
- [JuiceFS 社区版 · 读写请求处理流程](https://juicefs.com/docs/zh/community/internals/io_processing/)
- [JuiceFS 社区版 · 性能评估指南](https://juicefs.com/docs/zh/community/performance_evaluation_guide/)
- [JuiceFS 社区版 · 问题排查方法](https://juicefs.com/docs/zh/community/fault_diagnosis_and_analysis/)
