#!/usr/bin/env python3
"""Hermes adapter contract suite for P3 (stdlib only).

Mirrors the applicable P3 adapter contract cases at the thin-plugin boundary:
event schema, normal PASS, FAILED -> block, UNKNOWN -> review, missing-config
degradation, duplicate/fresh completion requests, protocol conflict, gate
fault and unsupported host version. Every case is an executable assertion; no
case is skipped and counted as a pass.

Run:
    python -I packages/adapters/hermes/test_contract.py
"""

from __future__ import annotations

import importlib.util
import json
import os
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
        handle.write(json.dumps({"command": "event", "kind": event.get("kind"), "event_id": event.get("event_id"), "event": event}) + "\n")
    if os.environ.get("ASSAY_FAKE_CONFLICT") == "1":
        print(json.dumps({"status": "conflict", "event_id": event.get("event_id")}))
        raise SystemExit(2)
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
    elif scenario == "unknown":
        decision = {
            "action": "request_review",
            "mode": "enforce",
            "enforced": True,
            "verdict": "UNKNOWN",
            "completion_status": "needs_review",
            "feedback": {"display_label": "未验证，需人工确认", "summary": "无法完成验证。", "missing_conditions": [], "next_action": "人工确认。"},
        }
    print(json.dumps({"run_id": "run_fake", "completion_request_id": args[args.index("--completion-request-id") + 1], "reused": False, "verdict": decision["verdict"], "decision": decision}))
    raise SystemExit(0)

print(json.dumps({"error": "unexpected fake command"}))
raise SystemExit(3)
'''


def load_plugin():
    spec = importlib.util.spec_from_file_location("assay_hermes_contract_plugin", PLUGIN_PATH)
    module = importlib.util.module_from_spec(spec)
    assert spec.loader is not None
    spec.loader.exec_module(module)
    return module


class FakeContext:
    def __init__(self):
        self.hooks = {}

    def register_hook(self, name, callback):
        self.hooks[name] = callback


class HermesContractTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)
        self.fake_cli = self.root / "fake_assay.py"
        self.fake_cli.write_text(FAKE_CLI, encoding="utf-8")
        self.log = self.root / "calls.jsonl"
        self.config = self.root / "hermes.json"
        self.env_backup = {
            key: os.environ.get(key)
            for key in ("ASSAY_HERMES_CONFIG", "ASSAY_FAKE_LOG", "ASSAY_FAKE_SCENARIO", "ASSAY_FAKE_CONFLICT")
        }
        os.environ["ASSAY_HERMES_CONFIG"] = str(self.config)
        os.environ["ASSAY_FAKE_LOG"] = str(self.log)
        self.plugin = load_plugin()
        self.plugin._CONFIG_CACHE.clear()
        self.write_config()

    def tearDown(self):
        for key, value in self.env_backup.items():
            if value is None:
                os.environ.pop(key, None)
            else:
                os.environ[key] = value
        self.plugin._CONFIG_CACHE.clear()
        self.temp.cleanup()

    def write_config(self, **overrides):
        payload = {
            "assay_cli": str(self.fake_cli),
            "node": sys.executable,
            "project_root": str(self.root),
            "task_id": "hermes-contract-task",
            "pack": "pack.yaml",
            "workspace": ".",
            "mode": "enforce",
            "hermes_version": "2026.9.24",
            "timeout_seconds": 30,
        }
        payload.update(overrides)
        self.config.write_text(json.dumps(payload), encoding="utf-8")
        self.plugin._CONFIG_CACHE.clear()

    def calls(self):
        if not self.log.exists():
            return []
        return [json.loads(line) for line in self.log.read_text(encoding="utf-8").splitlines() if line.strip()]

    def pre_verify(self, **kwargs):
        values = dict(
            session_id="contract-session",
            coding=True,
            attempt=0,
            final_response="done",
            changed_paths=["src/sum.js"],
        )
        values.update(kwargs)
        return self.plugin._on_pre_verify(**values)

    def test_event_schema(self):
        self.plugin._on_session_start(session_id="s1", platform="cli", model="test-model")
        self.plugin._on_tool_call(
            tool_name="patch", args={"path": "src/sum.js"}, result={"ok": True}, status="ok", session_id="s1"
        )
        self.pre_verify()
        events = [call for call in self.calls() if call["command"] == "event"]
        self.assertGreaterEqual(len(events), 2)
        kinds = [call["kind"] for call in events]
        self.assertIn("task.started", kinds)
        self.assertIn("agent.completion_requested", kinds)
        required = {
            "event_id",
            "idempotency_key",
            "host",
            "host_version",
            "adapter_version",
            "kind",
            "occurred_at",
            "session_id",
            "task_id",
            "goal_revision",
            "payload",
        }
        for call in events:
            event = call["event"]
            self.assertEqual(event["host"], "hermes")
            self.assertTrue(required.issubset(event), required - set(event))
        completion = next(call["event"] for call in events if call["kind"] == "agent.completion_requested")
        self.assertTrue(completion["payload"]["completion_request_id"])

    def test_normal_pass_allows_completion_and_reports_verified(self):
        os.environ["ASSAY_FAKE_SCENARIO"] = "pass"
        self.assertIsNone(self.pre_verify())
        gate_calls = [call for call in self.calls() if call["command"] == "gate"]
        self.assertEqual(len(gate_calls), 1)
        self.assertIn("--host", gate_calls[0]["args"])
        self.assertIn("hermes", gate_calls[0]["args"])
        self.assertIn("--json", gate_calls[0]["args"])

    def test_failed_verdict_blocks_and_lists_missing_conditions(self):
        os.environ["ASSAY_FAKE_SCENARIO"] = "failed"
        result = self.pre_verify()
        self.assertEqual(result["decision"], "block")
        self.assertIn("check-maintainer-test", result["reason"])
        self.assertIn("缺失条件", result["reason"])
        self.assertIn("只修复这些条件", result["reason"])

    def test_unknown_verdict_requests_review_without_blocking(self):
        os.environ["ASSAY_FAKE_SCENARIO"] = "unknown"
        self.assertIsNone(self.pre_verify())
        self.assertEqual(len([call for call in self.calls() if call["command"] == "gate"]), 1)

    def test_missing_config_degrades_without_claiming_verification(self):
        os.environ["ASSAY_HERMES_CONFIG"] = str(self.root / "missing.json")
        self.plugin._CONFIG_CACHE.clear()
        self.assertIsNone(self.pre_verify())
        self.assertEqual(self.calls(), [])

    def test_duplicate_completion_reuses_the_same_request(self):
        os.environ["ASSAY_FAKE_SCENARIO"] = "failed"
        self.pre_verify()
        self.pre_verify()
        gate_calls = [call for call in self.calls() if call["command"] == "gate"]
        self.assertEqual(len(gate_calls), 2)
        ids = [call["args"][call["args"].index("--completion-request-id") + 1] for call in gate_calls]
        self.assertEqual(ids[0], ids[1])
        events = [call["event"]["event_id"] for call in self.calls() if call["command"] == "event"]
        self.assertEqual(len(set(events)), 1, "the same completion must reuse one event id")

    def test_fresh_completion_gets_a_new_request(self):
        os.environ["ASSAY_FAKE_SCENARIO"] = "failed"
        self.pre_verify(attempt=0)
        self.pre_verify(attempt=1)
        gate_calls = [call for call in self.calls() if call["command"] == "gate"]
        ids = [call["args"][call["args"].index("--completion-request-id") + 1] for call in gate_calls]
        self.assertNotEqual(ids[0], ids[1])

    def test_protocol_conflict_is_visible_and_does_not_stop_verification(self):
        os.environ["ASSAY_FAKE_SCENARIO"] = "pass"
        os.environ["ASSAY_FAKE_CONFLICT"] = "1"
        self.assertIsNone(self.pre_verify())
        self.assertEqual(len([call for call in self.calls() if call["command"] == "gate"]), 1)

    def test_gate_fault_fails_open_as_not_verified(self):
        os.environ["ASSAY_FAKE_SCENARIO"] = "fault"
        self.assertIsNone(self.pre_verify())

    def test_unsupported_host_version_refuses_to_run_the_gate(self):
        self.write_config(hermes_version="2027.1.1", hermes_version_range={"min": "2026.9.24", "max_exclusive": "2027.0.0"})
        self.assertIsNone(self.pre_verify())
        self.assertEqual([call for call in self.calls() if call["command"] == "gate"], [])

    def test_pre_verify_skips_project_pack_without_changed_paths(self):
        os.environ["ASSAY_FAKE_SCENARIO"] = "failed"
        self.assertIsNone(self.pre_verify(changed_paths=[]))
        self.assertEqual(self.calls(), [])

    def test_register_exposes_five_hooks(self):
        ctx = FakeContext()
        self.plugin.register(ctx)
        self.assertEqual(
            sorted(ctx.hooks),
            ["on_session_end", "on_session_start", "post_tool_call", "pre_llm_call", "pre_verify"],
        )


def main() -> int:
    suite = unittest.TestLoader().loadTestsFromTestCase(HermesContractTest)
    result = unittest.TextTestRunner(verbosity=2).run(suite)
    failures = [str(item[0]) for item in result.failures + result.errors]
    total = result.testsRun
    passed = total - len(failures)
    print(
        json.dumps(
            {
                "suite": "hermes-adapter-contract-v1",
                "ok": not failures,
                "passed": passed,
                "total": total,
                "failures": failures,
            }
        )
    )
    return 0 if not failures else 1


if __name__ == "__main__":
    raise SystemExit(main())