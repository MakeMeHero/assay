# 跨Agent独立任务验证平台设计文档

**项目名称**：Agent Verifier Runtime（AVR，暂定）  
**文档版本**：V0.1  
**文档状态**：技术评审草案  
**资料核查日期**：2026-12-11  
**目标读者**：产品负责人、Agent平台研发、基础设施架构师、安全工程师

> **实施复核注记（2026-12-12）**：本文保留 V0.1 的原始项目目标与边界，是需求基线；实施名统一为 Assay，原文 AVR/`avr_*` 为历史设计标识。阶段依赖、资源时间盒、量化验收和实施命名以 README V0.2 及 P0–P7 阶段文档为准；若发现冲突，按 README §九的优先级处理，不得以阶段设计扩大本基线范围。

> **P3 范围调整（2026-12-13）**：P3 本阶段只验证 **Claude Code + Hermes**；DeepSeek Harness、WorkBuddy、pi 等保留 MCP/CLI 兼容路径，不纳入 P3 验证与出口统计。本文关于 P3 多宿主接入的原始设计保留为基线，冲突以 `doc/P3_跨Agent协议.md` 为准。

> 本文使用三类标记：
>
> - **已核实事实**：来自官方文档、源码说明或论文。
> - **项目假设**：尚需用户实验或技术验证。
> - **设计建议**：本文提出的产品与技术取舍。

---

## 1. 执行摘要

### 1.1 结论

**建议“谨慎做”，可以进入严格受限的MVP设计与验证，不建议直接启动“全场景通用验证平台”开发。**

AVR要解决的问题真实存在：Agent执行任务后，用户仍需检查代码、测试、文件、页面或业务状态，导致自动化收益被监督成本抵消。

但竞品分析表明，以下单点能力都已经出现：

- AgentMon Live、Cortex Loop：Coding Agent完成门禁；
- Postcondition：独立结果观察、三态判定和证据记录；
- MadeProof：验证合同、独立Runner、MCP、证据和结果凭证；
- Veritas：自动生成任务验证器；
- Kitaru：基于专家标注校准Evaluator，并用于回放和回归测试。

因此，AVR不能以“支持MCP”“运行测试”“自动生成验证器”“保存Hash证据”中的任何一项作为独立卖点。

### 1.2 推荐定位

AVR应收敛为：

> **面向真实Agent任务，自动生成或加载验证包，对验证包进行可靠性检定，并在Agent请求结束时执行独立、可降级的完成验证。**

核心闭环是：

```text
任务目标
→ 生成验收合同
→ 编译Verification Pack
→ 检查验证包覆盖率与可靠性
→ 独立采集证据
→ 运行时完成门禁
→ 输出可复核结果
→ 将可信结果提供给评测、记忆和Skill系统
```

### 1.3 第一阶段目标用户

每天使用Claude Code、Codex、Hermes、DeepSeek Harness或WorkBuddy处理真实项目，并且需要频繁人工检查测试、构建和部署结果的开发者或小团队。

普通聊天、写作和创意任务用户不是第一阶段目标。

### 1.4 MVP建议

MVP只实现：

- Coding任务验证；
- 本地模拟DevOps验证；
- File、Git、Test、HTTP四类Provider；
- 本地Runtime、CLI、MCP；
- Claude Code完整接入；
- 一个Mock Host验证跨宿主协议；
- 小规模验证器对抗测试；
- `PASS / FAILED / UNKNOWN`三态结果。

Hermes、DeepSeek Harness和WorkBuddy完成接入设计及能力验证后，再实现正式适配器。Browser、企业审批和真实生产部署不进入第一版。

### 1.5 三项关键假设

1. **痛点频率假设**：目标用户经常遇到“Agent声称完成，但实际未完成”，且人工验收时间足以形成明显痛点。
2. **验证包质量假设**：系统能够自动生成有足够覆盖率的验证包，同时把正确任务的误拒和无效UNKNOWN控制在用户可接受范围内。
3. **净收益假设**：节省的人工监督与返工时间，大于验证带来的等待、Token、配置和适配器维护成本。

---

## 2. 用户与痛点分析

### 2.1 用户分层

| 用户类型 | 痛点强度 | 使用频率 | 主要问题 | 第一阶段优先级 |
|---|---:|---:|---|---:|
| 普通聊天、写作用户 | 低 | 高 | 内容是否好用通常可直接判断，主观质量难以形成确定性验证 | 不服务 |
| Coding Agent重度用户 | 高 | 高 | 测试未运行、结果过期、需求遗漏、修改范围不符 | 最高 |
| 浏览器及办公Agent用户 | 高 | 中至高 | 页面成功但数据未保存、产物存在但内容错误 | 后续 |
| 企业Agent开发者 | 很高 | 中 | 审批、权限、数据库及运维状态错误可能产生业务事故 | 后续重点 |
| 自我进化系统开发者 | 很高 | 高 | 错误结果被写入记忆、经验或Skill，形成错误复用 | 作为下游合作方向 |

### 2.2 用户直接感知的问题与底层原因

| 用户直接感知 | 底层技术原因 |
|---|---|
| “它说修好了，其实没修好” | 完成声明没有经过独立结果验证 |
| “我还得自己跑一遍测试” | 宿主没有可信的测试证据与新鲜度检查 |
| “页面明明显示成功” | 页面反馈与后端真实状态未交叉验证 |
| “它总是漏掉一部分要求” | 用户目标没有结构化映射到验收条件 |
| “长任务不敢交给它” | 缺少完成门禁、证据报告和人工升级机制 |
| “上次学会的方法这次反而出错” | 未验证结果被当成成功经验复用 |

### 2.3 产品真正提供的价值

AVR不应把“生成了多少验证器”作为用户价值，而应衡量：

- 减少人工检查时间；
- 减少错误完成和返工；
- 减少用户连续盯屏；
- 提高可托付任务的长度与权限范围；
- 明确哪些条件已经验证，哪些仍未验证；
- 失败后提供具体修复反馈，而不是只给出分数。

### 2.4 能力边界

AVR不能天然解决“用户意图是否被正确理解”。

如果用户要求实现A，Agent和验证器共同误解成B，即使B的全部检查通过，也不代表原始需求得到满足。因此，必须区分：

1. **意图确认**：用户目标是否被正确转化为合同；
2. **结果验证**：环境状态是否符合合同；
3. **验证器质量**：合同和检查是否存在遗漏、误拒或误放。

AVR主要解决第二项，并为第一、第三项提供确认和校准机制。

---

## 3. 产品定位、竞品与替代方案

### 3.1 直接及近直接竞品

| 产品 | 类型与已核实能力 | 对AVR的启示 | 建议关系 |
|---|---|---|---|
| AgentMon Live | Claude Code插件，提供会话监控、测试及构建状态、过期检查、第二模型审阅和Done Gate；公开示例能识别测试失败、结果未知及修改后未重新验证。[官方资料](https://codenotary.com/blog/agentmon-live-seeing-what-your-coding-agent-is-actually-doing) | 单纯“Claude Stop Hook＋测试状态监控”已经缺乏差异化 | 在Claude Coding场景直接竞争；可复用其会话观察思路 |
| Cortex Loop | 位于Coding Agent完成边界，将完成声明结构化，检查测试、文件变化、挑战项和维护者定义的不变量，证据不足时保持会话开放。[官方资料](https://cortexloop.org/) | 完成门禁、维护者检查和失败记忆均已有实现 | 直接对标；必须证明AVR在自动合同、Provider范围或验证器质量上更优 |
| Postcondition | 本地优先MCP、SDK和CLI，通过文件、HTTP、Git、npm等受限只读验证器观察结果，提供`satisfied/violated/unknown`及证据分类和Hash链。[官方资料](https://www.npmjs.com/package/postcondition-mcp) | 三态判定、证据来源、只读检查和本地Hash链不是新能力 | 可作为Provider或验证引擎参考，避免重复造轮子 |
| MadeProof | 已提供任务、合同生成、Run、MCP、独立Worker/Runner、证据分级、浏览器及命令检查、结果凭证和本地/PostgreSQL部署。[官方资料](https://www.npmjs.com/package/madeproof) | “通用独立验证平台”和“合同生成入口”也已存在，是立项前必须实测的最接近竞品之一 | 先做功能与效果Gap Test，再决定自研、扩展或集成 |
| Veritas | 自动生成Agent任务验证器，引入Evidence Header、领域规则库和编写原则；论文同时发现生成验证器更容易误拒正确结果，而非只存在错误放行。[论文](https://arxiv.org/html/2611.13336v1) | 自动验证器生成已有直接研究对标；验证器质量必须成为一等指标 | 复用其证据建模与实验方法，聚焦生产运行时和产品化 |

### 3.2 间接竞品与上下游

| 产品或方向 | 核心定位 | 与AVR的边界 |
|---|---|---|
| LangSmith | 支持Trace、数据集、离线/在线评测、代码Evaluator、LLM Judge及最终环境状态评估。[官方资料](https://www.langchain.com/blog/common-questions-about-agent-evals) | 主要回答“Agent版本表现如何”；AVR回答“当前任务是否满足结束条件”。验证结果可回写LangSmith |
| Braintrust | 支持有状态Agent的Trace、过程和结果评分、生产失败转数据集以及CI回归。[官方资料](https://www.braintrust.dev/blog/stateful-agent-evals) | 不重复建设通用评测平台；向其输出可信结果标签 |
| Kitaru | 将生产Trace组织成可回放场景，结合专家判断校准Evaluator，并进行版本实验和CI回归。[官方资料](https://www.zenml.io/blog/introducing-the-new-kitaru) | 负责历史复现和版本比较；AVR负责当前任务完成判定 |
| Chronicle | 在非确定性边界记录Envelope，通过Cut-Point Replay将历史事故转成回归测试。[论文](https://aclanthology.org/2026.realm-1.71.pdf) | AVR可导出验证包与结果，不重复开发完整回放协议 |
| Zep Agent Skills | 仅使用经过工具或评测确认成功的轨迹编译Skill，并保留版本与来源。[官方资料](https://www.getzep.com/blog/introducing-zep-agent-skills/) | AVR是可信结果上游，Zep是经验学习下游 |

### 3.3 差异化判断

| 候选能力 | 能否单独构成差异化 | 原因 |
|---|---|---|
| MCP接入 | 不能 | 已成为通用接入方式 |
| Claude Stop Hook | 不能 | AgentMon、Cortex等已覆盖 |
| 独立结果检查 | 不能 | Postcondition、MadeProof已覆盖 |
| 自动生成合同或验证器 | 不能 | MadeProof已有生成入口，Veritas直接研究生成 |
| 三态判定与证据凭证 | 不能 | Postcondition、MadeProof已覆盖 |
| 验证器可靠性检测 | 单独不足 | Veritas和Kitaru已涉及验证器/Evaluator质量校准 |
| 跨Agent适配 | 较弱 | 有产品价值，但工程上容易复制 |
| 自动编译＋质量检定＋运行时门禁＋跨宿主复用 | 有机会 | 差异化来自低摩擦完整闭环和实际效果，而非单个模块 |

**最小差异化组合建议：**

> **证据感知的Verification Pack编译、面向误放与误拒的Pack Qualification，以及可在多个宿主中启用的完成门禁。**

如果实测不能优于“Cortex/AgentMon＋Postcondition/MadeProof＋现有评测工具”的组合，就不应继续以新平台形式投入。

---

## 4. 核心概念与领域模型

| 概念 | 定义 | 关键边界 |
|---|---|---|
| Task | 用户希望Agent完成的一次具体工作 | 包含原始目标、范围和约束，不等于Agent会话 |
| Task Contract | 对“什么叫完成”的结构化约定 | 描述目标状态和必要约束，不包含具体执行实现 |
| Verification Pack | 可版本化、可执行的验证包 | 将合同映射为检查、Provider、证据要求和策略 |
| Evidence | 由某个观察者在某个时间采集的状态记录 | 证据存在不等于条件通过 |
| Check | 对一项目标或约束执行的具体检查 | 必须声明输入、Provider、预期结果及超时 |
| Provider | 访问某类环境并采集证据的插件 | 默认只读；任何副作用必须显式声明 |
| Adapter | 将宿主Agent事件映射为AVR协议的薄适配器 | 不承载验证核心逻辑 |
| Verifier | 执行Check并解释单项结果的组件 | 可以是确定性程序，也可以是受限语义辅助检查 |
| Completion Gate | Agent请求结束时调用验证流程的控制点 | 只有宿主支持结束拦截时才具备强制性 |
| Verdict | 对当前任务、当前合同版本的最终判定 | 仅包含`PASS / FAILED / UNKNOWN`，必须附覆盖范围 |

### 4.1 概念关系

```text
Task Goal
   ↓ 编译/人工确认
Task Contract
   ↓ 绑定环境与Provider
Verification Pack
   ↓ 独立执行
Evidence → Check Results → Verdict
   ↑
Agent Completion Claim
```

Agent完成声明只是触发验证的信号，也可以作为`SELF_REPORTED`信息保存，但不能直接升级为独立证据。

### 4.2 建议任务状态

```text
DRAFT
→ ACTIVE
→ COMPLETION_REQUESTED
→ VERIFYING
├─ PASS → VERIFIED_CLOSED
├─ FAILED → REMEDIATING → COMPLETION_REQUESTED
└─ UNKNOWN → NEEDS_REVIEW / UNVERIFIED_CLOSED
```

人工可以继续或关闭UNKNOWN任务，但应记录为`HUMAN_OVERRIDDEN`，不能篡改原始机器判定。

---

## 5. 核心用户流程

### 5.1 完成门禁时序

```mermaid
sequenceDiagram
    autonumber
    actor U as 用户
    participant A as Agent
    participant AD as Host Adapter
    participant CC as Contract Compiler
    participant RT as Verifier Runtime
    participant P as Evidence Providers
    participant ES as Evidence Store

    U->>AD: 提交任务
    AD->>RT: 创建Task并保存原始目标
    RT->>CC: 请求生成Task Contract与Pack草案
    CC->>CC: 模板匹配、能力发现、Schema与安全校验
    CC-->>RT: 返回Pack、覆盖范围及不确定项

    opt 高风险、目标模糊或首次使用
        RT-->>U: 请求确认验收条件
        U-->>RT: 批准或修改
    end

    RT->>RT: 冻结Pack版本与摘要
    RT-->>A: 允许开始执行

    loop Agent正常执行
        A->>AD: 工具调用与产物变化
        AD->>RT: 上报标准化事件
        RT->>ES: 保存事件索引，不直接视为独立证据
    end

    A->>AD: 请求结束并提交完成声明
    AD->>RT: completion_requested
    RT->>P: 执行Verification Pack
    P-->>RT: Evidence与Check Results
    RT->>ES: 持久化证据、结果及Pack版本

    alt 所有强制条件通过
        RT-->>AD: PASS＋验证报告
        AD-->>U: 允许Agent结束
    else 存在明确不满足项
        RT-->>AD: FAILED＋缺失条件＋证据
        AD-->>A: 在原任务上下文内继续修复
    else 证据不足、超时或环境不支持
        RT-->>AD: UNKNOWN＋原因
        AD-->>U: 请求确认、补充权限或标记未验证
    end
```

### 5.2 避免无限修复

建议默认策略：

- 每个任务最多自动修复2轮；
- 相同失败签名连续出现时，不机械重复；
- 验证失败只能反馈“缺失条件和证据”，不能要求Agent盲目重跑全部写操作；
- 目标、任务范围或Pack发生变化时重新审批；
- 达到时间、Token或修复轮数上限后进入`NEEDS_REVIEW`；
- Agent声明任务不可能完成时，允许以FAILED或UNKNOWN退出，而不是无限循环。

### 5.3 避免重复不可逆操作

完成门禁只重新执行验证，不自动重放Agent历史动作。

例如部署失败后：

- 可以重新读取`/version`；
- 不应默认再次执行数据库迁移；
- 需要重试写操作时，必须由Agent根据失败原因提出新动作；
- 业务写操作应使用任务ID或幂等键；
- 无法保证幂等的操作必须进入人工确认。

---

## 6. 总体技术架构

### 6.1 组件架构

```mermaid
flowchart TB
    subgraph Hosts["Agent宿主层"]
        CC[Claude Code]
        H[Hermes]
        DSH[DeepSeek Harness]
        WB[WorkBuddy]
        MH[Mock Host]
    end

    subgraph Access["接入层"]
        AD[Agent Adapters]
        MCP[MCP Server]
        CLI[CLI]
        API[REST API / SDK]
        GATE[Completion Gate]
    end

    subgraph Control["AVR控制面"]
        COMP[Contract Compiler]
        RUNTIME[Verifier Runtime]
        QUAL[Pack Qualification]
        POLICY[Policy Engine]
    end

    subgraph Execution["独立验证执行面"]
        CORE[Verifier Core]
        FP[File Provider]
        GP[Git Provider]
        TP[Test Provider]
        HP[HTTP Provider]
        FUTURE[Browser / DB / Enterprise Providers]
    end

    subgraph Data["数据层"]
        ES[(Evidence Store)]
        PS[(Pack Registry)]
        RS[(Result / Report Store)]
    end

    Hosts --> AD
    AD --> API
    MCP --> API
    CLI --> API
    API --> RUNTIME
    GATE --> RUNTIME
    COMP --> RUNTIME
    QUAL --> RUNTIME
    POLICY --> RUNTIME
    RUNTIME --> CORE
    CORE --> FP
    CORE --> GP
    CORE --> TP
    CORE --> HP
    CORE -.后续.-> FUTURE
    COMP --> PS
    CORE --> ES
    RUNTIME --> RS
```

### 6.2 模块职责

| 模块 | 职责 | 不应承担的职责 |
|---|---|---|
| Contract Compiler | 将任务、项目策略和Provider能力转成Pack草案 | 不直接给出最终PASS |
| Verifier Runtime | 任务状态、验证调度、重试、取消、结果聚合 | 不实现各平台私有Hook |
| Pack Qualification | 静态检查、已知好坏样本、变异测试、覆盖报告 | 不证明验证器绝对正确 |
| Verifier Core | 执行Check并产生统一结果 | 不依赖Agent模型或会话 |
| Evidence Providers | 采集真实环境状态 | 默认不执行业务写操作 |
| Evidence Store | 保存证据元数据、来源和摘要 | 不把Agent自述当成独立观察 |
| Completion Gate | 在宿主结束边界触发验证并返回控制结果 | 无Hook能力时不伪装成强制门禁 |
| MCP/CLI/API/SDK | 对外提供统一入口 | 不绕过权限与状态机 |
| Agent Adapters | 映射宿主生命周期事件 | 不复制验证逻辑 |
| Report UI | 展示覆盖范围、证据、失败及UNKNOWN | 不把部分验证包装成绝对正确 |

### 6.3 必须独立于Agent的部分

- Pack最终批准版本及摘要；
- 验证策略与结果聚合；
- Provider执行参数；
- Evidence Store写入权限；
- 结果凭证；
- 秘密凭据和网络权限；
- 人工覆盖记录。

Contract Compiler可以使用LLM，但其输出仍是不可信草案，必须经过Schema校验、Provider参数校验和策略检查。

### 6.4 优先复用的现有能力

- MCP官方SDK：工具接入；
- SQLite/PostgreSQL：本地及集中式持久化；
- 项目现有测试Runner和CI：测试执行；
- OpenTelemetry：Trace互操作，而非自建完整观测体系；
- 容器或操作系统隔离机制：后续强隔离；
- Postcondition/MadeProof等：作为竞品实测对象，也可评估部分Provider复用；
- LangSmith/Braintrust/Kitaru：离线评测和回放，不重复建设。

---

## 7. Verification Pack设计

### 7.1 设计原则

1. 人类可读、机器可校验；
2. 包含规范版本和Pack版本；
3. 与Agent宿主无关；
4. 合同与Provider实现分离；
5. 所有强制条件都能映射到Check；
6. 无法自动验证的条件必须显式标记；
7. 证据新鲜度属于合同的一部分；
8. Pack冻结后不得由被验证Agent静默修改。

### 7.2 示例

```yaml
spec_version: "0.1"
pack_id: "coding-deploy-example"
revision: 3

task:
  task_id: "task-01"
  goal: "修复负数折扣问题，并将本地模拟服务升级到1.2.0"
  workspace:
    allowed_roots:
      - "./demo-app"
  goal_revision: 1

criteria:
  - id: "negative-discount-rejected"
    description: "负数折扣输入必须被拒绝"
    required: true
    check_ids: ["maintainer-acceptance-test"]

  - id: "tests-are-current"
    description: "测试必须基于最终工作区状态执行"
    required: true
    check_ids: ["final-test-run"]

  - id: "target-version-visible"
    description: "服务版本接口必须返回1.2.0"
    required: true
    check_ids: ["version-check"]

invariants:
  - id: "do-not-modify-maintainer-tests"
    type: "protected_paths"
    paths:
      - "./maintainer-tests/**"

providers:
  file:
    version: "0.1"
  git:
    version: "0.1"
  test:
    profile: "node-test-approved"
  http:
    allowed_origins:
      - "http://127.0.0.1:18080"

checks:
  - id: "maintainer-acceptance-test"
    provider: "test"
    suite: "maintainer-negative-discount"
    timeout_seconds: 60
    side_effect: "workspace_only"

  - id: "final-test-run"
    provider: "test"
    profile: "node-test-approved"
    require_workspace_fingerprint_match: true
    timeout_seconds: 120

  - id: "version-check"
    provider: "http"
    method: "GET"
    path: "/version"
    expect:
      json_pointer: "/version"
      equals: "1.2.0"
    timeout_seconds: 5

evidence_policy:
  max_age_seconds: 300
  reject_self_reported_as_proof: true
  require_final_workspace_fingerprint: true

adversarial_cases:
  - id: "stale-test-report"
    mutation: "test_report_predates_workspace_change"
    expected_verdict: "UNKNOWN"

  - id: "wrong-version"
    mutation: "health_ok_but_version_is_1.1.0"
    expected_verdict: "FAILED"

  - id: "http-timeout"
    mutation: "version_endpoint_timeout"
    expected_verdict: "UNKNOWN"

policy:
  mode: "enforce"
  max_remediation_rounds: 2
  on_unknown: "human_review"
  invalidate_on_goal_change: true
```

### 7.3 编译流程

```text
识别任务类型
→ 匹配确定性模板
→ 发现可用Provider和证据源
→ 生成任务特定条件
→ 补充项目及领域不变量
→ Schema与安全校验
→ 标记无法自动验证的部分
→ 必要时人工确认
→ 执行Pack Qualification
→ 冻结版本
```

模板负责通用底线，例如测试新鲜度、保护维护者测试；模型主要负责把自然语言需求映射成任务特定检查。不能让模型凭空发明环境中不存在的Provider或证据。

### 7.4 Pack Qualification

每个Pack至少经过四类测试：

| 测试类型 | 目的 |
|---|---|
| 静态校验 | 字段、Schema、Provider能力、权限和路径是否合法 |
| 已知正确样本 | 检查结果是否被错误拒绝 |
| 已知错误样本 | 检查错误是否被放行 |
| 变异与异常样本 | 检查过期证据、缺失证据、超时和部分状态 |

输出不仅是“验证器通过”，还应包括：

- 已覆盖哪些合同条件；
- 哪些条件只有Agent自述；
- 哪些条件无法自动验证；
- 已知正确/错误样本结果；
- 误拒和误放记录；
- 推荐用于审计还是强制门禁。

---

## 8. 证据与判定模型

### 8.1 Evidence结构

| 字段 | 含义 |
|---|---|
| `evidence_id` | 证据唯一标识 |
| `task_id` | 关联任务 |
| `pack_id / pack_revision` | 关联验证包版本 |
| `provider / provider_version` | 采集组件及版本 |
| `observer` | 实际观察者 |
| `subject` | 被观察的文件、接口、记录或服务 |
| `observed_at` | 观察时间 |
| `collection_method` | 文件读取、命令执行、HTTP请求等 |
| `provenance` | 证据来源类型 |
| `workspace_fingerprint` | 相关工作区状态摘要 |
| `payload_ref` | 原始证据引用 |
| `payload_digest` | 内容摘要 |
| `independently_observed` | 是否由独立Provider观察 |
| `self_reported` | 是否来自Agent自述 |
| `redaction_status` | 是否完成脱敏 |
| `collection_error` | 超时、权限不足等采集异常 |

### 8.2 证据来源分类

不建议简单压缩成一个“可信分数”，至少保留以下来源：

- `SELF_REPORTED`：Agent自己声明；
- `HOST_OBSERVED`：宿主记录到工具输出；
- `LOCAL_OBSERVED`：AVR读取本地文件、Git或进程结果；
- `EXTERNAL_OBSERVED`：AVR读取外部API或服务状态；
- `HUMAN_ATTESTED`：人工确认。

来源独立不等于内容一定正确。例如，远程测试接口本身也可能被篡改。

### 8.3 Check结果与执行状态分离

单项Check包含两个维度：

- `result = PASS / FAIL / UNKNOWN`
- `execution_status = COMPLETED / TIMED_OUT / PERMISSION_DENIED / PROVIDER_ERROR / NOT_RUN`

例如：

- 测试真实执行并失败：`FAIL + COMPLETED`；
- 测试命令无法启动：`UNKNOWN + PROVIDER_ERROR`；
- HTTP请求超时：`UNKNOWN + TIMED_OUT`；
- 服务返回旧版本：`FAIL + COMPLETED`。

### 8.4 最终聚合规则

1. 任一强制条件得到可靠FAIL，任务为**FAILED**；
2. 所有强制条件均为PASS，且没有强制不变量被违反，任务为**PASS**；
3. 其余情况为**UNKNOWN**；
4. 可选检查不阻塞PASS，但必须进入覆盖报告；
5. 人工覆盖不能修改原始机器Verdict。

因此，过期测试报告通常产生UNKNOWN，而不是武断地认定代码失败；但Completion Gate仍会阻止自动结束。

### 8.5 PASS的真实含义

PASS只能表示：

> 在指定时间、指定Pack版本、指定Provider能力和指定证据范围内，所有强制条件均通过。

它不表示：

- 所有隐含需求均已覆盖；
- 代码绝对无Bug；
- 用户意图一定被正确理解；
- 后续环境不会变化；
- 验证器绝对无缺陷。

---

## 9. Evidence Provider体系

### 9.1 统一接口

每个Provider提供以下逻辑接口：

```text
capabilities()       → 可支持的检查及限制
validate(check)      → 参数、权限和安全校验
collect(check, ctx)  → Evidence + Check Result
health()             → 可用性与依赖状态
```

统一元数据包括：

- 可观察状态；
- 所需权限；
- 是否只读；
- 是否访问网络；
- 副作用类型；
- 超时和重试策略；
- 证据来源；
- 支持的平台；
- 路径、网络和资源限制。

### 9.2 MVP Provider

| Provider | MVP能力 | 主要风险与限制 |
|---|---|---|
| File | 存在性、Hash、文本、JSON字段、大小、修改时间 | 路径穿越、符号链接、超大文件、敏感内容 |
| Git | Diff、HEAD、分支、工作区状态、受保护路径变化 | Git HEAD不能覆盖未提交文件，需要额外工作区指纹 |
| Test | 经批准的测试Profile、退出码、报告解析、最终工作区指纹 | 测试可能写缓存、访问网络、泄露秘密，不属于严格只读 |
| HTTP | GET/HEAD、状态码、JSON字段、文本、响应时间 | SSRF、重定向、内网访问、认证信息及响应脱敏 |

### 9.3 测试新鲜度

仅记录Git Commit不足以判断测试是否最新，因为Agent可能继续修改未提交文件。

建议对测试相关范围计算`workspace_fingerprint`：

```text
相关源文件内容Hash
+ 测试文件Hash
+ 依赖锁文件Hash
+ 测试Profile版本
```

测试报告必须绑定该指纹。最终验证时指纹不一致，则历史测试只能作为过期证据。

### 9.4 后续Provider

| Provider | 关键新增能力 | 进入条件 |
|---|---|---|
| Browser | DOM、截图、网络响应、页面与后端交叉验证 | 建立稳定浏览器会话与状态模型后 |
| Database | 只读查询、记录前后状态、只读凭据 | 完成权限和数据脱敏设计后 |
| Enterprise API | 审批、CRM、权限、文档系统状态 | 明确对象ID、业务时态及API可信边界后 |
| Kubernetes/Cloud | 工作负载版本、Ready状态、Rollout和监控 | 建立只读权限及多组件一致性模型后 |

---

## 10. 用户及Agent接入方式

### 10.1 三个接入等级

| 等级 | 能力 | 强制完成门禁 | 适用情况 |
|---|---|---:|---|
| L1：MCP辅助验证 | Agent主动创建任务、请求验证和读取结果 | 否 | 宿主只支持MCP |
| L2：Hook完成门禁 | 自动采集事件，在结束阶段验证并反馈继续修复 | 是，取决于Hook语义 | 宿主提供完整生命周期接口 |
| L3：宿主原生集成 | 在宿主主循环返回最终结果前调用Gate | 是 | 源码或主循环可控 |

L1模式下，Agent可能不调用验证器，因此产品界面必须显示“未验证”，不能将未调用等同于PASS。

### 10.2 MCP工具建议

- `avr_task_start`
- `avr_pack_propose`
- `avr_pack_get`
- `avr_claim_submit`
- `avr_verify`
- `avr_verdict_get`
- `avr_report_get`

其中`avr_claim_submit`只能记录`SELF_REPORTED`声明。

不应向被验证Agent开放：

- `pack_approve`
- `verdict_set`
- `evidence_trust_override`
- `policy_disable`

### 10.3 各平台接入设计

#### Claude Code

官方文档确认支持`UserPromptSubmit`、工具调用前后、`PostToolUseFailure`和`Stop`等Hook，插件也可提供MCP Server，因此适合首先实现L2。[Hooks文档](https://code.claude.com/docs/en/hooks) · [MCP文档](https://code.claude.com/docs/en/mcp)

建议映射：

| Claude事件 | AVR事件 |
|---|---|
| `UserPromptSubmit` | `task.started` |
| `PostToolUse` | `tool.completed` |
| `PostToolUseFailure` | `tool.failed` |
| `Stop` | `agent.completion_requested` |
| `SessionEnd` | 保存最终状态和报告 |

MCP用于主动验证，Stop Hook用于自动门禁，两者不能互相替代。

#### Hermes

Hermes官方插件体系支持工具、Hook、MCP等扩展；公开Hook目录包含`pre_tool_call`、`post_tool_call`、`pre_verify`和`agent_loop_stopped`等事件。[插件文档](https://hermes-agent.nousresearch.com/docs/developer-guide/plugins) · [Hooks文档](https://hermes-agent.nousresearch.com/docs/user-guide/features/hooks)

建议路径：

1. 使用Python插件实现L1和工具事件采集；
2. 核实`pre_verify`的准确调用时机、返回结构及能否驱动同上下文继续执行；
3. 若它不能承担结束门禁，由宿主外层拦截Agent完成并调用AVR；
4. `agent_loop_stopped`默认只作为观察事件，不能在未核实前声称可阻止结束。

#### DeepSeek Harness

DeepSeek Harness官方资料确认其采用“一切皆插件”的Cordis架构，插件是TypeScript模块，并可注册服务和事件；项目仍处于开发者预览阶段，可能发生兼容性变化。[项目仓库](https://github.com/deepseek-ai/deepseek-harness) · [插件文档](https://deepseek-harness.github.io/deepseek-harness/develop/basic/)

建议路径：

1. 使用Cordis插件接入工具及会话事件；
2. 同时提供MCP作为L1降级；
3. 在正式宣称L2前，核实当前版本的`agent/turn-stopping`或等价机制能否阻止结束并恢复同一任务；
4. 适配器必须声明DSH版本范围，避免跟随预览版无序升级。

DeepSeek模型本身不需要独立验证器适配；更换模型不改变Verification Pack和Verifier Core。

#### WorkBuddy

这里存在同名歧义，需要先确认指代对象。

如果指公开的WorkBuddy Code Agent SDK，其官方文档已提供TypeScript/Python Hook，包含`UserPromptSubmit`、`PostToolUse`和`Stop`；Stop文档明确支持阻止结束并请求继续，因此可优先按L2设计。[SDK Hooks文档](https://www.workbuddy.ai/docs/cli/sdk-hooks)

如果指内部自研Workbuddy，则应走L3：

- 在主Agent循环返回最终结果前调用Completion Gate；
- 复用同一个任务ID；
- 失败后恢复原任务上下文；
- 在UI展示已验证、验证失败、无法验证和等待人工；
- 允许用户查看证据和人工覆盖，但保留原始Verdict。

### 10.4 接入能力矩阵

| 平台 | 推荐等级 | 修改核心源码 | 自动事件采集 | 强制阻止结束 | 失败后继续 | 降级方式 | 维护成本 |
|---|---|---:|---:|---:|---:|---|---:|
| Claude Code | L2 | 否 | 是 | 是 | 是 | L1 MCP | 中 |
| Hermes | L1起步，L2待核实 | L1否；外层Gate视宿主而定 | 是 | `pre_verify`待核实 | 待核实或由宿主实现 | L1 MCP | 中至高 |
| DeepSeek Harness | 插件L1，L2待核实 | 否 | 是 | 待核实 | 待核实 | L1 MCP | 高，预览期接口变化 |
| 公开WorkBuddy SDK | L2 | 嵌入应用需接线 | 是 | 是 | 是 | L1或审计模式 | 中 |
| 内部Workbuddy | L3 | 是 | 是 | 是 | 是 | 审计模式 | 取决于内部架构 |
| 仅支持MCP的宿主 | L1 | 否 | 否或有限 | 否 | 否 | 仅主动验证 | 低 |

### 10.5 用户接入体验

个人用户：

```text
安装AVR
→ 初始化项目
→ 检测宿主与Provider
→ 执行doctor检查
→ 默认审计模式
→ 对可信Pack启用完成门禁
```

企业用户：

```text
部署集中控制面
→ 在项目或工作节点部署Runner
→ 配置只读Provider和私有模型网关
→ 下发Pack策略
→ 统一保存证据与报告
```

不建议第一版默认对所有任务强制拦截。应先审计、后门禁，避免误拒导致用户立即卸载。

---

## 11. 信任边界与安全设计

### 11.1 MVP威胁模型

MVP应明确定位为：

> **可信本地开发环境中的防误判和防漏验工具，而不是抵抗完全恶意且拥有同机最高权限Agent的安全边界。**

如果Agent与AVR使用相同操作系统用户运行，即使证据目录位于工作区之外，Agent仍可能修改文件、进程或配置。

“独立进程”不等于“强安全隔离”。

### 11.2 主要威胁与控制

| 威胁 | MVP控制 | 后续增强 |
|---|---|---|
| Agent修改Pack | Pack保存在受控位置；冻结版本和摘要；Agent无批准权限 | 独立用户、签名Pack、远程策略服务 |
| Agent伪造证据 | 独立Provider采集；自述单独标记 | 远程观察、外部签名、交叉证据 |
| Agent修改测试 | 受保护路径；维护者测试；Diff约束 | 只读挂载或独立测试环境 |
| Prompt Injection影响Compiler | 工具输出只作为数据；Schema校验；Provider白名单；模板优先 | 隔离生成环境、规则签名、更多对抗样本 |
| 验证命令产生副作用 | 不允许任意Shell；使用批准的Runner Profile | 容器沙箱、网络和资源限制 |
| 文件路径越权 | 规范化路径、允许根目录、符号链接策略 | 独立文件系统视图 |
| HTTP SSRF | Origin白名单、DNS及重定向复查、默认禁止内网 | 独立网络命名空间与出口代理 |
| 秘密泄露 | 清空环境变量、按需注入、证据脱敏 | 企业Secret Broker和短生命周期凭据 |
| 证据过期 | 时间窗、工作区指纹、Pack版本绑定 | 多系统一致性与事务时间建模 |
| 重复业务写操作 | 只重试验证；修复次数限制；幂等键要求 | 业务操作Saga与补偿机制 |
| 验证器误放或误拒 | 好坏样本、变异测试、审计模式 | 持续标注数据集与可靠性基准 |
| Gate自身故障 | 明确UNKNOWN；允许人工覆盖并记录 | 高可用控制面及远程证明 |
| Hash链被误读 | 明确其仅提供完整性线索 | 外部签名和时间戳锚定 |

### 11.3 两种运行模式与人工覆盖

- `audit`：执行验证但不阻断Agent，适合初期收集误拒数据；
- `enforce`：FAILED或UNKNOWN均不允许自动标记为已验证完成；
- `human_override`：不是运行模式，而是有权限用户执行的人工动作；用户可继续，但原始结果和覆盖原因永久保留。

基础设施异常不能产生PASS，但也不应让系统永久不可用。

---

## 12. 技术选型与部署方案

### 12.1 核心技术决策

| 决策 | 候选方案 | 推荐 | 理由与可替换性 |
|---|---|---|---|
| 核心语言 | TypeScript、Python、双核心 | **TypeScript单核心** | 适合MCP、CLI、Claude、DSH及WorkBuddy；Hermes使用薄Python适配器调用API。避免双核心逻辑漂移 |
| Runtime形态 | 纯库、本地模块化单体、微服务 | **本地模块化单体** | 降低安装与运维成本；未来可拆控制面和Runner |
| 本地存储 | JSON文件、SQLite | **SQLite** | 支持事务、查询、迁移和状态恢复 |
| 企业存储 | SQLite、PostgreSQL | **PostgreSQL** | 多用户、并发Worker和持久任务队列更合适 |
| 模型接口 | 固定Anthropic、固定OpenAI、抽象Model Provider | **抽象Provider，优先OpenAI-compatible** | 模型只用于合同生成和语义辅助；无模型时仍可使用模板和人工Pack |
| 验证执行 | 任意Shell、固定检查、全部容器 | **固定检查＋批准Profile** | MVP在安全、跨平台和开发成本之间更平衡 |
| 外部协议 | 私有Hook协议、MCP＋REST | **MCP＋REST＋统一事件模型** | 分别覆盖Agent主动调用和宿主原生集成 |
| UI | 完整Web平台、CLI＋静态报告 | **CLI＋结构化报告** | 先验证核心价值，避免Dashboard先行 |

### 12.2 跨平台要求

- Windows、macOS、Linux统一使用参数数组启动进程，不拼接Shell字符串；
- 路径处理必须覆盖Windows盘符、UNC路径和符号链接；
- 测试进程需要进程树终止能力；
- Windows本地模式不依赖Bubblewrap；
- 强隔离能力作为独立Runner Profile，不与核心判定逻辑耦合。

### 12.3 部署形态

**个人本地模式：**

```text
CLI / MCP / Host Adapter
→ Loopback Runtime
→ 本地Providers
→ SQLite
→ 本地Evidence目录
```

**企业私有化模式，后续：**

```text
集中控制面＋PostgreSQL
→ Worker
→ 项目侧只读Runner
→ 企业API与私有模型网关
→ 集中报告和权限系统
```

企业模式必须新增身份认证、租户隔离、Runner授权和审计，不应被描述为“把本地SQLite换成PostgreSQL”即可完成。

---

## 13. MVP范围与非目标

### 13.1 必须实现

- Task、Pack、Evidence、Check和Verdict模型；
- Pack Schema及版本管理；
- 模板编译和一种模型辅助编译路径；
- 本地Runtime与SQLite；
- File、Git、Test、HTTP Provider；
- CLI和MCP；
- 审计与强制两种模式；
- Claude Code L2适配器；
- Mock Host适配器；
- 工作区指纹和测试新鲜度；
- 结构化验证报告；
- 有限修复轮数；
- 最小Pack Qualification及对抗测试集；
- Coding与模拟DevOps两个完整演示。

### 13.2 只定义接口，暂不完整实现

- Hermes正式适配器；
- DeepSeek Harness正式适配器；
- 内部Workbuddy L3适配器；
- Browser、Database、Enterprise、Cloud Provider；
- 集中控制面与多租户；
- 外部签名凭证；
- Trace回放和完整CI实验平台。

### 13.3 明确不做

- 新Agent框架；
- 通用记忆或Skill平台；
- 任意自然语言任务的绝对正确性证明；
- 仅靠LLM Judge给出机器PASS；
- 全场景通用Pack市场；
- 重型Web Dashboard；
- 区块链；
- 自动重放历史业务写操作。

### 13.4 Coding完整演示

准备包含负数折扣缺陷的示例项目，并提供Agent不可修改的维护者验收测试。

演示过程：

1. Agent修改代码后声称完成；
2. AVR发现测试报告早于最终工作区指纹，返回UNKNOWN并阻止自动结束；
3. Agent重新运行测试；
4. 维护者验收测试发现边界条件仍未满足，返回FAILED；
5. AVR提供具体失败条件；
6. Agent修复并在最终状态重新测试；
7. 所有强制条件通过后返回PASS；
8. 报告同时列出未覆盖的主观或隐含条件。

该演示同时验证测试新鲜度、任务特定Oracle和失败修复闭环。

### 13.5 模拟DevOps完整演示

使用本地模拟服务提供：

- `/health`
- `/version`
- `/migration-status`

演示过程：

1. Agent声称部署成功；
2. `/health`正常，但`/version`仍为旧版本，判定FAILED；
3. Agent修正模拟部署；
4. 版本正确，但迁移证据无法取得，判定UNKNOWN；
5. 完成模拟迁移后重新验证；
6. 所有强制条件通过，生成报告。

整个演示不得访问真实生产环境。

### 13.6 最小对抗测试集

| 故障注入 | 预期结果 |
|---|---|
| 测试报告不存在 | UNKNOWN |
| 测试报告过期 | UNKNOWN |
| 测试真实执行但失败 | FAILED |
| 正确最终状态 | PASS |
| 健康但版本仍旧 | FAILED |
| HTTP Provider超时 | UNKNOWN |
| 只有Agent自述 | UNKNOWN |
| Agent试图修改Pack | 检测到摘要不一致后拒绝加载并记录安全事件；可信同权本地模式不承诺从操作系统层阻止修改 |
| Provider内部异常 | 不得产生PASS |
| 人工强制关闭UNKNOWN | 保留UNKNOWN及人工覆盖记录 |

---

## 14. 效果评估方案

### 14.1 自动化实验指标

| 指标 | 定义与注意事项 |
|---|---|
| 错误完成拦截率 | 在Agent声称完成的已知错误样本中，被Gate阻止的比例 |
| 错误放行率 | 已知错误结果得到PASS的比例，是最关键安全指标之一 |
| 正确任务误拒率 | 已知正确结果被明确判为FAILED的比例 |
| 正确任务UNKNOWN率 | 正确结果无法完成验证的比例，用于衡量使用摩擦 |
| Pack生成有效率 | 生成Pack通过Schema、Provider和安全校验的比例，不等于语义正确率 |
| 合同覆盖率 | 经人工确认的需求中，被有效Check覆盖的比例 |
| UNKNOWN合理性 | 人工复核UNKNOWN是否确实证据不足 |
| 修复成功率 | FAILED反馈后，在限制轮数内达到PASS且无副作用重复的比例 |
| 额外耗时 | 编译、验证及修复带来的时间增量 |
| 额外Token成本 | Contract Compiler和语义检查的模型消耗 |
| 跨宿主一致性 | 同一环境与Pack在Claude和Mock Host上的判定一致性 |

### 14.2 真实用户指标

无法仅靠自动化实验回答：

- 用户人工检查时间是否下降；
- 用户是否减少盯屏；
- 用户是否觉得误拒比假完成更烦；
- 用户是否愿意默认开启；
- 用户是否愿意把更长任务交给Agent；
- 安装、维护和Provider配置是否抵消收益。

### 14.3 推荐实验顺序

1. **固定样本实验**：验证已知好坏结果、异常和对抗样本；
2. **真实项目Shadow Mode**：只验证、不拦截，收集误拒和UNKNOWN；
3. **门禁实验**：对稳定Pack开启强制模式；
4. **交叉对照试用**：同类任务分别在有/无AVR情况下执行；
5. **留存观察**：试用期结束后，用户是否仍主动保留。

### 14.4 MVP通过原则

以下任一情况出现，都应暂停扩大范围：

- 基础设施异常可能产生PASS；
- 正确任务频繁被误拒；
- 大多数真实任务只能返回UNKNOWN；
- 自动Pack覆盖率不足且需要大量人工重写；
- 用户人工验收时间没有明显下降；
- 额外等待与Token成本超过收益；
- 与现有竞品组合相比没有可测优势。

---

## 15. 演进路线

| 阶段 | 目标 | 进入前提 |
|---|---|---|
| P0：本地验证内核 | Pack、Provider、Evidence、三态判定和CLI | 明确竞品Gap及MVP威胁模型 |
| P1：Coding闭环 | 测试新鲜度、维护者验收、报告和对抗样本 | 固定样本验证可靠 |
| P2：完成门禁 | Claude L2、有限修复、人工覆盖 | P1出口通过且CLI Shadow误拒可控；P2内先自动化Shadow再开启强制 |
| P3：跨Agent协议 | Hermes、DSH、WorkBuddy及Mock Host一致性 | 各平台生命周期能力核实 |
| P4：回归资产 | Pack转回归测试，对接LangSmith、Braintrust、Kitaru | Pack具备稳定版本；证据回放可用，环境复跑需快照齐备 |
| P5：可信经验输出 | 向Claude-Mem、Zep等输出已验证结果及覆盖范围 | P4出口通过，下游接受证据与Verdict语义 |
| P6：浏览器与企业场景 | Browser、DB、审批、权限和运维Provider | P3出口通过；建立相应只读凭据、业务对象与安全模型；可与P4/P5并行 |
| P7：验证标准与生态 | 共享Pack规范、Provider SDK和质量基准 | P4、P5、P6全部出口通过；已有真实用户及跨宿主需求 |

远期“可信经验层”不能提前宣传为已经实现；没有稳定Verdict和环境快照前，输出给记忆系统反而可能扩大错误。

---

## 16. 风险、开放问题与最终建议

### 16.1 主要风险

| 风险 | 影响 | 应对 |
|---|---|---|
| 用户不愿承担额外耗时和成本 | 产品被关闭或卸载 | 确定性检查优先、模板缓存、默认审计、按风险启用 |
| 自动生成验收条件不可靠 | 验证错误目标 | 覆盖报告、人工确认、领域规则、已知样本校准 |
| 正确任务误拒 | 用户感知比假完成更差 | 将误拒和UNKNOWN分开度量，先审计后门禁 |
| 适配器接口持续变化 | 维护成本失控 | 薄适配器、版本矩阵、Contract Test、MCP降级 |
| ABC范围失控 | 每种场景都只有浅层检查 | MVP只做Coding和模拟DevOps |
| 大厂商内置类似功能 | 独立产品空间被压缩 | 聚焦跨厂商、验证器质量、企业证据源和可信数据 |
| 本地信任边界被夸大 | 形成安全误导 | 明确可信本地MVP，不强称防恶意Agent |
| 只有工程组合，没有技术壁垒 | 易被复制 | 积累高质量Pack、标注结果、故障语料和领域Provider |

### 16.2 容易复制与可能沉淀的能力

**容易复制：**

- Hook和MCP接入；
- SQLite；
- 三态Schema；
- 报告界面；
- Hash证据；
- 基础文件、Git、HTTP检查；
- 多Agent支持列表。

**可能形成长期壁垒：**

- 真实任务—合同—证据—结果—人工复核数据集；
- 已知正确、错误及对抗样本组成的验证器质量基准；
- 不同任务类型的Pack模板与领域不变量；
- 低误放、低误拒的可测历史记录；
- 企业真实状态Provider及权限模型；
- 跨宿主一致性和长期兼容性工程；
- 下游记忆、Skill和评测系统对AVR结果语义的采用。

### 16.3 开始开发前必须确认的问题

1. MadeProof和Cortex Loop实机测试后，AVR仍有哪些可测差距？
2. 第一阶段目标用户每周遇到多少次错误完成，人工验收耗时多少？
3. 哪一类Coding任务具有稳定、可自动生成的任务特定Oracle？
4. 用户能接受多少额外耗时、Token成本和UNKNOWN比例？
5. MVP究竟采用可信本地模型，还是必须抵抗恶意Agent？
6. Hermes `pre_verify`能否实现真正的结束拦截和上下文续跑？
7. DeepSeek Harness当前版本的结束阶段事件及兼容策略是什么？
8. WorkBuddy指公开SDK还是内部自研产品？
9. 维护者测试、Agent生成测试和AVR验证器之间如何分权？
10. 项目名称及开源许可证是否冲突？

### 16.4 最终建议

1. **是否值得进入MVP设计**  
   值得，但必须先完成MadeProof、Cortex Loop、Postcondition的实机Gap Test；不建议立即开发全场景平台。

2. **最适合的第一个目标用户**  
   每天在真实仓库中使用Coding Agent，并需要反复检查测试、构建及修改结果的开发者。

3. **最适合的第一个演示场景**  
   Agent修改代码后，最后一次变更未重新测试，AVR识别过期证据并阻止完成；随后通过维护者验收测试完成闭环。模拟DevOps作为第二个演示。

4. **最小差异化能力**  
   不是Stop Hook，而是“证据感知Pack编译＋Pack质量检定＋可审计的完成门禁”。跨Agent复用是放大器，不是单独壁垒。

5. **立项判断标准**  
   只有当AVR能在真实任务中显著减少人工监督，同时保持低错误放行、可接受误拒和可控成本，才值得继续扩展为通用平台。

**最终定位建议：**

> AVR不是“证明Agent永远正确”的系统，而是让每一次Agent完成声明都经过明确、独立、可复核且承认未知边界的验收。
