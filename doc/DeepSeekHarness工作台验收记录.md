# DeepSeek Harness 插件工作台验收记录

- **日期**：2026-12-20
- **范围**：Assay（符验）作为 DeepSeek Harness（DSH）Cordis 插件时的自带工作台（M1–M4）
- **基线提交**：`c70aa55`（工作区含本次未提交改动；`pack.yaml` 未修改）
- **验证环境**：Windows 11（10.0.26300, x64）· Node.js `v24.22.3` · npm `11.19.1` · DeepSeek Harness `0.3.0-rc.4` · Microsoft Edge headless + CDP（19222 端口）

## 1. 交付内容

| 里程碑 | 内容 | 主要文件 |
|---|---|---|
| M1 台账与聚合 | SQLite migration v8 新增 `turn_verifications`；CLI `assay workbench record/query` 聚合台账与旧版 `runs`（UTC 日补零、失败原因 Top 10、时长样本、会话数与项目维度、`--limit` 上限 500） | `packages/storage/src/migrations.ts`、`packages/storage/src/store.ts`、`packages/cli/src/commands-workbench.ts`、`packages/adapters/deepseek-harness/src/index.ts` |
| M2 宿主路由 | DSH 适配器在每个 `turn-stopping` 分支写入台账（不改变门禁结论）；项目注册表 `$DSH_HOME/plugins/assay/projects.json`；宿主路由 `POST /api/assay-workbench/overview`（严格请求校验、多项目并发 4、单项目 5 秒缓存、查询超时与部分失败降级） | `packages/adapters/deepseek-harness/src/index.ts` |
| M3 工作台 UI | 客户端 bundle（React 由 DSH 模块表提供，不引入 `@deepseek-ai/dsh-client-ui-primitives`）：侧边栏「符验工作台」+ 主面板 + 全局 Toast Overlay；KPI、每日趋势、状态环图、项目分布、失败原因 Top、活动热力图、记录卡片与详情展开；时间/项目/状态/搜索筛选、加载更多、手动/可见性刷新；跳转到 DSH 会话并定位/高亮 `data-chat-turn`；中英双语与深色主题 | `packages/adapters/deepseek-harness/src/client/*`、`scripts/build-dsh-client.mjs`、`packages/adapters/deepseek-harness/icon.svg` |
| M4 安装/打包/文档 | `dsh-plugin-package.json` 增加 `./client`、`./icon` 导出与 `dsh.client` 声明；`assay host setup` 安装 `index.js/client.js/icon.svg/package.json/cordis.patch.yml`；`doctor` 校验客户端文件与 manifest；`verify:package` 校验打包产物 | `packages/adapters/deepseek-harness/dsh-plugin-package.json`、`packages/cli/src/hosts.ts`、`packages/cli/src/commands-manage.ts`、`scripts/bundle-cli.mjs`、`scripts/verify-cli-package.mjs`、`README.md`、`README_EN.md` |

## 2. 自动化验证

| 检查 | 结果 | 证据 |
|---|---|---|
| `npm test`（含 `npm run build`：`tsc -b` + 客户端 `tsc -p tsconfig.client.json` + esbuild bundle） | 通过，退出码 0 | 客户端 bundle `177523 bytes`；全量测试 **375 tests：374 pass / 0 fail / 1 skipped**，耗时 `30071 ms`；新增测试覆盖 storage（migration v8/规范化/幂等 upsert/分页）、CLI 聚合与参数校验、适配器台账写入与宿主路由（caching/并发/部分失败/严格校验）、客户端 helper/跳转/toast/样式安装/中英 locale 对齐/bundle 在伪 `__ModuleLoader__` 中加载并注册三个 slot |
| `npm run build:bundle` | 通过，退出码 0 | `packages/cli/dist/assay.js 1.4mb`；`packages/cli/deepseek-harness/index.js 60.2kb`；DSH 客户端 `client.js` 与 `icon.svg` 同步生成到 `packages/cli/deepseek-harness/` |
| `npm run verify:package` | 通过，退出码 0 | `package ok: makemehero008-assay-0.2.1.tgz (24 files, bin and assets verified)`；脚本临时执行 host setup 并确认安装目录包含 `index.js/client.js/icon.svg/package.json/cordis.patch.yml` |
| 冻结 Pack 验证（`pack run --pack pack.yaml --workspace D:/Study/Assay`） | **verdict: PASS**，退出码 0 | `run_id: run_cae0cfd93ba34fd4982c26298c3d1373`；`pack: assay-pack@2 (sha256:34ed14e2614ea6785a47cea8a6f2c1298a95d4a9c6f5552fe36aed7185e03669)`；coverage `1 passed, 0 failed, 0 unknown of 1 checks` |

## 3. 真实隔离 DSH 环境 E2E

为避免污染用户真实配置，E2E 全部运行在临时隔离 `DSH_HOME` 与临时项目副本中，真实 `C:\Users\11518\.dsh` 未被读写；模型侧使用本地 mock（Anthropic Messages 兼容 SSE，`POST /v1/messages` 与 `GET /models`），DSH 进程、Cordis 插件加载、会话持久化、`agent/turn-stopping` 门禁与台账写入均走真实 `dsh` 程序。

### 3.1 真实 DSH 运行与台账写入

- `dsh --profile headless --patch .assay/deepseek-harness.patch.yml "<问题>"` 在项目 A 输出 `Assay: DeepSeek Harness adapter registered (0.1.0)`，退出码 0，无 stderr；台账自动新增记录：
  - `session_id: session-4117b6de-987c-4a31-a0ee-84e1216b88a8`，turn 1，attempt 1，`turn_start_seq: 4`，问题「请检查折扣函数的边界处理是否完成」，`kind: answer`，`read_only: true`，`verdict: UNKNOWN`，`action: allow`，`completion_request_id: dsh_8f78c4b585ca6f80462ac28f54a47cc9`，`duration_ms: 328`。
- 项目 B 两次真实 headless turn 分别写入记录：`session-f1392e6a-...`（问题「检查第二个项目的折扣实现」，UNKNOWN 只读，315 ms）与 `session-195b1652…`（问题「请验证实时刷新是否生效」，UNKNOWN 只读，327 ms）。
- 真实 `dsh web --patch .assay/deepseek-harness.patch.yml --no-open --host 127.0.0.1 --port 19192` 启动成功；Web 入口 boot 图包含 `assay-dsh-plugin`，侧边栏出现「符验工作台」，主面板正常渲染，全流程浏览器 console error 与 page exception 均为 0。
- 宿主路由 API 直调 `POST /api/assay-workbench/overview` 返回 200 `ok: true`，聚合 `projects: [{name: "project", total: 10...}, {name: "project-b", total: 4...}]`。

### 3.2 工作台功能与交互验证

| 场景 | 观测结果 | 截图 |
|---|---|---|
| 首屏数据与图表 | 初始 14 条记录（项目 A 10、项目 B 4）：总验证 14 次、成功率 42.9%（6/14）、失败 4 次 28.6%、未知 4 次 28.6%（明确「不计入成功」）、平均耗时 9.83 s（基于 13 次有效耗时）；5 个图表卡全部渲染：每日趋势 9 天·单日最高 4 次、状态环图中心 42.9%、项目分布、失败原因 Top 5 行、活动热力图 30 格；状态色区分明显（通过绿 `rgb(34,197,94)` / 失败红 `rgb(236,19,19)` / 未知琥珀 `rgb(221,134,41)`） | `assets/dsh-workbench/overview-light-live-refresh.png` |
| 记录详情展开 | 展开失败记录「重构折扣函数并保持 100% 边界」：显示 2 条缺失条件（`check-maintainer-test` FAILED：原因/期望/实际/2 个证据引用；`check-negative-discount`：原因/期望/实际）与 17 项运行元数据（run_id、answer_run_id、completion_request_id、session_id、turn、action、mode、source、question_digest 等） | `assets/dsh-workbench/record-details.png` |
| 项目筛选 | 点击项目分布 `project-b` 行：KPI 变为 4 次 / 50% / 1 失败 / 1 未知 / 平均 2.85 s，记录列表 4 条，下拉值同步、项目行 `is-active`；再次点击恢复 14 条 | `assets/dsh-workbench/filter-project-b.png` |
| 状态筛选 | 点击「失败」→ 记录 4 条且全部为失败徽章；点击「未知」→ 4 条且全部为未知；点击「全部」恢复 14 条。按设计，状态/搜索只过滤记录列表，KPI 与图表仍按时间/项目范围聚合（与 `assay workbench query` 的 `baseRecords` 语义一致） | — |
| 搜索防抖与空态 | 输入「折扣」后 120 ms 内记录仍为 14 条（350 ms 防抖生效），随后 12/14 条；输入 `zzz-no-such-question` → 记录 0 条，显示「没有符合条件的记录…」空态与「清除筛选」按钮，点击后恢复 14 条 | — |
| 时间范围 | 今天 4 条（25%，1 通过/3 未知，平均 1.28 s，趋势 1 天）；近 7 天 11 条（36.4%，失败 4、未知 3，趋势 6 天·单日最高 4）；全部 14 条（42.9%，趋势 9 天）；近 30 天 14 条；每日补零与趋势轴标签正确 | — |
| 手动刷新 | 更新于 12:27:57 → 点击刷新 → 12:28:00，记录仍为 15 条 | — |
| 跳转成功 | 点击真实记录「请检查折扣函数的边界处理是否完成」：168 ms 内切换到该会话，`[data-chat-turn="1"][data-chat-flow-kind="user"]` 添加 `.assay-wb-jump-highlight` 并滚动到视口（rect height 76），节点文本与问题一致；出现成功 Toast「已定位到第 1 轮对话。」；约 3 秒后 highlight 与 Toast 自动清除 | `assets/dsh-workbench/jump-highlight.png` |
| 跳转超时降级 | 点击不存在轮次的记录（session A 第 9 轮）：先提示「正在打开会话并定位第 9 轮对话…」，会话正常打开；8085 ms 后出现警告 Toast「已打开会话，但未能在当前窗口中定位到第 9 轮对话（历史可能尚未加载）；可滚动加载历史后重试。」并提供「重试定位」；点击后重新进入定位流程（Info Toast 再次出现），会话保持不变 | `assets/dsh-workbench/jump-timeout.png` |
| 旧版 `runs` 兼容 | 在临时项目 B 运行真实 `assay gate run --pack pack.yaml --workspace .` 生成旧版运行 `run_89f7111ba692421bad9ce140e5787ae0`（FAILED，audit allow，缺失 `check-maintainer-test`）：工作台显示 15 条，列表顶部出现「旧版记录」徽章卡片与「不可跳转」提示，列表上方显示旧版说明；卡片无 `role=button`/`tabindex`，点击不跳转、不产生 Toast；KPI 更新为 15 次 / 40% / 5 失败 | `assets/dsh-workbench/legacy-record.png` |
| 实时更新 | 保持工作台打开，在项目 B 运行真实 headless turn「请验证实时刷新是否生效」；点击刷新后总数 16、覆盖会话 3、成功率 37.5%（6/16）、平均 8.56 s，新记录出现在首位（未知/回答验证/审计/只读，session 短 ID，第 1 轮，327 ms） | `assets/dsh-workbench/overview-light-live-refresh.png` |
| 加载更多 | 临时注册项目 C 并通过 CLI 写入 105 条记录：聚合总数 121（项目 A 10 + B 6 + C 105），成功率 65.3%（79/121）、失败 26、未知 16、平均 4.14 s（109 样本）、覆盖 10 会话；首屏显示 100 条「显示 100 / 共 121」与「加载更多」，点击后显示 121/121 且按钮消失 | — |
| 单项目失败降级 | 注册损坏项目 D（`assay.db` 为非法 SQLite 文件）：其余 3 个项目正常展示，页面顶部显示警告横幅「部分项目查询失败（1）· project-d：workbench query failed (exit 3): assay: SqliteError: file is not a database（PROJECT_QUERY_FAILED）」；项目下拉含 `project-d ⚠` | `assets/dsh-workbench/partial-failure.png` |
| 全部项目失败 | 在项目下拉选择 `project-d ⚠`：显示警告横幅 + 「所有项目查询失败」错误态与「重试」按钮，无 KPI/残数据；切回「全部项目（4）」恢复 100/121 与警告横幅 | `assets/dsh-workbench/all-projects-failed.png` |
| 深色主题 | CDP 模拟 `prefers-color-scheme: dark` 后 DSH 切换到 `data-ds-dark-theme`：页面背景 `rgb(21,21,23)`、卡片 `rgb(33,33,35)`、边框 `rgba(255,255,255,0.12)`；标题对比度 15.38、副标题/KPI 标签/记录元数据 7.53、问题文本 15.38；状态徽章与详情面板（`rgb(44,44,46)`）均可读，截图无视觉破版 | `assets/dsh-workbench/dark-mode.png` |
| 控制台健康度 | 所有 E2E 步骤 `console.error` 与未捕获异常均为 0 | — |

### 3.3 E2E 期间发现并修复的 UI/UX 问题

1. **记录元信息重复**：DSH 会话标题回退为项目名时，卡片元信息同时出现两个相同的 `project`。修复：会话标题与项目标签相同时改为显示 `session-xxxxxxxx…` 短 ID（完整标题与会话 ID 保留在 `title` 悬停提示）。
2. **跳转可发现性弱**：记录卡片右侧「查看对话」原为 `hover` 才显示（`opacity: 0`）。修复：默认 `opacity: 0.72`，悬停/聚焦提升到 1。
3. **筛选无结果时列表空白但残留「加载更多」**：搜索无匹配时 overview 总数不变导致列表下方仍显示加载按钮。修复：记录列表为空时在列表区渲染空态（含「清除筛选」），并隐藏加载更多/上限提示。
4. **旧版提示判定过宽**：原按 `resolveJumpTarget === none` 判断，会让无会话的台账记录也显示「旧版运行记录」说明。修复：改为按 `record.source === 'legacy'`。
5. **错误信息暴露堆栈**：单项目查询失败时横幅直接展示整段 CLI/Node 堆栈并换行。修复：展示时去除 ` at ...` 堆栈段并截断到 200 字符，完整内容保留在 `title` 提示中（见 `partial-failure.png` 与 `all-projects-failed.png`）。

## 4. 已知限制与残余风险

- **DOM 跳转为 best-effort**：依赖 DSH 的 `[data-chat-turn][data-chat-flow-kind="user"]` 标记与 `uiWorkspace.openSession` / `sessions.retain` 服务，仅在 DSH `0.3.0-rc.4` 验证；DSH 后续版本若调整内部 DOM 或服务接口，跳转可能退化为「已打开会话但提示未定位，可重试」。
- **多轮懒加载历史未做真实 E2E**：本次真实会话均为单轮，`loadThrough(turn_start_seq)` 的调用逻辑由单元测试覆盖；真实浏览器只验证了「当前窗口已有目标轮次」与「轮次不存在 → 8 秒超时 + 重试」两条路径，未验证多轮长会话向上加载历史后自动命中。
- **旧版运行记录**：无会话信息，只能展开详情查看，无法跳转（产品决策如此）。
- **筛选口径**：状态与关键词只筛选记录列表，不重算 KPI/图表；时间与项目筛选作用于整个总览。若后续希望 KPI 随状态/搜索联动，需要扩展 CLI `workbench query` 的聚合口径。
- **多项目查询成本**：宿主路由按项目并发调用 `assay workbench query`（并发 4，5 秒缓存，单项目超时 60 秒并受查询超时限制）；项目很多或磁盘很慢时首屏请求可能较慢，但单项目失败已能降级展示其他项目。
- **未端到端覆盖的边角态**：无项目 onboarding 空态（`records.projects`）与 500 条加载上限提示未在浏览器 E2E 中构造；对应代码与客户端 helper 已通过类型检查和单元测试，逻辑简单但未取得截图级证据。
- **测试数据说明**：真实 DSH 运行使用本地 mock 模型服务产生确定性 SSE 回复；多状态历史数据通过真实 `assay workbench record` CLI 写入，旧版记录通过真实 `assay gate run` 生成。未在本次 E2E 中调用外部真实大模型 API。
- **宿主目录状态**：`hosts.ts` 中 DeepSeek Harness 的目录状态仍保持 `unverified`（本次为隔离环境验收，未更改正式发布状态与 `assay doctor` 文案）。
- **Windows 原生依赖**：`better-sqlite3` 与 Node ABI 绑定；本环境已重建匹配 `v24.22.3`，切换 Node 版本后需重新 `npm rebuild better-sqlite3`。

## 5. 复现与使用

```bash
# 安装插件与项目配置（写入 $DSH_HOME/plugins/assay 与项目 .assay/）
node packages/cli/dist/index.js host setup --host deepseek-harness --write
node packages/cli/dist/index.js doctor

# 启动 DSH Web 后，在侧边栏打开「符验工作台」
dsh web --patch .assay/deepseek-harness.patch.yml

# 命令行查看同一份聚合数据
node packages/cli/dist/index.js workbench query --workspace . --range 30d --json
```

> 本文档中的 E2E 截图来自临时隔离环境的真实 DSH Web 会话，已复制到 `doc/assets/dsh-workbench/`；临时 `DSH_HOME`、mock 服务与测试项目未写入用户真实 DSH 配置。
