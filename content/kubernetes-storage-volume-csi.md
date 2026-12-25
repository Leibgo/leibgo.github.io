---
title: Kubernetes 存储体系：从 Volume 到 CSI、PV、PVC 与 kubelet
date: 2026-12-18
category: tech
topic: ai-storage
summary: 从 Volume、PV/PVC/StorageClass 到 CSI 与 kubelet，结合 JuiceFS 链路梳理 Kubernetes 存储抽象、供给与挂载全流程
hidesummary: true
---

# Kubernetes 存储体系：从 Volume 到 CSI、PV、PVC 与 kubelet

> 从 Volume、PV/PVC/StorageClass 到 CSI 与 kubelet，结合 JuiceFS 链路梳理 Kubernetes 存储抽象、供给与挂载全流程。

结合 JuiceFS + TiKV + SeaweedFS 存储架构，可以从四个层面理解 Kubernetes 存储体系。

- **存储抽象**：Volume 解决存储与业务解耦的问题。
- **资源管理**：PV、PVC、StorageClass 解决存储资源的描述、申请与分配问题。
- **存储接入**：CSI、kubelet 解决存储资源如何挂载到容器的问题。
- **数据访问**：FUSE、JuiceFS 解决业务如何真正读写数据的问题。

## 一、基础概念：Node、Pod、Container

理解 Kubernetes 存储之前，需要先理解应用运行在哪里。

![Node、Pod 与容器](../../assets/k8s-storage-node-pod-container.png)

| 概念 | 含义 |
|---|---|
| Node | 提供 CPU、内存、GPU 等计算资源的机器 |
| Pod | Kubernetes 最小的可调度单元 |
| Container | 实际运行应用程序的容器 |
| kubelet | 运行在每个 Node 上的节点管理组件 |
| containerd | 负责创建、运行和管理容器的运行时 |

一台 Node 可以运行多个 Pod，一个 Pod 可以包含多个容器，一个容器可以运行多个进程。同一个 Pod 内的容器共享网络空间，可以共享 Volume，但默认拥有独立的根文件系统。kubelet 通常是宿主机上的独立进程，负责管理该节点上的 Pod。

## 二、Volume：为什么需要卷？

### 2.1 容器原生存储的问题

容器自身的可写层具有临时性。当容器被销毁并重新创建时，原有可写层中的数据通常会丢失。

假设一个 AI 训练任务将训练结果直接写入容器内部：

```text
/data/checkpoint/model.bin
```

如果 `/data` 没有挂载持久化存储，那么 Pod 被删除后，训练结果也可能随之丢失。

另一方面，如果业务代码直接对接 JuiceFS、SeaweedFS、S3 等存储系统，就需要处理存储地址与认证信息、不同存储系统的 SDK、存储系统的切换，以及容量、权限与生命周期管理。

因此，Kubernetes 引入了 Volume 这一层抽象。

### 2.2 什么是 Volume？

**Volume 是 Kubernetes 提供给容器使用的存储单元，用于将存储资源与容器自身的文件系统解耦。**

![什么是卷（Volume）？](../../assets/k8s-storage-what-is-volume.png)

可以将持久卷类比为移动硬盘。

| 现实世界 | Kubernetes |
|---|---|
| 电脑 | Pod |
| 移动硬盘 | 持久卷 |
| D 盘盘符 | 挂载路径 `/data` |
| 插入移动硬盘 | Mount |
| 拔出移动硬盘 | Unmount |
| 更换电脑 | Pod 重建 |

Volume 是一个通用抽象，其背后的存储实现可以完全不同。

| 存储实现 | Volume 实际可能对应什么 |
|---|---|
| 云盘 | 一块云磁盘 |
| Ceph RBD | 一个块设备镜像 |
| NFS | 一个共享目录 |
| JuiceFS | 一个文件系统或其中的子目录 |
| Alluxio | 一个可挂载的文件视图 |
| 对象存储 | Bucket 或 Prefix 对应的挂载视图 |

Volume 并不天然意味着持久化。

| 存储类型 | 容器重建后 | Pod 删除后 |
|---|---|---|
| 容器自身可写层 | 丢失 | 丢失 |
| emptyDir | 保留 | 丢失 |
| PVC 引用的持久卷 | 通常保留 | PVC 和底层存储保留时仍可使用 |

## 三、PV、PVC、StorageClass：存储资源管理

Kubernetes 通过 PV 和 PVC，将存储资源的提供者与使用者分离。

### 3.1 PV：PersistentVolume

PV 是 Kubernetes 中用于描述一份持久存储资源的 API 对象。它记录存储容量、访问模式、存储驱动、卷的唯一标识、回收策略，以及存储连接及认证信息的引用。

**PV 是实际存储资源在 Kubernetes 中的表示。** 创建一个 PV 对象，不一定意味着创建了新的物理存储空间。

### 3.2 PVC：PersistentVolumeClaim

PVC 是业务对持久存储资源的申请。业务可以声明需要多大的存储、需要什么访问模式、使用什么存储类型，以及是否需要匹配特定 PV。业务 Pod 通过 PVC 使用持久存储。

### 3.3 StorageClass

StorageClass 定义存储资源的动态供给方式，包括使用哪个 CSI 驱动、存储参数、回收策略、是否允许扩容以及卷绑定时机。可以将 StorageClass 理解为一套存储资源的供给模板。

### 3.4 三者之间的关系

![Pod 如何获得持久存储](../../assets/k8s-storage-pod-persistent-storage.png)

| 概念 | 通俗理解 | 资源作用域 |
|---|---|---|
| Volume | 实际使用的存储单元 | 取决于存储实现 |
| PV | 存储资源登记信息 | 集群级别 |
| PVC | 存储资源申请单 | Namespace 级别 |
| StorageClass | 存储供给模板 | 集群级别 |

### 3.5 数量关系

| 关系 | 数量关系 |
|---|---|
| Node → Pod | 一对多 |
| Pod → Container | 一对多 |
| Pod → PVC | 多对多 |
| PVC → PV | **一对一绑定** |
| PV → JuiceFS 文件系统 | 可以多对一 |
| PV → JuiceFS 实际目录 | 可以多对一 |

例如，三个训练 Pod 使用同一个 PVC。

![三个 Pod 共享一个 PVC](../../assets/k8s-storage-shared-pvc.png)

同一个 PVC 不会同时绑定多个 PV。如果希望三个 Pod 分别使用三个 PV，就需要三个独立的 PVC。

## 四、CSI：统一存储接入协议

CSI 全称为 **Container Storage Interface（容器存储接口）**。不同存储系统有各自的创建、删除、挂载方式。CSI 将这些操作标准化，使 Kubernetes 能够通过统一协议调用不同的存储驱动。

### 4.1 CSI Controller

负责存储卷的生命周期管理。

| CSI 接口 | 职责 |
|---|---|
| CreateVolume | 创建或供给后端卷 |
| DeleteVolume | 删除后端卷 |
| ControllerPublishVolume | 将卷关联到指定节点，例如云盘 Attach |
| ControllerUnpublishVolume | 解除卷与节点的关联 |
| ControllerExpandVolume | 扩容 |
| CreateSnapshot | 创建快照 |
| DeleteSnapshot | 删除快照 |

具体支持哪些接口取决于存储驱动。

### 4.2 CSI Node Plugin

负责节点上的存储接入，通常通过 DaemonSet 部署在需要使用该存储系统的节点上。

| CSI 接口 | 职责 |
|---|---|
| NodeStageVolume | 节点级存储准备或挂载，可选 |
| NodePublishVolume | 将卷发布到指定的 Pod 卷目录 |
| NodeUnpublishVolume | 解除 Pod 对应的卷挂载 |
| NodeUnstageVolume | 解除节点级存储准备，可选 |
| NodeExpandVolume | 节点侧扩容 |

### 4.3 CSI Controller 和 external-provisioner 的区别

**CSI Controller 创建 Volume，external-provisioner 创建 PV。** 在动态供给模式下，两者通常部署在同一个 Controller Pod 中。

![CSI 控制器如何供给卷](../../assets/k8s-storage-csi-provision.png)

| 操作 | 实际含义 |
|---|---|
| CreateVolume | 在存储系统中准备一份存储资源 |
| 创建 PV | 在 Kubernetes 中登记这份存储资源 |
| 创建 PVC | 申请使用存储资源 |
| Mount | 让容器可以访问这份存储资源 |
| Unmount | 解除访问关系 |
| DeleteVolume | 删除后端存储资源 |

## 五、静态供给与动态供给

### 5.1 静态供给（Static Provisioning）

适用于已经存在存储资源的场景。你们提供的 JuiceFS YAML 就采用了这种方式。

![静态供给卷](../../assets/k8s-storage-static-provisioning.png)

后端存储已经存在，管理员手动创建 PV，不需要执行 CSI `CreateVolume`。可以通过 PVC 的 selector 匹配指定 PV，仍然需要 CSI Node Plugin 完成挂载。

### 5.2 动态供给（Dynamic Provisioning）

适用于业务按需申请独立存储资源的场景。

![动态供给卷](../../assets/k8s-storage-dynamic-provisioning.png)

业务通常只需要创建 PVC。StorageClass 决定供给方式，CSI Controller 根据请求供给卷，external-provisioner 自动创建 PV。JuiceFS 动态卷通常对应独立子目录。

具体存储资源的实际创建时机取决于驱动实现。使用 `WaitForFirstConsumer` 时，动态供给可能推迟到出现使用该 PVC 的 Pod 之后。

### 5.3 两种方式对比

| 对比项 | 静态供给 | 动态供给 |
|---|---|---|
| 存储资源 | 预先准备 | 按需供给 |
| PV 创建者 | 管理员 | external-provisioner |
| PVC 创建者 | 用户或业务控制器 | 用户或业务控制器 |
| StorageClass | 可以不使用 | 通常使用 |
| CreateVolume | 不调用 | 调用 |
| JuiceFS 挂载范围 | 默认整个文件系统，可指定子目录 | 通常独立子目录 |
| Node Plugin | 需要 | 需要 |
| 生命周期管理 | 更多依赖管理员 | 自动化程度更高 |

## 六、kubelet：节点侧存储挂载的发起者

kubelet 运行在每个 Node 上，负责感知调度到当前节点的 Pod，获取所需的存储信息，调用 CSI Node Plugin，确保存储挂载完成，再通过容器运行时启动业务容器。它还持续监控 Pod 的运行状态，在 Pod 删除后组织资源清理和卸载。

**PV 与 PVC 的绑定只建立逻辑关联，并不会立即完成文件系统挂载。** 当 Pod 真正需要使用存储时，目标节点上的 kubelet 才会组织挂载。

### 6.1 完整启动时序

结合 JuiceFS 静态供给配置，以默认 Mount Pod 模式为例。

![从 Pod 调度到容器启动](../../assets/k8s-storage-pod-to-container.png)

### 6.2 各阶段的状态

| 阶段 | 发生了什么 | 存储是否已挂载给业务 |
|---|---|---|
| 创建 PV | 登记存储资源 | 否 |
| 创建 PVC | 申请存储资源 | 否 |
| PV/PVC 绑定 | 确定使用哪份存储 | 否 |
| Pod 调度 | 确定使用存储的节点 | 否 |
| CSI Node Plugin 执行挂载 | 准备节点上的卷目录 | 节点侧完成 |
| 业务容器启动 | 容器内出现挂载目录 | 是 |

## 七、Pod 删除后，存储资源会发生什么？

| 操作 | 含义 |
|---|---|
| 删除 Pod | 销毁业务运行实例 |
| Unmount | 解除存储挂载关系 |
| 删除 PVC | 释放业务对持久卷的申请 |
| DeleteVolume | 删除后端存储资源 |

以你们的配置为例：

```yaml
persistentVolumeReclaimPolicy: Retain
```

PVC 删除后，底层存储资源仍被保留，等待管理员进一步处理。

![删除 Pod 后，数据还在吗？](../../assets/k8s-storage-pod-delete-data.png)

普通业务 Pod 重启、删除、重新调度，通常不会导致其 PVC 中的持久化数据丢失。

## 八、最重要的架构理解：控制链路与数据链路分离

### 8.1 控制链路：解决存储如何可用

![Kubernetes 持久卷的挂载与访问](../../assets/k8s-storage-pv-mount-access.png)

控制链路负责存储资源申请、卷的创建与删除、PV/PVC 绑定、Pod 调度、节点挂载与卸载，以及容器启动。主要涉及 Kubernetes API Server、PV、PVC、CSI Controller、kubelet、CSI Node Plugin 等组件。

### 8.2 数据链路：解决文件如何读写

当挂载完成后，业务执行：

```python
with open("/data/model.bin", "rb") as f:
    data = f.read()
```

以 JuiceFS 为例，简化后的读取路径如下。

![JuiceFS 文件读取路径](../../assets/k8s-storage-juicefs-read-path.png)

这里省略了客户端缓存等优化机制。Kubernetes API Server、Scheduler、kubelet、PV、PVC、CSI Controller 和 CSI Node Plugin 均不直接参与每一次正常的文件读取。JuiceFS FUSE 客户端负责在用户态处理文件系统读写逻辑。

这与 Alluxio 架构有相似之处。Coordinator 负责后台任务调度，普通数据读取由客户端直接访问 Worker 完成。

## 九、一张表记住所有核心概念

| 组件 | 核心职责 | 解决的问题 |
|---|---|---|
| Node | 提供计算资源 | 业务在哪里运行 |
| Pod | 组织一个或多个容器 | 以什么单位调度业务 |
| Container | 运行应用程序 | 谁真正执行代码 |
| Volume | 抽象存储资源 | 数据存在哪里 |
| PV | 描述持久存储资源 | Kubernetes 如何识别存储 |
| PVC | 申请存储资源 | 业务需要什么存储 |
| StorageClass | 定义动态供给方式 | 如何按需创建存储 |
| Secret | 保存连接及认证信息 | 如何连接存储系统 |
| CSI | 标准化存储接口 | 如何兼容不同存储实现 |
| external-provisioner | 动态管理 PV 对象 | 谁负责自动登记存储资源 |
| CSI Controller | 管理后端卷生命周期 | 谁负责创建和删除卷 |
| Scheduler | 调度 Pod | 在哪台机器上使用存储 |
| kubelet | 组织节点侧资源准备 | 谁发起挂载 |
| CSI Node Plugin | 执行节点侧存储接入 | 如何挂载和卸载 |
| containerd | 管理容器运行 | 如何让容器访问挂载目录 |
| MountPath | 容器内部访问入口 | 业务从哪里访问数据 |
| FUSE | 用户态文件系统机制 | 如何将文件操作交给用户态处理 |
| JuiceFS | 分布式文件系统 | 如何实现完整文件语义 |
| TiKV | 元数据引擎 | 文件信息和块映射在哪里 |
| SeaweedFS | 底层数据存储 | 文件数据最终存在哪里 |

## 十、最终总结

首先，基于 TiKV 和 SeaweedFS 搭建 JuiceFS 文件系统，并通过 Secret 保存文件系统的连接及认证信息。

随后，管理员通过静态 PV 将已有存储资源登记到 Kubernetes，业务通过 PVC 申请并绑定该存储资源。

当业务 Pod 被调度至目标 Node 后，该节点上的 kubelet 根据 Pod、PVC 和 PV 的配置，调用 JuiceFS CSI Node Plugin。Node Plugin 创建或复用 Mount Pod，通过 JuiceFS FUSE 客户端完成文件系统挂载，并将挂载结果提供给业务容器。

业务容器启动后，即可通过 `/data` 等本地目录访问远端存储。文件读写经过 Linux VFS、FUSE 和 JuiceFS 客户端，最终访问 TiKV 与 SeaweedFS。

当业务 Pod 被删除时，kubelet 组织解除挂载。由于使用了持久卷，且配置了 Retain 回收策略，后端数据可以继续保留。

**整个体系的核心设计思想，就是将存储资源的生命周期、存储资源的申请、节点侧的挂载以及业务侧的数据读写相互解耦。**
