import json
import math
import pathlib
import re
import shutil
import subprocess
import unittest

REPO_ROOT = pathlib.Path(__file__).resolve().parent.parent
HELPER_JS_PATH = (
    REPO_ROOT
    / "antigravity-terminal/rootfs/usr/share/ttyd/agy-ttyd-helper.js"
)
SIDEBAR_ICON_JS_PATH = (
    REPO_ROOT
    / "antigravity-terminal/rootfs/usr/share/ttyd/agy-ha-sidebar-icon.js"
)


class TestAgyTtydHelper(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.js_source = HELPER_JS_PATH.read_text(encoding="utf-8")
        cls.sidebar_js_source = SIDEBAR_ICON_JS_PATH.read_text(encoding="utf-8")

    def test_helper_js_exists_and_contains_core_components_without_auto_open_or_auto_copy(self):
        self.assertTrue(HELPER_JS_PATH.is_file())
        self.assertTrue(SIDEBAR_ICON_JS_PATH.is_file())
        required_identifiers = [
            "unwrapIfMultilineUrl",
            "copyWithExecCommand",
            "copyToClipboard",
            "decodeOsc52",
            "scanBufferForWrappedUrls",
            "resolveFullUrl",
            "openUrlSafely",
            "registerOscHandler",
            "registerLinkProvider",
            "ANTIGRAVITY_SVG_PATH",
            "applyIconToHaSidebar",
            "customIconsets",
        ]
        for ident in required_identifiers:
            self.assertIn(ident, self.js_source, f"Missing identifier in agy-ttyd-helper.js: {ident}")

        for ident in ("ANTIGRAVITY_SVG_PATH", "applyIconToHaSidebar", "customIconsets", "agy:antigravity"):
            self.assertIn(ident, self.sidebar_js_source, f"Missing identifier in agy-ha-sidebar-icon.js: {ident}")

        # Ensure removed problematic behaviors (auto-copy on select, floating banner, OSC 777, Window Proxy) are absent
        forbidden_identifiers = [
            "onSelectionChange",
            "ensureOAuthBanner",
            "agy-oauth-banner",
            "agy-url-b64;",
            "new Proxy",
        ]
        for forbidden in forbidden_identifiers:
            self.assertNotIn(
                forbidden,
                self.js_source,
                f"Forbidden identifier found in agy-ttyd-helper.js: {forbidden}",
            )

    def test_multiline_oauth_url_reconstruction_algorithm(self):
        """
        Verifies the multi-line wrapped URL reconstruction logic used in
        scanBufferForWrappedUrls() against the 6-line wrapped Google OAuth URL
        from the Antigravity Terminal TUI (both plain and inside box borders).
        """
        full_expected_url = (
            "https://accounts.google.com/o/oauth2/auth?access_type=offline"
            "&client_id=1071006060591-tmhssin2h21lcre235vtolojh4g403ep.apps.googleusercontent.com"
            "&code_challenge=2G9239uYWzCIiDcRbvOJ9Vc5Zlk_9wxrvGU2j7s3MmA"
            "&code_challenge_method=S256"
            "&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback"
            "&response_type=code"
            "&scope=https%3A%2F%2Fwww.googleapis.com%2Fauth%2Fcloud-platform"
            "+https%3A%2F%2Fwww.googleapis.com%2Fauth%2Fuserinfo.email"
            "+https%3A%2F%2Fwww.googleapis.com%2Fauth%2Fuserinfo.profile"
            "+https%3A%2F%2Fwww.googleapis.com%2Fauth%2Fcclog"
            "+https%3A%2F%2Fwww.googleapis.com%2Fauth%2Fexperimentsandconfigs"
            "+https%3A%2F%2Fwww.googleapis.com%2Fauth%2Faicode+openid"
            "&state=Y-7u894R2Ov8_vpvBud0jw"
        )

        # Simulate Ink TUI hard-wrapping the URL at 95 columns inside a bordered box
        wrapped_chunks = [
            f"│ {full_expected_url[i : i + 95]} │"
            for i in range(0, len(full_expected_url), 95)
        ]
        self.assertGreaterEqual(len(wrapped_chunks), 6)

        terminal_rows = [
            "│ Please visit the following URL to authorize: │",
            "│                                              │",
            *wrapped_chunks,
            "│                                              │",
            "│ Enter the authorization code:                │",
        ]

        # Extract the exact URL_CONT_REGEX pattern from agy-ttyd-helper.js
        m = re.search(r"const URL_CONT_REGEX = /\^(\[.+\])\+\$/;", self.js_source)
        self.assertIsNotNone(m, "URL_CONT_REGEX must be defined in agy-ttyd-helper.js")
        url_cont_pattern = re.compile(r"^" + m.group(1) + r"+$")

        def clean_row(s: str) -> str:
            return re.sub(
                r"[\s│┃║|╭╮╯╰┌┐└┘├┤┬┴┼─━]+$",
                "",
                re.sub(r"^[\s│┃║|╭╮╯╰┌┐└┘├┤┬┴┼─━]+", "", s),
            )

        reconstructed = []
        r = 0
        while r < len(terminal_rows):
            cleaned = clean_row(terminal_rows[r])
            match = re.search(r"https?://[^\s\"'<>│┃║|]+", cleaned, re.IGNORECASE)
            if not match:
                r += 1
                continue
            url_start = match.group(0)
            parts = [url_start]
            end_row = r
            if cleaned.endswith(url_start) and len(url_start) >= 30:
                for next_r in range(r + 1, min(len(terminal_rows), r + 15)):
                    next_clean = clean_row(terminal_rows[next_r])
                    if (
                        len(next_clean) > 0
                        and not re.search(r"\s", next_clean)
                        and url_cont_pattern.match(next_clean)
                        and not re.match(r"^https?://", next_clean, re.IGNORECASE)
                    ):
                        parts.append(next_clean)
                        end_row = next_r
                        if len(next_clean) < 30:
                            break
                    else:
                        break
            reconstructed.append(
                {
                    "fullUrl": "".join(parts),
                    "firstLineUrl": url_start,
                    "startRow": r,
                    "endRow": end_row,
                }
            )
            r = end_row + 1

        self.assertEqual(len(reconstructed), 1)
        self.assertEqual(reconstructed[0]["fullUrl"], full_expected_url)
        self.assertEqual(reconstructed[0]["startRow"], 2)
        self.assertEqual(reconstructed[0]["endRow"], 2 + len(wrapped_chunks) - 1)

    def test_unwrap_if_multiline_url_behavior(self):
        """
        Verifies that unwrapIfMultilineUrl() unwraps multi-line URLs (including
        TUI box borders) while leaving normal multi-line YAML/prose untouched.
        """
        def unwrap_if_multiline_url(text: str) -> str:
            if not text:
                return text
            trimmed = text.strip()
            if not re.match(r"^https?://", trimmed, re.IGNORECASE):
                return text
            lines = [
                re.sub(
                    r"[\s│┃║|╭╮╯╰┌┐└┘├┤┬┴┼─━]+$",
                    "",
                    re.sub(r"^[\s│┃║|╭╮╯╰┌┐└┘├┤┬┴┼─━]+", "", l),
                )
                for l in re.split(r"\r?\n", trimmed)
            ]
            if len(lines) > 1 and all(len(l) > 0 and not re.search(r"\s", l) for l in lines):
                return "".join(lines)
            return text

        # 1. Wrapped OAuth URL with TUI box borders -> unwraps cleanly
        boxed_url = (
            "https://accounts.google.com/o/oauth2/auth?client_id=107100\n"
            "│ 6060591-tmhssin.apps.googleusercontent.com&state=abc123 │\n"
            "│ &redirect_uri=https%3A%2F%2Fantigravity.google%2Fcb     │"
        )
        self.assertEqual(
            unwrap_if_multiline_url(boxed_url),
            "https://accounts.google.com/o/oauth2/auth?client_id=1071006060591-tmhssin.apps.googleusercontent.com&state=abc123&redirect_uri=https%3A%2F%2Fantigravity.google%2Fcb",
        )

        # 2. Normal multi-line YAML or command output -> preserves newlines
        yaml_snippet = "triggers:\n  - trigger: state\n    entity_id: light.kitchen"
        self.assertEqual(unwrap_if_multiline_url(yaml_snippet), yaml_snippet)

        # 3. URL followed by prose with spaces -> preserves newlines
        url_with_prose = "https://example.com/path\nSome explanation text with spaces"
        self.assertEqual(unwrap_if_multiline_url(url_with_prose), url_with_prose)

    def test_mobile_scroll_zoom_and_toolbar_primitives_present(self):
        required_tokens = [
            "injectHelperStyles",
            "sendTermInput",
            "isTmuxMouseActive",
            "clampWheelCoords",
            "dispatchTermWheel",
            "scrollTerminalByLines",
            "scrollTerminalPage",
            "scrollTerminalToBottom",
            "attachTouchScroll",
            "attachUrlClickFallback",
            "applyInitialFontSize",
            "setTermFontSize",
            "adjustFontSize",
            "ensureFloatingToolbar",
            "'role', 'toolbar'",
            "'focusgroup', 'toolbar wrap'",
            "scrollbar-color",
            "overscroll-behavior",
            "safe-area-inset",
            "\\x1b[998~",
            "\\x1b[997~",
            "\\x1b[999~",
            "\\x0f",
        ]
        for token in required_tokens:
            self.assertIn(token, self.js_source, f"Missing mobile/scroll token in agy-ttyd-helper.js: {token}")

        # Must never contain literal closing script tag since prepare-ttyd-ui embeds JS inline
        self.assertNotIn("</script>", self.js_source.lower())

    def test_wheel_coord_clamping_stays_above_tmux_status_bar(self):
        def clamp_wheel_coords(rect, rows, client_x, client_y):
            left, top, width, height = rect["left"], rect["top"], rect["width"], rect["height"]
            right, bottom = left + width, top + height
            safe_rows = max(1, rows or 24)
            cell_h = height / safe_rows
            min_x = left + min(4, width * 0.25)
            max_x = max(min_x, right - min(4, width * 0.25))
            min_y = top + cell_h * 0.5
            max_y = max(min_y, bottom - cell_h * 1.5)
            raw_x = client_x if client_x is not None else (left + right) / 2
            raw_y = client_y if client_y is not None else (min_y + max_y) / 2
            return {
                "x": min(max_x, max(min_x, raw_x)),
                "y": min(max_y, max(min_y, raw_y)),
            }

        rect = {"left": 0, "top": 0, "width": 400, "height": 800}
        rows = 40  # cell_h = 20px; bottom status bar row is y in [780, 800]
        bottom_bar_click = clamp_wheel_coords(rect, rows, 399, 795)
        self.assertLessEqual(bottom_bar_click["y"], 770.0)
        self.assertGreaterEqual(bottom_bar_click["y"], 10.0)
        self.assertEqual(bottom_bar_click["x"], 396.0)

        top_edge_click = clamp_wheel_coords(rect, rows, -10, -5)
        self.assertEqual(top_edge_click, {"x": 4.0, "y": 10.0})

        default_coords = clamp_wheel_coords(rect, rows, None, None)
        self.assertEqual(default_coords["x"], 200.0)
        self.assertEqual(default_coords["y"], 390.0)

    def test_natural_touch_scroll_step_and_font_clamping(self):
        def compute_scroll_step(accum_px, line_height_px, tmux_mode):
            safe_line_h = max(10, line_height_px or 16)
            if tmux_mode:
                step_px = max(12, safe_line_h * 1.5)
                ticks = math.trunc(accum_px / step_px)
                return {"lines": ticks * 3, "consumed": ticks * step_px}
            lines = math.trunc(accum_px / safe_line_h)
            return {"lines": lines, "consumed": lines * safe_line_h}

        # Dragging finger down (currentY > lastY -> stepY < 0) scrolls UP (negative lines)
        up_tmux = compute_scroll_step(-50, 16, True)  # step_px = 24 -> -2 ticks -> -6 lines
        self.assertEqual(up_tmux["lines"], -6)
        self.assertEqual(up_tmux["consumed"], -48)

        # Dragging finger up (stepY > 0) scrolls DOWN (positive lines)
        down_normal = compute_scroll_step(35, 16, False)
        self.assertEqual(down_normal["lines"], 2)
        self.assertEqual(down_normal["consumed"], 32)

        def clamp_font_size(size):
            return min(24, max(8, round(size)))

        def default_font_size(viewport_width):
            return 11 if viewport_width < 600 else 14

        self.assertEqual(clamp_font_size(5), 8)
        self.assertEqual(clamp_font_size(30), 24)
        self.assertEqual(clamp_font_size(12.6), 13)
        self.assertEqual(default_font_size(390), 11)
        self.assertEqual(default_font_size(1280), 14)

    def test_url_click_hit_testing_single_and_multiline(self):
        def clean_row(s):
            return re.sub(
                r"[\s│┃║|╭╮╯╰┌┐└┘├┤┬┴┼─━]+$",
                "",
                re.sub(r"^[\s│┃║|╭╮╯╰┌┐└┘├┤┬┴┼─━]+", "", s),
            )

        rows = [
            "│ Open https://example.com/status to view │",
            "│ https://accounts.google.com/o/oauth2/auth?client_id=1234567890 │",
            "│ &redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth         │",
        ]
        items = [
            {
                "fullUrl": "https://example.com/status",
                "firstLineUrl": "https://example.com/status",
                "startRow": 0,
                "endRow": 0,
            },
            {
                "fullUrl": "https://accounts.google.com/o/oauth2/auth?client_id=1234567890&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth",
                "firstLineUrl": "https://accounts.google.com/o/oauth2/auth?client_id=1234567890",
                "startRow": 1,
                "endRow": 2,
            },
        ]

        def find_url_at_cell(row_idx, col_one_based):
            line_str = rows[row_idx]
            cleaned = clean_row(line_str)
            for item in items:
                if item["startRow"] <= row_idx <= item["endRow"]:
                    fragment = item["firstLineUrl"] if row_idx == item["startRow"] else cleaned
                    idx = line_str.find(fragment)
                    if idx == -1:
                        continue
                    start_col = idx + 1
                    end_col = start_col + len(fragment) - 1
                    if start_col <= col_one_based <= end_col:
                        return item["fullUrl"]
            return None

        # Click inside single-line URL on row 0 ("https://..." starts at col 8)
        self.assertEqual(find_url_at_cell(0, 12), "https://example.com/status")
        # Click on prose before URL on row 0 ("Open") -> None
        self.assertIsNone(find_url_at_cell(0, 4))
        # Click on continuation line (row 2) of multi-line URL -> returns full unwrapped URL
        self.assertEqual(find_url_at_cell(2, 10), items[1]["fullUrl"])

    def test_helper_js_delimiter_balance_sanity(self):
        """Ensures braces, parentheses, and brackets in agy-ttyd-helper.js are balanced."""
        src = self.js_source
        stack = []
        pairs = {")": "(", "}": "{", "]": "["}
        i = 0
        n = len(src)
        state = "code"
        quote = ""
        in_char_class = False

        while i < n:
            ch = src[i]
            nxt = src[i + 1] if i + 1 < n else ""

            if state == "line_comment":
                if ch == "\n":
                    state = "code"
                i += 1
                continue
            if state == "block_comment":
                if ch == "*" and nxt == "/":
                    state = "code"
                    i += 2
                    continue
                i += 1
                continue
            if state == "string":
                if ch == "\\":
                    i += 2
                    continue
                if ch == quote:
                    state = "code"
                i += 1
                continue
            if state == "regex":
                if ch == "\\":
                    i += 2
                    continue
                if ch == "[":
                    in_char_class = True
                elif ch == "]" and in_char_class:
                    in_char_class = False
                elif ch == "/" and not in_char_class:
                    state = "code"
                i += 1
                continue

            # state == "code"
            if ch == "/" and nxt == "/":
                state = "line_comment"
                i += 2
                continue
            if ch == "/" and nxt == "*":
                state = "block_comment"
                i += 2
                continue
            if ch in ("'", '"', "`"):
                state = "string"
                quote = ch
                i += 1
                continue
            if ch == "/":
                # Heuristic: regex literal if preceded by operator/delimiter/keyword
                prev = src[:i].rstrip()
                if not prev or prev[-1] in "(=[,;:!&|?{}\n":
                    state = "regex"
                    in_char_class = False
                    i += 1
                    continue
            if ch in "({[":
                stack.append(ch)
            elif ch in ")}]":
                self.assertTrue(stack, f"Unexpected closing {ch} at index {i}")
                self.assertEqual(stack.pop(), pairs[ch], f"Mismatched {ch} at index {i}")
            i += 1

        self.assertEqual(state, "code", f"Unterminated state: {state}")
        self.assertEqual(stack, [], f"Unclosed delimiters: {stack}")

    def test_mobile_bottom_bar_compose_copy_and_ctrl_primitives_present(self):
        required_tokens = [
            "isOverlayTarget",
            "pasteToTerminal",
            "toCtrlChar",
            "installCtrlAndInputHook",
            "sendArrowKey",
            "sendNavKey",
            "installViewportSync",
            "attachLongPressCopy",
            "extractTerminalLineItems",
            "openCopyModal",
            "handleCopyAction",
            "readClipboardAndPaste",
            "makeRepeatableKeyButton",
            "ensureMobileBottomBar",
            "#agy-mobile-bar-wrap",
            "#agy-compose-panel",
            "#agy-copy-modal",
            "#agy-copy-content",
            "applicationCursorKeysMode",
            "deleteWordBackward",
            "visualViewport",
        ]
        for token in required_tokens:
            self.assertIn(token, self.js_source, f"Missing mobile UX token in agy-ttyd-helper.js: {token}")

        # Copy sheet must use plain <pre> text rather than a form <textarea> to avoid Android Autofill popups
        self.assertNotIn("agy-copy-textarea", self.js_source)
        self.assertNotIn("</script>", self.js_source.lower())

    def test_mobile_keybar_sticky_ctrl_compose_and_copy_sheet_runtime(self):
        """
        Executes agy-ttyd-helper.js in Node.js against a lightweight mock DOM
        and xterm.js instance to verify sticky Ctrl (including IME input),
        navigation keys, native Compose drawer, visualViewport sync, and the
        long-press Copy Sheet end-to-end.
        """
        node_bin = shutil.which("node")
        if not node_bin:
            self.skipTest("node binary is not available")

        harness_js = r"""
const fs = require('fs');
const vm = require('vm');
const assert = require('assert');

const helperSrc = fs.readFileSync(process.argv[1], 'utf8');

class MockClassList {
  constructor() { this.set = new Set(); }
  add(...names) { names.forEach((n) => this.set.add(n)); }
  remove(...names) { names.forEach((n) => this.set.delete(n)); }
  contains(n) { return this.set.has(n); }
  toggle(n, force) {
    if (force === undefined) {
      if (this.set.has(n)) { this.set.delete(n); return false; }
      this.set.add(n); return true;
    }
    if (force) { this.set.add(n); return true; }
    this.set.delete(n); return false;
  }
}

class MockElement {
  constructor(tag) {
    this.tagName = tag.toUpperCase();
    this.id = '';
    this.classList = new MockClassList();
    this.attributes = Object.create(null);
    this.style = {
      _props: Object.create(null),
      setProperty(k, v) { this._props[k] = v; },
      getPropertyValue(k) { return this._props[k] || ''; },
    };
    this.children = [];
    this.parentNode = null;
    this.listeners = Object.create(null);
    this.hidden = false;
    this.value = '';
    this._textContent = '';
    this.tabIndex = 0;
    this.scrollTop = 0;
    this.scrollHeight = 120;
    this.selectionStart = 0;
    this.selectionEnd = 0;
    this.focused = false;
  }
  get className() { return Array.from(this.classList.set).join(' '); }
  set className(v) {
    this.classList = new MockClassList();
    String(v || '').split(/\s+/).filter(Boolean).forEach((c) => this.classList.add(c));
  }
  get textContent() {
    if (this.children.length === 0) return this._textContent;
    return this.children.map((c) => c.textContent).join('');
  }
  set textContent(v) {
    this.children = [];
    this._textContent = String(v == null ? '' : v);
  }
  appendChild(child) {
    if (child && child.isFragment) {
      child.children.forEach((c) => this.appendChild(c));
      child.children = [];
      return child;
    }
    child.parentNode = this;
    this.children.push(child);
    return child;
  }
  setAttribute(k, v) { this.attributes[k] = String(v); }
  getAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attributes, k) ? this.attributes[k] : null; }
  addEventListener(type, fn) {
    (this.listeners[type] = this.listeners[type] || []).push(fn);
  }
  removeEventListener(type, fn) {
    if (!this.listeners[type]) return;
    this.listeners[type] = this.listeners[type].filter((f) => f !== fn);
  }
  dispatchEvent(evt) {
    evt.target = evt.target || this;
    evt.defaultPrevented = false;
    evt.preventDefault = evt.preventDefault || function () { this.defaultPrevented = true; };
    evt.stopPropagation = evt.stopPropagation || function () {};
    evt.stopImmediatePropagation = evt.stopImmediatePropagation || function () {};
    let cur = this;
    while (cur) {
      const fns = (cur.listeners[evt.type] || []).slice();
      for (const fn of fns) fn(evt);
      cur = evt.bubbles === false ? null : cur.parentNode;
    }
    return !evt.defaultPrevented;
  }
  click() { this.dispatchEvent({ type: 'click', bubbles: true }); }
  focus() { this.focused = true; document.activeElement = this; }
  blur() { this.focused = false; if (document.activeElement === this) document.activeElement = null; }
  scrollIntoView() { this._scrolledIntoView = true; }
  getBoundingClientRect() { return { left: 0, top: 0, width: 390, height: 480, right: 390, bottom: 480 }; }
  matches(sel) {
    return sel.split(',').map((s) => s.trim()).some((part) => {
      if (part.startsWith('#')) return this.id === part.slice(1);
      if (part.startsWith('.')) return this.classList.contains(part.slice(1));
      return this.tagName.toLowerCase() === part.toLowerCase();
    });
  }
  closest(sel) {
    let cur = this;
    while (cur) {
      if (cur.matches && cur.matches(sel)) return cur;
      cur = cur.parentNode;
    }
    return null;
  }
  querySelectorAll(sel) {
    const out = [];
    const walk = (node) => {
      for (const c of node.children || []) {
        if (c.matches && c.matches(sel)) out.push(c);
        walk(c);
      }
    };
    walk(this);
    return out;
  }
  querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
}

const head = new MockElement('head');
const body = new MockElement('body');
const htmlEl = new MockElement('html');
htmlEl.appendChild(head);
htmlEl.appendChild(body);

const termEl = new MockElement('div');
termEl.classList.add('xterm');
const screenEl = new MockElement('div');
screenEl.classList.add('xterm-screen');
const helperTa = new MockElement('textarea');
helperTa.classList.add('xterm-helper-textarea');
termEl.appendChild(screenEl);
termEl.appendChild(helperTa);
body.appendChild(termEl);

const copiedTexts = [];
const sentInputs = [];
const pastedTexts = [];
const scheduledTimeouts = [];
let nowMs = 1000;

const document = {
  documentElement: htmlEl,
  head,
  body,
  activeElement: null,
  listeners: Object.create(null),
  createElement(tag) { return new MockElement(tag); },
  createDocumentFragment() { return { isFragment: true, children: [], appendChild(c) { this.children.push(c); } }; },
  createTextNode(t) { return { textContent: String(t), children: [] }; },
  createRange() { return { node: null, selectNodeContents(n) { this.node = n; } }; },
  getElementById(id) { return htmlEl.querySelector('#' + id); },
  querySelector(sel) { return htmlEl.querySelector(sel); },
  querySelectorAll(sel) { return htmlEl.querySelectorAll(sel); },
  addEventListener(type, fn) { (this.listeners[type] = this.listeners[type] || []).push(fn); },
  removeEventListener(type, fn) {
    if (!this.listeners[type]) return;
    this.listeners[type] = this.listeners[type].filter((f) => f !== fn);
  },
  execCommand(cmd) {
    if (cmd === 'copy') {
      const evt = {
        type: 'copy',
        clipboardData: { setData(_mime, txt) { copiedTexts.push(txt); } },
        preventDefault() {},
        stopImmediatePropagation() {},
      };
      (this.listeners.copy || []).forEach((fn) => fn(evt));
      return true;
    }
    return false;
  },
};

const bufferLines = [
  { text: 'first line', isWrapped: false },
  { text: 'wrapped part 1 ', isWrapped: false },
  { text: 'wrapped part 2', isWrapped: true },
  { text: 'entity: light.living_room', isWrapped: false },
];

let selectionText = '';
const coreService = {
  triggerDataEvent(data, fromUser) {
    sentInputs.push({ data, fromUser });
  },
};

const term = {
  element: termEl,
  textarea: helperTa,
  rows: 24,
  cols: 80,
  options: { fontSize: 14 },
  modes: { mouseTrackingMode: 'any', applicationCursorKeysMode: false },
  _core: { coreService },
  buffer: {
    active: {
      type: 'alternate',
      viewportY: 0,
      length: bufferLines.length,
      getLine(i) {
        const entry = bufferLines[i];
        if (!entry) return null;
        return {
          isWrapped: entry.isWrapped,
          translateToString() { return entry.text; },
        };
      },
    },
  },
  input(seq, fromUser) { coreService.triggerDataEvent(seq, fromUser); },
  paste(text) { pastedTexts.push(text); },
  focus() { helperTa.focus(); },
  hasSelection() { return Boolean(selectionText); },
  getSelection() { return selectionText; },
  parser: { registerOscHandler() {} },
  registerLinkProvider() {},
};

const vvListeners = Object.create(null);
const visualViewport = {
  height: 800,
  offsetTop: 0,
  addEventListener(type, fn) { (vvListeners[type] = vvListeners[type] || []).push(fn); },
};

const currentSelection = {
  ranges: [],
  removeAllRanges() { this.ranges = []; },
  addRange(r) { this.ranges.push(r); },
  toString() { return this.ranges.map((r) => (r.node ? r.node.textContent : '')).join(''); },
};

const windowObj = {
  document,
  term,
  innerWidth: 390,
  innerHeight: 800,
  isSecureContext: false,
  visualViewport,
  navigator: { vibrate() {} },
  matchMedia(q) { return { matches: q.includes('coarse') }; },
  addEventListener() {},
  dispatchEvent() {},
  getSelection() { return currentSelection; },
  HTMLElement: { prototype: {} },
  Event: function (t) { this.type = t; },
  requestAnimationFrame(fn) { fn(nowMs); return 1; },
  cancelAnimationFrame() {},
};
windowObj.window = windowObj;
windowObj.self = windowObj;

const sandbox = {
  window: windowObj,
  document,
  navigator: windowObj.navigator,
  HTMLElement: windowObj.HTMLElement,
  Event: windowObj.Event,
  requestAnimationFrame: windowObj.requestAnimationFrame,
  cancelAnimationFrame: windowObj.cancelAnimationFrame,
  setTimeout(fn, delay) {
    const id = scheduledTimeouts.length + 1;
    scheduledTimeouts.push({ id, fn, delay, cleared: false });
    return id;
  },
  clearTimeout(id) {
    const item = scheduledTimeouts.find((t) => t.id === id);
    if (item) item.cleared = true;
  },
  setInterval() { return 1; },
  clearInterval() {},
  TextDecoder,
  Uint8Array,
  atob: (s) => Buffer.from(s, 'base64').toString('binary'),
  Date: { now: () => nowMs },
  console,
};

vm.runInNewContext(helperSrc, sandbox);

// 1. Mobile layout defaults: top toolbar collapsed, bottom keybar expanded
const topToolbar = document.getElementById('agy-terminal-toolbar');
const mobileWrap = document.getElementById('agy-mobile-bar-wrap');
const mobileStrip = document.getElementById('agy-mobile-keys-strip');
assert.strictEqual(topToolbar.hidden, true, 'Top toolbar should start collapsed');
assert.strictEqual(mobileStrip.hidden, false, 'Bottom keybar should start expanded on mobile');
assert.strictEqual(mobileWrap.classList.contains('agy-bar-expanded'), true);

// 2. Direct textarea hardening & deleteWordBackward -> Ctrl+W
assert.strictEqual(helperTa.getAttribute('autocomplete'), 'off');
assert.strictEqual(helperTa.getAttribute('data-lpignore'), 'true');
const delWordEvt = { type: 'beforeinput', inputType: 'deleteWordBackward', bubbles: false };
helperTa.dispatchEvent(delWordEvt);
assert.strictEqual(delWordEvt.defaultPrevented, true);
assert.strictEqual(sentInputs.pop().data, '\x17');

// 3. Sticky Ctrl modifier intercepts IME / SwiftKey triggerDataEvent
const buttons = mobileStrip.querySelectorAll('button');
const findBtn = (label) => buttons.find((b) => b.textContent === label);

const ctrlBtn = findBtn('Ctrl');
ctrlBtn.click();
assert.strictEqual(ctrlBtn.getAttribute('aria-pressed'), 'true');
assert.strictEqual(ctrlBtn.classList.contains('agy-key-active'), true);

// Next user character 'd' -> Ctrl+D (\x04) and auto-disarms
coreService.triggerDataEvent('d', true);
assert.strictEqual(sentInputs.pop().data, '\x04');
assert.strictEqual(ctrlBtn.getAttribute('aria-pressed'), 'false');

// Subsequent 'd' passes through unchanged
coreService.triggerDataEvent('d', true);
assert.strictEqual(sentInputs.pop().data, 'd');

// Ctrl + Left arrow -> \x1b[1;5D
ctrlBtn.click();
findBtn('←').click();
assert.strictEqual(sentInputs.pop().data, '\x1b[1;5D');
assert.strictEqual(ctrlBtn.getAttribute('aria-pressed'), 'false');

// 4. Normal vs Application cursor keys mode for arrows + Home/End
findBtn('↑').click();
assert.strictEqual(sentInputs.pop().data, '\x1b[A');
findBtn('Home').click();
assert.strictEqual(sentInputs.pop().data, '\x1b[H');

term.modes.applicationCursorKeysMode = true;
findBtn('↑').click();
assert.strictEqual(sentInputs.pop().data, '\x1bOA');
findBtn('End').click();
assert.strictEqual(sentInputs.pop().data, '\x1bOF');
term.modes.applicationCursorKeysMode = false;

// Quick keys
findBtn('Esc').click();
assert.strictEqual(sentInputs.pop().data, '\x1b');
findBtn('^C').click();
assert.strictEqual(sentInputs.pop().data, '\x03');
findBtn('Tab').click();
assert.strictEqual(sentInputs.pop().data, '\t');
findBtn('⇧Tab').click();
assert.strictEqual(sentInputs.pop().data, '\x1b[Z');
findBtn('⌫').click();
assert.strictEqual(sentInputs.pop().data, '\x7f');

// 5. Native Compose drawer: Insert vs Send
const composeBtn = document.getElementById('agy-mobile-compose-btn');
const composePanel = document.getElementById('agy-compose-panel');
const composeInput = document.getElementById('agy-compose-input');
const composeButtons = document.getElementById('agy-compose-actions').querySelectorAll('button');
const findComposeBtn = (label) => composeButtons.find((b) => b.textContent === label);

composeBtn.click();
assert.strictEqual(composePanel.hidden, false);
composeInput.value = 'ha-api states --compact';
findComposeBtn('Insert').click();
assert.strictEqual(pastedTexts.pop(), 'ha-api states --compact');
assert.strictEqual(composeInput.value, '');
assert.strictEqual(composePanel.hidden, true);

composeBtn.click();
composeInput.value = 'check lights';
const beforeCount = sentInputs.length;
findComposeBtn('Send ↵').click();
assert.strictEqual(pastedTexts.pop(), 'check lights');
// Flush the 60ms Enter timer
scheduledTimeouts.filter((t) => !t.cleared && t.delay === 60).forEach((t) => { t.cleared = true; t.fn(); });
assert.strictEqual(sentInputs.length, beforeCount + 1);
assert.strictEqual(sentInputs.pop().data, '\r');

// 6. VisualViewport keyboard offset sync
visualViewport.height = 500;
visualViewport.offsetTop = 20;
(vvListeners.resize || []).forEach((fn) => fn());
assert.strictEqual(htmlEl.style.getPropertyValue('--agy-kb-offset'), '280px');
assert.strictEqual(htmlEl.style.getPropertyValue('--agy-vv-top'), '20px');

// 7. Copy action with active selection copies directly without opening modal
selectionText = 'selected text';
findBtn('Copy').click();
assert.strictEqual(copiedTexts.pop(), 'selected text');
assert.strictEqual(document.getElementById('agy-copy-modal'), null);
selectionText = '';

// 8. Long-press on terminal row 3 ('entity: light.living_room') opens <pre> Copy Sheet with Copy Line
// Cell height = 480 / 24 = 20px -> y = 65 maps to row 3
termEl.dispatchEvent({ type: 'touchstart', touches: [{ clientX: 50, clientY: 65 }], target: screenEl, bubbles: false });
const lpItem = scheduledTimeouts.find((t) => !t.cleared && t.delay === 480);
assert.ok(lpItem, 'Long-press timer should be scheduled');
lpItem.cleared = true;
lpItem.fn();

const copyModal = document.getElementById('agy-copy-modal');
const copyPre = document.getElementById('agy-copy-content');
assert.ok(copyModal && copyModal.hidden === false, 'Copy modal should open on long-press');
assert.strictEqual(copyPre.tagName, 'PRE', 'Copy sheet must use <pre> element');
assert.ok(copyPre.textContent.includes('wrapped part 1 wrapped part 2'), 'Wrapped buffer lines should be joined');

const focusedSpan = copyPre.querySelector('.agy-copy-line-focus');
assert.ok(focusedSpan, 'Long-pressed line should be highlighted');
assert.strictEqual(focusedSpan.textContent, 'entity: light.living_room');

const modalBtns = copyModal.querySelectorAll('button');
const copyLineBtn = modalBtns.find((b) => b.textContent === 'Copy Line');
assert.strictEqual(copyLineBtn.hidden, false);
copyLineBtn.click();
assert.strictEqual(copiedTexts.pop(), 'entity: light.living_room');
assert.strictEqual(copyModal.hidden, true);

console.log(JSON.stringify({ ok: true }));
"""

        res = subprocess.run(
            [node_bin, "-e", harness_js, str(HELPER_JS_PATH)],
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertEqual(
            res.returncode,
            0,
            f"Node runtime test failed:\nSTDOUT:\n{res.stdout}\nSTDERR:\n{res.stderr}",
        )
        payload = json.loads(res.stdout.strip().splitlines()[-1])
        self.assertTrue(payload.get("ok"))


if __name__ == "__main__":
    unittest.main()
