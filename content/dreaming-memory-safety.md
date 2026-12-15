---
title: dsh-dreaming-memory：给后台记忆整理加上中断、费用熔断与审计日志(2)
date: 2026-12-14
category: tech
topic: agent
summary: 给空闲跑的记忆整理任务装三道闸：批次边界中断、费用熔断和审计日志，停得下来、算得清、查得到
cover: dreaming-memory-safety.png
---

> **摘要**：给 dreaming-memory 的 Agent 离线记忆整理流水线增加批次边界中断、Token 预算熔断、jsonl 审计日志，支持安全后台自动跑；

[上一篇](../dreaming-memory/) 我们打通了Agent离线记忆整理的完整执行链路。但当时的流水线有个硬伤：一旦启动就会一口气跑完，中途没有可靠的停止手段。后续这套任务要交给系统空闲调度自动运行——用户不在、后台悄悄跑、不断调用外部LLM接口、还会直接修改本地记忆文件。放任这样裸跑风险很高。

想要放心把任务交给后台自动执行，必须解决三件事：**任务能不能安全停下、开销能不能可控、做过什么能不能事后追溯**。而这三个能力，我们全部挂载在**批次处理边界**上实现，统一采用“不移动游标，下次任务接着继续跑”的恢复逻辑。

## 从“能跑通”到“可以放心后台自动跑”

旧流水线可以读取会话日志、抽取记忆、写入本地索引，但没有刹车机制。直接杀掉进程并不是稳妥方案：记忆索引`index.json`是覆盖重写，如果写入中途强制杀死进程，会产生损坏的半截JSON文件；同时处理到哪一批、哪些数据已经处理完成，也没有明确的记录点。

后台自动运行会面临三个现实问题：
1. **可中断**：粗暴杀进程容易弄坏本地数据，中断必须落在安全的状态点，支持断点续跑。
2. **成本可控**：流水线依赖外部LLM接口，按Token计费。夜间自动批量执行，几十次接口调用累积起来会产生不可预知开销。
3. **可追溯审计**：当某次任务跑了很久，我们需要知道它到底做了什么。只靠终端日志不行，进程重启日志就全部丢失。

这三个诉求，最终收敛到同一个位置：**每一批次处理完成的边界点**。

## 在批次边界实现安全中断

流水线的最小处理单元是批次：读取一批聊天消息、抽取记忆、写入`index.json`、向前推进读取游标cursor。这四步中间不存在安全可恢复的中间状态，因此所有安全校验，只能放在每一批次处理完毕之后。

核心执行逻辑简化如下：
```python
# core/pipeline.py，每一批处理完成后
self._record_batch_usage()

if batch_memories:
    self._write_batch(batch_memories, result)

# --------批次边界安全校验--------
if self.interrupt and self.interrupt.check():
    raise _AbortRun(f"interrupted: {self.interrupt.reason()}")

if self.budget:
    tripped, trip_reason = self.budget.check()
    if tripped:
        raise _AbortRun(trip_reason)

self._advance_cursor(session, batch_msgs)
```

校验放在**写入记忆之后、更新游标之前**，采用至少一次(at‑least‑once)语义：当前批次记忆已经落地写入文件，但游标不向前移动。下次任务启动，会重新读取这一批消息再次处理。

这里会多消耗一次LLM调用，但保证不会漏掉任何一批数据。重复处理不会产生重复记忆：记忆ID由`类型:内容`做哈希生成，相同内容得到相同ID；写入逻辑按ID做覆盖更新，只会合并来源引用，不会重复新增记忆。

代码里区分两类异常：
- LLM接口重试耗尽属于业务失败，写入错误日志`errors`；
- 用户手动中断、费用触达上限属于**计划内停止**，只记录`aborted_reason`，不算程序故障。

这样审计日志就可以清晰区分：是程序跑崩了，还是人为/预算触发主动停止。

## 停止按钮：信号文件 + 信号优雅终止 + 超时兜底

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

早期版本逻辑写反了：先发信号再写中断文件，信号处理器还没来得及检查标记，进程就直接终止，“批次边界停止”完全沦为注释。调整顺序后才真正做到先礼后兵。

中断残留文件会被两处清理：Node启动子进程前删除一次；Python流水线run函数启动开头再删一次。防止上一次崩溃遗留信号，导致下一次任务刚启动就直接退出。

## 费用熔断：把Token消耗从LLM响应里捞出来统计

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

## 审计日志：用jsonl完整记录每一次任务运行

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

目前还有一处小瑕疵：被中断的进程退出码返回1，统计计数会把中断算进失败数量；想要精确区分，业务代码需要额外读取`aborted_reason`字段，这是后续迭代要修复的点。

前端面板读取审计日志，直接在JS读取解析文件，不调用Python的查询接口。避免为了查看历史记录，还需要保证Python虚拟环境完整可用。代价是查询逻辑在JS和Python两份代码都要维护，后续修改字段时两处都需要同步更新。

## UI面板能力与并发保护

安全配置页提供四项输入：单次运行费用上限、最大请求次数、输入token单价、输出token单价，留空代表无限制，配置直接写入`config.yaml`。

停止按钮多状态交互：空闲状态禁用；任务运行中可以点击；点击后切换为「停止中…」；接口会等待子进程真正结束再返回状态，所以不会点击瞬间就复原按钮，要等到批次跑完或者超时兜底完成。

审计日志页支持时间、运行状态过滤；费用统计页面基于同一份audit.jsonl，统计多轮任务累计token、调用次数、总开销与平均开销。

并发保护：同一个时刻只允许一个记忆整理任务运行，重复触发直接返回报错。防止多个pipeline同时读写`index.json`，发生文件互相覆盖损坏数据。

## 测试覆盖

`tests/test_safety.py`一共16个用例，仓库全部88个单元测试通过，重点校验场景：
1. 写入中断信号文件，流水线会在批次边界停下，已经写入的记忆不会丢失；
2. 费用上限、请求次数上限都可以正常触发熔断，阈值以内不会误触发；
3. 中途熔断时`aborted_reason`正常赋值，success标记为false；
4. 审计日志写入、状态筛选、费用统计逻辑正常，中断任务会记录停止原因；
5. 没有开启budget组件时，token用量依旧统计，仅费用计算归零；
6. 组装pipeline时，中断、预算、审计三个安全组件会被正确加载。

## 当前尚未解决的问题

1. **预算只针对单次任务运行，不是滚动窗口**。空闲调度反复启动任务，每次都会重新获得完整额度。理想方案：任务启动前读取审计日志，统计过去24小时累计开销，如果超限就直接拒绝启动。
2. **进程崩溃会丢失审计记录**：审计行是任务结束才写入。进程被SIGKILL杀死、程序异常崩溃，本次运行记录直接消失。改进思路：任务开始先写一条启动记录，结束再补完成记录，读取时按run_id合并两条记录。
3. **插件重启后停止能力降级**：主进程丢失子进程句柄，停止按钮只能写磁盘信号文件，没法等待进程退出，UI拿不到任务结束状态；但信号文件机制依旧可以生效。
4. **统计口径问题：中断运行被计入失败统计，需要拆开计数逻辑。**

后台任务想要可靠，离不开三件基础能力：**停得掉、算得清、查得到**。补齐这些安全机制之后，记忆整理任务才可以真正交给系统空闲调度自动运行。

---

## 从能跑，到敢让它自己跑

[上一篇](../dreaming-memory/) 结尾留了一个尴尬状态：pipeline 已经能读日志、抽取、写记忆，但一旦触发就会一直跑到结束，中间没有刹车。触发方式目前是插件面板上的按钮，以后要接空闲调度，这个问题只会更明显——用户不在电脑前，任务自己启动、自己调外部 API、自己改文件。

不需要假设真的跑飞过。只要这三件事同时成立，它就必须能停、能算、能查：

- **能不能停**：kill 进程不是答案。`index.json` 是截断后重写的，写到一半被打断就是半截 JSON；停在哪个 cursor、哪些批次算完成，也需要有明确的落点。
- **花多少**：pipeline 调的是外部 LLM，按 token 计费。一次夜间 run 可能有几十次调用，成本不记在任何地方。
- **干了什么**：事后想问「上次为什么跑了四十分钟」，只剩终端日志，重启就没了。

三个问题看起来分散，答案却收敛到同一个位置：批次边界。

## 停在批次边界

pipeline 的时间单位是 batch：读一批消息、抽一批记忆、写一次 `index.json`、推一次 cursor。这四步之间没有可恢复的中间态，所以检查只能放在它们之间。

```python
# core/pipeline.py，每批写完之后
self._record_batch_usage()

if batch_memories:
    self._write_batch(batch_memories, result)

# 批次边界检查
if self.interrupt and self.interrupt.check():
    raise _AbortRun(f"interrupted: {self.interrupt.reason()}")

if self.budget:
    tripped, trip_reason = self.budget.check()
    if tripped:
        raise _AbortRun(trip_reason)

self._advance_cursor(session, batch_msgs)
```

检查放在写之后、推 cursor 之前，语义是 at-least-once：这一批的记忆已经进 `index.json`，但 cursor 不动，下次 run 会把同一批消息重读一遍。多花一次 LLM 调用的钱，换「不漏一批」。

重读不会写重复记忆。`id = hash(type:content)`，同样的内容抽出来还是同一个 id，writer 按 id 覆盖更新，去重器把 `source_refs` 合并。代价是一次多余的抽取，收益是中断点永远落在可解释的状态上。

`_AbortRun` 和 LLM 报错分开处理。LLM 重试耗尽属于失败，要记 `errors`；中断和熔断属于「按计划停下」，只记 `aborted_reason`。这个区分直接决定了审计日志里能不能分清「出事了」和「我叫它停的」。

## 停止按钮：信号文件加宽限期

停止操作分三层，按顺序执行：

1. 往 `store/.interrupt` 写一个文件，内容带 Node 进程的 pid。
2. 给 Python 子进程发 SIGTERM。
3. 十秒内没退出，补一刀 SIGKILL。

用文件而不是别的通道，因为 Node 和 Python 之间只共享 store 目录。子进程句柄在 Node 手里，插件重启或面板刷新后就没了，文件还在。它也足够直白：`ls store/` 能看到，删掉就恢复，出问题好排查。

SIGTERM 这一层需要解释。Python 默认收到 SIGTERM 直接终止，不执行 `finally`。如果那一刻正好在 `json.dump(index.json)`，文件就被截断。所以入口脚本先接管信号：

```python
def _on_sigterm(signum, frame):
    log.warning("received SIGTERM, finish current batch then stop at next boundary")

signal.signal(signal.SIGTERM, _on_sigterm)
```

handler 只打日志，不退出。当前批次继续跑完，pipeline 在下一个边界看到 `.interrupt`，自己停下来。十秒是宽限期的上限，卡在慢 LLM 调用里到不了边界时，SIGKILL 兜底。

第一版实现里这两步是反的：写完信号立刻 SIGTERM，信号还没来得及被检查，进程已经被砍了。那个版本等于把「批次边界停止」写在了注释里。现在的顺序把「先礼后兵」真正执行出来。

中断文件在两个地方清理：Node 启动子进程之前删一次，pipeline 的 `run()` 开头再删一次。任何一侧崩溃留下的残留文件，都会让下一次 run 一启动就退出。

## 费用：把 usage 从响应里带回来

之前 LLM 客户端的 `complete()` 返回字符串，token 用量在 HTTP 响应里，被直接丢掉。要算钱，就得把 usage 和文本一起带回来：

```python
@dataclass
class LLMResponse:
    text: str
    usage: dict = field(default_factory=dict)

    def __str__(self) -> str:
        return self.text
```

`__str__` 让旧的调用点不用改：extractor 里 `raw = resp.text if isinstance(resp, LLMResponse) else str(resp)`，兼容两种返回。没有直接返回 `(text, usage)` 元组，原因是解包失败很安静，`raw` 会变成整个元组再被 `str()` 成一段没用的文本，报错点会漂到 JSON 解析那里。

Extractor 每批累加 `prompt_tokens`、`completion_tokens` 和调用次数。pipeline 每次把累计值减去上一次记录的值，得到增量，喂给 `BudgetTracker`：

```python
cur = self.extractor.usage_accum
delta = {k: cur[k] - self._last_usage[k] for k in cur}
delta_calls = self.extractor.call_count - self._last_call_count
for _ in range(delta_calls):
    self.budget.record(
        prompt_tokens=delta["prompt_tokens"] // delta_calls,
        completion_tokens=delta["completion_tokens"] // delta_calls,
    )
```

为什么要绕这一圈，而不是让 extractor 直接调 `budget.record()`？因为 budget 是可选组件，extractor 不该知道它的存在。pipeline 负责在两个独立组件之间同步账本，这样单独用 extractor 或单独用 budget 都能跑。

费用按配置单价算：

```yaml
budget:
  budget_limit: 1.0            # 单次 run 费用上限，空=不限
  max_requests_per_run: 100    # 单次 run 请求次数上限，空=不限
  input_price_per_1m: 0.14
  output_price_per_1m: 0.28
```

单价没写死任何一家模型的价格，两个 `*_price_per_1m` 需要手动填。填 0 时费用恒为 0，`budget_limit` 这道闸就等于没装。这是个真实的坑：默认配置里单价是 0，想靠费用闸门兜底的人会发现它从不触发。所以真正默认生效的是 `max_requests_per_run`，按次数拦，不依赖价格表。

熔断检查在批次边界，意味着上限是软额度：单个批次可能把花费推过线，最多超一批。要硬保证，得在每次请求前用 tokenizer 预估下一批的输入长度，或者把检查下沉到客户端里。对空闲任务来说，多一批的误差可以接受，代码复杂度不值得。

## 审计日志：一行一次 run

每次 run 结束往 `store/audit.jsonl` 追加一行：

```json
{"run_id":"20261214T021501-7f3a9c21","started_at":"2026-12-14T02:15:01+00:00",
 "duration_seconds":42.1,"sessions_read":3,"messages_read":120,"batches_processed":8,
 "llm_calls":8,"prompt_tokens":51200,"completion_tokens":6100,"total_tokens":57300,
 "cost":0.0123,"items_extracted":24,"accepted":18,"conflicts":1,
 "success":false,"aborted_reason":"budget_limit exceeded: cost $1.0021 >= limit $1.0000",
 "errors":[]}
```

选 jsonl 是因为追加写最省事：一行一条，`tail`、`grep`、流式读都可以；某一行写坏了只影响那一行，查询时 `json.loads` 失败就跳过，不会让整个文件报废。

`success` 的定义是「没有 errors 且没有被中断」。被用户按停的 run 不记成失败，`aborted_reason` 单独存，UI 的筛选按成功、失败、中断三档分开。当前还有一个不一致：中断的 run 退出码是 1，累计统计里的 `failed_count` 会把它算进去，要精确区分得再看 `aborted_reason`。这是下一版要收的尾。

面板读日志不复用 Python 的 `AuditLogger.query()`，直接在 JS 里读文件、解析、过滤。插件可能没建 `.venv`，为了看一眼历史去拉一个 Python 进程不划算。代价是查询逻辑有两份实现，改字段时要同步两处。

## 面板上的三个入口

「运行安全」标签页放四个输入框：费用上限、请求次数上限、输入单价、输出单价。留空表示不限，保存时同步写进 `config.yaml`。

停止按钮有四个状态：空闲时禁用，run 中可点，点击后变成「停止中…」，进程退出后恢复。停止接口要等子进程真正退出才返回，所以「停止中」会持续到批次跑完或宽限期结束，不是点完就立刻消失。

「审计日志」和「费用统计」两个标签页从同一份 `audit.jsonl` 取数。审计页按状态和时间过滤，费用页累计最近 N 次 run 的 token、调用次数、总费用和平均费用。

运行安全决定了一个后台任务能不能被信任。能停、能算、能查之后，才谈得上把它交给空闲调度。

## 参考资料

- [dsh-dreaming-memory 仓库](https://github.com/Leibgo/dsh-dreaming-memory)
- [上一篇：dsh-dreaming-memory 给 Agent 装上离线长期记忆](../dreaming-memory/)
- [songe · A training engine for your local model](https://github.com/sous-labs/songe)
