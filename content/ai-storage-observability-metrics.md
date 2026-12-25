---
title: 云原生 AI 存储可观测性：从 JuiceFS 到 TiKV、SeaweedFS 与物理机的指标体系
date: 2026-12-21
category: tech
topic: ai-storage
summary: 沿「应用读文件到底层持久存储」的 IO 链路，梳理 JuiceFS、TiKV、SeaweedFS 与物理机四层核心监控指标、PromQL 口径及排障实践
hidesummary: true
---

# 云原生 AI 存储可观测性：从 JuiceFS 到 TiKV、SeaweedFS 与物理机的指标体系

> 沿「应用读文件到底层持久存储」的 IO 链路，梳理 JuiceFS、TiKV、SeaweedFS 与物理机四层核心监控指标、PromQL 口径及排障实践。

## 前言

前两篇文章分别梳理了 [AI 存储的整体链路与分层架构](../../posts/ai-storage-fuse-csi-alluxio/) 和 [Kubernetes 中的 Volume / CSI / kubelet 挂载实现](../../posts/kubernetes-storage-volume-csi/)。系统跑起来之后，还需要解决第三个问题：如何看清每一层的运行状态，并在容量、性能或错误出现异常时快速定位瓶颈。

本文顺着「从业务 Pod 读写文件，到底层持久存储」的 IO 链路，把 JuiceFS、TiKV、SeaweedFS 与物理机四层的核心监控指标、PromQL 口径、工程采集边界及日常排障方法梳理清楚。

## 一、分层视角：为什么不能只看一层指标

在这套架构中，JuiceFS 本身不持有存储介质：它把对象存储（SeaweedFS）当数据盘、把 TiKV 当元数据盘，客户端（mount Pod / S3 Gateway）只是无状态的挂载与协议翻译进程。因此，容量、延迟、错误在每一层都有不同含义。

![JuiceFS 存储链路与分层监控](../../assets/juicefs-storage-observability.png)

| 层级 | 组件 | 核心关注点 | 典型问题 |
|---|---|---|---|
| 客户端层 | JuiceFS mount Pod / S3 Gateway | 卷容量、FUSE 吞吐与延迟、块缓存命中率、会话与备份 | 缓存穿透、单节点 FUSE IO 错误、元数据未自动备份 |
| 元数据层 | TiKV | Store 容量、KV 读写 QPS 与 P99 耗时、磁盘 IO | 目录树操作慢、元数据事务重试升高 |
| 对象存储层 | SeaweedFS S3 | 桶用量与配额、热冷分层占比、Volume 槽位 | 对象读写延迟高、Volume 槽位耗尽 |
| 物理机层 | Node Exporter | 节点 CPU、内存、数据盘挂载点物理容量 | 上层逻辑配额未满但底层物理盘已满 |

如果链路上还挂载了 Alluxio 作为只读缓存加速层，则额外关注其缓存容量使用率、24h 命中率以及预热/释放任务状态，与 JuiceFS 的本地块缓存区分看待。

## 二、JuiceFS 客户端层指标

JuiceFS 客户端默认暴露 Prometheus 指标（常见端口 `9567`）。在多机房、多卷场景下，同名卷在不同机房可能是完全独立的实例（容量、文件数、客户端版本均不同），查询时必须按 `(vol_name, idc_name)` 双标签隔离，避免跨机房混算。

### 1. 容量、文件数与周增速

卷容量与文件数是所有客户端共享的全局值，每个 mount Pod 都会上报同一份数值，聚合时必须使用 `avg()` 而不是 `sum()`。

```promql
# 卷已用空间 / 总空间
avg by (vol_name, idc_name) (juicefs_used_space{vol_name="ai-training", idc_name="zone-a"})
avg by (vol_name, idc_name) (juicefs_total_space{vol_name="ai-training", idc_name="zone-a"})

# 已用文件数 / 文件数上限（inode）
avg by (vol_name, idc_name) (juicefs_used_inodes{vol_name="ai-training", idc_name="zone-a"})
avg by (vol_name, idc_name) (juicefs_total_inodes{vol_name="ai-training", idc_name="zone-a"})

# 7 天前基线（与当前值相减可得近 7 天增速，用于推算剩余可用周期）
avg by (vol_name, idc_name) (juicefs_used_space{vol_name="ai-training", idc_name="zone-a"} offset 7d)
```

### 2. FUSE 读写吞吐、QPS 与延迟

吞吐、操作速率、缓存和错误由各个客户端独立产生，聚合时使用 `sum()`，速率类指标通常取 `5m` 窗口。

```promql
# FUSE 读 / 写吞吐（字节/秒）
sum by (vol_name, idc_name) (rate(juicefs_fuse_read_size_bytes_sum{...}[5m]))
sum by (vol_name, idc_name) (rate(juicefs_fuse_written_size_bytes_sum{...}[5m]))

# FUSE 操作速率（次/秒）
sum by (vol_name, idc_name) (rate(juicefs_fuse_ops_durations_histogram_seconds_count{...}[5m]))

# FUSE 平均延迟（毫秒）
sum by (vol_name, idc_name) (rate(juicefs_fuse_ops_durations_histogram_seconds_sum{...}[5m])) * 1000
  / sum by (vol_name, idc_name) (rate(juicefs_fuse_ops_durations_histogram_seconds_count{...}[5m]))
```

### 3. 元数据事务与对象存储请求

客户端同时暴露调用下游元数据与对象存储的视角指标，用于快速判断慢请求出在 FUSE 本身、TiKV 还是 SeaweedFS。

```promql
# 元数据事务平均延迟（毫秒）与重试率
sum by (vol_name, idc_name) (rate(juicefs_transaction_durations_histogram_seconds_sum{...}[5m])) * 1000
  / sum by (vol_name, idc_name) (rate(juicefs_transaction_durations_histogram_seconds_count{...}[5m]))
sum by (vol_name, idc_name) (rate(juicefs_transaction_restart{...}[5m]))

# 对象存储 GET / PUT 吞吐与错误率
sum by (vol_name, idc_name) (rate(juicefs_object_request_data_bytes{..., method="GET"}[5m]))
sum by (vol_name, idc_name) (rate(juicefs_object_request_data_bytes{..., method="PUT"}[5m]))
sum by (vol_name, idc_name) (rate(juicefs_object_request_errors{...}[5m]))

# 对象存储平均延迟（毫秒）
sum by (vol_name, idc_name) (rate(juicefs_object_request_durations_histogram_seconds_sum{...}[5m])) * 1000
  / sum by (vol_name, idc_name) (rate(juicefs_object_request_durations_histogram_seconds_count{...}[5m]))
```

### 4. 本地块缓存与客户端健康

```promql
# 块缓存字节命中率（1h 窗口，避免短时无流量导致抖动）
sum by (vol_name, idc_name) (rate(juicefs_blockcache_hit_bytes{...}[1h]))
  / (sum by (vol_name, idc_name) (rate(juicefs_blockcache_hit_bytes{...}[1h]))
   + sum by (vol_name, idc_name) (rate(juicefs_blockcache_miss_bytes{...}[1h])))

# 块缓存总量、客户端会话数、内存合计与峰值、CPU 核数
sum by (vol_name, idc_name) (juicefs_blockcache_bytes{...})
count by (vol_name, idc_name) (juicefs_uptime{...})
sum by (vol_name, idc_name) (juicefs_memory{...})
max by (vol_name, idc_name) (juicefs_memory{...})
sum by (vol_name, idc_name) (rate(juicefs_cpu_usage{...}[5m]))

# 近 1 天 FUSE IO 错误数
sum by (vol_name, idc_name) (increase(juicefs_fuse_ops_io_errors{...}[1d]))

# 最近一次元数据自动备份时间戳（Unix 秒；0 表示从未成功）
max by (vol_name, idc_name) (juicefs_last_successful_backup{...})
```

### 5. 目录配额的采集边界

并非所有存储信息都存在于时序监控中。JuiceFS 的目录配额（`quota`）保存在元数据引擎里，客户端默认不暴露 `juicefs_dir_quota_*` 指标。

| 概念 | 含义 | 数据来源 |
|---|---|---|
| 卷总量 | 整个文件系统的逻辑/物理总上限 | `juicefs_total_space` / `juicefs_used_space` |
| 目录配额（quota） | 单个子目录（S3 模式下即 bucket）的独立限额，超限返回 `EDQUOT` | 元数据引擎，通过 `juicefs quota ls <metaurl>` 读取 |

因此在管理后台中，需要把监控查询与 K8s `pods/exec` 结合：时序指标查 VictoriaMetrics，目录配额在任一 Ready 的 mount Pod 内执行 `juicefs quota ls` 获取（`metaurl` 含连接凭证，不落日志，也不通过 `sh -c` 拼接执行）。

## 三、元数据层（TiKV）与对象存储层（SeaweedFS）

### 1. TiKV 元数据层

当 JuiceFS 侧 `juicefs_transaction_durations_histogram_seconds` 升高时，需要对照 TiKV 服务端指标，区分是客户端网络/重试问题还是 TiKV 自身瓶颈。

- **Store 容量**：`tikv_store_size_bytes`（按 `type="used" / "available" / "capacity"` 计算使用率）。
- **KV 业务读写 QPS 与耗时**（关注 `kv_get`、`kv_scan`、`kv_prewrite`、`kv_commit`）：

```promql
# 业务读写 QPS
sum by (type) (rate(tikv_grpc_msg_duration_seconds_count{service="...", type=~"kv_get|kv_scan|kv_prewrite|kv_commit"}[1m]))

# P99 耗时（秒）
histogram_quantile(0.99, sum by (type, le) (rate(tikv_grpc_msg_duration_seconds_bucket{service="...", type=~"kv_get|kv_scan|kv_prewrite|kv_commit"}[1m])))

# 平均耗时（秒）
sum by (type) (rate(tikv_grpc_msg_duration_seconds_sum{...}[1m]))
  / sum by (type) (rate(tikv_grpc_msg_duration_seconds_count{...}[1m]))
```

- **节点磁盘 IO**：`max by (ip) (rate(node_disk_io_time_seconds_total{...}[1m]))`，用于判断 TiKV 所在盘是否打满。

### 2. SeaweedFS 对象存储层

SeaweedFS 侧提供桶级与分层视角，与 JuiceFS 的 `juicefs_object_request_*` 互相印证：

- **桶容量与配额**：`seaweedfs_s3_bucket_size_bytes`、`seaweedfs_s3_bucket_quota_bytes`；
- **热冷分层**：按热桶（SSD）与冷桶（HDD）分别统计用量与冷存储占比；
- **Volume 槽位**：监控各节点 Volume Server 的槽位占用（`used / max_volumes`），提前发现槽位紧张。

### 3. 三层配额边界：写入校验与采集链路

在实际排查「配额满了」或「写入失败」时，最容易混淆的是 JuiceFS 目录配额与 SeaweedFS S3 桶配额。两者并非同一套机制，而是分属文件系统层与对象存储层的独立限额，TiKV 则仅承担元数据持久化角色：

| 维度 | JuiceFS 配额（文件系统层） | TiKV（元数据存储层） | SeaweedFS S3 桶配额（对象存储层） |
|---|---|---|---|
| 管控对象 | 目录、用户（uid）、用户组（gid） | 无文件目录配额；仅实例级资源/IO/背压保护 | SeaweedFS S3 Bucket |
| 限制内容 | 存储容量 + 文件数（inode） | 内存、CPU/IO 限流、RocksDB 堆积与磁盘自保 | 对象存储字节容量 |
| 存储与校验 | `max_space` / `used_space` / `inode` 以普通 KV 存于 TiKV，由 JuiceFS 客户端校验 | 只负责持久化 KV，不理解文件配额语义，不主动拦截写入 | SeaweedFS 服务端配置并校验（更贴近底层占用，但不等同于裸盘上限） |
| 超限表现 | 拒绝写入，返回 `EDQUOT` | 负载过高时返回 `ServerIsBusy` 等背压错误 | 返回 S3 4xx 错误，触发上层元数据回滚 |
| 监控采集 | `/metrics` 不暴露，需执行 `juicefs quota ls` 间接读取 | 原生暴露 Prometheus 指标 | 原生暴露 `seaweedfs_s3_bucket_quota_bytes` 等指标 |

这里的 **inode** 是文件的元数据结构，记录文件类型（普通文件、目录、符号链接等）、权限与属主/属组、文件大小、创建/修改/访问时间、链接数及数据块位置指针；inode 配额限制的是可占用的 inode 数量，通常表现为对文件/目录等对象数量的限制，但硬链接共享 inode 时不重复计数。即使每个文件体积很小、总字节数远未触顶，只要 inode 配额耗尽，依然无法新建文件。

由于 JuiceFS 配额与 SeaweedFS 桶配额互不联动，写入链路会依次经过两道校验：业务发起写入后，JuiceFS 先从 TiKV 读取配额计数校验目录/用户/组限额，超限即直接返回 `EDQUOT`；校验通过后启动元数据事务并将对象块写入 SeaweedFS，若底层桶配额打满或集群空间不足导致 S3 返回错误，JuiceFS 会回滚元数据并向业务报错，只有对象写入成功后才会提交事务并更新 `used_space` / `used_inode`。因此线上可能出现「JuiceFS 配额已满但 SeaweedFS 仍有余量」，也可能出现「JuiceFS 配额未满但 SeaweedFS 桶已写满」的错位现象。

![JuiceFS 写入与配额校验](../../assets/juicefs-write-quota-flow.png)

对应到可观测采集侧，三层的采集路径同样分化：Prometheus 可以直接拉取 SeaweedFS、TiKV 的服务端指标以及 JuiceFS mount Pod 的 `/metrics`（覆盖延迟、对象请求、缓存与事务），但目录/用户/组配额只能由外部采集脚本通过 `kubectl exec` 调用 `juicefs quota ls`，经客户端从 TiKV 读取配额 KV。

![JuiceFS 监控指标与配额采集](../../assets/juicefs-metrics-quota-collection.png)

## 四、物理机层（Node Exporter）

物理机指标作为最底层的安全兜底，防止上层逻辑配额尚未触发告警、底层磁盘或内存已经耗尽。

```promql
# 节点 CPU 使用率
avg by (instance) (1 - rate(node_cpu_seconds_total{mode="idle", ip="..."}[5m]))

# 节点内存使用率
avg by (instance) (1 - node_memory_MemAvailable_bytes{ip="..."} / node_memory_MemTotal_bytes{ip="..."})

# 数据盘已用空间（按数据盘挂载点过滤）
node_filesystem_size_bytes{ip="..."} - node_filesystem_avail_bytes{ip="..."}
```

## 五、工程落地与排障速查

### 1. 管理看板接入监控的四条约束

1. **后台刷新、页面只读缓存**：容量与目录配额按 1 小时刷新，运行态指标（吞吐、延迟、缓存、错误）按 5 分钟刷新；页面请求不直打 VictoriaMetrics，避免并发打满 `vmselect`。
2. **合并 PromQL 降低并发占用**：使用 `label_replace(..., "m", "<kind>", "vol_name", ".+")` 与 `or` 将同类指标合并为单次查询，并配置短超时（如 `3s`）快速失败。
3. **保留上一次有效快照**：单次监控抖动或超时时保留上一份缓存，避免页面数据闪空。
4. **严格区分 `null` 与 `0`**：无样本返回 `null`（前端展示 `—`），配额不限用 `0`（前端展示「不限」），不将查询失败降级为 `0`。

### 2. 常见异常信号与定位路径

| 现象 / 指标信号 | 可能原因 | 排查动作 |
|---|---|---|
| `juicefs_last_successful_backup == 0` | 文件数超百万跳过自动备份，或未开启备份 | 核实 TiKV 独立备份策略或定时 `juicefs dump` |
| `juicefs_fuse_ops_io_errors` 持续升高 | 少数节点挂载异常、本地盘故障或网络抖动 | 按 `instance` 做 `topk(5)` 定位具体节点，查看对应 mount Pod 日志 |
| `blockcache` 命中率偏低（如 < 20%） | 顺序扫描大数据集为主，或本地缓存盘偏小 | 结合业务读写模式决定是否扩容缓存盘或前置预热 |
| `juicefs_quota` 明细为空 | 卷未设置目录配额，或采集 Pod 权限/标签不匹配 | 进入 mount Pod 手动执行 `juicefs quota ls "$metaurl"` 验证 |

### 3. 日常 `kubectl` 排障命令

```bash
# 1. 找到对应卷的 mount Pod（同一卷在多个节点上会各自运行一个 mount Pod）
POD=$(kubectl get pods -n juicefs-csi -o name | grep <pv-name> | head -n 1 | cut -d/ -f2)

# 2. 查看卷配置、容量上限、底层对象存储端点与客户端会话
kubectl exec -n juicefs-csi "$POD" -c jfs-mount -- sh -c 'juicefs status "$metaurl"'

# 3. 查看目录配额（无表格输出说明该卷尚未设置配额）
kubectl exec -n juicefs-csi "$POD" -c jfs-mount -- sh -c 'juicefs quota ls "$metaurl"'

# 4. 查看挂载点与客户端日志
kubectl exec -n juicefs-csi "$POD" -c jfs-mount -- df -h
kubectl logs -n juicefs-csi "$POD" -c jfs-mount --tail=100
```

## 结语

AI 存储的可观测性核心不在于堆砌图表，而在于沿 IO 链路把四类问题拆开看清：空间还能用多久（容量与增速）、读写慢在哪一层（FUSE / TiKV / SeaweedFS 延迟）、缓存是否生效（命中率与吞吐）、底层是否安全（IO 错误、元数据备份与物理盘天花板）。明确每一层的指标口径与采集边界，才能在容量规划与故障排查中快速做出判断。
