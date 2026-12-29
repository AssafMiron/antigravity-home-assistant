#!/usr/bin/with-contenv bashio
# ==============================================================================
# Home Assistant Add-on: Antigravity Terminal
# Configures persistent storage, installs/updates Antigravity CLI (`agy`),
# and links the Home Assistant harness into ~/.gemini/config/
# ==============================================================================

bashio::log.info "Initializing Antigravity Terminal for Home Assistant..."

# 1. Set up persistent directories on /data
mkdir -p /data/.gemini/config
mkdir -p /data/.gemini/antigravity-cli
mkdir -p /data/.local/bin
mkdir -p /data/backups
chmod 700 /data/backups
mkdir -p /root/.local

# Link /root/.gemini and /root/.local/bin to persistent /data storage
if [ ! -L /root/.gemini ]; then
    rm -rf /root/.gemini
    ln -s /data/.gemini /root/.gemini
fi

if [ ! -L /root/.local/bin ]; then
    if [ -d /root/.local/bin ]; then
        cp -rn /root/.local/bin/* /data/.local/bin/ 2>/dev/null || true
        rm -rf /root/.local/bin
    fi
    ln -s /data/.local/bin /root/.local/bin
fi

# 2. Install or update Antigravity CLI (`agy`) without blocking stdin or boot
install_agy_safely() {
    local installer
    installer=$(mktemp /tmp/agy-install.XXXXXX.sh)
    if curl -fsSL --connect-timeout 10 https://antigravity.google/cli/install.sh -o "${installer}" \
        && timeout 60 bash "${installer}" </dev/null >/dev/null 2>&1; then
        rm -f "${installer}"
        return 0
    fi
    rm -f "${installer}"
    return 1
}

AGY_AUTO_UPDATE=$(bashio::config 'agy_auto_update')
if [ ! -x "/root/.local/bin/agy" ] && ! command -v agy >/dev/null 2>&1; then
    bashio::log.info "Installing Google Antigravity CLI (agy)..."
    if install_agy_safely; then
        bashio::log.info "Antigravity CLI installed successfully."
    else
        bashio::log.warning "Could not download Antigravity CLI at startup. You can install it manually inside the terminal."
    fi
elif [ "${AGY_AUTO_UPDATE}" = "true" ]; then
    bashio::log.info "Checking for Antigravity CLI updates in background..."
    (install_agy_safely || true) </dev/null >/dev/null 2>&1 &
fi

# 3. Install the Home Assistant Harness into ~/.gemini/config/
# Using ~/.gemini/config keeps /config clean while allowing user overrides in /config/.agents/
bashio::log.info "Installing Home Assistant Harness into ~/.gemini/config/..."
mkdir -p /root/.gemini/config/rules
mkdir -p /root/.gemini/config/skills
mkdir -p /root/.gemini/config/hooks
mkdir -p /root/.gemini/config/scripts

cp -rf /opt/ha-agy-harness/GEMINI.md /root/.gemini/config/GEMINI.md
cp -rf /opt/ha-agy-harness/rules/* /root/.gemini/config/rules/
cp -rf /opt/ha-agy-harness/skills/* /root/.gemini/config/skills/
cp -rf /opt/ha-agy-harness/hooks/* /root/.gemini/config/hooks/
cp -rf /opt/ha-agy-harness/scripts/* /root/.gemini/config/scripts/
chmod +x /root/.gemini/config/hooks/*.sh /root/.gemini/config/hooks/*.py /root/.gemini/config/scripts/*.py

# Enable or disable safety hooks based on add-on configuration
ENABLE_HOOKS=$(bashio::config 'enable_safety_hooks')
if [ "${ENABLE_HOOKS}" = "true" ]; then
    cp -f /opt/ha-agy-harness/hooks.json /root/.gemini/config/hooks.json
    bashio::log.info "Home Assistant safety & validation hooks enabled."
else
    rm -f /root/.gemini/config/hooks.json
    bashio::log.info "Home Assistant safety hooks disabled by configuration."
fi

# 4. Configure environment variables for interactive shells and tmux
GEMINI_API_KEY_VAL=$(bashio::config 'gemini_api_key')
AUTO_BACKUP_VAL=$(bashio::config 'auto_backup_before_edit')
EXEC_MODE_VAL=$(bashio::config 'execution_mode')
DEFAULT_MODEL_VAL=$(bashio::config 'default_model')
DEFAULT_EFFORT_VAL=$(bashio::config 'default_effort')
WORK_DIR_VAL=$(bashio::config 'working_directory')
AUTO_LAUNCH_VAL=$(bashio::config 'auto_launch_agy')
USE_TMUX_VAL=$(bashio::config 'use_tmux')

# Ensure live Home Assistant config mount (/homeassistant) is used and symlink /config for compatibility
if [ -d "/homeassistant" ]; then
    if [ ! -e "/config" ]; then
        ln -s /homeassistant /config 2>/dev/null || true
    elif [ -d "/config" ] && [ ! -f "/config/configuration.yaml" ]; then
        rmdir /config 2>/dev/null && ln -s /homeassistant /config 2>/dev/null || true
    fi
    if [ "${WORK_DIR_VAL}" = "/config" ] && [ ! -f "/config/configuration.yaml" ]; then
        WORK_DIR_VAL="/homeassistant"
    fi
fi

(
    umask 077
    {
        echo 'export PATH="/root/.local/bin:/usr/local/bin:${PATH}"'
        printf 'export SUPERVISOR_TOKEN=%q\n' "${SUPERVISOR_TOKEN:-}"
        printf 'export HASSIO_TOKEN=%q\n' "${SUPERVISOR_TOKEN:-}"
        printf 'export HA_AUTO_BACKUP=%q\n' "${AUTO_BACKUP_VAL}"
        printf 'export AGY_DEFAULT_MODE=%q\n' "${EXEC_MODE_VAL}"
        printf 'export AGY_DEFAULT_MODEL=%q\n' "${DEFAULT_MODEL_VAL}"
        printf 'export AGY_DEFAULT_EFFORT=%q\n' "${DEFAULT_EFFORT_VAL}"
        printf 'export AGY_WORK_DIR=%q\n' "${WORK_DIR_VAL}"
        printf 'export AGY_AUTO_LAUNCH=%q\n' "${AUTO_LAUNCH_VAL}"
        printf 'export AGY_USE_TMUX=%q\n' "${USE_TMUX_VAL}"
        if [ -n "${GEMINI_API_KEY_VAL}" ] && [ "${GEMINI_API_KEY_VAL}" != "null" ]; then
            printf 'export GEMINI_API_KEY=%q\n' "${GEMINI_API_KEY_VAL}"
        fi
    } > /etc/profile.d/antigravity-ha.sh.tmp
    chmod 600 /etc/profile.d/antigravity-ha.sh.tmp
    mv -f /etc/profile.d/antigravity-ha.sh.tmp /etc/profile.d/antigravity-ha.sh
)

if [ -n "${GEMINI_API_KEY_VAL}" ] && [ "${GEMINI_API_KEY_VAL}" != "null" ]; then
    bashio::log.info "Configured GEMINI_API_KEY from add-on settings."
else
    bashio::log.info "No GEMINI_API_KEY set in options; using interactive Google OAuth login in terminal."
fi

# Disable nested `sbox` terminal sandbox inside the HA Docker container
# (HA OS AppArmor/seccomp blocks nested user namespaces and causes socket resets)
# and wire optional away-only approval push notifications via `statusLine`.
python3 - <<'PY' || true
import json
import os
from pathlib import Path

cfg_path = Path("/data/.gemini/antigravity-cli/settings.json")
opts_path = Path("/data/options.json")
notifier_cmd = "/usr/local/bin/agy-approval-notifier"

data = {}
if cfg_path.exists():
    try:
        loaded = json.loads(cfg_path.read_text(encoding="utf-8"))
        if isinstance(loaded, dict):
            data = loaded
    except Exception:
        data = {}

changed = False
if data.get("enableTerminalSandbox") is not False:
    data["enableTerminalSandbox"] = False
    changed = True

notify_services = []
if opts_path.exists():
    try:
        opts = json.loads(opts_path.read_text(encoding="utf-8"))
        if isinstance(opts, dict) and isinstance(opts.get("notify_services"), list):
            notify_services = [s for s in opts["notify_services"] if isinstance(s, str) and s.strip()]
    except Exception:
        notify_services = []

current_sl = data.get("statusLine")
if notify_services:
    desired_sl = {
        "type": "command",
        "command": notifier_cmd,
        "enabled": True,
        "padding": 0,
        "stack_with_default": True,
    }
    if not isinstance(current_sl, dict) or current_sl.get("command") == notifier_cmd:
        if current_sl != desired_sl:
            data["statusLine"] = desired_sl
            changed = True
else:
    if isinstance(current_sl, dict) and current_sl.get("command") == notifier_cmd:
        data.pop("statusLine", None)
        changed = True

if changed:
    cfg_path.parent.mkdir(parents=True, exist_ok=True)
    tmp_path = cfg_path.with_suffix(".json.tmp")
    fd = os.open(tmp_path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            f.write(json.dumps(data, indent=2) + "\n")
    except BaseException:
        tmp_path.unlink(missing_ok=True)
        raise
    os.chmod(tmp_path, 0o600)
    tmp_path.replace(cfg_path)
elif cfg_path.exists():
    os.chmod(cfg_path, 0o600)
PY

# Best-effort sync of default model & effort into agy settings.json (non-blocking if not logged in yet)
if [ -x /usr/local/bin/agy-select-model ]; then
    AGY_DEFAULT_MODEL="${DEFAULT_MODEL_VAL}" AGY_DEFAULT_EFFORT="${DEFAULT_EFFORT_VAL}" \
        /usr/local/bin/agy-select-model --sync-settings >/dev/null 2>&1 || true
fi

# Configure tmux for persistent sessions, 50,000-line auto-exiting scrollback, and OSC 52 clipboard
cat <<EOF > /root/.tmux.conf
set -g mouse on
set -g set-clipboard on
set -g allow-passthrough on
set -as terminal-features ',*:clipboard'
set -ag terminal-overrides ',*:Ms=\E]52;%p1%s;%p2%s\007'
set -g history-limit 50000
set -g window-size latest
set -g default-terminal "tmux-256color"
set -sg escape-time 10

# Auto-exiting scroll/copy mode via mouse wheel or mobile touch gestures (3 lines/tick)
bind -n WheelUpPane if-shell -F -t = "#{||:#{alternate_on},#{||:#{pane_in_mode},#{mouse_any_flag}}}" "send-keys -M" "select-pane -t =; copy-mode -e; send-keys -M"
bind -n WheelDownPane if-shell -F -t = "#{||:#{alternate_on},#{||:#{pane_in_mode},#{mouse_any_flag}}}" "send-keys -M" ""
bind -T copy-mode WheelUpPane select-pane \; send-keys -X -N 3 scroll-up
bind -T copy-mode WheelDownPane select-pane \; send-keys -X -N 3 scroll-down
bind -T copy-mode-vi WheelUpPane select-pane \; send-keys -X -N 3 scroll-up
bind -T copy-mode-vi WheelDownPane select-pane \; send-keys -X -N 3 scroll-down
bind -T copy-mode MouseDragEnd1Pane send-keys -X copy-pipe-and-cancel
bind -T copy-mode-vi MouseDragEnd1Pane send-keys -X copy-pipe-and-cancel

# Dedicated user-keys for web toolbar paging, bottom jump & full redraw without leaking keys into TUI apps
set -s user-keys[0] "\e[998~"
set -s user-keys[1] "\e[997~"
set -s user-keys[2] "\e[999~"
set -s user-keys[3] "\e[996~"
bind -n User0 copy-mode -eu
bind -n User1 if-shell -F "#{pane_in_mode}" "send-keys -X page-down" ""
bind -n User2 if-shell -F "#{pane_in_mode}" "send-keys -X cancel" ""
bind -n User3 if-shell -F "#{pane_in_mode}" "send-keys -X cancel \; refresh-client" "refresh-client"
bind -T copy-mode User0 send-keys -X page-up
bind -T copy-mode User1 send-keys -X page-down
bind -T copy-mode User2 send-keys -X cancel
bind -T copy-mode User3 send-keys -X cancel \; refresh-client
bind -T copy-mode-vi User0 send-keys -X page-up
bind -T copy-mode-vi User1 send-keys -X page-down
bind -T copy-mode-vi User2 send-keys -X cancel
bind -T copy-mode-vi User3 send-keys -X cancel \; refresh-client

set -g status-bg "#1a73e8"
set -g status-fg "#ffffff"
set -g status-left "#{?#{<:#{client_width},70}, [#{=14:session_name}] , [Antigravity: #S] }"
set -g status-left-length 36
set -g status-right-length 45
set -g status-right "#{?pane_in_mode,#[bg=#f0883e fg=#0f1419 bold] SCROLL #[default] ,}#{?#{<:#{client_width},70},%H:%M ,${WORK_DIR_VAL} | %H:%M }"
EOF

bashio::log.info "Antigravity Terminal initialization complete."
