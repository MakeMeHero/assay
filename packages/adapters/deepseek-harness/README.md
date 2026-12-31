# Assay × DeepSeek Harness（dsh-assay）

Assay（符验）的 DeepSeek Harness 插件：在 Agent 声明完成时调用独立 Assay CLI 验证项目验证包（Pack），并提供本地验证工作台与符验模型设置界面。

- `PASS`：门禁允许结束。
- `FAILED`：返回缺失条件；在具备强制阻断能力的模式下可要求 Agent 在当前上下文继续修复。
- `UNKNOWN`：证据不足、超时或执行异常时交回人工，不猜测为通过。

默认验证模式为 `audit`（记录与提示，不强制阻断）；`enforce` 的开放条件和宿主能力以 Assay CLI 的配置及检查结果为准。插件本身不实现验证算法，只连接 Assay CLI 与 DSH 生命周期。

## 环境要求

- Node.js `>= 22.16.0`
- DeepSeek Harness：声明支持 `>=0.3.0-0 <0.5.0-0`；工作台 UI 在 `0.3.0-rc.4` 与 `0.4.0-rc.1` 实机验证
- Assay CLI `@makemehero008/assay`：作为插件依赖自动安装同一固定版本，**不需要**另行全局安装；项目配置仍可覆盖 CLI 路径

## 安装插件

### 从 npm 安装（推荐）

包名是 `dsh-assay-plugin`（仓库名 `dsh-assay` 与 npm 包名不同）。npm 包为预构建产物，安装时不需要编译客户端源码；安装时会自动安装同版本的 `@makemehero008/assay` 引擎依赖：

```bash
dsh plugin --profile web add dsh-assay-plugin
```

### 从 GitHub 安装（备选）

```bash
dsh plugin --profile web add github:MakeMeHero/dsh-assay
```

安装后重启对应的 `dsh web` 服务，然后在插件管理页确认 Assay 已启用。侧边栏会出现「符验工作台」。

本包已经包含预构建的 `index.js`、`client.js` 和 `cordis.patch.yml`，安装时不需要编译客户端源码。

### dshmarket 社区市场

被 `awesome-dsh-plugin` 收录并同步到市场索引后，可在 dshmarket 搜索 **Assay** 或 `dsh-assay` 安装。收录审核不等同于官方安全背书。

## 接入项目门禁

市场安装提供的是宿主适配器、完整引擎依赖和工作台。每个项目是否运行门禁，仍由该项目的 `.assay/deepseek-harness.json` 决定；没有这个配置文件时，适配器会保持无动作，不会声称任务已验证。

在项目根目录生成项目配置（任选其一）：

```bash
# 使用插件自带的固定版本 CLI（无需全局安装）
npx -y @makemehero008/assay@0.3.3 host setup --host deepseek-harness --write

# 或者已经全局安装了 Assay CLI 时
assay host setup --host deepseek-harness --write
```

也可以手写最小配置 `.assay/deepseek-harness.json`：

```json
{ "project_root": "." }
```

随后使用已安装本插件的 profile 正常启动：

```bash
dsh web
# 或命令行会话
dsh
```

适配器会从会话工作目录读取 `.assay/deepseek-harness.json`，并在该目录找到项目 Pack 与配置。项目配置由 Assay CLI 生成，包含 Pack、模式、超时和版本范围；`assay_cli` / `assay_command` 是**可选覆盖项**。

### 插件如何找到 Assay CLI

解析顺序固定为：

1. **项目配置覆盖**：`.assay/deepseek-harness.json` 中的 `assay_cli`（配 `node`）或 `assay_command`；
2. **插件自带的固定版本**：插件依赖 `@makemehero008/assay` 安装的 CLI；
3. **PATH**：系统 PATH 上的 `assay` 命令。

CLI 会通过 `assay version --json` 校验 Host Bridge 协议版本；版本不兼容、超时、解析失败或缺少配置时一律降级为 `UNKNOWN` / 跳过验证，绝不会自行判定 `PASS`。

> **避免重复加载**：使用上述市场/Bundle 安装方式时，正常启动 DSH 即可，不要额外通过 `--patch .assay/deepseek-harness.patch.yml` 再插入一次同一适配器。该项目的 patch 文件适用于 Assay CLI 的旧式独立安装方式；如果改用 `dsh web --patch .assay/deepseek-harness.patch.yml` 的完整 CLI 启动方式（同时加载 MCP 配置），请先停用或移除本插件在本 profile 中的重复安装。

## 功能说明

- 监听 `agent/created`、`agent/turn-stopping`、`agent/disposed`，连接会话边界与 Assay 事件记录。
- 对修改工作区的轮次运行项目 Pack 门禁；只读轮次可执行答案核验通道。
- 将 `FAILED` 的缺失条件转换为后续修复输入；`UNKNOWN` 不作为验证通过。
- 「符验工作台」聚合本机已接入项目的台账，提供总次数、成功率、三态分布、趋势、失败原因、筛选、详情展开与部分项目失败降级。
- 记录详情支持跳转回对应会话并定位提问轮次；依赖 DSH DOM 与内部服务，属于尽力而为能力，历史懒加载等场景可能提示手动重试。
- 其他模型符验默认关闭。开启后可从 DSH 模型目录（按提供方分组）选择模型，或选择跟随 DSH 默认模型，也可为支持的模型指定推理强度；保存前会通过 DSH 模型服务校验连通性。

## 工作台截图

![符验工作台总览](assets/screenshots/overview.png)

![验证记录详情](assets/screenshots/record-details.png)

![深色主题](assets/screenshots/dark-mode.png)

## 数据、权限与网络行为

- 插件会从会话日志读取本轮问题、回答和工具调用信息，以判断只读/修改轮次并生成验证事件。
- 门禁与台账查询通过解析到的 Assay CLI 在本机执行；插件不自行实现证据采集，也不会绕过 Assay CLI 的配置。
- 台账、项目注册信息和设置文件写入本机 Assay / DSH 数据目录，包括 `$DSH_HOME/plugins/assay/`（或 `~/.dsh/plugins/assay/`）下的文件。其中 `judge-settings.json` 只记录是否启用与所选 `model_selection`（`provider`、`model`、可选 `reasoningEffort`），不保存 Base URL 或 API Key；旧版配置中的 `base_url` / `api_key` 字段会被忽略，下次保存后不再写入。
- 默认其他模型符验关闭时，不自动调用 DSH 模型评审（沿用原有宿主评审流程）。开启后，回答符验通过 Assay CLI 的 `JUDGE_REQUIRED` 协议获取评审提示与证据摘要，经 `ctx.llm.stream` 调用所选（或 DSH 默认）模型，再将模型判定回传 Assay CLI 校验、记账；模型调用与鉴权全部复用 DSH 已配置的提供方。
- 本地插件不是操作系统级沙箱；请只在你信任的项目中启用完成门禁。

## 本地开发检查

本仓库发布的是构建产物，由主仓库的发布流水线 `scripts/release.mjs` 自动生成，请勿手改。源码与完整测试位于主仓库：<https://github.com/MakeMeHero/assay>。

在本仓库中可检查：

```bash
npm pack --dry-run
node --check index.js
```

## English

`dsh-assay` is the DeepSeek Harness plugin package for Assay (符验). It connects DSH completion boundaries to the Assay engine and provides the local Assay workbench and judge-settings UI. The matching `@makemehero008/assay` CLI is installed as a pinned plugin dependency, so no global CLI install is required; per-project gating is enabled only when the project contains a valid `.assay/deepseek-harness.json`. PASS, FAILED, and UNKNOWN are preserved as distinct outcomes; missing evidence, incompatible CLI protocols and timeouts never become PASS.

Source and full test suite: <https://github.com/MakeMeHero/assay>

## 许可证

[Apache-2.0](LICENSE)
