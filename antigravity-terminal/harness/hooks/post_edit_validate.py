#!/usr/bin/env python3
# Adapted from ESJavadex/claude-homeassistant-plugins (MIT License) by Javier Santos (@ESJavadex)
"""
Antigravity PostToolUse hook: validate edited Home Assistant YAML and Lovelace files.

Reads Antigravity's PostToolUse JSON payload from stdin.
- If the tool call failed (`.error` set), the file is non-HA / missing / secrets.yaml,
  or validation finds no actionable issues, prints `{}` (zero token overhead).
- If YAML/JSON is broken or has HA errors/warnings/upcoming changes, returns
  `{"overwriteResult": "..."}` with a compact, credential-redacted report so
  Antigravity can repair the file in the same turn without extra tool calls.
- Pure `info` (old-but-working style) findings are ignored to avoid noisy edits.
- Always fails open (`{}`) on unexpected errors or missing PyYAML.
"""

from __future__ import annotations

import json
import os
import sys
from pathlib import Path
from typing import List

MAX_MESSAGES = 12


def find_validators_dir() -> Path | None:
    candidates = []
    env_dir = os.environ.get("HA_VALIDATORS_DIR", "").strip()
    if env_dir:
        candidates.append(Path(env_dir))
    candidates.extend([
        Path("/root/.gemini/config/scripts"),
        Path("/opt/ha-agy-harness/scripts"),
        Path(__file__).resolve().parent.parent / "scripts",
    ])
    for cand in candidates:
        if (cand / "ha_yaml.py").is_file() and (cand / "validate_yaml.py").is_file():
            return cand
    return None


def is_dashboard_path(path: Path, keys) -> bool:
    name = path.name.lower()
    if keys and "views" in keys:
        return True
    return name.startswith(("ui-lovelace", "lovelace")) or any(
        part.lower() in ("dashboards", "lovelace") for part in path.parent.parts[-2:]
    )


def is_storage_dashboard(path: Path) -> bool:
    name = path.name.lower()
    if name in ("lovelace_dashboards", "lovelace_resources"):
        return False
    return (
        path.parent.name == ".storage"
        and (name == "lovelace" or name.startswith("lovelace."))
    )


def format_finding(f: dict) -> str:
    where = f"Line {f['line']}: " if f.get("line") else ""
    at = f"{f['path']}: " if f.get("path") else ""
    since = f" [HA {f['since']}]" if f.get("since") else ""
    return f"{where}{at}{f['message']}{since}"


def format_lovelace_finding(item) -> str:
    if isinstance(item, dict):
        where = item.get("where") or item.get("path") or ""
        line = f"Line {item['line']}: " if item.get("line") else ""
        msg = item.get("message", str(item))
        since = f" [HA {item['since']}]" if item.get("since") else ""
        prefix = f"{where}: " if where else ""
        return f"{line}{prefix}{msg}{since}"
    return str(item)


def main() -> int:
    validators_dir = find_validators_dir()
    if validators_dir is None:
        print("{}")
        return 0

    sys.path.insert(0, str(validators_dir))
    try:
        from ha_yaml import ensure_yaml, redact, require_yaml  # noqa: E402
    except Exception:
        print("{}")
        return 0

    # Must run before reading stdin so a re-exec with system Python preserves stdin.
    ensure_yaml()

    try:
        event = json.load(sys.stdin)
    except Exception:
        print("{}")
        return 0

    # Don't override tool errors.
    if event.get("error"):
        print("{}")
        return 0

    tool_args = (event.get("toolCall") or {}).get("args") or {}
    file_path = (
        tool_args.get("Path")
        or tool_args.get("TargetFile")
        or tool_args.get("path")
        or tool_args.get("file_path")
        or ""
    )
    if not file_path:
        print("{}")
        return 0

    path = Path(str(file_path))
    if not path.is_absolute():
        cwd = event.get("cwd") or os.getcwd()
        path = Path(cwd) / path

    if not path.is_file():
        print("{}")
        return 0

    # Never parse or quote secrets.yaml.
    if path.name.lower() == "secrets.yaml":
        print("{}")
        return 0

    is_yaml = path.name.lower().endswith((".yaml", ".yml"))
    is_storage_dash = is_storage_dashboard(path)
    if not is_yaml and not is_storage_dash:
        print("{}")
        return 0

    if is_yaml and require_yaml():
        # Fail open silently if no Python interpreter has PyYAML.
        print("{}")
        return 0

    broken: List[str] = []
    errors: List[str] = []
    warnings: List[str] = []
    upcoming: List[str] = []
    ha_version = None
    note = None

    if is_yaml:
        from validate_yaml import HAYamlValidator  # noqa: E402

        result = HAYamlValidator(ha_rules=None).validate_file(str(path))
        ha_version = result.get("ha_version")
        note = result.get("note")
        if result.get("error"):
            broken.append(f"{result['error']}: {result.get('details', '')}".strip(": "))
        findings = result.get("findings") or []
        broken.extend(
            format_finding(f)
            for f in findings
            if f.get("kind") == "yaml" and f.get("level") == "error"
        )
        errors.extend(
            format_finding(f)
            for f in findings
            if f.get("kind") != "yaml" and f.get("level") == "error" and not f.get("upcoming")
        )
        warnings.extend(
            format_finding(f)
            for f in findings
            if f.get("level") == "warning" and not f.get("upcoming")
        )
        upcoming.extend(
            format_finding(f)
            for f in findings
            if f.get("upcoming") and f.get("level") != "info"
        )

        if not result.get("error") and (
            result.get("dashboard") or is_dashboard_path(path, result.get("keys"))
        ):
            try:
                from lovelace_validator import LovelaceValidator  # noqa: E402

                dash = LovelaceValidator().validate_file(str(path))
                dash_findings = dash.get("findings") or []
                if dash_findings:
                    for item in dash_findings:
                        if item.get("level") == "error":
                            msg = format_lovelace_finding(item)
                            if msg not in errors:
                                errors.append(msg)
                        elif item.get("level") == "warning":
                            msg = format_lovelace_finding(item)
                            if msg not in warnings:
                                warnings.append(msg)
                else:
                    for e in dash.get("errors") or []:
                        if e not in errors:
                            errors.append(str(e))
                    for w in dash.get("warnings") or []:
                        if w not in warnings:
                            warnings.append(str(w))
            except Exception:
                pass
    elif is_storage_dash:
        try:
            from lovelace_validator import LovelaceValidator  # noqa: E402

            dash = LovelaceValidator().validate_file(str(path))
            if dash.get("error"):
                broken.append(str(dash["error"]))
            dash_findings = dash.get("findings") or []
            if dash_findings:
                for item in dash_findings:
                    if item.get("level") == "error":
                        errors.append(format_lovelace_finding(item))
                    elif item.get("level") == "warning":
                        warnings.append(format_lovelace_finding(item))
            else:
                errors.extend(str(e) for e in dash.get("errors") or [])
                warnings.extend(str(w) for w in dash.get("warnings") or [])
        except Exception:
            print("{}")
            return 0

    if not (broken or errors or warnings or upcoming):
        print("{}")
        return 0

    lines = [f"Edit saved to {path}, but Home Assistant validation found issues:"]
    if ha_version:
        lines.append(f"(Checked against Home Assistant {ha_version})")

    budget = MAX_MESSAGES
    for heading, items in (
        ("Broken file (syntax/tabs/duplicate keys):", broken),
        ("Will not work:", errors),
        ("Deprecated or ignored:", warnings),
        ("Fine now, changes in a newer release:", upcoming),
    ):
        if items and budget > 0:
            lines.append(heading)
            for item in items[:budget]:
                lines.append(f"  - {item}")
            if len(items) > budget:
                lines.append(f"  - ... and {len(items) - budget} more")
            budget -= len(items)

    if note:
        lines.append(note)
    lines.append(
        "Fix what applies; if 'ha core check' or Settings > Repairs disagree, trust Home Assistant."
    )

    masked = redact("\n".join(lines))
    print(json.dumps({"overwriteResult": masked}))
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception:
        print("{}")
        sys.exit(0)
