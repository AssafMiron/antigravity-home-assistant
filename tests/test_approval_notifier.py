import importlib.machinery
import importlib.util
import json
import os
import pathlib
import subprocess
import sys
import tempfile
import unittest

REPO_ROOT = pathlib.Path(__file__).resolve().parent.parent
NOTIFIER_PATH = REPO_ROOT / "antigravity-terminal/rootfs/usr/local/bin/agy-approval-notifier"

_loader = importlib.machinery.SourceFileLoader("agy_approval_notifier", str(NOTIFIER_PATH))
_spec = importlib.util.spec_from_loader("agy_approval_notifier", _loader)
assert _spec is not None and _spec.loader is not None
notifier = importlib.util.module_from_spec(_spec)
sys.modules["agy_approval_notifier"] = notifier
_spec.loader.exec_module(notifier)


class TestApprovalNotifier(unittest.TestCase):
    def test_normalize_notify_services(self):
        self.assertEqual(notifier.normalize_notify_service("notify.mobile_app_phone"), "mobile_app_phone")
        self.assertEqual(notifier.normalize_notify_service("MOBILE_APP_TABLET"), "mobile_app_tablet")
        self.assertEqual(notifier.normalize_notify_service("notify.bad/service!"), "")
        self.assertEqual(
            notifier.normalize_notify_services(
                ["notify.mobile_app_a", "mobile_app_a", "persistent_notification", "invalid;id"]
            ),
            ["mobile_app_a", "persistent_notification"],
        )

    def test_redact_secrets_and_build_message(self):
        raw = "Check Bearer abc.def.ghi and AIza1234567890abcdefghij and /private_1234567890ab"
        redacted = notifier.redact_secrets(raw)
        self.assertNotIn("abc.def.ghi", redacted)
        self.assertNotIn("AIza1234567890abcdefghij", redacted)
        self.assertIn("Bearer [REDACTED]", redacted)
        self.assertIn("/private_[REDACTED]", redacted)

        msg = notifier.build_approval_message(
            {"conversation_title": "Update lights\nwith Bearer secret123"},
            session_name="automations",
        )
        self.assertIn("automations", msg)
        self.assertIn("Update lights", msg)
        self.assertNotIn("secret123", msg)
        self.assertNotIn("\n", msg)

    def test_build_notify_payload_mobile_vs_generic(self):
        mobile_payload = notifier.build_notify_payload(
            "mobile_app_pixel",
            "Antigravity",
            "Approval needed",
            panel_url="/antigravity_terminal",
            tag_key="conv_123",
        )
        self.assertEqual(mobile_payload["data"]["clickAction"], "/antigravity_terminal")
        self.assertEqual(mobile_payload["data"]["url"], "/antigravity_terminal")
        self.assertEqual(mobile_payload["data"]["tag"], "antigravity-approval-conv_123")

        generic_payload = notifier.build_notify_payload(
            "persistent_notification",
            "Antigravity",
            "Approval needed",
            panel_url="/antigravity_terminal",
            tag_key="conv_123",
        )
        self.assertNotIn("data", generic_payload)

    def test_handle_statusline_payload_away_only_and_deduplicated(self):
        with tempfile.TemporaryDirectory() as tmpdir:
            tmp_path = pathlib.Path(tmpdir)
            options_file = tmp_path / "options.json"
            state_file = tmp_path / "state.json"
            cache_file = tmp_path / "panel_cache.json"

            # 1. Disabled when notify_services is empty
            options_file.write_text(json.dumps({"notify_services": []}), encoding="utf-8")
            posts: list[tuple[str, dict]] = []

            def fake_post(url, body, token):
                posts.append((url, body))
                return 200

            def fake_get_away(url, token):
                if url.endswith("/addons/self/info"):
                    return 200, {"data": {"slug": "antigravity_terminal", "ingress_panel": True}}
                return 200, {"anyFocused": False, "focusedSessions": [], "activeClients": 0}

            def fake_get_focused(url, token):
                return 200, {"anyFocused": True, "focusedSessions": ["antigravity"], "activeClients": 1}

            res = notifier.handle_statusline_payload(
                {"conversation_id": "c1", "tool_confirmation_pending": True},
                options_path=options_file,
                state_file=state_file,
                panel_cache_file=cache_file,
                supervisor_token="tok",
                http_get=fake_get_away,
                http_post=fake_post,
            )
            self.assertEqual(res["action"], "disabled")
            self.assertEqual(posts, [])

            # Enable notifications
            options_file.write_text(
                json.dumps({
                    "notify_services": ["notify.mobile_app_phone", "persistent_notification"],
                    "notify_title": "AGY Alert",
                }),
                encoding="utf-8",
            )

            # 2. Idle (not waiting for approval) -> no alert
            res = notifier.handle_statusline_payload(
                {"conversation_id": "c1", "tool_confirmation_pending": False},
                options_path=options_file,
                state_file=state_file,
                panel_cache_file=cache_file,
                supervisor_token="tok",
                http_get=fake_get_away,
                http_post=fake_post,
            )
            self.assertEqual(res["action"], "idle")
            self.assertEqual(posts, [])

            # 3. Waiting for approval BUT user IS focused -> suppressed
            res = notifier.handle_statusline_payload(
                {"conversation_id": "c1", "tool_confirmation_pending": True},
                options_path=options_file,
                state_file=state_file,
                panel_cache_file=cache_file,
                supervisor_token="tok",
                http_get=fake_get_focused,
                http_post=fake_post,
            )
            self.assertEqual(res["action"], "suppressed_focused")
            self.assertEqual(posts, [])

            # 4. Waiting for approval AND user switches away -> notifies once
            res = notifier.handle_statusline_payload(
                {"conversation_id": "c1", "conversation_title": "Fix hallway light", "tool_confirmation_pending": True},
                options_path=options_file,
                state_file=state_file,
                panel_cache_file=cache_file,
                supervisor_token="tok",
                session_name="antigravity",
                http_get=fake_get_away,
                http_post=fake_post,
            )
            self.assertEqual(res["action"], "notified")
            self.assertEqual(len(posts), 2)
            self.assertEqual(posts[0][0], "http://supervisor/core/api/services/notify/mobile_app_phone")
            self.assertEqual(posts[0][1]["title"], "AGY Alert")
            self.assertEqual(posts[0][1]["data"]["clickAction"], "/antigravity_terminal")
            self.assertEqual(posts[1][0], "http://supervisor/core/api/services/notify/persistent_notification")
            self.assertNotIn("data", posts[1][1])

            # 5. Repeated update during same approval wait -> deduplicated
            res = notifier.handle_statusline_payload(
                {"conversation_id": "c1", "tool_confirmation_pending": True},
                options_path=options_file,
                state_file=state_file,
                panel_cache_file=cache_file,
                supervisor_token="tok",
                http_get=fake_get_away,
                http_post=fake_post,
            )
            self.assertEqual(res["action"], "already_notified")
            self.assertEqual(len(posts), 2)

            # 6. Approval clears -> state resets, next approval notifies again
            res = notifier.handle_statusline_payload(
                {"conversation_id": "c1", "tool_confirmation_pending": False},
                options_path=options_file,
                state_file=state_file,
                panel_cache_file=cache_file,
                supervisor_token="tok",
                http_get=fake_get_away,
                http_post=fake_post,
            )
            self.assertEqual(res["action"], "cleared")

            res = notifier.handle_statusline_payload(
                {"conversation_id": "c1", "tool_confirmation_pending": True},
                options_path=options_file,
                state_file=state_file,
                panel_cache_file=cache_file,
                supervisor_token="tok",
                http_get=fake_get_away,
                http_post=fake_post,
            )
            self.assertEqual(res["action"], "notified")
            self.assertEqual(len(posts), 4)

    def test_cli_exits_zero_with_empty_stdout(self):
        self.assertTrue(os.access(NOTIFIER_PATH, os.X_OK))
        with tempfile.TemporaryDirectory() as tmpdir:
            env = os.environ.copy()
            env["AGY_OPTIONS_PATH"] = f"{tmpdir}/missing.json"
            env["AGY_NOTIFY_STATE_FILE"] = f"{tmpdir}/state.json"
            proc = subprocess.run(
                [str(NOTIFIER_PATH), "--sync"],
                input='{"conversation_id":"cli-1","tool_confirmation_pending":false}',
                env=env,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(proc.returncode, 0)
            self.assertEqual(proc.stdout, "")


if __name__ == "__main__":
    unittest.main()
