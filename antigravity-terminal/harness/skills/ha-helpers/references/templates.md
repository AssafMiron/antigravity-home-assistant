# Modern Template Entities Reference (Home Assistant 2026)

Legacy `platform: template` entities under `sensor:`, `binary_sensor:`, `switch:`, etc. were **removed in HA 2026.6**. Always use the modern top-level `template:` format.

## Legacy → Modern Migration Table

| Legacy key (`platform: template`) | Modern key (under `template:`) |
| --- | --- |
| `sensors:` / `switches:` / `covers:` (dict keyed by object ID) | List of entities under `sensor:` / `switch:` / `cover:` |
| Dict object ID key | `default_entity_id: <domain>.<old_object_id>` (keeps old entity ID) |
| `friendly_name` | `name` |
| `value_template` | `state` |
| `icon_template` | `icon` |
| `entity_picture_template` | `picture` |
| `availability_template` | `availability` |
| `attribute_templates` | `attributes` |
| `unique_id`, `device_class`, `unit_of_measurement`, `delay_on`/`delay_off`, `turn_on`/`turn_off` | Same name |

## Modern Template Sensor & Binary Sensor
```yaml
# configuration.yaml: template: !include templates.yaml
- sensor:
    - name: "Total Power"
      unique_id: total_power
      default_entity_id: sensor.total_power
      unit_of_measurement: "W"
      device_class: power
      state_class: measurement
      state: >-
        {{ states('sensor.plug_1_power') | float(0)
           + states('sensor.plug_2_power') | float(0) }}
      availability: >-
        {{ has_value('sensor.plug_1_power')
           and has_value('sensor.plug_2_power') }}

- binary_sensor:
    - name: "Someone Home"
      unique_id: someone_home
      state: "{{ states('zone.home') | int(0) > 0 }}"
      delay_off: "00:05:00"
```

> **Binary sensor tip (HA 2025.8+)**: Returning `None` now renders `unknown` instead of `off` — always return explicit booleans (`true`/`false`) and define `availability:`.

## Trigger-Based Template Sensor
```yaml
- triggers:
    - trigger: state
      entity_id: sensor.doorbell_event
  sensor:
    - name: "Last Doorbell Time"
      unique_id: last_doorbell_time
      device_class: timestamp
      state: "{{ now().isoformat() }}"
```

## Supported Platforms Under `template:`
`alarm_control_panel`, `binary_sensor`, `button`, `climate` (2026.10), `cover`, `device_tracker` (2026.6), `event` (2025.9), `fan`, `image`, `light`, `lock`, `number`, `select`, `sensor`, `switch`, `update` (2025.9), `vacuum`, `weather`.

## Modern Jinja2 Functions
- `has_value('sensor.x')` — preferred over `states('sensor.x') not in ['unknown', 'unavailable']`.
- `entity_name('light.x')`, `device_name()`, `area_name()` — preferred over `state_attr(x, 'friendly_name')` (planned deprecation 2026.11).
- `time_since(dt)` — replaces deprecated `relative_time(dt)`.
- Hot-reload after editing `templates.yaml`: `ha-api reload templates`.
