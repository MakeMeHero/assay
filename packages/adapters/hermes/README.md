# Assay × Hermes

Hermes 的 Assay 薄适配器：把 Hermes 生命周期 Hook 映射为 Assay 统一事件，并调用 Assay CLI 做验证。验证判定全部留在 Assay，本插件不复制任何验证逻辑。

**已验证版本**：Hermes `2026.9.24`（源码安装的实际版本显示为 `vunknown (2026.9.24)`，以 release date 冻结）。能力与证据见 `doc/P3_能力核实.md` 与 `fixtures/p3/hermes/host-e2e-report.json`。

## 文件

| 文件 | 作用 |
|---|---|
| `plugin.yaml` | Hermes 插件清单，声明四个 Hook |
| `__init__.py` | `register(ctx)`、事件映射、`pre_verify` → Assay Gate |
| `host_driver.py` | P3 跨宿主一致性检查用驱动：直接调用插件的 Gate 路径并输出 JSON |
| `test_plugin.py` | 不依赖 Hermes 安装的 Python 单元测试（fake Assay CLI） |
| `test_contract.py` | P3 适配器契约测试（12 项，逐项断言，不跳过） |

## Hook 映射

| Hermes Hook | Assay 事件 | 说明 |
|---|---|---|
| `on_session_start` | `task.started` | 记录平台与模型 |
| `pre_llm_call` | 无 | 缓存本轮用户问题，供 `pre_verify` 做回复验证 |
| `post_tool_call` | `tool.completed` / `tool.failed` | 记录工具名、调用 ID、输入/输出摘要 |
| `pre_verify` | `agent.completion_requested` + Gate | 有 `final_response` 与用户问题时调用 `assay answer verify`；`changed_paths` 非空时再跑项目 Pack，`deny_continue` 映射为 `{"decision":"block","reason":...}` |
| `on_session_end` | `session.ended` | 记录原因 |

`agent_loop_stopped` 是 observer-only（返回值被忽略），**不用于**阻断结束。

## 能力边界（重要）

- Hermes 宿主自身只在有文件改动的回合调用 `pre_verify`；插件在 `pre_verify` 中不再因 `coding` 标志跳过，但纯只读问答/聊天回合宿主不会触发 `pre_verify`，需要走 L1 的 skill + MCP `assay_answer_verify` 主动验证路径。
- 回复验证（`assay answer verify`）为 audit 模式：只落库并记录日志，不阻断结束；项目 Pack 的 `deny_continue` 才会映射为继续指令。
- Hermes 对连续 `continue` 指令有 `agent.max_verify_nudges` 上限（默认 3）；Assay 自己的 2 轮修复预算仍然生效。真实实测中第一次 FAILED 返回 `deny_continue`，相同失败第二次出现时 Assay 升级为 `request_review`，不会无限循环。
- `deny_continue` 会让同一 Hermes 会话继续，缺失条件作为合成用户消息回灌；这是同上下文继续，不是新会话。
- `PASS` 与 `request_review` 不阻断：PASS 直接结束；`request_review` 结束但插件日志标注“未验证”。Hermes 的 `pre_verify` 没有非阻断的用户可见消息通道，L1 的“未验证”以插件日志与 Assay 报告为准。
- 无配置、无 Gate、Gate 故障、版本越界时一律 fail-open 并记录“未强制/未验证”，绝不产 PASS。

## 安装到 Hermes

```bash
# 把本目录复制到 Hermes 的插件目录（只复制运行时需要的两个文件即可）
mkdir -p "$HERMES_HOME/plugins/assay"
cp packages/adapters/hermes/__init__.py packages/adapters/hermes/plugin.yaml "$HERMES_HOME/plugins/assay/"

# 校验与启用
hermes plugins validate "$HERMES_HOME/plugins/assay"
hermes plugins doctor "$HERMES_HOME/plugins/assay"
hermes plugins enable assay
```

Hermes 读取 `ANTHROPIC_BASE_URL` / `ANTHROPIC_API_KEY` 的方式由宿主管家决定。若使用非官方 provider（如本地 Anthropic 兼容代理），先在 Hermes 侧确认一次真实模型请求成功，再接入门禁。

## 配置

插件按以下顺序读取配置：

1. `ASSAY_HERMES_CONFIG` 指向的 JSON 文件；
2. 当前目录的 `.assay/hermes.json`。

```json
{
  "assay_cli": "D:/Study/Assay/packages/cli/dist/index.js",
  "node": "node",
  "project_root": "D:/work/my-project",
  "task_id": "my-task",
  "pack": "packs/acceptance.yaml",
  "workspace": ".",
  "mode": "enforce",
  "repo_id": "default",
  "timeout_seconds": 120,
  "hermes_version": "2026.9.24",
  "hermes_version_range": { "min": "2026.9.24", "max_exclusive": "2027.0.0" }
}
```

- `mode: enforce` 需要 `qualified` + `enforce_eligible` Pack；否则 Gate 自动降级为 audit。
- `pack` / `workspace` 相对或绝对路径均可；相对路径以 `project_root` 为基准（CLI 的 cwd）。
- `hermes_version_range` 可选；配置后版本无法解析或越界时插件拒绝运行 Gate，只记录“版本超出声明范围（未验证）”。
- **Hermes 的插件宿主是 gateway 的长期子进程**，环境变量在 gateway 启动时固定。修改 `ASSAY_HERMES_CONFIG` 后必须重启 gateway（`hermes gateway stop` 后重新发起会话），否则旧配置仍生效。

## 测试

```bash
python -I packages/adapters/hermes/test_plugin.py     # 6 项单元测试
python -I packages/adapters/hermes/test_contract.py   # 12 项 P3 契约测试
python -I packages/adapters/hermes/host_driver.py <completion_request_id>
node fixtures/p3/hermes/run-host-e2e.mjs              # 真实模型 + 真实宿主
```

`run-host-e2e.mjs` 需要 Hermes 已安装且 `assay` 插件已启用；默认使用 `HERMES_HOME` 或 `HERMES_BIN` 定位宿主，报告写入 `fixtures/p3/hermes/host-e2e-report.json`。该脚本会重启 gateway 以刷新插件环境，并在稳定的 `fixtures/p3/hermes/.work` 目录中运行。