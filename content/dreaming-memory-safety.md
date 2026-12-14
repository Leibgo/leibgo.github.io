---
title: dsh-dreaming-memory：中断、审计与预算熔断(2)
date: 2026-12-14
category: tech
topic: agent
summary: 给空闲跑的记忆整理任务装三道闸：批次边界中断、费用熔断和审计日志，停得下来、算得清、查得到
cover: dreaming-memory-safety.png
---

> **摘要**：上一篇把记忆整理的链路跑通了，这一篇补运行安全。pipeline 现在可以从 UI 中断、按费用和请求次数熔断、把每次 run 记进 `store/audit.jsonl`。三件检查都挂在批次边界，共用「不推进 cursor、下次续跑」的停止语义。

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

并发保护：一个 run 在跑时，第二次触发直接返回错误。两个 pipeline 同时写 `index.json` 会互相覆盖，比等待更糟。

## 测试锁住了什么

`tests/test_safety.py` 有 16 个用例，整个仓库 88 个全部通过。几个关键的：

- 中断信号文件写入后，pipeline 在批次边界停下，已写入的记忆保留。
- 费用上限和请求次数上限分别能触发熔断，阈值以下不触发。
- 熔断发生在 run 中途时，`RunResult.aborted_reason` 有值，`success` 为 false。
- 审计日志能写入、能按状态查询、能算累计统计；中断的 run 带 `aborted_reason`。
- 没配 budget 时，token 仍然被统计，只是费用为 0。
- `build_pipeline` 会把三个安全组件都装进 pipeline。

## 还没解决

- **预算是单次 run 的**，不是滚动窗口。空闲调度反复触发，每次都有新额度，一天跑十次就花十份。合理的做法是启动前查最近 24 小时的审计记录，累计超限就不启动。
- **崩溃会丢审计行**：记录在 run 结束时才落盘，进程被 SIGKILL 或 Python 异常退出，这一行就没了。改成 run 开始时先写一行 `started`，结束时补一行 `finished`，读取时按 `run_id` 合并，能补上这个缺口。
- **中断只在持有子进程句柄时可靠**。插件重启后句柄丢了，停止接口只能写信号文件，没法等进程退出。信号文件仍然有效，只是 UI 拿不到完成态。
- **中断计入失败统计**，前面提过，统计口径需要拆开。

运行安全决定了一个后台任务能不能被信任。能停、能算、能查之后，才谈得上把它交给空闲调度。

## 参考资料

- [dsh-dreaming-memory 仓库](https://github.com/Leibgo/dsh-dreaming-memory)
- [上一篇：dsh-dreaming-memory 给 Agent 装上离线长期记忆](../dreaming-memory/)
- [songe · A training engine for your local model](https://github.com/sous-labs/songe)
