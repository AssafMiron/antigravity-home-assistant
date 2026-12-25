#!/usr/bin/env bash
# ==============================================================================
# ha_offline_summary.sh — Groups unavailable/unknown entities by integration
# (config_entry_id / platform) using ONLY safe metadata from .storage (never
# prints credentials, tokens, or config entry `data`).
# ==============================================================================
set -eo pipefail

if [ "${HA_SKIP_CACHE_REFRESH:-0}" != "1" ] && command -v ha-api >/dev/null 2>&1; then
    ha-api cache refresh >/dev/null 2>&1 || true
fi

HA_CONF="${HA_CONFIG_DIR:-/homeassistant}"
if [ ! -d "${HA_CONF}" ] && [ -d "/config" ]; then
    HA_CONF="/config"
fi
CACHE_FILE="${HA_CACHE_FILE:-/tmp/ha_entity_cache.tsv}"

HA_CONF="${HA_CONF}" CACHE_FILE="${CACHE_FILE}" python3 - <<'PYEOF'
import json
import os
import pathlib
import sys

ha_conf = pathlib.Path(os.environ.get("HA_CONF", "/homeassistant"))
cache_path = pathlib.Path(os.environ.get("CACHE_FILE", "/tmp/ha_entity_cache.tsv"))
er_path = ha_conf / ".storage" / "core.entity_registry"
ce_path = ha_conf / ".storage" / "core.config_entries"

if not cache_path.is_file():
    print(f"Cache file not found: {cache_path}. Run 'ha-api cache refresh' first.", file=sys.stderr)
    sys.exit(1)

if not er_path.is_file() or not ce_path.is_file():
    print(f"Home Assistant registry files not found under {ha_conf / '.storage'}.", file=sys.stderr)
    sys.exit(1)

with er_path.open("r", encoding="utf-8") as fh:
    er = json.load(fh).get("data", {}).get("entities", [])

# Extract ONLY safe metadata fields; never access or print `data` / credentials
ce = {}
with ce_path.open("r", encoding="utf-8") as fh:
    for entry in json.load(fh).get("data", {}).get("entries", []):
        entry_id = entry.get("entry_id")
        if entry_id:
            ce[entry_id] = (
                str(entry.get("domain", "?")),
                str(entry.get("title", "")),
            )

states = {}
with cache_path.open("r", encoding="utf-8") as fh:
    for line in fh:
        parts = line.rstrip("\r\n").split("\t")
        if len(parts) >= 2 and parts[0]:
            states[parts[0]] = parts[1]

by_integration = {}
for entity in er:
    eid = entity.get("entity_id")
    if not eid or eid not in states:
        continue
    cid = entity.get("config_entry_id") or entity.get("platform") or "?"
    dom, title = ce.get(cid, (str(entity.get("platform", "?")), ""))
    label = f"{dom} | {title} ({cid})" if title else f"{dom} ({cid})"
    counts = by_integration.setdefault(label, [0, 0, 0])
    st = states[eid]
    if st == "unavailable":
        counts[0] += 1
    elif st == "unknown":
        counts[1] += 1
    else:
        counts[2] += 1

rows = [
    (label, unavail, unk, ok)
    for label, (unavail, unk, ok) in sorted(
        by_integration.items(),
        key=lambda item: (-item[1][0], -item[1][1], item[0]),
    )
    if unavail > 0 or unk > 0
]

if not rows:
    print("All tracked entities are online.")
else:
    for label, unavail, unk, ok in rows:
        print(f"{unavail:3d} unavail | {unk:2d} unk | {ok:3d} ok :: {label}")
PYEOF
