# 真实仓库 Shadow 比例验收（P1-C / P2-A）

在 4 个真实开源仓库的冻结 commit 上执行 P1-C Shadow 与 P2-A audit 门禁，用于关闭 P1/P2 出口的数据门槛。复核由项目所有者授权的 AI 代理执行，**不是具名人类复核**。

## 结果（2026-12-13）

| 项 | 值 |
|---|---|
| 仓库 | 4（`python-markdown`、`pluggy`、`itsdangerous`、`more-itertools`） |
| 不同请求 / 任务 | 33 |
| Verdict | 33 `PASS` / 0 `FAILED` / 0 `UNKNOWN` |
| 复核 | 33 `correct` / 0 `incorrect` / 0 `pending` |
| 误拒 / UNKNOWN | 0%（0/33）/ 0%（0/33） |
| 充分性 | `true`：repos=4/3、reviewed_correct=33/20、unique_requests=33/30；`within_targets=true` |

每个任务是一个明确的 pytest 完成声明（全量套件或指定测试文件）。`run.mjs` 对同一任务执行：

1. `assay shadow record`（P1-C，写入 `shadow.jsonl`）；
2. `assay shadow review`（按实际 junit-xml 报告复核）；
3. `assay gate run --mode audit`（P2-A，写入 SQLite `completion_requests`）；
4. `assay gate review` 与 `assay gate report`。

## 仓库与 commit

| 仓库 | commit | 任务数 |
|---|---|---|
| `python-markdown` | `748c156fb811dea9da50731323959c139931e62a` | 14 |
| `pluggy` | `463c151ec8625a30bfe5b6c53be1f7e1d88e6dac` | 10 |
| `itsdangerous` | `672971d66a2ef9f85151e53283113f33d642dabd` | 6 |
| `more-itertools` | `a54fa18cd4c8be04382216eb026ec686fda69e3d` | 3 |

Python-Markdown 的全量任务使用 `--ignore=tests/test_syntax/extensions/test_md_in_html.py`：该仓库的官方 runner 是 `unittest discover`，pytest 会因该文件导入 `unittest.TestSuite` 而收集失败。排除项记录在 `run-manifest.json` 与对应 Pack。

## 复跑

前置：仓库克隆到 `D:\Study\Code`（名称分别为 `markdown`、`pluggy`、`itsdangerous`、`more-itertools`，可用 `ASSAY_REAL_REPOS_ROOT` 覆盖根目录），并安装隔离环境：

```bash
cd D:/Study/Code/markdown
uv venv --python 3.14 .venv
uv pip install --python .venv/Scripts/python.exe "pytest<9" pyyaml -e .
cd D:/Study/Code/pluggy
uv venv --python 3.14 .venv && uv pip install --python .venv/Scripts/python.exe pytest -e .
cd D:/Study/Code/itsdangerous
uv venv --python 3.14 .venv && uv pip install --python .venv/Scripts/python.exe pytest freezegun -e .
cd D:/Study/Code/more-itertools
uv venv --python 3.14 .venv && uv pip install --python .venv/Scripts/python.exe pytest -e .
```

在 Assay 仓库根目录：

```bash
npm run build
node shadow/real-repos/run.mjs
```

脚本会把 Pack、`shadow.jsonl`、两份汇总报告、`run-manifest.json`、SQLite DB 与 evidence 复制回本目录；测试写入仓库的 `.assay-shadow/` 会被清理。

## 产物

| 文件 | 内容 |
|---|---|
| `run.mjs` | 采集脚本（任务定义、Pack、shadow/gate 记录与复核） |
| `shadow.jsonl` | P1-C 原始条目 |
| `shadow-report.json` | P1-C 汇总（误拒/UNKNOWN） |
| `gate-report.json` | P2-A 汇总（完成请求/复核/阈值） |
| `run-manifest.json` | 仓库、commit、逐任务结果、两份报告快照 |
| `packs/` | 33 份冻结 Pack |
| `assay.db` | P2-A 完成请求、复核与 host 事件（SQLite） |
| `evidence/` | 各 run 的测试证据摘要与载荷 |
| `enforce-pilot/` | 真实仓库 enforce 签核与试点（见该目录 README） |

## 边界

- 33 条全部为正确样本，没有真实错误完成声明，`incorrect_samples=0`，误放率不可测。
- 数据只覆盖这些仓库在冻结 commit 上的 pytest 范围，不覆盖上游 CI 矩阵、网络、浏览器或生产环境。
- 复核为授权代理复核；不得表述为具名人类签字或对外合规背书。