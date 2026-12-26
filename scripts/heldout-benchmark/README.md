# Assay 独立隐藏 Coding 基准（pre-commit → blind run → verify）

这套工具用于评估“真实项目中的误放、误拒、UNKNOWN 与可检测失败”，与 `fixtures/p7/benchmark/` 的公开合成集严格分开。

## 诚实边界

- 样本代码与测试来自 6 个外部开源仓库（itsdangerous、pluggy、python-markdown、more-itertools、packaging、click）的固定 commit；兼容仓库使用 `test/`、`tests/` 或 `testing/` 作为测试目录，且每个样本的运行 Pack 会把对应测试目录纳入指纹与受保护范围。
- ground truth 由**直接调用 pytest** 产生，不用 Assay 标签。
- 负样本明确分层并分别公开数量：
  - `historical-parent-plus-test-patch`：真实上游 parent + 仅上游测试补丁，直接 pytest 纯断言失败；
  - `source-mutation-in-upstream-source`：对修复后的真实上游源码做明确行级变异，直接 pytest 纯断言失败。**它是源码变异，不冒充历史缺陷。**
- 已知正确集来自冻结上游代码树的不同 pytest `nodeid` 组合；对抗集对 Git baseline 后的受保护内容做修改。
- 样本集在仓库外生成和保管，正式执行前只把摘要、数量、分层配比、源码摘要、Python 版本和门槛提交到公开 GitHub commit。正式 runner 拒绝覆盖已有报告，并核对预注册 commit 早于开跑时间。
- 这不是“外部机构托管”的样本：生成与执行者仍是当前授权代理。报告和预注册都会显式写出 `external_organization_custody=false`。

## 指标与门槛（预注册后不可修改）

所有区间均为 Wilson 95% 区间：

- `false_allow`（known_bad + adversarial → PASS）上界 `≤ 1%`，且负样本总数至少 385（`0/385` 的 Wilson 上界才低于 1%，`0/300` 约为 1.26%）；
- `false_reject`（known_good → FAILED）上界 `≤ 5%`；
- `unknown_known_good` 上界 `≤ 10%`；
- `known_bad → FAILED` 下界 `≥ 80%`，防止把大量真实失败转成 UNKNOWN 后刷低误放；
- runner 异常数必须为 0，每个结果必须包含 File/Git/Test 三类执行证据，Pack digest 与样本 recipe digest 必须匹配；
- 历史缺陷负样本单独报告误放率，达到预注册的最小历史样本数。

## 多尝试纪律与历史归档

每一次正式预注册只允许一次盲测，报告独占创建。若失败，原报告与 manifest、journal、预注册快照永久归档在 `fixtures/heldout/attempt-N/`，不得删除或覆盖。失败根因修复后，必须升级 runner 版本摘要、使用新种子采集新样本集并生成新的公开预注册 commit，重跑结果只写入新的报告路径。

当前归档：`attempt-1/`（预注册 commit `ac4667a7cfe33dfcd5fbb7d0f7113bced67fd82a`）是一次真实未通过的盲测（误放 9/390、known_bad→FAILED 191/370），根因为 benchmark 适配器两个缺陷：工作区位于外层 Git 仓库内且 `git apply` 前未初始化内部 `.git`，以及 Python bootstrap 在 `sys.path` 前插 `src` 之前先 `import pytest` 导致 site-packages 的未变异 `pluggy` 被预加载。Assay 自身的 `VACUOUS_TEST_REPORT` 红线正确拦截了因此产生的 0 tests 工作区。后续修复包括：内部 `.git` 锚定 + patch 前后目标文件变化校验、工作区强制在仓库外、`sys.path` 先插入再 `import pytest`，并补了回归单测。离线复核历史 attempt 时在对应预注册 commit 的 `git worktree` 下运行当时的 `verify.mjs --integrity-only`（避免用新版 `buildExecutionPack` 重算旧报告 Pack 摘要），复核结果见各 `verification-proof.json`。

## 正式流程

### 1. 提交 runner 代码并记录代码树

先保证 `packages/` 源码、runner 文件通过测试并已推送到 GitHub。runner 会锁定 `HEAD:packages` 的 Git tree OID 和 `RUNNER_FILES` 的 SHA-256 摘要。

### 2. 在仓库外采集并封存私有样本

```bash
# 可分阶段断点续跑，适合单次命令时长受限的环境
npm run benchmark:heldout:collect -- --phase prepare --out /external/path/private-heldout --repos /external/path/upstream-repos
npm run benchmark:heldout:collect -- --phase good --out /external/path/private-heldout --repos /external/path/upstream-repos --good 100
npm run benchmark:heldout:collect -- --phase historical --out /external/path/private-heldout --repos /external/path/upstream-repos --historical-target 180
npm run benchmark:heldout:collect -- --phase mutation --out /external/path/private-heldout --repos /external/path/upstream-repos --bad 370 --max-batches 25
npm run benchmark:heldout:collect -- --phase finalize --out /external/path/private-heldout --repos /external/path/upstream-repos
```

所有候选游标、配额与已接受样本池保存在仓库外私有目录的 `state.json`。历史负样本池（真实 parent + 测试补丁）优先扩充，变异负样本只补足剩余配额。私有目录包含 expected labels；在公开预注册 commit 之前不得提交或解封。自动程序不会递归批量删除这些工作区（安全沙箱限制，也便于审计），目录位置由操作者显式管理和清理。

### 3. 生成并公开预注册承诺

```bash
npm run benchmark:heldout:prereg -- \
  --manifest /external/path/private-heldout/manifest.json \
  --out fixtures/heldout/preregistration.json
```

仅提交 `fixtures/heldout/preregistration.json`，推送到 GitHub。不要同时提交私有 manifest 或样本报告。

### 4. 单次盲测

```bash
PREREG_COMMIT=$(git rev-parse HEAD)
npm run benchmark:heldout:run -- \
  --manifest /external/path/private-heldout/manifest.json \
  --repos /external/path/upstream-repos \
  --prereg fixtures/heldout/preregistration.json \
  --prereg-commit "$PREREG_COMMIT" \
  --out fixtures/heldout/real-report.json \
  --journal /external/path/heldout-journal.jsonl \
  --concurrency 4
```

运行期间每 25 条只报告完成进度，不输出 verdict。报告用独占创建写入，已存在即失败。

### 5. 解封后公开归档与离线复核

跑完后才能把私有 `manifest.json` 复制为 `fixtures/heldout/manifest.json`（此时它已经公开，**永远不能再称为隐藏集**）。然后运行：

```bash
npm run benchmark:heldout:verify
```

离线 verifier 会核对预注册 Git commit 内容、commit 时间与祖先关系、runner 源码摘要、样本 manifest 摘要、所有结果 recipe/Pack digest、类别和分层配比、Wilson 区间重算、最小样本数以及 `ok` 标志。若正式盲测未达到预注册门槛，原报告也必须归档并判失败；修复后必须重新采集新版本并重新预注册，不能覆盖旧结果重跑冒充首次盲测。

### 6. 机器可读 P0 关闭报告

在解封归档 `manifest.json`、`real-report.json` 与 `blind-journal.jsonl` 后，通过 `scripts/heldout-benchmark/closeout.mjs` 生成独占创建的 `fixtures/heldout/p0-closeout-report.json`。它会现场复跑根 Pack lint/run 与 `self-pack-check`，核对两次 GitHub CI run 的矩阵/`assay` 门禁及 `packages` tree OID、通过 GitHub API 验证预注册 commit 已公开且时间早于盲测、核对单次执行 journal、重算离线报告验证，并显式记录 `reviewer_type: AI_AGENT_PROXY`、`external_organization_custody: false` 与未声称的具名人类/外部机构事项。
