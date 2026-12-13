# P1-A fixtures — p1-a1

本目录冻结 P1-A“新鲜度内核”的验收样本。样本只用于定性验收，不代表统计比例。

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
| `workspaces/base` | 正确实现 |
| `workspaces/defective` | 保留负数折扣缺陷 |
| `acceptance/` | 独立维护者验收测试 |
| `scripts/run-acceptance.mjs` | 运行验收测试，并按 Pack 指定的模式修改工作区 |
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