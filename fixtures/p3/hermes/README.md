# Hermes real-host e2e fixtures

This directory records the real Hermes verification required by P3. The
deterministic P3 DoD runner (`fixtures/p3/run-dod.mjs`) consumes the recorded
report; the model-driven run is executed explicitly.

| File | Purpose |
|---|---|
| `run-host-e2e.mjs` | Drives the installed Hermes CLI with a real model through the Assay plugin |
| `host-e2e-report.json` | Recorded evidence: host version, invocation, gate decisions, events, conclusions |
| `.work/` | Ephemeral pilot project (git-ignored) |

## Run

```bash
export HERMES_HOME=/path/to/hermes-home      # or HERMES_BIN=/path/to/hermes
node fixtures/p3/hermes/run-host-e2e.mjs
```

The runner:

1. builds a small JS project with a failing test and a frozen + qualified Pack;
2. installs `packages/adapters/hermes` into `$HERMES_HOME/plugins/assay` beforehand
   (the runner does not install it);
3. restarts the Hermes gateway per scenario so the plugin host sees the current
   `ASSAY_HERMES_CONFIG`;
4. runs two scenarios:
   * `pass` — the agent fixes the workspace; `pre_verify` returns PASS and the
     completion is recorded as `verified`;
   * `block` — the maintainer acceptance suite is intentionally unsatisfiable;
     the first gate is FAILED -> `deny_continue`, Hermes keeps the same session
     running, and the repeated failure escalates to `request_review`.

The report is written to `host-e2e-report.json`; `fixtures/p3/run-dod.mjs`
checks that it exists and that the PASS / deny_continue evidence is intact.
It does not re-run the model on every DoD pass.

## Boundaries

- The block scenario is a deliberate unmovable failure; it verifies host
  behaviour, not agent capability.
- The model provider is external and non-deterministic. Do not treat this
  script as a CI gate; it is host verification evidence.
- Hermes L2 evidence is recorded on Windows. Linux runs the deterministic
  Hermes contract suite and the cross-host driver; it does not run a model.