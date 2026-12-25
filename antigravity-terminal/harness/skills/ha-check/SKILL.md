---
name: ha-check
description: >-
  Audit a Home Assistant configuration end to end using offline HA 2026 YAML/Lovelace
  validators (custom HA tags, removed/deprecated syntax up to 2026.11, missing !includes,
  undefined !secrets, duplicate automation IDs, UI dashboard breadcrumbs) plus live
  ha-api check. Activate when the user asks to check, validate, audit, or review their config.
---

# Home Assistant End-to-End Config Check (`ha-check`)

Default target: `/homeassistant` (or `/config` if present). This command is **read-only** — report findings first and wait for user approval before editing files.

## Step 1: Check Installed & Latest Version (Offline/Fast)
```bash
ha-api version
```
Use the installed version for gating and note `latest` if an update is available (preview with `--ha-version=<latest>`).

## Step 2: Offline YAML & Structure Audit (No Token / No Network Needed)
```bash
ha-api validate /homeassistant
# Preview what an upcoming HA update will break:
ha-api validate /homeassistant --ha-version=<latest>
```
This runs both `validate_yaml.py --quiet` (tabs, syntax, duplicate keys, HA 2026 rules) and `check_config.py` (broken `!include` paths, undefined `!secret` key names without printing values, duplicate automation IDs).

## Step 3: Validate Dashboards
Check YAML dashboards and live UI storage dashboards (skip `lovelace_dashboards` and `lovelace_resources` registry files; note `.bak`/backup copies separately):
```bash
ha-api dashboards
ha-api validate-dashboard /homeassistant/ui-lovelace.yaml
ha-api validate-dashboard /homeassistant/.storage/lovelace
```

## Step 4: Live Home Assistant Config Check
```bash
# Requires BypassSandbox: true
ha-api check
```

## Step 5: Report Concisely
Group findings into:
1. **Will not work (errors)**: by file with line numbers and exact fix. For UI dashboards, cite the `where` breadcrumb (view title & tab, section heading, card # and type).
2. **Deprecated / ignored (warnings)**: what breaks and in which HA release.
3. **Old style, still works (info)**: count per file + one line offering `ha-upgrade`.
4. **Upcoming**: changes required when updating to `latest`.
5. **Not loaded & imported blueprints**: counts only (imported blueprints with `source_url` are updated by re-importing, not editing).
6. **Live `ha-api check` notes**: if Home Assistant Core or **Settings → Repairs** disagrees with the offline validators, trust Home Assistant.

**Safety**: Never print values from `secrets.yaml` or plain-text passwords from ESPHome/other YAML files. Do not modify files until the user confirms which fixes to apply.
