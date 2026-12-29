/**
 * Antigravity Terminal for Home Assistant — Web Terminal Helper
 *
 * Keeps ttyd's built-in page thin and dependency-free while enhancing browser
 * and mobile Home Assistant Ingress usability:
 * 1. Reconstructs multi-line hard-wrapped URLs (such as 400+ char Google OAuth URLs
 *    rendered by `agy`'s TUI) on demand so clicking/tapping ANY line of the wrapped
 *    URL opens the complete, unbroken URL (including inside tmux mouse mode).
 * 2. Handles OSC 52 clipboard writes from tmux / CLI tools (and explicit Cmd+C /
 *    Ctrl+Shift+C copy shortcuts) without stealing focus from the terminal,
 *    with a plain-HTTP fallback and multi-line URL unwrapping.
 * 3. Adds smooth single-finger mobile touch scrolling with momentum inertia,
 *    pull-to-refresh prevention, soft-keyboard auto-dismiss on scroll-up,
 *    responsive per-device font sizing/zoom, and a collapsible floating toolbar
 *    for paging, bottom-jump, zoom, and TUI shortcuts (including Ctrl+O).
 * 4. Adds a multi-session tab bar backed by `/api/sessions` so users can
 *    create, switch, rename, and close independent persistent tmux Antigravity
 *    sessions across desktop and mobile devices.
 */
(function () {
  'use strict';

  const OSC52_MAX = 1000000;
  const BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
  const URL_CONT_REGEX = /^[A-Za-z0-9\-._~:/?#\[\]@!$&'()*+,;=%]+$/;

  const TMUX_USER_KEY_PAGE_UP = '\x1b[998~';
  const TMUX_USER_KEY_PAGE_DOWN = '\x1b[997~';
  const TMUX_USER_KEY_BOTTOM = '\x1b[999~';
  const TMUX_USER_KEY_REFRESH = '\x1b[996~';

  const TMUX_WHEEL_THROTTLE_MS = 40;
  const TMUX_MAX_TICKS_PER_STEP = 2;
  const TMUX_MOMENTUM_MAX_VEL = 1.8;
  const TMUX_MOMENTUM_DECAY = 0.86;
  const TMUX_MOMENTUM_STOP_VEL = 0.15;

  const FONT_SIZE_MIN = 8;
  const FONT_SIZE_MAX = 24;
  const FONT_SIZE_DESKTOP_DEFAULT = 14;
  const FONT_SIZE_MOBILE_DEFAULT = 11;
  const MOBILE_BREAKPOINT_PX = 600;
  const FONT_SIZE_STORAGE_KEY = 'agy_term_font_size';
  const SESSION_STORAGE_KEY = 'agy_active_session';
  const DEFAULT_SESSION_NAME = 'antigravity';
  const SESSION_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,47}$/;
  const SESSION_POLL_MS = 5000;
  const TOUCH_SLOP_PX = 6;
  const KEYBOARD_DISMISS_DRAG_PX = 36;

  let lastOpenedTime = 0;
  let cachedWrappedUrls = [];
  let lastTmuxWheelTime = 0;
  let activeCancelMomentum = null;
  let pendingResizeRafId = 0;
  let viewportResizeTimer = 0;

  // ---------------------------------------------------------------------------
  // 1. Multi-Line Wrapped URL Scanner (on-demand when hovering/clicking links)
  // ---------------------------------------------------------------------------
  function cleanTerminalRow(str) {
    if (!str) return '';
    return str
      .replace(/^[\s│┃║|╭╮╯╰┌┐└┘├┤┬┴┼─━]+/, '')
      .replace(/[\s│┃║|╭╮╯╰┌┐└┘├┤┬┴┼─━]+$/, '');
  }

  function unwrapIfMultilineUrl(text) {
    if (!text) return text;
    const trimmed = text.trim();
    if (!/^https?:\/\//i.test(trimmed)) return text;
    const lines = trimmed
      .split(/\r?\n/)
      .map((l) => cleanTerminalRow(l));
    if (lines.length > 1 && lines.every((l) => l.length > 0 && !/\s/.test(l))) {
      return lines.join('');
    }
    return text;
  }

  function scanBufferForWrappedUrls(term, centerRow) {
    const results = [];
    if (!term || !term.buffer || !term.buffer.active) return results;
    const buf = term.buffer.active;
    const totalLines = buf.length;
    const defaultStart = Math.max(0, totalLines - 150);
    const useWindow = typeof centerRow === 'number' && centerRow < defaultStart;
    const startScan = useWindow ? Math.max(0, centerRow - 30) : defaultStart;
    const endScan = useWindow ? Math.min(totalLines, centerRow + 30) : totalLines;

    for (let r = startScan; r < endScan; r++) {
      const lineObj = buf.getLine(r);
      if (!lineObj) continue;
      const raw = lineObj.translateToString(true);
      const cleaned = cleanTerminalRow(raw);
      const match = cleaned.match(/https?:\/\/[^\s"'<>│┃║|]+/i);
      if (!match) continue;

      const urlStartPart = match[0];
      const endsAtLineEnd = cleaned.endsWith(urlStartPart);
      const parts = [urlStartPart];
      let endRow = r;

      if (endsAtLineEnd && urlStartPart.length >= 30) {
        for (let nextR = r + 1; nextR < Math.min(totalLines, r + 15); nextR++) {
          const nextLineObj = buf.getLine(nextR);
          if (!nextLineObj) break;
          const nextRaw = nextLineObj.translateToString(true);
          const nextClean = cleanTerminalRow(nextRaw);
          if (
            nextClean.length > 0 &&
            !/\s/.test(nextClean) &&
            URL_CONT_REGEX.test(nextClean) &&
            !/^https?:\/\//i.test(nextClean)
          ) {
            parts.push(nextClean);
            endRow = nextR;
            if (nextClean.length < 30) {
              break;
            }
          } else {
            break;
          }
        }
      }

      const fullUrl = parts.join('');
      results.push({
        fullUrl,
        firstLineUrl: urlStartPart,
        startRow: r,
        endRow,
      });

      r = endRow;
    }

    cachedWrappedUrls = results;
    return results;
  }

  function resolveFullUrl(candidateUrl) {
    if (!candidateUrl || typeof candidateUrl !== 'string') return candidateUrl;
    const trimmed = candidateUrl.trim();

    const term = window.term;
    const wrappedList = term ? scanBufferForWrappedUrls(term) : cachedWrappedUrls;
    for (const item of wrappedList) {
      if (
        item.fullUrl.startsWith(trimmed) ||
        item.firstLineUrl === trimmed ||
        item.fullUrl.includes(trimmed)
      ) {
        return item.fullUrl;
      }
    }
    return trimmed;
  }

  // Intercept window.open so ttyd's built-in @xterm/addon-web-links
  // (`const newWindow = window.open(); newWindow.opener = null; newWindow.location.href = uri;`)
  // opens the full unwrapped URL without creating an about:blank tab or a Window Proxy.
  const origWindowOpen = window.open ? window.open.bind(window) : null;

  function openUrlSafely(url, target, features) {
    if (!url || typeof url !== 'string') return null;
    const now = Date.now();
    if (now - lastOpenedTime < 500) return null;
    lastOpenedTime = now;
    const fullUrl = resolveFullUrl(url);
    if (!/^https?:\/\//i.test(fullUrl)) return null;
    if (origWindowOpen) {
      return origWindowOpen(fullUrl, target || '_blank', features || 'noopener,noreferrer');
    }
    return null;
  }

  if (origWindowOpen) {
    window.open = function (url, target, features) {
      if (url && typeof url === 'string') {
        return openUrlSafely(url, target, features);
      }

      const loc = {};
      Object.defineProperty(loc, 'href', {
        configurable: true,
        set(uri) {
          openUrlSafely(uri, target, features);
        },
        get() {
          return '';
        },
      });
      return { opener: null, location: loc };
    };
  }

  // ---------------------------------------------------------------------------
  // 2. Focus-Preserving Clipboard Support (OSC 52 & Explicit Copy Shortcuts)
  // ---------------------------------------------------------------------------
  function copyWithExecCommand(text) {
    let done = false;
    function onCopy(event) {
      if (event.clipboardData) {
        event.clipboardData.setData('text/plain', text);
        event.preventDefault();
        event.stopImmediatePropagation();
        done = true;
      }
    }
    document.addEventListener('copy', onCopy, true);
    try {
      document.execCommand('copy');
    } catch (_) {
      // Treated as not copied
    }
    document.removeEventListener('copy', onCopy, true);
    return done;
  }

  let toast = null;
  let toastTimer = 0;
  function showToast(message) {
    if (!document.body) return;
    if (!toast) {
      toast = document.createElement('div');
      toast.id = 'agy-copy-toast';
      toast.setAttribute('role', 'status');
      toast.style.cssText = [
        'position:fixed',
        'bottom:max(28px, calc(12px + env(safe-area-inset-bottom, 0px)))',
        'right:max(12px, env(safe-area-inset-right, 0px))',
        'z-index:25',
        'background:#161b22',
        'color:#e6edf3',
        'border:1px solid #30363d',
        'padding:6px 10px',
        'border-radius:6px',
        'font:13px sans-serif',
        'pointer-events:none',
        'transition:opacity 0.3s ease',
        'opacity:0',
      ].join(';');
      document.body.appendChild(toast);
    }
    toast.textContent = message;
    toast.style.opacity = '1';
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      toast.style.opacity = '0';
    }, 1500);
  }

  function copyToClipboard(rawText, notify) {
    if (!rawText) return Promise.resolve(false);
    const text = unwrapIfMultilineUrl(rawText);
    const shouldNotify = notify !== false;

    if (
      window.isSecureContext &&
      navigator.clipboard &&
      typeof navigator.clipboard.writeText === 'function'
    ) {
      return navigator.clipboard
        .writeText(text)
        .then(() => {
          if (shouldNotify) showToast('Copied to clipboard');
          return true;
        })
        .catch(() => {
          const ok = copyWithExecCommand(text);
          if (ok && shouldNotify) showToast('Copied to clipboard');
          return ok;
        });
    }

    const ok = copyWithExecCommand(text);
    if (ok && shouldNotify) showToast('Copied to clipboard');
    return Promise.resolve(ok);
  }

  function decodeOsc52(data) {
    if (typeof data !== 'string') return { kind: 'invalid' };
    const idx = data.indexOf(';');
    if (idx === -1) return { kind: 'invalid' };
    const payload = data.slice(idx + 1).replace(/\s/g, '');
    if (payload === '?') return { kind: 'read' };
    if (!payload || payload.length > OSC52_MAX || !BASE64_RE.test(payload)) {
      return { kind: 'invalid' };
    }
    try {
      const bytes = Uint8Array.from(atob(payload), (c) => c.charCodeAt(0));
      return { kind: 'write', text: new TextDecoder().decode(bytes) };
    } catch (_) {
      return { kind: 'invalid' };
    }
  }

  // ---------------------------------------------------------------------------
  // 3. Mobile / Scrollbar / Floating Toolbar Styles
  // ---------------------------------------------------------------------------
  function injectHelperStyles() {
    if (document.getElementById('agy-helper-styles')) return;
    const head = document.head || document.documentElement;
    if (!head) return;

    const style = document.createElement('style');
    style.id = 'agy-helper-styles';
    style.textContent = [
      'html, body { height: 100%; margin: 0; background: #0f1419; }',
      'html, body, #terminal, #terminal-container, .xterm { overscroll-behavior: none; }',
      '.xterm, .xterm-screen { touch-action: none; }',
      'body { --agy-session-bar-height: 38px; --agy-session-bar-offset: 0px; }',
      '@media (pointer: coarse) { body { --agy-session-bar-height: 44px; } }',
      'body.agy-has-session-bar {',
      '  --agy-session-bar-offset: var(--agy-session-bar-height);',
      '  box-sizing: border-box;',
      '  padding-top: calc(var(--agy-session-bar-height) + env(safe-area-inset-top, 0px));',
      '  overflow: hidden;',
      '}',
      'body.agy-has-session-bar #terminal-container,',
      'body.agy-has-session-bar #terminal,',
      'body.agy-has-session-bar .terminal-container {',
      '  position: relative !important;',
      '  top: 0 !important;',
      '  height: 100% !important;',
      '  width: 100% !important;',
      '  box-sizing: border-box;',
      '}',
      '#agy-session-bar {',
      '  position: fixed;',
      '  top: 0;',
      '  left: 0;',
      '  right: 0;',
      '  z-index: 22;',
      '  box-sizing: border-box;',
      '  height: calc(var(--agy-session-bar-height) + env(safe-area-inset-top, 0px));',
      '  padding: env(safe-area-inset-top, 0px) max(8px, env(safe-area-inset-right, 0px)) 0 max(8px, env(safe-area-inset-left, 0px));',
      '  display: flex;',
      '  align-items: center;',
      '  gap: 6px;',
      '  background: #161b22;',
      '  border-bottom: 1px solid #30363d;',
      '  color: #e6edf3;',
      '  font: 500 12px/1 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;',
      '  user-select: none;',
      '  -webkit-user-select: none;',
      '  touch-action: manipulation;',
      '}',
      '#agy-session-tabs {',
      '  display: flex;',
      '  align-items: center;',
      '  gap: 4px;',
      '  flex: 1 1 auto;',
      '  min-inline-size: 0;',
      '  overflow-x: auto;',
      '  scrollbar-width: none;',
      '  touch-action: pan-x manipulation;',
      '  -webkit-overflow-scrolling: touch;',
      '}',
      '#agy-session-tabs::-webkit-scrollbar { display: none; }',
      '.agy-session-tab {',
      '  display: inline-flex;',
      '  align-items: center;',
      '  flex-shrink: 0;',
      '  max-inline-size: 190px;',
      '  background: #0f1419;',
      '  border: 1px solid #30363d;',
      '  border-radius: 6px;',
      '  overflow: hidden;',
      '}',
      '.agy-session-tab.is-active {',
      '  background: #1f2937;',
      '  border-color: #58a6ff;',
      '}',
      '.agy-session-tab-btn {',
      '  display: inline-flex;',
      '  align-items: center;',
      '  gap: 6px;',
      '  min-block-size: 28px;',
      '  padding: 0 8px;',
      '  margin: 0;',
      '  border: 0;',
      '  background: transparent;',
      '  color: #8b949e;',
      '  font: inherit;',
      '  cursor: pointer;',
      '  min-inline-size: 0;',
      '}',
      '.agy-session-tab.is-active .agy-session-tab-btn {',
      '  color: #e6edf3;',
      '  font-weight: 600;',
      '}',
      '.agy-session-dot {',
      '  inline-size: 7px;',
      '  block-size: 7px;',
      '  border-radius: 50%;',
      '  background: #484f58;',
      '  flex-shrink: 0;',
      '}',
      '.agy-session-tab.is-attached .agy-session-dot { background: #3fb950; }',
      '.agy-session-tab.is-active .agy-session-dot { background: #58a6ff; }',
      '.agy-session-label {',
      '  overflow: hidden;',
      '  text-overflow: ellipsis;',
      '  white-space: nowrap;',
      '  max-inline-size: 130px;',
      '}',
      '.agy-session-close {',
      '  display: inline-flex;',
      '  align-items: center;',
      '  justify-content: center;',
      '  min-inline-size: 24px;',
      '  min-block-size: 28px;',
      '  padding: 0 5px;',
      '  margin: 0;',
      '  border: 0;',
      '  border-inline-start: 1px solid transparent;',
      '  background: transparent;',
      '  color: #8b949e;',
      '  font: 600 14px/1 sans-serif;',
      '  cursor: pointer;',
      '}',
      '.agy-session-close:hover { color: #f85149; background: rgba(248, 81, 73, 0.14); }',
      '#agy-session-actions {',
      '  display: flex;',
      '  align-items: center;',
      '  gap: 4px;',
      '  flex-shrink: 0;',
      '}',
      '#agy-session-actions button {',
      '  min-inline-size: 28px;',
      '  min-block-size: 28px;',
      '  padding: 0 9px;',
      '  margin: 0;',
      '  border: 1px solid #30363d;',
      '  border-radius: 6px;',
      '  background: #21262d;',
      '  color: #e6edf3;',
      '  font: 600 12px/1 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;',
      '  cursor: pointer;',
      '  white-space: nowrap;',
      '}',
      '#agy-session-actions button:disabled { opacity: 0.55; cursor: default; }',
      '#agy-session-actions #agy-session-new-btn {',
      '  background: #1f6feb;',
      '  border-color: #388bfd;',
      '  color: #ffffff;',
      '}',
      '@media (hover: hover) {',
      '  .agy-session-tab:not(.is-active):hover { border-color: #6e7681; }',
      '  .agy-session-tab:not(.is-active):hover .agy-session-tab-btn { color: #e6edf3; }',
      '  #agy-session-actions button:hover:not(:disabled) { background: #30363d; border-color: #8b949e; }',
      '  #agy-session-actions #agy-session-new-btn:hover:not(:disabled) { background: #388bfd; }',
      '}',
      '@media (pointer: coarse) {',
      '  .agy-session-tab-btn { min-block-size: 34px; padding: 0 10px; }',
      '  .agy-session-close { min-inline-size: 32px; min-block-size: 34px; }',
      '  #agy-session-actions button { min-inline-size: 34px; min-block-size: 34px; }',
      '}',
      '#agy-session-bar button:focus-visible, #agy-session-modal button:focus-visible, #agy-session-modal input:focus-visible {',
      '  outline: 2px solid #58a6ff;',
      '  outline-offset: 1px;',
      '}',
      '#agy-session-modal {',
      '  position: fixed;',
      '  inset: 0;',
      '  z-index: 40;',
      '  display: flex;',
      '  align-items: center;',
      '  justify-content: center;',
      '  padding: 16px;',
      '  background: rgba(1, 4, 9, 0.7);',
      '  backdrop-filter: blur(4px);',
      '  font: 13px/1.4 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;',
      '}',
      '#agy-session-modal[hidden] { display: none; }',
      '.agy-modal-card {',
      '  width: 100%;',
      '  max-width: 340px;',
      '  background: #161b22;',
      '  color: #e6edf3;',
      '  border: 1px solid #30363d;',
      '  border-radius: 10px;',
      '  padding: 16px;',
      '  box-shadow: 0 12px 32px rgba(0, 0, 0, 0.6);',
      '}',
      '.agy-modal-title { margin: 0 0 8px 0; font-size: 14px; font-weight: 600; }',
      '.agy-modal-desc { margin: 0 0 12px 0; color: #8b949e; font-size: 12px; }',
      '.agy-modal-input {',
      '  box-sizing: border-box;',
      '  width: 100%;',
      '  padding: 8px 10px;',
      '  margin-bottom: 6px;',
      '  background: #0d1117;',
      '  color: #e6edf3;',
      '  border: 1px solid #30363d;',
      '  border-radius: 6px;',
      '  font: 13px/1.3 monospace;',
      '}',
      '.agy-modal-error { min-height: 16px; margin: 0 0 10px 0; color: #f85149; font-size: 12px; }',
      '.agy-modal-actions { display: flex; justify-content: flex-end; gap: 8px; }',
      '.agy-modal-btn {',
      '  min-block-size: 32px;',
      '  padding: 0 12px;',
      '  border-radius: 6px;',
      '  border: 1px solid #30363d;',
      '  background: #21262d;',
      '  color: #e6edf3;',
      '  font: 600 12px/1 sans-serif;',
      '  cursor: pointer;',
      '}',
      '.agy-modal-btn.is-primary { background: #1f6feb; border-color: #388bfd; color: #ffffff; }',
      '.agy-modal-btn.is-danger { background: #da3633; border-color: #f85149; color: #ffffff; }',
      '.xterm-viewport {',
      '  --agy-sb-thumb: #8b949e;',
      '  --agy-sb-track: #0f1419;',
      '  scrollbar-color: var(--agy-sb-thumb) var(--agy-sb-track);',
      '  scrollbar-width: thin;',
      '}',
      '@supports not (scrollbar-color: auto) {',
      '  .xterm-viewport { scrollbar-width: auto; }',
      '  .xterm-viewport::-webkit-scrollbar { width: 10px; height: 10px; }',
      '  .xterm-viewport::-webkit-scrollbar-thumb { background: var(--agy-sb-thumb); border-radius: 5px; }',
      '  .xterm-viewport::-webkit-scrollbar-track { background: var(--agy-sb-track); }',
      '}',
      '#agy-terminal-toolbar-wrap {',
      '  --agy-btn-size: 28px;',
      '  position: fixed;',
      '  top: calc(var(--agy-session-bar-offset, 0px) + max(8px, env(safe-area-inset-top, 0px)));',
      '  right: max(8px, env(safe-area-inset-right, 0px));',
      '  z-index: 20;',
      '  display: flex;',
      '  align-items: center;',
      '  gap: 4px;',
      '  max-inline-size: calc(100vw - 16px - env(safe-area-inset-left, 0px) - env(safe-area-inset-right, 0px));',
      '  padding: 3px;',
      '  background: rgba(22, 27, 34, 0.92);',
      '  border: 1px solid #30363d;',
      '  border-radius: 8px;',
      '  color: #e6edf3;',
      '  font: 600 12px/1 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;',
      '  box-shadow: 0 4px 14px rgba(0, 0, 0, 0.45);',
      '  backdrop-filter: blur(8px);',
      '  touch-action: manipulation;',
      '}',
      '@media (pointer: coarse) {',
      '  #agy-terminal-toolbar-wrap { --agy-btn-size: 44px; }',
      '}',
      '#agy-terminal-toolbar {',
      '  display: flex;',
      '  align-items: center;',
      '  gap: 4px;',
      '  min-inline-size: 0;',
      '  overflow-x: auto;',
      '  scrollbar-width: none;',
      '  scroll-snap-type: x proximity;',
      '  touch-action: pan-x manipulation;',
      '  -webkit-overflow-scrolling: touch;',
      '}',
      '#agy-terminal-toolbar::-webkit-scrollbar { display: none; }',
      '#agy-terminal-toolbar[hidden] { display: none; }',
      '#agy-terminal-toolbar [role="group"] {',
      '  display: flex;',
      '  align-items: center;',
      '  gap: 4px;',
      '  flex-shrink: 0;',
      '  scroll-snap-align: start;',
      '}',
      '#agy-terminal-toolbar [role="separator"] {',
      '  inline-size: 0;',
      '  block-size: 18px;',
      '  border-inline-start: 1px solid #30363d;',
      '  margin-inline: 2px;',
      '  flex-shrink: 0;',
      '}',
      '#agy-terminal-toolbar-wrap button {',
      '  min-inline-size: var(--agy-btn-size);',
      '  min-block-size: var(--agy-btn-size);',
      '  padding: 0 7px;',
      '  margin: 0;',
      '  flex-shrink: 0;',
      '  display: inline-flex;',
      '  align-items: center;',
      '  justify-content: center;',
      '  background: #21262d;',
      '  color: #e6edf3;',
      '  border: 1px solid #30363d;',
      '  border-radius: 6px;',
      '  font: inherit;',
      '  line-height: 1;',
      '  white-space: nowrap;',
      '  cursor: pointer;',
      '  user-select: none;',
      '  -webkit-user-select: none;',
      '  touch-action: manipulation;',
      '}',
      '#agy-terminal-toolbar-wrap button:focus-visible {',
      '  outline: 2px solid #58a6ff;',
      '  outline-offset: 2px;',
      '}',
      '@media (hover: hover) {',
      '  #agy-terminal-toolbar-wrap button:hover {',
      '    background: #30363d;',
      '    border-color: #8b949e;',
      '  }',
      '}',
      '@media (hover: none) {',
      '  #agy-toolbar-toggle { opacity: 1; }',
      '}',
      '@media (prefers-reduced-motion: no-preference) {',
      '  #agy-terminal-toolbar-wrap button {',
      '    transition: background-color 140ms ease-out, border-color 140ms ease-out, scale 120ms ease-out;',
      '  }',
      '  #agy-terminal-toolbar-wrap button:active { scale: 0.96; }',
      '}',
      '@media (forced-colors: active) {',
      '  #agy-terminal-toolbar-wrap, #agy-terminal-toolbar-wrap button {',
      '    border: 1px solid ButtonText;',
      '    background: ButtonFace;',
      '    color: ButtonText;',
      '  }',
      '  #agy-terminal-toolbar [role="separator"] {',
      '    border-inline-start-color: ButtonText;',
      '  }',
      '}',
      '#agy-voice-btn.is-listening {',
      '  background: #da3633;',
      '  border-color: #f85149;',
      '  color: #ffffff;',
      '}',
      '#agy-voice-bar {',
      '  position: fixed;',
      '  bottom: max(28px, calc(12px + env(safe-area-inset-bottom, 0px)));',
      '  left: 50%;',
      '  transform: translateX(-50%);',
      '  z-index: 26;',
      '  display: flex;',
      '  align-items: center;',
      '  gap: 8px;',
      '  max-inline-size: min(460px, calc(100vw - 24px));',
      '  padding: 6px 10px;',
      '  background: rgba(22, 27, 34, 0.96);',
      '  border: 1px solid #f85149;',
      '  border-radius: 999px;',
      '  color: #e6edf3;',
      '  font: 12px/1.2 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;',
      '  box-shadow: 0 6px 20px rgba(0, 0, 0, 0.55);',
      '  backdrop-filter: blur(8px);',
      '}',
      '#agy-voice-bar[hidden] { display: none; }',
      '.agy-voice-dot {',
      '  inline-size: 8px;',
      '  block-size: 8px;',
      '  border-radius: 50%;',
      '  background: #f85149;',
      '  flex-shrink: 0;',
      '  animation: agy-voice-pulse 1.2s ease-in-out infinite;',
      '}',
      '@keyframes agy-voice-pulse { 0%, 100% { opacity: 1; } 50% { opacity: 0.35; } }',
      '.agy-voice-lang {',
      '  padding: 2px 5px;',
      '  border-radius: 4px;',
      '  background: #21262d;',
      '  border: 1px solid #30363d;',
      '  color: #8b949e;',
      '  font: 600 10px/1 monospace;',
      '  flex-shrink: 0;',
      '}',
      '.agy-voice-text {',
      '  overflow: hidden;',
      '  text-overflow: ellipsis;',
      '  white-space: nowrap;',
      '  max-inline-size: 240px;',
      '  color: #e6edf3;',
      '}',
      '#agy-voice-stop-btn {',
      '  padding: 3px 8px;',
      '  border-radius: 999px;',
      '  border: 1px solid #30363d;',
      '  background: #21262d;',
      '  color: #e6edf3;',
      '  font: 600 11px/1 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;',
      '  cursor: pointer;',
      '  flex-shrink: 0;',
      '}',
      '#agy-voice-lang-menu {',
      '  position: fixed;',
      '  z-index: 30;',
      '  min-inline-size: 170px;',
      '  max-block-size: 260px;',
      '  overflow-y: auto;',
      '  padding: 4px;',
      '  background: #161b22;',
      '  border: 1px solid #30363d;',
      '  border-radius: 8px;',
      '  box-shadow: 0 10px 28px rgba(0, 0, 0, 0.55);',
      '  font: 12px/1.3 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;',
      '}',
      '#agy-voice-lang-menu[hidden] { display: none; }',
      '.agy-voice-lang-item {',
      '  display: flex;',
      '  align-items: center;',
      '  justify-content: space-between;',
      '  width: 100%;',
      '  padding: 6px 8px;',
      '  margin: 0;',
      '  border: 0;',
      '  border-radius: 5px;',
      '  background: transparent;',
      '  color: #e6edf3;',
      '  font: inherit;',
      '  text-align: left;',
      '  cursor: pointer;',
      '}',
      '.agy-voice-lang-item:hover { background: #21262d; }',
      '.agy-voice-lang-item.is-active { background: #1f6feb; color: #ffffff; }',
    ].join('\n');
    head.appendChild(style);
  }

  // ---------------------------------------------------------------------------
  // 4. Terminal Scroll, Input, Wheel & Font-Size Helpers
  // ---------------------------------------------------------------------------
  function sendTermInput(term, seq) {
    if (!term || !seq) return false;
    if (typeof term.input === 'function') {
      term.input(seq, false);
      return true;
    }
    if (
      term._core &&
      term._core.coreService &&
      typeof term._core.coreService.triggerDataEvent === 'function'
    ) {
      term._core.coreService.triggerDataEvent(seq, false);
      return true;
    }
    return false;
  }

  function isTmuxMouseActive(term) {
    return Boolean(
      term &&
        term.buffer &&
        term.buffer.active &&
        term.buffer.active.type === 'alternate' &&
        term.modes &&
        term.modes.mouseTrackingMode &&
        term.modes.mouseTrackingMode !== 'none'
    );
  }

  function clampWheelCoords(rect, rows, clientX, clientY) {
    const left = rect && typeof rect.left === 'number' ? rect.left : 0;
    const top = rect && typeof rect.top === 'number' ? rect.top : 0;
    const width = rect && typeof rect.width === 'number' ? rect.width : 100;
    const height = rect && typeof rect.height === 'number' ? rect.height : 100;
    const right = rect && typeof rect.right === 'number' ? rect.right : left + width;
    const bottom = rect && typeof rect.bottom === 'number' ? rect.bottom : top + height;
    const safeRows = Math.max(1, rows || 24);
    const cellH = height / safeRows;

    const minX = left + Math.min(4, width * 0.25);
    const maxX = Math.max(minX, right - Math.min(4, width * 0.25));
    const minY = top + cellH * 0.5;
    const maxY = Math.max(minY, bottom - cellH * 1.5);

    const rawX =
      typeof clientX === 'number' && Number.isFinite(clientX) ? clientX : (left + right) / 2;
    const rawY =
      typeof clientY === 'number' && Number.isFinite(clientY) ? clientY : (minY + maxY) / 2;

    return {
      x: Math.min(maxX, Math.max(minX, rawX)),
      y: Math.min(maxY, Math.max(minY, rawY)),
    };
  }

  function dispatchTermWheel(term, deltaLines, clientX, clientY) {
    if (!term || !term.element || !deltaLines) return false;
    const target = term.element.querySelector('.xterm-screen') || term.element;
    if (!target || typeof target.dispatchEvent !== 'function' || typeof WheelEvent !== 'function') {
      return false;
    }
    const rect =
      typeof target.getBoundingClientRect === 'function'
        ? target.getBoundingClientRect()
        : { left: 0, top: 0, right: 320, bottom: 480, width: 320, height: 480 };
    const coords = clampWheelCoords(rect, term.rows || 24, clientX, clientY);
    const domDeltaLine = typeof WheelEvent.DOM_DELTA_LINE === 'number' ? WheelEvent.DOM_DELTA_LINE : 1;
    const wheelEvt = new WheelEvent('wheel', {
      bubbles: true,
      cancelable: true,
      view: window,
      deltaX: 0,
      deltaY: deltaLines,
      deltaMode: domDeltaLine,
      clientX: coords.x,
      clientY: coords.y,
    });
    return target.dispatchEvent(wheelEvt);
  }

  function scrollTerminalByLines(term, lines, clientX, clientY) {
    if (!term || !lines) return false;
    if (isTmuxMouseActive(term)) {
      const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
      if (now - lastTmuxWheelTime < TMUX_WHEEL_THROTTLE_MS) {
        return false;
      }
      lastTmuxWheelTime = now;
      const dir = lines < 0 ? -1 : 1;
      const ticks = Math.min(TMUX_MAX_TICKS_PER_STEP, Math.max(1, Math.round(Math.abs(lines) / 3)));
      for (let i = 0; i < ticks; i++) {
        dispatchTermWheel(term, dir, clientX, clientY);
      }
      return true;
    }
    if (
      term.buffer &&
      term.buffer.active &&
      term.buffer.active.type === 'normal' &&
      typeof term.scrollLines === 'function'
    ) {
      term.scrollLines(lines);
      return true;
    }
    return false;
  }

  function refreshTerminalDisplay(term) {
    if (!term) return;
    if (typeof activeCancelMomentum === 'function') {
      activeCancelMomentum();
    }
    if (isTmuxMouseActive(term)) {
      sendTermInput(term, TMUX_USER_KEY_REFRESH);
    }
    const doRefresh = () => {
      if (typeof term.refresh === 'function') {
        term.refresh(0, Math.max(0, (term.rows || 24) - 1));
      }
    };
    doRefresh();
    setTimeout(doRefresh, 80);
    showToast('Terminal redrawn');
  }

  function scrollTerminalPage(term, direction) {
    if (!term) return;
    const dir = direction < 0 ? -1 : 1;
    if (isTmuxMouseActive(term)) {
      sendTermInput(term, dir < 0 ? TMUX_USER_KEY_PAGE_UP : TMUX_USER_KEY_PAGE_DOWN);
      return;
    }
    if (term.buffer && term.buffer.active && term.buffer.active.type === 'normal') {
      if (typeof term.scrollPages === 'function') {
        term.scrollPages(dir);
      } else if (typeof term.scrollLines === 'function') {
        term.scrollLines(dir * Math.max(5, (term.rows || 24) - 2));
      }
    }
  }

  function scrollTerminalToBottom(term) {
    if (!term) return;
    if (typeof activeCancelMomentum === 'function') {
      activeCancelMomentum();
    }
    if (isTmuxMouseActive(term)) {
      sendTermInput(term, TMUX_USER_KEY_BOTTOM);
    } else if (typeof term.scrollToBottom === 'function') {
      term.scrollToBottom();
    }
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => {
        if (typeof term.refresh === 'function') {
          term.refresh(0, Math.max(0, (term.rows || 24) - 1));
        }
      });
    } else if (typeof term.refresh === 'function') {
      term.refresh(0, Math.max(0, (term.rows || 24) - 1));
    }
  }

  function computeScrollStep(accumPx, lineHeightPx, tmuxMode) {
    const safeLineH = Math.max(10, lineHeightPx || 16);
    if (tmuxMode) {
      const stepPx = Math.max(12, safeLineH * 1.5);
      const ticks = Math.trunc(accumPx / stepPx);
      return {
        lines: ticks * 3,
        consumedPx: ticks * stepPx,
      };
    }
    const lines = Math.trunc(accumPx / safeLineH);
    return {
      lines,
      consumedPx: lines * safeLineH,
    };
  }

  function getTerminalLineHeight(term) {
    if (!term || !term.element) return 16;
    const screenEl = term.element.querySelector('.xterm-screen') || term.element;
    const rect = typeof screenEl.getBoundingClientRect === 'function' ? screenEl.getBoundingClientRect() : null;
    if (!rect || !rect.height) return 16;
    return Math.max(12, Math.round(rect.height / Math.max(1, term.rows || 24)));
  }

  function clampFontSize(size) {
    const num = Math.round(Number(size));
    if (!Number.isFinite(num)) return FONT_SIZE_DESKTOP_DEFAULT;
    return Math.min(FONT_SIZE_MAX, Math.max(FONT_SIZE_MIN, num));
  }

  function getDefaultFontSize(viewportWidth) {
    const width = typeof viewportWidth === 'number' ? viewportWidth : window.innerWidth;
    return width < MOBILE_BREAKPOINT_PX ? FONT_SIZE_MOBILE_DEFAULT : FONT_SIZE_DESKTOP_DEFAULT;
  }

  function readSavedFontSize() {
    try {
      const raw = window.localStorage && window.localStorage.getItem(FONT_SIZE_STORAGE_KEY);
      if (!raw) return null;
      const parsed = Number(raw);
      if (Number.isFinite(parsed) && parsed >= FONT_SIZE_MIN && parsed <= FONT_SIZE_MAX) {
        return Math.round(parsed);
      }
    } catch (_) {
      // Ignore storage failures
    }
    return null;
  }

  function setTermFontSize(term, size, persist) {
    if (!term || !term.options) return;
    const clamped = clampFontSize(size);
    if (term.options.fontSize !== clamped) {
      term.options.fontSize = clamped;
    }
    if (persist) {
      try {
        if (window.localStorage) {
          window.localStorage.setItem(FONT_SIZE_STORAGE_KEY, String(clamped));
        }
      } catch (_) {
        // Ignore storage failures
      }
      showToast('Font size: ' + clamped + 'px');
    }
    if (pendingResizeRafId && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(pendingResizeRafId);
      pendingResizeRafId = 0;
    }
    const triggerResize = () => {
      pendingResizeRafId = 0;
      try {
        window.dispatchEvent(new Event('resize'));
      } catch (_) {}
      if (typeof term.refresh === 'function') {
        term.refresh(0, Math.max(0, (term.rows || 24) - 1));
      }
    };
    if (typeof requestAnimationFrame === 'function') {
      pendingResizeRafId = requestAnimationFrame(triggerResize);
    } else {
      triggerResize();
    }
  }

  function applyInitialFontSize(term) {
    const saved = readSavedFontSize();
    const initial = saved !== null ? saved : getDefaultFontSize(window.innerWidth);
    setTermFontSize(term, initial, false);
  }

  function adjustFontSize(term, delta) {
    if (!term || !term.options) return;
    const current =
      typeof term.options.fontSize === 'number'
        ? term.options.fontSize
        : getDefaultFontSize(window.innerWidth);
    setTermFontSize(term, current + delta, true);
  }

  // ---------------------------------------------------------------------------
  // 5. Mobile Single-Finger Touch Scroll + Momentum + Deferred Keyboard Dismiss
  // ---------------------------------------------------------------------------
  function isVirtualKeyboardOpen() {
    return Boolean(
      typeof window !== 'undefined' &&
        window.visualViewport &&
        window.innerHeight > 0 &&
        window.visualViewport.height < window.innerHeight * 0.85
    );
  }

  function attachTouchScroll(term) {
    if (!term || !term.element || term.element.__agyTouchScrollAttached) return;
    term.element.__agyTouchScrollAttached = true;

    let active = false;
    let isScrolling = false;
    let wantKeyboardDismiss = false;
    let startX = 0;
    let startY = 0;
    let lastX = 0;
    let lastY = 0;
    let lastTime = 0;
    let accumPx = 0;
    let velocityPxPerMs = 0;
    let momentumRafId = 0;

    function cancelMomentum() {
      if (momentumRafId && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(momentumRafId);
      }
      momentumRafId = 0;
    }
    activeCancelMomentum = cancelMomentum;

    if (
      typeof window !== 'undefined' &&
      window.visualViewport &&
      !window.__agyViewportListenerAttached &&
      typeof window.visualViewport.addEventListener === 'function'
    ) {
      window.__agyViewportListenerAttached = true;
      window.visualViewport.addEventListener(
        'resize',
        () => {
          clearTimeout(viewportResizeTimer);
          viewportResizeTimer = setTimeout(() => {
            try {
              window.dispatchEvent(new Event('resize'));
            } catch (_) {}
            const activeTerm = toolbarTerm || window.term;
            if (activeTerm && typeof activeTerm.refresh === 'function') {
              activeTerm.refresh(0, Math.max(0, (activeTerm.rows || 24) - 1));
            }
          }, 150);
        },
        { passive: true }
      );
    }

    term.element.addEventListener(
      'touchstart',
      (e) => {
        if (
          e.target &&
          typeof e.target.closest === 'function' &&
          e.target.closest('#agy-terminal-toolbar-wrap, #agy-session-bar, #agy-session-modal')
        ) {
          return;
        }
        cancelMomentum();
        if (!e.touches || e.touches.length !== 1) {
          active = false;
          return;
        }
        const touch = e.touches[0];
        active = true;
        isScrolling = false;
        wantKeyboardDismiss = false;
        startX = touch.clientX;
        startY = touch.clientY;
        lastX = touch.clientX;
        lastY = touch.clientY;
        lastTime = typeof performance !== 'undefined' ? performance.now() : Date.now();
        accumPx = 0;
        velocityPxPerMs = 0;
      },
      { passive: true }
    );

    term.element.addEventListener(
      'touchmove',
      (e) => {
        if (!active || !e.touches || e.touches.length !== 1) {
          active = false;
          return;
        }
        const touch = e.touches[0];
        const totalDx = touch.clientX - startX;
        const totalDy = touch.clientY - startY;

        if (!isScrolling) {
          if (Math.abs(totalDy) < TOUCH_SLOP_PX && Math.abs(totalDx) < TOUCH_SLOP_PX) {
            return;
          }
          if (Math.abs(totalDx) > Math.abs(totalDy)) {
            active = false;
            return;
          }
          isScrolling = true;
        }

        if (e.cancelable) {
          e.preventDefault();
        }

        const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
        const dt = Math.max(1, now - lastTime);
        const stepY = lastY - touch.clientY;
        velocityPxPerMs = velocityPxPerMs * 0.4 + (stepY / dt) * 0.6;
        lastX = touch.clientX;
        lastY = touch.clientY;
        lastTime = now;

        accumPx += stepY;
        const step = computeScrollStep(accumPx, getTerminalLineHeight(term), isTmuxMouseActive(term));
        if (step.lines !== 0) {
          const dispatched = scrollTerminalByLines(term, step.lines, touch.clientX, touch.clientY);
          if (dispatched) {
            accumPx -= step.consumedPx;
          }
        }

        if (totalDy >= KEYBOARD_DISMISS_DRAG_PX) {
          wantKeyboardDismiss = true;
        }
      },
      { passive: false }
    );

    function finishTouch(e) {
      if (!active) return;
      active = false;
      if (!isScrolling) return;
      isScrolling = false;

      // Defer soft-keyboard dismiss until touchend so Android/iOS SIGWINCH resize never fires mid-scroll
      if (e.type === 'touchend' && wantKeyboardDismiss && isVirtualKeyboardOpen()) {
        wantKeyboardDismiss = false;
        const activeEl = document.activeElement;
        if (activeEl && activeEl.classList && activeEl.classList.contains('xterm-helper-textarea')) {
          activeEl.blur();
        }
        return;
      }
      wantKeyboardDismiss = false;

      const tmuxMode = isTmuxMouseActive(term);
      const minVel = tmuxMode ? TMUX_MOMENTUM_STOP_VEL : 0.15;
      if (
        e.type === 'touchend' &&
        Math.abs(velocityPxPerMs) >= minVel &&
        typeof requestAnimationFrame === 'function'
      ) {
        let prevTs = typeof performance !== 'undefined' ? performance.now() : Date.now();
        const maxVel = tmuxMode ? TMUX_MOMENTUM_MAX_VEL : 4;
        const decay = tmuxMode ? TMUX_MOMENTUM_DECAY : 0.92;
        const stopVel = tmuxMode ? TMUX_MOMENTUM_STOP_VEL : 0.08;
        let vel = Math.max(-maxVel, Math.min(maxVel, velocityPxPerMs));
        const flickX = lastX;
        const flickY = lastY;

        function stepMomentum(ts) {
          const frameDt = Math.min(32, Math.max(1, ts - prevTs));
          prevTs = ts;
          accumPx += vel * frameDt;
          const activeTmux = isTmuxMouseActive(term);
          const step = computeScrollStep(accumPx, getTerminalLineHeight(term), activeTmux);
          if (step.lines !== 0) {
            const dispatched = scrollTerminalByLines(term, step.lines, flickX, flickY);
            if (dispatched) {
              accumPx -= step.consumedPx;
            }
          }
          vel *= Math.pow(decay, frameDt / 16);
          if (Math.abs(vel) >= stopVel) {
            momentumRafId = requestAnimationFrame(stepMomentum);
          } else {
            momentumRafId = 0;
          }
        }
        momentumRafId = requestAnimationFrame(stepMomentum);
      }
    }

    term.element.addEventListener('touchend', finishTouch, { passive: true });
    term.element.addEventListener('touchcancel', finishTouch, { passive: true });
  }

  // ---------------------------------------------------------------------------
  // 6. Preserve Click/Tap URL Opening Under tmux mouse mode
  // ---------------------------------------------------------------------------
  function mapPointToTerminalCell(term, clientX, clientY) {
    if (!term || !term.element) return null;
    const screenEl = term.element.querySelector('.xterm-screen') || term.element;
    if (!screenEl || typeof screenEl.getBoundingClientRect !== 'function') return null;
    const rect = screenEl.getBoundingClientRect();
    if (!rect || rect.width <= 0 || rect.height <= 0) return null;
    if (clientX < rect.left || clientX > rect.right || clientY < rect.top || clientY > rect.bottom) {
      return null;
    }
    const cols = Math.max(1, term.cols || 80);
    const rows = Math.max(1, term.rows || 24);
    const relRow = Math.min(
      rows - 1,
      Math.max(0, Math.floor(((clientY - rect.top) / rect.height) * rows))
    );
    const col = Math.min(
      cols,
      Math.max(1, Math.floor(((clientX - rect.left) / rect.width) * cols) + 1)
    );
    const viewportY = (term.buffer && term.buffer.active && term.buffer.active.viewportY) || 0;
    return { bufferRow: viewportY + relRow, col };
  }

  function findUrlAtCell(term, bufferRow, colOneBased) {
    if (!term || !term.buffer || !term.buffer.active) return null;
    const wrappedList = scanBufferForWrappedUrls(term, bufferRow);
    const lineObj = term.buffer.active.getLine(bufferRow);
    if (!lineObj) return null;
    const lineStr = lineObj.translateToString(true);
    const cleaned = cleanTerminalRow(lineStr);
    if (!cleaned) return null;

    for (const item of wrappedList) {
      if (bufferRow >= item.startRow && bufferRow <= item.endRow) {
        const fragment = bufferRow === item.startRow ? item.firstLineUrl : cleaned;
        const idx = lineStr.indexOf(fragment);
        if (idx === -1) continue;
        const startCol = idx + 1;
        const endCol = startCol + fragment.length - 1;
        if (colOneBased >= startCol && colOneBased <= endCol) {
          return item.fullUrl;
        }
      }
    }
    return null;
  }

  function attachUrlClickFallback(term) {
    if (!term || !term.element || term.element.__agyUrlClickAttached) return;
    term.element.__agyUrlClickAttached = true;

    let downState = null;

    term.element.addEventListener(
      'pointerdown',
      (e) => {
        if (
          e.target &&
          typeof e.target.closest === 'function' &&
          e.target.closest('#agy-terminal-toolbar-wrap, #agy-session-bar, #agy-session-modal')
        ) {
          return;
        }
        if (e.isPrimary === false) return;
        if (e.pointerType === 'mouse' && e.button !== 0) return;
        downState = {
          x: e.clientX,
          y: e.clientY,
          time: Date.now(),
          pointerId: e.pointerId,
        };
      },
      { passive: true }
    );

    term.element.addEventListener(
      'pointerup',
      (e) => {
        if (!downState || e.pointerId !== downState.pointerId) return;
        const prev = downState;
        downState = null;
        if (e.shiftKey || e.altKey) return;
        if (Math.hypot(e.clientX - prev.x, e.clientY - prev.y) >= TOUCH_SLOP_PX) return;
        if (Date.now() - prev.time >= 450) return;
        if (!isTmuxMouseActive(term)) return;

        const cell = mapPointToTerminalCell(term, e.clientX, e.clientY);
        if (!cell) return;
        const url = findUrlAtCell(term, cell.bufferRow, cell.col);
        if (url) {
          openUrlSafely(url);
        }
      },
      { passive: true }
    );
  }

  // ---------------------------------------------------------------------------
  // 7. Collapsible Focus-Preserving Floating Controls Toolbar
  // ---------------------------------------------------------------------------
  let toolbarTerm = null;

  function installToolbarFocusFallback(toolbar) {
    if ('focusGroup' in HTMLElement.prototype) return;
    const items = Array.from(toolbar.querySelectorAll('button'));
    if (!items.length) return;

    items.forEach((btn, idx) => {
      btn.tabIndex = idx === 0 ? 0 : -1;
    });

    toolbar.addEventListener('focusin', (e) => {
      const idx = items.indexOf(e.target);
      if (idx !== -1) {
        items.forEach((btn, i) => {
          btn.tabIndex = i === idx ? 0 : -1;
        });
      }
    });

    toolbar.addEventListener('keydown', (e) => {
      const currentIdx = items.indexOf(document.activeElement);
      if (currentIdx === -1) return;
      const rtl = typeof getComputedStyle === 'function' && getComputedStyle(toolbar).direction === 'rtl';
      let nextIdx = -1;

      if (e.key === 'ArrowRight') {
        nextIdx = (currentIdx + (rtl ? -1 : 1) + items.length) % items.length;
      } else if (e.key === 'ArrowLeft') {
        nextIdx = (currentIdx + (rtl ? 1 : -1) + items.length) % items.length;
      } else if (e.key === 'Home') {
        nextIdx = 0;
      } else if (e.key === 'End') {
        nextIdx = items.length - 1;
      }

      if (nextIdx !== -1) {
        e.preventDefault();
        items[nextIdx].focus();
      }
    });
  }

  function makeToolbarButton(label, ariaLabel, title, onClick) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.textContent = label;
    btn.setAttribute('aria-label', ariaLabel);
    btn.title = title;
    btn.addEventListener('click', onClick);
    return btn;
  }

  function makeToolbarGroup(ariaLabel, buttons) {
    const group = document.createElement('div');
    group.setAttribute('role', 'group');
    group.setAttribute('aria-label', ariaLabel);
    buttons.forEach((b) => group.appendChild(b));
    return group;
  }

  function makeToolbarSeparator() {
    const sep = document.createElement('span');
    sep.setAttribute('role', 'separator');
    sep.setAttribute('aria-orientation', 'vertical');
    return sep;
  }

  function toggleTerminalKeyboard(term) {
    const textarea = document.querySelector('.xterm-helper-textarea');
    if (textarea && document.activeElement === textarea) {
      textarea.blur();
      return;
    }
    if (term && typeof term.focus === 'function') {
      term.focus();
    } else if (textarea && typeof textarea.focus === 'function') {
      textarea.focus();
    }
  }

  function ensureFloatingToolbar(term) {
    toolbarTerm = term || toolbarTerm;
    if (!document.body) return;
    if (document.getElementById('agy-terminal-toolbar-wrap')) return;

    const wrap = document.createElement('div');
    wrap.id = 'agy-terminal-toolbar-wrap';

    const isCoarse =
      typeof window.matchMedia === 'function' && window.matchMedia('(pointer: coarse)').matches;
    let expanded = window.innerWidth < MOBILE_BREAKPOINT_PX || isCoarse;

    const toolbar = document.createElement('div');
    toolbar.id = 'agy-terminal-toolbar';
    toolbar.setAttribute('role', 'toolbar');
    toolbar.setAttribute('focusgroup', 'toolbar wrap');
    toolbar.setAttribute('aria-label', 'Terminal controls');
    toolbar.hidden = !expanded;

    const toggleBtn = makeToolbarButton(
      '↕',
      'Toggle terminal controls',
      'Terminal controls',
      () => {
        expanded = !expanded;
        toolbar.hidden = !expanded;
        toggleBtn.setAttribute('aria-expanded', String(expanded));
      }
    );
    toggleBtn.id = 'agy-toolbar-toggle';
    toggleBtn.setAttribute('aria-expanded', String(expanded));
    toggleBtn.setAttribute('aria-controls', 'agy-terminal-toolbar');

    const getTerm = () => toolbarTerm || window.term;

    const scrollGroup = makeToolbarGroup('Scroll', [
      makeToolbarButton('▲', 'Scroll page up', 'Page up', () => scrollTerminalPage(getTerm(), -1)),
      makeToolbarButton('▼', 'Scroll page down', 'Page down', () => scrollTerminalPage(getTerm(), 1)),
      makeToolbarButton('⤓', 'Jump to bottom', 'Jump to live bottom', () =>
        scrollTerminalToBottom(getTerm())
      ),
      makeToolbarButton('⟳', 'Redraw terminal', 'Refresh & redraw terminal', () =>
        refreshTerminalDisplay(getTerm())
      ),
    ]);

    const viewGroup = makeToolbarGroup('Text size', [
      makeToolbarButton('A−', 'Decrease font size', 'Zoom out (show more)', () =>
        adjustFontSize(getTerm(), -1)
      ),
      makeToolbarButton('A+', 'Increase font size', 'Zoom in', () =>
        adjustFontSize(getTerm(), 1)
      ),
    ]);

    const keysGroup = makeToolbarGroup('Terminal shortcuts', [
      makeToolbarButton('Ctrl+O', 'Expand or collapse details (Ctrl+O)', 'Expand details (Ctrl+O)', () =>
        sendTermInput(getTerm(), '\x0f')
      ),
      makeToolbarButton('⇧Tab', 'Switch mode (Shift+Tab)', 'Switch mode (Shift+Tab)', () =>
        sendTermInput(getTerm(), '\x1b[Z')
      ),
      makeToolbarButton('Esc', 'Escape', 'Escape', () => sendTermInput(getTerm(), '\x1b')),
      makeToolbarButton('↑', 'Up arrow', 'Up', () => sendTermInput(getTerm(), '\x1b[A')),
      makeToolbarButton('↓', 'Down arrow', 'Down', () => sendTermInput(getTerm(), '\x1b[B')),
      makeToolbarButton('↵', 'Enter', 'Enter', () => sendTermInput(getTerm(), '\r')),
      makeToolbarButton('⌨', 'Toggle keyboard', 'Toggle keyboard', () =>
        toggleTerminalKeyboard(getTerm())
      ),
    ]);

    if (isVoiceDictationSupported()) {
      const voiceBtn = makeVoiceToolbarButton(getTerm);
      keysGroup.appendChild(voiceBtn);
    }

    toolbar.appendChild(scrollGroup);
    toolbar.appendChild(makeToolbarSeparator());
    toolbar.appendChild(viewGroup);
    toolbar.appendChild(makeToolbarSeparator());
    toolbar.appendChild(keysGroup);

    wrap.appendChild(toolbar);
    wrap.appendChild(toggleBtn);

    wrap.addEventListener('mousedown', (e) => {
      if (e.target && typeof e.target.closest === 'function' && e.target.closest('button')) {
        e.preventDefault();
      }
    });

    installToolbarFocusFallback(toolbar);
    document.body.appendChild(wrap);
  }

  // ---------------------------------------------------------------------------
  // 7a. Optional Browser Voice Dictation (SpeechRecognition, never auto-sends)
  // ---------------------------------------------------------------------------
  const VOICE_LANG_STORAGE_KEY = 'agy_voice_lang';
  const VOICE_SILENCE_MS = 4000;
  const VOICE_INITIAL_SILENCE_MS = 8000;
  const VOICE_LONG_PRESS_MS = 450;
  const VOICE_LANG_OPTIONS = [
    ['', 'Browser default'],
    ['en-US', 'English (US)'],
    ['en-GB', 'English (UK)'],
    ['he-IL', 'עברית (Hebrew)'],
    ['es-ES', 'Español'],
    ['fr-FR', 'Français'],
    ['de-DE', 'Deutsch'],
    ['it-IT', 'Italiano'],
    ['pt-BR', 'Português (BR)'],
    ['nl-NL', 'Nederlands'],
    ['ru-RU', 'Русский'],
    ['ar-SA', 'العربية'],
    ['ja-JP', '日本語'],
    ['zh-CN', '中文 (简体)'],
  ];

  const voiceState = {
    recognition: null,
    listening: false,
    silenceTimer: 0,
    longPressTimer: 0,
    longPressTriggered: false,
    getTerm: () => toolbarTerm || window.term,
  };

  function getSpeechRecognitionCtor() {
    if (typeof window === 'undefined' || window.isSecureContext === false) return null;
    return window.SpeechRecognition || window.webkitSpeechRecognition || null;
  }

  function isVoiceDictationSupported() {
    return Boolean(getSpeechRecognitionCtor());
  }

  function getVoiceLangPreference() {
    try {
      return String((window.localStorage && window.localStorage.getItem(VOICE_LANG_STORAGE_KEY)) || '').trim();
    } catch (_) {
      return '';
    }
  }

  function setVoiceLangPreference(lang) {
    const clean = String(lang || '').trim();
    try {
      if (window.localStorage) {
        if (clean) {
          window.localStorage.setItem(VOICE_LANG_STORAGE_KEY, clean);
        } else {
          window.localStorage.removeItem(VOICE_LANG_STORAGE_KEY);
        }
      }
    } catch (_) {}
    updateVoiceButtonTitle();
  }

  function getEffectiveVoiceLang() {
    return getVoiceLangPreference() || (typeof navigator !== 'undefined' && navigator.language) || 'en-US';
  }

  function shortVoiceLangCode(lang) {
    const base = String(lang || 'en').split(/[-_]/)[0].trim();
    return (base || 'EN').slice(0, 3).toUpperCase();
  }

  function updateVoiceButtonTitle() {
    const btn = document.getElementById('agy-voice-btn');
    if (!btn) return;
    const code = shortVoiceLangCode(getEffectiveVoiceLang());
    btn.title = voiceState.listening
      ? 'Stop voice dictation (' + code + ')'
      : 'Voice dictation (' + code + ', right-click/hold for language)';
    btn.setAttribute('aria-pressed', String(voiceState.listening));
    if (voiceState.listening) {
      btn.classList.add('is-listening');
    } else {
      btn.classList.remove('is-listening');
    }
  }

  function ensureVoiceBar() {
    let bar = document.getElementById('agy-voice-bar');
    if (bar || !document.body) return bar;

    bar = document.createElement('div');
    bar.id = 'agy-voice-bar';
    bar.setAttribute('role', 'status');
    bar.setAttribute('aria-live', 'polite');
    bar.hidden = true;

    const dot = document.createElement('span');
    dot.className = 'agy-voice-dot';
    dot.setAttribute('aria-hidden', 'true');

    const langEl = document.createElement('span');
    langEl.className = 'agy-voice-lang';

    const textEl = document.createElement('span');
    textEl.className = 'agy-voice-text';
    textEl.textContent = 'Listening…';

    const stopBtn = document.createElement('button');
    stopBtn.type = 'button';
    stopBtn.id = 'agy-voice-stop-btn';
    stopBtn.textContent = 'Stop';
    stopBtn.addEventListener('click', () => stopVoiceDictation());

    bar.appendChild(dot);
    bar.appendChild(langEl);
    bar.appendChild(textEl);
    bar.appendChild(stopBtn);
    document.body.appendChild(bar);
    return bar;
  }

  function updateVoiceBar(visible, interimText) {
    const bar = ensureVoiceBar();
    if (!bar) return;
    bar.hidden = !visible;
    if (!visible) return;
    const langEl = bar.querySelector('.agy-voice-lang');
    const textEl = bar.querySelector('.agy-voice-text');
    if (langEl) langEl.textContent = shortVoiceLangCode(getEffectiveVoiceLang());
    if (textEl) textEl.textContent = interimText || 'Listening…';
  }

  function clearVoiceSilenceTimer() {
    if (voiceState.silenceTimer) {
      clearTimeout(voiceState.silenceTimer);
      voiceState.silenceTimer = 0;
    }
  }

  function resetVoiceSilenceTimer(ms) {
    clearVoiceSilenceTimer();
    voiceState.silenceTimer = setTimeout(() => {
      if (voiceState.listening) {
        stopVoiceDictation();
        showToast('Voice dictation paused (silence)');
      }
    }, ms);
  }

  function stopVoiceDictation() {
    clearVoiceSilenceTimer();
    voiceState.listening = false;
    const rec = voiceState.recognition;
    voiceState.recognition = null;
    if (rec) {
      try {
        rec.onresult = null;
        rec.onerror = null;
        rec.onend = null;
        rec.stop();
      } catch (_) {}
    }
    updateVoiceBar(false, '');
    updateVoiceButtonTitle();
  }

  function startVoiceDictation(getTerm) {
    const Ctor = getSpeechRecognitionCtor();
    if (!Ctor) {
      showToast('Voice dictation is not supported here');
      return;
    }
    if (typeof getTerm === 'function') {
      voiceState.getTerm = getTerm;
    }
    stopVoiceDictation();

    let rec;
    try {
      rec = new Ctor();
    } catch (_) {
      showToast('Could not start voice dictation');
      return;
    }

    rec.continuous = true;
    rec.interimResults = true;
    rec.lang = getEffectiveVoiceLang();

    rec.onresult = (event) => {
      resetVoiceSilenceTimer(VOICE_SILENCE_MS);
      let interim = '';
      const results = event && event.results;
      if (!results) return;
      const startIdx = typeof event.resultIndex === 'number' ? event.resultIndex : 0;
      for (let i = startIdx; i < results.length; i++) {
        const res = results[i];
        if (!res || !res[0]) continue;
        const transcript = String(res[0].transcript || '');
        if (res.isFinal) {
          const clean = transcript.replace(/[\r\n]+/g, ' ').trim();
          if (clean) {
            sendTermInput(voiceState.getTerm(), clean + ' ');
          }
        } else {
          interim += transcript;
        }
      }
      updateVoiceBar(true, interim.trim());
    };

    rec.onerror = (event) => {
      const err = event && event.error ? String(event.error) : '';
      if (err === 'aborted') return;
      if (err === 'not-allowed' || err === 'service-not-allowed') {
        showToast('Microphone permission denied');
      } else if (err === 'audio-capture') {
        showToast('No microphone available');
      } else if (err === 'network') {
        showToast('Voice recognition network error');
      } else if (err === 'no-speech') {
        showToast('No speech detected');
      } else if (err) {
        showToast('Voice error: ' + err);
      }
      stopVoiceDictation();
    };

    rec.onend = () => {
      if (voiceState.recognition === rec) {
        stopVoiceDictation();
      }
    };

    voiceState.recognition = rec;
    voiceState.listening = true;
    updateVoiceButtonTitle();
    updateVoiceBar(true, 'Listening…');
    resetVoiceSilenceTimer(VOICE_INITIAL_SILENCE_MS);

    try {
      rec.start();
    } catch (_) {
      stopVoiceDictation();
      showToast('Could not start microphone');
    }
  }

  function closeVoiceLangMenu() {
    const menu = document.getElementById('agy-voice-lang-menu');
    if (menu) menu.hidden = true;
  }

  function openVoiceLangMenu(anchorBtn) {
    if (!document.body || !anchorBtn) return;
    let menu = document.getElementById('agy-voice-lang-menu');
    if (!menu) {
      menu = document.createElement('div');
      menu.id = 'agy-voice-lang-menu';
      menu.setAttribute('role', 'menu');
      menu.hidden = true;
      document.body.appendChild(menu);
      document.addEventListener('click', (e) => {
        if (!menu.hidden && e.target !== menu && !menu.contains(e.target) && e.target !== anchorBtn) {
          closeVoiceLangMenu();
        }
      });
    }

    const current = getVoiceLangPreference();
    menu.textContent = '';
    for (const [code, label] of VOICE_LANG_OPTIONS) {
      const item = document.createElement('button');
      item.type = 'button';
      item.className = 'agy-voice-lang-item';
      item.setAttribute('role', 'menuitemradio');
      item.setAttribute('aria-checked', String(code === current));
      if (code === current) item.classList.add('is-active');
      item.textContent = label + (code ? ' (' + shortVoiceLangCode(code) + ')' : '');
      item.addEventListener('click', () => {
        setVoiceLangPreference(code);
        closeVoiceLangMenu();
        showToast('Voice language: ' + label);
        if (voiceState.listening) {
          stopVoiceDictation();
        }
      });
      menu.appendChild(item);
    }

    const rect = anchorBtn.getBoundingClientRect();
    menu.style.top = Math.max(8, Math.min(window.innerHeight - 270, rect.bottom + 6)) + 'px';
    menu.style.right = Math.max(8, window.innerWidth - rect.right) + 'px';
    menu.hidden = false;
  }

  function makeVoiceToolbarButton(getTerm) {
    const btn = makeToolbarButton('🎤', 'Voice dictation', 'Voice dictation', () => {
      if (voiceState.longPressTriggered) {
        voiceState.longPressTriggered = false;
        return;
      }
      if (voiceState.listening) {
        stopVoiceDictation();
      } else {
        startVoiceDictation(getTerm);
      }
    });
    btn.id = 'agy-voice-btn';
    btn.setAttribute('aria-pressed', 'false');

    btn.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      openVoiceLangMenu(btn);
    });

    btn.addEventListener('pointerdown', (e) => {
      if (e.pointerType === 'mouse' && e.button !== 0) return;
      voiceState.longPressTriggered = false;
      clearTimeout(voiceState.longPressTimer);
      voiceState.longPressTimer = setTimeout(() => {
        voiceState.longPressTriggered = true;
        openVoiceLangMenu(btn);
      }, VOICE_LONG_PRESS_MS);
    });

    const cancelLongPress = () => {
      clearTimeout(voiceState.longPressTimer);
      voiceState.longPressTimer = 0;
    };
    btn.addEventListener('pointerup', cancelLongPress);
    btn.addEventListener('pointercancel', cancelLongPress);
    btn.addEventListener('pointerleave', cancelLongPress);

    setTimeout(updateVoiceButtonTitle, 0);
    return btn;
  }

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden' && voiceState.listening) {
      stopVoiceDictation();
    }
  });
  window.addEventListener('pagehide', () => {
    if (voiceState.listening) {
      stopVoiceDictation();
    }
  });

  // ---------------------------------------------------------------------------
  // 7b. Multi-Session Tab Bar & In-DOM Rename/Close Modals (/api/sessions)
  // ---------------------------------------------------------------------------
  const sessionState = {
    tmuxEnabled: false,
    sessions: [],
    activeSession: null,
    defaultSession: DEFAULT_SESSION_NAME,
    initialized: false,
    busy: false,
    seenActiveInServer: false,
    notifiedEndedFor: '',
    lastRenderedKey: '',
    pollTimer: 0,
  };

  function isValidSessionName(name) {
    return typeof name === 'string' && SESSION_NAME_RE.test(name);
  }

  function normalizeSessionNameInput(raw) {
    if (typeof raw !== 'string') return '';
    return raw.trim().replace(/\s+/g, '-');
  }

  function getUrlSessionName() {
    try {
      const params = new URLSearchParams(window.location.search || '');
      const val = params.get('arg');
      if (val && isValidSessionName(val)) {
        return val;
      }
    } catch (_) {}
    return null;
  }

  function readSavedSessionName() {
    try {
      const raw = window.localStorage && window.localStorage.getItem(SESSION_STORAGE_KEY);
      if (raw && isValidSessionName(raw)) {
        return raw;
      }
    } catch (_) {}
    return null;
  }

  function saveSessionName(name) {
    if (!isValidSessionName(name)) return;
    try {
      if (window.localStorage) {
        window.localStorage.setItem(SESSION_STORAGE_KEY, name);
      }
    } catch (_) {}
  }

  function buildIngressUrl(relativePath) {
    const base = new URL(window.location.href);
    base.search = '';
    base.hash = '';
    if (!base.pathname.endsWith('/')) {
      base.pathname += '/';
    }
    return new URL(relativePath, base).toString();
  }

  function buildSessionPageUrl(sessionName) {
    const url = new URL(window.location.href);
    url.searchParams.set('arg', sessionName);
    return url.toString();
  }

  let sessionResizeTimer = 0;

  function triggerTerminalResize() {
    const dispatchAndRefresh = () => {
      try {
        window.dispatchEvent(new Event('resize'));
      } catch (_) {}
      const term = toolbarTerm || window.term;
      if (term && typeof term.refresh === 'function') {
        term.refresh(0, Math.max(0, (term.rows || 24) - 1));
      }
    };
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(dispatchAndRefresh);
    } else {
      dispatchAndRefresh();
    }
    clearTimeout(sessionResizeTimer);
    sessionResizeTimer = setTimeout(dispatchAndRefresh, 150);
  }

  function restoreDesktopTerminalFocus() {
    const isCoarse =
      typeof window.matchMedia === 'function' && window.matchMedia('(pointer: coarse)').matches;
    if (isCoarse) return;
    const term = toolbarTerm || window.term;
    if (term && typeof term.focus === 'function') {
      term.focus();
    }
  }

  let isNavigatingSession = false;

  window.addEventListener(
    'beforeunload',
    (e) => {
      if (isNavigatingSession) {
        e.stopImmediatePropagation();
      }
    },
    true
  );

  function navigateToSession(sessionName) {
    if (!isValidSessionName(sessionName)) return;
    isNavigatingSession = true;
    try {
      window.onbeforeunload = null;
    } catch (_) {}
    saveSessionName(sessionName);
    window.location.replace(buildSessionPageUrl(sessionName));
  }

  async function apiFetchJson(relativePath, options) {
    const opts = Object.assign(
      {
        method: 'GET',
        credentials: 'same-origin',
        cache: 'no-store',
        headers: {},
      },
      options || {}
    );
    if (opts.body && typeof opts.body !== 'string') {
      opts.headers = Object.assign({ 'Content-Type': 'application/json' }, opts.headers);
      opts.body = JSON.stringify(opts.body);
    }
    const resp = await fetch(buildIngressUrl(relativePath), opts);
    let data = null;
    try {
      data = await resp.json();
    } catch (_) {
      data = null;
    }
    if (!resp.ok) {
      const msg = (data && data.error) || 'Request failed (' + resp.status + ')';
      throw new Error(msg);
    }
    return data;
  }

  function closeSessionModal() {
    const modal = document.getElementById('agy-session-modal');
    if (modal) {
      modal.hidden = true;
      modal.textContent = '';
    }
    restoreDesktopTerminalFocus();
  }

  function ensureSessionModal() {
    let modal = document.getElementById('agy-session-modal');
    if (!modal && document.body) {
      modal = document.createElement('div');
      modal.id = 'agy-session-modal';
      modal.setAttribute('role', 'dialog');
      modal.setAttribute('aria-modal', 'true');
      modal.hidden = true;
      modal.addEventListener('click', (e) => {
        if (e.target === modal) {
          closeSessionModal();
        }
      });
      document.body.appendChild(modal);
    }
    return modal;
  }

  function openRenameSessionModal(sessionName) {
    if (!isValidSessionName(sessionName)) return;
    const modal = ensureSessionModal();
    if (!modal) return;
    modal.textContent = '';

    const card = document.createElement('div');
    card.className = 'agy-modal-card';

    const title = document.createElement('h3');
    title.className = 'agy-modal-title';
    title.textContent = 'Rename session';

    const desc = document.createElement('p');
    desc.className = 'agy-modal-desc';
    desc.textContent = 'Use letters, numbers, hyphens, or underscores (1-48 chars).';

    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'agy-modal-input';
    input.value = sessionName;
    input.maxLength = 48;
    input.setAttribute('aria-label', 'New session name');

    const errEl = document.createElement('p');
    errEl.className = 'agy-modal-error';

    const actions = document.createElement('div');
    actions.className = 'agy-modal-actions';

    const cancelBtn = document.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.className = 'agy-modal-btn';
    cancelBtn.textContent = 'Cancel';
    cancelBtn.addEventListener('click', closeSessionModal);

    const submitBtn = document.createElement('button');
    submitBtn.type = 'button';
    submitBtn.className = 'agy-modal-btn is-primary';
    submitBtn.textContent = 'Rename';

    const submitRename = async () => {
      const normalized = normalizeSessionNameInput(input.value);
      if (!isValidSessionName(normalized)) {
        errEl.textContent = 'Start with a letter/number; use only a-z, 0-9, -, _.';
        input.focus();
        return;
      }
      if (normalized === sessionName) {
        closeSessionModal();
        return;
      }
      submitBtn.disabled = true;
      errEl.textContent = '';
      try {
        const res = await apiFetchJson('api/sessions/' + encodeURIComponent(sessionName), {
          method: 'PATCH',
          body: { newName: normalized },
        });
        const finalName = (res && res.name) || normalized;
        if (sessionState.activeSession === sessionName) {
          sessionState.activeSession = finalName;
          saveSessionName(finalName);
          try {
            window.history.replaceState(null, '', buildSessionPageUrl(finalName));
          } catch (_) {}
        }
        if (res && Array.isArray(res.sessions)) {
          sessionState.sessions = res.sessions;
        }
        renderSessionBar();
        closeSessionModal();
        showToast('Renamed to "' + finalName + '"');
      } catch (err) {
        submitBtn.disabled = false;
        errEl.textContent = err && err.message ? err.message : 'Rename failed';
        input.focus();
      }
    };

    submitBtn.addEventListener('click', submitRename);
    input.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.key === 'Enter') {
        e.preventDefault();
        submitRename();
      } else if (e.key === 'Escape') {
        e.preventDefault();
        closeSessionModal();
      }
    });

    actions.appendChild(cancelBtn);
    actions.appendChild(submitBtn);
    card.appendChild(title);
    card.appendChild(desc);
    card.appendChild(input);
    card.appendChild(errEl);
    card.appendChild(actions);
    modal.appendChild(card);
    modal.hidden = false;

    setTimeout(() => {
      input.focus();
      input.select();
    }, 0);
  }

  function openCloseSessionModal(sessionName) {
    if (!isValidSessionName(sessionName)) return;
    const modal = ensureSessionModal();
    if (!modal) return;
    modal.textContent = '';

    const card = document.createElement('div');
    card.className = 'agy-modal-card';

    const title = document.createElement('h3');
    title.className = 'agy-modal-title';
    title.textContent = 'Close session "' + sessionName + '"?';

    const desc = document.createElement('p');
    desc.className = 'agy-modal-desc';
    desc.textContent =
      'Any running Antigravity task in this session will be stopped. Other sessions stay untouched.';

    const errEl = document.createElement('p');
    errEl.className = 'agy-modal-error';

    const actions = document.createElement('div');
    actions.className = 'agy-modal-actions';

    const cancelBtn = document.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.className = 'agy-modal-btn';
    cancelBtn.textContent = 'Cancel';
    cancelBtn.addEventListener('click', closeSessionModal);

    const confirmBtn = document.createElement('button');
    confirmBtn.type = 'button';
    confirmBtn.className = 'agy-modal-btn is-danger';
    confirmBtn.textContent = 'Close session';

    const submitClose = async () => {
      confirmBtn.disabled = true;
      errEl.textContent = '';
      try {
        const res = await apiFetchJson('api/sessions/' + encodeURIComponent(sessionName), {
          method: 'DELETE',
        });
        const remaining = (res && Array.isArray(res.remaining) && res.remaining) || [];
        if (res && Array.isArray(res.sessions)) {
          sessionState.sessions = res.sessions;
        }
        if (sessionState.activeSession === sessionName) {
          if (remaining.length > 0) {
            navigateToSession(remaining[0]);
            return;
          }
          // Last session closed: start a fresh default Antigravity session
          const nextName = DEFAULT_SESSION_NAME;
          navigateToSession(nextName);
          return;
        }
        renderSessionBar();
        closeSessionModal();
        showToast('Closed "' + sessionName + '"');
      } catch (err) {
        confirmBtn.disabled = false;
        errEl.textContent = err && err.message ? err.message : 'Failed to close session';
      }
    };

    confirmBtn.addEventListener('click', submitClose);
    card.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.key === 'Escape') {
        e.preventDefault();
        closeSessionModal();
      }
    });

    actions.appendChild(cancelBtn);
    actions.appendChild(confirmBtn);
    card.appendChild(title);
    card.appendChild(desc);
    card.appendChild(errEl);
    card.appendChild(actions);
    modal.appendChild(card);
    modal.hidden = false;

    setTimeout(() => {
      confirmBtn.focus();
    }, 0);
  }

  async function createAndSwitchSession() {
    if (sessionState.busy) return;
    sessionState.busy = true;
    const newBtn = document.getElementById('agy-session-new-btn');
    if (newBtn) {
      newBtn.disabled = true;
      newBtn.textContent = '…';
    }
    try {
      const term = toolbarTerm || window.term;
      const payload = {};
      if (term && typeof term.cols === 'number' && typeof term.rows === 'number') {
        payload.cols = term.cols;
        payload.rows = term.rows;
      }
      const res = await apiFetchJson('api/sessions', {
        method: 'POST',
        body: payload,
      });
      if (res && isValidSessionName(res.name)) {
        navigateToSession(res.name);
        return;
      }
    } catch (err) {
      showToast(err && err.message ? err.message : 'Could not create session');
    } finally {
      sessionState.busy = false;
      if (newBtn) {
        newBtn.disabled = false;
        newBtn.textContent = '+ New';
      }
    }
  }

  function ensureSessionBarElement() {
    if (!document.body) return null;
    injectHelperStyles();

    let bar = document.getElementById('agy-session-bar');
    if (bar) return bar;

    bar = document.createElement('div');
    bar.id = 'agy-session-bar';
    bar.setAttribute('role', 'region');
    bar.setAttribute('aria-label', 'Antigravity sessions');

    const tabs = document.createElement('div');
    tabs.id = 'agy-session-tabs';
    tabs.setAttribute('role', 'tablist');
    tabs.setAttribute('aria-label', 'Terminal sessions');

    const actions = document.createElement('div');
    actions.id = 'agy-session-actions';

    const renameBtn = document.createElement('button');
    renameBtn.type = 'button';
    renameBtn.id = 'agy-session-rename-btn';
    renameBtn.textContent = '✎';
    renameBtn.setAttribute('aria-label', 'Rename current session');
    renameBtn.title = 'Rename current session';
    renameBtn.addEventListener('click', () => {
      if (sessionState.activeSession) {
        openRenameSessionModal(sessionState.activeSession);
      }
    });

    const newBtn = document.createElement('button');
    newBtn.type = 'button';
    newBtn.id = 'agy-session-new-btn';
    newBtn.textContent = '+ New';
    newBtn.setAttribute('aria-label', 'New Antigravity session');
    newBtn.title = 'Start a new persistent Antigravity session';
    newBtn.addEventListener('click', createAndSwitchSession);

    actions.appendChild(renameBtn);
    actions.appendChild(newBtn);

    bar.appendChild(tabs);
    bar.appendChild(actions);

    bar.addEventListener('mousedown', (e) => {
      if (e.target && typeof e.target.closest === 'function' && e.target.closest('button')) {
        e.preventDefault();
      }
    });

    document.body.appendChild(bar);
    if (!document.body.classList.contains('agy-has-session-bar')) {
      document.body.classList.add('agy-has-session-bar');
      triggerTerminalResize();
    }
    return bar;
  }

  function renderSessionBar() {
    if (!sessionState.tmuxEnabled || !document.body) return;
    const bar = ensureSessionBarElement();
    if (!bar) return;
    const tabsEl = document.getElementById('agy-session-tabs');
    if (!tabsEl) return;

    const list = sessionState.sessions.slice();
    const active = sessionState.activeSession || sessionState.defaultSession || DEFAULT_SESSION_NAME;
    if (isValidSessionName(active) && !list.some((s) => s.name === active)) {
      list.unshift({ name: active, attached: 1, windows: 1, created: 0 });
    }

    const renderKey =
      active + '|' + list.map((s) => s.name + ':' + (s.attached > 0 ? '1' : '0')).join(',');
    if (renderKey === sessionState.lastRenderedKey && tabsEl.childElementCount > 0) {
      return;
    }
    sessionState.lastRenderedKey = renderKey;

    tabsEl.textContent = '';
    let activeTabNode = null;

    for (const sess of list) {
      const isActive = sess.name === active;
      const tabWrap = document.createElement('div');
      tabWrap.className = 'agy-session-tab';
      if (isActive) tabWrap.classList.add('is-active');
      if (sess.attached > 0) tabWrap.classList.add('is-attached');
      tabWrap.setAttribute('data-session', sess.name);

      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'agy-session-tab-btn';
      btn.setAttribute('role', 'tab');
      btn.setAttribute('aria-selected', String(isActive));
      btn.title = isActive
        ? 'Active session: ' + sess.name + ' (double-click to rename)'
        : 'Switch to session ' + sess.name;

      const dot = document.createElement('span');
      dot.className = 'agy-session-dot';
      dot.setAttribute('aria-hidden', 'true');

      const label = document.createElement('span');
      label.className = 'agy-session-label';
      label.textContent = sess.name;

      btn.appendChild(dot);
      btn.appendChild(label);

      btn.addEventListener('click', () => {
        if (sess.name === sessionState.activeSession) {
          restoreDesktopTerminalFocus();
          return;
        }
        navigateToSession(sess.name);
      });

      btn.addEventListener('dblclick', (e) => {
        e.preventDefault();
        openRenameSessionModal(sess.name);
      });

      const closeBtn = document.createElement('button');
      closeBtn.type = 'button';
      closeBtn.className = 'agy-session-close';
      closeBtn.textContent = '×';
      closeBtn.setAttribute('aria-label', 'Close session ' + sess.name);
      closeBtn.title = 'Close session ' + sess.name;
      closeBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        openCloseSessionModal(sess.name);
      });

      tabWrap.appendChild(btn);
      tabWrap.appendChild(closeBtn);
      tabsEl.appendChild(tabWrap);

      if (isActive) {
        activeTabNode = tabWrap;
      }
    }

    if (activeTabNode && typeof activeTabNode.scrollIntoView === 'function') {
      try {
        activeTabNode.scrollIntoView({ inline: 'nearest', block: 'nearest' });
      } catch (_) {}
    }
  }

  async function refreshSessions(isInitial) {
    if (typeof fetch !== 'function') return;
    try {
      const data = await apiFetchJson('api/sessions');
      if (!data || typeof data !== 'object') return;

      sessionState.tmuxEnabled = Boolean(data.tmuxEnabled);
      sessionState.defaultSession = isValidSessionName(data.defaultSession)
        ? data.defaultSession
        : DEFAULT_SESSION_NAME;
      sessionState.sessions = Array.isArray(data.sessions) ? data.sessions : [];

      if (!sessionState.tmuxEnabled) {
        const existingBar = document.getElementById('agy-session-bar');
        if (existingBar) existingBar.remove();
        if (document.body) {
          document.body.classList.remove('agy-has-session-bar');
        }
        if (sessionState.pollTimer) {
          clearInterval(sessionState.pollTimer);
          sessionState.pollTimer = 0;
        }
        return;
      }

      if (isInitial || !sessionState.initialized) {
        sessionState.initialized = true;
        const urlSession = getUrlSessionName();
        const savedSession = readSavedSessionName();

        if (!urlSession) {
          if (
            savedSession &&
            savedSession !== sessionState.defaultSession &&
            sessionState.sessions.some((s) => s.name === savedSession)
          ) {
            navigateToSession(savedSession);
            return;
          }
          sessionState.activeSession = sessionState.defaultSession;
          saveSessionName(sessionState.activeSession);
          try {
            window.history.replaceState(null, '', buildSessionPageUrl(sessionState.activeSession));
          } catch (_) {}
        } else {
          sessionState.activeSession = urlSession;
          saveSessionName(urlSession);
        }
        reportPresence(false);
      }

      const activePresent = sessionState.sessions.some((s) => s.name === sessionState.activeSession);
      if (activePresent) {
        sessionState.seenActiveInServer = true;
        sessionState.notifiedEndedFor = '';
      } else if (
        sessionState.seenActiveInServer &&
        sessionState.activeSession &&
        sessionState.notifiedEndedFor !== sessionState.activeSession
      ) {
        sessionState.notifiedEndedFor = sessionState.activeSession;
        showToast('Session "' + sessionState.activeSession + '" ended');
      }

      renderSessionBar();
    } catch (_) {
      // Session API unavailable (e.g. direct ttyd without proxy); keep terminal usable
    }
  }

  function startSessionManager() {
    refreshSessions(true);
    if (!sessionState.pollTimer) {
      sessionState.pollTimer = setInterval(() => {
        if (document.visibilityState === 'hidden') return;
        refreshSessions(false);
      }, SESSION_POLL_MS);
    }
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') {
        refreshSessions(false);
      }
    });
    window.addEventListener('focus', () => {
      refreshSessions(false);
    });
  }

  // ---------------------------------------------------------------------------
  // 8. Attach to `window.term` (xterm.js instance exposed by ttyd)
  // ---------------------------------------------------------------------------
  let attachedTerm = null;

  function attachToTerm(term) {
    if (!term || term === attachedTerm) return;
    attachedTerm = term;

    injectHelperStyles();
    applyInitialFontSize(term);
    attachTouchScroll(term);
    attachUrlClickFallback(term);
    ensureFloatingToolbar(term);

    // 8a. Register OSC 52 handler for tmux / CLI clipboard writes (read requests are ignored)
    if (term.parser && typeof term.parser.registerOscHandler === 'function') {
      term.parser.registerOscHandler(52, (data) => {
        const res = decodeOsc52(data);
        if (res.kind === 'write' && res.text) {
          copyToClipboard(res.text, true);
        }
        return true;
      });
    }

    // 8b. Explicit keyboard copy shortcuts (Cmd+C or Ctrl+Shift+C when text is selected)
    window.addEventListener(
      'keydown',
      (e) => {
        if (
          document.activeElement &&
          typeof document.activeElement.closest === 'function' &&
          document.activeElement.closest('#agy-session-modal')
        ) {
          return;
        }
        const hasSel = typeof term.hasSelection === 'function' && term.hasSelection();
        if (!hasSel) return;

        const isExplicitCopy =
          (e.metaKey && (e.key === 'c' || e.key === 'C')) ||
          (e.ctrlKey && e.shiftKey && (e.key === 'c' || e.key === 'C'));
        if (isExplicitCopy) {
          const sel = term.getSelection();
          if (sel) {
            copyToClipboard(sel, true);
          }
        }
      },
      true
    );

    // 8c. Register Link Provider so ALL lines (1..N) of a wrapped URL are clickable
    if (typeof term.registerLinkProvider === 'function') {
      term.registerLinkProvider({
        provideLinks(bufferLineNumber, callback) {
          try {
            const row = bufferLineNumber - 1;
            const wrappedList = scanBufferForWrappedUrls(term, row);
            const links = [];

            for (const item of wrappedList) {
              if (row >= item.startRow && row <= item.endRow && item.endRow > item.startRow) {
                const lineObj = term.buffer.active.getLine(row);
                if (!lineObj) continue;
                const lineStr = lineObj.translateToString(true);
                const cleaned = cleanTerminalRow(lineStr);
                if (!cleaned) continue;
                const fragment = row === item.startRow ? item.firstLineUrl : cleaned;
                const idx = lineStr.indexOf(fragment);
                if (idx === -1) continue;
                const startCol = idx + 1;
                const endCol = startCol + fragment.length - 1;

                links.push({
                  range: {
                    start: { x: startCol, y: bufferLineNumber },
                    end: { x: endCol, y: bufferLineNumber },
                  },
                  text: item.fullUrl,
                  activate(_event, text) {
                    openUrlSafely(text);
                  },
                });
              }
            }
            callback(links);
          } catch (_) {
            callback([]);
          }
        },
      });
    }
  }

  function pollForTerm() {
    const term =
      window.term ||
      (document.querySelector('.xterm-helper-textarea') &&
        document.querySelector('.xterm-helper-textarea').__xtermTerminal);
    if (term) {
      attachToTerm(term);
      injectHelperStyles();
      attachTouchScroll(term);
      attachUrlClickFallback(term);
      ensureFloatingToolbar(term);
    }
  }

  // ---------------------------------------------------------------------------
  // 9. Home Assistant Sidebar Custom Antigravity Icon (same-origin window.top)
  // ---------------------------------------------------------------------------
  const ANTIGRAVITY_ICON_NAME = 'agy:antigravity';
  const ANTIGRAVITY_SVG_PATH =
    'M12,2.34C14.9,2.34 16.5,5.1 17.8,10.8C18.7,14.8 19.8,18.6 22.25,20.6' +
    'C22.65,20.95 22.6,21.55 22,21.65C21.3,21.75 20.2,21.1 19,19.95' +
    'C16.9,17.9 15.3,12.66 12,12.66C8.7,12.66 7.1,17.9 5,19.95' +
    'C3.8,21.1 2.7,21.75 2,21.65C1.4,21.55 1.35,20.95 1.75,20.6' +
    'C4.2,18.6 5.3,14.8 6.2,10.8C7.5,5.1 9.1,2.34 12,2.34Z';

  function applyIconToHaSidebar(targetWin) {
    try {
      if (!targetWin || !targetWin.document) return false;

      targetWin.customIconsets = targetWin.customIconsets || {};
      if (!targetWin.customIconsets.agy) {
        targetWin.customIconsets.agy = function () {
          return Promise.resolve({
            path: ANTIGRAVITY_SVG_PATH,
            viewBox: '0 0 24 24',
          });
        };
      }

      const ha = targetWin.document.querySelector('home-assistant');
      const main = ha && ha.shadowRoot && ha.shadowRoot.querySelector('home-assistant-main');
      const sidebar = main && main.shadowRoot && main.shadowRoot.querySelector('ha-sidebar');
      const sidebarRoot = sidebar && sidebar.shadowRoot;
      if (!sidebarRoot) return false;

      const candidates = sidebarRoot.querySelectorAll(
        'ha-md-list-item, a, paper-icon-item, [data-panel], [href]'
      );

      for (const el of candidates) {
        const panel = (el.getAttribute && el.getAttribute('data-panel')) || '';
        const href = (el.getAttribute && el.getAttribute('href')) || '';
        const isAntigravity =
          panel.includes('antigravity_terminal') ||
          href.includes('antigravity_terminal') ||
          (el.textContent && el.textContent.trim() === 'Antigravity');

        if (!isAntigravity) continue;

        const haIcon =
          el.querySelector('ha-icon') ||
          (el.shadowRoot && el.shadowRoot.querySelector('ha-icon'));
        if (!haIcon) continue;

        if (haIcon.icon !== ANTIGRAVITY_ICON_NAME) {
          haIcon.icon = ANTIGRAVITY_ICON_NAME;
        }
        if (haIcon.getAttribute('icon') !== ANTIGRAVITY_ICON_NAME) {
          haIcon.setAttribute('icon', ANTIGRAVITY_ICON_NAME);
        }

        const svgIcon = haIcon.shadowRoot && haIcon.shadowRoot.querySelector('ha-svg-icon');
        if (svgIcon) {
          if (svgIcon.path !== ANTIGRAVITY_SVG_PATH) {
            svgIcon.path = ANTIGRAVITY_SVG_PATH;
          }
          const pathNode = svgIcon.shadowRoot && svgIcon.shadowRoot.querySelector('path');
          if (pathNode && pathNode.getAttribute('d') !== ANTIGRAVITY_SVG_PATH) {
            pathNode.setAttribute('d', ANTIGRAVITY_SVG_PATH);
          }
        }
      }

      if (!sidebar.__agyIconObserverAttached && typeof targetWin.MutationObserver === 'function') {
        sidebar.__agyIconObserverAttached = true;
        const obs = new targetWin.MutationObserver(() => {
          applyIconToHaSidebar(targetWin);
        });
        obs.observe(sidebarRoot, { childList: true, subtree: true });
      }
      return true;
    } catch (_) {
      return false;
    }
  }

  function syncSidebarIcon() {
    try {
      if (window.parent && window.parent !== window) {
        applyIconToHaSidebar(window.parent);
      }
    } catch (_) {}
    try {
      if (window.top && window.top !== window) {
        applyIconToHaSidebar(window.top);
      }
    } catch (_) {}
  }

  // ---------------------------------------------------------------------------
  // 10. Focus/Visibility Presence Reporter (for away-only approval push alerts)
  // ---------------------------------------------------------------------------
  const PRESENCE_HEARTBEAT_MS = 15000;
  const presenceClientId = 'c-' + Math.random().toString(36).slice(2, 10) + '-' + Date.now().toString(36);
  let lastPresenceKey = '';
  let lastPresenceSentAt = 0;

  function isTerminalFocused() {
    if (typeof document === 'undefined' || document.visibilityState !== 'visible') {
      return false;
    }
    if (typeof document.hasFocus === 'function' && document.hasFocus()) {
      return true;
    }
    try {
      if (window.top && window.top !== window && window.top.document && typeof window.top.document.hasFocus === 'function') {
        return Boolean(window.top.document.hasFocus());
      }
    } catch (_) {
      // Cross-origin parent frame: fall back to visibilityState === 'visible'
      return true;
    }
    return false;
  }

  function reportPresence(leaving) {
    const isLeaving = Boolean(leaving);
    const visible = !isLeaving && typeof document !== 'undefined' && document.visibilityState === 'visible';
    const focused = !isLeaving && isTerminalFocused();
    const session = sessionState.activeSession || DEFAULT_SESSION_NAME;
    const payload = {
      clientId: presenceClientId,
      session,
      visible,
      focused,
      leaving: isLeaving,
    };
    const key = session + '|' + (visible ? '1' : '0') + '|' + (focused ? '1' : '0') + '|' + (isLeaving ? '1' : '0');
    const now = Date.now();
    if (!isLeaving && key === lastPresenceKey && now - lastPresenceSentAt < PRESENCE_HEARTBEAT_MS - 1000) {
      return;
    }
    lastPresenceKey = key;
    lastPresenceSentAt = now;

    const url = buildIngressUrl('api/presence');
    const body = JSON.stringify(payload);
    if (isLeaving || !focused) {
      if (typeof navigator !== 'undefined' && typeof navigator.sendBeacon === 'function' && typeof Blob === 'function') {
        try {
          if (navigator.sendBeacon(url, new Blob([body], { type: 'application/json' }))) {
            return;
          }
        } catch (_) {}
      }
    }
    if (typeof fetch === 'function') {
      try {
        fetch(url, {
          method: 'POST',
          credentials: 'same-origin',
          cache: 'no-store',
          keepalive: isLeaving || !focused,
          headers: { 'Content-Type': 'application/json' },
          body,
        }).catch(() => {});
      } catch (_) {}
    }
  }

  function startPresenceReporter() {
    reportPresence(false);
    document.addEventListener('visibilitychange', () => {
      reportPresence(document.visibilityState === 'hidden');
    });
    window.addEventListener('focus', () => reportPresence(false));
    window.addEventListener('blur', () => setTimeout(() => reportPresence(false), 50));
    try {
      if (window.top && window.top !== window) {
        window.top.addEventListener('focus', () => reportPresence(false));
        window.top.addEventListener('blur', () => setTimeout(() => reportPresence(false), 50));
      }
    } catch (_) {}
    window.addEventListener('pagehide', () => reportPresence(true));
    window.addEventListener('beforeunload', () => reportPresence(true));
    setInterval(() => {
      if (isTerminalFocused()) {
        reportPresence(false);
      }
    }, PRESENCE_HEARTBEAT_MS);
  }

  startSessionManager();
  startPresenceReporter();
  pollForTerm();
  syncSidebarIcon();
  setInterval(pollForTerm, 1000);
  setInterval(syncSidebarIcon, 2500);
})();
