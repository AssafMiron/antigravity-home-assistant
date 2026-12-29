import http.client
import json
import os
import pathlib
import shutil
import socket
import stat
import subprocess
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.request

REPO_ROOT = pathlib.Path(__file__).resolve().parent.parent
PROXY_BIN = REPO_ROOT / "antigravity-terminal/rootfs/usr/local/bin/agy-session-proxy"


def get_free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


def http_json(port: int, method: str, path: str, body: dict | None = None) -> tuple[int, dict]:
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
    headers = {}
    payload = None
    if body is not None:
        payload = json.dumps(body).encode("utf-8")
        headers["Content-Type"] = "application/json"
    conn.request(method, path, body=payload, headers=headers)
    resp = conn.getresponse()
    raw = resp.read().decode("utf-8")
    conn.close()
    return resp.status, json.loads(raw) if raw else {}


def create_mock_tmux(bin_path: pathlib.Path, state_file: pathlib.Path) -> None:
    """Creates a stateful mock tmux executable backed by a JSON state file."""
    script = f"""#!/usr/bin/env python3
import json
import pathlib
import sys
import time

STATE = pathlib.Path({str(state_file)!r})

def load_state():
    if not STATE.exists():
        return {{}}
    return json.loads(STATE.read_text(encoding="utf-8"))

def save_state(data):
    STATE.write_text(json.dumps(data), encoding="utf-8")

args = sys.argv[1:]
if not args:
    sys.exit(1)

cmd = args[0]
data = load_state()

if cmd == "list-sessions":
    if not data:
        sys.stderr.write("no server running on /tmp/tmux-0/default\\n")
        sys.exit(1)
    for name, meta in data.items():
        print(f"{{name}}\\t{{meta['created']}}\\t{{meta['attached']}}\\t{{meta['windows']}}\\t{{meta['activity']}}")
    sys.exit(0)

if cmd == "new-session":
    name = None
    cols = None
    rows = None
    i = 1
    while i < len(args):
        if args[i] == "-s" and i + 1 < len(args):
            name = args[i + 1]
            i += 2
        elif args[i] == "-x" and i + 1 < len(args):
            cols = int(args[i + 1])
            i += 2
        elif args[i] == "-y" and i + 1 < len(args):
            rows = int(args[i + 1])
            i += 2
        elif args[i] == "-c" and i + 1 < len(args):
            i += 2
        else:
            i += 1
    if not name:
        sys.exit(1)
    if name in data:
        sys.stderr.write(f"duplicate session: {{name}}\\n")
        sys.exit(1)
    now = int(time.time()) + len(data)
    data[name] = {{"created": now, "attached": 0, "windows": 1, "activity": now, "cols": cols, "rows": rows}}
    save_state(data)
    sys.exit(0)

if cmd == "rename-session":
    if len(args) >= 4 and args[1] == "-t":
        raw_old, new_name = args[2], args[3]
        if not raw_old.startswith("="):
            sys.stderr.write(f"expected exact tmux target (=name), got: {{raw_old}}\\n")
            sys.exit(2)
        old_name = raw_old[1:]
        if old_name not in data:
            sys.stderr.write(f"can't find session: {{old_name}}\\n")
            sys.exit(1)
        if new_name in data:
            sys.stderr.write(f"duplicate session: {{new_name}}\\n")
            sys.exit(1)
        data[new_name] = data.pop(old_name)
        save_state(data)
        sys.exit(0)
    sys.exit(1)

if cmd == "kill-session":
    if len(args) >= 3 and args[1] == "-t":
        raw_target = args[2]
        if not raw_target.startswith("="):
            sys.stderr.write(f"expected exact tmux target (=name), got: {{raw_target}}\\n")
            sys.exit(2)
        target = raw_target[1:]
        if target not in data:
            sys.stderr.write(f"can't find session: {{target}}\\n")
            sys.exit(1)
        data.pop(target)
        save_state(data)
        sys.exit(0)
    sys.exit(1)

sys.exit(1)
"""
    bin_path.write_text(script, encoding="utf-8")
    bin_path.chmod(bin_path.stat().st_mode | stat.S_IEXEC)


class MockUpstreamTtyd:
    """Minimal TCP server handling both normal HTTP requests and HTTP/1.1 WebSocket upgrades."""

    def __init__(self, port: int):
        self.port = port
        self._stop = threading.Event()
        self._sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        self._sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        self._sock.bind(("127.0.0.1", port))
        self._sock.listen(16)
        self._sock.settimeout(0.2)
        self._thread = threading.Thread(target=self._serve, daemon=True)
        self.last_upgrade_request = ""

    def start(self) -> None:
        self._thread.start()

    def stop(self) -> None:
        self._stop.set()
        try:
            self._sock.close()
        except OSError:
            pass
        self._thread.join(timeout=2)

    def _serve(self) -> None:
        while not self._stop.is_set():
            try:
                conn, _ = self._sock.accept()
            except socket.timeout:
                continue
            except OSError:
                break
            threading.Thread(target=self._handle_conn, args=(conn,), daemon=True).start()

    def _handle_conn(self, conn: socket.socket) -> None:
        try:
            conn.settimeout(2)
            req_bytes = b""
            while b"\r\n\r\n" not in req_bytes:
                chunk = conn.recv(4096)
                if not chunk:
                    return
                req_bytes += chunk
            head_part, remainder = req_bytes.split(b"\r\n\r\n", 1)
            head_text = head_part.decode("utf-8", errors="replace")
            first_line = head_text.splitlines()[0]

            if "upgrade: websocket" in head_text.lower():
                self.last_upgrade_request = head_text
                resp = (
                    "HTTP/1.1 101 Switching Protocols\r\n"
                    "Upgrade: websocket\r\n"
                    "Connection: Upgrade\r\n"
                    "Sec-WebSocket-Accept: mock-accept-key\r\n"
                    "Sec-WebSocket-Protocol: tty\r\n"
                    "\r\n"
                ).encode("utf-8")
                conn.sendall(resp)
                if remainder:
                    conn.sendall(b"ECHO:" + remainder)
                data = conn.recv(4096)
                if data:
                    conn.sendall(b"ECHO:" + data)
            else:
                path = first_line.split(" ")[1] if len(first_line.split(" ")) >= 2 else "/"
                body = f"UPSTREAM_OK:{path}".encode("utf-8")
                resp = (
                    "HTTP/1.1 200 OK\r\n"
                    "Content-Type: text/plain\r\n"
                    f"Content-Length: {len(body)}\r\n"
                    "Connection: close\r\n"
                    "\r\n"
                ).encode("utf-8") + body
                conn.sendall(resp)
        except OSError:
            pass
        finally:
            try:
                conn.close()
            except OSError:
                pass


@unittest.skipUnless(shutil.which("node"), "Node.js is required to test agy-session-proxy")
class TestSessionProxy(unittest.TestCase):
    def _start_proxy(self, env_overrides: dict) -> tuple[subprocess.Popen, int]:
        proxy_port = get_free_port()
        env = os.environ.copy()
        env.update(
            {
                "AGY_PROXY_HOST": "127.0.0.1",
                "AGY_PROXY_PORT": str(proxy_port),
            }
        )
        env.update(env_overrides)
        proc = subprocess.Popen(
            [str(PROXY_BIN)],
            env=env,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        )
        deadline = time.time() + 5.0
        while time.time() < deadline:
            if proc.poll() is not None:
                err = proc.stderr.read() if proc.stderr else ""
                self.fail(f"agy-session-proxy exited early: {err}")
            try:
                status, data = http_json(proxy_port, "GET", "/api/health")
                if status == 200 and data.get("ok"):
                    return proc, proxy_port
            except Exception:
                time.sleep(0.05)
        proc.kill()
        self.fail("Timed out waiting for agy-session-proxy to start")

    def test_proxy_executable_and_syntax(self):
        self.assertTrue(PROXY_BIN.is_file())
        self.assertTrue(os.access(PROXY_BIN, os.X_OK))
        res = subprocess.run(["node", "--check", str(PROXY_BIN)], capture_output=True, text=True, check=False)
        self.assertEqual(res.returncode, 0, res.stderr)

    def test_sessions_crud_validation_and_http_ws_proxying(self):
        upstream_port = get_free_port()
        upstream = MockUpstreamTtyd(upstream_port)
        upstream.start()
        proc = None

        try:
            with tempfile.TemporaryDirectory() as tmpdir:
                tmp_path = pathlib.Path(tmpdir)
                mock_tmux = tmp_path / "tmux"
                state_file = tmp_path / "tmux_state.json"
                create_mock_tmux(mock_tmux, state_file)

                proc, proxy_port = self._start_proxy(
                    {
                        "AGY_TTYD_HOST": "127.0.0.1",
                        "AGY_TTYD_PORT": str(upstream_port),
                        "AGY_USE_TMUX": "true",
                        "AGY_TMUX_BIN": str(mock_tmux),
                        "AGY_WORK_DIR": str(tmp_path),
                    }
                )

                # 1. Empty initial state (no tmux server yet)
                status, data = http_json(proxy_port, "GET", "/api/sessions")
                self.assertEqual(status, 200)
                self.assertTrue(data["tmuxEnabled"])
                self.assertEqual(data["defaultSession"], "antigravity")
                self.assertEqual(data["sessions"], [])

                # 2. POST auto-creates antigravity first, then session-2, then session-3
                status, created1 = http_json(proxy_port, "POST", "/api/sessions", {"cols": 140, "rows": 42})
                self.assertEqual(status, 201)
                self.assertEqual(created1["name"], "antigravity")

                status, created2 = http_json(proxy_port, "POST", "/api/sessions", {})
                self.assertEqual(status, 201)
                self.assertEqual(created2["name"], "session-2")

                status, created3 = http_json(proxy_port, "POST", "/api/sessions", {"name": "dashboards"})
                self.assertEqual(status, 201)
                self.assertEqual(created3["name"], "dashboards")

                # Verify dimensions were forwarded to tmux
                raw_state = json.loads(state_file.read_text(encoding="utf-8"))
                self.assertEqual(raw_state["antigravity"]["cols"], 140)
                self.assertEqual(raw_state["antigravity"]["rows"], 42)

                # 3. Validation & conflict checks on POST
                status, _ = http_json(proxy_port, "POST", "/api/sessions", {"name": "bad name!"})
                self.assertEqual(status, 400)
                status, _ = http_json(proxy_port, "POST", "/api/sessions", {"name": "dashboards"})
                self.assertEqual(status, 409)

                # 4. GET lists sessions in stable order (antigravity first)
                status, listed = http_json(proxy_port, "GET", "/api/sessions")
                self.assertEqual(status, 200)
                self.assertEqual([s["name"] for s in listed["sessions"]], ["antigravity", "session-2", "dashboards"])

                # 5. PATCH renames session-2 -> automations
                status, renamed = http_json(proxy_port, "PATCH", "/api/sessions/session-2", {"newName": "automations"})
                self.assertEqual(status, 200)
                self.assertEqual(renamed["oldName"], "session-2")
                self.assertEqual(renamed["name"], "automations")

                # Duplicate rename target -> 409, unknown source -> 404, invalid name -> 400
                status, _ = http_json(proxy_port, "PATCH", "/api/sessions/automations", {"newName": "dashboards"})
                self.assertEqual(status, 409)
                status, _ = http_json(proxy_port, "PATCH", "/api/sessions/missing", {"newName": "other"})
                self.assertEqual(status, 404)
                status, _ = http_json(proxy_port, "PATCH", "/api/sessions/automations", {"newName": "-bad"})
                self.assertEqual(status, 400)

                # 6. DELETE closes automations and returns remaining
                status, deleted = http_json(proxy_port, "DELETE", "/api/sessions/automations")
                self.assertEqual(status, 200)
                self.assertEqual(deleted["deleted"], "automations")
                self.assertEqual(deleted["remaining"], ["antigravity", "dashboards"])

                status, _ = http_json(proxy_port, "DELETE", "/api/sessions/automations")
                self.assertEqual(status, 404)

                # 7. Non-API HTTP request proxies cleanly with ?arg= query string
                with urllib.request.urlopen(f"http://127.0.0.1:{proxy_port}/?arg=dashboards", timeout=5) as resp:
                    self.assertEqual(resp.status, 200)
                    self.assertEqual(resp.read().decode("utf-8"), "UPSTREAM_OK:/?arg=dashboards")

                # 8. WebSocket upgrade proxies transparently (full-duplex + headers + query string)
                with socket.create_connection(("127.0.0.1", proxy_port), timeout=5) as ws:
                    upgrade_req = (
                        "GET /ws?arg=dashboards HTTP/1.1\r\n"
                        f"Host: 127.0.0.1:{proxy_port}\r\n"
                        "Upgrade: websocket\r\n"
                        "Connection: Upgrade\r\n"
                        "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n"
                        "Sec-WebSocket-Version: 13\r\n"
                        "Sec-WebSocket-Protocol: tty\r\n"
                        "\r\n"
                    ).encode("utf-8")
                    ws.sendall(upgrade_req)
                    handshake = ws.recv(4096).decode("utf-8")
                    self.assertIn("101 Switching Protocols", handshake)
                    self.assertIn("Sec-WebSocket-Protocol: tty", handshake)
                    self.assertIn("GET /ws?arg=dashboards HTTP/1.1", upstream.last_upgrade_request)

                    ws.sendall(b"ping-terminal-frame")
                    echoed = ws.recv(4096)
                    self.assertEqual(echoed, b"ECHO:ping-terminal-frame")

                # 9. Non-WebSocket Upgrade request is rejected with 400
                with socket.create_connection(("127.0.0.1", proxy_port), timeout=5) as bad_ws:
                    bad_upgrade = (
                        "GET /ws HTTP/1.1\r\n"
                        f"Host: 127.0.0.1:{proxy_port}\r\n"
                        "Upgrade: h2c\r\n"
                        "Connection: Upgrade\r\n"
                        "\r\n"
                    ).encode("utf-8")
                    bad_ws.sendall(bad_upgrade)
                    bad_resp = bad_ws.recv(4096).decode("utf-8")
                    self.assertIn("400 Bad Request", bad_resp)

                # 10. Non-JSON Content-Type on POST / PATCH is rejected with 415
                conn = http.client.HTTPConnection("127.0.0.1", proxy_port, timeout=5)
                conn.request("POST", "/api/sessions", body="name=csrf", headers={"Content-Type": "text/plain"})
                resp = conn.getresponse()
                resp.read()
                conn.close()
                self.assertEqual(resp.status, 415)

                conn = http.client.HTTPConnection("127.0.0.1", proxy_port, timeout=5)
                conn.request(
                    "PATCH",
                    "/api/sessions/dashboards",
                    body='{"newName":"renamed"}',
                    headers={"Content-Type": "application/x-www-form-urlencoded"},
                )
                resp = conn.getresponse()
                resp.read()
                conn.close()
                self.assertEqual(resp.status, 415)

                # 11. Exact '=' tmux target prevents prefix-matching sibling session names (dev vs dev-prod)
                status, _ = http_json(proxy_port, "POST", "/api/sessions", {"name": "dev-prod"})
                self.assertEqual(status, 201)
                status, _ = http_json(proxy_port, "DELETE", "/api/sessions/dev")
                self.assertEqual(status, 404)
                status, listed_after = http_json(proxy_port, "GET", "/api/sessions")
                self.assertIn("dev-prod", [s["name"] for s in listed_after["sessions"]])
        finally:
            if proc is not None:
                proc.terminate()
                try:
                    proc.wait(timeout=3)
                except subprocess.TimeoutExpired:
                    proc.kill()
                if proc.stdout:
                    proc.stdout.close()
                if proc.stderr:
                    proc.stderr.close()
            upstream.stop()

    def test_max_sessions_cap_enforced(self):
        proc = None
        try:
            with tempfile.TemporaryDirectory() as tmpdir:
                tmp_path = pathlib.Path(tmpdir)
                mock_tmux = tmp_path / "tmux"
                state_file = tmp_path / "tmux_state.json"
                create_mock_tmux(mock_tmux, state_file)

                proc, proxy_port = self._start_proxy(
                    {
                        "AGY_TTYD_HOST": "127.0.0.1",
                        "AGY_TTYD_PORT": str(get_free_port()),
                        "AGY_USE_TMUX": "true",
                        "AGY_TMUX_BIN": str(mock_tmux),
                        "AGY_WORK_DIR": str(tmp_path),
                        "AGY_MAX_SESSIONS": "2",
                    }
                )

                status, data = http_json(proxy_port, "GET", "/api/sessions")
                self.assertEqual(status, 200)
                self.assertEqual(data["maxSessions"], 2)

                status, _ = http_json(proxy_port, "POST", "/api/sessions", {})
                self.assertEqual(status, 201)
                status, _ = http_json(proxy_port, "POST", "/api/sessions", {})
                self.assertEqual(status, 201)
                status, err_data = http_json(proxy_port, "POST", "/api/sessions", {})
                self.assertEqual(status, 429)
                self.assertIn("Maximum number of concurrent sessions (2)", err_data.get("error", ""))
        finally:
            if proc is not None:
                proc.terminate()
                try:
                    proc.wait(timeout=3)
                except subprocess.TimeoutExpired:
                    proc.kill()
                if proc.stdout:
                    proc.stdout.close()
                if proc.stderr:
                    proc.stderr.close()

    def test_proxy_when_tmux_disabled(self):
        proc = None
        try:
            proc, proxy_port = self._start_proxy(
                {
                    "AGY_TTYD_HOST": "127.0.0.1",
                    "AGY_TTYD_PORT": str(get_free_port()),
                    "AGY_USE_TMUX": "false",
                }
            )
            status, data = http_json(proxy_port, "GET", "/api/sessions")
            self.assertEqual(status, 200)
            self.assertFalse(data["tmuxEnabled"])
            self.assertEqual(data["sessions"], [])

            status, _ = http_json(proxy_port, "POST", "/api/sessions", {})
            self.assertEqual(status, 400)
        finally:
            if proc is not None:
                proc.terminate()
                try:
                    proc.wait(timeout=3)
                except subprocess.TimeoutExpired:
                    proc.kill()
                if proc.stdout:
                    proc.stdout.close()
                if proc.stderr:
                    proc.stderr.close()

    def test_ingress_peer_allowlist_and_nosniff_headers(self):
        script = (
            f"const p = require({str(PROXY_BIN)!r});"
            "console.log(JSON.stringify({"
            "  ha: p.isAllowedPeerAddress('172.30.32.2'),"
            "  ha6: p.isAllowedPeerAddress('::ffff:172.30.32.2'),"
            "  lo4: p.isAllowedPeerAddress('127.0.0.1'),"
            "  lo6: p.isAllowedPeerAddress('::1'),"
            "  lo6m: p.isAllowedPeerAddress('::ffff:127.0.0.1'),"
            "  lan: p.isAllowedPeerAddress('192.168.1.50'),"
            "  priv: p.isAllowedPeerAddress('10.0.0.5'),"
            "  empty: p.isAllowedPeerAddress(''),"
            "}));"
        )
        res = subprocess.run(["node", "-e", script], capture_output=True, text=True, check=True)
        out = json.loads(res.stdout)
        self.assertTrue(out["ha"])
        self.assertTrue(out["ha6"])
        self.assertTrue(out["lo4"])
        self.assertTrue(out["lo6"])
        self.assertTrue(out["lo6m"])
        self.assertFalse(out["lan"])
        self.assertFalse(out["priv"])
        self.assertFalse(out["empty"])

        upstream_port = get_free_port()
        upstream = MockUpstreamTtyd(upstream_port)
        upstream.start()
        proc = None
        try:
            proc, proxy_port = self._start_proxy(
                {
                    "AGY_TTYD_HOST": "127.0.0.1",
                    "AGY_TTYD_PORT": str(upstream_port),
                    "SUPERVISOR_TOKEN": "test-supervisor-token",
                }
            )
            conn = http.client.HTTPConnection("127.0.0.1", proxy_port, timeout=5)
            conn.request("GET", "/api/health")
            resp = conn.getresponse()
            resp.read()
            self.assertEqual(resp.status, 200)
            self.assertEqual(resp.getheader("X-Content-Type-Options"), "nosniff")
            conn.close()

            conn = http.client.HTTPConnection("127.0.0.1", proxy_port, timeout=5)
            conn.request("GET", "/hello")
            resp = conn.getresponse()
            body = resp.read().decode("utf-8")
            self.assertEqual(resp.status, 200)
            self.assertEqual(body, "UPSTREAM_OK:/hello")
            self.assertEqual(resp.getheader("X-Content-Type-Options"), "nosniff")
            conn.close()
        finally:
            upstream.stop()
            if proc is not None:
                proc.terminate()
                try:
                    proc.wait(timeout=3)
                except subprocess.TimeoutExpired:
                    proc.kill()
                if proc.stdout:
                    proc.stdout.close()
                if proc.stderr:
                    proc.stderr.close()

    def test_presence_api_tracks_focused_clients(self):
        proc = None
        try:
            proc, proxy_port = self._start_proxy(
                {
                    "AGY_TTYD_HOST": "127.0.0.1",
                    "AGY_TTYD_PORT": str(get_free_port()),
                    "AGY_USE_TMUX": "true",
                }
            )
            status, data = http_json(proxy_port, "GET", "/api/presence")
            self.assertEqual(status, 200)
            self.assertFalse(data["anyFocused"])
            self.assertEqual(data["focusedSessions"], [])
            self.assertEqual(data["activeClients"], 0)

            status, _ = http_json(proxy_port, "POST", "/api/presence", {"clientId": "bad id!", "focused": True})
            self.assertEqual(status, 400)

            status, data = http_json(
                proxy_port,
                "POST",
                "/api/presence",
                {"clientId": "tab-1", "session": "antigravity", "visible": True, "focused": True},
            )
            self.assertEqual(status, 200)
            self.assertTrue(data["anyFocused"])
            self.assertEqual(data["focusedSessions"], ["antigravity"])
            self.assertEqual(data["activeClients"], 1)

            status, data = http_json(
                proxy_port,
                "POST",
                "/api/presence",
                {"clientId": "tab-1", "session": "antigravity", "visible": False, "focused": False, "leaving": True},
            )
            self.assertEqual(status, 200)
            self.assertFalse(data["anyFocused"])
            self.assertEqual(data["focusedSessions"], [])
            self.assertEqual(data["activeClients"], 0)
        finally:
            if proc is not None:
                proc.terminate()
                try:
                    proc.wait(timeout=3)
                except subprocess.TimeoutExpired:
                    proc.kill()
                if proc.stdout:
                    proc.stdout.close()
                if proc.stderr:
                    proc.stderr.close()


if __name__ == "__main__":
    unittest.main()
