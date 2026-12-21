---
title: 云原生 AI 存储可观测性：从 JuiceFS 到 TiKV、SeaweedFS 与物理机的指标体系
date: 2026-12-21
category: tech
topic: ai-storage
summary: 沿「应用读文件到底层持久存储」的 IO 链路，梳理 JuiceFS、TiKV、SeaweedFS 与物理机四层核心监控指标、PromQL 口径及排障实践
cover: juicefs-storage-observability.png
---

# 云原生 AI 存储可观测性：从 JuiceFS 到 TiKV、SeaweedFS 与物理机的指标体系

前两篇文章分别梳理了 [AI 存储的整体链路与分层架构](../../posts/ai-storage-fuse-csi-alluxio/) 和 [Kubernetes 中的 Volume / CSI / kubelet 挂载实现](../../posts/kubernetes-storage-volume-csi/)。但系统跑起来之后，真正决定运维和研发体验的，是第三个问题：**怎么看清每一层的状态，出了问题去哪找证据？**

这篇文章顺着同一条「从应用读文件，到底层持久存储」的 IO 链路，整理一套落地可用的存储指标体系，也顺带记录一个我们刚踩过的真实排障案例。

---

## 一、先从一个真实的“没数据”排查说起

在搭建存储管理后台的 JuiceFS 监控页时，页面上半部分的「总容量 / 容量使用率 / 总文件数 / 文件使用率」都有数，但下半部分的「按 bucket 目录配额明细」一直显示为空。

最初代码里查的是 `juicefs_dir_quota_used_space_bytes` 等四项指标。沿着链路一层层往回查：

1. **查 VictoriaMetrics（时序库）**：列出所有 `juicefs_*` 指标名，往回查 90 天，关于 `quota` 的时间序列是 0 条。
2. **查 Grafana 看板**：看板背后就是同一个 VM 数据源，30 多个面板全是卷容量、FUSE IO、对象存储和缓存指标，同样没有配额。
3. **查源头客户端 `/metrics`**：直接请求某台挂载节点的 JuiceFS mount Pod 指标端口（`9567/metrics`），确认客户端本身就没有暴露 `juicefs_dir_quota_*`。
4. **查元数据真身**：通过 `kubectl exec` 进 mount Pod 执行 `juicefs quota ls "$metaurl"`，只打印了连接 TiKV 的日志，下面没有表格——**这个卷压根没设置过目录配额**。

这个排查过程说明了两件事：

- **不是所有存储信息都在 Prometheus/VM 里**。监控指标只覆盖客户端主动暴露的运行时数据；像目录配额这种写在元数据里的配置，得直接问元数据引擎（或通过 CLI 查）。
- **看指标前必须先分清组件边界**。JuiceFS 本身不存数据，它把对象存储当数据盘、把 TiKV 当元数据盘，客户端只是无状态的挂载进程（mount Pod / S3 Gateway）。容量、延迟、错误，每一层都有自己的视角，不能混为一谈。

---

## 二、沿 IO 链路拆解四层核心指标

![JuiceFS 存储链路与分层监控](../../assets/juicefs-storage-observability.png)

*(如果链路上还挂了 Alluxio 作为只读缓存加速层，则额外关注其缓存容量使用率、24h 命中率与预热/释放任务状态，与 JuiceFS 的本地 blockcache 区分开。)*

---

### ① JuiceFS 客户端层（mount Pod / S3 Gateway）

JuiceFS 客户端默认暴露 Prometheus 指标（常见端口 `9567`）。在多机房/多卷场景下，**同名卷在不同机房可能是完全独立的实例**（比如推理卷在机房 A 是 5 TiB、在机房 B 是 10 TiB），查询时务必按 `(vol_name, idc_name)` 双标签隔离，不能只按 `vol_name` 聚合。

#### 1. 容量、文件数与周增速

```promql
# 卷已用空间 / 总空间（每个客户端都会上报同一份卷级值，所以用 avg 而不是 sum）
avg by (vol_name, idc_name) (juicefs_used_space{vol_name="ai-training", idc_name="zone-a"})
avg by (vol_name, idc_name) (juicefs_total_space{vol_name="ai-training", idc_name="zone-a"})

# 文件数（inode）
avg by (vol_name, idc_name) (juicefs_used_inodes{vol_name="ai-training", idc_name="zone-a"})
avg by (vol_name, idc_name) (juicefs_total_inodes{vol_name="ai-training", idc_name="zone-a"})

# 7 天前基线（与当前值相减即可得近 7 天增速，用于推算剩余可用天数）
avg by (vol_name, idc_name) (juicefs_used_space{vol_name="ai-training", idc_name="zone-a"} offset 7d)
```

> **常见误区**：卷容量是所有客户端共享的全局值，必须用 `avg()`；而下面的吞吐、缓存、内存、错误是每个客户端独立产生的，必须用 `sum()`。

#### 2. FUSE 读写吞吐、QPS 与平均延迟（5m 窗口）

```promql
# 读 / 写吞吐（字节/秒）
sum by (vol_name, idc_name) (rate(juicefs_fuse_read_size_bytes_sum{...}[5m]))
sum by (vol_name, idc_name) (rate(juicefs_fuse_written_size_bytes_sum{...}[5m]))

# FUSE 操作速率（次/秒）
sum by (vol_name, idc_name) (rate(juicefs_fuse_ops_durations_histogram_seconds_count{...}[5m]))

# FUSE 平均延迟（毫秒）
sum by (vol_name, idc_name) (rate(juicefs_fuse_ops_durations_histogram_seconds_sum{...}[5m])) * 1000
  / sum by (vol_name, idc_name) (rate(juicefs_fuse_ops_durations_histogram_seconds_count{...}[5m]))
```

#### 3. 元数据事务与对象存储请求（从客户端视角看下游）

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

#### 4. 本地块缓存与客户端健康

```promql
# 块缓存字节命中率（1h 窗口，避免短时无流量抖动）
sum by (vol_name, idc_name) (rate(juicefs_blockcache_hit_bytes{...}[1h]))
  / (sum by (vol_name, idc_name) (rate(juicefs_blockcache_hit_bytes{...}[1h]))
   + sum by (vol_name, idc_name) (rate(juicefs_blockcache_miss_bytes{...}[1h])))

# 块缓存总量、客户端会话数、内存合计与单节点峰值、CPU 核数
sum by (vol_name, idc_name) (juicefs_blockcache_bytes{...})
count by (vol_name, idc_name) (juicefs_uptime{...})
sum by (vol_name, idc_name) (juicefs_memory{...})
max by (vol_name, idc_name) (juicefs_memory{...})
sum by (vol_name, idc_name) (rate(juicefs_cpu_usage{...}[5m]))

# 近 1 天 FUSE IO 错误数（排障重点）
sum by (vol_name, idc_name) (increase(juicefs_fuse_ops_io_errors{...}[1d]))

# 最近一次元数据自动备份时间戳（Unix 秒；0 表示从未成功）
max by (vol_name, idc_name) (juicefs_last_successful_backup{...})
```

**几个有意思的实战信号**：

- **缓存命中率分化**：在我们的环境里，推理卷缓存命中率高达 98%+（模型权重被反复读取），而训练卷只有 ~16%（大数据集顺序扫描为主，读请求直接穿透到对象存储）。命中率低不一定代表故障，但如果要反复读同一批训练数据，这就是考虑加大本地缓存或前置预热的信号。
- **元数据备份为 0**：JuiceFS 在文件数超过百万量级时，可能默认跳过客户端自动备份。如果 `juicefs_last_successful_backup` 为 0，务必核实底层 TiKV 自身是否有独立备份，或者是否配置了定时 `juicefs dump`。
- **IO 错误定位到节点**：一旦 `juicefs_fuse_ops_io_errors` 飙高，立刻按 `instance` 分组 `topk(5, sum by (instance) (rate(juicefs_fuse_ops_io_errors{...}[1h])))`，通常能直接定位到某几台异常节点的 mount Pod。

#### 5. 目录配额（非监控指标，直接查元数据）

目录配额（`quota`）记录在元数据引擎里，是给一级目录（在 S3 Gateway 模式下即 bucket）设定的逻辑上限。

- 区别于卷总量：卷总量是整个文件系统的物理/逻辑总天花板；目录配额是子目录的独立限额，超限后写入直接返回 `EDQUOT`。
- 获取方式：通过 K8s `pods/exec` 在任一 Ready 的 mount Pod 内执行 `juicefs quota ls <metaurl>` 解析输出表（注意 `metaurl` 可能含密码，**绝不落日志**，且不拼 `sh -c`）。

---

### ② 元数据层（TiKV）

当 JuiceFS 侧看到 `juicefs_transaction_durations_histogram_seconds` 升高时，下一步就看 TiKV 自身的监控，区分是「客户端到 TiKV 的网络/重试问题」还是「TiKV 服务端本身慢了」。

核心指标：

- **Store 容量**：`tikv_store_size_bytes`（按 `type="used" / "available" / "capacity"` 拆分，算使用率）。
- **KV 业务读写 QPS 与耗时**（关注 `kv_get`、`kv_scan`、`kv_prewrite`、`kv_commit`）：

```promql
# QPS
sum by (type) (rate(tikv_grpc_msg_duration_seconds_count{service="...", type=~"kv_get|kv_scan|kv_prewrite|kv_commit"}[1m]))

# P99 耗时（秒）
histogram_quantile(0.99, sum by (type, le) (rate(tikv_grpc_msg_duration_seconds_bucket{service="...", type=~"kv_get|kv_scan|kv_prewrite|kv_commit"}[1m])))

# 平均耗时（秒）
sum by (type) (rate(tikv_grpc_msg_duration_seconds_sum{...}[1m]))
  / sum by (type) (rate(tikv_grpc_msg_duration_seconds_count{...}[1m]))
```

- **实例资源与磁盘 IO**：实例 CPU、RSS 内存，以及 `max by (ip) (rate(node_disk_io_time_seconds_total{...}[1m]))` 看 TiKV 所在盘的 IO 利用率。

---

### ③ 对象存储层（SeaweedFS S3）

JuiceFS 客户端看到的 `juicefs_object_request_*` 是调用方视角，而 SeaweedFS 侧提供存储桶与分层视角：

- **桶级容量与配额**：`seaweedfs_s3_bucket_size_bytes`、`seaweedfs_s3_bucket_quota_bytes`。
- **热冷分层与成本**：区分热桶（SSD）与冷桶（HDD）的用量占比、冷存储比例，以及 Volume Server 的槽位占用（`used / max_volumes`）。
- 当 JuiceFS 侧 `obj_latency_ms` 升高或 `obj_errors_ps > 0` 时，结合 SeaweedFS 侧的磁盘 IO 与 Volume 槽位，可以快速判断是对象存储瓶颈还是网络抖动。

---

### ④ 物理机层（Node Exporter）

最底层的“物理天花板”，避免上层逻辑配额还没满、底层磁盘已经打爆：

```promql
# CPU 使用率
avg by (instance) (1 - rate(node_cpu_seconds_total{mode="idle", ip="..."}[5m]))

# 内存使用率
avg by (instance) (1 - node_memory_MemAvailable_bytes{ip="..."} / node_memory_MemTotal_bytes{ip="..."})

# 数据盘使用率（按数据盘挂载点过滤）
node_filesystem_size_bytes{ip="..."} - node_filesystem_avail_bytes{ip="..."}
```

---

## 三、工程落地：怎么把指标接进自研管理看板而不打挂监控

在 Admin 后台展示这些数据时，如果每个用户打开页面都实时发十几条 PromQL 去查 VictoriaMetrics，并发一上来很容易把 `vmselect` 队列打满。实践中有四个简单有效的约束：

1. **页面只读缓存，后台定时拉取**：容量与目录配额按 1 小时刷新，运行态指标（吞吐/延迟/缓存/错误）按 5 分钟刷新；新样本缺失时保留上一份有效值，避免监控瞬时抖动把页面打空。
2. **合并 PromQL 减少并发名额**：用 `label_replace(..., "m", "<kind>", "vol_name", ".+")` 配合 `or`，把 10 个指标合并成 1 次查询，只占 `vmselect` 一个并发槽，同时设置短超时（如 `3s`）快速失败。
3. **监控 + K8s Exec 互补**：时序指标走 VM，元数据配置（如 `juicefs quota ls`）通过 K8s `pods/exec` 直接在 mount Pod 内执行，二者在后端汇总成统一视图。
4. **严格区分 `null` 与 `0`**：无样本返回 `null`（前端显示 `—`），配额不限用 `0`（前端显示「不限」），绝不把查不到降级为 `0`。

---

## 四、运维排障速查命令

日常排查 JuiceFS 时，用 `kubectl` 配合 mount Pod 基本能覆盖 90% 的现场确认：

```bash
# 1. 找到对应卷的挂载 Pod（按节点启动，同一卷在多个节点上会有多个 mount Pod）
POD=$(kubectl get pods -n juicefs-csi -o name | grep <pv-name> | head -n 1 | cut -d/ -f2)

# 2. 查看卷配置、容量上限、底层对象存储端点与当前客户端会话
kubectl exec -n juicefs-csi "$POD" -c jfs-mount -- sh -c 'juicefs status "$metaurl"'

# 3. 查看目录配额（无输出说明尚未设置配额）
kubectl exec -n juicefs-csi "$POD" -c jfs-mount -- sh -c 'juicefs quota ls "$metaurl"'

# 4. 查看挂载点与客户端日志
kubectl exec -n juicefs-csi "$POD" -c jfs-mount -- df -h
kubectl logs -n juicefs-csi "$POD" -c jfs-mount --tail=100
```

> 提醒：`juicefs status` 输出里可能包含对象存储的 `AccessKey`，往外贴排查记录时记得脱敏。

---

**小结**：AI 存储的可观测性不是堆砌几百张图表，而是沿着 IO 链路回答四个问题——**空间还能用多久（容量+增速）、读写快不快（FUSE/TiKV/S3 延迟）、缓存有没有帮上忙（命中率）、底层安不安全（IO 错误+备份+物理盘）**。把这四类指标各归其位，日常巡检和排障就会清晰很多。
