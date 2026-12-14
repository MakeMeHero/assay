# Assay（符验）

> **Agent 可以声明完成。只有证据可以关闭任务。**

[![npm version](https://img.shields.io/npm/v/@makemehero008/assay?label=npm&color=cb3837)](https://www.npmjs.com/package/@makemehero008/assay)
[![Node](https://img.shields.io/badge/node-%E2%89%A522.16-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
![Platform](https://img.shields.io/badge/platform-Windows%20%7C%20Linux-0078D6)
[![Pack spec](https://img.shields.io/badge/Pack%20spec-1.0.0--rc.1-6f42c1)](doc/P7_Pack规范_v1.0.md)

**Assay（符验）** 是一个跨 Agent 的独立任务验证平台：在 Agent 宣称“我完成了”的完成边界上，它回到真实环境独立采集证据，用可版本化的验证包（Verification Pack）判定任务是否真的达成，输出 `PASS / FAILED / UNKNOWN` 三态结论与可复核报告，并把可信结论供给 CI、评测、记忆与 Skill 系统。

它不执行任务，也不替 Agent 写代码；它只回答一个问题：**在指定时间、指定 Pack、指定证据范围内，这次“完成”是否成立？** 答不上来时，它说 `UNKNOWN`，而不是猜。

**语言：** 中文 | [English](README_EN.md)

---

## 30 秒上手

需要 **Node.js ≥ 22.16**，无需克隆仓库：

```bash
cd <你的项目>
npx -y @makemehero008/assay start --goal "什么算完成，例如：登录接口在错误密码时返回 401，且不创建会话"
```

一条命令完成：初始化 → 编译 Pack → 冻结（写入 digest 与签字）→ lint → 试跑一次 → 安装 Claude Code Hook。已经配置过的项目可以从任意子目录执行 `assay start`：它会向上找到 `assay.config.json`，并复用已有的 Pack 与工作区。示例输出：

```text
onboard: config    assay.config.json
onboard: pack      compiled draft pack.yaml
onboard: freeze    status=frozen approved_by=<name>
onboard: smoke     engine ok (exit 0)
adapter config:    .assay/claude-code.json
hook settings:     .claude/settings.json
onboard: done
```

查看状态与手册：

```bash
npx -y @makemehero008/assay status    # config / Pack / Hook / 最近 verdict / 下一步
npx -y @makemehero008/assay manual    # 打开图文使用手册
```

> 默认 `audit` 模式：只记录、不阻断。`enforce` 只对通过检定的 Pack 开放，且需要显式签核。
>
> 中国网络首次安装 `better-sqlite3` 前，建议先配置二进制镜像：
> `npm config set better_sqlite3_binary_host_mirror https://npmmirror.com/mirrors/better-sqlite3`

**会在多个项目反复使用？** 全局安装一次：

```bash
npm i -g @makemehero008/assay
assay start --goal "..."
assay status
```

**想参与开发？** 在仓库内：

```bash
npm run setup     # npm ci + npm run build + npm link
```

> 模板 Pack 要求目标项目有 `package.json` 和可被 `node --test` 发现的测试；没有测试也能完成安装，但试跑会诚实地给出“无法给出有意义的 PASS”。自定义验收可用 `--pack` 指定手写 Pack。

## 为什么需要 Assay

Agent 说“完成了”，这是一条声明，不是证据。常见的漏验：

- 测试根本没跑，或跑的是修改前的版本；
- 只跑了单个文件，却宣称整个任务通过；
- 把“我改好了”写进总结，但没有独立观察；
- 门禁只有通过/失败两态，证据不足时被迫猜。

Assay 的答案：

- **独立观察**：回到真实环境，用 File / Git / Test / HTTP（企业场景再加 Browser / Database / Enterprise API / Kubernetes）采集证据；
- **三态判定**：`PASS` / `FAILED` / `UNKNOWN`，把“不知道”作为一等公民；
- **证据绑定**：每条判定绑定 Pack 版本、证据范围与时间，三者缺一即判定无效；
- **可复核**：四段式报告，失败具体到缺失条件，而不是“再试一次”。

两条硬约束：

1. **Agent 自述永远不会被升级为独立证据。**
2. **基础设施异常（崩溃、超时、权限不足、证据缺失）绝不产出 `PASS`。**

## 它如何工作

```text
任务目标
  → 验收合同（Task Contract）
  → 验证包（Verification Pack）：编译 → 冻结 → 检定
  → 独立采集证据（Evidence）
  → 完成门禁（Completion Gate）
  → 三态判定（Verdict）
  → 四段式报告 + 结果凭证
  → 供给 CI / 评测 / 记忆 / Skill / 企业审计
```

| 判定 | 含义 | 门禁动作 |
|---|---|---|
| `PASS` | 全部 required 检查通过，且证据新鲜 | 允许结束 |
| `FAILED` | 任一 required 检查得到可靠失败证据 | 阻止结束，只返回缺失条件与下一步 |
| `UNKNOWN` | 超时、异常、权限不足、证据缺失或过期 | 转人工，不猜测 |

报告固定四段：① 已验证 ② 仅自述 ③ 未验证（即使为空也必须存在）④ 失败与修复建议。人工覆盖记录为 `HUMAN_OVERRIDDEN`，**保留原机器 verdict，不改写历史**。

## 核心概念

| 概念 | 一句话 |
|---|---|
| **Verification Pack** | 一份可版本化、可执行的“什么叫完成”：criteria、invariants、checks 与 digest；冻结后 Agent 不能静默修改。 |
| **Evidence** | 独立观察者在某个时间采集的状态记录：观察者、时间、工作区指纹、payload 摘要。证据存在，不等于条件通过。 |
| **Verdict & Report** | 三态结论与四段式报告；失败必须具体到缺失条件。 |
| **Result Credential** | 把机器 `PASS` 变成下游可消费、可签名、可撤销的完成事实，覆盖范围是一等公民。 |

## 已实现的能力（P0–P7）

| 阶段 | 能力 | 关键证据 | 出口状态 |
|---|---|---|---|
| P0 | 本地验证内核：领域模型、Schema、SQLite、4 类 Provider、CLI | DoD 12/12（Windows + Linux） | 完整关闭 |
| P1 | Coding 闭环：工作区指纹、测试新鲜度、`protected_paths`、Compiler、Qualification、Shadow | DoD 16/16；4 个真实仓库 33/33 复核正确，误拒 0%、UNKNOWN 0% | 完整关闭 |
| P2 | 完成门禁：Gate 状态机、2 轮修复治理、Claude Code Hook、MCP、人工覆盖 | verify 13/13；Claude Code 2.1.346 headless 实测；19 个 DoD 场景 | 附条件关闭 |
| P3 | 跨 Agent 协议：统一事件模型、Mock Host、契约测试、Claude Code + Hermes 适配器 | verify 14/14；跨宿主一致性 240/240；契约 11/11 + 12/12 | 完整关闭 |
| P4 | 回归资产：证据回放、环境复跑、失败转样本、Pack diff、CI/JUnit、LangSmith 兼容导出 | verify 16/16；回放 7/7、Provider 调用 0；样本 53 条 | 范围例外关闭 |
| P5 | 可信经验输出：Ed25519 结果凭证、覆盖范围四段语义、撤销快照与派生级联 | verify 17/17；25/25 反例拦截、43/43 篡改拒绝；Claude-Mem 17.3.7 真实接入 | 完整关闭 |
| P6 | 浏览器与企业场景：四类只读 Provider、租户隔离、Runner、Secret Broker、审计链 | verify 19/19；204 条冻结样本；租户隔离 11/11；真实 PostgreSQL / k3s / Keycloak | 完整关闭 |
| P7 | 标准与生态：Pack 规范 1.0.0-rc.1、Provider SDK、公开基准、互操作与认证 | verify 20/20；基准期望匹配 130/130；红线回归 8/8 | 范围例外关闭 |

> 状态截至 2026-12-14。全量测试 269 项：Windows 268 通过 + 1 平台跳过；Linux 基线 268/268。复验命令：`npm run verify:platform`。

**三条必须一起读的注记：**

- **P2 附条件**：`enforce` 仅在试点仓库与单个 `qualified` Pack 上开启，默认仍为 `audit`；交互式 TUI 目视确认、真实误放样本仍是遗留观察项。
- **P4 / P7 范围例外**：P4 的远端 PR 展示、供应商托管评测平台实机接收两项外部证据未取得（2026-12-13 批准）；P7 的外部团队仅凭规范互操作、非 Assay 团队 Provider 认证、5 名真实用户连续 4 周留存三项外部证据未取得（2026-12-14 批准）。**范围例外不等于外部验证完成**，这些缺口是遗留观察项。
- **平台边界**：当前支持范围是 Windows + Linux；macOS 的 P0/P1 验证经项目所有者决定延期，未验证。Hermes 的 L2 真实模型证据平台为 Windows，Linux 只验证确定性契约与跨宿主驱动。

## 命令速查

**接入与检查**

| 命令 | 作用 |
|---|---|
| `assay start` | 一条命令接入：init、编译、冻结、lint、试跑、安装 Hook |
| `assay status` | 查看 config / Pack / Hook / 最近 verdict / 下一步 |
| `assay manual` | 打开图文使用手册 |
| `assay doctor [--host <name>]` | 检查宿主与能力矩阵 |

**验证与报告**

| 命令 | 作用 |
|---|---|
| `assay pack lint <pack.yaml>` | 校验 Pack 语义与 Provider 参数 |
| `assay pack compile --task-id <id> --goal <text> --workspace <dir>` | 生成 draft Pack |
| `assay pack run --pack <pack.yaml> --workspace <dir>` | 执行验证，退出码 0/1/2/3 |
| `assay report show <run_id>` | 输出四段式报告 |
| `assay verdict show / override` | 查看判定 / 人工覆盖（保留原 verdict） |

**完成门禁**

| 命令 | 作用 |
|---|---|
| `assay gate run / report` | 门禁判定与汇总报告 |
| `assay gate review <id> --result correct\|incorrect\|unknown` | 人工复核门禁决定 |
| `assay hook install --write` | 写入项目级 Claude Code 设置 |
| `assay mcp serve` | stdio MCP 服务（7 个 Agent 工具） |
| `assay task show <task_id>` | 查看任务状态机 |

**回归、凭证与生态**

| 命令 | 作用 |
|---|---|
| `assay scenario export / replay` | 导出场景 / 证据回放（不调用 Provider） |
| `assay sample candidates / approve / list` | 失败转样本与人工审批 |
| `assay ci` | CI 门禁：退出码 0/1/2/3、JUnit XML、一次性工作区 |
| `assay pack diff` | 识别 Pack 破坏性变更与历史影响 |
| `assay credential key / issue / verify / assert / revoke / snapshot` | 结果凭证全生命周期 |
| `assay provider conformance / certify / verify-certification` | 第三方 Provider 一致性、认证与独立校验 |
| `assay enterprise bootstrap / serve / audit export` | 企业控制面 |

`assay pack run` 退出码：`0=PASS`、`1=FAILED`、`2=UNKNOWN`、`3=工具自身错误`。

## 支持范围

| 入口 | 状态 |
|---|---|
| CLI | 已实现；手动验证、脚本、CI |
| MCP（stdio） | 已实现；7 个 Agent 工具，拒绝审批类工具 |
| Claude Code Hook | 2.1.346 实测；五类生命周期事件与 Stop 门禁 |
| Hermes | 2026.9.24 实测；L2 Python 薄适配器 |
| 其他 MCP / CLI Agent | L1 兼容路径（DeepSeek Harness、WorkBuddy、pi 等）；**兼容不等于已验证** |
| CI | 退出码 0/1/2/3、JUnit、一次性工作区 |

平台：**Windows + Linux**（均有 `verify:platform` 存档）；macOS 未验证。运行时：**Node.js ≥ 22.16**。

## 项目状态与开放边界

P0–P7 共 8 个阶段出口已全部关闭：其中 P2 附条件关闭，P4 / P7 经项目所有者批准的范围例外关闭。范围例外只表示“本地可实施交付已完成、外部证据缺口被显式记录”，**不得据此宣称完整项目、规范 v1.0 已冻结、外部互操作已经完成或生产可用**。

开放边界（必须和上面的数字一起读）：

- **P2**：`enforce` 未全面启用，默认 `audit`；真实误放样本仍是观察项。
- **P4**：远端 PR 展示、供应商托管评测平台实机接收未取得，本地等价表格与本地接收端不替代外部证据。
- **P5**：真实下游仅覆盖 Claude-Mem 17.3.7 与 Windows 宿主，其他记忆平台未接入。
- **P6**：真实系统（PostgreSQL 16.16、k3s v1.31.5、Keycloak 26.0.8）均非生产部署；安全评审为 AI 代理签核 `APPROVED_WITH_CONDITIONS`，不是独立第三方评审/渗透测试/人类签字。
- **P7**：外部团队互操作、非 Assay 团队 Provider 认证、真实用户留存未取得；合成基准没有隐藏划分，不得据此宣称泛化能力。
- **平台**：macOS 未验证；Hermes 的 L2 实机证据在 Windows。

### 威胁模型（先读）

Assay 的本地模式是**可信本地开发环境中的防误判、防漏验工具**，不是抵抗同机最高权限恶意 Agent 的安全边界。

**“独立进程” ≠ “强隔离”。** 当 Agent 与 Assay 使用同一操作系统用户运行时，即使证据目录位于工作区之外，Agent 仍可能修改 Pack、测试、证据、进程或配置。目录约定与摘要校验只能帮助检测篡改，不能提供操作系统级防写或不可否认性；需要强隔离时，必须使用独立用户、只读挂载、沙箱或独立 Runner。

## 能力与边界声明

> 以下两组表述必须同时出现。只讲“能做的”，或把规划写成已实现，均视为对外表述违规。

### Assay 能做的

- 判断“在指定时间、指定 Pack、指定证据范围内，任务是否满足验收条件”；
- 指出哪些条件已验证、哪些只有自述、哪些根本没有验证；
- 在 Agent 结束时提供可强制、可审计的完成门禁；
- 把可信结果以带覆盖范围的凭证形式输出；
- 把失败变成可回放场景、可训练样本、可比较回归。

### Assay 不能做的

- 证明代码绝对无 Bug；
- 保证用户意图被正确理解（意图确认是另一件事）；
- 证明验证器本身绝对无缺陷；
- 抵抗拥有同机最高权限的恶意 Agent（本地模式）；
- 替代评测平台、记忆系统、Skill 平台。

## 八条全局红线

1. 基础设施异常绝不产出 `PASS`
2. Agent 自述不是证据
3. Pack 冻结后 Agent 不能静默修改
4. 人工覆盖不篡改机器判定
5. 失败只重试验证，不重放写操作
6. 无法自动验证的条件必须显式列出
7. “未验证” ≠ `PASS`
8. 每条判定绑定 Pack 版本 + 证据范围 + 时间

## 常见问题

**会不会阻断我的 Agent？**
默认 `audit`，只记录不阻断。`enforce` 只对 `qualified` Pack 开放，且安装时需要 `--acknowledge-enforce`。

**没有测试的项目能用吗？**
能完成接入，但试跑会给出“无法给出有意义的 PASS”。可以用手写 Pack 或 `--pack` 指定自定义验收；无法自动验证的条件会显式列为未验证。

**它和评测平台 / 记忆系统是什么关系？**
Assay 站在它们上游：向下独立观察环境，向上提供“带覆盖范围的完成事实”。P5 的结果凭证通过 `assert_usable_for` 校验用途与上下文，上下文不匹配时不可用。

**数据会离开本机吗？**
本地模式使用本机 SQLite 与只读 Provider；是否发起网络请求取决于 Pack 中的 Provider 配置。企业控制面需要显式部署 PostgreSQL，不是默认开启的云服务。

**支持 macOS 吗？**
暂未验证，当前支持范围是 Windows + Linux。P0/P1 的 macOS 验证经项目所有者决定延期。

**为什么是 `UNKNOWN` 而不是失败？**
证据不足时，“失败”和“通过”都是猜测。`UNKNOWN` 明确告诉你哪里没验到，并转人工处理。

## 文档导航

| 文档 | 内容 |
|---|---|
| [分阶段实施基线](doc/README.md) | P0–P7 路线图、全局红线、术语与阶段出口规则 |
| [HTML 使用手册](assay-manual.html) | 图文上手、安装与常见问题 |
| [产品形态](assay-product-vision-c4f8.html) | 图表化产品总览与 P0–P7 状态 |
| [P0–P7 状态报告](assay-p0-p7-status-report.html) | 阶段证据汇总 |
| [P0 验收记录](doc/P0_验收记录.md) | 本地验证内核 |
| [P1 验收记录](doc/P1_验收记录.md) | Coding 闭环 |
| [P2 验收记录](doc/P2_验收记录.md) | 完成门禁 |
| [P2 enforce 签核与试点](doc/P2_enforce_签核与试点.md) | enforce 范围与再审条件 |
| [P3 验收记录](doc/P3_验收记录.md) | 跨 Agent 协议 |
| [P4 验收记录](doc/P4_验收记录.md) | 回归资产 |
| [P5 验收记录](doc/P5_验收记录.md) | 可信经验输出 |
| [P5 凭证使用说明](doc/P5_凭证使用说明.md) | 下游消费凭证前必读 |
| [P6 验收记录](doc/P6_验收记录.md) | 浏览器与企业场景 |
| [P6 安全评审记录](doc/P6_安全评审记录.md) | 威胁复核与残留风险 |
| [P7 Pack 规范 v1.0（1.0.0-rc.1）](doc/P7_Pack规范_v1.0.md) | 规范文本与互操作要求 |
| [P7 验收记录](doc/P7_验收记录.md) | 标准与生态 |
| [P7 阶段出口决定](doc/P7_阶段出口决定.md) | 范围例外与禁止表述 |

## 开发与验证

```bash
npm ci
npm run build
npm test                 # 全量测试（含 build）
npm run verify:platform  # build + tests + P0–P7 DoD + demo，并归档当前平台证据

npm run demo:p1:coding   # 可一键跑的 Coding 演示
npm run demo:p1:devops   # 本地模拟 DevOps 演示

node fixtures/p7/run-dod.mjs   # P7 DoD
```

仓库结构：`packages/`（core、schemas、storage、runtime、providers、compiler、qualification、gate、regression、credential、enterprise、sdk、mcp、cli、adapters）、`fixtures/`（P0–P7 已知正确/错误/对抗样本）、`demo/`、`doc/`、`scripts/`。

## 参与贡献

欢迎通过 Issue 报告问题或提交 PR。改动涉及 Pack 语义、Schema、验收阈值或对外表述时，请先阅读 [分阶段实施基线](doc/README.md) 中的文档一致性与变更控制规则。

## 许可证

尚未选定（TBD）。项目名称、开源许可证与对外发布权仍是待确认事项，见 [doc/README.md §十一](doc/README.md)。