# Home Assistant YAML & Architecture Rules

## File Inclusion Patterns
Always inspect `/homeassistant/configuration.yaml` (or `/config/configuration.yaml`) first to see how the user organizes their setup:
- `!include filename.yaml`: Inserts the contents of `filename.yaml` directly at that key.
- `!include_dir_list dir/`: Each file in `dir/` is a single list item (e.g., a single automation per file).
- `!include_dir_merge_list dir/`: Each file in `dir/` contains a list of items that are merged into one list.
- `!include_dir_named dir/`: Each filename (without `.yaml`) becomes the dictionary key mapping to the file's content.
- `!include_dir_merge_named dir/`: Dictionary keys from all files in `dir/` are merged into a single dictionary (frequently used for `packages:`).

Match the structure required by the inclusion tag! For example, a file loaded via `!include_dir_merge_list` **must** have a top-level YAML list (`- id: ...`), whereas a file loaded via `!include_dir_list` **must** be a single YAML mapping (`id: ...`).

## Jinja2 Templating Standards
- **Safe State Access**:
  - ✅ `states('sensor.temperature')`
  - ✅ `is_state('binary_sensor.motion', 'on')`
  - ✅ `state_attr('climate.thermostat', 'current_temperature')`
  - ✅ `has_value('sensor.temperature')` (preferred over comparing against `['unknown', 'unavailable']`)
  - ✅ `entity_name('light.x')`, `device_name()`, `area_name()` (preferred over `friendly_name`, planned for deprecation)
  - ✅ `time_since(dt)` (replaces deprecated `relative_time(dt)`)
  - ❌ `states.sensor.temperature.state` (causes errors during startup or when unavailable)
- **Type Conversions with Defaults**:
  - Always supply a default value to `float`, `int`, `as_datetime`, etc.:
  - ✅ `{{ states('sensor.power') | float(0) > 100 }}`
  - ❌ `{{ states('sensor.power') | float > 100 }}` (fails if state is `unavailable` or `unknown`)
- **Live Testing**:
  - Always test non-trivial Jinja2 templates using `ha-api template '<template>'` before saving them into YAML.

## Modern Home Assistant 2026 Syntax Rules

Always check the installed version (`/homeassistant/.HA_VERSION` or `ha-api version`) before using version-gated features:

| Use this (modern) | Avoid this (old / removed) | Since |
| --- | --- | --- |
| `action: light.turn_on` | `service: light.turn_on` | 2024.8 |
| `triggers:` / `conditions:` / `actions:` | Top-level `trigger:` / `condition:` / `action:` lists | 2024.10 |
| `- trigger: state` | `- platform: state` | 2024.10 |
| `template:` > `- sensor:` > `name:` / `state:` | `sensor:` > `- platform: template` (**removed**) | 2026.6 |
| `color_temp_kelvin: 2700` | `color_temp:` (mireds), `kelvin:` (**removed**) | 2026.3 |
| Dashboards: `action: perform-action` + `perform_action:` | `action: call-service` + `service:` | 2024.8 |
| Dashboards: `grid_options` (12 columns) | `layout_options` | 2024.11 |
| `lovelace: resource_mode: yaml` + `dashboards:` | Top-level `lovelace: mode: yaml` | 2026.2 |
| Telegram bot `notify.*` entities (UI integration) | `notify: - platform: telegram` (**removed**) | 2026.11 |
| `hassio.*` with `continue_on_error: true` when non-fatal | Assuming Supervisor actions ignore errors | 2026.5 |

## Hard Safety & Formatting Rules
- **Never mix old and new keys in the same block** (`trigger` + `triggers`, `service` + `action`).
- **2 spaces, never tabs.** Quote `"on"`, `"off"`, `"yes"`, `"no"` when you mean strings (`to: "on"`).
- **Never rewrite YAML via scripts** (`yaml.safe_load` + `yaml.dump`): it strips comments and `!include`/`!secret` tags and risks truncating files on error. Always use targeted edits (`edit_file`).
- **Version gates**: Purpose-specific triggers (`light.turned_on`, `zone.entered`) need **2026.7+**; `target: exclude:` and blueprint `visible:` need **2026.11+**.
- **Secrets & Storage**: Never print/log values from `secrets.yaml`. Never edit `.storage/core.*` or `.storage/lovelace*` while Home Assistant Core is running.
