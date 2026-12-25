---
name: ha-find-duplicates
description: >-
  Find exact duplicate, near-duplicate (clustered), and conflicting automations and scripts
  across a Home Assistant config — normalizing old and new syntax so legacy and modern
  copies compare equal — and suggest safe consolidations. Activate when the user asks to
  find duplicates, clean up automations/scripts, or debug conflicting automations.
---

# Find Duplicate & Conflicting Automations/Scripts (`ha-find-duplicates`)

This command is **read-only** until the user selects what to consolidate or remove.

## Step 1: Run Offline Duplicate Analysis
```bash
ha-api duplicates /homeassistant --verbose
```
The analyzer canonicalizes legacy and modern keys (`platform:` = `trigger:`, `service:` = `action:`, singular = plural lists), clusters near-duplicates into groups, excludes action names (e.g., `notify.mobile_app_*`) from shared entity similarity, distinguishes blueprint inputs, and distinguishes scripts with different `variables`.

## Step 2: Report in Priority Order
1. **Exact duplicates**: identical triggers, conditions, and actions. Recommend which to keep (the one with an `id:`, clearer `alias:`, and newer syntax).
2. **Near-duplicate groups**: summarize what differs in each cluster. For groups that differ only by a room, entity, or brightness value, propose a single parameterized script using `fields:` (or a blueprint) with ready-to-use YAML.
3. **Trigger conflicts**: automations sharing the same trigger. Flag whether they **actually conflict** (e.g., one turns a light on while another turns it off) or are **harmless** (e.g., two separate notifications or intentional on/off pairs).

## Step 3: Safe Cleanup (After User Approval)
- Make targeted edits (automatic backups go to `/data/backups/` via `pre_edit_backup.sh`).
- Verify and hot-reload:
  ```bash
  ha-api validate /homeassistant
  ha-api reload automations  # and/or scripts
  ```
