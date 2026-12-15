---
name: assay
description: 在声称编码任务完成、提交或推送之前使用；运行 Assay 验证并报告 verdict 与 run_id。
---

# Assay 完成前验证

Assay 用冻结的 Verification Pack 独立验证任务是否真的完成。你的自述不是证据。

## 何时使用

- 你准备说“完成了 / 已修复 / 测试通过”之前；
- 你准备 `git commit` 或 `git push` 之前；
- 用户要求提供完成证据时。

## 协议

1. 定位冻结的 Pack：优先读 `.assay/claude-code.json` 的 `pack`，否则用项目根 `pack.yaml` 或 `pack.yml`。如果都不存在，说明本项目尚未完成接入，提示用户先运行 `npx -y @makemehero008/assay start --host auto --yes`。
2. 优先调用 MCP 工具 `assay_verify`，参数 `{ "pack": "<pack 路径>", "workspace": "<项目根绝对路径>" }`。
3. 如果 MCP 不可用，在项目根运行：

   ```bash
   npx -y @makemehero008/assay pack run --pack <pack> --workspace <项目根>
   ```

4. 只有 `PASS` 才能宣称完成。`FAILED`、`UNKNOWN`、工具错误（退出码 3）都必须继续修复，或如实报告“未完成，原因如下”。
5. 最终答复必须包含：`verdict`、`run_id`；失败时附缺失条件（check_id 与 expected/actual）。

## 禁止

- 禁止编造 `run_id` 或 verdict；
- 禁止用“我运行了测试”替代 Assay 证据；
- 禁止把 `UNKNOWN` 说成“通过”。