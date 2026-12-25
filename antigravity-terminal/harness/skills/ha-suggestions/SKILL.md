---
name: ha-suggestions
description: >-
  Read-only smart home advisor that inventories the user's real entities, areas, floors,
  labels, and existing automations/scripts/scenes, then recommends high-impact new
  automations, scenes, optimizations, and sensor gaps using modern HA 2026 YAML.
  Activate when the user asks for smart home ideas, automation suggestions, or improvements.
---

# Smart Home Improvement Advisor (`ha-suggestions`)

Analyze the user's **actual** setup before recommending anything. This skill is **read-only** — never edit files until the user chooses which suggestions to apply.

## Step 1: Check Version & Inventory (Low-Token / Offline-First)
```bash
# 1. Version (gates 2026.7+ purpose-specific triggers and 2026.11+ target exclude)
ha-api version

# 2. Safe area/floor/label inventory (no credentials, no network needed)
ha-api registry summary

# 3. Cached live entity list (zero API calls)
awk -F'\t' '{print $1 "\t" $2}' /tmp/ha_entity_cache.tsv | head -n 200
```
If the cache is missing, run `ha-api cache refresh` first. Then inspect existing behavior in `/homeassistant/automations.yaml`, `scripts.yaml`, `scenes.yaml`, `packages/`, and `blueprints/` (never read or print `secrets.yaml`).

Group findings by domain (`light`, `binary_sensor`, `sensor`, `climate`, `cover`, `media_player`, `lock`, `vacuum`, `person`, `device_tracker`) and by `area_id` / `floor_id`.

## Step 2: Generate Prioritized Recommendations
Return **5–7 high-impact suggestions** first (offer more if asked), ordered by value:
1. **New Automations**: complete, copy-paste-ready modern HA 2026 YAML (`triggers:` / `- trigger:` / `actions:` / `action:`, unique `id:`, explicit `mode:`, quoted `"on"`/`"off"`, `color_temp_kelvin`, `area_id`/`floor_id`/`label_id` targets where cleaner).
2. **Scenes**: mood/activity scenes (Movie Night, Bedtime, Away, Morning).
3. **Optimization Opportunities**: consolidate near-duplicates (`ha-api duplicates`), add `for:` debouncing, explicit `mode:`, `continue_on_error: true` on non-fatal `hassio.*` steps, variables, or reusable blueprints.
4. **Device / Sensor Gaps**: rooms missing motion/mmWave presence, temperature/humidity, leak sensors, or energy monitoring — matched to the user's existing ecosystem (Zigbee/Z-Wave/Matter/Wi-Fi).

Wait for the user to pick suggestions before creating or editing any files.
