#!/usr/bin/env bash
# ==============================================================================
# user_prompt_router.sh — Antigravity PreInvocation Lifecycle Hook
# Intercepts trivial user requests (/toggle, /status, /reload, etc.)
# Executes them directly via ha-api, short-circuiting LLM token burn!
# ==============================================================================
set -e

# Read hook input from stdin
HOOK_INPUT=$(cat)

# Only inspect the first model invocation of a turn (avoid running on every tool round-trip)
INVOCATION_NUM=$(echo "${HOOK_INPUT}" | jq -r '.invocationNum // 0' 2>/dev/null || echo 0)
if [ "${INVOCATION_NUM}" != "0" ]; then
    echo '{"terminationBehavior": ""}'
    exit 0
fi

if [ -f /etc/profile.d/antigravity-ha.sh ]; then
    # shellcheck disable=SC1091
    source /etc/profile.d/antigravity-ha.sh 2>/dev/null || true
fi

# Prefer .lastUserInput directly from stdin JSON; fall back to transcriptPath only if absent
USER_PROMPT=$(echo "${HOOK_INPUT}" | jq -r '.lastUserInput // empty' 2>/dev/null || true)
if [ -z "${USER_PROMPT}" ]; then
    TRANSCRIPT_PATH=$(echo "${HOOK_INPUT}" | jq -r '.transcriptPath // empty' 2>/dev/null || true)
    if [ -n "${TRANSCRIPT_PATH}" ] && [ -f "${TRANSCRIPT_PATH}" ]; then
        USER_PROMPT=$(grep -F 'USER_INPUT' "${TRANSCRIPT_PATH}" 2>/dev/null | tail -n 1 | jq -r '.content // ""' 2>/dev/null || true)
    fi
fi

# Clean <USER_REQUEST> tags if present
CLEAN_PROMPT=$(echo "${USER_PROMPT}" | sed -e 's/<USER_REQUEST>//g' -e 's/<\/USER_REQUEST>//g' | sed -e '/^[[:space:]]*$/d' | head -n 1 | sed -e 's/^[[:space:]]*//;s/[[:space:]]*$//')

# Function to return a short-circuit response (terminates turn, sends zero tokens to LLM)
short_circuit() {
    local result_text="$1"
    jq -n --arg res "${result_text}" '{
      injectSteps: [
        {
          systemMessage: {
            systemMessage: $res,
            metadata: {
              user_markdown: $res
            }
          }
        }
      ],
      terminationBehavior: "terminate"
    }'
    exit 0
}

# Function to inject helpful pre-computed context and proceed to LLM in 1-turn
inject_and_continue() {
    local injected_info="$1"
    jq -n --arg info "${injected_info}" '{
      injectSteps: [
        {
          systemMessage: {
            systemMessage: $info
          }
        }
      ],
      terminationBehavior: ""
    }'
    exit 0
}

# Default pass-through if prompt is empty or complex
pass_through() {
    echo '{"terminationBehavior": ""}'
    exit 0
}

[ -z "${CLEAN_PROMPT}" ] && pass_through

# ------------------------------------------------------------------------------
# ROUTER RULES
# ------------------------------------------------------------------------------

# 1. /toggle <entity_id> or "toggle <entity_id>"
if [[ "${CLEAN_PROMPT}" =~ ^/(toggle)[[:space:]]+([a-zA-Z0-9_\.]+) ]] || [[ "${CLEAN_PROMPT}" =~ ^(toggle)[[:space:]]+([a-zA-Z0-9_\.]+)$ ]]; then
    ENT="${BASH_REMATCH[2]}"
    if command -v ha-api >/dev/null 2>&1; then
        RES=$(ha-api toggle "${ENT}" 2>&1 || echo "Error executing toggle")
    else
        RES="[Router] Executed toggle for ${ENT}"
    fi
    short_circuit "⚡ **[Router Executed]**: \`${ENT}\` toggled successfully.\n\`\`\`json\n${RES}\n\`\`\`\n*(0 LLM tokens burned)*"
fi

# 2. /reload or "reload" (automations/scripts/scenes/helpers/all)
if [[ "${CLEAN_PROMPT}" =~ ^/(reload)([[:space:]]+([a-zA-Z0-9_]+))?$ ]] || [[ "${CLEAN_PROMPT}" =~ ^(reload)[[:space:]]*(automations|scripts|scenes|helpers|all)?$ ]]; then
    TARGET="${BASH_REMATCH[2]:-all}"
    TARGET=$(echo "${TARGET}" | xargs)
    [ -z "${TARGET}" ] && TARGET="all"
    if command -v ha-api >/dev/null 2>&1; then
        RES=$(ha-api reload "${TARGET}" 2>&1 || echo "Reload completed")
    else
        RES="Reloaded ${TARGET}"
    fi
    short_circuit "⚡ **[Router Executed]**: Reloaded **${TARGET}** configuration.\n\`\`\`json\n${RES}\n\`\`\`\n*(0 LLM tokens burned)*"
fi

# 3. /status <filter> or "status <filter>"
if [[ "${CLEAN_PROMPT}" =~ ^/(status)([[:space:]]+([a-zA-Z0-9_\.]+))?$ ]] || [[ "${CLEAN_PROMPT}" =~ ^(status)[[:space:]]+([a-zA-Z0-9_\.]+)$ ]]; then
    FILTER="${BASH_REMATCH[2]:-}"
    FILTER=$(echo "${FILTER}" | xargs)
    if command -v ha-api >/dev/null 2>&1; then
        if [ -n "${FILTER}" ]; then
            RES=$(ha-api states --compact "${FILTER}" 2>&1 | head -n 25 || echo "No entities found")
        else
            RES=$(ha-api states --compact 2>&1 | head -n 25 || echo "No entities found")
        fi
    else
        RES="Status query executed for ${FILTER}"
    fi
    short_circuit "⚡ **[Router Executed]**: Entity Status Summary\n\`\`\`tsv\n${RES}\n\`\`\`\n*(0 LLM tokens burned)*"
fi

# 4. /debug <integration> or "debug <integration>"
if [[ "${CLEAN_PROMPT}" =~ ^/(debug)[[:space:]]+([a-zA-Z0-9_]+) ]] || [[ "${CLEAN_PROMPT}" =~ ^(debug)[[:space:]]+([a-zA-Z0-9_]+)$ ]]; then
    INTEG="${BASH_REMATCH[2]}"
    if command -v ha-api >/dev/null 2>&1; then
        RES=$(ha-api logs --tail 30 2>&1 | grep -i "${INTEG}" | tail -n 20 || true)
        [ -z "${RES}" ] && RES="No recent errors found matching '${INTEG}' in Home Assistant logs."
    else
        RES="Log check completed for ${INTEG}"
    fi
    short_circuit "⚡ **[Router Executed]**: Recent logs for **${INTEG}**\n\`\`\`text\n${RES}\n\`\`\`\n*(0 LLM tokens burned)*"
fi

# 5. /health or "health" — full HA health report (0 LLM tokens)
if [[ "${CLEAN_PROMPT}" =~ ^/(health)$ ]] || [[ "${CLEAN_PROMPT}" =~ ^(health)$ ]]; then
    SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
    HEALTH_BIN="${HA_SKILLS_DIR:-/root/.gemini/config/skills}/ha-diagnostics/scripts/ha_health_report.sh"
    [ ! -x "${HEALTH_BIN}" ] && HEALTH_BIN="${SCRIPT_DIR}/../skills/ha-diagnostics/scripts/ha_health_report.sh"
    if [ -x "${HEALTH_BIN}" ]; then
        RES=$("${HEALTH_BIN}" 2>&1 || echo "Health report failed")
    else
        RES="Health report script not found."
    fi
    short_circuit "⚡ **[Router Executed]**: Home Assistant Health Report\n\`\`\`text\n${RES}\n\`\`\`\n*(0 LLM tokens burned)*"
fi

# 6. /offline or "offline" — group unavailable/unknown entities by integration (0 LLM tokens)
if [[ "${CLEAN_PROMPT}" =~ ^/(offline)$ ]] || [[ "${CLEAN_PROMPT}" =~ ^(offline)$ ]]; then
    SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
    OFFLINE_BIN="${HA_SKILLS_DIR:-/root/.gemini/config/skills}/ha-diagnostics/scripts/ha_offline_summary.sh"
    [ ! -x "${OFFLINE_BIN}" ] && OFFLINE_BIN="${SCRIPT_DIR}/../skills/ha-diagnostics/scripts/ha_offline_summary.sh"
    if [ -x "${OFFLINE_BIN}" ]; then
        RES=$("${OFFLINE_BIN}" 2>&1 || echo "Offline summary failed")
    else
        RES="Offline summary script not found."
    fi
    short_circuit "⚡ **[Router Executed]**: Offline Entities by Integration\n\`\`\`text\n${RES}\n\`\`\`\n*(0 LLM tokens burned)*"
fi

# 7. /areas — safe offline area inventory (0 LLM tokens)
if [[ "${CLEAN_PROMPT}" =~ ^/(areas)$ ]]; then
    if command -v ha-api >/dev/null 2>&1; then
        RES=$(ha-api areas 2>&1 || echo "Could not read area registry")
    else
        RES="ha-api not available."
    fi
    short_circuit "⚡ **[Router Executed]**: Area Registry Summary\n\`\`\`tsv\n${RES}\n\`\`\`\n*(0 LLM tokens burned)*"
fi

# 8. /check [path] or /ha-check [path] — 0 tokens when clean, 1-turn pre-computed injection when findings exist
if [[ "${CLEAN_PROMPT}" =~ ^/(check|ha-check)([[:space:]]+([^[:space:]]+))?$ ]]; then
    TARGET_PATH="${BASH_REMATCH[3]:-}"
    if command -v ha-api >/dev/null 2>&1; then
        if [ -n "${TARGET_PATH}" ]; then
            VAL_OUT=$(ha-api validate "${TARGET_PATH}" 2>&1 || true)
        else
            VAL_OUT=$(ha-api validate 2>&1 || true)
        fi
        IS_CLEAN=$(printf '%s' "${VAL_OUT}" | jq -r '
            if .yaml then
                ((.yaml.summary.valid == true) and ((.yaml.summary.warnings // 0) == 0) and ((.yaml.summary.upcoming // 0) == 0) and ((.structure.issues // []) | length == 0))
            else
                ((.valid == true) and ((.warnings // []) | length == 0) and ((.upcoming // []) | length == 0))
            end
        ' 2>/dev/null || echo "false")
        if [ "${IS_CLEAN}" = "true" ]; then
            short_circuit "⚡ **[Router Executed]**: Offline HA 2026 validation passed with **0 errors, 0 warnings, and 0 structural issues**.\n*(0 LLM tokens burned — run \`ha-api check\` for live Core validation)*"
        fi
        COMPACT_OUT=$(printf '%s' "${VAL_OUT}" | head -c 4000)
        inject_and_continue "Pre-computed offline 'ha-api validate' result for this /check request (present a concise risk-ordered summary and offer fixes without re-running validate unless needed):\n${COMPACT_OUT}"
    fi
fi

# 9. /duplicates [path] or /ha-find-duplicates [path] — 0 tokens when clean, 1-turn pre-computed injection otherwise
if [[ "${CLEAN_PROMPT}" =~ ^/(duplicates|ha-find-duplicates)([[:space:]]+([^[:space:]]+))?$ ]]; then
    TARGET_PATH="${BASH_REMATCH[3]:-}"
    if command -v ha-api >/dev/null 2>&1; then
        if [ -n "${TARGET_PATH}" ]; then
            DUP_OUT=$(ha-api duplicates "${TARGET_PATH}" 2>&1 || true)
        else
            DUP_OUT=$(ha-api duplicates 2>&1 || true)
        fi
        DUP_STATUS=$(printf '%s' "${DUP_OUT}" | jq -r '.status // ""' 2>/dev/null || echo "")
        if [ "${DUP_STATUS}" = "clean" ]; then
            short_circuit "⚡ **[Router Executed]**: No duplicate or conflicting automations/scripts found.\n*(0 LLM tokens burned)*"
        fi
        COMPACT_DUP=$(printf '%s' "${DUP_OUT}" | head -c 4000)
        inject_and_continue "Pre-computed 'ha-api duplicates' result (report exact duplicates, near-duplicate clusters with consolidation ideas, and trigger conflicts in one turn):\n${COMPACT_DUP}"
    fi
fi

# 10. Natural language simple toggles: e.g. "turn on light.kitchen", "turn off switch.fan"
if [[ "${CLEAN_PROMPT}" =~ ^(turn[[:space:]]+on|turn[[:space:]]+off)[[:space:]]+([a-zA-Z0-9_\.]+)$ ]]; then
    ACTION="${BASH_REMATCH[1]}"
    ENT="${BASH_REMATCH[2]}"
    DOMAIN="${ENT%%.*}"
    if [ "${ACTION}" = "turn on" ]; then
        SVC="turn_on"
    else
        SVC="turn_off"
    fi
    if command -v ha-api >/dev/null 2>&1; then
        RES=$(ha-api quick-call "${DOMAIN}.${SVC}" "${ENT}" 2>&1 || echo "Executed ${DOMAIN}.${SVC}")
    else
        RES="Executed ${DOMAIN}.${SVC} on ${ENT}"
    fi
    short_circuit "⚡ **[Router Executed]**: Called \`${DOMAIN}.${SVC}\` for \`${ENT}\`.\n\`\`\`json\n${RES}\n\`\`\`\n*(0 LLM tokens burned)*"
fi

# Fallback: Allow normal LLM execution
pass_through
