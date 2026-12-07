---
title: Agent 能力栈中的Tool、MCP与Skill
date: 2026-12-07
category: tech
topic: agent
summary: Tool、MCP 与 Skill：抽象分层与规模化机制
cover: agent-capability-stack-diagram.png
---
# Agent 能力栈中的 Tool、MCP 与 Skill：抽象分层与规模化机制

## 1. 概述

在 Agent 系统中，Tool 与 Skill 是两种不同的抽象。Tool 提供具体执行能力，Skill 封装完成某类任务所需的流程、知识和资源。二者并非同一层级上的替代关系，而是 Agent 能力栈中不同层次的构成要素。引入 MCP 后，可以形成更清晰的三层结构：Tool 定义单个执行动作的契约，MCP 定义工具如何被标准化地发现、连接和调用，Skill 定义在何种流程和知识框架下组合使用这些能力。

随着工具生态扩大，工具数量、工具定义体积和中间结果规模都会持续增长。若仍采用“全量暴露工具定义 + 逐次自然语言推理调用”的方式，上下文开销和工具选择错误会随之线性上升。因此，Tool Registry、Dynamic Discovery、Progressive Disclosure 和 Programmatic Tool Calling 成为维持系统可运行性的关键工程机制。

## 2. 三层抽象：Tool、MCP 与 Skill

### 2.1 Tool：执行契约

Tool 是最底层的执行抽象，其本质是确定性系统与非确定性 Agent 之间的契约。传统软件接口通常是确定性系统之间的契约，调用方按固定方式执行；而 Tool 面向 Agent 时，Agent 可能调用、可能不调用，也可能在调用前追问或调整参数。因此，Tool 的设计目标不是功能完备，而是对 Agent 的认知友好：命名空间清晰、返回上下文有意义、响应 token 高效，并对使用方式给出必要示例。

Tool 解决的是“单个动作如何被执行”的问题。它不负责定义复杂任务的完整流程，也不负责在大量工具之间进行组织与治理。

### 2.2 MCP：连接协议

MCP 是中间层的连接协议，解决的不是“工具如何设计”，而是“工具如何被标准化地发现、连接和调用”。在缺乏统一协议时，每接入一个工具都需要定制对接代码；MCP 通过统一的客户端—服务器协议，使 Agent 能够面对来自不同团队的多个 MCP Server，而不必在 Agent 代码中硬编码每一个集成细节。

Function Calling 是模型侧表达调用意图的能力，MCP 则是接入侧的统一连接方式。二者关注点不同，但可以协同工作。

### 2.3 Skill：任务封装

Skill 是上层的任务封装抽象。它不提供新的执行能力，而是封装完成某类任务所需的流程、知识和资源。一个 Skill 通常表现为一个目录，包含 `SKILL.md` 指令文件、脚本和参考资料，其组织方式类似于面向新员工的入职指南。Skill 的核心不在于“能调用什么”，而在于“在什么场景下、按什么顺序、受什么约束去调用”，因此它是程序性知识的可复用载体。

Skill 与 MCP 是正交关系：Skill 可以仅依靠脚本和 Function Calling 工作，MCP 也不需要 Skill 才能运行。高效的组合方式是：Skill 管理策略与流程，MCP 管理连接与执行。

### 2.4 三层关系

三层抽象的分工可以概括为：Tool 定义单个执行动作的契约；MCP 定义这些动作如何被标准化地发现和连接；Skill 定义在什么流程和知识框架下组合使用这些动作。Tool Registry、Dynamic Discovery、Progressive Disclosure 和 Programmatic Tool Calling 则是让该三层体系在工具规模扩大后仍然可运行的四项工程机制。

## 3. 工具生态扩大后的四项工程机制

### 3.1 Tool Registry：工具资源的集中治理

当 Agent 面对的工具数量从十几个增长到几百上千个时，将所有工具定义直接放入系统提示已不可行。Tool Registry 将工具的元数据集中管理，包括名称、描述、权限、所属子代理类型和关键词等，并提供**搜索与过滤能力**，使工具不再硬编码于 Agent 上下文中，而成为可查询的资源目录。

### 3.2 Dynamic Discovery：运行时按需发现

Registry 是静态目录，Dynamic Discovery 是运行时动作。工具定义全量前置加载会带来显著上下文开销。例如，五个 MCP Server（GitHub、Slack、Sentry、Grafana、Splunk）在对话开始前可能消耗约 55K tokens，加入 Jira 后接近 100K+；在优化前，工具定义占用 134K tokens 的情况也曾出现。

Dynamic Discovery 的做法是仅将**发现工具的工具**放入初始上下文，约 500 tokens，当前任务需要什么，再检索什么。该机制同时缓解工具名称相似导致的选择准确率下降问题：全量加载会无差别分散模型注意力，而按需发现可缩小候选范围。

### 3.3 Progressive Disclosure：分级加载能力单元

Progressive Disclosure 最初是 Skill 的核心设计原则，其机制比 Dynamic Discovery 更细粒度。第一级是每个 Skill 的 `name` 和 `description`，启动时预加载到系统提示中，仅用于判断相关性；第二级是 `SKILL.md` 主体，在判断相关后读入；第三级及以后是 Skill 目录中捆绑的附加文件，如 `reference.md`、`forms.md`，仅在具体子场景触发时才被导航和读取。

这意味着一个 Skill 可以携带体量近乎无界的上下文资源，而对日常运行的上下文开销几乎为零。类似思路也可移植到工具发现：不一次性暴露工具 schema，而先提供自然语言描述，需要时再逐级下钻到具体工具参数和调用方式。

### 3.4 Programmatic Tool Calling：程序化编排

前三个机制主要解决上下文输入端问题；Programmatic Tool Calling 解决中间结果和编排逻辑对上下文的污染。在传统自然语言工具调用中，每次调用都是一次完整推理过程，每个中间结果都必须流经模型上下文。Programmatic Tool Calling 把“数据搬运工”的角色交给了代码执行环境：循环、过滤、汇总、条件判断都在沙箱内完成，模型只负责写程序和读取最终结果。

举个例子：Agent 需要执行这个任务“找出 Q3 差旅费超预算的团队成员”。Agent 需要先获取团队成员名单（20 人），然后为每个人分别调用一次费用查询工具，共 20 次模型往返。每次调用返回该员工的 50–100 条费用明细，所有明细都流入模型上下文——最终超过 2000 条费用记录、50KB 以上的文本堆积在上下文窗口中。模型必须逐条“阅读”这些明细，手动汇总每人的总额，再查找对应级别的预算限额，逐一比对是否超支。如果中途某次调用出错或返回格式异常，还得额外消耗一轮推理来纠正。

Programmatic Tool Calling 的流程：Agent 不直接调用那 20 次费用查询，而是写一段 Python 脚本，在沙箱中完成全部操作：

~~~
async def check_budget_compliance():
    team = await get_team_members("engineering")          # 获取 20 人名单
    levels = list(set(m["level"] for m in team))          # 提取不重复的职级
    budgets = {level: await get_budget_by_level(level) for level in levels}

    exceeded = []
    for member in team:
        expenses = await get_expenses(member["id"], "Q3") # 循环内调用工具
        total = sum(e["amount"] for e in expenses)         # 在沙箱内汇总
        budget = budgets[member["level"]]
        if total > budget["travel_limit"]:
            exceeded.append({"name": member["name"], "spent": total, "limit": budget["travel_limit"]})
    return exceeded   # 只返回超支人员，通常只有 2–3 人
~~~

代码在沙箱中自行完成循环、汇总、比对，模型从头到尾只看到最终的超支名单（通常只有 2–3 行），而不是 2000 多条原始明细。上下文负载从“数百 KB”直接压缩到“几行结构化结果”。

## 4. 整合性判断

上述四项机制指向同一范式转变：Agent 的工具使用正从“全量暴露 + 逐次推理调用”转向“按需发现 + 程序化编排”。

在该转变中，Tool、MCP、Skill 的分工更加清晰：Tool 定义单个执行动作的契约；MCP 定义这些动作如何被标准化地发现和连接；Skill 定义在什么流程和知识框架下组合使用它们。Tool Registry、Dynamic Discovery、Progressive Disclosure 和 Programmatic Tool Calling 则使该三层体系在工具规模扩大后仍可运行。缺少这些机制，工具生态扩张会直接转化为上下文开销和选择错误的线性增长；具备这些机制，扩张才可能转化为 Agent 能力面的扩张，而非负担的扩张。

## 5. 参考文章

1. Anthropic Engineering. *Writing effective tools for agents — with agents*.  
   https://www.anthropic.com/engineering/writing-tools-for-agents

2. Anthropic Engineering. *Equipping agents for the real world with Agent Skills*.  
   https://www.anthropic.com/engineering/equipping-agents-for-the-real-world-with-agent-skills

3. Anthropic Engineering. *Code execution with MCP: Building more efficient agents*.  
   https://www.anthropic.com/engineering/code-execution-with-mcp