---
title: dsh-dreaming-memory：给后台记忆整理加上中断、费用熔断与审计日志(2)
date: 2026-12-14
category: tech
topic: dsh
summary: 给空闲跑的记忆整理任务装三道闸：批次边界中断、费用熔断和审计日志，停得下来、算得清、查得到
hidesummary: true
---

> **摘要**：给 dreaming-memory 的 Agent 离线记忆整理流水线增加批次边界中断、Token 预算熔断、jsonl 审计日志，支持安全后台自动跑。

[上一篇](../dreaming-memory/) 我们打通了 Agent 离线记忆整理的完整执行链路。但当时的流水线有个硬伤：一旦启动就会一口气跑完，中途没有可靠的停止手段。后续这套任务要交给系统空闲调度自动运行——用户不在、后台悄悄跑、不断调用外部LLM接口、还会直接修改本地记忆文件。放任这样裸跑风险很高。

想要放心把任务交给后台自动执行，必须解决三件事：**任务能不能安全停下、开销能不能可控、做过什么能不能事后追溯**。而这三个能力，我们全部挂载在**批次处理边界**上实现，并遵循同一条恢复原则：**已经提交的批次不回退，停止只影响还没开始的批次**。

## 1. 从“能跑通”到“可以放心后台自动跑”

旧流水线可以读取会话日志、抽取记忆、写入本地索引，但没有刹车机制。直接杀掉进程并不是稳妥方案：记忆索引`index.json`是覆盖重写，如果写入中途强制杀死进程，会产生损坏的半截JSON文件；同时处理到哪一批、哪些数据已经处理完成，也没有明确的记录点。

后台自动运行会面临三个现实问题：

1. **可中断**：粗暴杀进程容易弄坏本地数据，中断必须落在安全的状态点，支持断点续跑。
2. **成本可控**：流水线依赖外部LLM接口，按Token计费。夜间自动批量执行，几十次接口调用累积起来会产生不可预知开销。
3. **可追溯审计**：当某次任务跑了很久，我们需要知道它到底做了什么。只靠终端日志不行，进程重启日志就全部丢失。

这三个诉求，最终收敛到同一个位置：**每一批次处理完成的边界点**。

![dsh-dreaming-memory 运行安全层：中断信号、预算熔断与审计日志挂在批次边界](../../assets/dreaming-memory-safety.png)

## 2. 在批次边界实现安全中断

流水线的最小处理单元是批次：读取一批聊天消息、抽取记忆、写入`index.json`、向前推进读取游标cursor。这四步中间不存在安全可恢复的中间状态，所以安全校验只能放在每一批次处理完毕之后。剩下的就是一个纯粹的先后顺序问题：**游标到底在校验之前推进，还是之后？**

核心执行逻辑简化如下：

```python
# core/pipeline.py，每一批处理完成后
self._record_batch_usage()

if batch_memories:
    self._write_batch(batch_memories, result)

# 这一批已经完整处理并写入，先推进 cursor
self._advance_cursor(session, batch_msgs)

# --------批次边界安全校验--------
if self.interrupt and self.interrupt.check():
    raise _AbortRun(f"interrupted: {self.interrupt.reason()}")

if self.budget:
    tripped, trip_reason = self.budget.check()
    if tripped:
        raise _AbortRun(trip_reason)
```

最早我们是把校验放在**写入记忆之后、更新游标之前**，走至少一次(at‑least‑once)语义：记忆已经落地写入文件，但游标不向前移动，下次任务启动会重新读取这一批消息再处理一遍。好处是不会漏掉任何一批数据，坏处是每次停止都要白跑一批——包括那批明明已经认认真真写完的。

所以最终把顺序调了过来：**先提交、再校验**。写入记忆和推进游标一起构成这一批的提交点，中断检查和预算熔断都发生在提交之后。停止信号因此只作用于还没开始的批次，已提交的批次既不重跑也不回退。这样做也有代价：触发熔断的那一批本身是跑完才被发现的，所以预算可能多超出一批的用量；换来的是重启后不会重复付费。

代码里区分两类结局：

- LLM接口重试耗尽属于业务失败：游标停在上一批，下次重跑会重新读取这一批消息，并写入错误日志`errors`；
- 用户手动中断、费用触达上限属于**计划内停止**：批次已经提交，只记录`aborted_reason`，不算程序故障。

真正的至少一次语义因此只保留在异常路径上，计划内停止走的是“提交即完成”。重跑之所以安全，靠的是写入侧的幂等：记忆ID由`类型:内容`做sha256哈希生成，相同内容永远得到相同ID；写入逻辑按ID做覆盖更新，只会合并来源引用，不会重复新增记忆。

这样审计日志就可以清晰区分：是程序跑崩了，还是人为/预算触发主动停止。

## 3. 停止按钮：信号文件 + 信号优雅终止 + 超时兜底

整套停止逻辑分三层，按顺序执行：

1. 在共享目录`store/`生成中断信号文件`.interrupt`，写入对应子进程PID；
2. 向Python子进程发送`SIGTERM`优雅终止信号；
3. 如果10秒宽限期过后进程还没退出，发送`SIGKILL`强制杀死。

之所以用文件作为中断信号，是因为Node主进程与Python子进程只共享store目录。如果插件页面刷新、主进程重启，子进程句柄会丢失，但磁盘上的信号文件依然保留；排查问题也很直观，直接看目录文件，删除文件就清除中断标记。

这里有个坑：Python默认收到`SIGTERM`会直接退出，不会执行`finally`清理逻辑。如果刚好卡在写JSON文件时收到信号，会直接把文件写坏。

因此我们提前注册信号处理器：收到`SIGTERM`只打印警告日志，不立刻退出，让当前批次完整跑完，等待流水线走到下一个批次边界检测中断标记再主动退出。

```python
def _on_sigterm(signum, frame):
    log.warning("received SIGTERM, finish current batch then stop at next boundary")

signal.signal(signal.SIGTERM, _on_sigterm)
```

10秒是最大等待时间。万一LLM接口调用长时间卡住，永远走不到批次边界，就靠`SIGKILL`兜底杀掉进程。

中断残留文件会被两处清理：Node启动子进程前删除一次；Python流水线run函数启动开头再删一次。防止上一次崩溃遗留信号，导致下一次任务刚启动就直接退出。

## 4. 费用熔断：把Token消耗从LLM响应里捞出来统计

原先LLM客户端`complete()`只返回文本字符串，HTTP响应里的token用量直接被丢弃，完全无法统计开销。

我们封装`LLMResponse`数据结构，同时返回文本内容和用量统计；重写`__str__`，老代码不用大规模改动即可兼容：

```python
@dataclass
class LLMResponse:
    text: str
    usage: dict = field(default_factory=dict)

    def __str__(self) -> str:
        return self.text
```

> 没有选择返回`(text, usage)`元组，是因为解包出错时不会抛出明显异常，会把整个元组转字符串传给上层，故障会漂移到JSON解析阶段，排查极其麻烦。

Extractor抽取模块会累计每一批的prompt、completion token和调用次数。流水线计算本次运行相比上一次记录的增量，交给预算跟踪组件BudgetTracker。

> 不直接让Extractor调用budget接口：预算是可关闭的可选组件，抽取逻辑不应该感知预算模块的存在。由pipeline作为中间层同步数据，保证两个组件可以独立使用。

预算相关配置写在配置文件：

```yaml
budget:
  budget_limit: 1.0       # 单次任务费用上限，留空代表不限制
  max_requests_per_run: 100 # 单次任务最大请求数，留空代表不限制
  input_price_per_1m: 0.14
  output_price_per_1m: 0.28
```

单价不会硬编码在代码内，需要使用者手动填写。如果单价填0，费用判断逻辑直接失效。**这是一个容易踩的坑**：默认配置单价为0，此时费用熔断永远不会触发。所以默认启用请求次数上限作为兜底防护，不依赖价格配置。

熔断校验依然放在批次边界，这属于软限制：某一个批次调用可能会轻微超出预算阈值，最多多跑一批。如果要做到绝对不超预算，就需要在发起请求前用tokenizer预估输入长度，把检查下沉到LLM客户端。对于后台空闲任务，轻微超支的代价可以接受，没必要增加大量代码复杂度换取硬限制。

## 5. 审计日志：用jsonl完整记录每一次任务运行

每次任务结束，向`store/audit.jsonl`追加一行JSON记录。示例如下：

```json
{"run_id":"20261214T021501-7f3a9c21","started_at":"2026-12-14T02:15:01+00:00",
"duration_seconds":42.1,"sessions_read":3,"messages_read":120,"batches_processed":8,
"llm_calls":8,"prompt_tokens":51200,"completion_tokens":6100,"total_tokens":57300,
"cost":0.0123,"items_extracted":24,"accepted":18,"conflicts":1,
"success":false,"aborted_reason":"budget_limit exceeded: cost $1.0021 >= limit $1.0000",
"errors":[]}
```

选用jsonl格式的理由：追加写入简单高效；可以直接用`tail`、`grep`做命令行排查；某一行损坏只会影响单条记录，不会破坏整个审计文件，读取的时候捕获解析异常跳过坏行即可。

字段语义：

- `success` = 没有业务错误、也没有被中断；
- 用户手动停止、预算熔断，`success=false`，具体原因存放在`aborted_reason`，`errors`数组为空；
- UI层面按「成功 / 失败 / 被中断」三档做筛选展示。

后台任务想要可靠，离不开三件基础能力：**停得掉、算得清、查得到**。补齐这些安全机制之后，记忆整理任务才可以真正交给系统空闲调度自动运行。

## 6. 参考资料

- [上一篇：dsh-dreaming-memory 给 Agent 装上离线长期记忆](../dreaming-memory/)
- [下一篇：用本地 Embedding 把记忆召回升级到混合检索](../dreaming-memory-hybrid-recall/)
- [songe · A training engine for your local model](https://github.com/sous-labs/songe)

***
