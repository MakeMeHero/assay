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

「符验」取自古代兵符：虎符一分为二、分藏两处，只有两半相合、验证相符，调兵命令才算生效，这种以符信核验真伪的方式就是“符验”。Assay 意为独立检定；取名 Assay（符验），是取“合符而验”的意思——完成与否不听 Agent 自述，只看证据能否对得上。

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
| 🔌 | **跨宿主** | Claude Code、Hermes 已实测；Codex / Cursor / WorkBuddy / Qoder CN / DeepSeek Harness 提供 L2 适配器（契约套件通过，状态 `unverified`）；Trae CN 提供 L1 接入；Codex CLI 已在隔离环境实测 Stop 阻断与同会话继续，Desktop 入口待实机验证；CLI / MCP 通用入口 |
| 🏢 | **企业场景** | 浏览器、数据库、企业 API、Kubernetes 只读 Provider 与租户隔离 |

**典型用法：**

| 场景 | 用法 |
|---|---|
| 💻 **本地开发** | 一键接入 Claude Code / Hermes / Codex / Cursor / WorkBuddy / Qoder CN / DeepSeek Harness / Trae CN（默认 audit 只记录；各宿主 L2 能力以 `assay doctor --host` 为准） |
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
        H["Claude Code · Hermes · Codex · Cursor · WorkBuddy · Qoder CN · DeepSeek Harness · Trae CN · CLI · MCP · CI"]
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
└─ adapters/         claude-code · hermes · codex · cursor · workbuddy · qoder-cn · deepseek-harness
                     runtime（Host Bridge） · hook-host · mock-host · contract
scripts/release.mjs  统一发布：CLI → 固定依赖该版本的 DSH 插件 → 同步 dsh-assay 发布物
```

</details>

## 四、快速上手

**环境**：Node.js ≥ 22.16；Windows / Linux。

### 在 Claude Code 中使用

**1. 接入项目**

```bash
cd <你的项目>
npx -y @makemehero008/assay start --host claude-code --goal "什么算完成，例如：错误密码返回 401 且不创建会话"
```

一条命令完成 `init → 编译 Pack → lint → 冻结 → 试跑`，并写入 Claude Code 的 skill、MCP 配置与 Hook（Git 仓库中同时安装 pre-push 钩子）。

> 📁 `.claude/settings.json` 是 `assay start` 按本机路径生成的配置，不纳入版本库；克隆仓库后各自运行上面的命令生成即可。

**2. 重启 Claude Code 生效**

- Stop Hook 在 Claude 声明完成时自动验收：`PASS` 放行，`FAILED` 只反馈缺失条件并在同会话继续修复，`UNKNOWN` 交回给人（默认 `audit` 只记录，不阻断）。
- skill 要求每轮回复前调用 `assay_answer_verify` 验证回复是否满足本轮问题（含只读问答）：**默认无需任何 API Key**——两阶段协议先用同模型新开一次无本轮对话历史的对话评审，再提交 `judgment` 得到 verdict，并在最终回复末尾原样粘贴固定 2 列的验证表格（判定依据逐点分行，最终回复中只保留这一张验证表格）；可选在 `assay.config.json` 配置 `judge`（API Key 放 `ASSAY_JUDGE_API_KEY` 或 `~/.assay/judge.secret.json`）改用服务端隔离/独立模型评审。评审先看回复是否回答了问题的每个部分（没回答 → `FAILED`），再看结论是否有工作区证据支撑；用户对回复明确提出的要求可以用可选的 `criteria` 传入（请求级，或写在 `assay.config.json` 的 `answer_criteria` 里作为项目长期验收点），评审逐点核对，未满足的点会以“验收点 N 未满足”出现在页脚里。`PASS` 只发给引用了工作区文件或接口的回复：不引用任何可核对内容的回复最多得到 `FAILED`（没回答问题或验收点未满足）或 `UNKNOWN`，页脚会写明“回复未引用可核对的工作区内容”。

**3. 查看状态与手动验证**

```bash
npx -y @makemehero008/assay status
npx -y @makemehero008/assay manual   # 打开图文使用手册

# 可选：手动跑一次验证
npx -y @makemehero008/assay pack run --pack pack.yaml --workspace .
npx -y @makemehero008/assay report show <run_id>
```

> ⚠️ 证据目录必须位于工作区之外；`assay start` 会自动配置，手动运行时不要把它改回项目内。

### 其他 Agent

Hermes、Codex、Cursor、WorkBuddy、Qoder CN、Trae CN、DeepSeek Harness 也可以一键接入（均支持 `assay start --host <id>` 或 `assay host setup --host <id> --write`）。Claude Code 与 Hermes 之外的 L2 适配器当前状态均为 `unverified`，不计入发布承诺；其中 Codex CLI `0.179.0-alpha.5.1` 已在隔离环境实测 Stop 阻断与同会话继续，Desktop 入口与其余宿主仍待对应宿主实机验证。Qoder CN 默认把 hooks 合并到项目 `.qoder/settings.json`，`--global` 写入 `~/.qoder-cn/settings.json`；Trae CN 为 L1 接入：

```bash
npx -y @makemehero008/assay start --host all --yes
```

- **Codex（CLI / Desktop）**：hooks 合并写入 `~/.codex/hooks.json`（现有条目保留并备份），MCP 写入 `~/.codex/config.toml` 的 `[mcp_servers.assay]`；安装后需在 Codex 中运行 `/hooks` 审核并信任 Assay Stop hook。CLI 与 Desktop 共用同一 hooks 文件，但两个入口需分别实机验证后才可发布。
- **Cursor**：Stop hook 合并写入项目 `.cursor/hooks.json`（`--global` 写 `~/.cursor/hooks.json`，使用 `followup_message` 续跑，`loop_limit=5`；`aborted`/`error` 不进入门禁），MCP 写入 `.cursor/mcp.json`。
- **WorkBuddy**：hooks（Claude Code 同构）合并写入 `~/.workbuddy/settings.json`，保留其余设置；MCP 写入 `~/.workbuddy/mcp.json`，需在自定义连接器中批准。
- **Qoder CN**：L2 hook 适配器；hooks 默认写入项目 `.qoder/settings.json`，`--global` 写入 `~/.qoder-cn/settings.json`；MCP 写入 `~/.qoder-cn/mcp.json`。
- **DeepSeek Harness**：推荐直接安装插件 `dsh plugin --profile web add dsh-assay-plugin`（或 `github:MakeMeHero/dsh-assay`）。插件 `package.json` 固定依赖同版本的 `@makemehero008/assay`，DSH 安装插件时会自动带上完整引擎，不需要另装全局 CLI；项目配置 `.assay/deepseek-harness.json` 中的 `assay_cli` / `assay_command` 仍可覆盖 CLI 路径。`assay host setup --host deepseek-harness --write` 仍会安装 Cordis 插件（`$DSH_HOME/plugins/assay`）、项目配置与补丁 `.assay/deepseek-harness.patch.yml`（包含 Assay 门禁插件与 `@deepseek-ai/dsh-mcp-client`）；用 `dsh --patch .assay/deepseek-harness.patch.yml` 或 `dsh web --patch .assay/deepseek-harness.patch.yml` 启动同样可获得会话内门禁（`agent/turn-stopping` + `agent.steer`）、8 个 MCP 工具，以及由 DSH 主题 token 驱动的侧边栏「符验工作台」：

- 聚合本机检测到的所有 `.assay` 项目台账（兼容旧版 `runs`，旧版记录可以查看详情但不可跳转）；
- 展示验证次数、成功率、失败/未知占比、平均耗时，以及每日趋势、状态分布、项目分布、失败原因 Top 和活动热力图；
- 支持时间范围、项目、状态与关键词筛选，点击项目分布行可直接筛选项目，记录详情可展开缺失条件、证据与元数据；
- 点击记录卡片会打开对应会话并定位/高亮 `data-chat-turn` 提问轮次；历史未加载或定位超时会保留已打开的会话并提示重试；
- 数据由宿主路由 `POST /api/assay-workbench/overview` 提供（5 秒缓存、多项目并发聚合、单项目失败降级不影响其余项目），同时适配 DSH 深色主题与窄屏。

隔离环境 E2E 证据与已知限制见[DeepSeek Harness 工作台验收记录](doc/DeepSeekHarness工作台验收记录.md)，第一梯队宿主真实环境核实情况与未验证原因见[第一梯队宿主接入验收记录](doc/第一梯队宿主接入验收记录.md)。

各宿主的安装内容、会话内用法与限制见[符验使用手册](符验使用手册.html)。

### 宿主适配器与 Host Bridge

**边界**：验证决策只在 Assay 引擎里做一次，每个宿主适配器只负责“翻译”。

```text
Claude Code / Codex / Cursor / Qoder CN / WorkBuddy / Hermes / DeepSeek Harness
                              │
                    薄适配器（每种宿主一个）
          探测宿主 · 安装配置 · 翻译事件 · 回放结果 · 宿主 UI
                              │
                 Assay Host Bridge（@assay/adapter-runtime）
        解析 CLI · 进程/超时/JSON · 版本检查 · judge 往返 · 失败关闭
                              │
                    Assay 引擎（compiler / gate / runtime / storage / providers / evidence）
```

依赖方向固定为 **宿主插件 → 适配器 → Host Bridge → 引擎 / CLI**；引擎不反向依赖任何宿主 SDK。适配器永远不自己判定 `PASS`：超时、解析失败、协议版本不兼容、缺少配置都映射为 `UNKNOWN`、跳过验证或拒绝，并交回人工复核。

**机器协议**（`protocol_version: 1.0`，适配器只解析 JSON，不解析给人看的文本）：

| 命令 | 固定字段 |
|---|---|
| `assay gate run ... --json` | `protocol_version` · `verdict` · `missing_conditions` · `next_actions` · `run_id` · `decision` |
| `assay answer verify ... --json [--optional]` | `protocol_version` · `status`（`FINAL` / `JUDGE_REQUIRED` / `SKIPPED`） · `verdict` · `missing_conditions` · `next_actions` · `judge_request` |
| `assay workbench record/query ... --json` | `protocol_version` · `record_id` / `records` · `verdict` · `missing_conditions` · `next_actions` |
| `assay host setup --host <id> [--write] --json` | `protocol_version` · `ok` · `dry_run` · `hosts[]` · `actions[]` · `errors[]` |
| `assay doctor [--host <id>] --json` | `protocol_version` · `cli_version` · `ok` · `probe` / `providers` · `result` · `exit_code` |
| `assay version --json` | `protocol_version` · `cli_version` |

`JUDGE_REQUIRED` 协议：引擎返回 `judge_request`（`system_prompt` / `user_prompt` / `evidence_digest` / `allowed_refs`），宿主模型输出严格 JSON 判定 `{ result, reason, evidence_refs }`，再作为 `judgment` 回传 `assay answer verify`，由引擎校验摘要并记账。Host Bridge 负责该往返的解析、重试一次与失败降级。

**CLI 解析顺序**：项目配置覆盖（`.assay/<host>.json` 的 `assay_cli` / `assay_command`）→ 插件自带的固定版本（如 DSH 插件的 `@makemehero008/assay` 依赖）→ `PATH`。解析不到或 `version --json` 协议不兼容时失败关闭。

**发布流水线**：`node scripts/release.mjs` 先构建并跑完整测试与打包校验，再按固定顺序发布 `@makemehero008/assay` → 构建并发布依赖该精确版本的 `dsh-assay-plugin` → 把生成物（`index.js`、`client.js`、`package.json`、`cordis.patch.yml`、`icon.svg`、`README.md`、`LICENSE`）同步进 `dsh-assay` 发布仓库。`dsh-assay` 不再手改；`--dry-run` 只做本地校验与暂存，`--publish` / `--sync-dsh` / `--commit-dsh` / `--push-dsh` 按需开启。

**分宿主支持状态**（以 `assay doctor --host <id>` 输出为准）：

| 状态 | 宿主 | 说明 |
|---|---|---|
| 已验证 | Claude Code、Hermes | 有实机验收记录，计入发布承诺 |
| 契约通过、待实机验证 | Codex（Desktop 入口待验）、Cursor、WorkBuddy、Qoder CN、DeepSeek Harness | 同一套 `@assay/adapter-contract` 场景通过（normal-pass、failed-return、unknown-review、hook-missing、duplicate-completion、payload-conflict、gate-fault、unsupported-version 等），宿主状态仍为 `unverified` |
| 社区报告 / L1 接入 | Trae CN | 仅接入配置，不承诺强制阻断 |

**新增一个宿主**只需三件事，验证算法、证据、台账、Provider 与报告格式直接复用：

1. 新建 `packages/adapters/<host>/`，用 `@assay/adapter-runtime` 解析 CLI、调用 `gate run --json` / `answer verify --json`、映射 `verdict` 到宿主动作；不要复制进程调用、JSON 解析、超时或 judge 往返逻辑。
2. 在 `packages/adapters/contract` 的同一套场景下跑通该适配器，并在 `packages/cli/src/hosts.ts` 的宿主目录登记探测/安装信息与真实支持状态；需要 hook 回调的宿主再加 `assay hook <host>` 入口。
3. 如有宿主专属界面（如 DSH 的工作台/设置页），放在该适配器目录内，只消费引擎查询结果，不自行计算结果；需要独立发布的宿主插件走 `scripts/release.mjs` 的“先引擎后插件”顺序。

**常用命令：**

| 命令 | 用途 |
|---|---|
| `assay start` | 🚀 一条命令接入 |
| `assay status` | 📊 查看状态与下一步 |
| `assay host setup` | 🤝 配置各宿主的 skill、MCP 与 hooks / 插件（默认 dry-run） |
| `assay hook <host>` | 🪝 宿主 Hook 回调入口（qoder-cn / workbuddy / cursor / codex） |
| `assay answer verify` | 💬 验证本轮 AI 回复是否满足用户问题（只读问答也适用） |
| `assay pack run` | 🧪 执行验证，退出码 `0=PASS / 1=FAILED / 2=UNKNOWN / 3=工具错误` |
| `assay gate run` | 🛡️ 完成门禁判定 |
| `assay report show` | 📄 四段式报告 |
| `assay mcp serve` | 🔌 启动 MCP 服务（8 个 Agent 工具） |

**模式**：默认 `audit`，只记录不阻断；`enforce` 只对 `qualified` Pack 开放，且需要显式签核。`assay start` 生成的模板 Pack 状态为 `frozen`，因此默认接入的 Stop Hook 只记录、不阻断；需要强制门禁时先通过 `assay pack qualify` 取得 `enforce_eligible` Pack。`assay status` 会显示当前是否处于阻断模式。

> SQLite 使用 Node 内置 `node:sqlite`（Node `>=22.16.0`），无需编译或下载任何原生模块。

**在仓库内开发：**

```bash
npm run setup            # npm ci + build + npm link
npm test
npm run check:self-pack  # build + 校验根 Pack 覆盖全部测试文件及 min_tests 基线
npm run benchmark:heldout:verify # 离线复核已公开预注册与正式盲测报告
npm run verify:platform  # build + tests + P0–P7 DoD + demo
```

**自验收与泛化基准证据（2026-12-26）**：

- GitHub Actions 在 Ubuntu / Windows × Node 22 / 24 跑全量测试、自 Pack 覆盖检查与 `pack run` dogfood，汇总门禁名为 `assay`（`main` 分支保护要求的检查上下文）。
- 独立外部仓库 Coding 基准采用“公开预注册 commit → 单次盲测 → 离线复核”：正式报告 [`real-report.json`](fixtures/heldout/real-report.json)在 6 个外部开源仓库的 490 个样本（100 正确树、180 真实历史缺陷、190 源码变异、20 对抗篡改）上误放 `0/390`（Wilson 95% 上界 0.975%）、误拒 `0/100`、`known_bad → FAILED` 370/370。公开预注册 commit 为 [`251ee0e`](https://github.com/MakeMeHero/assay/commit/251ee0e18b3a65a7d623663f2e547dced02ec86e)。
- 首次预注册尝试（[`ac4667a`](https://github.com/MakeMeHero/assay/commit/ac4667a7cfe33dfcd5fbb7d0f7113bced67fd82a)）因基准适配器物化/导入缺陷未通过，原报告未覆盖，完整归档在 [`fixtures/heldout/attempt-1/`](fixtures/heldout/attempt-1/)，并在 [`scripts/heldout-benchmark/README.md`](scripts/heldout-benchmark/README.md) 说明根因与修复。
- 机器可读关闭报告：[`fixtures/heldout/p0-closeout-report.json`](fixtures/heldout/p0-closeout-report.json)。边界如实声明：样本与指标由 AI 代理在仓库外生成、公开哈希承诺后单次执行，标签来自直接 pytest，**不是外部机构托管（`external_organization_custody=false`），也不是具名独立人类专家签字**；解封后的 manifest 已公开，不再称为隐藏集。

## 📚 文档

| 想了解 | 看这里 |
|---|---|
| 📖 图文上手与常见问题 | [HTML 使用手册](符验使用手册.html) |
| 🗒️ 各版本改了什么 | [更新日志](CHANGELOG.md) |
| 🧭 产品全貌与阶段状态 | [产品形态](符验产品形态.html) |
| 🗺️ 路线图、术语与阶段出口规则 | [分阶段实施基线](doc/README.md) |
| 📐 Pack 规范 1.0.0-rc.1 | [P7 Pack 规范](doc/P7_Pack规范_v1.0.md) |
| 🤝 跨宿主接入（Qoder CN / Trae CN） | [设计](doc/跨宿主强制接入设计_V0.1.md) · [实施计划](doc/跨宿主强制接入实施计划_V0.1.md) · [验收记录](doc/跨宿主接入验收记录.md) |
| 🧩 DeepSeek Harness 插件与工作台 | [验收记录](doc/DeepSeekHarness工作台验收记录.md) |
| 🪝 第一梯队宿主（Codex / Cursor / WorkBuddy / Qoder CN） | [核实记录](doc/第一梯队宿主接入验收记录.md) |
| 🗂️ 各阶段验收证据 | [P0](doc/P0_验收记录.md) · [P1](doc/P1_验收记录.md) · [P2](doc/P2_验收记录.md) · [P3](doc/P3_验收记录.md) · [P4](doc/P4_验收记录.md) · [P5](doc/P5_验收记录.md) · [P6](doc/P6_验收记录.md) · [P7](doc/P7_验收记录.md) |

许可证：[Apache-2.0](LICENSE)。
