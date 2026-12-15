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

> **📌 Status (2026-12-14):** all P0–P7 stage exits are closed (P2 with conditions; P4 / P7 closed via project-owner-approved **scope exceptions**). Windows + Linux are verified; macOS is not.
>
> | P0 | P1 | P2 | P3 | P4 | P5 | P6 | P7 |
> |:--:|:--:|:--:|:--:|:--:|:--:|:--:|:--:|
> | ✅ | ✅ | ⚠️ conditional | ✅ | ⚠️ scope exception | ✅ | ✅ | ⚠️ scope exception |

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
| 🔌 | **Cross-host** | Claude Code and Hermes tested; Qoder CN / Trae CN L1 setup (skill + MCP + git hook, status `unverified`); CLI / MCP are universal entry points |
| 🏢 | **Enterprise scenarios** | Read-only Browser, Database, Enterprise API and Kubernetes providers plus tenant isolation |

**Typical uses:**

| Scenario | Usage |
|---|---|
| 💻 **Local development** | One-command setup for four hosts: Claude Code / Hermes verify automatically in-session (default audit records only); Qoder CN / Trae CN get advisory guidance plus the git/CI boundary |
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
        H["Claude Code · Hermes · Qoder CN · Trae CN · CLI · MCP · CI"]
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
└─ adapters/         claude-code · hermes · mock-host · contract
```

</details>

## 4. Quick start

**Requirements:** Node.js ≥ 22.16; Windows / Linux.

### 🚀 Step 1: onboard a project

```bash
cd <your-project>
npx -y @makemehero008/assay start --goal "what counts as done, e.g. bad credentials return 401 and create no session"
```

One command runs: `init → compile Pack → lint → freeze → smoke run → install the Claude Code hook`.

```text
# excerpt from the first run
onboard: freeze    status=frozen approved_by=<git user.name>
onboard: freeze    digest=sha256:…
run_id:  run_…
verdict: PASS
onboard: smoke     engine ok (exit 0); verdict reflects the current task state, not onboarding health
onboard: done
```

### ✅ Step 2: check status

```bash
npx -y @makemehero008/assay status
npx -y @makemehero008/assay manual   # open the illustrated manual
```

### 🧪 Step 3: run a verification manually (optional)

```bash
npx -y @makemehero008/assay pack lint pack.yaml
npx -y @makemehero008/assay pack run --pack pack.yaml --workspace .
npx -y @makemehero008/assay report show <run_id>
```

> ⚠️ The evidence directory must live outside the workspace; `assay start` configures this automatically. Do not move it back inside the project.

### 🤝 Using with other agents (Claude Code / Hermes / Qoder CN / Trae CN)

Run one command from the root of a Git repository (the Pack is compiled and frozen automatically):

```bash
npx -y @makemehero008/assay start --host all --yes
# only hosts detected on this machine: --host auto
# explicit hosts: --host claude-code,hermes,qoder-cn,trae-cn
```

The command runs `init → compile Pack → lint → freeze → smoke-run` and writes the host-specific artifacts below; restart each host once after installation. To install a single host, run `assay start --host <id> --yes` (`start` always writes the Claude Code default hooks):

| Agent | Level · status | Installed artifacts | In-session usage | Landing boundary | Readiness check |
|---|---|---|---|---|---|
| **Claude Code** | L2 · released | `.claude/skills/assay/SKILL.md`, `.claude/settings.json` (five hook events), `.mcp.json`, `.assay/claude-code.json` | Active after restart; the Stop hook verifies automatically: `PASS` releases; under `enforce`, `FAILED` feeds missing conditions back and continues in the same session (default `audit` records without blocking); the skill requires `assay_answer_verify` before every reply | In-session Stop hook + git pre-push | `assay doctor --host claude-code` |
| **Hermes** | L2 · released | `.agents/skills/assay/SKILL.md`, `$HERMES_HOME/plugins/assay` plugin, `.assay/hermes.json` | Active after restart; `pre_verify` runs reply verification at the end of each turn and adds the project Pack when files changed: `PASS` releases; under `enforce`, `FAILED` maps to block and continues in the same session (default `audit` records without blocking); read-only Q&A relies on the skill's `assay answer verify` fallback | Plugin `pre_verify` + git pre-push | `assay doctor --host hermes` |
| **Qoder CN** | L1 · `unverified` | `.agents/skills/assay/SKILL.md`, `.qoder/skills/assay/SKILL.md`, merges `~/.qoder-cn/mcp.json` (other servers kept) | Active after restart; the agent follows the skill and calls MCP `assay_answer_verify` / `assay_verify` (8 tools; falls back to CLI when MCP is unavailable), and reports `verdict` + `run_id`; completion messages are not intercepted | In-session advisory only; `git push` runs `assay pack run --mode audit` and blocks non-`PASS` | `assay doctor --host qoder-cn` |
| **Trae CN** | L1 · `unverified` | `.agents/skills/assay/SKILL.md`, `.trae/skills/assay/SKILL.md`, merges `%APPDATA%/Trae CN/User/mcp.json` (other servers kept) | Same as Qoder CN (skill + MCP active verification; no completion interception) | Same as Qoder CN (git / CI) | `assay doctor --host trae-cn` |

- `.git/hooks/pre-push` is installed by default when `--host` is given (`--no-git-hook` disables it); `git push --no-verify` bypasses the hook, while `assay ci` still applies on the CI side.
- Generated MCP and hook configs reference the installed CLI automatically; npx runs are pinned to the current version (`@makemehero008/assay@<version>`), so no manual local-path setup is needed (`--cli-path` is for pre-release local debugging only). Before reporting success the installer spawns the configured MCP command and verifies the initialize + tools/list handshake (8 tools).
- You can also run the steps separately: `assay host setup --host all --write` (skills, MCP config and Hermes plugin only; `--global` writes user-level skill directories) and `assay hook install --git` (pre-push hook only; `--pre-commit` switches to pre-commit).

**Every reply is verified (including read-only Q&A)**: the skill requires the agent to call the MCP tool `assay_answer_verify` (or CLI `assay answer verify`) before any final reply, submitting the user question, the draft answer and workspace evidence. Read-only Q&A does not run the project test Pack; when files changed, the project Pack is added on top. Semantic judging uses an isolated same-model chat call without conversation history or reasoning; add a `judge` block to `assay.config.json` and provide the API key via `ASSAY_JUDGE_API_KEY` or `~/.assay/judge.secret.json`. Missing judge or failed calls stay `UNKNOWN` and never become PASS; run `assay doctor --judge` to self-check. Existing host installs should rerun `assay host setup --host all --write` (or `assay start --host auto`) to refresh the skill.

Qoder CN / Trae CN remain `unverified` until accepted in a real session (`doctor` also shows local readiness checks); check with `assay doctor --host qoder-cn`.

**Common commands:**

| Command | Purpose |
|---|---|
| `assay start` | 🚀 One-command onboarding |
| `assay status` | 📊 Show status and next actions |
| `assay host setup` | 🤝 Configure skills, MCP and the Hermes plugin for the four hosts (dry-run by default) |
| `assay answer verify` | 💬 Verify whether a reply satisfies the user question (read-only Q&A included) |
| `assay pack run` | 🧪 Run verification; exit codes `0=PASS / 1=FAILED / 2=UNKNOWN / 3=tool error` |
| `assay gate run` | 🛡️ Completion gate decision |
| `assay report show` | 📄 Four-part report |
| `assay mcp serve` | 🔌 Start the MCP server (8 agent tools) |

**Modes:** default `audit` records without blocking; `enforce` is only available for `qualified` Packs and requires explicit sign-off.

> 🇨🇳 **Slow npm mirror?** Before the first `better-sqlite3` install, run
> `npm config set better_sqlite3_binary_host_mirror https://npmmirror.com/mirrors/better-sqlite3`

**Developing in the repository:**

```bash
npm run setup            # npm ci + build + npm link
npm test
npm run verify:platform  # build + tests + P0–P7 DoD + demo
```

## 📚 Documentation

| To learn about | Read |
|---|---|
| 📖 Illustrated onboarding and FAQ | [HTML manual](符验使用手册.html) |
| 🧭 Product overview and stage status | [Product vision](符验产品形态.html) |
| 🗺️ Roadmap, terminology and stage-exit rules | [Staged implementation baseline](doc/README.md) |
| 📐 Pack specification 1.0.0-rc.1 | [P7 Pack specification](doc/P7_Pack规范_v1.0.md) |
| 🤝 Multi-host setup (Qoder CN / Trae CN) | [Design](doc/跨宿主强制接入设计_V0.1.md) · [Plan](doc/跨宿主强制接入实施计划_V0.1.md) · [Acceptance record](doc/跨宿主接入验收记录.md) |
| 🗂️ Acceptance evidence per stage | [P0](doc/P0_验收记录.md) · [P1](doc/P1_验收记录.md) · [P2](doc/P2_验收记录.md) · [P3](doc/P3_验收记录.md) · [P4](doc/P4_验收记录.md) · [P5](doc/P5_验收记录.md) · [P6](doc/P6_验收记录.md) · [P7](doc/P7_验收记录.md) |

License not yet selected (TBD).