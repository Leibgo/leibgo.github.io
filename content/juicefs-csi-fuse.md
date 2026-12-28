---
title: JuiceFS CSI 挂载链路：从 PVC 绑定到 FUSE 读写
date: 2026-12-25
category: tech
topic: ai-storage
summary: CSI 与 FUSE 是同一套存储架构的两个阶段：CSI 负责启动 Mount Pod 并把目录挂进业务容器，FUSE 负责把容器里的文件读写交给 Mount Pod 中的 JuiceFS 进程
hidesummary: true
---

# JuiceFS CSI 挂载链路：从 PVC 绑定到 FUSE 读写

> CSI 与 FUSE 是同一套存储架构的两个阶段：CSI 负责启动 Mount Pod 并把目录挂进业务容器，FUSE 负责把容器里的文件读写交给 Mount Pod 中的 JuiceFS 进程。

[《Kubernetes 如何把存储挂载进容器：从 PVC 到 kubelet 挂载链路》](../../posts/kubernetes-storage-volume-csi/)和[《AI 存储中的 FUSE、CSI 与 Alluxio》](../../posts/ai-storage-fuse-csi-alluxio/)这两篇文章，其实讲的是**同一套存储架构的两个阶段**。

- **Kubernetes CSI** 解决的是：业务 Pod 启动时，如何获得一个可以访问 JuiceFS 的目录。
- **JuiceFS FUSE** 解决的是：业务进程访问这个目录时，如何真正读写底层存储。

而连接两者的关键，就是 **Mount Pod 中运行的 JuiceFS 用户态进程**。

## 一、整体架构图

结合前文的 JuiceFS + TiKV + SeaweedFS 架构，采用 JuiceFS CSI 的独立 Mount Pod 模式绘制。

![从 PV 与 PVC 绑定、节点 FUSE 挂载、容器目录映射，到训练进程通过内核访问 JuiceFS 的完整流程](../../assets/juicefs-pv-csi-fuse.png)

*橙色虚线表示挂载操作，蓝色实线表示运行时的 I/O 请求。*

## 二、第一阶段：Pod 启动，完成挂载

假设现在有一个 AI 训练 Pod，需要将 JuiceFS 挂载到容器的 `/data` 目录。

```yaml
volumeMounts:
  - name: training-data
    mountPath: /data

volumes:
  - name: training-data
    persistentVolumeClaim:
      claimName: juicefs-pvc
```

假设 PVC 和 PV 已经完成绑定，接下来会发生以下过程。

### ① kubelet 调用 CSI Node

Pod 被调度到 Node A 后，Node A 上的 kubelet 发现这个 Pod 需要使用 JuiceFS 卷，于是调用 JuiceFS CSI Node 插件的 `NodePublishVolume` 接口。

### ② CSI Node 创建 Mount Pod

CSI Node 在当前节点创建或者复用一个 Mount Pod。

**这个 Mount Pod 里面运行的，就是上一篇文章中提到的 JuiceFS FUSE 用户态进程。**

JuiceFS 官方的独立 Mount Pod 模式，就是通过 CSI Node 管理 Mount Pod 的生命周期。

### ③ JuiceFS 用户态进程执行 FUSE 挂载

Mount Pod 中的 JuiceFS 客户端执行类似下面的操作。

```bash
juicefs mount <META-URL> /jfs/volume-001
```

这里的路径仅用于举例。

这个操作会完成几件事情：

- 打开 `/dev/fuse`，建立与 Linux 内核的通信通道。
- 向内核注册 FUSE 文件系统挂载点。
- 初始化与 TiKV、SeaweedFS 的访问。
- 通过挂载传播机制，让宿主机能够看到这个挂载点。
- 持续运行，等待内核发送文件操作请求。

**到这里，JuiceFS 已经挂载到节点上了。**

### ④ 将节点上的挂载目录映射到业务容器

CSI Node 等待 Mount Pod 挂载成功后，通过 Bind Mount 将对应的卷目录绑定到 kubelet 管理的 Pod 卷路径，再由容器运行时挂载到容器内的 `/data`。

最终形成下面的关系。

| 所在位置 | 示例路径 | 作用 |
|---|---|---|
| Mount Pod | `/jfs/volume-001` | JuiceFS FUSE 挂载点 |
| 宿主机 | `/jfs/volume-001` | 通过挂载传播可见的挂载点 |
| kubelet 卷目录 | `/var/lib/kubelet/pods/<uid>/volumes/.../mount` | Bind Mount 目标 |
| 业务容器 | `/data` | 业务进程访问入口 |

这些路径是同一份文件系统或其子目录的不同访问入口。

**没有发生数据复制，也没有在业务容器中重新启动一个 JuiceFS 进程。**

## 三、第二阶段：Pod 运行，真正读写数据

现在训练 Pod 已经启动，训练程序执行：

```python
with open("/data/model.bin", "rb") as f:
    data = f.read()
```

这时就进入了[《AI 存储中的 FUSE、CSI 与 Alluxio》](../../posts/ai-storage-fuse-csi-alluxio/)所描述的 FUSE 工作流程。

以缓存未命中的读取为例，请求依次经过下面这些步骤。

1. **业务 Pod → Linux 内核**：训练进程发起 `open` / `read` 系统调用。
2. **Linux 内核**：VFS 识别出 `/data` 属于 FUSE 挂载点。
3. **Linux 内核 → Mount Pod 中的 JuiceFS**：内核通过 `/dev/fuse` 发送请求。
4. **JuiceFS → TiKV**：查询文件元数据及数据块映射，TiKV 返回元数据。
5. **JuiceFS → SeaweedFS**：读取对应数据块，SeaweedFS 返回文件数据。
6. **JuiceFS → Linux 内核**：通过 `/dev/fuse` 返回结果。
7. **Linux 内核 → 业务 Pod**：返回读取结果。

这里有一个非常重要的细节：

**业务 Pod 和 Mount Pod 虽然是两个不同的 Pod，但它们共享同一个宿主机的 Linux 内核。**

因此，业务 Pod 发起的文件系统调用，可以通过宿主机内核的 FUSE 模块，交给另一个 Pod 中的 JuiceFS 用户态进程处理。

这就是两篇文章真正衔接起来的地方。

## 四、为什么 JuiceFS 进程挂载完成后不能退出？

这是理解 FUSE 和 CSI 关系最关键的一点。

JuiceFS 用户态进程承担了两个职责。

| 职责 | 执行时间 | 工作内容 |
|---|---|---|
| 建立挂载 | 启动时 | 建立 FUSE 连接，注册文件系统挂载点 |
| 处理 I/O | 整个挂载生命周期 | 接收内核请求，处理文件读写、元数据和缓存 |

挂载完成之后，这个进程仍然需要常驻。

如果 Mount Pod 异常退出，业务 Pod 中的 `/data` 目录可能仍然存在，但文件访问可能阻塞或者报错。

JuiceFS CSI 也提供了 FUSE 文件描述符托管及 Mount Pod 恢复机制，以降低进程异常或升级带来的影响。

## 五、CSI 和 FUSE 到底谁参与数据读写？

| 组件 | 主要职责 | 参与常规文件读写 |
|---|---|:---:|
| PVC | 声明存储需求 | ❌ |
| PV | 描述存储资源 | ❌ |
| CSI Controller | 存储卷的创建、删除等管理 | ❌ |
| kubelet | 协调节点上的卷挂载与卸载 | ❌ |
| CSI Node | 管理 Mount Pod、挂载与绑定 | ❌ |
| Mount Pod | 承载 JuiceFS 客户端 | ✅ |
| Linux VFS | 文件系统调用分发 | ✅ |
| FUSE 内核模块 | 内核态与用户态通信 | ✅ |
| JuiceFS 用户态进程 | 实现文件系统逻辑 | ✅ |
| TiKV | 存储文件系统元数据 | ✅ |
| SeaweedFS | 存储实际文件数据块 | ✅ |

## 六、一句话总结

> **CSI 负责把 JuiceFS 用户态进程启动起来，并将它提供的文件系统挂载到业务容器；FUSE 负责让业务容器的文件读写请求通过 Linux 内核传递给这个用户态进程。**

所以，可以将两篇文章统一理解为两个平面：

- **控制面（Control Plane）**：Kubernetes、PV、PVC、kubelet、CSI，负责存储资源管理与挂载编排。
- **数据面（Data Plane）**：VFS、FUSE、JuiceFS、TiKV、SeaweedFS，负责实际文件读写。

**Mount Pod 中的 JuiceFS 客户端，由控制面负责启动和管理，在数据面持续提供文件系统服务。**

## 参考资料

- [JuiceFS CSI 驱动 · 架构与挂载方式](https://juicefs.com/docs/zh/csi/introduction/)
- [JuiceFS 博客 · 详解 JuiceFS CSI Driver 的 Sidecar 模式](https://juicefs.com/zh-cn/blog/usage-tips/explain-in-detail-juicefs-csi-driver-sidecar)
- [JuiceFS CSI 驱动 · 配置说明](https://juicefs.com/docs/csi/guide/configurations/)
- [JuiceFS 社区版 · 读写请求处理流程](https://juicefs.com/docs/zh/community/internals/io_processing/)
