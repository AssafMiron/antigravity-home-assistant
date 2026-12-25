# Advanced Home Assistant Automation Patterns

## 1. Trigger IDs + `choose` (Multi-Path Automations)
Use `id:` on triggers paired with `condition: trigger` inside `choose:` to combine related triggers into one cohesive automation:

```yaml
- id: "climate_window_guard"
  alias: "Climate - Pause HVAC When Window Opens"
  description: "Turns off HVAC when window opens for 1 min and restores when closed"
  mode: restart
  triggers:
    - trigger: state
      entity_id: binary_sensor.bedroom_window
      to: "on"
      for: "00:01:00"
      id: "window_opened"
    - trigger: state
      entity_id: binary_sensor.bedroom_window
      to: "off"
      for: "00:00:30"
      id: "window_closed"
  actions:
    - choose:
        - conditions:
            - condition: trigger
              id: "window_opened"
          sequence:
            - action: scene.create
              data:
                scene_id: bedroom_hvac_before_window
                snapshot_entities:
                  - climate.bedroom
            - action: climate.set_hvac_mode
              target:
                entity_id: climate.bedroom
              data:
                hvac_mode: "off"
        - conditions:
            - condition: trigger
              id: "window_closed"
          sequence:
            - action: scene.turn_on
              target:
                entity_id: scene.bedroom_hvac_before_window
```

## 2. Template Triggers & Conditions
Always test templates first via `ha-api template '...'`.

```yaml
triggers:
  - trigger: template
    value_template: >
      {{ states('sensor.washing_machine_power') | float(0) < 3
         and is_state('input_boolean.washer_running', 'on') }}
    for: "00:03:00"
```

## 3. Actionable Mobile App Notifications
```yaml
actions:
  - action: notify.mobile_app_phone
    data:
      title: "Garage Door Left Open"
      message: "The garage door has been open for 30 minutes."
      data:
        tag: "garage_open_alert"
        actions:
          - action: "CLOSE_GARAGE"
            title: "Close Garage"
```

## 4. Target Exclusions (HA 2026.11+)
```yaml
- action: light.turn_on
  target:
    floor_id: ground_floor
    exclude:
      area_id: kitchen
      label_id: night_light
```
`exclude:` cannot use `all`/`none`, cannot be nested, and works in triggers, conditions, and actions.

## 5. Purpose-Specific Triggers & Conditions (HA 2026.7+)
Check `ha-api version` before using these (classic `trigger: state` works everywhere). Put `target:` at the top level and `behavior`, `for`, `threshold`, `offset` under `options:`:
```yaml
triggers:
  - trigger: light.turned_on
    target:
      area_id: downstairs
    options:
      behavior: first  # each (default) | first | all
conditions:
  - condition: light.is_on
    target:
      entity_id: light.living_room
    options:
      behavior: all    # any (default) | all
```
- **2026.11 offset sign rule**: On `sun.*` and `calendar.event_*` triggers, negative `offset` = before, positive = after (or set `offset_type` explicitly).

### Key 2026.5–2026.7 Purpose-Specific Renames (Old IDs Removed)
| Old (removed) | New | Since |
| --- | --- | --- |
| `battery.low` / `battery.not_low` | `battery.became_low` / `battery.no_longer_low` | 2026.7 |
| `vacuum.docked` / `lawn_mower.docked` | `vacuum.returned_to_dock` / `lawn_mower.returned_to_dock` | 2026.7 |
| `schedule.turned_on` / `schedule.turned_off` | `schedule.block_started` / `schedule.block_ended` | 2026.7 |
| `timer.time_remaining` | `timer.remaining_time_reached` | 2026.7 |
| `update.update_became_available` | `update.became_available` | 2026.7 |
| `person.entered_home` / `person.left_home` | `zone.entered` / `zone.left` (target `zone.home`) | 2026.5 |
| `climate.target_temperature` (condition) | `climate.is_target_temperature` | 2026.7 |
| Zone `behavior: any` / `last` | `behavior: each` / `all` | 2026.6 |
