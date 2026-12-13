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

人工复核：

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

- `correct_samples`：人工复核为 `correct` 的任务；统计 `FAILED`（误拒）与 `UNKNOWN` 比例；
- `incorrect_samples`：人工复核为 `incorrect` 的任务；`PASS` 记为误放；
- `unknown_reasons`：UNKNOWN/FAIL 的 Check 原因聚合；
- `sufficient_for_ratio`：至少 **3 个仓库、30 条不同请求、20 条已复核正确任务** 才为 true；
- 目标：正确任务 `FAILED ≤5%`、`UNKNOWN ≤20%`；不足样本量时 `within_targets=null`，不得作比例验收。

## 当前状态

工具与端到端测试已完成（`assay shadow record/review/report`，Windows/Linux 通过）。**真实仓库的 ≥3 仓库、≥30 请求数据集尚未收集**，因此 P1-C 仍处于“工具就绪、数据待采集”状态。采集时必须邀请人工复核，并把反例与 UNKNOWN 原因一并归档。