#!/usr/bin/env python3
"""Drive the Assay × Hermes plugin's real gate path for P3 checks.

Usage:
    python -I host_driver.py <completion_request_id>

Reads ``ASSAY_HERMES_CONFIG`` (same config as the plugin) and prints the Assay
gate JSON (run_id, verdict, decision, workspace_fingerprint). This exercises the
plugin's actual ``_gate`` path, i.e. the same CLI invocation the ``pre_verify``
hook uses. It does not implement verification logic itself.
"""

from __future__ import annotations

import importlib.util
import json
import sys
from pathlib import Path


def main() -> int:
    if len(sys.argv) < 2:
        print(json.dumps({"error": "usage: host_driver.py <completion_request_id>"}))
        return 2
    plugin_path = Path(__file__).with_name("__init__.py")
    spec = importlib.util.spec_from_file_location("assay_hermes_plugin", plugin_path)
    if spec is None or spec.loader is None:
        print(json.dumps({"error": "cannot load plugin"}))
        return 3
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    config = module._load_config()
    if config is None:
        print(json.dumps({"error": "ASSAY_HERMES_CONFIG not found or invalid"}))
        return 3
    data = module._gate(config, sys.argv[1])
    if data is None:
        print(json.dumps({"error": "gate failed or produced no JSON"}))
        return 3
    print(json.dumps(data, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())