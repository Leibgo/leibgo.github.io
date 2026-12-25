---
title: 从 PVC 到一次 read()：Kubernetes 里的 JuiceFS 是怎么跑起来的？
date: 2026-12-25
category: tech
topic: ai-storage
summary: 串联 PVC 绑定、CSI Node 创建 Mount Pod、FUSE 节点挂载与容器目录映射，讲清训练进程读写 JuiceFS 的完整链路与排障路径
hidesummary: true
---

# 从 PVC 到一次 read()：Kubernetes 里的 JuiceFS 是怎么跑起来的？

> 串联 PVC 绑定、CSI Node 创建 Mount Pod、FUSE 节点挂载与容器目录映射，讲清训练进程读写 JuiceFS 的完整链路与排障路径。

训练 Pod 的 YAML 里只写了一个 PVC 名称和一个挂载路径。容器启动之后，训练程序就可以直接打开 `/data/model.bin`。翻遍业务容器的启动脚本，却找不到一行 `juicefs mount`。

那谁执行了挂载？上一篇讲到的 FUSE 用户态进程又跑在哪里？

在[《Kubernetes 存储：Volume、PV、PVC 与 CSI》](../../posts/kubernetes-storage-volume-csi/)里，我们从 Kubernetes 的视角，讲到了卷如何交给容器使用。在[《AI 存储中的 FUSE、CSI 与 Alluxio》](../../posts/ai-storage-fuse-csi-alluxio/)里，我们从一次文件访问出发，讲到了内核如何把请求交给用户态进程。

这次把两条链路接起来。沿用前文的 JuiceFS + TiKV + SeaweedFS 架构，采用 JuiceFS CSI 的独立 Mount Pod 模式。训练程序直接访问 JuiceFS，暂不引入 Alluxio 缓存层。

## 一、先看全图：同一个进程，两个阶段

![从 PV 与 PVC 绑定、节点 FUSE 挂载、容器目录映射，到训练进程通过内核访问 JuiceFS 的完整流程](../../assets/juicefs-pv-csi-fuse.png)

*图 1 · 橙色虚线表示资源绑定和挂载操作，蓝色实线表示文件请求与响应。*

读图时可以先找到右侧的 **Mount Pod**。它和业务 Pod 在同一台 Worker Node 上，里面运行着 JuiceFS 客户端。

顺着橙色箭头看，JuiceFS 客户端建立了 FUSE 挂载。顺着蓝色箭头看，业务程序读写文件时，请求又回到了这个客户端。**挂载完成之后，JuiceFS 进程还要继续运行，因为它负责处理这个挂载点上的文件请求。**

接下来用一个训练任务走一遍。

## 二、PVC 已经 Bound，文件系统挂在哪里？

假设训练任务要从 `/data` 加载模型，再把训练结果写回同一个目录。Pod 的存储配置可以简化成下面这段。

```yaml
spec:
  containers:
    - name: trainer
      image: example/trainer:v1
      volumeMounts:
        - name: training-data
          mountPath: /data
  volumes:
    - name: training-data
      persistentVolumeClaim:
        claimName: training-pvc
```

从容器往回读，`mountPath` 指定容器内的入口 `/data`，`training-data` 把这个入口关联到 Pod 声明的卷，`claimName` 再把卷关联到 PVC。

假设 `training-pvc` 已经与 `juicefs-pv-01` 绑定，后者对应 JuiceFS 文件系统中的 `/datasets/train` 目录。到这里，Kubernetes 已经确定了该用哪份存储。

**仅凭 Bound，还无法回答文件系统挂在哪台机器上。** 举个例子，使用立即绑定策略时，即使训练 Pod 还没有创建，PVC 也可以处于 Bound 状态。连训练任务将在哪台机器上运行都还不知道，自然也就无法从这个状态判断节点挂载是否完成。

前文介绍过的两种供给方式，在这里汇合。

- **静态供给**。管理员提前准备存储目录并创建 PV，Kubernetes 为 PVC 匹配合适的 PV。
- **动态供给**。外部供给器（external-provisioner）调用 CSI Controller 的 `CreateVolume`。在常见的 JuiceFS 子目录模式下，驱动在已有文件系统中准备卷目录，供给器根据返回结果创建 PV，随后完成绑定。

如果 StorageClass 使用 `WaitForFirstConsumer`，绑定会结合使用该 PVC 的 Pod 的调度需求进行。无论采用哪种策略，等到 kubelet 为这个 Pod 挂载卷时，PVC 与 PV 的对应关系都已经确定。

## 三、第一次挂载：节点上的 FUSE 文件系统从哪里来？

假设训练 Pod 被调度到 Node A，这台节点上还没有可以复用的挂载。

### 3.1 kubelet 找到 CSI Node

Node A 上的 kubelet 根据 Pod 引用的 PVC 找到 PV，从 PV 的 CSI 配置中获知驱动名称和卷标识。准备把卷发布到 Pod 的目标路径时，kubelet 调用本机 JuiceFS CSI Node 的 `NodePublishVolume` 接口。

这里有一个容易混淆的地方。动态供给时，CSI Controller 已经为卷准备了目录。现在 kubelet 仍然需要调用 CSI Node，因为远端文件系统里有了这个目录，Node A 上的 Linux 内核还需要一个访问它的入口。

### 3.2 CSI Node 创建 Mount Pod

CSI Node 在 Node A 上创建 Mount Pod。这个 Pod 运行的 JuiceFS 客户端，就是前文讲 FUSE 时提到的用户态文件系统进程。

假设暂时把 Kubernetes 放到一边，在一台 Linux 机器上手动挂载 JuiceFS，操作大致如下。

```bash
juicefs mount <META-URL> /jfs/volume-001
```

这里用示意路径说明挂载关系。实际路径、认证信息和挂载选项由驱动配置决定。

客户端通过 `/dev/fuse` 与节点内核建立通信，完成 FUSE 挂载。挂载最初发生在 Mount Pod 的挂载命名空间中，借助挂载传播，宿主机也能看到这个挂载点。

**挂载传播解决了第一个跨容器问题。** Mount Pod 里执行的挂载，宿主机也能使用。接下来还要决定，业务容器能看到文件系统里的哪一部分。

## 四、第二次挂载：为什么业务容器里只看到 /data？

沿用上面的例子，假设第一次挂载暴露的是 JuiceFS 文件系统根目录，而这个 PV 只分配了其中的 `/datasets/train` 子目录。

CSI Node 等待挂载就绪后，把对应的子目录通过 Bind Mount 绑定到 kubelet 为业务 Pod 准备的卷路径。创建业务容器时，容器运行时再按照 `volumeMounts` 的声明，把这个卷路径挂到容器的 `/data`。

跟踪同一个模型文件，就能看清这些路径的关系。

| 从哪里看 | 同一个文件的路径 |
| --- | --- |
| JuiceFS 文件系统内部 | `/datasets/train/model.bin` |
| Node A 上的 FUSE 挂载点下 | `/jfs/volume-001/datasets/train/model.bin` |
| kubelet 为业务 Pod 准备的卷目录下 | `<Pod 卷路径>/model.bin` |
| 训练容器内部 | `/data/model.bin` |

这也解释了为什么训练代码里看不到 `/datasets/train`。容器的 `/data` 已经对应这个子目录，程序只需要写出相对它的文件名。

这里说的**两次挂载**，是按用途划分的两个阶段。第一次通过 FUSE 建立文件系统访问能力，第二次把选定的目录交给业务容器。底层可能涉及挂载传播、Bind Mount 和容器运行时的多次挂载操作。目录映射本身不会复制模型文件，也不需要在训练容器里再启动一个 JuiceFS 客户端。

## 五、一次 read()，怎么就到了另一个 Pod？

现在训练进程执行下面的代码，读取模型文件开头的 1 MiB。

```python
with open("/data/model.bin", "rb") as model:
    header = model.read(1024 * 1024)
```

业务 Pod 和 Mount Pod 各自看到的目录可以不同，但它们共享 Node A 的 Linux 内核。前面建立的目录映射一直指向同一个 FUSE 文件系统，内核能够据此找到对应的 FUSE 连接。

以相关缓存都未命中的情况为例，忽略预读和并发请求，整个过程可以分成五步。

1. **解析路径。** 训练进程打开文件，内核的虚拟文件系统（VFS）沿着 `/data` 查找 `model.bin`，识别出它属于前面挂载的 FUSE 文件系统。
2. **交给用户态。** 对于需要客户端处理的查找、打开和读取操作，内核 FUSE 模块通过相应的 FUSE 连接发送请求。Mount Pod 中的 JuiceFS 进程通过 `/dev/fuse` 接收请求。
3. **查询元数据。** JuiceFS 从 TiKV 获取目录项、文件属性以及所需文件区间对应的数据块信息。
4. **读取内容。** JuiceFS 根据映射关系，从 SeaweedFS 对象存储中读取相应的数据块，取出应用需要的字节。
5. **返回结果。** JuiceFS 通过 FUSE 将结果交回内核，训练进程拿到读取的数据。

这里没有业务 Pod 主动连接 Mount Pod 的网络请求。两个进程之间传递文件请求的是节点内核。真正需要通过网络访问 TiKV 和 SeaweedFS 的，是 JuiceFS 客户端。

再读一次相同的数据，路径可能更短。命中内核页缓存时，内核可以直接返回数据。命中 JuiceFS 客户端的数据缓存时，客户端也可以省去相应的对象存储读取。因此，应用调用一次 `read()`，不能直接换算成一次 TiKV 查询和一次 SeaweedFS 下载。

## 六、训练完成后，写入 checkpoint 又发生了什么？

假设训练程序要把已经序列化好的模型参数 `checkpoint_bytes` 写入新文件。

```python
import os

with open("/data/checkpoint.bin", "wb") as checkpoint:
    checkpoint.write(checkpoint_bytes)
    checkpoint.flush()
    os.fsync(checkpoint.fileno())
```

写入与读取共用同一套挂载关系。区别在于，客户端要同时处理新产生的文件内容，以及这些内容在文件中的位置。

以 JuiceFS 社区版默认未开启客户端 `writeback` 的情况为例，简化后的流程如下。

1. 创建文件时，JuiceFS 在 TiKV 中建立目录项和文件元数据。
2. 写请求经内核和 FUSE 到达客户端，客户端先在内存缓冲区中组织数据。
3. 刷写时，客户端将数据拆分成块并上传到 SeaweedFS，再把相应的文件区间与数据块映射更新到 TiKV。
4. 应用调用 `fsync()` 时，等待文件系统完成相应的同步操作，并检查是否有错误。

这里特意写出了 `flush()` 和 `fsync()`。前者把 Python 自己缓冲的数据交给操作系统，后者向文件系统请求同步。**单看一次 `write()` 成功返回，还无法断定 checkpoint 已经完整上传到对象存储。** 如果启用了客户端 `writeback`，还需要结合本地缓存和异步上传策略判断远端持久化进度。

## 七、把流程倒过来看：为什么 PVC 正常，训练任务却读不到数据？

假设训练任务报错，第一眼看到 PVC 仍然是 Bound。沿着前面这张图，可以继续缩小排查范围。

| 现象 | 优先检查 | 想确认的问题 |
| --- | --- | --- |
| PVC 一直 Pending | PVC 事件、StorageClass、供给器 | 在等待消费它的 Pod，还是供给或匹配失败？ |
| PVC 已 Bound，Pod 出现 FailedMount | Pod 事件、对应节点的 CSI Node 和 Mount Pod 日志 | 客户端是否启动，FUSE 挂载和卷路径绑定是否成功？ |
| 容器已启动，目录里没有预期文件 | 容器挂载信息、PV 对应子目录、应用使用的路径 | 容器看到的是否就是训练数据所在的目录？ |
| 原本读写正常，运行中突然卡住 | Mount Pod 状态、FUSE 连接、TiKV 和 SeaweedFS 的延迟与错误 | 请求停在客户端、元数据查询，还是数据块访问？ |

这时再回头看开头的问题，答案就清楚了。训练容器里找不到 `juicefs mount`，因为 CSI Node 已经安排同一节点上的 Mount Pod 执行了挂载。训练程序随后每次访问 `/data`，内核都能沿着已有的挂载关系找到对应的文件系统，无须重新向 Kubernetes 查询 PVC。

**PVC 绑定确定用哪份存储，FUSE 挂载让节点能访问它，目录映射决定容器从哪里看到它。等训练程序真正开始读写，接手请求的仍是建立挂载的那个 JuiceFS 客户端。**

## 参考资料

- [Kubernetes · Persistent Volumes](https://kubernetes.io/docs/concepts/storage/persistent-volumes/)
- [Kubernetes · Storage Classes 与卷绑定模式](https://kubernetes.io/docs/concepts/storage/storage-classes/#volume-binding-mode)
- [JuiceFS CSI 驱动 · 架构与挂载方式](https://juicefs.com/docs/zh/csi/introduction/)
- [JuiceFS 社区版 · 读写请求处理流程](https://juicefs.com/docs/zh/community/internals/io_processing/)
- [JuiceFS 社区版 · 缓存](https://juicefs.com/docs/zh/community/guide/cache/)
