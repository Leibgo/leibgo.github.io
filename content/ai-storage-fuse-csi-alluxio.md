---
title: 云原生 AI 存储链路解析：FUSE、CSI、Alluxio DORA 与底层存储分层
date: 2026-12-17
category: tech
topic: ai-storage
summary: 顺着「从应用读文件，到底层持久存储」的路径，厘清 FUSE、CSI、Alluxio DORA 与 JuiceFS / SeaweedFS / TiKV 的边界与 IO 链路
hidesummary: true
---

# 云原生 AI 存储链路解析：FUSE、CSI、Alluxio DORA 与底层存储分层

> 顺着「从应用读文件，到底层持久存储」的路径，厘清 FUSE、CSI、Alluxio DORA 与 JuiceFS / SeaweedFS / TiKV 的边界与 IO 链路。

## 前言

在大模型训练、AI 数据预处理场景中，常见一套组合：Alluxio + JuiceFS + SeaweedFS + TiKV，同时跑在 Kubernetes 上。很多人容易混淆：FUSE、CSI、Coordinator、etcd、Worker 各自在哪一层、哪些组件走 IO 链路、哪些只负责调度编排。本文顺着「从应用读文件，到底层持久存储」的路径，把边界、流程、误区梳理清楚。

## 一、FUSE：POSIX 到用户态的翻译桥

FUSE（Filesystem in Userspace）是 Linux 内核能力，核心是允许在用户态进程实现文件系统逻辑，不用修改内核驱动。

像 sshfs、JuiceFS FUSE、Alluxio FUSE，模式是一致的：

1. 业务程序调用 `open` / `read` 等 POSIX 系统调用，进入内核 VFS；
2. VFS 识别该挂载点属于 FUSE，把请求转发到 `/dev/fuse` 队列；
3. 用户态守护进程（daemon）主动 `read` 拉取请求，翻译成后端协议；
4. 拿到结果后写回 `/dev/fuse`，内核再把数据返回给应用。

![FUSE 读写往返：用户态与内核态](../../assets/fuse-posix-flow.png)

以 `alluxio-fuse` 为例：它本身是一个用户态进程；在 K8s 环境中，这个进程可以被封装在独立 Pod、Sidecar 容器内，Pod 只是部署载体，不是 FUSE 原理本身。

## 二、CSI：K8s 的存储标准化编排协议

CSI（Container Storage Interface）是 Kubernetes 的标准存储插件协议，类比 CNI 管网络、CRI 管容器运行，CSI 专门负责「卷生命周期」：PVC 申请、卷分配、节点挂载、卸载清理。

它分为两部分：

- CSI Controller 负责集群层面存储资源生命周期管理，例如根据 PVC 请求分配 PV、创建快照；
- CSI Node Plugin 运行在每个节点，配合 kubelet，完成节点上的挂载、卸载动作，让 Pod 能够访问对应的存储。

![Kubernetes 持久卷：Pod 如何通过 PVC / PV / CSI 使用不同存储后端](../../assets/k8s-csi-persistent-volumes.png)

类比理解：CSI 和 MCP 思想相似——都是标准化接入规范，下层实现统一协议，上层无需感知具体实现；区别是 CSI 面向容器存储编排，MCP 面向大模型工具调用。

## 三、Alluxio DORA 架构：去中心化缓存加速层

新版 Alluxio（DORA，Decentralized Object Repository Architecture）不再有传统单点 Master，职责拆分到 etcd、Coordinator、Worker、Client（含 `alluxio-fuse`），并且严格区分「数据读取链路」和「后台任务调度链路」。

![Alluxio DORA：去中心化缓存加速层](../../assets/alluxio-dora-architecture.png)

### 1. etcd：全局事实源、服务注册中心

etcd 保存集群权威状态：Worker 注册与心跳、哈希环成员视图、后台任务队列、配置信息。

- Worker 上线后向 etcd 注册；
- 客户端（FUSE、SDK）从 etcd 拉取成员列表，通过一致性哈希直接定位 Worker；
- 普通文件读请求不会写入 etcd；etcd 故障会影响新的服务发现、任务提交，但已经建立的缓存读链路有可能继续工作。

### 2. Coordinator：无状态后台调度器

Coordinator 不是数据网关，不在 IO 关键路径上。它是无状态组件，多个副本可以 HA 部署：

- 消费 etcd 中排队的任务（load 预热、free 缓存回收、后台数据编排）；
- 挑选合适 Worker 下发任务；
- 任务状态回写 etcd。

### 3. Worker：缓存和数据的执行者

Worker 是 Alluxio 的核心：保存缓存数据、分布式元数据，接收客户端 RPC。

- 缓存命中：直接返回数据；
- 缓存未命中：Worker 向下访问 UFS（Under File Storage，底层存储）；
- 在这套架构中，Alluxio 直接将 SeaweedFS 作为 UFS。

### 两条链路对比

- **正常文件读取（训练主链路）**：业务 Pod → VFS → FUSE 内核 → `alluxio-fuse` → 从 etcd 拿到成员视图 → 一致性哈希直接访问 Worker；命中返回；miss 访问 SeaweedFS。
- **后台预热任务链路**：任务提交端 → 写入 etcd 任务队列 → Coordinator 争抢消费、调度 Worker → Worker 执行加载/释放，状态回写 etcd。

## 四、底层存储栈：JuiceFS + TiKV + SeaweedFS

在这个组合里，JuiceFS 是独立的分布式文件系统，采用元数据与数据分离。

![底层存储栈：JuiceFS + TiKV + SeaweedFS](../../assets/juicefs-tikv-seaweedfs.png)

- **TiKV**：JuiceFS 的元数据引擎，保存目录、inode、权限、块映射，支持海量文件、横向扩展；
- **SeaweedFS**：承担两层角色：一方面作为 Alluxio 的 UFS，另一方面作为 JuiceFS 的底层大容量对象存储，存放 JuiceFS 切分后的文件数据块；
- JuiceFS 本身也提供 FUSE、SDK、S3 网关多种接入方式，业务可以直接挂载使用 JuiceFS，和 Alluxio 是两条独立访问路径。

因此业务存在两条可选访问路径：

1. 业务 → Alluxio FUSE → Alluxio Worker 缓存 → SeaweedFS（适合训练热数据加速）；
2. 业务直接 JuiceFS FUSE / SDK → TiKV + SeaweedFS（不需要 Alluxio 缓存，走 JuiceFS 完整文件语义）。

## 五、风险与取舍点汇总

1. **多层 FUSE 叠加风险**：如果业务同时使用 Alluxio FUSE 和 JuiceFS FUSE，会叠加两层用户态转发，延迟、异常链路、一致性问题都会放大，需要区分业务场景选用。
2. **缓存一致性风险**：Alluxio 缓存和底层 SeaweedFS 数据变更时，如果没有合适失效策略，可能读到旧数据。
3. **FUSE 故障隔离**：节点上多个训练 Pod 复用同一个 FUSE 进程时，FUSE 卡死会影响所有共享挂载的业务。
4. **组件故障影响范围区分**：etcd 影响集群发现与任务；Coordinator 只影响后台预热回收；Worker 故障影响对应分片缓存；CSI 故障影响新 Pod 挂载；已经运行的 IO 链路不受 CSI 控制。

## 结语

这套架构的设计目标，是把「计算侧就近高速缓存（Alluxio）、标准 POSIX 文件语义（JuiceFS）、大容量持久存储（SeaweedFS）、可扩展元数据（TiKV）」职责拆开。理解时最关键的区分原则：哪些组件负责挂载编排、哪些是协议翻译、哪些在数据 IO 路径、哪些只做后台调度，才能在压测、故障排查、方案选型时判断瓶颈与风险。
