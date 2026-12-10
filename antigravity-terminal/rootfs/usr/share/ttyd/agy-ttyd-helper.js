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
 *    responsive per-device font sizing/zoom, and a collapsible top utility bar
 *    for copy/paste, paging, bottom-jump, zoom, and keyboard toggle.
 * 4. Adds a visualViewport-aware bottom mobile key bar (Esc, sticky Ctrl with
 *    IME/SwiftKey interception, Ctrl+C, Tab/Shift+Tab, repeatable arrows and
 *    Backspace, Home/End, Ctrl+O), a native Compose drawer (fixing mobile
 *    keyboard autocorrect, word deletion, and paste), and a long-press Copy
 *    Sheet rendering selectable <pre> text with one-tap Copy Line/Screen/All.
 */
(function () {
  'use strict';

  const OSC52_MAX = 1000000;
  const BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
  const URL_CONT_REGEX = /^[A-Za-z0-9\-._~:/?#\[\]@!$&'()*+,;=%]+$/;

  const TMUX_USER_KEY_PAGE_UP = '\x1b[998~';
  const TMUX_USER_KEY_PAGE_DOWN = '\x1b[997~';
  const TMUX_USER_KEY_BOTTOM = '\x1b[999~';

  const FONT_SIZE_MIN = 8;
  const FONT_SIZE_MAX = 24;
  const FONT_SIZE_DESKTOP_DEFAULT = 14;
  const FONT_SIZE_MOBILE_DEFAULT = 11;
  const MOBILE_BREAKPOINT_PX = 600;
  const FONT_SIZE_STORAGE_KEY = 'agy_term_font_size';
  const TOUCH_SLOP_PX = 6;
  const KEYBOARD_DISMISS_DRAG_PX = 36;

  let lastOpenedTime = 0;
  let cachedWrappedUrls = [];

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

  function isOverlayTarget(target) {
    return Boolean(
      target &&
        typeof target.closest === 'function' &&
        target.closest(
          '#agy-terminal-toolbar-wrap, #agy-mobile-bar-wrap, #agy-compose-panel, #agy-copy-modal'
        )
    );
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
        'top:max(12px, calc(12px + var(--agy-vv-top, 0px) + env(safe-area-inset-top, 0px)))',
        'left:50%',
        'transform:translateX(-50%)',
        'z-index:45',
        'background:#161b22',
        'color:#e6edf3',
        'border:1px solid #30363d',
        'padding:6px 12px',
        'border-radius:6px',
        'font:13px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',
        'box-shadow:0 4px 14px rgba(0,0,0,0.45)',
        'pointer-events:none',
        'white-space:nowrap',
        'transition:opacity 0.25s ease',
        'opacity:0',
      ].join(';');
      document.body.appendChild(toast);
    }
    toast.textContent = message;
    toast.style.opacity = '1';
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      toast.style.opacity = '0';
    }, 1600);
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
      'html, body, #terminal, .xterm { overscroll-behavior: none; }',
      '.xterm-viewport {',
      '  --agy-sb-thumb: #8b949e;',
      '  --agy-sb-track: #0f1419;',
      '  scrollbar-color: var(--agy-sb-thumb) var(--agy-sb-track);',
      '  scrollbar-width: thin;',
      '  -webkit-overflow-scrolling: touch;',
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
      '  top: max(6px, calc(6px + var(--agy-vv-top, 0px) + env(safe-area-inset-top, 0px)));',
      '  right: max(6px, env(safe-area-inset-right, 0px));',
      '  z-index: 25;',
      '  display: flex;',
      '  align-items: center;',
      '  gap: 4px;',
      '  max-inline-size: calc(100vw - 12px - env(safe-area-inset-left, 0px) - env(safe-area-inset-right, 0px));',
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
      '  #agy-terminal-toolbar-wrap { --agy-btn-size: 36px; }',
      '}',
      '#agy-terminal-toolbar {',
      '  display: flex;',
      '  align-items: center;',
      '  gap: 4px;',
      '  min-inline-size: 0;',
      '  overflow-x: auto;',
      '  scrollbar-width: none;',
      '  scroll-snap-type: x proximity;',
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
      '  #agy-terminal-toolbar-wrap, #agy-terminal-toolbar-wrap button,',
      '  #agy-mobile-bar-wrap, #agy-mobile-bar-wrap button,',
      '  #agy-compose-panel, #agy-copy-modal .agy-modal-card {',
      '    border: 1px solid ButtonText;',
      '    background: ButtonFace;',
      '    color: ButtonText;',
      '  }',
      '  #agy-terminal-toolbar [role="separator"] {',
      '    border-inline-start-color: ButtonText;',
      '  }',
      '}',
      /* Compact Bottom Key Bar + Compose Drawer */
      '#agy-mobile-bar-wrap {',
      '  --agy-key-h: 34px;',
      '  position: fixed;',
      '  left: max(4px, env(safe-area-inset-left, 0px));',
      '  right: max(4px, env(safe-area-inset-right, 0px));',
      '  bottom: max(4px, calc(var(--agy-kb-offset, 0px) + env(safe-area-inset-bottom, 0px)));',
      '  z-index: 30;',
      '  display: flex;',
      '  flex-direction: column;',
      '  align-items: flex-end;',
      '  gap: 4px;',
      '  pointer-events: none;',
      '  font: 600 12px/1 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;',
      '}',
      '@media (pointer: coarse) {',
      '  #agy-mobile-bar-wrap { --agy-key-h: 36px; }',
      '}',
      '#agy-mobile-bar-wrap.agy-bar-expanded {',
      '  align-items: stretch;',
      '}',
      '#agy-mobile-keybar {',
      '  pointer-events: auto;',
      '  display: flex;',
      '  align-items: center;',
      '  gap: 4px;',
      '  padding: 3px;',
      '  background: rgba(22, 27, 34, 0.95);',
      '  border: 1px solid #30363d;',
      '  border-radius: 8px;',
      '  box-shadow: 0 4px 16px rgba(0, 0, 0, 0.5);',
      '  backdrop-filter: blur(8px);',
      '  max-inline-size: 100%;',
      '  touch-action: manipulation;',
      '}',
      '#agy-mobile-keys-strip {',
      '  display: flex;',
      '  align-items: center;',
      '  gap: 4px;',
      '  flex: 1 1 auto;',
      '  min-inline-size: 0;',
      '  overflow-x: auto;',
      '  scrollbar-width: none;',
      '  -webkit-overflow-scrolling: touch;',
      '  touch-action: pan-x;',
      '}',
      '#agy-mobile-keys-strip::-webkit-scrollbar { display: none; }',
      '#agy-mobile-keys-strip[hidden], #agy-mobile-compose-btn[hidden] { display: none; }',
      '#agy-mobile-bar-wrap button {',
      '  min-inline-size: var(--agy-key-h);',
      '  min-block-size: var(--agy-key-h);',
      '  padding: 0 8px;',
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
      '#agy-mobile-bar-wrap button.agy-key-active {',
      '  background: #1f6feb;',
      '  border-color: #58a6ff;',
      '  color: #ffffff;',
      '}',
      '#agy-mobile-bar-wrap button.agy-key-danger {',
      '  color: #ff7b72;',
      '}',
      '#agy-mobile-bar-wrap button.agy-key-primary {',
      '  background: #1f6feb;',
      '  border-color: #388bfd;',
      '  color: #ffffff;',
      '}',
      '#agy-compose-panel {',
      '  pointer-events: auto;',
      '  display: flex;',
      '  flex-direction: column;',
      '  gap: 6px;',
      '  padding: 6px;',
      '  background: rgba(15, 20, 25, 0.97);',
      '  border: 1px solid #388bfd;',
      '  border-radius: 10px;',
      '  box-shadow: 0 -4px 20px rgba(0, 0, 0, 0.6);',
      '  backdrop-filter: blur(10px);',
      '}',
      '#agy-compose-panel[hidden] { display: none; }',
      '#agy-compose-header {',
      '  display: flex;',
      '  align-items: center;',
      '  justify-content: space-between;',
      '  gap: 4px;',
      '}',
      '#agy-compose-title {',
      '  color: #8b949e;',
      '  font-size: 11px;',
      '  font-weight: 600;',
      '  padding-inline-start: 2px;',
      '  white-space: nowrap;',
      '}',
      '#agy-compose-actions {',
      '  display: flex;',
      '  align-items: center;',
      '  gap: 4px;',
      '  flex-wrap: nowrap;',
      '  overflow-x: auto;',
      '  scrollbar-width: none;',
      '}',
      '#agy-compose-actions::-webkit-scrollbar { display: none; }',
      '#agy-compose-actions button {',
      '  min-block-size: 30px;',
      '  min-inline-size: 30px;',
      '  padding: 0 8px;',
      '  font-size: 12px;',
      '}',
      '#agy-compose-input {',
      '  width: 100%;',
      '  box-sizing: border-box;',
      '  min-height: 44px;',
      '  max-height: 112px;',
      '  padding: 8px 10px;',
      '  background: #161b22;',
      '  color: #e6edf3;',
      '  border: 1px solid #30363d;',
      '  border-radius: 6px;',
      '  font: 400 15px/1.35 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;',
      '  resize: none;',
      '  outline: none;',
      '  user-select: text;',
      '  -webkit-user-select: text;',
      '}',
      '#agy-compose-input:focus {',
      '  border-color: #58a6ff;',
      '}',
      /* Native Selectable Copy Modal */
      '#agy-copy-modal {',
      '  position: fixed;',
      '  inset: 0;',
      '  z-index: 40;',
      '  background: rgba(0, 0, 0, 0.72);',
      '  display: flex;',
      '  align-items: center;',
      '  justify-content: center;',
      '  padding: max(10px, env(safe-area-inset-top, 0px)) max(10px, env(safe-area-inset-right, 0px)) max(10px, env(safe-area-inset-bottom, 0px)) max(10px, env(safe-area-inset-left, 0px));',
      '  box-sizing: border-box;',
      '}',
      '#agy-copy-modal[hidden] { display: none; }',
      '#agy-copy-modal .agy-modal-card {',
      '  width: min(720px, 100%);',
      '  height: min(78vh, 620px);',
      '  display: flex;',
      '  flex-direction: column;',
      '  gap: 8px;',
      '  padding: 10px;',
      '  background: #0f1419;',
      '  border: 1px solid #30363d;',
      '  border-radius: 10px;',
      '  box-shadow: 0 8px 30px rgba(0, 0, 0, 0.65);',
      '  color: #e6edf3;',
      '  font: 600 13px/1.2 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;',
      '  box-sizing: border-box;',
      '}',
      '#agy-copy-modal .agy-modal-head {',
      '  display: flex;',
      '  align-items: center;',
      '  justify-content: space-between;',
      '  gap: 6px;',
      '  flex-wrap: wrap;',
      '}',
      '#agy-copy-modal .agy-modal-btns {',
      '  display: flex;',
      '  align-items: center;',
      '  gap: 6px;',
      '}',
      '#agy-copy-modal button {',
      '  min-block-size: 34px;',
      '  padding: 0 10px;',
      '  background: #21262d;',
      '  color: #e6edf3;',
      '  border: 1px solid #30363d;',
      '  border-radius: 6px;',
      '  font: 600 12px/1 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;',
      '  cursor: pointer;',
      '  touch-action: manipulation;',
      '}',
      '#agy-copy-modal button.agy-key-primary {',
      '  background: #1f6feb;',
      '  border-color: #388bfd;',
      '  color: #ffffff;',
      '}',
      '#agy-copy-modal .agy-modal-hint {',
      '  color: #8b949e;',
      '  font-size: 11px;',
      '  font-weight: 400;',
      '}',
      '#agy-copy-content {',
      '  flex: 1 1 auto;',
      '  width: 100%;',
      '  margin: 0;',
      '  box-sizing: border-box;',
      '  padding: 10px;',
      '  background: #161b22;',
      '  color: #e6edf3;',
      '  border: 1px solid #30363d;',
      '  border-radius: 6px;',
      '  font: 400 12px/1.45 Menlo, Monaco, Consolas, "Liberation Mono", monospace;',
      '  white-space: pre-wrap;',
      '  word-break: break-word;',
      '  overflow-y: auto;',
      '  user-select: text;',
      '  -webkit-user-select: text;',
      '  -webkit-touch-callout: default;',
      '  -webkit-overflow-scrolling: touch;',
      '}',
      '#agy-copy-content .agy-copy-line-focus {',
      '  background: rgba(56, 139, 253, 0.25);',
      '  border-radius: 3px;',
      '}',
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

  function pasteToTerminal(term, text) {
    if (!term || !text) return false;
    if (typeof term.paste === 'function') {
      term.paste(text);
      return true;
    }
    return sendTermInput(term, text);
  }

  // Sticky Ctrl modifier state (intercepts next user keystroke even on SwiftKey/IME)
  let ctrlArmed = false;
  const ctrlButtons = new Set();

  function setCtrlArmed(next) {
    const val = Boolean(next);
    if (ctrlArmed === val) return;
    ctrlArmed = val;
    ctrlButtons.forEach((btn) => {
      btn.setAttribute('aria-pressed', String(ctrlArmed));
      btn.classList.toggle('agy-key-active', ctrlArmed);
    });
  }

  function toCtrlChar(ch) {
    if (!ch || typeof ch !== 'string') return null;
    const code = ch.charCodeAt(0);
    if (code >= 97 && code <= 122) return String.fromCharCode(code - 96); // a-z
    if (code >= 65 && code <= 90) return String.fromCharCode(code - 64); // A-Z
    if (ch === '@' || ch === ' ') return '\x00';
    if (ch === '[') return '\x1b';
    if (ch === '\\') return '\x1c';
    if (ch === ']') return '\x1d';
    if (ch === '^') return '\x1e';
    if (ch === '_') return '\x1f';
    if (ch === '?') return '\x7f';
    return null;
  }

  function installCtrlAndInputHook(term) {
    if (!term) return;

    const coreService = term._core && term._core.coreService;
    if (
      coreService &&
      typeof coreService.triggerDataEvent === 'function' &&
      !coreService.__agyCtrlWrapped
    ) {
      coreService.__agyCtrlWrapped = true;
      const origTrigger = coreService.triggerDataEvent.bind(coreService);
      coreService.triggerDataEvent = function (data, wasFromUserInput) {
        if (ctrlArmed && wasFromUserInput && typeof data === 'string' && data.length > 0) {
          const ctrlSeq = toCtrlChar(data[0]);
          setCtrlArmed(false);
          if (ctrlSeq !== null) {
            const rest = data.length > 1 ? data.slice(1) : '';
            return origTrigger(ctrlSeq + rest, true);
          }
        }
        return origTrigger(data, wasFromUserInput);
      };
    }

    const textarea =
      (term.textarea) ||
      (term.element && term.element.querySelector('.xterm-helper-textarea')) ||
      document.querySelector('.xterm-helper-textarea');
    if (textarea && !textarea.__agyInputHardened) {
      textarea.__agyInputHardened = true;
      textarea.setAttribute('autocomplete', 'off');
      textarea.setAttribute('autocorrect', 'off');
      textarea.setAttribute('autocapitalize', 'none');
      textarea.setAttribute('spellcheck', 'false');
      textarea.setAttribute('data-gramm', 'false');
      textarea.setAttribute('data-gramm_editor', 'false');
      textarea.setAttribute('data-enable-grammarly', 'false');
      textarea.setAttribute('data-lpignore', 'true');
      textarea.setAttribute('aria-autocomplete', 'none');
      textarea.setAttribute('enterkeyhint', 'send');

      textarea.addEventListener(
        'beforeinput',
        (e) => {
          if (e.inputType === 'deleteWordBackward') {
            e.preventDefault();
            sendTermInput(term, '\x17');
          }
        },
        true
      );
    }
  }

  function sendArrowKey(term, dir) {
    if (!term) return;
    if (ctrlArmed) {
      setCtrlArmed(false);
      const ctrlMap = {
        up: '\x1b[1;5A',
        down: '\x1b[1;5B',
        right: '\x1b[1;5C',
        left: '\x1b[1;5D',
      };
      sendTermInput(term, ctrlMap[dir]);
      return;
    }
    const appMode = Boolean(term.modes && term.modes.applicationCursorKeysMode);
    const map = appMode
      ? { up: '\x1bOA', down: '\x1bOB', right: '\x1bOC', left: '\x1bOD' }
      : { up: '\x1b[A', down: '\x1b[B', right: '\x1b[C', left: '\x1b[D' };
    sendTermInput(term, map[dir]);
  }

  function sendNavKey(term, kind) {
    if (!term) return;
    const appMode = Boolean(term.modes && term.modes.applicationCursorKeysMode);
    if (kind === 'home') {
      sendTermInput(term, appMode ? '\x1bOH' : '\x1b[H');
    } else if (kind === 'end') {
      sendTermInput(term, appMode ? '\x1bOF' : '\x1b[F');
    }
  }

  function installViewportSync() {
    if (window.__agyViewportSyncInstalled) return;
    window.__agyViewportSyncInstalled = true;

    function sync() {
      const root = document.documentElement;
      if (!root) return;
      const vv = window.visualViewport;
      if (vv) {
        const kbOffset = Math.max(0, Math.round(window.innerHeight - (vv.offsetTop + vv.height)));
        const vvTop = Math.max(0, Math.round(vv.offsetTop));
        root.style.setProperty('--agy-kb-offset', kbOffset + 'px');
        root.style.setProperty('--agy-vv-top', vvTop + 'px');
      } else {
        root.style.setProperty('--agy-kb-offset', '0px');
        root.style.setProperty('--agy-vv-top', '0px');
      }
    }

    sync();
    window.addEventListener('resize', sync, { passive: true });
    if (window.visualViewport) {
      window.visualViewport.addEventListener('resize', sync, { passive: true });
      window.visualViewport.addEventListener('scroll', sync, { passive: true });
    }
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
    if (!term || !lines) return;
    if (isTmuxMouseActive(term)) {
      const dir = lines < 0 ? -1 : 1;
      const ticks = Math.min(12, Math.max(1, Math.round(Math.abs(lines) / 3)));
      for (let i = 0; i < ticks; i++) {
        dispatchTermWheel(term, dir, clientX, clientY);
      }
      return;
    }
    if (
      term.buffer &&
      term.buffer.active &&
      term.buffer.active.type === 'normal' &&
      typeof term.scrollLines === 'function'
    ) {
      term.scrollLines(lines);
    }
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
    if (isTmuxMouseActive(term)) {
      sendTermInput(term, TMUX_USER_KEY_BOTTOM);
      return;
    }
    if (typeof term.scrollToBottom === 'function') {
      term.scrollToBottom();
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
    try {
      window.dispatchEvent(new Event('resize'));
    } catch (_) {}
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => {
        try {
          window.dispatchEvent(new Event('resize'));
        } catch (_) {}
      });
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
  // 5. Mobile Single-Finger Touch Scroll + Momentum + Keyboard Auto-Dismiss
  // ---------------------------------------------------------------------------
  function attachTouchScroll(term) {
    if (!term || !term.element || term.element.__agyTouchScrollAttached) return;
    term.element.__agyTouchScrollAttached = true;

    let active = false;
    let isScrolling = false;
    let dismissedKeyboard = false;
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

    term.element.addEventListener(
      'touchstart',
      (e) => {
        if (isOverlayTarget(e.target)) {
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
        dismissedKeyboard = false;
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
        accumPx -= step.consumedPx;
        if (step.lines !== 0) {
          scrollTerminalByLines(term, step.lines, touch.clientX, touch.clientY);
        }

        if (!dismissedKeyboard && totalDy >= KEYBOARD_DISMISS_DRAG_PX) {
          const activeEl = document.activeElement;
          if (activeEl && activeEl.classList && activeEl.classList.contains('xterm-helper-textarea')) {
            activeEl.blur();
          }
          dismissedKeyboard = true;
        }
      },
      { passive: false }
    );

    function finishTouch(e) {
      if (!active) return;
      active = false;
      if (!isScrolling) return;
      isScrolling = false;

      if (
        e.type === 'touchend' &&
        Math.abs(velocityPxPerMs) >= 0.15 &&
        typeof requestAnimationFrame === 'function'
      ) {
        let prevTs = typeof performance !== 'undefined' ? performance.now() : Date.now();
        let vel = Math.max(-4, Math.min(4, velocityPxPerMs));
        const flickX = lastX;
        const flickY = lastY;

        function stepMomentum(ts) {
          const frameDt = Math.min(32, Math.max(1, ts - prevTs));
          prevTs = ts;
          accumPx += vel * frameDt;
          const step = computeScrollStep(accumPx, getTerminalLineHeight(term), isTmuxMouseActive(term));
          accumPx -= step.consumedPx;
          if (step.lines !== 0) {
            scrollTerminalByLines(term, step.lines, flickX, flickY);
          }
          vel *= Math.pow(0.92, frameDt / 16);
          if (Math.abs(vel) >= 0.08) {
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
        if (isOverlayTarget(e.target)) {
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

  function attachLongPressCopy(term) {
    if (!term || !term.element || term.element.__agyLongPressAttached) return;
    term.element.__agyLongPressAttached = true;

    let lpTimer = 0;
    let startX = 0;
    let startY = 0;
    let triggered = false;
    let suppressContextUntil = 0;

    function cancelTimer() {
      if (lpTimer) {
        clearTimeout(lpTimer);
        lpTimer = 0;
      }
    }

    term.element.addEventListener(
      'touchstart',
      (e) => {
        cancelTimer();
        triggered = false;
        if (isOverlayTarget(e.target)) return;
        if (!e.touches || e.touches.length !== 1) return;
        const touch = e.touches[0];
        startX = touch.clientX;
        startY = touch.clientY;
        lpTimer = setTimeout(() => {
          lpTimer = 0;
          triggered = true;
          suppressContextUntil = Date.now() + 900;
          const activeEl = document.activeElement;
          if (activeEl && activeEl.classList && activeEl.classList.contains('xterm-helper-textarea')) {
            activeEl.blur();
          }
          try {
            if (navigator.vibrate) navigator.vibrate(20);
          } catch (_) {}
          const cell = mapPointToTerminalCell(term, startX, startY);
          openCopyModal(term, cell ? cell.bufferRow : null);
        }, 480);
      },
      { passive: true }
    );

    term.element.addEventListener(
      'touchmove',
      (e) => {
        if (!lpTimer) return;
        if (!e.touches || e.touches.length !== 1) {
          cancelTimer();
          return;
        }
        const touch = e.touches[0];
        if (Math.hypot(touch.clientX - startX, touch.clientY - startY) > 10) {
          cancelTimer();
        }
      },
      { passive: true }
    );

    term.element.addEventListener(
      'touchend',
      (e) => {
        cancelTimer();
        if (triggered) {
          triggered = false;
          if (e.cancelable) e.preventDefault();
        }
      },
      { passive: false }
    );

    term.element.addEventListener(
      'touchcancel',
      () => {
        cancelTimer();
        triggered = false;
      },
      { passive: true }
    );

    term.element.addEventListener(
      'contextmenu',
      (e) => {
        if (isOverlayTarget(e.target)) return;
        const isTouchLike =
          Date.now() < suppressContextUntil ||
          e.pointerType === 'touch' ||
          (typeof window.matchMedia === 'function' && window.matchMedia('(pointer: coarse)').matches);
        if (isTouchLike) {
          e.preventDefault();
          e.stopPropagation();
        }
      },
      true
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

  function extractTerminalLineItems(term, visibleOnly, maxLines) {
    if (!term || !term.buffer || !term.buffer.active) return [];
    const buf = term.buffer.active;
    const total = buf.length;
    const rows = Math.max(1, term.rows || 24);
    const start = visibleOnly
      ? Math.max(0, buf.viewportY || 0)
      : Math.max(0, total - (maxLines || 250));
    const end = visibleOnly ? Math.min(total, start + rows) : total;

    const out = [];
    for (let i = start; i < end; i++) {
      const line = buf.getLine(i);
      if (!line) continue;
      const text = line.translateToString(true);
      if (line.isWrapped && out.length > 0) {
        out[out.length - 1].text += text;
        out[out.length - 1].endRow = i;
      } else {
        out.push({ text, startRow: i, endRow: i });
      }
    }
    while (out.length > 0 && out[out.length - 1].text.trim() === '') {
      out.pop();
    }
    while (out.length > 0 && out[0].text.trim() === '') {
      out.shift();
    }
    return out;
  }

  function extractTerminalText(term, visibleOnly, maxLines) {
    return extractTerminalLineItems(term, visibleOnly, maxLines)
      .map((item) => item.text)
      .join('\n');
  }

  let copyModalEl = null;
  let copyModalContentEl = null;
  let copyLineBtnEl = null;
  let copyFocusedLineText = '';
  let copyAllPlainText = '';

  function closeCopyModal() {
    if (copyModalEl) {
      copyModalEl.hidden = true;
    }
    try {
      const sel = window.getSelection && window.getSelection();
      if (sel && sel.removeAllRanges) sel.removeAllRanges();
    } catch (_) {}
  }

  function openCopyModal(term, focusBufferRow) {
    if (!document.body) return;
    if (!copyModalEl) {
      const modal = document.createElement('div');
      modal.id = 'agy-copy-modal';
      modal.setAttribute('role', 'dialog');
      modal.setAttribute('aria-modal', 'true');
      modal.setAttribute('aria-label', 'Copy terminal text');

      const card = document.createElement('div');
      card.className = 'agy-modal-card';

      const head = document.createElement('div');
      head.className = 'agy-modal-head';

      const title = document.createElement('span');
      title.textContent = 'Select & Copy';

      const btns = document.createElement('div');
      btns.className = 'agy-modal-btns';

      const copyLineBtn = makeToolbarButton(
        'Copy Line',
        'Copy tapped line',
        'Copy the line you long-pressed',
        () => {
          const nativeSel = window.getSelection ? window.getSelection().toString() : '';
          const txt = (nativeSel && nativeSel.trim()) ? nativeSel : copyFocusedLineText;
          if (txt) {
            copyToClipboard(txt, true);
            closeCopyModal();
          }
        }
      );
      copyLineBtn.classList.add('agy-key-primary');
      copyLineBtn.hidden = true;

      const copyVisBtn = makeToolbarButton(
        'Copy Screen',
        'Copy visible screen',
        'Copy currently visible terminal lines',
        () => {
          const t = toolbarTerm || window.term;
          const txt = extractTerminalText(t, true);
          if (txt) {
            copyToClipboard(txt, true);
            closeCopyModal();
          }
        }
      );

      const copyAllBtn = makeToolbarButton(
        'Copy All',
        'Copy recent output',
        'Copy recent terminal scrollback',
        () => {
          if (copyAllPlainText) {
            copyToClipboard(copyAllPlainText, true);
            closeCopyModal();
          }
        }
      );

      const closeBtn = makeToolbarButton('✕', 'Close copy dialog', 'Close', closeCopyModal);

      btns.appendChild(copyLineBtn);
      btns.appendChild(copyVisBtn);
      btns.appendChild(copyAllBtn);
      btns.appendChild(closeBtn);
      head.appendChild(title);
      head.appendChild(btns);

      const hint = document.createElement('div');
      hint.className = 'agy-modal-hint';
      hint.textContent = 'Long-press or drag handles below to select text, then tap Copy.';

      const pre = document.createElement('pre');
      pre.id = 'agy-copy-content';

      card.appendChild(head);
      card.appendChild(hint);
      card.appendChild(pre);
      modal.appendChild(card);

      modal.addEventListener('click', (e) => {
        if (e.target === modal) closeCopyModal();
      });
      modal.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') {
          e.preventDefault();
          closeCopyModal();
        }
      });

      document.body.appendChild(modal);
      copyModalEl = modal;
      copyModalContentEl = pre;
      copyLineBtnEl = copyLineBtn;
    }

    const items = extractTerminalLineItems(term, false, 250);
    copyAllPlainText = items.map((it) => it.text).join('\n');
    copyFocusedLineText = '';
    copyModalContentEl.textContent = '';

    let focusedSpan = null;
    if (items.length === 0) {
      copyModalContentEl.textContent = '(Terminal buffer is empty)';
    } else {
      const frag = document.createDocumentFragment();
      const hasFocusRow = typeof focusBufferRow === 'number' && Number.isFinite(focusBufferRow);
      for (let i = 0; i < items.length; i++) {
        const item = items[i];
        const span = document.createElement('span');
        span.className = 'agy-copy-line';
        span.textContent = item.text;
        if (hasFocusRow && focusBufferRow >= item.startRow && focusBufferRow <= item.endRow) {
          span.classList.add('agy-copy-line-focus');
          focusedSpan = span;
          copyFocusedLineText = item.text.trim();
        }
        frag.appendChild(span);
        if (i < items.length - 1) {
          frag.appendChild(document.createTextNode('\n'));
        }
      }
      copyModalContentEl.appendChild(frag);
    }

    if (copyLineBtnEl) {
      copyLineBtnEl.hidden = !copyFocusedLineText;
    }

    copyModalEl.hidden = false;
    requestAnimationFrame(() => {
      if (!copyModalContentEl) return;
      if (focusedSpan) {
        try {
          focusedSpan.scrollIntoView({ block: 'center' });
          if (copyFocusedLineText && window.getSelection && document.createRange) {
            const range = document.createRange();
            range.selectNodeContents(focusedSpan);
            const sel = window.getSelection();
            sel.removeAllRanges();
            sel.addRange(range);
          }
        } catch (_) {}
      } else {
        copyModalContentEl.scrollTop = copyModalContentEl.scrollHeight;
      }
    });
  }

  function handleCopyAction(term) {
    if (term && typeof term.hasSelection === 'function' && term.hasSelection()) {
      const sel = term.getSelection();
      if (sel) {
        copyToClipboard(sel, true);
        return;
      }
    }
    openCopyModal(term);
  }

  let openComposePanelFn = null;

  function readClipboardAndPaste(term) {
    if (
      window.isSecureContext &&
      navigator.clipboard &&
      typeof navigator.clipboard.readText === 'function'
    ) {
      navigator.clipboard
        .readText()
        .then((text) => {
          if (text) {
            pasteToTerminal(term, text);
            showToast('Pasted to terminal');
          } else if (openComposePanelFn) {
            openComposePanelFn(true);
            showToast('Long-press box to paste');
          }
        })
        .catch(() => {
          if (openComposePanelFn) {
            openComposePanelFn(true);
            showToast('Long-press box to paste');
          }
        });
      return;
    }
    if (openComposePanelFn) {
      openComposePanelFn(true);
      showToast('Long-press box to paste');
    }
  }

  function makeRepeatableKeyButton(label, ariaLabel, title, onFire) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.tabIndex = -1;
    btn.textContent = label;
    btn.setAttribute('aria-label', ariaLabel);
    btn.title = title;

    let delayTimer = 0;
    let repeatTimer = 0;
    let didRepeat = false;
    let startX = 0;
    let startY = 0;

    function stopRepeat() {
      clearTimeout(delayTimer);
      clearInterval(repeatTimer);
      delayTimer = 0;
      repeatTimer = 0;
    }

    btn.addEventListener('pointerdown', (e) => {
      if (e.isPrimary === false) return;
      didRepeat = false;
      startX = e.clientX;
      startY = e.clientY;
      stopRepeat();
      delayTimer = setTimeout(() => {
        didRepeat = true;
        onFire();
        repeatTimer = setInterval(onFire, 75);
      }, 400);
    });

    btn.addEventListener('pointermove', (e) => {
      if (!delayTimer && !repeatTimer) return;
      if (Math.hypot(e.clientX - startX, e.clientY - startY) > 8) {
        stopRepeat();
      }
    });

    btn.addEventListener('pointerup', stopRepeat);
    btn.addEventListener('pointercancel', stopRepeat);
    btn.addEventListener('pointerleave', stopRepeat);

    btn.addEventListener('click', (e) => {
      stopRepeat();
      if (didRepeat) {
        didRepeat = false;
        e.preventDefault();
        return;
      }
      onFire();
    });

    return btn;
  }

  function ensureFloatingToolbar(term) {
    toolbarTerm = term || toolbarTerm;
    if (!document.body) return;
    if (document.getElementById('agy-terminal-toolbar-wrap')) return;

    const wrap = document.createElement('div');
    wrap.id = 'agy-terminal-toolbar-wrap';

    // Keep top toolbar collapsed by default to maximize small-screen vertical space
    let expanded = false;

    const toolbar = document.createElement('div');
    toolbar.id = 'agy-terminal-toolbar';
    toolbar.setAttribute('role', 'toolbar');
    toolbar.setAttribute('focusgroup', 'toolbar wrap');
    toolbar.setAttribute('aria-label', 'Terminal utilities');
    toolbar.hidden = !expanded;

    const toggleBtn = makeToolbarButton(
      '↕',
      'Toggle terminal tools',
      'Scroll, zoom & copy/paste tools',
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

    const clipGroup = makeToolbarGroup('Clipboard', [
      makeToolbarButton('Copy', 'Copy terminal text', 'Copy selection or open copy sheet', () =>
        handleCopyAction(getTerm())
      ),
      makeToolbarButton('Paste', 'Paste into terminal', 'Paste from clipboard', () =>
        readClipboardAndPaste(getTerm())
      ),
    ]);

    const scrollGroup = makeToolbarGroup('Scroll', [
      makeToolbarButton('▲', 'Scroll page up', 'Page up', () => scrollTerminalPage(getTerm(), -1)),
      makeToolbarButton('▼', 'Scroll page down', 'Page down', () => scrollTerminalPage(getTerm(), 1)),
      makeToolbarButton('⤓', 'Jump to bottom', 'Jump to live bottom', () =>
        scrollTerminalToBottom(getTerm())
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

    const utilGroup = makeToolbarGroup('Keyboard', [
      makeToolbarButton('⌨', 'Toggle keyboard', 'Show/hide mobile keyboard', () =>
        toggleTerminalKeyboard(getTerm())
      ),
    ]);

    toolbar.appendChild(clipGroup);
    toolbar.appendChild(makeToolbarSeparator());
    toolbar.appendChild(scrollGroup);
    toolbar.appendChild(makeToolbarSeparator());
    toolbar.appendChild(viewGroup);
    toolbar.appendChild(makeToolbarSeparator());
    toolbar.appendChild(utilGroup);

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

  function ensureMobileBottomBar(term) {
    toolbarTerm = term || toolbarTerm;
    if (!document.body) return;
    if (document.getElementById('agy-mobile-bar-wrap')) return;

    const getTerm = () => toolbarTerm || window.term;
    const isCoarse =
      typeof window.matchMedia === 'function' && window.matchMedia('(pointer: coarse)').matches;
    let barExpanded = window.innerWidth < MOBILE_BREAKPOINT_PX || isCoarse;
    let composeOpen = false;

    const wrap = document.createElement('div');
    wrap.id = 'agy-mobile-bar-wrap';
    wrap.classList.toggle('agy-bar-expanded', barExpanded);

    // 1. Native Compose / Input Drawer (fixes SwiftKey autocorrect, deletion & paste)
    const composePanel = document.createElement('div');
    composePanel.id = 'agy-compose-panel';
    composePanel.hidden = true;

    const composeHeader = document.createElement('div');
    composeHeader.id = 'agy-compose-header';

    const composeTitle = document.createElement('span');
    composeTitle.id = 'agy-compose-title';
    composeTitle.textContent = 'Compose (native keyboard & paste)';

    const composeInput = document.createElement('textarea');
    composeInput.id = 'agy-compose-input';
    composeInput.rows = 2;
    composeInput.placeholder = 'Type with autocorrect, or long-press to paste…';
    composeInput.setAttribute('autocomplete', 'on');
    composeInput.setAttribute('autocorrect', 'on');
    composeInput.setAttribute('autocapitalize', 'sentences');
    composeInput.setAttribute('spellcheck', 'true');

    function autoSizeCompose() {
      composeInput.style.height = 'auto';
      const nextH = Math.min(112, Math.max(44, composeInput.scrollHeight));
      composeInput.style.height = nextH + 'px';
    }
    composeInput.addEventListener('input', autoSizeCompose);

    function setComposeOpen(next, focusBox) {
      composeOpen = Boolean(next);
      composePanel.hidden = !composeOpen;
      composeToggleBtn.classList.toggle('agy-key-active', composeOpen);
      composeToggleBtn.setAttribute('aria-expanded', String(composeOpen));
      if (composeOpen) {
        if (!barExpanded) setBarExpanded(true);
        autoSizeCompose();
        if (focusBox !== false) {
          requestAnimationFrame(() => composeInput.focus());
        }
      }
    }
    openComposePanelFn = (focusBox) => setComposeOpen(true, focusBox);

    function sendCompose(withEnter) {
      const t = getTerm();
      const val = composeInput.value;
      if (val) {
        pasteToTerminal(t, val);
        composeInput.value = '';
        autoSizeCompose();
        if (withEnter) {
          setTimeout(() => sendTermInput(t, '\r'), 60);
        }
      } else if (withEnter) {
        sendTermInput(t, '\r');
      }
      setComposeOpen(false);
      composeInput.blur();
      if (!withEnter && t && typeof t.focus === 'function') {
        t.focus();
      }
    }

    const composeActions = document.createElement('div');
    composeActions.id = 'agy-compose-actions';

    const cPasteBtn = makeToolbarButton('Paste', 'Paste into compose box', 'Paste from clipboard', () => {
      if (
        window.isSecureContext &&
        navigator.clipboard &&
        typeof navigator.clipboard.readText === 'function'
      ) {
        navigator.clipboard
          .readText()
          .then((txt) => {
            if (!txt) {
              composeInput.focus();
              showToast('Clipboard empty — long-press box');
              return;
            }
            const start = composeInput.selectionStart || 0;
            const end = composeInput.selectionEnd || 0;
            composeInput.value =
              composeInput.value.slice(0, start) + txt + composeInput.value.slice(end);
            composeInput.selectionStart = composeInput.selectionEnd = start + txt.length;
            autoSizeCompose();
            composeInput.focus();
          })
          .catch(() => {
            composeInput.focus();
            showToast('Long-press box to paste');
          });
      } else {
        composeInput.focus();
        showToast('Long-press box to paste');
      }
    });

    const cClearBtn = makeToolbarButton('Clear', 'Clear draft', 'Clear text', () => {
      composeInput.value = '';
      autoSizeCompose();
      composeInput.focus();
    });

    const cInsertBtn = makeToolbarButton(
      'Insert',
      'Insert text without Enter',
      'Send to terminal without pressing Enter',
      () => sendCompose(false)
    );

    const cSendBtn = makeToolbarButton(
      'Send ↵',
      'Send text and press Enter',
      'Send to terminal and press Enter',
      () => sendCompose(true)
    );
    cSendBtn.classList.add('agy-key-primary');

    const cCloseBtn = makeToolbarButton('✕', 'Close compose drawer', 'Close', () => {
      setComposeOpen(false);
      composeInput.blur();
    });

    composeActions.appendChild(cPasteBtn);
    composeActions.appendChild(cClearBtn);
    composeActions.appendChild(cInsertBtn);
    composeActions.appendChild(cSendBtn);
    composeActions.appendChild(cCloseBtn);

    composeHeader.appendChild(composeTitle);
    composeHeader.appendChild(composeActions);
    composePanel.appendChild(composeHeader);
    composePanel.appendChild(composeInput);

    composeInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
        e.preventDefault();
        sendCompose(true);
      } else if (e.key === 'Escape') {
        e.preventDefault();
        setComposeOpen(false);
        composeInput.blur();
      }
    });

    // 2. Compact Bottom Thumb Key Bar
    const keybar = document.createElement('div');
    keybar.id = 'agy-mobile-keybar';
    keybar.setAttribute('role', 'toolbar');
    keybar.setAttribute('aria-label', 'Mobile terminal keys');

    const composeToggleBtn = makeToolbarButton(
      '✎',
      'Toggle native compose input',
      'Compose text with native autocorrect & paste',
      () => setComposeOpen(!composeOpen, true)
    );
    composeToggleBtn.id = 'agy-mobile-compose-btn';
    composeToggleBtn.setAttribute('aria-expanded', 'false');
    composeToggleBtn.setAttribute('aria-controls', 'agy-compose-panel');
    composeToggleBtn.hidden = !barExpanded;

    const strip = document.createElement('div');
    strip.id = 'agy-mobile-keys-strip';
    strip.hidden = !barExpanded;

    function makeKey(label, ariaLabel, title, onClick, extraClass) {
      const btn = makeToolbarButton(label, ariaLabel, title, onClick);
      btn.tabIndex = -1;
      if (extraClass) btn.classList.add(extraClass);
      return btn;
    }

    const escBtn = makeKey('Esc', 'Escape', 'Escape', () => {
      setCtrlArmed(false);
      sendTermInput(getTerm(), '\x1b');
    });

    const ctrlBtn = makeKey('Ctrl', 'Sticky Control modifier', 'Tap then type a key for Ctrl+key', () => {
      setCtrlArmed(!ctrlArmed);
      if (ctrlArmed) {
        showToast('Ctrl armed — tap next key');
      }
    });
    ctrlBtn.setAttribute('aria-pressed', String(ctrlArmed));
    ctrlBtn.classList.toggle('agy-key-active', ctrlArmed);
    ctrlButtons.add(ctrlBtn);

    const ctrlCBtn = makeKey(
      '^C',
      'Interrupt (Ctrl+C)',
      'Send Ctrl+C',
      () => {
        setCtrlArmed(false);
        sendTermInput(getTerm(), '\x03');
      },
      'agy-key-danger'
    );

    const tabBtn = makeKey('Tab', 'Tab', 'Tab / Autocomplete', () => sendTermInput(getTerm(), '\t'));
    const shiftTabBtn = makeKey('⇧Tab', 'Shift+Tab', 'Switch mode (Shift+Tab)', () =>
      sendTermInput(getTerm(), '\x1b[Z')
    );

    const leftBtn = makeRepeatableKeyButton('←', 'Left arrow', 'Left (or Ctrl+Left)', () =>
      sendArrowKey(getTerm(), 'left')
    );
    const upBtn = makeRepeatableKeyButton('↑', 'Up arrow', 'Up', () => sendArrowKey(getTerm(), 'up'));
    const downBtn = makeRepeatableKeyButton('↓', 'Down arrow', 'Down', () =>
      sendArrowKey(getTerm(), 'down')
    );
    const rightBtn = makeRepeatableKeyButton('→', 'Right arrow', 'Right (or Ctrl+Right)', () =>
      sendArrowKey(getTerm(), 'right')
    );

    const enterBtn = makeKey('↵', 'Enter', 'Enter', () => sendTermInput(getTerm(), '\r'));
    const bkspBtn = makeRepeatableKeyButton('⌫', 'Backspace', 'Backspace', () =>
      sendTermInput(getTerm(), '\x7f')
    );
    const homeBtn = makeKey('Home', 'Home', 'Start of line', () => sendNavKey(getTerm(), 'home'));
    const endBtn = makeKey('End', 'End', 'End of line', () => sendNavKey(getTerm(), 'end'));
    const ctrlOBtn = makeKey('^O', 'Expand details (Ctrl+O)', 'Expand details (Ctrl+O)', () =>
      sendTermInput(getTerm(), '\x0f')
    );
    const copyQuickBtn = makeKey('Copy', 'Copy terminal text', 'Copy selection or open copy sheet', () =>
      handleCopyAction(getTerm())
    );
    const pasteQuickBtn = makeKey('Paste', 'Paste into terminal', 'Paste from clipboard', () =>
      readClipboardAndPaste(getTerm())
    );

    [
      escBtn,
      ctrlBtn,
      ctrlCBtn,
      tabBtn,
      shiftTabBtn,
      leftBtn,
      upBtn,
      downBtn,
      rightBtn,
      enterBtn,
      bkspBtn,
      homeBtn,
      endBtn,
      ctrlOBtn,
      copyQuickBtn,
      pasteQuickBtn,
    ].forEach((b) => strip.appendChild(b));

    function setBarExpanded(next) {
      barExpanded = Boolean(next);
      wrap.classList.toggle('agy-bar-expanded', barExpanded);
      strip.hidden = !barExpanded;
      composeToggleBtn.hidden = !barExpanded;
      if (!barExpanded && composeOpen) {
        setComposeOpen(false);
      }
      collapseBtn.textContent = barExpanded ? '▾' : '⌨';
      collapseBtn.setAttribute('aria-expanded', String(barExpanded));
      collapseBtn.setAttribute(
        'aria-label',
        barExpanded ? 'Collapse bottom key bar' : 'Expand bottom key bar'
      );
      collapseBtn.title = barExpanded ? 'Hide key bar' : 'Show mobile keys & compose bar';
    }

    const collapseBtn = makeKey(
      barExpanded ? '▾' : '⌨',
      barExpanded ? 'Collapse bottom key bar' : 'Expand bottom key bar',
      barExpanded ? 'Hide key bar' : 'Show mobile keys & compose bar',
      () => setBarExpanded(!barExpanded)
    );
    collapseBtn.id = 'agy-mobile-bar-toggle';
    collapseBtn.setAttribute('aria-expanded', String(barExpanded));

    keybar.appendChild(composeToggleBtn);
    keybar.appendChild(strip);
    keybar.appendChild(collapseBtn);

    // Keep mobile keyboard open when tapping keybar buttons (except Compose toggle)
    keybar.addEventListener('mousedown', (e) => {
      if (e.target && typeof e.target.closest === 'function' && e.target.closest('button')) {
        e.preventDefault();
      }
    });

    wrap.appendChild(composePanel);
    wrap.appendChild(keybar);
    document.body.appendChild(wrap);
  }

  // ---------------------------------------------------------------------------
  // 8. Attach to `window.term` (xterm.js instance exposed by ttyd)
  // ---------------------------------------------------------------------------
  let attachedTerm = null;

  function attachToTerm(term) {
    if (!term || term === attachedTerm) return;
    attachedTerm = term;

    injectHelperStyles();
    installViewportSync();
    applyInitialFontSize(term);
    installCtrlAndInputHook(term);
    attachTouchScroll(term);
    attachUrlClickFallback(term);
    attachLongPressCopy(term);
    ensureFloatingToolbar(term);
    ensureMobileBottomBar(term);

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
      installViewportSync();
      installCtrlAndInputHook(term);
      attachTouchScroll(term);
      attachUrlClickFallback(term);
      ensureFloatingToolbar(term);
      ensureMobileBottomBar(term);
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

  pollForTerm();
  syncSidebarIcon();
  setInterval(pollForTerm, 1000);
  setInterval(syncSidebarIcon, 2500);
})();
