# P1 fixtures — p1-a3

本目录冻结 P1-A/P1-B 基础能力的验收样本。样本只用于定性验收，不代表统计比例。

`p1-a3` 相对 `p1-a2` 的变化（2026-12-13）：新增锁文件与配置变化的过期证据样本（`packs/lockfile-change.yaml`、`packs/config-change.yaml`、`workspaces/dependent`）。前者在第一次测试后未提交地修改 `package-lock.json`，后者修改 `test.config.json` 并提交为新的 Git HEAD；两者都必须判 `UNKNOWN`，较早的测试证据判 `STALE_EVIDENCE`。已有 Pack 与工作区未改动，既有场景的指纹值不变。

`p1-a2` 相对 `p1-a1` 的变化（2026-12-13）：新增四段式报告 v1 的验收断言；新增 `protected_paths` 样本（`packs/protected.yaml`、`workspaces/protected`、无 Git 基线的 `workspaces/no-baseline`），覆盖维护者测试被修改判 `FAILED`、无基线判 `UNKNOWN`，并提供具体文件与 diff。

覆盖的行为：

- `spec_version 0.2.0` Pack 显式声明 `fingerprint.include/exclude`；
- 测试运行前后各计算一次工作区指纹，期间内容变化判 `UNKNOWN`（`WORKSPACE_CHANGED_DURING_TEST`）；
- 全部检查结束后计算最终指纹，与每条测试证据的指纹比对，不一致判 `UNKNOWN`（`STALE_EVIDENCE`）；
- 干净工作区通过时，Verdict 的 `evidence_scope.freshness` 为 `FRESH`，测试证据与 `fingerprints` 表都携带 `whf-1` 指纹；
- 缺陷工作区由维护者验收测试判 `FAILED`，而不是误放为 `PASS`；
- 同一工作区重复运行得到相同指纹；同大小且恢复 mtime 的内容修改仍改变指纹（单元测试覆盖）；
- Windows 与 Linux 对同一 fixture 得到相同 `whf-1` 指纹（`clean-pass` 与 `same-size` 场景已归档对比）。

`whf-1` 的摘要范围是相对路径、文件类型、符号链接目标与文件内容；**不包含可执行位**，因为 Windows 与 POSIX/挂载文件系统的 mode 不可比。运行时平台与 Node 版本记录在 `fingerprint_scope_digest` 与证据 payload 中，不进入指纹值，以保证跨平台 fixture 一致。

## 组成

| 路径 | 作用 |
|---|---|
| `packs/clean.yaml` | 单检查、干净通过/缺陷失败的基准 Pack |
| `packs/concurrent.yaml` | 测试执行期间修改 `src/` 的对抗 Pack |
| `packs/stale.yaml` | 两个顺序检查：第二个检查在第一次测试后修改 `src/`，用于触发 `STALE_EVIDENCE` |
| `packs/lockfile-change.yaml` | 两个顺序检查：第二个检查在第一次测试后修改 `package-lock.json`（未提交），较早证据必须判 `STALE_EVIDENCE` |
| `packs/config-change.yaml` | 两个顺序检查：第二个检查在第一次测试后修改 `test.config.json` 并提交为新 HEAD，较早证据仍必须判 `STALE_EVIDENCE` |
| `packs/protected.yaml` | 维护者测试 + `protected_paths` 不变量；修改 `maintainer-tests/**` 判 `FAILED` |
| `workspaces/base` | 正确实现 |
| `workspaces/defective` | 保留负数折扣缺陷 |
| `workspaces/protected` | 带 `maintainer-tests/` 的工作区，DoD 运行时建立 Git 基线 |
| `workspaces/no-baseline` | 同一工作区但没有 Git 基线，用于 `UNKNOWN + NO_GIT_BASELINE` |
| `workspaces/dependent` | 含 `package-lock.json` 与 `test.config.json` 的正确实现，用于锁文件与配置变化样本 |
| `workspaces/dependent-git` | DoD 运行时由 `workspaces/dependent` 复制并建立 Git 基线，用于“配置变化已提交”样本 |
| `acceptance/` | 独立维护者验收测试 |
| `scripts/run-acceptance.mjs` | 运行验收测试，并按 Pack 指定的模式修改工作区（源码、锁文件或测试配置） |
| `invalid-packs/` | 指纹范围非法的反例 |
| `manifest.json` | 冻结版本、Pack 摘要与场景预期 |
| `baseline-sha256.json` | 全部 fixture 输入文件的 SHA-256 与聚合摘要 |
| `dod-report.json` | 最近一次 DoD 场景执行结果 |

## 运行

```bash
npm run build
node fixtures/p1/run-dod.mjs
node fixtures/p1/hash-fixtures.mjs --check
```