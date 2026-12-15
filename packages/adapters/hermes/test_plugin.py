"""Unit tests for the Assay × Hermes thin adapter (stdlib only).

Run with:
    python -I -m unittest packages/adapters/hermes/test_plugin.py

The plugin is imported by path; a fake Assay CLI is used so these tests do not
need a checked-out Assay build. The real host pilot is verified separately by
fixtures/p3/hermes/run-host-e2e.mjs and the Hermes CLI.
"""

from __future__ import annotations

import importlib.util
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

PLUGIN_PATH = Path(__file__).with_name("__init__.py")
FAKE_CLI = r'''
import json
import os
import sys
from pathlib import Path

args = sys.argv[1:]
if args[:2] == ["event", "record"]:
    event = json.loads(sys.stdin.read())
    log = Path(os.environ["ASSAY_FAKE_LOG"])
    with log.open("a", encoding="utf-8") as handle:
        handle.write(json.dumps({"command": "event", "kind": event.get("kind"), "event_id": event.get("event_id")}) + "\n")
    print(json.dumps({"status": "accepted", "event_id": event.get("event_id")}))
    raise SystemExit(0)

if args[:2] == ["gate", "run"]:
    log = Path(os.environ["ASSAY_FAKE_LOG"])
    with log.open("a", encoding="utf-8") as handle:
        handle.write(json.dumps({"command": "gate", "args": args}) + "\n")
    scenario = os.environ.get("ASSAY_FAKE_SCENARIO", "pass")
    if scenario == "fault":
        raise SystemExit(3)
    decision = {
        "action": "allow",
        "mode": "enforce",
        "enforced": True,
        "verdict": "PASS",
        "completion_status": "verified",
        "feedback": {"display_label": "已验证（PASS）", "summary": "全部必需条件已通过。", "missing_conditions": [], "next_action": "无"},
    }
    if scenario == "failed":
        decision = {
            "action": "deny_continue",
            "mode": "enforce",
            "enforced": True,
            "verdict": "FAILED",
            "completion_status": "needs_review",
            "feedback": {
                "display_label": "验证失败，回到原任务上下文修复（第 1/2 轮）",
                "summary": "验证未通过：1 个缺失条件。",
                "missing_conditions": [
                    {
                        "check_id": "check-maintainer-test",
                        "criterion_id": "c-maintainer-acceptance",
                        "expected": "PASS",
                        "actual": "FAIL",
                        "execution_status": "COMPLETED",
                        "reason": "test report records 1 failures and 0 errors",
                        "evidence_refs": ["ev-1"],
                    }
                ],
                "next_action": "只修复这些条件。",
            },
        }
    print(json.dumps({"run_id": "run_fake", "completion_request_id": "crq_fake", "reused": False, "verdict": decision["verdict"], "decision": decision}))
    raise SystemExit(0)

if args[:2] == ["answer", "verify"]:
    payload = json.loads(sys.stdin.read() or "{}")
    log = Path(os.environ["ASSAY_FAKE_LOG"])
    with log.open("a", encoding="utf-8") as handle:
        handle.write(json.dumps({"command": "answer", "args": args, "payload": payload}) + "\n")
    scenario = os.environ.get("ASSAY_FAKE_ANSWER_SCENARIO", "pass")
    decision = {
        "action": "allow",
        "mode": "audit",
        "enforced": False,
        "verdict": "PASS",
        "completion_status": "verified",
        "feedback": {"display_label": "已验证（PASS）", "summary": "全部必需条件已通过。", "missing_conditions": [], "next_action": "无"},
    }
    if scenario == "failed":
        decision["verdict"] = "FAILED"
        decision["completion_status"] = "failed_unverified"
        decision["feedback"] = {
            "display_label": "未通过强制验证（audit 模式，未阻断）",
            "summary": "验证未通过",
            "missing_conditions": [
                {
                    "check_id": "check-answer-references",
                    "criterion_id": "c-answer-references",
                    "expected": "PASS",
                    "actual": "FAIL",
                    "execution_status": "COMPLETED",
                    "reason": "ANSWER_REFERENCE_NOT_FOUND",
                    "evidence_refs": [],
                }
            ],
            "next_action": "修复",
        }
    print(json.dumps({"run_id": "run_answer_fake", "completion_request_id": "crq_answer_fake", "reused": False, "verdict": decision["verdict"], "decision": decision}))
    raise SystemExit(0)

print(json.dumps({"error": "unexpected fake command"}))
raise SystemExit(3)
'''


def load_plugin():
    spec = importlib.util.spec_from_file_location("assay_hermes_plugin", PLUGIN_PATH)
    module = importlib.util.module_from_spec(spec)
    assert spec.loader is not None
    spec.loader.exec_module(module)
    return module


class FakeContext:
    def __init__(self):
        self.hooks = {}

    def register_hook(self, name, callback):
        self.hooks[name] = callback


class AssayHermesPluginTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)
        self.fake_cli = self.root / "fake_assay.py"
        self.fake_cli.write_text(FAKE_CLI, encoding="utf-8")
        self.log = self.root / "calls.jsonl"
        self.config = self.root / "hermes.json"
        self.config.write_text(
            json.dumps(
                {
                    "assay_cli": str(self.fake_cli),
                    "node": sys.executable,
                    "project_root": str(self.root),
                    "task_id": "hermes-test-task",
                    "pack": "pack.yaml",
                    "workspace": ".",
                    "mode": "enforce",
                    "hermes_version": "test",
                    "timeout_seconds": 30,
                }
            ),
            encoding="utf-8",
        )
        self.env_backup = {
            key: os.environ.get(key)
            for key in ("ASSAY_HERMES_CONFIG", "ASSAY_FAKE_LOG", "ASSAY_FAKE_SCENARIO", "ASSAY_FAKE_ANSWER_SCENARIO")
        }
        os.environ["ASSAY_HERMES_CONFIG"] = str(self.config)
        os.environ["ASSAY_FAKE_LOG"] = str(self.log)
        self.plugin = load_plugin()
        self.plugin._CONFIG_CACHE.clear()

    def tearDown(self):
        for key, value in self.env_backup.items():
            if value is None:
                os.environ.pop(key, None)
            else:
                os.environ[key] = value
        self.plugin._CONFIG_CACHE.clear()
        self.temp.cleanup()

    def calls(self):
        if not self.log.exists():
            return []
        return [json.loads(line) for line in self.log.read_text(encoding="utf-8").splitlines() if line.strip()]

    def test_register_exposes_the_five_hooks(self):
        ctx = FakeContext()
        self.plugin.register(ctx)
        self.assertEqual(
            sorted(ctx.hooks),
            ["on_session_end", "on_session_start", "post_tool_call", "pre_llm_call", "pre_verify"],
        )

    def test_pre_verify_maps_failure_to_a_hermes_continue_directive(self):
        os.environ["ASSAY_FAKE_SCENARIO"] = "failed"
        result = self.plugin._on_pre_verify(
            session_id="s1",
            coding=True,
            attempt=0,
            final_response="I am done",
            changed_paths=["src/module.js"],
        )
        self.assertEqual(result["decision"], "block")
        self.assertIn("check-maintainer-test", result["reason"])
        self.assertIn("缺失条件", result["reason"])
        commands = [call["command"] for call in self.calls()]
        self.assertEqual(commands, ["event", "gate"])

    def test_pre_verify_does_not_block_on_pass_or_gate_fault(self):
        os.environ["ASSAY_FAKE_SCENARIO"] = "pass"
        self.assertIsNone(
            self.plugin._on_pre_verify(
                session_id="s2", coding=True, attempt=0, final_response="done", changed_paths=["src/module.js"]
            )
        )
        os.environ["ASSAY_FAKE_SCENARIO"] = "fault"
        self.assertIsNone(
            self.plugin._on_pre_verify(
                session_id="s3", coding=True, attempt=0, final_response="done", changed_paths=["src/module.js"]
            )
        )

    def test_pre_verify_skips_project_pack_without_changed_paths_or_config(self):
        os.environ["ASSAY_FAKE_SCENARIO"] = "failed"
        self.assertIsNone(self.plugin._on_pre_verify(session_id="s4", coding=False, changed_paths=[]))
        self.assertIsNone(self.plugin._on_pre_verify(session_id="s5", coding=True, changed_paths=[]))
        self.assertEqual([call for call in self.calls() if call["command"] == "gate"], [])
        os.environ["ASSAY_HERMES_CONFIG"] = str(self.root / "missing.json")
        self.assertIsNone(
            self.plugin._on_pre_verify(
                session_id="s6", coding=True, attempt=0, final_response="done", changed_paths=["x"]
            )
        )

    def test_pre_verify_runs_answer_verification_for_read_only_turns_with_cached_question(self):
        self.plugin._on_pre_llm_call(session_id="s10", user_message="用户列表是什么接口，参数是什么")
        os.environ["ASSAY_FAKE_ANSWER_SCENARIO"] = "pass"
        result = self.plugin._on_pre_verify(
            session_id="s10",
            coding=False,
            attempt=0,
            final_response="GET /api/users，参数 page、size",
            changed_paths=[],
        )
        self.assertIsNone(result)
        calls = self.calls()
        self.assertEqual([call["command"] for call in calls], ["answer"])
        self.assertEqual(calls[0]["payload"]["question"], "用户列表是什么接口，参数是什么")
        self.assertEqual(calls[0]["payload"]["answer"], "GET /api/users，参数 page、size")
        self.assertIn("--json", calls[0]["args"])

        os.environ["ASSAY_FAKE_ANSWER_SCENARIO"] = "failed"
        failed = self.plugin._on_pre_verify(
            session_id="s10",
            coding=False,
            attempt=0,
            final_response="GET /api/nope",
            changed_paths=[],
        )
        self.assertIsNone(failed)
        self.assertEqual([call["command"] for call in self.calls()], ["answer", "answer"])

    def test_pre_verify_accepts_question_from_hook_kwargs_without_cache(self):
        self.plugin._on_pre_verify(
            session_id="s11",
            coding=False,
            attempt=0,
            final_response="接口是 GET /api/users",
            changed_paths=[],
            question="用户列表是什么接口",
        )
        calls = self.calls()
        self.assertEqual([call["command"] for call in calls], ["answer"])
        self.assertEqual(calls[0]["payload"]["question"], "用户列表是什么接口")

    def test_tool_and_session_hooks_record_unified_events(self):
        self.plugin._on_session_start(session_id="s7", platform="cli", model="test-model")
        self.plugin._on_tool_call(
            tool_name="write_file",
            args={"path": "a.js"},
            result={"ok": True},
            status="ok",
            tool_call_id="tool-1",
            session_id="s7",
        )
        self.plugin._on_tool_call(
            tool_name="shell",
            args={"command": "false"},
            error_type="ExitError",
            error_message="exit 1",
            status="error",
            tool_call_id="tool-2",
            session_id="s7",
        )
        self.plugin._on_session_end(session_id="s7", reason="completed")
        kinds = [call["kind"] for call in self.calls()]
        self.assertEqual(kinds, ["task.started", "tool.completed", "tool.failed", "session.ended"])

    def test_event_ids_are_stable_for_the_same_completion(self):
        os.environ["ASSAY_FAKE_SCENARIO"] = "pass"
        args = dict(
            session_id="s8", coding=True, attempt=0, final_response="same", changed_paths=["src/a.js"]
        )
        self.plugin._on_pre_verify(**args)
        self.plugin._on_pre_verify(**args)
        events = [call for call in self.calls() if call["command"] == "event"]
        self.assertEqual(len(events), 2)
        self.assertEqual(events[0]["event_id"], events[1]["event_id"])

    def test_assay_command_runner_is_supported(self):
        os.environ["ASSAY_FAKE_SCENARIO"] = "pass"
        config = json.loads(self.config.read_text(encoding="utf-8"))
        config.pop("assay_cli", None)
        config.pop("node", None)
        config["assay_command"] = [sys.executable, str(self.fake_cli)]
        self.config.write_text(json.dumps(config), encoding="utf-8")
        self.plugin._CONFIG_CACHE.clear()
        self.assertIsNone(
            self.plugin._on_pre_verify(
                session_id="s9", coding=True, attempt=0, final_response="done", changed_paths=["src/a.js"]
            )
        )
        self.assertEqual([call["command"] for call in self.calls()], ["event", "gate"])


if __name__ == "__main__":
    unittest.main()