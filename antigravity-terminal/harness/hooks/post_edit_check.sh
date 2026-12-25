#!/usr/bin/env bash
# ==============================================================================
# post_edit_check.sh — Antigravity PostToolUse Hook
# Runs offline HA 2026 YAML & Lovelace validation via post_edit_validate.py.
# Must output valid JSON (`{}` or `{"overwriteResult": "..."}`) and fail open.
# ==============================================================================

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
VALIDATOR="${SCRIPT_DIR}/post_edit_validate.py"

if [ -f "${VALIDATOR}" ] && command -v python3 >/dev/null 2>&1; then
    OUTPUT=$(python3 "${VALIDATOR}" 2>/dev/null) && [ -n "${OUTPUT}" ] && {
        printf '%s\n' "${OUTPUT}"
        exit 0
    }
fi

echo '{}'
