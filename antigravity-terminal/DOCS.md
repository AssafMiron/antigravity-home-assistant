# Home Assistant Add-on: Antigravity Terminal

## Overview

**Antigravity Terminal** embeds Google's **Antigravity CLI (`agy`)** inside Home Assistant via Ingress, pre-configured with a specialized **Home Assistant Harness** (`~/.gemini/config/`) so Antigravity understands your entities, automations, scripts, Lovelace dashboards, and logs out of the box.

## First-Time Setup & Authentication

1. Start the add-on and click **Open Web UI** (or click **Antigravity** in your Home Assistant sidebar).
2. When `agy` launches for the first time, follow the interactive prompt in the terminal to sign in with your **Google account / Google AI plan** via OAuth:
   - Click directly on the OAuth URL displayed in the terminal (any wrapped line of the URL will open the complete, unbroken sign-in link), or click the link in the **"Antigravity login"** Home Assistant persistent notification (bell icon in your sidebar).
   - After signing in, paste the authorization code back into the terminal prompt.
   - *Fallback*: You can also run `agy-login-url` in a second `tmux` window to write the full unwrapped URL to `/config/agy-login-url.txt`.
   - *Alternative*: If you prefer to use a Google AI Studio API Key instead of interactive OAuth, enter your key in the **Configuration** tab under `gemini_api_key` and restart the add-on.
3. Your login credentials and conversation history are persisted across add-on restarts and updates in `/data/.gemini`.

## Configuration Options

| Option | Default | Description |
| :--- | :--- | :--- |
| `auto_launch_agy` | `true` | Automatically start the `agy` CLI when opening the web terminal. |
| `agy_auto_update` | `true` | Automatically check for and install the latest `agy` CLI on add-on startup. |
| `use_tmux` | `true` | Keep your terminal session persistent in `tmux` so closing or refreshing the browser tab does not interrupt Antigravity. |
| `working_directory` | `/homeassistant` | Default directory where the terminal and Antigravity start. |
| `execution_mode` | `default` | Initial execution mode (`default`, `accept-edits`, `auto`, or `plan`). Press `Shift+Tab` inside `agy` to cycle modes anytime. |
| `default_model` | `cheapest` | Model selection policy for `agy`: `cheapest` automatically picks the lowest-cost available model (e.g., Lite / Gemini Helium / Hydrogen / Flash) and heals retired models; `default` leaves `agy` unchanged; or specify an explicit model name/ID (base names like `gemini-helium` automatically pair with `default_effort`). |
| `default_effort` | `low` | Default reasoning effort level for `agy` (`low`, `medium`, `high`, `xhigh`, or `default`). `low` keeps routine smart-home commands fast and economical (falling back to `medium` if `low` isn't available for the selected model). |
| `enable_safety_hooks` | `true` | Enable Home Assistant lifecycle hooks (`SessionStart` context injection + `PreToolUse` YAML backup & registry protection). |
| `auto_backup_before_edit` | `true` | Automatically save timestamped backups of modified files under `/data/backups/YYYY-MM-DD/`. |
| `allowed_apps` | `[]` | Explicit allowlist of Home Assistant app (add-on) slugs that `ha-api app` may inspect or control (empty / default off). |
| `notify_services` | `[]` | Home Assistant `notify.*` services (e.g., `notify.mobile_app_your_phone`) alerted only when `agy` is waiting for approval AND you are not focused on the Antigravity terminal. |
| `notify_title` | `"Antigravity"` | Title used for away-only approval push notifications. |
| `gemini_api_key` | `""` | Optional Google AI Studio API key (`GEMINI_API_KEY`). Leave empty for interactive OAuth login. |

## Built-in CLI Helpers (`ha-api` & `ha`)

Inside the terminal, both you and Antigravity can use `ha-api` to interact with the live Home Assistant Core API with minimal token consumption:

```bash
# Direct fast toggle (lights, switches, helpers, covers, locks)
ha-api toggle light.kitchen

# Direct quick service call
ha-api quick-call light.turn_on light.living_room

# Compact entity states (entity_id and state only)
ha-api states --compact light

# Inspect full JSON state & attributes of an entity
ha-api state climate.living_room

# Filtered error logs (default: last 30 lines)
ha-api logs --tail 30 --level error

# Test a Jinja2 template against live Home Assistant state
ha-api template '{{ states("sensor.outdoor_temperature") }}'

# Validate configuration (offline HA 2026 check, no network needed) and hot-reload
ha-api validate /homeassistant
ha-api validate-dashboard /homeassistant/.storage/lovelace
ha-api duplicates /homeassistant
ha-api areas
ha-api version

# Live Core check and hot-reload without restarting HA
ha-api check
ha-api reload automations # or: scripts, scenes, helpers, templates, lovelace, all

# Optional allowlisted app (add-on) inspection/control (requires `allowed_apps`)
ha-api app list
ha-api app logs 5c53de3b_esphome --tail 50
```

## Built-in Skills & Token-Efficient Workflows

The harness includes 10 dedicated skills optimized for low-token, single-turn execution:
- **`ha-device-control`**: Fast toggles, service calls, battery level checks, unavailable device scans.
- **`ha-notifications`**: Telegram bot (HA 2026.11+ UI notify entities) and Mobile App push alert dispatching.
- **`ha-helpers`**: Creating and configuring helpers and modern `template:` entities (`references/templates.md`) with zero-restart reload.
- **`ha-automations`**: Modern automations, blueprints (`references/blueprints.md`), and AI/Assist patterns (`references/ai-and-assist.md`).
- **`ha-dashboards`**: Lovelace Sections views, Tile cards, `perform-action`, `grid_options`, and safe editing guidance.
- **`ha-diagnostics`**: Journal-first logs, Settings → Repairs, post-outage network triage, and SQLite health audits.
- **`ha-check`**: End-to-end offline YAML, structure, dashboard, and live config validation.
- **`ha-upgrade`**: Version-gated migration plans and pre-upgrade breaking-change previews (`--ha-version=<latest>`).
- **`ha-find-duplicates`**: Canonical exact/near duplicate clustering and trigger-conflict detection.
- **`ha-suggestions`**: Read-only smart home advisor using live entities, areas, floors, and labels.

## Recommended Slash Commands & Shortcuts

Inside the `agy` CLI, use these shortcuts or prompt patterns for immediate, low-cost execution:
- `/toggle <entity_id>`: Instantly toggles an entity (0 tokens).
- `/status [filter]`: Displays a compact summary of matching entities (0 tokens).
- `/debug [integration]`: Tails only the relevant error log entries for that integration (0 tokens).
- `/health`: Runs the full HA health & diagnostics report (0 tokens).
- `/offline`: Groups unavailable/unknown entities by integration safely (0 tokens).
- `/areas`: Displays safe area, floor, and entity counts (0 tokens).
- `/check [path]`: Runs offline HA 2026 YAML & structure validation (0 tokens when clean; 1-turn analysis on findings).
- `/duplicates [path]`: Detects duplicate or conflicting automations/scripts (0 tokens when clean).
- `/helper <type> <name>`: Scaffolds and reloads an input helper without restart.
- `/reload [target]`: Hot-reloads automations, scripts, scenes, helpers, templates, or lovelace (0 tokens).

To reduce token costs by up to 70-80%, the add-on defaults to `default_model: cheapest` and `default_effort: low`, automatically selecting the lowest-cost available model at startup (and self-healing if a previously selected model is retired). Only escalate to larger models or higher effort for intricate blueprints or complex Jinja2 architecture.

## Multiple Sessions

When `use_tmux` is enabled (the default), a **Session Tab Bar** appears at the top of the terminal so you can run multiple independent, persistent Antigravity (`agy`) sessions side by side:

- **Create (`+ New`)**: Starts a new persistent `tmux` session running `agy` (`session-2`, `session-3`, etc.) and switches straight into it. Every new session automatically inherits your configured `default_model` / `default_effort` policy and mobile scroll controls.
- **Switch Independently**: Click or tap any tab to switch sessions. Different browser tabs and devices (desktop, phone, tablet) can view different sessions simultaneously, and each browser remembers and reconnects to its last-used session (defaulting to `antigravity`).
- **Rename (`✎` or double-click a tab)**: Give sessions descriptive names such as `dashboards`, `automations`, or `diagnostics`.
- **Close (`×`)**: Terminates a session after confirmation while leaving all other sessions running untouched.
- **Live Sync**: Active sessions sync automatically across all open devices every few seconds.

## Scrolling & Mobile Terminal Controls

The terminal retains up to **50,000 lines** of conversation and command history (both with `use_tmux: true` and `use_tmux: false`):

- **Desktop**: Use your mouse wheel or trackpad to scroll up through earlier prompts and full YAML diffs; scrolling back down to the bottom automatically exits scroll mode (`SCROLL` badge in the status bar disappears). Hold `Option` (macOS) or `Shift` (Windows/Linux) while dragging to select text natively, or drag normally to copy via OSC 52.
- **Mobile Touch & Zoom**: Swipe up/down with one finger to scroll smoothly (swiping down to read older output automatically hides the on-screen keyboard so more lines fit on screen). Mobile devices default to a compact `11px` font size and remember your zoom preference per device.
- **Floating Controls (`↕`)**: Use the collapsible top-right toolbar for **Page Up (`▲`)**, **Page Down (`▼`)**, **Jump to Bottom (`⤓`)**, **Redraw (`⟳`)**, **Zoom (`A−`/`A+`)**, **`Ctrl+O`** (expand/collapse tool and diff output inside `agy`), **`⇧Tab`**, **`Esc`**, arrow/Enter keys, and keyboard toggle (`⌨`). When supported by the browser/WebView (secure context + Web Speech API), an optional **Voice Dictation (`🎤`)** button also appears to insert transcribed text without auto-sending (right-click or long-press to choose language; auto-hidden on unsupported WebViews or plain HTTP LAN connections).

## Approval Push Notifications (Away-Only)

Configure one or more `notify.*` services in `notify_services` (for example `notify.mobile_app_your_phone`) to receive a Home Assistant push notification **only** when:

1. Antigravity (`agy`) is actively waiting for your approval (`tool_confirmation_pending: true` reported via `agy`'s `statusLine` hook with `stack_with_default: true` and zero visual change), **and**
2. No open browser or Home Assistant Companion App view is currently focused on the Antigravity terminal (tracked live via `/api/presence`).

Companion App services (`mobile_app_*`) automatically include `clickAction` / `url` deep-links back to the Antigravity sidebar panel and per-conversation deduplication tags so repeated state updates never spam your phone.

## Restoring Automatic Backups

Whenever Antigravity edits an existing file in `/homeassistant`, a timestamped backup is automatically saved to `/data/backups/<YYYY-MM-DD>/` inside the add-on container before the edit is applied.
