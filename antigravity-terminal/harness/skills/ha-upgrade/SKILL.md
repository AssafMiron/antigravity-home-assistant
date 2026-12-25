---
name: ha-upgrade
description: >-
  Plan and safely migrate Home Assistant YAML configs to modern HA 2026 syntax
  (legacy template entities, removed color_temp/kelvin, renamed purpose-specific triggers,
  service→action, platform→trigger, plural keys, call-service→perform-action,
  layout_options→grid_options, lovelace mode yaml) and preview breaking changes before
  an HA Core upgrade. Activate when the user asks to upgrade, modernize, or migrate YAML.
---

# Home Assistant Config Upgrade & Migration (`ha-upgrade`)

Target: specified file/folder, or `/homeassistant` (fallback `/config`).

## Step 1: Inventory & Version Check
```bash
ha-api version
ha-api validate /homeassistant
# If version_latest > installed, preview upcoming breakages before updating:
ha-api validate /homeassistant --ha-version=<latest>
```
For dashboards, run `ha-api validate-dashboard <file>`.

## Step 2: Present Risk-Ordered Plan (Wait for Approval)
Show a concise table (file, counts by level, planned changes):
1. **Errors (highest priority)**: already broken or removed (legacy `platform: template` removed 2026.6, `color_temp`/`kelvin` removed 2026.3, removed trigger IDs, mixed old/new keys).
2. **Warnings**: deprecated, ignored (`http:` UI import, `lovelace: mode: yaml`, `platform: telegram`), or upcoming breaking changes.
3. **Info (optional/cosmetic)**: `service:` → `action:`, `platform:` → `trigger:`, singular → plural keys.

**Imported blueprints** (`imported_blueprints`, with `source_url`) are updated via **Settings → Blueprints → Re-import**, not hand-edited. Mention them and leave them untouched unless the user asks.

Stop and ask the user which levels to apply.

## Step 3: Backups
- The `pre_edit_backup.sh` hook automatically saves timestamped backups outside `/homeassistant` in `/data/backups/YYYY-MM-DD/` before every edit (keeping git repos clean).
- If `/homeassistant` is a git repository, check `git -C /homeassistant status --short` first and warn about uncommitted changes before bulk edits.

## Step 4: Migrate Surgically
- **Always use targeted `edit_file` edits.** Never rewrite YAML files through a script (`yaml.safe_load` + `yaml.dump`), which strips comments and `!include`/`!secret` tags and can truncate files on error.
- Key migration rules (see `ha-helpers/references/templates.md` and `ha-automations/references/automation_patterns.md`):
  - Legacy template entity: move under `template:`, preserve entity ID with `default_entity_id: <domain>.<old_id>`, add `unique_id`, replace `value_template` → `state`, `friendly_name` → `name`, `icon_template` → `icon`, `availability_template` → `availability`, `attribute_templates` → `attributes`.
  - Light `color_temp` (mireds) → `color_temp_kelvin: round(1000000 / mireds)`.
  - Never mix old and new keys in the same block (`trigger` + `triggers`, `service` + `action`).
  - Keep existing `id:` values in UI-managed `automations.yaml` / `scripts.yaml`.
  - **Storage dashboards (`.storage/lovelace*`)**: do NOT edit live while HA Core is running; report the dashboard name and each finding's `where` breadcrumb so the user can fix it in the UI editor.

## Step 5: Verify & Hot-Reload
```bash
ha-api validate /homeassistant
ha-api check               # BypassSandbox: true
ha-api reload automations  # or scripts / templates / lovelace / all
```
Ask the user to restart Home Assistant Core only when template entities moved between domains or `configuration.yaml` structural keys changed.

## Step 6: Report
Summarize changes per file, backup location (`/data/backups/` or git commit), and any imported blueprints left untouched.
