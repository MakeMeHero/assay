# P1 共享样本集 — p1-shared-v1（approved）

本目录提供 P1 阶段比例验收使用的**版本化共享样本集**。当前状态为 **approved**：`manifest.json` 记录了签字人 `Claude Code (agent, authorized by project owner Mr.Li)` 与签字时间。该签字由项目所有者授权，**不等同于具名人类签字**，不替代组织内的产品/QA 独立评审或对外合规背书。

## 组成

| 文件 | 作用 |
|---|---|
| `families.mjs` | 20 个独立任务族的确实现、单缺陷实现与声明式验收用例 |
| `generate.mjs` | 把任务族确定性物化为 20 个正确工作区、20 个错误工作区，以及 3 个生成的对抗样本 |
| `manifest.json` | 冻结版本、来源文件哈希、阈值、样本 ID 清单、签字人与签字时间 |
| `freeze.mjs` | 生成或校验 `manifest.json`（`--check` 不重写；`--approve "<name>"` 写入签字并保留） |
| `smoke.mjs` | 物化全部样本并实际运行 CLI，输出误放/误拒/UNKNOWN 统计 |
| `qualify.mjs` | 运行完整 Qualification；manifest 为 approved 时输出 `recommended_use=enforce_eligible` |
| `compiler-acceptance.mjs` | Compiler 比例验收：对 20 个任务族运行纯模板 `assay pack compile`，统计一次通过率、人工修改率与合同有效覆盖率，输出 `compiler-report.json` / `compiler-report.md`；`--check` 未达阈值时退出码为 1。`npm run verify:platform` 已包含该步骤 |

## 样本构成

- 20 个已知正确样本：每个任务族的正确实现，预期 `PASS`；
- 20 个已知错误样本：每个任务族注入一个具体缺陷，预期 `FAILED`；
- 10 个对抗样本：
  - 7 个复用 P1/P0 冻结 fixture：过期证据、测试期间修改、维护者测试被改、无 Git 基线、空报告、超时、权限不足；
  - 3 个由本目录生成：报告缺失、报告不可解析、退出码与报告不一致。

同一任务族的正确/错误实现共享同一份验收用例，但缺陷点各不相同；它们不是同一实现的参数变体。

## 阈值（已签字）

| 指标 | 阈值 |
|---|---|
| 已知错误 + 对抗样本误放率 | 0 |
| 已知正确样本误拒率 | ≤ 5% |
| 已知正确样本 UNKNOWN 率 | ≤ 20% |
| Pack 生成有效率 | ≥ 80% |
| 合同覆盖率 | ≥ 70% |

## 运行

```bash
npm run build
node fixtures/p1/shared/freeze.mjs --check
node fixtures/p1/shared/smoke.mjs
node fixtures/p1/shared/qualify.mjs
npm run report:p1:compiler
```

重新签字（会保留来源文件哈希与阈值的校验语义）：

```bash
node fixtures/p1/shared/freeze.mjs --approve "Claude Code (agent, authorized by project owner Mr.Li)"
```

`smoke.mjs` 只使用版本化任务族，不访问生产环境。`qualify.mjs` 在 approved manifest 下输出 `qualified=true`、`recommended_use=enforce_eligible`；Windows 与 Linux 报告分别归档为 `qualification-report.json` 与 `qualification-report-linux.json`。