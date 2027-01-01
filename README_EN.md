<div align="center">

![Assay](assets/banner-en.png)

# Assay (符验)

**Agents can claim completion. Only evidence can close a task.**

[![npm version](https://img.shields.io/npm/v/@makemehero008/assay?label=npm&color=cb3837)](https://www.npmjs.com/package/@makemehero008/assay)
[![Node](https://img.shields.io/badge/node-%E2%89%A522.16-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
![Platform](https://img.shields.io/badge/platform-Windows%20%7C%20Linux-0078D6)
[![Pack spec](https://img.shields.io/badge/Pack%20spec-1.0.0--rc.1-6f42c1)](doc/P7_Pack规范_v1.0.md)

**Language:** [中文](README.md) | English

[What is Assay](#1-what-is-assay) · [Capabilities](#2-what-it-can-do) · [Architecture](#3-architecture) · [Quick start](#4-quick-start) · [Docs](#-documentation)

</div>

**Assay (符验)** independently verifies an agent's "done" claim. It does not run tasks or write code; it answers one question: **given this time, this Pack and this evidence scope, does the completion actually hold?**

The name 符验 (fú yàn) comes from ancient military tallies: a tiger tally was split in two and kept in separate hands, and a command took effect only when the two halves matched and verified — this way of verifying by tally was called 符验. "Assay" means an independent test; the name Assay (符验) carries the same idea — completion is never taken from an agent's claim, only from whether the evidence matches.

---

## 1. What is Assay

When an agent finishes, it usually says "done". That is a **claim**, not **evidence**.

| | Common problem | Consequence |
|:--:|---|---|
| 🧪 | Tests never ran, or ran against pre-change code | **False pass** |
| 🎯 | One file was tested, the whole task was declared done | **Missed verification** |
| 🚦 | The gate has only pass/fail states | It has to **guess** when evidence is insufficient |
| 🔗 | The verdict is not bound to version, scope and time | **Cannot be reviewed or reused** |

Assay turns "done" into a **reviewable decision**:

```mermaid
flowchart LR
    A["🤖 Agent<br/>claims done"] --> B["🧊 Freeze the<br/>Verification Pack"]
    B --> C["🔍 Collect evidence<br/>independently"]
    C --> D{"⚖️ Three-state<br/>verdict"}
    D --> E["📄 Report /<br/>Credential"]

    style A fill:#eef4ff,stroke:#5b8def
    style B fill:#eef4ff,stroke:#5b8def
    style C fill:#eef4ff,stroke:#5b8def
    style D fill:#f3eefc,stroke:#8b5cf6
    style E fill:#e8f8ef,stroke:#2da44e
```

| Conventional flow | With Assay |
|---|---|
| Agent says "done" → task ends | Agent says "done" → independent verification → ends only on `PASS` |
| Pass / fail only | `PASS` / `FAILED` / `UNKNOWN` |
| "The tests passed" | Evidence + workspace fingerprint + time + Pack version |
| Verdicts are disposable | Replayable, signable, revocable |

> **Three principles**
>
> 1. 🗣️ **Agent self-reports are not evidence**
> 2. 🚫 **Infrastructure failures never produce `PASS`**
> 3. 🤷 **When it cannot answer, it says `UNKNOWN` instead of guessing**

## 2. What it can do

| | Capability | Description |
|:--:|---|---|
| 🛡️ | **Completion gate** | Verifies automatically when an agent finishes: `PASS` lets it end, `FAILED` keeps it fixing in context, `UNKNOWN` goes to a human |
| 🔍 | **Independent evidence** | Returns to the real environment and reads File / Git / Test / HTTP / Browser / Database / API / K8s |
| ⚖️ | **Three-state verdict** | Treats "don't know" as a first-class outcome; missing evidence or errors are never guessed away |
| 📄 | **Reviewable report** | Four parts: verified / self-reported only / unverified / failures and remediation |
| 🔁 | **Regression assets** | Evidence replay, environment re-run, failure-to-sample, Pack diff, CI + JUnit |
| 🔏 | **Result credential** | Ed25519 signature, coverage scope, revocation snapshots; downstream validates usage and context |
| 🔌 | **Cross-host** | Claude Code and Hermes tested; Codex / Cursor / WorkBuddy / Qoder CN / DeepSeek Harness ship L2 adapters (contract suites pass, status `unverified`); Trae CN L1 setup; Codex CLI Stop blocking and same-session resume verified in an isolated environment, Desktop entry still pending real verification; CLI / MCP are universal entry points |
| 🏢 | **Enterprise scenarios** | Read-only Browser, Database, Enterprise API and Kubernetes providers plus tenant isolation |

**Typical uses:**

| Scenario | Usage |
|---|---|
| 💻 **Local development** | One-command setup for Claude Code / Hermes / Codex / Cursor / WorkBuddy / Qoder CN / DeepSeek Harness / Trae CN (audit records only by default; check each host's L2 capability with `assay doctor --host`) |
| ⚙️ **CI** | Run the same Pack in the pipeline, exit codes `0/1/2/3`, JUnit output |
| 📤 **Downstream systems** | Turn a machine `PASS` into a signed credential with coverage, consumed by evaluation, memory and skill systems |
| 🏢 **Enterprise verification** | Verify real business state with read-only credentials, not just a page saying "submitted" |

**What Assay can and cannot do:**

| ✅ Can do | ❌ Cannot do |
|---|---|
| Decide whether a task meets acceptance at a given time, Pack and evidence scope | Prove code has absolutely no bugs |
| Distinguish verified, self-reported only, and unverified | Guarantee that user intent was understood correctly |
| Provide an enforceable, auditable gate at the end of an agent session | Prove the verifier itself is absolutely free of defects |
| Emit credentials with coverage scope, signature and revocation | Resist a same-machine highest-privilege malicious agent (local mode) |
| Turn failures into replayable, trainable, comparable assets | Replace evaluation platforms, memory systems or skill platforms |

> ⚠️ Local mode is a **false-positive and missed-verification guard**, not an OS-level security boundary. "Separate process" ≠ "strong isolation".

## 3. Architecture

```mermaid
flowchart TB
    subgraph HOST["Host / Agent"]
        H["Claude Code · Hermes · Codex · Cursor · WorkBuddy · Qoder CN · DeepSeek Harness · Trae CN · CLI · MCP · CI"]
    end
    subgraph ACCESS["Access layer"]
        A["Hook · Adapter · MCP Server · CLI"]
    end
    subgraph CONTROL["Control plane"]
        C["Compiler · Qualification · Gate · Credential"]
    end
    subgraph EXEC["Execution layer"]
        E["File · Git · Test · HTTP · Browser · DB · API · K8s"]
    end
    subgraph DATA["Data layer"]
        D["SQLite (local) · PostgreSQL (enterprise control plane)"]
    end
    O["📄 Three-state verdict · four-part report · result credential"]

    H -- "completion claim / unified events" --> A
    A --> C
    C -- "schedules checks" --> E
    E -- "read-only evidence" --> D
    D --> O

    style HOST fill:#f6f8fa,stroke:#d0d7de
    style ACCESS fill:#eef4ff,stroke:#5b8def
    style CONTROL fill:#f3eefc,stroke:#8b5cf6
    style EXEC fill:#e8f6fb,stroke:#0ea5e9
    style DATA fill:#fdf6e8,stroke:#bf8700
    style O fill:#e8f8ef,stroke:#2da44e
```

| Layer | Responsible for | Explicitly not responsible for |
|---|---|---|
| **Host** | Running tasks, emitting completion claims, calling the gate | ❌ Deciding `PASS / FAILED` |
| **Access** | Hook / MCP / CLI / Adapter, unified events and capability probing | ❌ Reading the environment or making verdicts |
| **Control plane** | Compiling and qualifying Packs, scheduling verification, issuing credentials | ❌ Directly accessing workspaces, databases or browsers |
| **Execution** | Read-only evidence collection, running checks | ❌ Aggregating the final verdict |
| **Data** | Persisting run / evidence / fingerprint / audit | ❌ Leaving evidence inside the verified workspace |
| **Ecosystem** | Pack spec, Provider SDK, public benchmark, interop suite | ❌ Claiming external evidence has been obtained |

**Lifecycle of one verification:**

```mermaid
flowchart LR
    S1["1️⃣ Define done<br/>Task Contract + Pack"] --> S2["2️⃣ Freeze the Pack<br/>digest + sign-off"]
    S2 --> S3["3️⃣ Collect<br/>read-only observation"]
    S3 --> S4["4️⃣ Gate decision<br/>aggregate required"]
    S4 --> S5["5️⃣ Output<br/>report / credential"]
    S5 --> S6["6️⃣ Reuse<br/>replay · CI · downstream"]

    style S1 fill:#eef4ff,stroke:#5b8def
    style S2 fill:#eef4ff,stroke:#5b8def
    style S3 fill:#e8f6fb,stroke:#0ea5e9
    style S4 fill:#f3eefc,stroke:#8b5cf6
    style S5 fill:#e8f8ef,stroke:#2da44e
    style S6 fill:#e8f8ef,stroke:#2da44e
```

1. **Define done** — Task Contract + Pack (criteria / invariants / checks)
2. **Freeze the Pack** — write digest and sign-off; any later semantic change needs a new revision
3. **Collect independently** — providers observe read-only; timeout, error or insufficient permission → `UNKNOWN`
4. **Gate decision** — aggregate required conditions into a three-state verdict
5. **Output** — four-part report; optionally issue a Result Credential
6. **Reuse** — replay, samples, CI, downstream consumption

**Four core objects:**

| | Object | Purpose |
|:--:|---|---|
| 📦 | **Verification Pack** | A versionable, executable definition of "done"; once frozen, the agent cannot change it silently |
| 🧾 | **Evidence** | A state record with observer, time, workspace fingerprint and payload digest; evidence existing ≠ condition passed |
| ⚖️ | **Verdict & Report** | Three-state verdict + four-part report; failures must name the missing conditions |
| 🔏 | **Result Credential** | A signable, revocable completion fact with coverage scope |

**Three-state verdict:**

```mermaid
flowchart LR
    G{"⚖️ Gate decision"}
    G -- "all required passed<br/>evidence is fresh" --> P["🟢 PASS<br/>allow the task to end · exit 0"]
    G -- "any required check has<br/>reliable failure evidence" --> F["🔴 FAILED<br/>block; return missing conditions · exit 1"]
    G -- "timeout / error / no permission<br/>missing or stale evidence" --> U["🟡 UNKNOWN<br/>hand off to a human · exit 2"]

    style G fill:#f3eefc,stroke:#8b5cf6
    style P fill:#e8f8ef,stroke:#2da44e
    style F fill:#fdecec,stroke:#cf222e
    style U fill:#fff6e0,stroke:#bf8700
```

| Verdict | Meaning | Gate action |
|:--:|---|---|
| 🟢 `PASS` | All required checks passed and evidence is fresh | Allow the task to end |
| 🔴 `FAILED` | At least one required check has reliable failure evidence | Block completion; return only the missing conditions and next step |
| 🟡 `UNKNOWN` | Timeout, error, insufficient permission, missing or stale evidence | Hand off to a human; never guess |

**Four inviolable rules:**

> 1. 🔒 Infrastructure failures never produce `PASS`
> 2. 🔒 Agent self-reports are not evidence
> 3. 🔒 A frozen Pack cannot be silently modified by the agent
> 4. 🔒 Every verdict binds Pack version + evidence scope + time

**Stack:** `TypeScript` · `Node.js ≥ 22.16` · `SQLite / PostgreSQL` · `MCP stdio` · `Claude Code hooks`

<details>
<summary>📂 <b>Code layout</b> (click to expand)</summary>

```text
packages/
├─ core / schemas / storage / runtime
├─ providers/        File · Git · Test · HTTP · Browser · DB · API · K8s
├─ compiler / qualification / gate / regression / credential
├─ enterprise / sdk / mcp / cli
└─ adapters/         claude-code · hermes · codex · cursor · workbuddy · qoder-cn · deepseek-harness · hook-host · mock-host · contract
```

</details>

## 4. Quick start

**Requirements:** Node.js ≥ 22.16; Windows / Linux.

### Using with Claude Code

**1. Onboard the project**

```bash
cd <your-project>
npx -y @makemehero008/assay start --host claude-code --goal "what counts as done, e.g. bad credentials return 401 and create no session"
```

One command runs `init → compile Pack → lint → freeze → smoke run` and writes Claude Code's skill, MCP config and hooks (plus the pre-push hook in a Git repository).

> 📁 `.claude/settings.json` is generated per machine with local CLI paths and is not tracked; after cloning, run the command above to generate your own.

**2. Restart Claude Code to activate**

- The Stop hook verifies automatically when Claude claims completion: `PASS` releases; under `enforce`, `FAILED` returns only the missing conditions for the same session to fix; `UNKNOWN` goes to a human (default `audit` records without blocking).
- The skill asks the agent to call `assay_answer_verify` before every reply to check that the reply satisfies the question (read-only Q&A included). **No API key is required by default**: a two-step flow asks the same model in a fresh isolated conversation to judge, then submits `judgment` to get the verdict, and the final reply ends with the fixed 2-column verification table (one row per basis point; the only verification table in the reply). Optionally configure a server-side `judge` in `assay.config.json` (API key in `ASSAY_JUDGE_API_KEY` or `~/.assay/judge.secret.json`) for isolated/independent model judging. The judge first checks that the reply addresses every part of the question (unaddressed part → `FAILED`), then whether its claims are backed by workspace evidence; requirements the user explicitly stated for the reply can be passed as optional `criteria` (per request, or as standing `answer_criteria` in `assay.config.json`) and are checked point by point, with unmet points reported as "验收点 N 未满足" in the footer. `PASS` is only issued for replies that cite workspace files or routes: a reply that cites nothing checkable can get at most `FAILED` (part of the question or a criterion unaddressed) or `UNKNOWN`, and the footer then says the reply cites no checkable workspace content.

**3. Check status and run a manual verification**

```bash
npx -y @makemehero008/assay status
npx -y @makemehero008/assay manual   # open the illustrated manual

# optional: run a verification manually
npx -y @makemehero008/assay pack run --pack pack.yaml --workspace .
npx -y @makemehero008/assay report show <run_id>
```

> ⚠️ The evidence directory must live outside the workspace; `assay start` configures this automatically. Do not move it back inside the project.

### Other agents

Hermes, Codex, Cursor, WorkBuddy, Qoder CN, Trae CN and DeepSeek Harness can also be onboarded with `assay start --host <id>` or `assay host setup --host <id> --write`. Apart from Claude Code and Hermes, every L2 adapter currently keeps status `unverified` and is not part of a release commitment; Codex CLI `0.179.0-alpha.5.1` has been verified in an isolated environment for Stop blocking and same-session resume, while the Desktop entry and the other hosts still need real-host verification. Qoder CN merges hooks into the project `.qoder/settings.json` by default (`--global` writes `~/.qoder-cn/settings.json`); Trae CN is an L1 integration:

```bash
npx -y @makemehero008/assay start --host all --yes
```

- **Codex (CLI / Desktop)**: hooks are merged into `~/.codex/hooks.json` (existing entries preserved with backup), MCP is written to `[mcp_servers.assay]` in `~/.codex/config.toml`. Run `/hooks` inside Codex to review and trust the Assay Stop hook after installation. CLI and Desktop share the hooks file, but each entry point must be verified separately before release.
- **Cursor**: the Stop hook is merged into project `.cursor/hooks.json` (`--global` writes `~/.cursor/hooks.json`; resumes with `followup_message`, `loop_limit=5`; `aborted`/`error` skip the gate), MCP is written to `.cursor/mcp.json`.
- **WorkBuddy**: hooks (Claude-Code-shaped) are merged into `~/.workbuddy/settings.json` while preserving other settings; MCP is written to `~/.workbuddy/mcp.json` and must be approved in custom connectors.
- **Qoder CN**: L2 hook adapter; hooks default to project `.qoder/settings.json`, `--global` writes `~/.qoder-cn/settings.json`; MCP is written to `~/.qoder-cn/mcp.json`.
- **DeepSeek Harness** installs the Cordis plugin (`$DSH_HOME/plugins/assay`, with host `index.js`, web client `client.js`, and `icon.svg`), the project config `.assay/deepseek-harness.json`, and the patch `.assay/deepseek-harness.patch.yml` (Assay gate plugin plus `@deepseek-ai/dsh-mcp-client`). Launch from the project root with `dsh --patch .assay/deepseek-harness.patch.yml` or `dsh web --patch .assay/deepseek-harness.patch.yml` to get the in-session gate (`agent/turn-stopping` + `agent.steer`), the 8 MCP tools, and the DSH-theme-aware **Assay Workbench** sidebar panel:

- Aggregates local `.assay` project ledgers (legacy `runs` are included; legacy entries can be inspected but not jumped to);
- Shows verification count, pass rate, failure/unknown share, average duration, daily trend, status donut, project distribution, top failure reasons, and an activity heatmap;
- Filters by time range, project, status, and keyword; clicking a project row filters projects, and record details expand missing conditions, evidence, and metadata;
- Clicking a record card opens its session and locates/highlights the matching `data-chat-turn` prompt; when history is not loaded or locating times out, the opened session is kept and a retry action is offered;
- Data comes from the host route `POST /api/assay-workbench/overview` (5s cache, concurrent multi-project aggregation, graceful degradation when one project fails), with dark-theme and narrow-width support.

See the [DeepSeek Harness Workbench acceptance record](doc/DeepSeekHarness工作台验收记录.md) for isolated-environment E2E evidence and known limitations, and the [Tier 1 host verification record](doc/第一梯队宿主接入验收记录.md) for real-host evidence and why some hosts remain unverified.

See the **[符验使用手册 (Chinese illustrated manual)](符验使用手册.html)** for each host's installed artifacts, in-session usage and limitations.

**Common commands:**

| Command | Purpose |
|---|---|
| `assay start` | 🚀 One-command onboarding |
| `assay status` | 📊 Show status and next actions |
| `assay host setup` | 🤝 Configure skills, MCP and hooks / plugins for hosts (dry-run by default) |
| `assay hook <host>` | 🪝 Host hook callback entry point (qoder-cn / workbuddy / cursor / codex) |
| `assay answer verify` | 💬 Verify whether a reply satisfies the user question (read-only Q&A included) |
| `assay pack run` | 🧪 Run verification; exit codes `0=PASS / 1=FAILED / 2=UNKNOWN / 3=tool error` |
| `assay gate run` | 🛡️ Completion gate decision |
| `assay report show` | 📄 Four-part report |
| `assay mcp serve` | 🔌 Start the MCP server (8 agent tools) |

**Modes:** default `audit` records without blocking; `enforce` is only available for `qualified` Packs and requires explicit sign-off. A template Pack generated by `assay start` is `frozen`, so the default Stop hook only records; run `assay pack qualify` first to obtain an `enforce_eligible` Pack. `assay status` shows whether blocking is currently active.

> SQLite runs on Node's built-in `node:sqlite` (Node `>=22.16.0`) with no native addon build or download.

**Developing in the repository:**

```bash
npm run setup            # npm ci + build + npm link
npm test
npm run check:self-pack  # build + verify root Pack covers every test file and min_tests baseline
npm run benchmark:heldout:verify # offline verification of the public pre-registration and formal report
npm run verify:platform  # build + tests + P0–P7 DoD + demo
```

**Self-verification and generalization evidence (2026-12-26)**:

- GitHub Actions runs the full suite and self Pack dogfood on Ubuntu / Windows × Node 22 / 24, gated by the required `assay` check context on `main`.
- The external-repository Coding benchmark follows "public pre-registration commit → single blind run → offline verification". Its formal [report](fixtures/heldout/real-report.json) on 490 samples from 6 open-source repositories (100 correct trees, 180 historical defects, 190 source mutations, 20 adversarial tampers) records false allow `0/390` (Wilson 95% upper 0.975%), false reject `0/100`, and `known_bad → FAILED` 370/370. Pre-registration commit: [`251ee0e`](https://github.com/MakeMeHero/assay/commit/251ee0e18b3a65a7d623663f2e547dced02ec86e).
- The first pre-registered attempt ([`ac4667a`](https://github.com/MakeMeHero/assay/commit/ac4667a7cfe33dfcd5fbb7d0f7113bced67fd82a)) failed due to benchmark adapter defects; its original report is preserved unmodified in [`fixtures/heldout/attempt-1/`](fixtures/heldout/attempt-1/) and explained in [the benchmark README](scripts/heldout-benchmark/README.md).
- Machine-readable closeout: [`fixtures/heldout/p0-closeout-report.json`](fixtures/heldout/p0-closeout-report.json). Honest boundaries: prepared and executed by an owner-authorized AI agent outside the repository with a public hash commitment and direct pytest labels; **not third-party external custody (`external_organization_custody=false`) and not a named human security review**. The unsealed manifest is public and no longer hidden.

## 📚 Documentation

| To learn about | Read |
|---|---|
| 📖 Illustrated onboarding and FAQ | [HTML manual](符验使用手册.html) |
| 🗒️ What changed in each release | [Changelog](CHANGELOG.md) (Chinese) |
| 🧭 Product overview and stage status | [Product vision](符验产品形态.html) |
| 🗺️ Roadmap, terminology and stage-exit rules | [Staged implementation baseline](doc/README.md) |
| 📐 Pack specification 1.0.0-rc.1 | [P7 Pack specification](doc/P7_Pack规范_v1.0.md) |
| 🤝 Multi-host setup (Qoder CN / Trae CN) | [Design](doc/跨宿主强制接入设计_V0.1.md) · [Plan](doc/跨宿主强制接入实施计划_V0.1.md) · [Acceptance record](doc/跨宿主接入验收记录.md) |
| 🧩 DeepSeek Harness plugin & workbench | [Acceptance record](doc/DeepSeekHarness工作台验收记录.md) |
| 🪝 Tier 1 hosts (Codex / Cursor / WorkBuddy / Qoder CN) | [Verification record](doc/第一梯队宿主接入验收记录.md) |
| 🗂️ Acceptance evidence per stage | [P0](doc/P0_验收记录.md) · [P1](doc/P1_验收记录.md) · [P2](doc/P2_验收记录.md) · [P3](doc/P3_验收记录.md) · [P4](doc/P4_验收记录.md) · [P5](doc/P5_验收记录.md) · [P6](doc/P6_验收记录.md) · [P7](doc/P7_验收记录.md) |

Licensed under the [Apache-2.0](LICENSE) license.
