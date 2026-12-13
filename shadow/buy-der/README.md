# buy-der Shadow 试点

对 `D:\Study\buy-der`（Python/FastAPI 服务端 + Expo/TypeScript 移动端）执行 P1-C 的非阻断 Shadow 记录。该试点用于验证工具在真实仓库上可用，**不构成比例验收**。

## 结果（2026-12-13）

| 项 | 值 |
|---|---|
| 仓库 | 1（`buy-der`） |
| 不同任务 | 6 |
| Verdict | 6 `PASS` / 0 `FAILED` / 0 `UNKNOWN` |
| 复核 | 6 `correct` / 0 `incorrect` |
| 充分性 | `false`：repos=1/3、reviewed_correct=6/20、unique_requests=6/30 |

6 个任务：服务端全量 pytest、`test_health.py`、`test_decisions.py`、`test_arena.py`、`test_openai_provider.py`、移动端 `tsc --noEmit`。测试基线分别为 64、5、16、6、9 个用例。

## 复跑

要求本机存在 `D:\Study\buy-der`（可通过 `ASSAY_SHADOW_REPO` 覆盖），且服务端 `.venv` 与移动端 `node_modules` 已安装。仓库根目录先执行：

```bash
npm run build
node shadow/buy-der/run.mjs
```

脚本会：

1. 在临时目录初始化 Assay 项目，写入 6 份 frozen Pack；
2. 逐个执行 `assay shadow record`（内部 `pack run --mode audit`）；
3. 以“Claude Code (agent, authorized by project owner Mr.Li)”复核，Verdict `PASS` 记为 `correct`，其余记为 `incorrect`；
4. 生成 `shadow-report.json` 与 `shadow.jsonl`，删除测试写入 buy-der 的 JUnit XML。

报告中的 `sufficient_for_ratio=false` 是预期结果：单仓库、6 条请求，且没有真实错误完成声明，不能据此计算误放/误拒比例。

## 已知限制

- 6 份 Pack 由 `run.mjs` 现场构造，没有使用 Contract Compiler 从任务目标生成，不能代表 Compiler 在任意仓库上的覆盖率。
- 仅覆盖“测试全部通过”这一类可自动验证目标；移动端类型检查用退出码作为契约，因为 `tsc --noEmit` 不产出结构化报告。
- 复核由项目所有者授权的 AI 代理完成，不是具名人类复核；不得对外表述为人工签字。