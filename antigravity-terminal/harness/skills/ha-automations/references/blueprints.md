# Blueprints Reference (Home Assistant 2026)

Blueprints support `automation`, `script`, and `template` domains.

## File Locations
- `/homeassistant/blueprints/automation/<author>/<name>.yaml`
- `/homeassistant/blueprints/script/<author>/<name>.yaml`
- `/homeassistant/blueprints/template/<author>/<name>.yaml`

> **Imported blueprints** (containing `source_url:`) are maintained by re-importing (**Settings → Blueprints → Re-import**), not hand-edited.

## Modern Blueprint Rules
- Use `triggers:` / `- trigger:` / `conditions:` / `actions:` / `action:` in the body.
- Set `homeassistant: { min_version: "..." }` to match the newest feature used (`2026.7.0` for purpose-specific triggers, `2026.11.0` for `visible:` or `target: exclude:`).
- **`target` selector (HA 2026.11+)**: `device:` filters inside `selector.target` **fail validation** — use `entity:` filters (`domain`, `integration`, `device_class`) instead.
- **Collapsed sections (2024.6+)**: Always give every input inside `collapsed: true` a `default:`.
- **Conditional `visible:` inputs (2026.11+)**: Hidden inputs are not saved, so always supply a `default:`.
- **User extra triggers**: `- triggers: !input extra_triggers` works cleanly inside trigger lists.
- **Lights**: Use `color_temp_kelvin`, never removed `color_temp`/`kelvin`.

## Example Skeleton
```yaml
blueprint:
  name: "Motion Light"
  description: "Turn on lights on motion and off after a delay."
  domain: automation
  author: "local"
  homeassistant:
    min_version: "2026.11.0"
  input:
    motion_entity:
      name: "Motion sensor"
      selector:
        entity:
          filter:
            - domain: binary_sensor
              device_class: motion
    light_target:
      name: "Lights"
      selector:
        target:
          entity:
            - domain: light
    dim_mode:
      name: "Brightness mode"
      default: auto
      selector:
        select:
          options: [auto, fixed]
    fixed_brightness:
      name: "Fixed brightness"
      default: 70
      visible:
        field: dim_mode
        value: fixed
      selector:
        number:
          min: 1
          max: 100
          unit_of_measurement: "%"
    timing:
      name: "Timing"
      icon: mdi:timer-outline
      collapsed: true
      input:
        wait_seconds:
          name: "Turn-off delay"
          default: 120
          selector:
            number:
              min: 0
              max: 3600
              unit_of_measurement: s

mode: restart
triggers:
  - trigger: state
    entity_id: !input motion_entity
    to: "on"
actions:
  - action: light.turn_on
    target: !input light_target
  - wait_for_trigger:
      - trigger: state
        entity_id: !input motion_entity
        to: "off"
        for:
          seconds: !input wait_seconds
  - action: light.turn_off
    target: !input light_target
```
