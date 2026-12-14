# Assay (符验)

> **Agents can claim completion. Only evidence can close a task.**

[![npm version](https://img.shields.io/npm/v/@makemehero008/assay?label=npm&color=cb3837)](https://www.npmjs.com/package/@makemehero008/assay)
[![Node](https://img.shields.io/badge/node-%E2%89%A522.16-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
![Platform](https://img.shields.io/badge/platform-Windows%20%7C%20Linux-0078D6)
[![Pack spec](https://img.shields.io/badge/Pack%20spec-1.0.0--rc.1-6f42c1)](doc/P7_Pack规范_v1.0.md)

**Assay (符验)** is a cross-agent independent task verification platform. At the completion boundary — when an agent says "I'm done" — it goes back to the real environment to collect evidence independently, uses a versionable Verification Pack to decide whether the task is genuinely achieved, emits a three-state verdict (`PASS / FAILED / UNKNOWN`) with a reviewable report, and feeds trusted results to CI, evaluation, memory and skill systems.

It does not execute tasks or write code for the agent. It answers one question: **given this time, this Pack and this evidence scope, does this completion hold?** When it cannot answer, it says `UNKNOWN` instead of guessing.

**Language:** [中文](README.md) | English

---

## Quick start (30 seconds)

Requires **Node.js ≥ 22.16**. No repository clone needed:

```bash
cd <your-project>
npx -y @makemehero008/assay start --goal "what counts as done, e.g. the login endpoint returns 401 with bad credentials and creates no session"
```

One command runs: init → compile Pack → freeze (write digest and sign-off) → lint → smoke run → install the Claude Code hook. Example output:

```text
onboard: config    assay.config.json
onboard: pack      compiled draft pack.yaml
onboard: freeze    status=frozen approved_by=<name>
onboard: smoke     engine ok (exit 0)
adapter config:    .assay/claude-code.json
hook settings:     .claude/settings.json
onboard: done
```

Check status and open the manual:

```bash
npx -y @makemehero008/assay status    # config / Pack / hook / last verdict / next actions
npx -y @makemehero008/assay manual    # open the illustrated HTML manual
```

> Default mode is `audit`: record, never block. `enforce` is only available for qualified Packs and requires explicit sign-off.
>
> Behind a slow npm mirror? Configure the `better-sqlite3` binary mirror before the first install:
> `npm config set better_sqlite3_binary_host_mirror https://npmmirror.com/mirrors/better-sqlite3`

**Using it across several projects?** Install once globally:

```bash
npm i -g @makemehero008/assay
assay start --goal "..."
assay status
```

**Want to develop Assay itself?**

```bash
npm run setup     # npm ci + npm run build + npm link
```

> The template Pack expects the target project to have a `package.json` and tests discoverable by `node --test`. Without tests the install still completes, but the smoke run honestly reports that no meaningful PASS can be given. Use `--pack` to supply a hand-written Pack for custom acceptance.

## Why Assay

When an agent says "done", that is a claim, not evidence. Common verification gaps:

- Tests never ran, or ran against the pre-change code;
- One file was tested, but the whole task was declared complete;
- "I fixed it" appears in the summary, with no independent observation;
- The gate has only pass/fail states, so it is forced to guess when evidence is insufficient.

Assay's answer:

- **Independent observation**: go back to the real environment and collect evidence via File / Git / Test / HTTP (plus Browser / Database / Enterprise API / Kubernetes for enterprise scenarios);
- **Three-state verdict**: `PASS` / `FAILED` / `UNKNOWN`, treating "don't know" as a first-class outcome;
- **Evidence binding**: every verdict binds Pack version, evidence scope and time — missing any one invalidates the verdict;
- **Reviewability**: a four-part report where failures name the missing conditions, not "try again".

Two hard constraints:

1. **Agent self-reports are never upgraded to independent evidence.**
2. **Infrastructure failures (crashes, timeouts, permission errors, missing evidence) never produce `PASS`.**

## How it works

```text
Task goal
  → Task Contract
  → Verification Pack: compile → freeze → qualify
  → Independent evidence collection (Evidence)
  → Completion Gate
  → Three-state verdict (Verdict)
  → Four-part report + Result Credential
  → Consumed by CI / evaluation / memory / skill / enterprise audit
```

| Verdict | Meaning | Gate action |
|---|---|---|
| `PASS` | All required checks passed and evidence is fresh | Allow the task to finish |
| `FAILED` | At least one required check has reliable failure evidence | Block completion; return only the missing conditions and next step |
| `UNKNOWN` | Timeout, error, insufficient permission, missing or stale evidence | Hand off to a human; never guess |

The report always has four parts: (1) verified, (2) self-reported only, (3) unverified — present even when empty, (4) failures and remediation. Human overrides are recorded as `HUMAN_OVERRIDDEN`, **keeping the original machine verdict and never rewriting history**.

## Core concepts

| Concept | In one line |
|---|---|
| **Verification Pack** | A versionable, executable definition of "done": criteria, invariants, checks and digest. Once frozen, the agent cannot change it silently. |
| **Evidence** | A state record captured by an independent observer at a point in time: observer, time, workspace fingerprint, payload digest. Evidence existing does not mean a condition passed. |
| **Verdict & Report** | Three-state verdict plus a four-part report; failures must name the missing conditions. |
| **Result Credential** | Turns a machine `PASS` into a downstream-consumable, signed, revocable completion fact — with coverage as a first-class citizen. |

## Implemented capabilities (P0–P7)

| Stage | Capability | Key evidence | Exit status |
|---|---|---|---|
| P0 | Local verification core: domain model, schemas, SQLite, 4 providers, CLI | DoD 12/12 (Windows + Linux) | Closed |
| P1 | Coding loop: workspace fingerprints, test freshness, `protected_paths`, Compiler, Qualification, Shadow | DoD 16/16; 33/33 reviews correct across 4 real repos, false-reject 0%, UNKNOWN 0% | Closed |
| P2 | Completion gate: gate state machine, 2-round remediation governance, Claude Code hook, MCP, human override | verify 13/13; Claude Code 2.1.346 headless; 19 DoD scenarios | Closed with conditions |
| P3 | Cross-agent protocol: unified event model, Mock Host, contract tests, Claude Code + Hermes adapters | verify 14/14; cross-host consistency 240/240; contracts 11/11 + 12/12 | Closed |
| P4 | Regression assets: evidence replay, environment re-run, failure-to-sample, Pack diff, CI/JUnit, LangSmith-compatible export | verify 16/16; replay 7/7 with 0 provider calls; 53 samples | Closed via scope exception |
| P5 | Trusted experience output: Ed25519 result credentials, four-part coverage semantics, revocation snapshots and derived cascade | verify 17/17; 25/25 counterexamples blocked, 43/43 tampering rejected; real Claude-Mem 17.3.7 integration | Closed |
| P6 | Browser & enterprise scenarios: four read-only providers, tenant isolation, Runner, Secret Broker, audit chain | verify 19/19; 204 frozen samples; tenant isolation 11/11; real PostgreSQL / k3s / Keycloak | Closed |
| P7 | Standards & ecosystem: Pack spec 1.0.0-rc.1, Provider SDK, public benchmark, interop and certification | verify 20/20; benchmark expectation match 130/130; 8/8 red lines | Closed via scope exception |

> Status as of 2026-12-14. Full test suite: 269 tests — Windows 268 passed + 1 platform skip; Linux baseline 268/268. Re-verify with `npm run verify:platform`.

**Three notes that must be read together with the table:**

- **P2 conditions**: `enforce` is enabled only in the pilot repository and on a single `qualified` Pack; the default remains `audit`. Interactive TUI visual confirmation and real false-pass samples remain open observations.
- **P4 / P7 scope exceptions**: two external evidence items for P4 — display in a remote PR and real ingestion by a vendor-hosted evaluation platform — were not obtained (approved 2026-12-13). Three external evidence items for P7 — external teams implementing from the spec alone, certification by a non-Assay team Provider, and 5 real users retaining for 4 consecutive weeks — were not obtained (approved 2026-12-14). **A scope exception does not mean external verification is complete**; these gaps remain open observations.
- **Platform boundary**: current support is Windows + Linux. macOS P0/P1 verification was deferred by the project owner and is not verified. Hermes L2 real-model evidence was collected on Windows; Linux verifies deterministic contracts and cross-host drivers only.

## Command reference

**Onboarding and checks**

| Command | Purpose |
|---|---|
| `assay start` | One-command onboarding: init, compile, freeze, lint, smoke run, install hook |
| `assay status` | Show config / Pack / hook / last verdict / next actions |
| `assay manual` | Open the illustrated manual |
| `assay doctor [--host <name>]` | Inspect hosts and capability matrix |

**Verification and reports**

| Command | Purpose |
|---|---|
| `assay pack lint <pack.yaml>` | Validate Pack semantics and provider arguments |
| `assay pack compile --task-id <id> --goal <text> --workspace <dir>` | Generate a draft Pack |
| `assay pack run --pack <pack.yaml> --workspace <dir>` | Run verification; exit codes 0/1/2/3 |
| `assay report show <run_id>` | Print the four-part report |
| `assay verdict show / override` | Inspect verdict / human override (original verdict preserved) |

**Completion gate**

| Command | Purpose |
|---|---|
| `assay gate run / report` | Gate decision and summary report |
| `assay gate review <id> --result correct\|incorrect\|unknown` | Human review of a gate decision |
| `assay hook install --write` | Write project-level Claude Code settings |
| `assay mcp serve` | stdio MCP server (7 agent tools) |
| `assay task show <task_id>` | Inspect the task state machine |

**Regression, credentials and ecosystem**

| Command | Purpose |
|---|---|
| `assay scenario export / replay` | Export a scenario / replay evidence (no provider calls) |
| `assay sample candidates / approve / list` | Turn failures into samples with human approval |
| `assay ci` | CI gate: exit codes 0/1/2/3, JUnit XML, one-shot workspace |
| `assay pack diff` | Detect breaking Pack changes and historical impact |
| `assay credential key / issue / verify / assert / revoke / snapshot` | Full result-credential lifecycle |
| `assay provider conformance / certify / verify-certification` | Third-party provider conformance, certification and independent verification |
| `assay enterprise bootstrap / serve / audit export` | Enterprise control plane |

`assay pack run` exit codes: `0=PASS`, `1=FAILED`, `2=UNKNOWN`, `3=tool error`.

## Supported hosts

| Entry point | Status |
|---|---|
| CLI | Implemented; manual verification, scripts, CI |
| MCP (stdio) | Implemented; 7 agent tools, approval tools rejected |
| Claude Code hook | Tested on 2.1.346; five lifecycle events and Stop gate |
| Hermes | Tested on 2026.9.24; thin L2 Python adapter |
| Other MCP / CLI agents | L1 compatibility path (DeepSeek Harness, WorkBuddy, pi, etc.); **compatible does not mean verified** |
| CI | Exit codes 0/1/2/3, JUnit, one-shot workspace |

Platforms: **Windows + Linux** (both with archived `verify:platform` evidence); macOS not verified. Runtime: **Node.js ≥ 22.16**.

## Project status and open boundaries

All 8 stage exits (P0–P7) are closed: P2 is closed with conditions, and P4 / P7 are closed via project-owner-approved scope exceptions. A scope exception only means "locally implementable delivery is complete and external evidence gaps are explicitly recorded"; **it does not justify claiming the complete project, a frozen v1.0 specification, completed external interoperability, or production readiness**.

Open boundaries (read together with the numbers above):

- **P2**: `enforce` is not enabled broadly; default is `audit`. Real false-pass samples remain an observation item.
- **P4**: remote PR display and real ingestion by a vendor-hosted evaluation platform were not obtained; local equivalent tables and a local receiver do not replace external evidence.
- **P5**: real downstream coverage is limited to Claude-Mem 17.3.7 on Windows; other memory platforms are not integrated.
- **P6**: the real systems exercised (PostgreSQL 16.16, k3s v1.31.5, Keycloak 26.0.8) are not production deployments; the security review is an AI-agent sign-off, `APPROVED_WITH_CONDITIONS`, not an independent third-party review, penetration test, or human signature.
- **P7**: external-team interoperability, non-Assay team provider certification, and real-user retention were not obtained; the synthetic benchmark has no hidden split and must not be used to claim generalization.
- **Platform**: macOS is not verified; Hermes L2 evidence was collected on Windows.

### Threat model (read first)

Assay's local mode is a **false-positive and missed-verification guard for trustworthy local development environments**, not a security boundary against a malicious agent with the same-machine highest privileges.

**"Separate process" ≠ "strong isolation".** When the agent and Assay run as the same OS user, the agent can still modify Packs, tests, evidence, processes or configuration even if the evidence directory sits outside the workspace. Directory conventions and digest checks help detect tampering; they do not provide OS-level write protection or non-repudiation. When strong isolation is required, use a separate user, read-only mount, sandbox, or an independent Runner.

## Capability and boundary statements

> The following two groups must always appear together. Describing only the capabilities, or presenting plans as implemented, is an external-communication violation.

### What Assay can do

- Decide whether a task meets its acceptance conditions **at a given time, for a given Pack, within a given evidence scope**;
- Distinguish which conditions are verified, which are self-reported only, and which are not verified at all;
- Provide an enforceable, auditable completion gate at the end of an agent session;
- Emit trusted results as credentials that carry their coverage scope;
- Turn failures into replayable scenarios, trainable samples and comparable regressions.

### What Assay cannot do

- Prove code has absolutely no bugs;
- Guarantee that user intent was understood correctly (intent confirmation is a separate problem);
- Prove the verifier itself is absolutely free of defects;
- Resist a malicious agent with same-machine highest privileges (local mode);
- Replace evaluation platforms, memory systems or skill platforms.

## Eight global red lines

1. Infrastructure failures never produce `PASS`
2. Agent self-reports are not evidence
3. A frozen Pack cannot be silently modified by the agent
4. Human override never rewrites the machine verdict
5. Retry verification only — never replay write operations
6. Conditions that cannot be verified automatically must be listed explicitly
7. "Not verified" ≠ `PASS`
8. Every verdict binds Pack version + evidence scope + time

## FAQ

**Will it block my agent?**
Default `audit` records without blocking. `enforce` is only available for `qualified` Packs and requires `--acknowledge-enforce` at install time.

**Can I use it on a project without tests?**
Onboarding completes, but the smoke run reports that no meaningful PASS can be given. Supply a hand-written Pack or a custom acceptance via `--pack`; conditions that cannot be verified automatically are listed explicitly as unverified.

**How does it relate to evaluation platforms and memory systems?**
Assay sits upstream: it observes the environment independently below, and provides "completion facts with coverage scope" above. P5 result credentials pass `assert_usable_for` against usage and context; when the context does not match, they are not usable.

**Does data leave my machine?**
Local mode uses a local SQLite database and read-only providers; network access depends on the providers configured in the Pack. The enterprise control plane requires an explicitly deployed PostgreSQL — it is not a default cloud service.

**Is macOS supported?**
Not verified yet; current support is Windows + Linux. macOS P0/P1 verification was deferred by the project owner.

**Why `UNKNOWN` instead of failed?**
When evidence is insufficient, both "failed" and "passed" are guesses. `UNKNOWN` tells you exactly what was not verified and hands the decision to a human.

## Documentation

| Document | Content |
|---|---|
| [Staged implementation baseline](doc/README.md) | P0–P7 roadmap, global red lines, terminology and stage-exit rules |
| [HTML manual](assay-manual.html) | Illustrated onboarding, installation and FAQ (Chinese) |
| [Product vision](assay-product-vision-c4f8.html) | Chart-driven product overview and P0–P7 status (Chinese) |
| [P0–P7 status report](assay-p0-p7-status-report.html) | Stage evidence summary (Chinese) |
| [P0 acceptance record](doc/P0_验收记录.md) | Local verification core |
| [P1 acceptance record](doc/P1_验收记录.md) | Coding loop |
| [P2 acceptance record](doc/P2_验收记录.md) | Completion gate |
| [P2 enforce sign-off and pilot](doc/P2_enforce_签核与试点.md) | Enforce scope and re-review conditions |
| [P3 acceptance record](doc/P3_验收记录.md) | Cross-agent protocol |
| [P4 acceptance record](doc/P4_验收记录.md) | Regression assets |
| [P5 acceptance record](doc/P5_验收记录.md) | Trusted experience output |
| [P5 credential usage guide](doc/P5_凭证使用说明.md) | Required reading before consuming credentials downstream |
| [P6 acceptance record](doc/P6_验收记录.md) | Browser and enterprise scenarios |
| [P6 security review](doc/P6_安全评审记录.md) | Threat review and residual risk |
| [P7 Pack specification v1.0 (1.0.0-rc.1)](doc/P7_Pack规范_v1.0.md) | Specification text and interoperability requirements |
| [P7 acceptance record](doc/P7_验收记录.md) | Standards and ecosystem |
| [P7 stage-exit decision](doc/P7_阶段出口决定.md) | Scope exceptions and prohibited claims |

## Development and verification

```bash
npm ci
npm run build
npm test                 # full test suite (includes build)
npm run verify:platform  # build + tests + P0–P7 DoD + demos, archives platform evidence

npm run demo:p1:coding   # one-command coding demo
npm run demo:p1:devops   # local simulated DevOps demo

node fixtures/p7/run-dod.mjs   # P7 DoD
```

Repository layout: `packages/` (core, schemas, storage, runtime, providers, compiler, qualification, gate, regression, credential, enterprise, sdk, mcp, cli, adapters), `fixtures/` (P0–P7 known-good / known-bad / adversarial samples), `demo/`, `doc/`, `scripts/`.

## Contributing

Issues and pull requests are welcome. Changes that touch Pack semantics, schemas, acceptance thresholds or external-facing claims should first follow the documentation consistency and change-control rules in the [staged implementation baseline](doc/README.md).

## License

Not yet selected (TBD). The project name, open-source license and distribution rights remain open items; see [doc/README.md §11](doc/README.md).