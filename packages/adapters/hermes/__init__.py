"""Assay × Hermes thin adapter.

Maps Hermes lifecycle hooks to Assay's unified event model and calls the Assay
CLI for verification. It never implements verification logic itself.

Configuration (first match wins):
  * ``ASSAY_HERMES_CONFIG`` -> path to a JSON file
  * ``<cwd>/.assay/hermes.json``

JSON shape::

    {
      "assay_cli": "D:/Study/Assay/packages/cli/dist/index.js",
      "node": "node",
      "project_root": "D:/work/my-project",
      "task_id": "my-task",
      "pack": "packs/acceptance.yaml",
      "workspace": ".",
      "mode": "audit",
      "repo_id": "default",
      "timeout_seconds": 120,
      "hermes_version": "2.x"
    }

L1: if no config is present, the plugin does nothing. It never claims a
completion was verified when no gate ran. Read-only turns rely on the L1
skill/MCP answer verification path because Hermes only invokes ``pre_verify``
after file edits.

L2: Hermes ``pre_verify`` fires once per turn after code edits, just before the
agent finishes. The plugin always runs answer verification when the last user
question and final response are available, and additionally runs the project
Pack gate when ``changed_paths`` is non-empty. A ``deny_continue`` decision from
the project gate is mapped to Hermes' Claude-Code-compatible stop shape, which
keeps the agent going in the same session with the missing conditions. Hermes
bounds this with ``agent.max_verify_nudges`` (default 3); Assay's own
remediation budget still applies.
"""

from __future__ import annotations

import hashlib
import json
import logging
import os
import re
import subprocess
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

logger = logging.getLogger("assay.hermes")

ADAPTER_VERSION = '0.1.0'
HOST = "hermes"

_CONFIG_CACHE: Dict[str, Tuple[float, Dict[str, Any]]] = {}
_LAST_USER_MESSAGE: Dict[str, str] = {}


def _now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def _canonical(value: Any) -> str:
    return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False)


def _digest(value: Any) -> str:
    return "sha256:" + hashlib.sha256(_canonical(value).encode("utf-8")).hexdigest()


def _short_hash(value: Any) -> str:
    return hashlib.sha256(_canonical(value).encode("utf-8")).hexdigest()


def _config_path() -> Optional[Path]:
    explicit = os.environ.get("ASSAY_HERMES_CONFIG", "").strip()
    if explicit:
        return Path(explicit)
    candidate = Path.cwd() / ".assay" / "hermes.json"
    if candidate.exists():
        return candidate
    return None


def _load_config() -> Optional[Dict[str, Any]]:
    path = _config_path()
    if path is None or not path.exists():
        return None
    try:
        mtime = path.stat().st_mtime
        cached = _CONFIG_CACHE.get(str(path))
        if cached and cached[0] == mtime:
            return cached[1]
        data = json.loads(path.read_text(encoding="utf-8"))
        if not isinstance(data, dict):
            raise ValueError("config must be a JSON object")
        project_root = str(data.get("project_root") or Path.cwd())
        raw_command = data.get("assay_command")
        assay_command = None
        if raw_command is not None:
            if not isinstance(raw_command, list) or not raw_command or not all(isinstance(part, str) and part for part in raw_command):
                raise ValueError("assay_command must be a non-empty list of strings")
            assay_command = list(raw_command)
        config = {
            "assay_cli": str(data.get("assay_cli") or ""),
            "assay_command": assay_command,
            "node": str(data.get("node") or "node"),
            "project_root": project_root,
            "task_id": str(data.get("task_id") or "hermes-task"),
            "pack": str(data.get("pack") or "pack.yaml"),
            "workspace": str(data.get("workspace") or "."),
            "mode": str(data.get("mode") or "audit"),
            "repo_id": str(data.get("repo_id") or "default"),
            "timeout_seconds": int(data.get("timeout_seconds") or 120),
            "hermes_version": str(data.get("hermes_version") or "unknown"),
            "hermes_version_range": None,
        }
        version_range = data.get("hermes_version_range")
        if version_range is not None:
            if not isinstance(version_range, dict):
                raise ValueError("hermes_version_range must be an object")
            minimum = version_range.get("min")
            maximum = version_range.get("max_exclusive")
            if not isinstance(minimum, str) or not isinstance(maximum, str):
                raise ValueError("hermes_version_range requires string min and max_exclusive")
            config["hermes_version_range"] = {"min": minimum, "max_exclusive": maximum}
        if not config["assay_cli"] and not config["assay_command"]:
            raise ValueError("assay_cli or assay_command is required")
        if config["mode"] not in ("audit", "enforce"):
            raise ValueError("mode must be audit or enforce")
        _CONFIG_CACHE[str(path)] = (mtime, config)
        return config
    except Exception as exc:  # noqa: BLE001 - a broken plugin must not crash the host
        logger.warning("Assay: cannot load %s: %s", path, exc)
        return None


def _version_tuple(value: str) -> Optional[Tuple[int, ...]]:
    match = re.search(r"\b(\d+(?:\.\d+)*)\b", value)
    if not match:
        return None
    return tuple(int(part) for part in match.group(1).split("."))


def _version_supported(version: str, version_range: Dict[str, str]) -> bool:
    current = _version_tuple(version)
    minimum = _version_tuple(version_range["min"])
    maximum = _version_tuple(version_range["max_exclusive"])
    if current is None or minimum is None or maximum is None:
        return False
    width = max(len(current), len(minimum), len(maximum))
    pad = lambda parts: parts + (0,) * (width - len(parts))  # noqa: E731
    return pad(minimum) <= pad(current) < pad(maximum)


def _run_assay(config: Dict[str, Any], args: List[str], input_text: Optional[str] = None) -> Tuple[int, str, str]:
    prefix = config.get("assay_command") or [config["node"], config["assay_cli"]]
    command = [*prefix, *args]
    result = subprocess.run(
        command,
        cwd=config["project_root"],
        input=input_text,
        text=True,
        capture_output=True,
        timeout=config["timeout_seconds"],
        encoding="utf-8",
        errors="replace",
        check=False,
    )
    return result.returncode, result.stdout or "", result.stderr or ""


def _record_event(
    config: Dict[str, Any],
    kind: str,
    payload: Dict[str, Any],
    session_id: str,
    completion_request_id: Optional[str] = None,
) -> None:
    material = {"host": HOST, "session_id": session_id, "kind": kind, "payload": payload}
    event_id = "evt_hermes_" + _short_hash(material)
    if completion_request_id is None:
        idempotency_key = event_id
    else:
        idempotency_key = _digest(
            {
                "task_id": config["task_id"],
                "goal_revision": 1,
                "completion_request_id": completion_request_id,
            }
        )
    event = {
        "event_id": event_id,
        "idempotency_key": idempotency_key,
        "host": HOST,
        "host_version": config["hermes_version"],
        "adapter_version": ADAPTER_VERSION,
        "kind": kind,
        "occurred_at": _now(),
        "session_id": session_id,
        "task_id": config["task_id"],
        "goal_revision": 1,
        "payload": payload,
    }
    try:
        code, stdout, stderr = _run_assay(config, ["event", "record"], json.dumps(event))
        if code == 2:
            logger.warning(
                "Assay: protocol event conflict for %s; the stored event is kept (未验证)",
                event_id,
            )
        elif code not in (0, 2):
            logger.warning("Assay: event record failed (%s): %s", code, (stderr or stdout).strip()[:500])
    except Exception as exc:  # noqa: BLE001 - event collection must not break the turn
        logger.warning("Assay: event record error: %s", exc)


def _format_feedback(decision: Dict[str, Any]) -> str:
    feedback = decision.get("feedback") or {}
    lines = [f"Assay 完成门禁：{feedback.get('display_label', '')}".strip(), str(feedback.get("summary") or "")]
    missing = feedback.get("missing_conditions") or []
    if missing:
        lines.append("缺失条件：")
        for condition in missing[:10]:
            evidence = ""
            refs = condition.get("evidence_refs") or []
            if refs:
                evidence = f"；证据 {', '.join(str(ref) for ref in refs[:5])}"
            lines.append(
                f"- {condition.get('check_id')}：期望 {condition.get('expected')}，"
                f"实际 {condition.get('actual')}/{condition.get('execution_status')}；"
                f"{str(condition.get('reason') or '')[:500]}{evidence}"
            )
    lines.append(f"下一步：{feedback.get('next_action') or ''}")
    return "\n".join(line for line in lines if line).strip()[:6000]


def _gate(config: Dict[str, Any], completion_request_id: str) -> Optional[Dict[str, Any]]:
    version_range = config.get("hermes_version_range")
    if version_range is not None and not _version_supported(config["hermes_version"], version_range):
        logger.warning(
            "Assay: Hermes 版本 %s 超出声明范围 >=%s <%s，适配器拒绝加载（未验证）",
            config["hermes_version"],
            version_range["min"],
            version_range["max_exclusive"],
        )
        return None
    args = [
        "gate",
        "run",
        "--pack",
        config["pack"],
        "--workspace",
        config["workspace"],
        "--mode",
        config["mode"],
        "--host",
        HOST,
        "--completion-request-id",
        completion_request_id,
        "--repo",
        config["repo_id"],
        "--json",
    ]
    try:
        code, stdout, stderr = _run_assay(config, args)
    except Exception as exc:  # noqa: BLE001 - fail open, never claim verification
        logger.warning("Assay: gate invocation failed, 未强制/未验证: %s", exc)
        return None
    lines = [line for line in stdout.splitlines() if line.strip()]
    if not lines:
        logger.warning("Assay: gate produced no JSON (exit %s): %s", code, (stderr or stdout).strip()[:500])
        return None
    try:
        data = json.loads(lines[-1])
    except json.JSONDecodeError as exc:
        logger.warning("Assay: cannot parse gate JSON, 未强制/未验证: %s", exc)
        return None
    if code == 3:
        logger.warning("Assay: gate tool error (exit 3), 未强制/未验证")
    return data if isinstance(data, dict) else None


def _on_session_start(session_id: str = "", platform: str = "", model: str = "", **kwargs: Any) -> None:
    config = _load_config()
    if config is None:
        return
    _record_event(config, "task.started", {"platform": platform, "model": model}, session_id or "unknown")


def _on_tool_call(
    tool_name: str = "",
    args: Any = None,
    result: Any = None,
    status: str = "",
    error_type: str = "",
    error_message: str = "",
    tool_call_id: str = "",
    session_id: str = "",
    **kwargs: Any,
) -> None:
    config = _load_config()
    if config is None:
        return
    failed = str(status).strip().lower() in {"error", "failed", "failure"} or bool(error_type)
    if failed:
        payload = {
            "tool_name": tool_name,
            "tool_use_id": tool_call_id,
            "input_digest": _digest(args),
            "error_digest": _digest({"error_type": error_type, "error_message": error_message}),
        }
        _record_event(config, "tool.failed", payload, session_id or "unknown")
    else:
        payload = {
            "tool_name": tool_name,
            "tool_use_id": tool_call_id,
            "input_digest": _digest(args),
            "output_digest": _digest(result),
        }
        _record_event(config, "tool.completed", payload, session_id or "unknown")


def _answer_gate(
    config: Dict[str, Any],
    question: str,
    answer: str,
    session_id: str,
    attempt: int,
) -> Optional[Dict[str, Any]]:
    if not question.strip() or not answer.strip():
        return None
    payload = {"question": question, "answer": answer}
    try:
        code, stdout, stderr = _run_assay(
            config,
            ["answer", "verify", "--workspace", config["workspace"], "--json"],
            input_text=json.dumps(payload),
        )
    except Exception as exc:  # noqa: BLE001 - fail open, never claim verification
        logger.warning("Assay: answer verification invocation failed, 未验证: %s", exc)
        return None
    lines = [line for line in stdout.splitlines() if line.strip()]
    if not lines:
        logger.warning(
            "Assay: answer verification produced no JSON (session=%s attempt=%s exit=%s): %s",
            session_id,
            attempt,
            code,
            (stderr or stdout).strip()[:500],
        )
        return None
    try:
        data = json.loads(lines[-1])
    except json.JSONDecodeError as exc:
        logger.warning("Assay: cannot parse answer verification JSON, 未验证: %s", exc)
        return None
    if not isinstance(data, dict):
        return None
    if data.get("status") == "JUDGE_REQUIRED":
        logger.info(
            "Assay: answer verification needs a fresh-conversation host judge (completion %s); not auto-judged",
            data.get("completion_request_id"),
        )
        return data
    if data.get("verdict") == "PASS":
        logger.info("Assay: answer verified (run %s)", data.get("run_id"))
    else:
        logger.warning(
            "Assay: answer verification %s (run %s); this reply is not verified",
            data.get("verdict"),
            data.get("run_id"),
        )
    return data


def _on_pre_llm_call(session_id: str = "", user_message: str = "", **kwargs: Any) -> None:
    if session_id and isinstance(user_message, str) and user_message.strip():
        _LAST_USER_MESSAGE[session_id] = user_message


def _on_session_end(session_id: str = "", reason: str = "", **kwargs: Any) -> None:
    config = _load_config()
    if config is None:
        return
    _record_event(config, "session.ended", {"reason": reason or "completed"}, session_id or "unknown")


def _on_pre_verify(
    session_id: str = "",
    platform: str = "",
    model: str = "",
    coding: bool = False,
    attempt: int = 0,
    final_response: str = "",
    changed_paths: Optional[List[str]] = None,
    question: str = "",
    user_message: str = "",
    **kwargs: Any,
) -> Optional[Dict[str, str]]:
    config = _load_config()
    if config is None:
        return None
    paths = sorted(str(path) for path in (changed_paths or []))
    last_question = question or user_message or _LAST_USER_MESSAGE.get(session_id, "")
    if final_response and last_question:
        _answer_gate(config, last_question, final_response, session_id, attempt)
    if not paths:
        logger.debug(
            "Assay: pre_verify project Pack skipped (coding=%s, changed_paths=0); answer verification handled separately",
            coding,
        )
        return None

    completion_request_id = "hermes_" + _short_hash(
        {
            "session_id": session_id,
            "attempt": attempt,
            "changed_paths": paths,
            "final_response": final_response,
        }
    )[:32]
    payload = {
        "completion_request_id": completion_request_id,
        "attempt": attempt,
        "changed_paths": paths,
        "final_response_digest": _digest(final_response),
    }
    _record_event(config, "agent.completion_requested", payload, session_id or "unknown", completion_request_id)

    data = _gate(config, completion_request_id)
    if data is None:
        return None
    decision = data.get("decision") or {}
    action = decision.get("action")
    label = (decision.get("feedback") or {}).get("display_label") or ""
    if action == "deny_continue":
        reason = _format_feedback(decision)
        logger.info("Assay: %s -> Hermes continue directive", label)
        return {"decision": "block", "reason": reason}
    if action == "request_review":
        logger.warning("Assay: %s; the turn will finish but the completion is not verified", label)
        return None
    if action == "allow":
        if decision.get("completion_status") == "verified":
            logger.info("Assay: %s", label or "已验证（PASS）")
        else:
            logger.warning("Assay: %s; this completion is not verified", label or "未强制/未验证")
        return None
    logger.warning("Assay: unexpected gate action %r; 未强制/未验证", action)
    return None


def register(ctx: Any) -> None:
    """Register Assay hooks with Hermes. Called by the Hermes plugin loader."""
    ctx.register_hook("on_session_start", _on_session_start)
    ctx.register_hook("pre_llm_call", _on_pre_llm_call)
    ctx.register_hook("post_tool_call", _on_tool_call)
    ctx.register_hook("pre_verify", _on_pre_verify)
    ctx.register_hook("on_session_end", _on_session_end)
    logger.info("Assay: Hermes adapter registered (%s)", ADAPTER_VERSION)