<div align="center">

![Assay 符验](assets/banner-zh.png)

# Assay（符验）

**Agent 可以声明完成。只有证据可以关闭任务。**

[![npm version](https://img.shields.io/npm/v/@makemehero008/assay?label=npm&color=cb3837)](https://www.npmjs.com/package/@makemehero008/assay)
[![Node](https://img.shields.io/badge/node-%E2%89%A522.16-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
![Platform](https://img.shields.io/badge/platform-Windows%20%7C%20Linux-0078D6)
[![Pack spec](https://img.shields.io/badge/Pack%20spec-1.0.0--rc.1-6f42c1)](doc/P7_Pack规范_v1.0.md)

**语言：** 中文 | [English](README_EN.md)

[这是什么](#一这是什么) · [能做什么](#二它能做什么) · [设计架构](#三设计架构) · [快速上手](#四快速上手) · [文档](#-文档)

</div>

**Assay（符验）** 是给 Agent 的“完成声明”做独立验收的工具。它不执行任务、不写代码，只回答一个问题：**在指定时间、指定 Pack、指定证据范围内，这次“完成”是否真的成立？**

> **📌 状态（2026-12-14）**：P0–P7 阶段出口已关闭（P2 附条件；P4 / P7 经项目所有者批准的**范围例外**关闭）；Windows + Linux 已验证，macOS 未验证。
>
> | P0 | P1 | P2 | P3 | P4 | P5 | P6 | P7 |
> |:--:|:--:|:--:|:--:|:--:|:--:|:--:|:--:|
> | ✅ | ✅ | ⚠️ 附条件 | ✅ | ⚠️ 范围例外 | ✅ | ✅ | ⚠️ 范围例外 |

---

## 一、这是什么

Agent 结束任务时通常会说“完成了”。这是一条**声明**，不是**证据**。

| | 常见问题 | 后果 |
|:--:|---|---|
| 🧪 | 测试根本没跑，或跑的是修改前的版本 | **假通过** |
| 🎯 | 只测了一个文件，却宣称整个任务完成 | **漏验** |
| 🚦 | 门禁只有“通过 / 失败”两态 | 证据不足时**被迫猜** |
| 🔗 | 结论没绑定版本、范围和时间 | **无法复核，也无法复用** |

Assay 把“完成”变成一次**可复核的判定**：

```mermaid
flowchart LR
    A["🤖 Agent<br/>声明完成"] --> B["🧊 冻结<br/>验证包"]
    B --> C["🔍 独立<br/>采集证据"]
    C --> D{"⚖️ 三态判定"}
    D --> E["📄 报告 / 凭证"]

    style A fill:#eef4ff,stroke:#5b8def
    style B fill:#eef4ff,stroke:#5b8def
    style C fill:#eef4ff,stroke:#5b8def
    style D fill:#f3eefc,stroke:#8b5cf6
    style E fill:#e8f8ef,stroke:#2da44e
```

| 传统流程 | 使用 Assay |
|---|---|
| Agent 说“完成” → 直接结束 | Agent 说“完成” → 独立验收 → `PASS` 才结束 |
| 只有通过 / 失败 | `PASS` / `FAILED` / `UNKNOWN` |
| “测试过了” | 证据 + 工作区指纹 + 时间 + Pack 版本 |
| 结论用完即弃 | 可回放、可签名、可撤销 |

> **三条原则**
>
> 1. 🗣️ **Agent 自述不是证据**
> 2. 🚫 **基础设施异常绝不产出 `PASS`**
> 3. 🤷 **答不上来就说 `UNKNOWN`，而不是猜**

## 二、它能做什么

| | 能力 | 说明 |
|:--:|---|---|
| 🛡️ | **完成门禁** | 在 Agent 结束时自动验收：`PASS` 放行、`FAILED` 留在原上下文修复、`UNKNOWN` 交回给人 |
| 🔍 | **独立证据** | 回到真实环境，用 File / Git / Test / HTTP / Browser / Database / API / K8s 只读采集 |
| ⚖️ | **三态判定** | 把“不知道”作为一等公民，证据缺失或异常不猜 |
| 📄 | **可复核报告** | 四段式：已验证 / 仅自述 / 未验证 / 失败与修复建议 |
| 🔁 | **回归资产** | 证据回放、环境复跑、失败转样本、Pack diff、CI + JUnit |
| 🔏 | **结果凭证** | Ed25519 签名、覆盖范围、撤销快照；下游按用途与上下文校验 |
| 🔌 | **跨宿主** | Claude Code、Hermes 已实测；Qoder CN / Trae CN 提供 L1 接入（skill + MCP + git 钩子，状态 `unverified`）；CLI / MCP 通用入口 |
| 🏢 | **企业场景** | 浏览器、数据库、企业 API、Kubernetes 只读 Provider 与租户隔离 |

**典型用法：**

| 场景 | 用法 |
|---|---|
| 💻 **本地开发** | 四宿主一键接入：Claude Code / Hermes 会话内自动验收（默认 audit 只记录）；Qoder CN / Trae CN 会话内引导 + git/CI 边界 |
| ⚙️ **CI** | 同一套 Pack 在流水线执行，退出码 `0/1/2/3`，输出 JUnit |
| 📤 **下游系统** | 把机器 `PASS` 变成带覆盖范围的签名凭证，供评测、记忆、Skill 消费 |
| 🏢 **企业验证** | 在只读凭据下验证真实业务状态，而不是只看页面“提交成功” |

**能做的 / 不能做的：**

| ✅ 能做的 | ❌ 不能做的 |
|---|---|
| 判断指定时间、Pack、证据范围内的任务是否达标 | 证明代码绝对无 Bug |
| 区分已验证、仅自述、未验证 | 保证用户意图被正确理解 |
| 在 Agent 结束时提供可强制、可审计的门禁 | 证明验证器本身绝对无缺陷 |
| 输出带覆盖范围、可签名、可撤销的凭证 | 抵抗同机最高权限的恶意 Agent（本地模式） |
| 把失败变成可回放、可训练、可比较的资产 | 替代评测平台、记忆系统、Skill 平台 |

> ⚠️ 本地模式是**防误判、防漏验工具**，不是操作系统级安全边界。“独立进程” ≠ “强隔离”。

## 三、设计架构

```mermaid
flowchart TB
    subgraph HOST["宿主 / Agent"]
        H["Claude Code · Hermes · Qoder CN · Trae CN · CLI · MCP · CI"]
    end
    subgraph ACCESS["接入层"]
        A["Hook · Adapter · MCP Server · CLI"]
    end
    subgraph CONTROL["控制面"]
        C["Compiler · Qualification · Gate · Credential"]
    end
    subgraph EXEC["执行面"]
        E["File · Git · Test · HTTP · Browser · DB · API · K8s"]
    end
    subgraph DATA["数据层"]
        D["SQLite（本地） · PostgreSQL（企业控制面）"]
    end
    O["📄 三态 Verdict · 四段式报告 · 结果凭证"]

    H -- "完成声明 / 统一事件" --> A
    A --> C
    C -- "调度检查" --> E
    E -- "只读证据" --> D
    D --> O

    style HOST fill:#f6f8fa,stroke:#d0d7de
    style ACCESS fill:#eef4ff,stroke:#5b8def
    style CONTROL fill:#f3eefc,stroke:#8b5cf6
    style EXEC fill:#e8f6fb,stroke:#0ea5e9
    style DATA fill:#fdf6e8,stroke:#bf8700
    style O fill:#e8f8ef,stroke:#2da44e
```

| 层 | 负责 | 明确不做 |
|---|---|---|
| **宿主层** | 执行任务、发出完成声明、调用门禁 | ❌ 不决定 `PASS / FAILED` |
| **接入层** | Hook / MCP / CLI / Adapter，统一事件与能力探测 | ❌ 不直接读环境、不做判定 |
| **控制面** | 编译与检定 Pack、调度验证、签发凭证 | ❌ 不直接访问工作区、数据库或浏览器 |
| **执行面** | 只读采集证据、执行 Check | ❌ 不聚合最终 Verdict |
| **数据层** | run / evidence / fingerprint / audit 持久化 | ❌ 不把证据留在被验证工作区 |
| **生态层** | Pack 规范、Provider SDK、公开基准、互操作套件 | ❌ 不宣称外部证据已取得 |

**一次验证的生命周期：**

```mermaid
flowchart LR
    S1["1️⃣ 定义完成<br/>Task Contract + Pack"] --> S2["2️⃣ 冻结 Pack<br/>digest + 签字"]
    S2 --> S3["3️⃣ 独立采集<br/>只读观察"]
    S3 --> S4["4️⃣ 门禁判定<br/>聚合 required"]
    S4 --> S5["5️⃣ 输出<br/>报告 / 凭证"]
    S5 --> S6["6️⃣ 沉淀<br/>回放 · CI · 下游"]

    style S1 fill:#eef4ff,stroke:#5b8def
    style S2 fill:#eef4ff,stroke:#5b8def
    style S3 fill:#e8f6fb,stroke:#0ea5e9
    style S4 fill:#f3eefc,stroke:#8b5cf6
    style S5 fill:#e8f8ef,stroke:#2da44e
    style S6 fill:#e8f8ef,stroke:#2da44e
```

1. **定义完成** — Task Contract + Pack（criteria / invariants / checks）
2. **冻结 Pack** — 写入 digest 与签字；之后语义变化必须新 revision
3. **独立采集** — Providers 只读观察；超时、异常、权限不足 → `UNKNOWN`
4. **门禁判定** — 聚合 required 条件，输出三态 Verdict
5. **输出** — 四段式报告；可选签发 Result Credential
6. **沉淀** — 回放、样本、CI、下游消费

**四个核心对象：**

| | 对象 | 作用 |
|:--:|---|---|
| 📦 | **Verification Pack** | 可版本化、可执行的“什么叫完成”；冻结后 Agent 不能静默修改 |
| 🧾 | **Evidence** | 带观察者、时间、工作区指纹、payload 摘要的状态记录；存在证据 ≠ 条件通过 |
| ⚖️ | **Verdict & Report** | 三态结论 + 四段式报告；失败必须具体到缺失条件 |
| 🔏 | **Result Credential** | 可签名、可撤销、带覆盖范围的完成事实 |

**三态判定：**

```mermaid
flowchart LR
    G{"⚖️ 门禁判定"}
    G -- "全部 required 通过<br/>证据新鲜" --> P["🟢 PASS<br/>允许结束 · exit 0"]
    G -- "任一 required<br/>可靠失败证据" --> F["🔴 FAILED<br/>阻止结束，返回缺失条件 · exit 1"]
    G -- "超时 / 异常 / 权限不足<br/>证据缺失或过期" --> U["🟡 UNKNOWN<br/>转人工，不猜测 · exit 2"]

    style G fill:#f3eefc,stroke:#8b5cf6
    style P fill:#e8f8ef,stroke:#2da44e
    style F fill:#fdecec,stroke:#cf222e
    style U fill:#fff6e0,stroke:#bf8700
```

| 判定 | 含义 | 门禁动作 |
|:--:|---|---|
| 🟢 `PASS` | 全部 required 通过，证据新鲜 | 允许结束 |
| 🔴 `FAILED` | 任一 required 得到可靠失败证据 | 阻止结束，只返回缺失条件与下一步 |
| 🟡 `UNKNOWN` | 超时、异常、权限不足、证据缺失或过期 | 转人工，不猜测 |

**四条不可违反的规则：**

> 1. 🔒 基础设施异常绝不产出 `PASS`
> 2. 🔒 Agent 自述不是证据
> 3. 🔒 冻结后的 Pack 不能被 Agent 静默修改
> 4. 🔒 每条判定绑定 Pack 版本 + 证据范围 + 时间

**技术栈：** `TypeScript` · `Node.js ≥ 22.16` · `SQLite / PostgreSQL` · `MCP stdio` · `Claude Code hooks`

<details>
<summary>📂 <b>代码结构</b>（点击展开）</summary>

```text
packages/
├─ core / schemas / storage / runtime
├─ providers/        File · Git · Test · HTTP · Browser · DB · API · K8s
├─ compiler / qualification / gate / regression / credential
├─ enterprise / sdk / mcp / cli
└─ adapters/         claude-code · hermes · mock-host · contract
```

</details>

## 四、快速上手

**环境**：Node.js ≥ 22.16；Windows / Linux。

### 🚀 第 1 步：在项目里接入

```bash
cd <你的项目>
npx -y @makemehero008/assay start --goal "什么算完成，例如：错误密码返回 401 且不创建会话"
```

一条命令完成：`init → 编译 Pack → lint → 冻结 → 试跑 → 安装 Claude Code Hook`。

```text
# 首次接入输出节选
onboard: freeze    status=frozen approved_by=<git user.name>
onboard: freeze    digest=sha256:…
run_id:  run_…
verdict: PASS
onboard: smoke     engine ok (exit 0); verdict reflects the current task state, not onboarding health
onboard: done
```

### ✅ 第 2 步：确认状态

```bash
npx -y @makemehero008/assay status
npx -y @makemehero008/assay manual   # 打开图文使用手册
```

### 🧪 第 3 步：手动跑一次验证（可选）

```bash
npx -y @makemehero008/assay pack lint pack.yaml
npx -y @makemehero008/assay pack run --pack pack.yaml --workspace .
npx -y @makemehero008/assay report show <run_id>
```

> ⚠️ 证据目录必须位于工作区之外；`assay start` 会自动配置，手动运行时不要把它改回项目内。

### 🤝 在其他 Agent 中使用（Claude Code / Hermes / Qoder CN / Trae CN）

在 Git 仓库根目录执行一条命令完成接入（Pack 自动编译并冻结，无需手工配置）：

```bash
npx -y @makemehero008/assay start --host all --yes
# 只接入本机已检测到的宿主： --host auto
# 指定宿主： --host claude-code,hermes,qoder-cn,trae-cn
```

一条命令完成 `init → 编译 Pack → lint → 冻结 → 试跑`，并按宿主写入接入物；安装完成后重启宿主一次即可使用。四个 Agent 的安装内容与使用方式如下（单独接入可执行 `assay start --host <id> --yes`；`start` 始终写入 Claude Code 默认 Hook）：

| Agent | 级别 · 状态 | 安装内容 | 会话内怎么用 | 落地边界 | 就绪检查 |
|---|---|---|---|---|---|
| **Claude Code** | L2 · 已发布 | `.claude/skills/assay/SKILL.md`、`.claude/settings.json`（五类 Hook）、`.mcp.json`、`.assay/claude-code.json` | 重启后生效；Stop Hook 自动验收：`PASS` 放行，`enforce` 下 `FAILED` 反馈缺失条件并在同会话继续修复（默认 `audit` 只记录不阻断）；skill 要求每轮回复前调用 `assay_answer_verify` | 会话内 Stop Hook + git pre-push | `assay doctor --host claude-code` |
| **Hermes** | L2 · 已发布 | `.agents/skills/assay/SKILL.md`、`$HERMES_HOME/plugins/assay` 插件、`.assay/hermes.json` | 重启后生效；`pre_verify` 在每轮结束时执行回复验证，有文件改动时叠加项目 Pack：`PASS` 放行，`enforce` 下 `FAILED` 返回 block 同会话继续（默认 `audit` 只记录不阻断）；纯只读问答由 skill 引导调用 `assay answer verify` 补位 | 插件 `pre_verify` + git pre-push | `assay doctor --host hermes` |
| **Qoder CN** | L1 · `unverified` | `.agents/skills/assay/SKILL.md`、`.qoder/skills/assay/SKILL.md`、合并 `~/.qoder-cn/mcp.json`（保留其他 server） | 重启后生效；AI 按 skill 主动调用 MCP `assay_answer_verify` / `assay_verify`（8 个工具，不可用时退回 CLI），最终答复带 `verdict` 与 `run_id`；不拦截完成消息 | 会话内仅建议；`git push` 前执行 `assay pack run --mode audit`，非 `PASS` 阻止推送 | `assay doctor --host qoder-cn` |
| **Trae CN** | L1 · `unverified` | `.agents/skills/assay/SKILL.md`、`.trae/skills/assay/SKILL.md`、合并 `%APPDATA%/Trae CN/User/mcp.json`（保留其他 server） | 同 Qoder CN（skill + MCP 主动验证，不拦截完成消息） | 同 Qoder CN（git / CI） | `assay doctor --host trae-cn` |

- 指定 `--host` 时默认安装 `.git/hooks/pre-push`（`--no-git-hook` 可关闭）；`git push --no-verify` 可绕过钩子，CI 侧 `assay ci` 仍然生效。
- 生成的 MCP / hook 配置自动指向已安装的 CLI；通过 npx 运行时固定到当前版本（`@makemehero008/assay@<version>`），无需手工指向本地路径（`--cli-path` 仅用于发布前本地调试）。安装器结束前会实际拉起 MCP 服务完成握手校验（8 个工具）。
- 也可分开执行：`assay host setup --host all --write`（只装 skill、MCP 与 Hermes 插件；`--global` 写入用户级 skills 目录）和 `assay hook install --git`（只装 pre-push 钩子，`--pre-commit` 可改为 pre-commit）。

**每轮回复都验证（含只读问答）**：skill 要求 AI 在发送任何最终回复前调用 MCP 工具 `assay_answer_verify`（或 CLI `assay answer verify`），提交用户本轮问题、待发送回复和工作区证据；只读问答不跑项目测试 Pack，有文件改动时再叠加项目 Pack。语义判定使用同模型独立调用（不带对话历史与推理过程）；在 `assay.config.json` 增加 `judge` 块并把 API Key 放进环境变量 `ASSAY_JUDGE_API_KEY`（或 `~/.assay/judge.secret.json`），未配置或调用失败时结论为 `UNKNOWN`，不会冒充 PASS；`assay doctor --judge` 可自检。

```json
"judge": {
  "provider": "openai-compatible",
  "base_url": "https://<同一模型的兼容 API>/v1",
  "model": "<同一模型名>",
  "api_key_env": "ASSAY_JUDGE_API_KEY",
  "temperature": 0,
  "prompt_version": "answer-judge-v1"
}
```

已接入过的宿主需要重新执行 `assay host setup --host all --write`（或 `assay start --host auto`）刷新 skill。

Qoder CN / Trae CN 在真实会话验收前能力状态仍为 `unverified`（`doctor` 同时显示本地就绪检查），用 `assay doctor --host qoder-cn` 查看。

**常用命令：**

| 命令 | 用途 |
|---|---|
| `assay start` | 🚀 一条命令接入 |
| `assay status` | 📊 查看状态与下一步 |
| `assay host setup` | 🤝 配置四宿主的 skill、MCP 与 Hermes 插件（默认 dry-run） |
| `assay answer verify` | 💬 验证本轮 AI 回复是否满足用户问题（只读问答也适用） |
| `assay pack run` | 🧪 执行验证，退出码 `0=PASS / 1=FAILED / 2=UNKNOWN / 3=工具错误` |
| `assay gate run` | 🛡️ 完成门禁判定 |
| `assay report show` | 📄 四段式报告 |
| `assay mcp serve` | 🔌 启动 MCP 服务（8 个 Agent 工具） |

**模式**：默认 `audit`，只记录不阻断；`enforce` 只对 `qualified` Pack 开放，且需要显式签核。

> 🇨🇳 **中国网络**：首次安装 `better-sqlite3` 前，建议执行
> `npm config set better_sqlite3_binary_host_mirror https://npmmirror.com/mirrors/better-sqlite3`

**在仓库内开发：**

```bash
npm run setup            # npm ci + build + npm link
npm test
npm run verify:platform  # build + tests + P0–P7 DoD + demo
```

## 📚 文档

| 想了解 | 看这里 |
|---|---|
| 📖 图文上手与常见问题 | [HTML 使用手册](符验使用手册.html) |
| 🧭 产品全貌与阶段状态 | [产品形态](符验产品形态.html) |
| 🗺️ 路线图、术语与阶段出口规则 | [分阶段实施基线](doc/README.md) |
| 📐 Pack 规范 1.0.0-rc.1 | [P7 Pack 规范](doc/P7_Pack规范_v1.0.md) |
| 🤝 跨宿主接入（Qoder CN / Trae CN） | [设计](doc/跨宿主强制接入设计_V0.1.md) · [实施计划](doc/跨宿主强制接入实施计划_V0.1.md) · [验收记录](doc/跨宿主接入验收记录.md) |
| 🗂️ 各阶段验收证据 | [P0](doc/P0_验收记录.md) · [P1](doc/P1_验收记录.md) · [P2](doc/P2_验收记录.md) · [P3](doc/P3_验收记录.md) · [P4](doc/P4_验收记录.md) · [P5](doc/P5_验收记录.md) · [P6](doc/P6_验收记录.md) · [P7](doc/P7_验收记录.md) |

许可证尚未选定（TBD）。