---
name: ha-diagnostics
description: >-
  Diagnose Home Assistant errors, unavailable entities, broken automations, database
  bloat, integration issues, post-power-outage network failures, and configuration
  validation failures. Activate this skill when the user asks to fix an error,
  debug an integration, check logs, recover offline integrations, or audit their setup.
---

# Home Assistant Diagnostics & Troubleshooting Skill

This skill provides ultra-targeted diagnostics to identify and resolve Home Assistant issues with minimum log and token dumping.

## Golden Rules for Efficient Diagnostics
1. **Never fetch raw full logs or full state tables**: Always filter and tail (`tail -n 40`).
2. **Check Settings → Repairs first**: Deprecations, YAML imported into the UI, removed keys, and broken entity references are usually listed there with the exact file and suggested fix.
3. **Check host network & apps (add-ons) first on mass outages**: When multiple integrations are simultaneously `unavailable` (e.g., after a power outage or reboot), check `ha network info` and `ha apps` (or `ha addons` on older Supervisor) before debugging individual integrations.
4. **Never print credentials from `.storage/core.config_entries`**: Extract only safe metadata (`entry_id`, `domain`, `title`, `disabled_by`, `source`).

---

## 1. Targeted Log Inspection (HAOS Journal-First)

On Home Assistant OS (2026.12+) with `duplicate_log_file: false`, `/homeassistant/home-assistant.log` does not exist and `/api/error_log` may return empty (`ha-api logs` automatically falls back to `ha core logs`). You can also query the Supervisor journal CLI directly:

```bash
# Core errors/warnings (last 40 matching lines):
ha core logs 2>&1 | grep -E "ERROR|WARNING" | tail -n 40

# Filter Core logs for a specific integration (e.g., lutron, tplink, tuya, matter):
ha core logs 2>&1 | grep -i "<integration_name>" | tail -n 35

# Or via ha-api (auto-falls back to 'ha core logs' when /error_log is empty):
ha-api logs --tail 30 --level error

# Host NetworkManager / DHCP logs:
ha host logs -t NetworkManager -n 40 2>&1

# Supervisor & DNS logs:
ha supervisor logs 2>&1 | tail -n 30
ha dns logs 2>&1 | tail -n 20

# Validate YAML configuration:
ha-api check

# Note on HA 2026.9-2026.10+ validation messages (Probatio engine):
# Error wording differs from older voluptuous messages ("extra keys not allowed").
# Errors now report paths relative to the config folder and often suggest the fix directly.

# Temporarily increase debug logging at runtime without restarting Core:
ha-api call logger.set_level '{"homeassistant.components.mqtt": "debug"}'
```

To retain more automation execution traces while debugging (default is 5), add to an automation:
```yaml
trace:
  stored_traces: 20
```

---

## 2. Post-Outage / Mass-Failure Triage (Network & Add-ons)

When many integrations (15+) fail at once — especially with `[Errno 101] Network unreachable` after a power outage or NTP clock jump — triage host networking and add-ons **before** investigating individual integrations:

```bash
# 1. Verify primary interface has BOTH IPv4 and IPv6 (not IPv6-only) and host_internet: true
ha network info | head -n 45

# 2. Check installed apps/add-ons (e.g., Matter Server, MQTT, Zigbee2MQTT) are started
# (`ha apps` replaced `ha addons` in HA 2026.10+; fallback keeps older Supervisor working)
(ha apps --raw-json 2>/dev/null || ha addons --raw-json) | jq -r '.data.addons[]? // .data.apps[]? | "\(.slug)\t\(.state)\t\(.name)"'

# 3. Check Supervisor resolution issues
ha resolution info | grep -A 20 "issues:"
```

- **Lost IPv4 DHCP lease** (e.g., `end0` has `ipv4.address: []` and NetworkManager logs repeated `dhcp4 (end0): state changed no lease`): renew without restarting Core or dropping IPv6:
  ```bash
  ha network update <interface> --ipv4-method auto
  ```
- **Verify LAN & IPv4 reachability** after restoring network:
  ```bash
  curl -4 -sI --max-time 3 http://<gateway_ip> | head -n 1
  ```

---

## 3. Diagnosing Offline Entities & Integrations

### Group Unavailable/Unknown Entities by Integration (Compact & Safe)
Instead of scanning hundreds of entity rows, run the bundled summary script (uses safe metadata only — never prints credentials):

```bash
~/.gemini/config/skills/ha-diagnostics/scripts/ha_offline_summary.sh
```

Fallback for a quick flat list without registry grouping:
```bash
awk -F'\t' '$2 == "unavailable" || $2 == "unknown" { print $1 " -> " $2 " (" $3 ")" }' /tmp/ha_entity_cache.tsv 2>/dev/null || ha-api states --compact | grep -E "unavailable|unknown"
```

### Hot-Reload Failed Integrations (Without Restarting Core)
Reload affected `entry_id`s using `ha-api reload-entry` (verifies HTTP `2xx` status directly so non-200 errors are never masked):

```bash
ha-api reload-entry "<entry_id>"
```

After reloading, re-run `~/.gemini/config/skills/ha-diagnostics/scripts/ha_offline_summary.sh` to confirm recovery.

### Check If an Entity is Referenced in Automations/Scripts
```bash
rg "<entity_id>" /homeassistant/automations.yaml /homeassistant/scripts.yaml /homeassistant/configuration.yaml
```

---

## 4. Database & Performance Issues
If the system is sluggish or disk space is running out:

```bash
# Check database file size:
ls -lh /homeassistant/home-assistant_v2.db*

# Find top 10 most frequent state changers:
sqlite3 -readonly /homeassistant/home-assistant_v2.db "SELECT sm.entity_id, COUNT(*) as cnt FROM states s JOIN states_meta sm ON s.metadata_id = sm.metadata_id GROUP BY s.metadata_id ORDER BY cnt DESC LIMIT 10;" 2>/dev/null || echo "SQLite check completed."
```
