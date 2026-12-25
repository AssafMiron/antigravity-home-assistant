---
name: ha-dashboards
description: >-
  Create, organize, and customize Home Assistant Lovelace dashboards, Sections views,
  dashboard pages, Tile cards, and widgets. Activate this skill when the user
  asks to build, create, or update a dashboard page, card, or widget.
---

# Home Assistant Lovelace Dashboards Skill

This skill provides direct recipes for creating and modifying Home Assistant dashboards, pages, and widgets with minimal token consumption.

## Step 1: Identify Dashboard Target (YAML vs Storage)
1. Check `/homeassistant/configuration.yaml` for YAML dashboards under `lovelace:`:
   - Modern form (HA 2026.2+): `lovelace: resource_mode: yaml` + `dashboards: lovelace: {mode: yaml, filename: ui-lovelace.yaml}`. (Top-level `lovelace: mode: yaml` is deprecated.)
2. Inspect available dashboards:
   ```bash
   ha-api dashboards
   ```
   - **YAML dashboards**: `/homeassistant/ui-lovelace.yaml` or `/homeassistant/dashboards/*.yaml`
   - **Storage dashboards (Default UI)**: `/homeassistant/.storage/lovelace` or `/homeassistant/.storage/lovelace.<id>`

## Step 2: Instant Card & Widget Recipes

### 1. Tile Widget / Card (Modern Standard)
```yaml
type: tile
entity: light.living_room
name: "Living Room Light"
icon: mdi:lightbulb
color: amber
features:
  - type: light-brightness
```

### 2. Thermostat / Climate Widget
```yaml
type: tile
entity: climate.thermostat
name: "HVAC"
features:
  - type: climate-hvac-modes
    hvac_modes:
      - heat
      - cool
      - "off"
      - auto
  - type: target-temperature
```

### 3. Quick Toggle / Action Button Card
```yaml
type: button
name: "Toggle All Lights"
icon: mdi:power
tap_action:
  action: perform-action
  perform_action: light.toggle
  target:
    entity_id: all
```

### 4. Sensor Gauge Widget
```yaml
type: gauge
entity: sensor.outdoor_temperature
name: "Outdoor Temp"
min: -10
max: 45
needle: true
severity:
  green: 18
  yellow: 26
  red: 32
```

---

## Step 3: Creating a New Dashboard Page (Sections View)
A complete modern sections view for a room or functional page:

```yaml
title: "Living Room"
path: "living-room"
icon: mdi:sofa
type: sections
max_columns: 3
badges:
  - type: entity
    entity: sensor.living_room_temperature
  - type: entity
    entity: sensor.living_room_humidity
sections:
  - type: grid
    cards:
      - type: heading
        heading: "Lighting"
        heading_style: title
        icon: mdi:lightbulb-group
      - type: tile
        entity: light.living_room_main
        features:
          - type: light-brightness
      - type: tile
        entity: light.living_room_lamp
  - type: grid
    cards:
      - type: heading
        heading: "Climate & Air"
        heading_style: title
        icon: mdi:thermostat
      - type: tile
        entity: climate.living_room_ac
        features:
          - type: climate-hvac-modes
  - type: grid
    cards:
      - type: heading
        heading: "Media & Power"
        heading_style: title
        icon: mdi:television
      - type: media-control
        entity: media_player.living_room_tv
```

## Step 4: Applying Dashboard Changes Safely
- **YAML dashboards** (`/homeassistant/ui-lovelace.yaml`, `/homeassistant/dashboards/*.yaml`): edit directly, validate syntax, and use the dashboard menu **Refresh** in the UI. For custom card resources in YAML mode, run `ha-api reload lovelace` (`lovelace.reload_resources`).
- **Storage dashboards** (`.storage/lovelace*`): **do NOT overwrite `.storage/lovelace*` while Home Assistant Core is running.** Home Assistant keeps storage dashboards in memory, so live file edits can be ignored or overwritten, and `ha-api reload themes` (`frontend.reload_themes`) does **not** reload dashboards. Instead, provide the YAML snippet for **Edit dashboard → Raw configuration editor** in the UI (or edit `.storage/lovelace*` only after confirming Core is stopped and taking a backup).
