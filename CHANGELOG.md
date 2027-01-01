# 更新日志

本文件记录 `@makemehero008/assay`（CLI / 引擎）与配套 `dsh-assay-plugin`（DeepSeek Harness 插件，固定依赖同版本引擎）的发布内容。

格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)：新版本在上，每个版本分 **新增 / 修复 / 变更**。发布日期取自 npm 发布时间（UTC）。误判实验台的"修复前基线"对应提交 `829710b`（已包含在 0.3.1 中），对应修复落在 0.3.1 与 0.3.3。

## [Unreleased]

### 新增

- 回复验证支持显式验收点：`assay answer verify` 与 MCP 工具 `assay_answer_verify` 接受可选 `criteria`（字符串数组，最多 20 条、每条 300 字），`assay.config.json` 的 `answer_criteria` 可配置项目长期验收点。验收点绑入 evidence digest（一二阶段之间不能被替换），列入评审提示逐点核对，未满足时判 `FAILED` 并在页脚写明"验收点 N 未满足：…"。
- 新增本更新日志。

### 修复

- 回复验证语义评审（rubric `answer-judge-v3`）：先判断回复是否回答了问题的每个部分，只描述机制、只答一半、答非所问一律 `FAILED` 并以"未回答：…"开头；之前这类回复会得到 `PASS` 或 `UNKNOWN`。真实评审实测（30 个定向场景）：误判 5 → 0，无误报增加。
- 回复验证页脚：问题或回复以文件路径、URL、`@提及` 开头且首句超过字数上限时，"问题 / 回复"两点不再退回"已概括…"占位文字，改为去掉开头路径后取第一个完整子句。
- 回复未引用任何工作区内容时，`JUDGE_REQUIRED` 的 `next` 会明确说明评审无法返回 `PASS`；评审仍给 `PASS` 时页脚原因改为"回复未引用可核对的工作区内容"，不再归咎于评审漏引证据。
- `assay doctor` 的评审提示版本显示改为引用引擎常量，不再写死旧版本号。

### 变更

- `.claude/settings.json` 不再纳入版本库：它是 `assay start` 按本机路径生成的宿主配置，此前提交的版本指向不存在的用户目录并钉在旧版本 `0.2.1`。
- Assay skill：说明何时传入 `criteria`，以及"回复未引用可核对的工作区内容"导致的 `UNKNOWN` 应如何如实说明（不要补造引用）。

## [0.3.3] - 2026-12-31

与 0.3.2 内容相同，仅版本号变更（npm 上的 0.3.2 被保留）。

## [0.3.2] - 2026-12-31

### 修复

- CLI / gate / providers / runtime / compiler / storage：关闭一批 P0–P2 逻辑与体验缺口（误判实验台续测后的修复）。

### 变更

- DeepSeek Harness 工作台：记录详情本地化，文案调整。

## [0.3.1] - 2026-12-29

### 新增

- DeepSeek Harness 插件改名为 `dsh-assay-plugin`，插件元数据本地化为「符验工作台」。

### 修复

- Test / Git Provider 与编译器测试选择：关闭 TAP 解析、`protected_paths` 任务起点基线、pre-dirty 快照、测试选择等误判（`2612392`、`f5108c1`）。
- gate / providers / hooks / qualification：关闭其余 P1/P2 误判缺口（`829710b`、`163abb8`）。这是误判实验台 198 个定向场景的修复基线。
- DeepSeek Harness：兼容 DSH 0.4，改用 Node 内置 SQLite。

## [0.3.0] - 2026-12-26

### 新增

- 统一引擎机器协议（`protocol_version: 1.0`）与适配器发布流水线 `scripts/release.mjs`：先发布 CLI，再发布固定依赖该版本的 DSH 插件，最后同步 `dsh-assay` 发布仓库。
- 自验证 CI：GitHub Actions 在 Ubuntu / Windows × Node 22 / 24 跑全量测试、自 Pack 覆盖检查与 `pack run` dogfood。
- 独立外部仓库 held-out 基准（公开预注册 → 单次盲测 → 离线复核）及机器可读的 P0 关闭报告。
- DeepSeek Harness 工作台：失败原因本地化为简短中文摘要。

### 修复

- 回复验证：简写路径、工作区外引用不再误报失败；页脚判定依据改为每点独占一行。
- CLI：规范化工作区路径，默认把证据目录放到项目之外；解析 8.3 短路径；支持 POSIX 绝对路径引用。
- 构建：标准构建时同步镜像 CLI 运行时资源。
- 基准脚本：历史续跑时处理新增源码文件与全新工作目录。

## [0.2.2] - 2026-12-20

### 新增

- 回复验证 `assay answer verify`：每轮回复前验证是否满足用户问题；默认两阶段协议（同模型新开对话评审），可选服务端 judge。
- 宿主：新增 Codex / Cursor / WorkBuddy / Qoder CN 的 L2 Hook 适配器。
- DeepSeek Harness：Cordis 插件适配器、Web 工作台（总览、趋势、失败原因、筛选、详情）与跳转回会话定位提问轮次。
- 工作台：热力图改为固定 52 周网格；KPI 卡片可点击筛选；外部 judge 设置与 API Key 可见性开关。
- 宿主管理命令与回复验证超时配置。

### 修复

- 回复验证：判定依据每点强制完整成句；评审支持 `UNKNOWN` 三态并强化引用与 git 证据。
- 收窄 Assay 技能适用范围，普通问答不再触发验证。

### 变更

- README 重构，许可证确定为 Apache-2.0。

## [0.2.1] - 2026-12-15

> 提交 `581af30` 标记为 0.2.0，但 0.2.0 未发布到 npm，实际首发为 0.2.1。

### 新增

- 一条命令接入 Claude Code / Hermes / Qoder CN / Trae CN。
- Qoder CN / Trae CN：skill + MCP 接入与 git 门禁（pre-push 钩子在非 PASS 时阻断）。
- 宿主安装支持 `--cli-path` 指定预发布 CLI。

### 修复

- git 边界钩子改用无状态的 `pack run`。

## [0.1.1] - 2026-12-14

### 修复

- `assay start` 从子目录运行时复用已配置的 Pack。

## [0.1.0] - 2026-12-14

首次发布 npm 包 `@makemehero008/assay`。

### 新增

- 验证内核：Verification Pack、Evidence、三态 Verdict（`PASS / FAILED / UNKNOWN`）、四段式报告；File / Git / Test / HTTP Provider。
- 工作区指纹与证据新鲜度、`protected_paths` 不变量、Pack 编译（Compiler）与检定（Qualification）。
- 完成门禁：Claude Code Stop Hook、MCP 服务、修复治理、人工覆盖、`audit` / `enforce` 两种模式。
- 跨 Agent 协议底座与宿主契约测试；Hermes L2 适配器。
- 回归资产：证据回放、样本库、CI 集成（退出码 `0/1/2/3`、JUnit）。
- 结果凭证：Ed25519 签名、覆盖范围语义、撤销快照。
- 企业场景：Browser / Database / 企业 API / Kubernetes 只读 Provider，PostgreSQL 控制面与租户隔离。
- Pack 规范 `1.0.0-rc.1`、Provider SDK、公开基准与互操作套件。
- CLI 上手入口：`assay onboard`、`assay start`、`assay status`、`assay manual`（HTML 使用手册）。

[Unreleased]: https://github.com/MakeMeHero/assay/compare/6d259e5...HEAD
[0.3.3]: https://github.com/MakeMeHero/assay/compare/14a91d9...6d259e5
[0.3.2]: https://github.com/MakeMeHero/assay/compare/76e0574...14a91d9
[0.3.1]: https://github.com/MakeMeHero/assay/compare/d0afc7d...76e0574
[0.3.0]: https://github.com/MakeMeHero/assay/compare/17a1a1e...d0afc7d
[0.2.2]: https://github.com/MakeMeHero/assay/compare/5d15f71...17a1a1e
[0.2.1]: https://github.com/MakeMeHero/assay/compare/2806066...5d15f71
[0.1.1]: https://github.com/MakeMeHero/assay/compare/7aa9cba...2806066
[0.1.0]: https://github.com/MakeMeHero/assay/compare/8c8e355...7aa9cba
