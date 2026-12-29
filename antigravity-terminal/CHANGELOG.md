# Changelog

## 1.0.8

- **Security Hardening & Harness Improvements** *(inspired by [`BarYamin/antigravity-mobile-addon`](https://github.com/BarYamin/antigravity-mobile-addon) — thank you for the ideas and MIT-licensed upstream watcher pattern!)*:
  - **Hardened `pre_edit_backup.sh`**: Canonicalizes paths (`realpath -m` with Python fallback) before matching protected files, extends `force_ask` protection to `.storage/auth` and `.storage/auth_provider*`, locks `/data/backups` to `0700` with `umask 077` copies, and never copies `secrets.yaml`, `.storage/auth*`, `antigravity-oauth-token`, or `options.json` into backups.
  - **Token & Input Hardening (`ha-api` & `session_start.sh`)**: Passes `SUPERVISOR_TOKEN` to `curl` via `-K <(...)` instead of `-H` command-line arguments so tokens never appear in process listings, and validates dotted `entity_id` / `domain.service` identifiers (`validate_dotted_id`) in `toggle`, `quick-call`, `state`, and `call`.
  - **Allowlisted `ha-api app` Commands**: Added opt-in `allowed_apps` add-on option (default `[]` / off) gating `ha-api app <list|info|logs|start|stop|restart> [slug]`, returning only `option_keys` (never option values) from `info`, capping `--tail` at `200`, rejecting self-slug (`antigravity_terminal`), and redacting `Bearer` tokens, `/private_*` paths, and sensitive query parameters from logs.
  - **Environment & Container Hardening (`00-setup-antigravity.sh` & `Dockerfile`)**: Shell-escaped (`printf '%q'`) and wrote `/etc/profile.d/antigravity-ha.sh` atomically with `umask 077` / `chmod 600`; set `chmod 700 /data/backups`; pinned `YQ_VERSION=v4.45.4`, `yamllint==1.37.1`, and `requests==2.32.3` in `Dockerfile`.
  - **Nested `sbox` Sandbox Fix (`enableTerminalSandbox: false`)**: Automatically ensures `"enableTerminalSandbox": false` in `/data/.gemini/antigravity-cli/settings.json` (atomic `0o600` write preserving existing keys) because HA OS Docker AppArmor/seccomp blocks nested user namespaces.
  - **Ingress Peer-IP Filtering & Headers (`agy-session-proxy`)**: Enforces Home Assistant Ingress peer-IP allowlisting (`172.30.32.2` and loopback) on HTTP and WebSocket upgrade requests when `SUPERVISOR_TOKEN` is set (overridable with `AGY_ALLOW_ANY_PEER=true`), and adds `X-Content-Type-Options: nosniff` to API and proxied HTTP responses.
  - **URL Scheme Validation (`agy-ttyd-helper.js`)**: Restricts `openUrlSafely()` strictly to `http://` and `https://` URLs.
  - **`GEMINI.md` File Reference Rule**: Formats workspace/add-on/config file references as inline code rather than unreachable browser `file://` links.
- **Optional Browser Voice Dictation (`agy-ttyd-helper.js`)**:
  - Added an opt-in, zero-dependency **`🎤`** voice dictation button in the floating terminal toolbar when supported by the browser/WebView (secure context + `SpeechRecognition` / `webkitSpeechRecognition`; cleanly auto-hidden on unsupported WebViews or plain HTTP LAN connections).
  - Supports continuous dictation with live interim preview pill, 4s post-speech silence auto-pause, right-click / long-press language selector (`agy_voice_lang` in `localStorage`), automatic stop on tab hide, and clear error toasts. Transcribed text is inserted into the terminal without `\r` (never auto-sends).
- **Automated Upstream `agy` Release Watcher** *(adapted from [`BarYamin/antigravity-mobile-addon`](https://github.com/BarYamin/antigravity-mobile-addon))*:
  - Added `.github/workflows/watch-agy-upstream.yml`, `.github/scripts/probe_agy_upstream.py`, and `.github/agy-baseline.json` (`1.6.5`) to check Google's `agy` release manifest daily, verify SHA-512, diff CLI/ACP flags and changelog highlights unauthenticated, and open a deduplicated GitHub tracking issue on new releases.
  - Extended `.github/workflows/ci.yml` syntax checks to cover `.github/scripts/probe_agy_upstream.py`, `agy-approval-notifier`, and `agy-session-proxy`.
- **Away-Only Approval Push Notifications** *(notification & Companion App deep-link concept inspired by [`BarYamin/antigravity-mobile-addon`](https://github.com/BarYamin/antigravity-mobile-addon))*:
  - Added opt-in `notify_services` (`[]`) and `notify_title` (`"Antigravity"`) add-on options.
  - Added `/api/presence` focus tracking in `agy-session-proxy` and a lightweight `visibilitychange`/`focus`/`blur`/`pagehide` + `sendBeacon` presence reporter in `agy-ttyd-helper.js`.
  - Added `/usr/local/bin/agy-approval-notifier` (wired safely into `agy`'s `statusLine` with `stack_with_default: true` and empty stdout in `00-setup-antigravity.sh` without overwriting user-custom statuslines) to send deduplicated, secret-redacted HA notifications **only** when `tool_confirmation_pending` is `true` AND no client is focused on the Antigravity terminal.

## 1.0.7

- **Multiple Persistent Antigravity Sessions**:
  - Added a local Node.js session manager & HTTP/WebSocket reverse proxy (`agy-session-proxy`) on Ingress port `7681` forwarding to `ttyd --url-arg` on `127.0.0.1:7682`, exposing `/api/sessions` for creating, listing, renaming, and closing independent `tmux` sessions with zero extra add-on configuration options.
  - Added a responsive **Session Tab Bar** at the top of the web terminal (`+ New`, switch tabs, double-click or `✎` to rename, `×` to close with an in-DOM confirmation modal compatible with Home Assistant Companion App iframes) that syncs live across desktop and mobile devices.
  - Each browser/device automatically reconnects to its own last-used session (defaulting to `antigravity`) and can switch sessions independently without forcing other tabs or devices to switch.
  - Enabled `set -g window-size latest` and width-adaptive session name display (`[Antigravity: #S]` / `[#S]`) in `tmux`, and updated `agy-login-url` and `login-url-watcher` to scan OAuth login URLs across all active sessions.
- **Full `v1.0.6` Scroll Stability & Cheapest-Model Compatibility**:
  - Preserved `rendererType=canvas`, `scrollback=1000` (in `tmux` mode) / `50000` (direct mode), throttled mobile wheel events, deferred keyboard dismiss, `visualViewport` resize debounce, `⟳` Redraw button, `tmux-256color`, and `escape-time 10` across every session, and tuned session-bar resize triggering to avoid resize storms or stale canvas frames.
  - Preserved `agy-select-model` inside `agy-entrypoint` so every newly spawned session automatically inherits the configured `default_model` / `default_effort` policy (`cheapest` / `low` by default).
- **Fixed `agy-select-model` & Effort Flag Compatibility (Antigravity CLI `1.6.2+`)**:
  - Updated `agy models` parser to handle tab-separated `<slug>\t<Display Label>` lines (stripping ANSI/spinner output) and hyphenated effort suffixes (`-low`, `-medium`, `-high`, `-xhigh`), preferring **Gemini Helium** ahead of Hydrogen, skipping `legacy` entries, placing unclassified future Gemini models ahead of known mid/frontier tiers (`neon`/`pro`/`carbon`/`argon`/`opus`), and falling back to `medium` (never `high`) when `low` isn't available for the cheapest model.
  - Saved the exact display label (e.g., `"Gemini Helium (Low)"`) to `settings.json["model"]` and removed legacy unsupported `"effort"` keys so `agy` no longer warns `"is no longer available"` and falls back to `Gemini Neon (High)`.
  - Updated `agy-entrypoint` to call `agy-select-model --sync-settings --print-fields` once and omit conflicting `--effort` flags when the selected `--model` slug already encodes its effort level; increased `agy models` timeout from `5s` to `12s`.
- **Upgraded `ha-diagnostics` Skill & `ha-api` (HAOS 2026.12+ Journal Logs & Power-Outage Recovery)**:
  - Updated `ha-diagnostics/SKILL.md` and `ha_health_report.sh` for journal-first logging (`duplicate_log_file: false`), host network/DHCP/add-on mass-outage triage, safe credential-free integration grouping, and config-entry hot-reloading without restarting Core.
  - Added `harness/skills/ha-diagnostics/scripts/ha_offline_summary.sh` to group unavailable/unknown entities by integration using only safe `.storage/core.config_entries` metadata (`entry_id`, `domain`, `title`).
  - Upgraded `ha-api` with `set -eo pipefail` (preventing `| jq` from masking HTTP 4xx/5xx errors), automatic `ha core logs` fallback when `/api/error_log` returns empty, and `ha-api reload-entry <entry_id>` with explicit HTTP status verification.
- **HA 2026 Validation Engine, New Skills & Hook Optimizations** *(inspired by [`ESJavadex/claude-homeassistant-plugins`](https://github.com/ESJavadex/claude-homeassistant-plugins) — huge thanks to Javier Santos / `@ESJavadex` for the inspiration and MIT-licensed validation patterns!)*:
  - **HA 2026.11 Syntax Modernization & Bug Fixes**: Fixed `choose:` branch schema (`actions:` → `sequence:`) in `ha-automations/SKILL.md`; modernized `ha-dashboards/SKILL.md` (`perform-action`, `type: heading` sections, 2026.2 `lovelace:` registration, and safe storage-dashboard guidance instead of live `.storage` edits); replaced removed `notify: platform: telegram` YAML in `ha-notifications/SKILL.md` with HA 2026.11+ UI notify entities; updated `ha-diagnostics/SKILL.md` (Settings → Repairs, `ha apps`, Probatio validation engine notes, `logger.set_level`, `stored_traces`); and expanded `rules/ha-yaml-standards.md` and `GEMINI.md` with version-gating and safe-edit rules.
  - **Offline HA-Tag-Aware Python Validators (`harness/scripts/`)**: Added MIT-attributed `ha_yaml.py`, `validate_yaml.py`, `lovelace_validator.py`, `check_config.py`, and `find_duplicates.py` supporting `!include*`/`!secret`/`!input`/`!env_var`/ESPHome tags, duplicate key detection, `.HA_VERSION` gating + `--ha-version` upgrade previews, automatic credential redaction, imported blueprint separation, canonical old/new duplicate detection, and human-readable `where` breadcrumbs for `.storage/lovelace*` JSON dashboards.
  - **Live `PostToolUse` Validator Hook**: Replaced the no-op `post_edit_check.sh` stub with `post_edit_validate.py` (using Antigravity's `overwriteResult` contract to surface syntax/HA 2026/dashboard issues in the same turn with redacted output, while returning `{}` for zero token overhead when clean).
  - **Expanded Offline & Live `ha-api` CLI**: Added token-free/network-free offline commands (`validate`, `validate-dashboard`, `duplicates`, `areas`, `registry`), added `version`, expanded `reload` (`templates`, `lovelace`, `input_datetime`, `input_button`, `counter`, `schedule`), and eliminated `eval` in `ha-api states`.
  - **4 New Skills & Progressive 2026 References**: Added `ha-check`, `ha-upgrade`, `ha-find-duplicates`, and `ha-suggestions` skills plus `ha-helpers/references/templates.md`, `ha-automations/references/blueprints.md`, and `ha-automations/references/ai-and-assist.md`.
  - **Faster Lifecycle Hooks & New Router Shortcuts**: Fixed `session_start.sh` cache timestamp backdating so the warmed entity cache is actually reused for its full TTL; gated `user_prompt_router.sh` on `invocationNum == 0` with `.lastUserInput` fast path; and added `/health`, `/offline`, `/areas`, `/check`, and `/duplicates` shortcuts (0 tokens when clean, 1-turn pre-computed injection when findings exist).
- **Security & Robustness Hardening**:
  - Enforced exact `tmux` target matching (`=name`) in `agy-session-proxy`, `agy-entrypoint`, `agy-login-url`, and `login-url-watcher` to prevent prefix-matching and TOCTOU bugs.
  - Added a configurable concurrent session cap (`AGY_MAX_SESSIONS`, default `10`) in both `agy-session-proxy` (`429`) and `agy-entrypoint`.
  - Hardened `agy-session-proxy` with `Content-Type: application/json` enforcement on `POST`/`PATCH` (`415`), `Upgrade: websocket` validation (`400`), upstream request cleanup on client abort, and sanitized `500` error responses (internal details logged to `stderr`).
  - Piped multi-session pane captures to Python via `stdin` in `agy-login-url` to avoid `ARG_MAX` limits.

## 1.0.6

- **Android & iPhone (iOS) Scroll Stability Fixes**:
  - Switched `ttyd` from the default WebGL renderer to `-t rendererType=canvas` to eliminate mobile WebView/WKWebView `DECSTBM` scroll-region repaint glitches, and reduced client `xterm.js` scrollback to `1000` when `use_tmux: true` (while preserving `tmux`'s full `50000`-line server-side history and keeping `50000` for non-`tmux` sessions).
  - Rate-limited and capped synthetic `tmux` wheel events during mobile touch dragging and momentum flicks (`TMUX_WHEEL_THROTTLE_MS = 40`, max 2 ticks/step) with gentler momentum decay in `tmux` mode.
  - Deferred soft-keyboard auto-dismiss until `touchend` (with `visualViewport` keyboard detection and a 150ms debounced resize listener) and applied `touch-action: none` on `.xterm, .xterm-screen` so scrolling never triggers mid-drag `SIGWINCH` resize storms or iOS rubber-banding.
  - Upgraded `tmux` config to `default-terminal "tmux-256color"`, `escape-time 10`, binary-nested `#{||:#{alternate_on},#{||:#{pane_in_mode},#{mouse_any_flag}}}` wheel guards, width-adaptive `status-left`/`status-right` for narrow phone screens, and added a dedicated `User3` redraw binding with a **`⟳` Redraw** button in the floating toolbar (plus automatic `term.refresh()` on `⤓` Jump to Bottom).
- **Automatic Cheapest-Model Selection (`Low` Effort)**:
  - Added `default_model` (default: `"cheapest"`) and `default_effort` (default: `"low"`) add-on configuration options.
  - Added `/usr/local/bin/agy-select-model` to query `agy models`, rank available models by cost tier (Lite/Nano → Hydrogen → Flash/Helium/Mini → Neon/Pro → Carbon/Ultra/Opus), skip `Orchestrator` and deprecated entries, sync `~/.gemini/antigravity-cli/settings.json` atomically, and automatically heal retired/non-existent pinned models back to the cheapest available option.

## 1.0.5

- **50,000-Line Terminal Scrollback (`tmux` & Direct Sessions)**:
  - Enabled `tmux` mouse scrolling (`set -g mouse on`) with auto-exiting `copy-mode -e` (3 lines per tick), a visible amber `SCROLL` status bar indicator (`#{pane_in_mode}`), dedicated non-leaking paging `user-keys`, and OSC 52 drag-to-copy (`MouseDragEnd1Pane` -> `copy-pipe-and-cancel`).
  - Added `-t scrollback=50000` and `-t disableResizeOverlay=true` to `ttyd` so non-`tmux` sessions also keep 50,000 lines of scrollback without resize overlay flicker.
- **Mobile Touch Scrolling, Responsive Zoom & Floating Controls**:
  - Added single-finger mobile touch scrolling with momentum inertia, Home Assistant Companion App pull-to-refresh prevention (`overscroll-behavior: none`), and soft-keyboard auto-dismiss on deliberate upward scroll.
  - Added responsive per-device font sizing (auto-defaults to `11px` on mobile viewports vs. `14px` on desktop) and live `A−` / `A+` zoom persisted in `localStorage`.
  - Added a collapsible, focus-preserving floating toolbar (`↕`) with Page Up (`▲`), Page Down (`▼`), Jump to Bottom (`⤓`), Zoom (`A−`/`A+`), and mobile TUI shortcuts (`Ctrl+O` expand/collapse details, `⇧Tab`, `Esc`, `↑`/`↓`/`↵`, `⌨`).
  - Preserved one-click/tap opening of single-line and multi-line wrapped OAuth links inside `tmux` mouse mode.
- **Concise Pre-Approval Summaries (`GEMINI.md`)**: Instructs Antigravity to print a brief 3–6 bullet summary (target file, entity/automation name, and trigger/condition/action changes) right before requesting YAML or dashboard edit confirmation.

## 1.0.4

- **PreInvocation Prompt Router**: Added zero-token shortcut routing via lifecycle hook (`user_prompt_router.sh`) that intercepts trivial operations (`/toggle`, `toggle`, `/reload`, `reload`, `/status`, `/debug`, `turn on/off`) and executes them directly via `ha-api`, burning 0 LLM tokens and returning instant responses.
- **New Modular Skills**:
  - `ha-device-control`: Quick toggles, parameter calls, system-wide battery level checks, and offline entity discovery.
  - `ha-notifications`: Telegram bot alerts, photo snapshot sending, and actionable companion push notifications.
  - `ha-helpers`: Creation and management of `input_boolean`, `input_select`, `input_number`, and `timer` helpers with instant zero-restart reload.
- **Enhanced Core Skills**: Upgraded `ha-automations`, `ha-dashboards`, and `ha-diagnostics` with pre-packaged recipes, compact table outputs, and targeted integration log filtering.
- **`ha-api` Optimizations**:
  - Added direct `toggle <entity_id>` and `quick-call <domain.service> [entity_id]`.
  - Added `--compact` flag to `ha-api states` (outputs only entity ID and state).
  - Added `--tail` and `--level` flags to `ha-api logs`.
  - Added persistent local entity cache at `/tmp/ha_entity_cache.tsv` warmed at session startup.

## 1.0.3

- Corrected Home Assistant configuration path from `/config` to `/homeassistant` across `GEMINI.md`, skills (`ha-automations`, `ha-dashboards`, `ha-diagnostics`), rules, and hooks, aligning with modern Home Assistant `homeassistant_config:rw` mount layout (with a `/config` symlink for backward compatibility).
- Fixed `ha-api states` failure on systems missing `column` by adding resilient TSV table formatting with `awk`/`printf` fallback and bundling `bsdextrautils` in `Dockerfile`.
- Added sandbox execution rule in `GEMINI.md` instructing Antigravity to run `ha-api` and `ha` commands with `BypassSandbox: true` immediately, eliminating sandbox socket resets and duplicate retry prompts.
- Added custom **Antigravity sidebar icon** (`agy:antigravity` vector arch logo) in the Home Assistant sidebar via both same-origin Ingress injection and automatic Lovelace frontend module registration (`/local/agy-ha-sidebar-icon.js`).
- Migrated container build parameters (`FROM` multi-arch base image selection and OCI `LABEL` metadata) directly into `Dockerfile` and removed the deprecated `build.yaml` file.
- Updated `config.yaml` folder mapping from legacy `addon_config:rw` to `app_config:rw` for Home Assistant 2026 Supervisor compatibility.

## 1.0.2

- Reverted browser auto-open (`xdg-open` / `$BROWSER`) and auto-copy-on-select behaviors that caused the CLI OAuth flow and Home Assistant UI to stall.
- Fixed Google OAuth authentication URL truncation in the web terminal (inspired by `heytcass/home-assistant-addons#122`):
  - Reconstructs hard-wrapped multi-line OAuth URLs in `ttyd` so clicking directly on any wrapped line of the URL in the terminal opens the complete, unbroken authorization link.
  - Added `agy-login-url` and background `login-url-watcher` to reassemble wrapped OAuth URLs from the `tmux` pane and deliver a clickable **"Antigravity login"** persistent notification in Home Assistant (clearing stale notifications on startup and after login).
- Added focus-preserving OSC 52 clipboard support (`registerOscHandler(52, ...)`) and explicit `Cmd+C` / `Ctrl+Shift+C` copy support with plain-HTTP fallback (`document.execCommand('copy')`).
- Moved Antigravity CLI auto-update checks to the background with closed `stdin` so add-on startup never blocks.

## 1.0.1

- Disabled `tmux` mouse-capture (`set -g mouse off`) so browser mouse selection works natively in `xterm.js`.
- Fixed terminal `fontFamily` configuration in `ttyd` that caused fallback serif rendering, wide character spacing, and right-edge line clipping.

## 1.0.0

- Initial release of **Antigravity Terminal** for Home Assistant.
- Integrated `ttyd` web terminal with Ingress and persistent `tmux` session support.
- Added automatic installation and update support for Google Antigravity CLI (`agy`).
- Bundled the **Home Assistant Antigravity Harness** (`~/.gemini/config/`):
  - `GEMINI.md` and `rules/ha-yaml-standards.md` for modern HA 2025/2026 YAML & Jinja2 best practices.
  - `ha-automations`, `ha-dashboards`, and `ha-diagnostics` skills.
  - `hooks.json` with `SessionStart` live HA metadata injection and `PreToolUse` automatic file backups (`/data/backups/`).
- Added `ha-api` CLI helper and official `ha` Supervisor CLI for live entity, service, template, and reload operations.
