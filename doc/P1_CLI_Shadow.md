# P1-C CLI Shadow

CLI Shadow 在真实项目上**只记录假设门禁动作，不影响 Agent**。它用于给 P2 提供误拒与 UNKNOWN 基线，而不是拦截结束。

## 工作流

在目标项目根目录先初始化 Assay：

```bash
assay init
```

每次完成请求记录一条 Shadow 条目：

```bash
assay shadow record \
  --pack packs/<pack>.yaml \
  --workspace <workspace> \
  --repo <repo-id> \
  --task <task-id>
```

- 内部以 `--mode audit` 执行验证，不改变任务状态；
- 命令成功写入后退出码为 0，`PASS/FAILED/UNKNOWN` 只记录在条目与报告中；
- 输出 `gate_action: would_pass` 或 `would_block`，代表“若 P2 门禁存在，会放行还是阻止”。

复核（由项目所有者授权的复核人执行；可以是代理，但必须标注真实身份与授权来源）：

```bash
assay shadow review <entry_id> --result correct|incorrect|unknown \
  --reviewer <name> [--notes "<text>"]
```

生成汇总报告：

```bash
assay shadow report --out shadow-report.json
```

## 数据与去重

- 条目写入 `<项目>/.assay/shadow.jsonl`，本地保存，不上传；
- `repo_id` 可以使用伪名，不得写入密钥、客户名或生产数据；
- 同一 `repo_id + task_id` 的重复重试只按**最新一条**计入比例，原始条目仍保留用于审计；
- 每条记录包含 Pack/run、verdict、假设门禁动作，以及 FAIL/UNKNOWN 的 Check 与原因。

## 报告口径

- `correct_samples`：复核为 `correct` 的任务；统计 `FAILED`（误拒）与 `UNKNOWN` 比例；
- `incorrect_samples`：复核为 `incorrect` 的任务；`PASS` 记为误放；
- `unknown_reasons`：UNKNOWN/FAIL 的 Check 原因聚合；
- `sufficient_for_ratio`：至少 **3 个仓库、30 条不同请求、20 条已复核正确任务** 才为 true；
- 目标：正确任务 `FAILED ≤5%`、`UNKNOWN ≤20%`；不足样本量时 `within_targets=null`，不得作比例验收。

## 当前状态

工具与端到端测试已完成（`assay shadow record/review/report`，Windows/Linux 通过）。已在 4 个真实开源仓库完成比例验收（2026-12-13），早先的 `D:\Study\buy-der` 单仓库试点保留为工具可用性证据：

| 项 | 结果 |
|---|---|
| 仓库数 | 4（`python-markdown`、`pluggy`、`itsdangerous`、`more-itertools`） |
| 不同请求 | 33（全量套件与测试文件级任务；冻结 commit 见 `run-manifest.json`） |
| Verdict | 33 `PASS`、0 `FAILED`、0 `UNKNOWN` |
| 复核 | 33 `correct`、0 `incorrect`、0 `unknown`、0 `pending` |
| 误拒 / UNKNOWN | 0%（0/33）/ 0%（0/33），目标 ≤5% / ≤20% |
| 充分性 | `sufficient_for_ratio=true`（repos=4/3、reviewed_correct=33/20、unique_requests=33/30），`within_targets=true` |
| 归档 | `shadow/real-repos/`（`run.mjs`、`shadow.jsonl`、`shadow-report.json`、`run-manifest.json`、`packs/`、`assay.db`、`evidence/`） |
| 早先试点 | `shadow/buy-der/`（1 仓库 / 6 请求 / 6 条复核正确，未并入比例验收） |

该数据达到 P1-C 的门槛并关闭 P1 出口。复核由项目所有者授权的 AI 代理执行（`Claude Code (agent, authorized by project owner Mr.Li)`），不是具名人类复核，不替代组织内独立评审。**边界**：33 条均为正确样本，没有真实错误完成声明，`incorrect_samples=0`、误放率仍不可测；数据只覆盖这些仓库在冻结 commit 上的 pytest 范围，不覆盖上游 CI 矩阵、网络或生产环境。后续仍应尽量纳入真实反例。