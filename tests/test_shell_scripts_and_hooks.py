import base64
import gzip
import json
import os
import pathlib
import stat
import subprocess
import tempfile
import unittest

REPO_ROOT = pathlib.Path(__file__).resolve().parent.parent
ADDON_DIR = REPO_ROOT / "antigravity-terminal"


class TestShellScriptsAndHooks(unittest.TestCase):
    def test_all_shell_scripts_syntax_and_executable(self):
        scripts = [
            ADDON_DIR / "rootfs/etc/cont-init.d/00-setup-antigravity.sh",
            ADDON_DIR / "rootfs/etc/services.d/session-proxy/run",
            ADDON_DIR / "rootfs/etc/services.d/session-proxy/finish",
            ADDON_DIR / "rootfs/etc/services.d/ttyd/run",
            ADDON_DIR / "rootfs/etc/services.d/ttyd/finish",
            ADDON_DIR / "rootfs/usr/local/bin/agy-entrypoint",
            ADDON_DIR / "rootfs/usr/local/bin/agy-login-url",
            ADDON_DIR / "rootfs/usr/local/bin/agy-select-model",
            ADDON_DIR / "rootfs/usr/local/bin/ha-api",
            ADDON_DIR / "rootfs/usr/local/bin/login-url-watcher",
            ADDON_DIR / "rootfs/usr/local/bin/prepare-ttyd-ui",
            ADDON_DIR / "rootfs/usr/local/bin/register-ha-sidebar-icon",
            ADDON_DIR / "harness/hooks/session_start.sh",
            ADDON_DIR / "harness/hooks/user_prompt_router.sh",
            ADDON_DIR / "harness/hooks/pre_edit_backup.sh",
            ADDON_DIR / "harness/hooks/post_edit_check.sh",
            ADDON_DIR / "harness/skills/ha-diagnostics/scripts/ha_health_report.sh",
            ADDON_DIR / "harness/skills/ha-diagnostics/scripts/ha_offline_summary.sh",
        ]
        for script in scripts:
            self.assertTrue(script.is_file(), f"Missing script: {script}")
            self.assertTrue(os.access(script, os.X_OK), f"Not executable: {script}")
            res = subprocess.run(
                ["bash", "-n", str(script)],
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(
                res.returncode,
                0,
                f"Syntax error in {script}: {res.stderr}",
            )

    def test_pre_edit_backup_hook_decisions_and_backup_creation(self):
        hook = ADDON_DIR / "harness/hooks/pre_edit_backup.sh"

        # 1. Empty payload -> allow
        res = subprocess.run(
            [str(hook)],
            input="{}",
            capture_output=True,
            text=True,
            check=True,
        )
        self.assertEqual(json.loads(res.stdout), {"decision": "allow"})

        # 2. Core entity_registry -> force_ask
        payload_registry = json.dumps(
            {"toolCall": {"args": {"Path": "/config/.storage/core.entity_registry"}}}
        )
        res = subprocess.run(
            [str(hook)],
            input=payload_registry,
            capture_output=True,
            text=True,
            check=True,
        )
        out = json.loads(res.stdout)
        self.assertEqual(out["decision"], "force_ask")
        self.assertIn("core.entity_registry", out["reason"])

        # 3. secrets.yaml -> ask
        payload_secrets = json.dumps(
            {"toolCall": {"args": {"TargetFile": "/config/secrets.yaml"}}}
        )
        res = subprocess.run(
            [str(hook)],
            input=payload_secrets,
            capture_output=True,
            text=True,
            check=True,
        )
        out = json.loads(res.stdout)
        self.assertEqual(out["decision"], "ask")

        # 4. Normal YAML file -> creates timestamped backup when HA_AUTO_BACKUP=true
        with tempfile.TemporaryDirectory() as tmpdir:
            tmp_path = pathlib.Path(tmpdir)
            target_file = tmp_path / "automations.yaml"
            target_file.write_text("- id: test_auto\n", encoding="utf-8")
            backup_root = tmp_path / "backups"

            env = os.environ.copy()
            env["HA_AUTO_BACKUP"] = "true"
            env["HA_BACKUP_ROOT"] = str(backup_root)

            payload_auto = json.dumps({"toolCall": {"args": {"Path": str(target_file)}}})
            res = subprocess.run(
                [str(hook)],
                input=payload_auto,
                env=env,
                capture_output=True,
                text=True,
                check=True,
            )
            self.assertEqual(json.loads(res.stdout), {"decision": "allow"})
            bak_files = list(backup_root.glob("*/*.bak"))
            self.assertEqual(len(bak_files), 1)
            self.assertEqual(bak_files[0].read_text(encoding="utf-8"), "- id: test_auto\n")

            # 5. HA_AUTO_BACKUP=false -> skips backup creation
            backup_root_disabled = tmp_path / "backups_disabled"
            env["HA_AUTO_BACKUP"] = "false"
            env["HA_BACKUP_ROOT"] = str(backup_root_disabled)
            subprocess.run(
                [str(hook)],
                input=payload_auto,
                env=env,
                capture_output=True,
                text=True,
                check=True,
            )
            self.assertFalse(backup_root_disabled.exists())

    def test_post_edit_check_hook(self):
        hook = ADDON_DIR / "harness/hooks/post_edit_check.sh"
        res = subprocess.run(
            [str(hook)],
            input='{"toolCall":{"args":{"Path":"/config/automations.yaml"}}}',
            capture_output=True,
            text=True,
            check=True,
        )
        self.assertEqual(json.loads(res.stdout), {})

    def test_session_start_hook_with_mock_curl(self):
        hook = ADDON_DIR / "harness/hooks/session_start.sh"
        with tempfile.TemporaryDirectory() as tmpdir:
            bin_dir = pathlib.Path(tmpdir)
            mock_curl = bin_dir / "curl"
            mock_curl.write_text(
                '#!/usr/bin/env bash\n'
                'for arg in "$@"; do\n'
                '  case "$arg" in\n'
                '    */config) echo \'{"version":"2026.11.1"}\'; exit 0 ;;\n'
                '    */states) echo \'[{"entity_id":"light.a"},{"entity_id":"sensor.b"}]\'; exit 0 ;;\n'
                '  esac\n'
                'done\n',
                encoding="utf-8",
            )
            mock_curl.chmod(mock_curl.stat().st_mode | stat.S_IEXEC)

            env = os.environ.copy()
            env["PATH"] = f"{bin_dir}:{env.get('PATH', '')}"
            env["SUPERVISOR_TOKEN"] = "test-token-123"
            env["HA_CACHE_FILE"] = f"{tmpdir}/ha_entity_cache.tsv"

            res = subprocess.run(
                [str(hook)],
                input="{}",
                env=env,
                capture_output=True,
                text=True,
                check=True,
            )
            out = json.loads(res.stdout)
            msg = out["injectSteps"][0]["systemMessage"]["systemMessage"]
            self.assertIn("2026.11.1", msg)
            self.assertIn("Total Entities: 2", msg)
            cache_path = pathlib.Path(env["HA_CACHE_FILE"])
            self.assertTrue(cache_path.is_file())
            import time
            self.assertLess(abs(time.time() - cache_path.stat().st_mtime), 60)

    def test_ha_api_commands_with_mock_curl(self):
        ha_api = ADDON_DIR / "rootfs/usr/local/bin/ha-api"

        # 1. Missing SUPERVISOR_TOKEN -> exits non-zero
        env_no_token = {k: v for k, v in os.environ.items() if k != "SUPERVISOR_TOKEN"}
        res_no_tok = subprocess.run(
            [str(ha_api), "states"],
            env=env_no_token,
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertNotEqual(res_no_tok.returncode, 0)
        self.assertIn("SUPERVISOR_TOKEN is not set", res_no_tok.stderr)

        # 2. Mock curl for all ha-api commands
        with tempfile.TemporaryDirectory() as tmpdir:
            bin_dir = pathlib.Path(tmpdir)
            mock_curl = bin_dir / "curl"
            mock_curl.write_text(
                '#!/usr/bin/env bash\n'
                'LAST="${!#}"\n'
                'case "$LAST" in\n'
                '  */states/light.kitchen)\n'
                '    echo \'{"entity_id":"light.kitchen","state":"on","attributes":{"friendly_name":"Kitchen Light"}}\'\n'
                '    ;;\n'
                '  */states)\n'
                '    echo \'[{"entity_id":"light.kitchen","state":"on","attributes":{"friendly_name":"Kitchen Light"}},{"entity_id":"sensor.temp","state":"22.5","attributes":{"friendly_name":"Temperature"}}]\'\n'
                '    ;;\n'
                '  */services/light/turn_on|*/services/light/toggle)\n'
                '    echo \'[{"entity_id":"light.kitchen","state":"on"}]\'\n'
                '    ;;\n'
                '  */services/automation/reload)\n'
                '    echo \'[]\'\n'
                '    ;;\n'
                '  */services)\n'
                '    echo \'[{"domain":"light","services":{"turn_on":{},"turn_off":{}}}]\'\n'
                '    ;;\n'
                '  */template)\n'
                '    echo "22.5"\n'
                '    ;;\n'
                '  */config/core/check_config)\n'
                '    echo \'{"result":"valid","errors":null}\'\n'
                '    ;;\n'
                '  */error_log)\n'
                '    echo "2026-11-12 ERROR [homeassistant.components] Sample error"\n'
                '    ;;\n'
                '  *)\n'
                '    echo \'{}\'\n'
                '    ;;\n'
                'esac\n',
                encoding="utf-8",
            )
            mock_curl.chmod(mock_curl.stat().st_mode | stat.S_IEXEC)

            env = os.environ.copy()
            env["PATH"] = f"{bin_dir}:{env.get('PATH', '')}"
            env["SUPERVISOR_TOKEN"] = "mock-token"

            # entities
            res = subprocess.run([str(ha_api), "entities"], env=env, capture_output=True, text=True, check=True)
            self.assertEqual(res.stdout.strip().splitlines(), ["light.kitchen", "sensor.temp"])

            # entities filtered by domain
            res = subprocess.run([str(ha_api), "entities", "light"], env=env, capture_output=True, text=True, check=True)
            self.assertEqual(res.stdout.strip().splitlines(), ["light.kitchen"])

            # states filtered
            res = subprocess.run([str(ha_api), "states", "light"], env=env, capture_output=True, text=True, check=True)
            self.assertIn("light.kitchen", res.stdout)
            self.assertNotIn("sensor.temp", res.stdout)

            # states filtered without column utility (awk fallback)
            env_nocol = env.copy()
            env_nocol["HA_API_NO_COLUMN"] = "1"
            res_nocol = subprocess.run([str(ha_api), "states", "light"], env=env_nocol, capture_output=True, text=True, check=True)
            self.assertIn("light.kitchen", res_nocol.stdout)
            self.assertIn("Kitchen Light", res_nocol.stdout)
            self.assertNotIn("sensor.temp", res_nocol.stdout)

            # single entity state
            res = subprocess.run([str(ha_api), "state", "light.kitchen"], env=env, capture_output=True, text=True, check=True)
            self.assertEqual(json.loads(res.stdout)["entity_id"], "light.kitchen")

            # services
            res = subprocess.run([str(ha_api), "services"], env=env, capture_output=True, text=True, check=True)
            self.assertIn("light: turn_off, turn_on", res.stdout)

            # call service
            res = subprocess.run(
                [str(ha_api), "call", "light.turn_on", '{"entity_id":"light.kitchen"}'],
                env=env,
                capture_output=True,
                text=True,
                check=True,
            )
            self.assertEqual(json.loads(res.stdout)[0]["entity_id"], "light.kitchen")

            # template
            res = subprocess.run(
                [str(ha_api), "template", '{{ states("sensor.temp") }}'],
                env=env,
                capture_output=True,
                text=True,
                check=True,
            )
            self.assertEqual(res.stdout.strip(), "22.5")

            # check
            res = subprocess.run([str(ha_api), "check"], env=env, capture_output=True, text=True, check=True)
            self.assertEqual(json.loads(res.stdout)["result"], "valid")

            # reload automations, scripts, scenes, groups, themes, helpers, templates, lovelace, all & invalid target
            curl_log = bin_dir / "curl_urls.log"
            mock_curl_reload = bin_dir / "curl"
            mock_curl_reload.write_text(
                '#!/usr/bin/env bash\n'
                'LAST="${!#}"\n'
                f'echo "$LAST" >> "{curl_log}"\n'
                'case "$LAST" in\n'
                '  */states) echo \'[{"entity_id":"light.kitchen","state":"on","attributes":{"friendly_name":"Kitchen Light"}}]\' ;;\n'
                '  */config) echo \'{"version":"2026.11.2"}\' ;;\n'
                '  *) echo \'[]\' ;;\n'
                'esac\n',
                encoding="utf-8",
            )
            mock_curl_reload.chmod(mock_curl_reload.stat().st_mode | stat.S_IEXEC)
            for target in ("automations", "scripts", "scenes", "groups", "themes", "helpers", "templates", "lovelace", "all"):
                res = subprocess.run([str(ha_api), "reload", target], env=env, capture_output=True, text=True, check=True)
                self.assertTrue(res.stdout.strip())
            logged_urls = curl_log.read_text(encoding="utf-8")
            self.assertIn("/services/template/reload", logged_urls)
            self.assertIn("/services/lovelace/reload_resources", logged_urls)
            self.assertIn("/services/input_datetime/reload", logged_urls)
            self.assertIn("/services/input_button/reload", logged_urls)
            self.assertIn("/services/counter/reload", logged_urls)
            self.assertIn("/services/schedule/reload", logged_urls)

            # version reads .HA_VERSION and `ha core info` latest
            ha_conf = bin_dir / "ha_conf"
            ha_conf.mkdir()
            (ha_conf / ".HA_VERSION").write_text("2026.11.1\n", encoding="utf-8")
            mock_ha_ver = bin_dir / "ha"
            mock_ha_ver.write_text(
                '#!/usr/bin/env bash\n'
                'if [ "$1" = "core" ] && [ "$2" = "info" ]; then\n'
                '  printf "version: 2026.11.1\\nversion_latest: 2026.12.0\\n"\n'
                '  exit 0\n'
                'fi\n'
                'exit 1\n',
                encoding="utf-8",
            )
            mock_ha_ver.chmod(mock_ha_ver.stat().st_mode | stat.S_IEXEC)
            env_ver = env.copy()
            env_ver["HA_CONFIG_DIR"] = str(ha_conf)
            res_ver = subprocess.run([str(ha_api), "version"], env=env_ver, capture_output=True, text=True, check=True)
            self.assertIn("installed=2026.11.1", res_ver.stdout)
            self.assertIn("latest=2026.12.0", res_ver.stdout)

            # states --compact avoids eval on special characters
            env_safe = env.copy()
            env_safe["HA_CACHE_FILE"] = str(bin_dir / "safe_cache.tsv")
            pathlib.Path(env_safe["HA_CACHE_FILE"]).write_text("light.kitchen\ton\tKitchen\n", encoding="utf-8")
            res_safe = subprocess.run(
                [str(ha_api), "states", "--compact", "$(echo PWNED)"],
                env=env_safe,
                capture_output=True,
                text=True,
                check=True,
            )
            self.assertNotIn("PWNED", res_safe.stdout)

            # Restore standard mock curl for remaining assertions
            mock_curl.write_text(
                '#!/usr/bin/env bash\n'
                'LAST="${!#}"\n'
                'case "$LAST" in\n'
                '  */states/light.kitchen)\n'
                '    echo \'{"entity_id":"light.kitchen","state":"on","attributes":{"friendly_name":"Kitchen Light"}}\'\n'
                '    ;;\n'
                '  */states)\n'
                '    echo \'[{"entity_id":"light.kitchen","state":"on","attributes":{"friendly_name":"Kitchen Light"}},{"entity_id":"sensor.temp","state":"22.5","attributes":{"friendly_name":"Temperature"}}]\'\n'
                '    ;;\n'
                '  */services/light/turn_on|*/services/light/toggle)\n'
                '    echo \'[{"entity_id":"light.kitchen","state":"on"}]\'\n'
                '    ;;\n'
                '  */services/automation/reload)\n'
                '    echo \'[]\'\n'
                '    ;;\n'
                '  */services)\n'
                '    echo \'[{"domain":"light","services":{"turn_on":{},"turn_off":{}}}]\'\n'
                '    ;;\n'
                '  */template)\n'
                '    echo "22.5"\n'
                '    ;;\n'
                '  */config/core/check_config)\n'
                '    echo \'{"result":"valid","errors":null}\'\n'
                '    ;;\n'
                '  */error_log)\n'
                '    echo "2026-11-12 ERROR [homeassistant.components] Sample error"\n'
                '    ;;\n'
                '  *)\n'
                '    echo \'{}\'\n'
                '    ;;\n'
                'esac\n',
                encoding="utf-8",
            )
            mock_curl.chmod(mock_curl.stat().st_mode | stat.S_IEXEC)

            # toggle & quick-call
            res_toggle = subprocess.run([str(ha_api), "toggle", "light.kitchen"], env=env, capture_output=True, text=True, check=True)
            self.assertTrue(res_toggle.stdout.strip())

            res_quick = subprocess.run([str(ha_api), "quick-call", "light.turn_on", "light.kitchen"], env=env, capture_output=True, text=True, check=True)
            self.assertTrue(res_quick.stdout.strip())

            # states --compact
            res_compact = subprocess.run([str(ha_api), "states", "--compact", "light"], env=env, capture_output=True, text=True, check=True)
            self.assertIn("light.kitchen", res_compact.stdout)

            # logs --tail and --level
            res_logs = subprocess.run([str(ha_api), "logs", "--tail", "5", "--level", "error"], env=env, capture_output=True, text=True, check=True)
            self.assertEqual(res_logs.returncode, 0)

            res_bad = subprocess.run([str(ha_api), "reload", "invalid_target"], env=env, capture_output=True, text=True, check=False)
            self.assertNotEqual(res_bad.returncode, 0)

            # raw endpoint & help
            res = subprocess.run([str(ha_api), "raw", "GET", "/config"], env=env, capture_output=True, text=True, check=True)
            self.assertEqual(json.loads(res.stdout), {})

            res_help = subprocess.run([str(ha_api), "--help"], env=env, capture_output=True, text=True, check=True)
            self.assertIn("Usage: ha-api", res_help.stdout)

            # error-log
            res = subprocess.run([str(ha_api), "error-log"], env=env, capture_output=True, text=True, check=True)
            self.assertIn("ERROR", res.stdout)

            # logs falls back to `ha core logs` journal when /error_log is empty (HAOS 2026.12+)
            mock_curl_empty_log = bin_dir / "curl"
            mock_curl_empty_log.write_text(
                '#!/usr/bin/env bash\n'
                'LAST="${!#}"\n'
                'case "$LAST" in\n'
                '  */error_log) echo "" ;;\n'
                '  */services/homeassistant/reload_config_entry)\n'
                '    if echo "$*" | grep -q "entry-fail"; then\n'
                '      printf \'{"message":"boom"}\\n500\'\n'
                '    else\n'
                '      printf \'[]\\n200\'\n'
                '    fi\n'
                '    ;;\n'
                '  */services/light/turn_on) echo "curl: HTTP 500" >&2; exit 22 ;;\n'
                '  *) echo \'{}\' ;;\n'
                'esac\n',
                encoding="utf-8",
            )
            mock_curl_empty_log.chmod(mock_curl_empty_log.stat().st_mode | stat.S_IEXEC)

            mock_ha = bin_dir / "ha"
            mock_ha.write_text(
                '#!/usr/bin/env bash\n'
                'if [ "$1" = "core" ] && [ "$2" = "logs" ]; then\n'
                '  echo "2026-12-25 ERROR [lutron] [Errno 101] Network unreachable"\n'
                '  exit 0\n'
                'fi\n'
                'exit 1\n',
                encoding="utf-8",
            )
            mock_ha.chmod(mock_ha.stat().st_mode | stat.S_IEXEC)

            res_jlog = subprocess.run(
                [str(ha_api), "logs", "--tail", "10", "--level", "error"],
                env=env,
                capture_output=True,
                text=True,
                check=True,
            )
            self.assertIn("[lutron]", res_jlog.stdout)

            # pipefail catches curl failures behind `| jq`
            res_call_fail = subprocess.run(
                [str(ha_api), "call", "light.turn_on", '{"entity_id":"light.kitchen"}'],
                env=env,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertNotEqual(res_call_fail.returncode, 0)

            # reload-entry checks HTTP status code directly
            res_re_ok = subprocess.run(
                [str(ha_api), "reload-entry", "entry-ok"],
                env=env,
                capture_output=True,
                text=True,
                check=True,
            )
            self.assertIn("HTTP 200", res_re_ok.stdout)

            res_re_fail = subprocess.run(
                [str(ha_api), "reload-entry", "entry-fail"],
                env=env,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertNotEqual(res_re_fail.returncode, 0)
            self.assertIn("HTTP 500", res_re_fail.stdout)

    def test_ha_health_report_script_with_mock_ha_api(self):
        report_script = ADDON_DIR / "harness/skills/ha-diagnostics/scripts/ha_health_report.sh"
        with tempfile.TemporaryDirectory() as tmpdir:
            bin_dir = pathlib.Path(tmpdir)
            mock_ha_api = bin_dir / "ha-api"
            mock_ha_api.write_text(
                '#!/usr/bin/env bash\n'
                'case "$1" in\n'
                '  check) echo \'{"result":"valid"}\' ;;\n'
                '  entities) printf "light.kitchen\\nsensor.broken\\nsensor.mystery\\n" ;;\n'
                '  states) printf "light.kitchen  on  Kitchen\\nsensor.broken  unavailable  Broken\\nsensor.mystery  unknown  Mystery\\n" ;;\n'
                '  error-log) echo "2026-11-12 ERROR [homeassistant] Test error line" ;;\n'
                'esac\n',
                encoding="utf-8",
            )
            mock_ha_api.chmod(mock_ha_api.stat().st_mode | stat.S_IEXEC)

            env = os.environ.copy()
            env["PATH"] = f"{bin_dir}:{env.get('PATH', '')}"

            res = subprocess.run(
                [str(report_script)],
                env=env,
                capture_output=True,
                text=True,
                check=True,
            )
            self.assertIn("Total Entities:       3", res.stdout)
            self.assertIn("Unavailable Entities: 1", res.stdout)
            self.assertIn("Unknown Entities:     1", res.stdout)
            self.assertIn("Test error line", res.stdout)

    def test_agy_login_url_reassembles_hard_wrapped_and_bordered_oauth_url(self):
        agy_login_url = ADDON_DIR / "rootfs/usr/local/bin/agy-login-url"
        oauth_url = (
            "https://accounts.google.com/o/oauth2/auth?access_type=offline"
            "&client_id=1071006060591-tmhssin2h21lcre235vtolojh4g403ep.apps.googleusercontent.com"
            "&code_challenge=2G9239uYWzCIiDcRbvOJ9Vc5Zlk_9wxrvGU2j7s3MmA"
            "&code_challenge_method=S256&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback"
            "&response_type=code&state=Y-7u894R2Ov8_vpvBud0jw"
        )

        # Simulate Ink TUI hard-wrapping the URL across 4 bordered lines followed by prompt text
        chunks = [oauth_url[i : i + 75] for i in range(0, len(oauth_url), 75)]
        pane_lines = [
            "╭───────────────────────────────────────────────────────────────────────────────╮",
            "│ Please visit the following URL to authorize Antigravity:                      │",
            "│                                                                               │",
            *[f"│ {chunk:<77} │" for chunk in chunks],
            "│                                                                               │",
            "│ Enter the authorization code:                                                 │",
            "╰───────────────────────────────────────────────────────────────────────────────╯",
        ]

        with tempfile.TemporaryDirectory() as tmpdir:
            tmp_path = pathlib.Path(tmpdir)
            pane_file = tmp_path / "pane.txt"
            out_file = tmp_path / "agy-login-url.txt"
            pane_file.write_text("\n".join(pane_lines) + "\n", encoding="utf-8")

            env = os.environ.copy()
            env["AGY_PANE_CAPTURE_FILE"] = str(pane_file)

            # 1. --print-only mode
            res_print = subprocess.run(
                [str(agy_login_url), "--print-only"],
                env=env,
                capture_output=True,
                text=True,
                check=True,
            )
            self.assertEqual(res_print.stdout.strip(), oauth_url)

            # 2. Default file-save mode
            res_save = subprocess.run(
                [str(agy_login_url), str(out_file)],
                env=env,
                capture_output=True,
                text=True,
                check=True,
            )
            self.assertEqual(out_file.read_text(encoding="utf-8").strip(), oauth_url)
            self.assertIn("Login URL saved to:", res_save.stdout)

    def test_login_url_watcher_posts_and_dismisses_ha_notification(self):
        watcher = ADDON_DIR / "rootfs/usr/local/bin/login-url-watcher"
        agy_login_url = ADDON_DIR / "rootfs/usr/local/bin/agy-login-url"
        oauth_url = (
            "https://accounts.google.com/o/oauth2/auth?access_type=offline"
            "&client_id=1071006060591-tmhssin2h21lcre235vtolojh4g403ep.apps.googleusercontent.com"
            "&code_challenge=2G9239uYWzCIiDcRbvOJ9Vc5Zlk_9wxrvGU2j7s3MmA"
            "&code_challenge_method=S256&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback"
            "&response_type=code&state=Y-7u894R2Ov8_vpvBud0jw"
        )

        with tempfile.TemporaryDirectory() as tmpdir:
            tmp_path = pathlib.Path(tmpdir)
            pane_file = tmp_path / "pane.txt"
            curl_log = tmp_path / "curl_calls.jsonl"
            mock_curl = tmp_path / "curl"

            mock_curl.write_text(
                '#!/usr/bin/env bash\n'
                'URL="${!#}"\n'
                'PAYLOAD=""\n'
                'for ((i=1; i<=$#; i++)); do\n'
                '  if [ "${!i}" = "-d" ]; then\n'
                '    next=$((i+1))\n'
                '    PAYLOAD="${!next}"\n'
                '  fi\n'
                'done\n'
                f'printf "%s\\t%s\\n" "$URL" "$PAYLOAD" >> "{curl_log}"\n',
                encoding="utf-8",
            )
            mock_curl.chmod(mock_curl.stat().st_mode | stat.S_IEXEC)

            chunks = [oauth_url[i : i + 70] for i in range(0, len(oauth_url), 70)]
            pane_file.write_text("\n".join(chunks) + "\n", encoding="utf-8")

            env = os.environ.copy()
            env["PATH"] = f"{tmp_path}:{env.get('PATH', '')}"
            env["SUPERVISOR_TOKEN"] = "test-supervisor-token"
            env["AGY_PANE_CAPTURE_FILE"] = str(pane_file)
            env["AGY_LOGIN_URL_BIN"] = str(agy_login_url)
            env["AGY_WATCHER_ONCE"] = "true"

            subprocess.run([str(watcher)], env=env, check=True)

            calls = curl_log.read_text(encoding="utf-8").strip().splitlines()
            # First call: startup stale notification dismiss; second call: create notification with full URL
            self.assertEqual(len(calls), 2)
            self.assertIn("/services/persistent_notification/dismiss", calls[0])
            self.assertIn("/services/persistent_notification/create", calls[1])
            create_payload = json.loads(calls[1].split("\t", 1)[1])
            self.assertEqual(create_payload["notification_id"], "agy_login_url")
            self.assertEqual(create_payload["title"], "Antigravity login")
            self.assertIn(f"[Click here to authorize Antigravity]({oauth_url})", create_payload["message"])

    def test_prepare_ttyd_ui_decompresses_and_injects_helper(self):
        prepare_script = ADDON_DIR / "rootfs/usr/local/bin/prepare-ttyd-ui"
        helper_js = ADDON_DIR / "rootfs/usr/share/ttyd/agy-ttyd-helper.js"

        with tempfile.TemporaryDirectory() as tmpdir:
            tmp_path = pathlib.Path(tmpdir)
            out_html = tmp_path / "index.html"
            raw_gz_file = tmp_path / "ttyd-response.gz"

            html_bytes = (
                b'<!DOCTYPE html><html><head><title>ttyd</title></head>'
                b'<body><div id="terminal"></div></body></html>'
            )
            raw_gz_file.write_bytes(gzip.compress(html_bytes))

            env = os.environ.copy()
            env["TTYD_RAW_RESPONSE_FILE"] = str(raw_gz_file)
            env["TTYD_HELPER_JS"] = str(helper_js)
            env["TTYD_OUT_HTML"] = str(out_html)

            subprocess.run([str(prepare_script)], env=env, check=True)

            self.assertTrue(out_html.is_file())
            patched = out_html.read_text(encoding="utf-8")
            self.assertIn('<div id="terminal"></div>', patched)
            self.assertIn("scanBufferForWrappedUrls", patched)
            self.assertNotIn("agy-oauth-banner", patched)

    def test_user_prompt_router_hook(self):
        hook = ADDON_DIR / "harness/hooks/user_prompt_router.sh"

        with tempfile.TemporaryDirectory() as tmpdir:
            tmp_path = pathlib.Path(tmpdir)
            transcript_file = tmp_path / "transcript.jsonl"
            bin_dir = tmp_path / "bin"
            bin_dir.mkdir()

            mock_ha_api = bin_dir / "ha-api"
            mock_ha_api.write_text(
                '#!/usr/bin/env bash\n'
                'echo "MOCK_HA_API_CALLED: $@"\n',
                encoding="utf-8",
            )
            mock_ha_api.chmod(mock_ha_api.stat().st_mode | stat.S_IEXEC)

            env = os.environ.copy()
            env["PATH"] = f"{bin_dir}:{env.get('PATH', '')}"

            # 1. Complex prompt -> pass-through to LLM
            transcript_file.write_text(
                json.dumps({"type": "USER_INPUT", "content": "<USER_REQUEST>Design a complex blueprint for humidity</USER_REQUEST>"}) + "\n",
                encoding="utf-8",
            )
            input_payload = json.dumps({"transcriptPath": str(transcript_file)})
            res = subprocess.run([str(hook)], input=input_payload, env=env, capture_output=True, text=True, check=True)
            out = json.loads(res.stdout)
            self.assertEqual(out.get("terminationBehavior"), "")

            # 2. Simple toggle prompt -> short-circuit (0 LLM tokens)
            transcript_file.write_text(
                json.dumps({"type": "USER_INPUT", "content": "<USER_REQUEST>/toggle light.kitchen</USER_REQUEST>"}) + "\n",
                encoding="utf-8",
            )
            res = subprocess.run([str(hook)], input=input_payload, env=env, capture_output=True, text=True, check=True)
            out = json.loads(res.stdout)
            self.assertEqual(out.get("terminationBehavior"), "terminate")
            self.assertIn("light.kitchen", out["injectSteps"][0]["systemMessage"]["systemMessage"])
            self.assertIn("0 LLM tokens burned", out["injectSteps"][0]["systemMessage"]["systemMessage"])

            # 3. Simple reload prompt -> short-circuit
            transcript_file.write_text(
                json.dumps({"type": "USER_INPUT", "content": "<USER_REQUEST>/reload automations</USER_REQUEST>"}) + "\n",
                encoding="utf-8",
            )
            res = subprocess.run([str(hook)], input=input_payload, env=env, capture_output=True, text=True, check=True)
            out = json.loads(res.stdout)
            self.assertEqual(out.get("terminationBehavior"), "terminate")
            self.assertIn("automations", out["injectSteps"][0]["systemMessage"]["systemMessage"])

            # 4. invocationNum > 0 -> immediate pass-through (never runs ha-api on tool round-trips)
            followup_payload = json.dumps({"invocationNum": 1, "lastUserInput": "/toggle light.kitchen"})
            res = subprocess.run([str(hook)], input=followup_payload, env=env, capture_output=True, text=True, check=True)
            out = json.loads(res.stdout)
            self.assertEqual(out.get("terminationBehavior"), "")
            self.assertNotIn("injectSteps", out)

            # 5. lastUserInput fast path (no transcriptPath needed)
            direct_payload = json.dumps({"invocationNum": 0, "lastUserInput": "/toggle light.office"})
            res = subprocess.run([str(hook)], input=direct_payload, env=env, capture_output=True, text=True, check=True)
            out = json.loads(res.stdout)
            self.assertEqual(out.get("terminationBehavior"), "terminate")
            self.assertIn("light.office", out["injectSteps"][0]["systemMessage"]["systemMessage"])

            # 6. /health and /offline routes -> 0-token terminate
            skills_dir = tmp_path / "skills"
            diag_scripts = skills_dir / "ha-diagnostics" / "scripts"
            diag_scripts.mkdir(parents=True)
            for sname, msg in (
                ("ha_health_report.sh", "HEALTH_OK"),
                ("ha_offline_summary.sh", "OFFLINE_NONE"),
            ):
                sp = diag_scripts / sname
                sp.write_text(f"#!/usr/bin/env bash\necho '{msg}'\n", encoding="utf-8")
                sp.chmod(sp.stat().st_mode | stat.S_IEXEC)
            env_skills = env.copy()
            env_skills["HA_SKILLS_DIR"] = str(skills_dir)

            res = subprocess.run([str(hook)], input=json.dumps({"invocationNum": 0, "lastUserInput": "/health"}), env=env_skills, capture_output=True, text=True, check=True)
            out = json.loads(res.stdout)
            self.assertEqual(out.get("terminationBehavior"), "terminate")
            self.assertIn("HEALTH_OK", out["injectSteps"][0]["systemMessage"]["systemMessage"])

            res = subprocess.run([str(hook)], input=json.dumps({"invocationNum": 0, "lastUserInput": "/offline"}), env=env_skills, capture_output=True, text=True, check=True)
            out = json.loads(res.stdout)
            self.assertEqual(out.get("terminationBehavior"), "terminate")
            self.assertIn("OFFLINE_NONE", out["injectSteps"][0]["systemMessage"]["systemMessage"])

            # 7. /areas route -> 0-token terminate
            res = subprocess.run([str(hook)], input=json.dumps({"invocationNum": 0, "lastUserInput": "/areas"}), env=env_skills, capture_output=True, text=True, check=True)
            out = json.loads(res.stdout)
            self.assertEqual(out.get("terminationBehavior"), "terminate")
            self.assertIn("MOCK_HA_API_CALLED: areas", out["injectSteps"][0]["systemMessage"]["systemMessage"])

            # 8. /check clean -> terminate (0 tokens); findings -> inject_and_continue
            mock_ha_api.write_text(
                '#!/usr/bin/env bash\n'
                'if [ "$1" = "validate" ]; then\n'
                '  if [ "$2" = "bad" ]; then\n'
                '    echo \'{"yaml":{"summary":{"valid":false,"warnings":1,"upcoming":0}},"structure":{"issues":[{"type":"missing_include"}]}}\'\n'
                '  else\n'
                '    echo \'{"yaml":{"summary":{"valid":true,"warnings":0,"upcoming":0}},"structure":{"issues":[]}}\'\n'
                '  fi\n'
                'elif [ "$1" = "duplicates" ]; then\n'
                '  if [ "$2" = "dups" ]; then\n'
                '    echo \'{"status":"duplicates_found","summary":{"exact_duplicate_groups":1}}\'\n'
                '  else\n'
                '    echo \'{"status":"clean"}\'\n'
                '  fi\n'
                'fi\n',
                encoding="utf-8",
            )
            mock_ha_api.chmod(mock_ha_api.stat().st_mode | stat.S_IEXEC)

            res = subprocess.run([str(hook)], input=json.dumps({"invocationNum": 0, "lastUserInput": "/check"}), env=env_skills, capture_output=True, text=True, check=True)
            out = json.loads(res.stdout)
            self.assertEqual(out.get("terminationBehavior"), "terminate")
            self.assertIn("0 errors, 0 warnings", out["injectSteps"][0]["systemMessage"]["systemMessage"])

            res = subprocess.run([str(hook)], input=json.dumps({"invocationNum": 0, "lastUserInput": "/check bad"}), env=env_skills, capture_output=True, text=True, check=True)
            out = json.loads(res.stdout)
            self.assertEqual(out.get("terminationBehavior"), "")
            self.assertIn("missing_include", out["injectSteps"][0]["systemMessage"]["systemMessage"])

            # 9. /duplicates clean -> terminate; found -> inject_and_continue
            res = subprocess.run([str(hook)], input=json.dumps({"invocationNum": 0, "lastUserInput": "/duplicates"}), env=env_skills, capture_output=True, text=True, check=True)
            out = json.loads(res.stdout)
            self.assertEqual(out.get("terminationBehavior"), "terminate")
            self.assertIn("No duplicate or conflicting", out["injectSteps"][0]["systemMessage"]["systemMessage"])

            res = subprocess.run([str(hook)], input=json.dumps({"invocationNum": 0, "lastUserInput": "/duplicates dups"}), env=env_skills, capture_output=True, text=True, check=True)
            out = json.loads(res.stdout)
            self.assertEqual(out.get("terminationBehavior"), "")
            self.assertIn("duplicates_found", out["injectSteps"][0]["systemMessage"]["systemMessage"])

    def test_existing_skills_use_modern_ha_2026_syntax(self):
        auto_skill = (ADDON_DIR / "harness/skills/ha-automations/SKILL.md").read_text(encoding="utf-8")
        self.assertIn("sequence:", auto_skill)
        self.assertNotIn("          actions:\n            - action:", auto_skill)

        dash_skill = (ADDON_DIR / "harness/skills/ha-dashboards/SKILL.md").read_text(encoding="utf-8")
        self.assertIn("action: perform-action", dash_skill)
        self.assertIn("perform_action: light.toggle", dash_skill)
        self.assertNotIn("action: call-service", dash_skill)
        self.assertIn("type: heading", dash_skill)
        self.assertIn("do NOT overwrite `.storage/lovelace*`", dash_skill)

        notify_skill = (ADDON_DIR / "harness/skills/ha-notifications/SKILL.md").read_text(encoding="utf-8")
        self.assertNotIn("    platform: telegram", notify_skill)
        self.assertNotIn("- platform: telegram", notify_skill)
        self.assertIn("notify.send_message", notify_skill)

    def test_ttyd_run_and_tmux_configuration(self):
        ttyd_run = (ADDON_DIR / "rootfs/etc/services.d/ttyd/run").read_text(encoding="utf-8")
        setup_script = (ADDON_DIR / "rootfs/etc/cont-init.d/00-setup-antigravity.sh").read_text(encoding="utf-8")

        # Verify fontFamily has no nested single quotes that break Canvas ctx.font parsing
        self.assertIn(
            '-t fontFamily="Menlo, Monaco, Consolas, Liberation Mono, Courier New, monospace"',
            ttyd_run,
        )
        self.assertNotIn("'JetBrains Mono'", ttyd_run)
        self.assertIn("-t rendererType=canvas", ttyd_run)
        self.assertIn("SCROLLBACK_LINES=50000", ttyd_run)
        self.assertIn("SCROLLBACK_LINES=1000", ttyd_run)
        self.assertIn('-t "scrollback=${SCROLLBACK_LINES}"', ttyd_run)
        self.assertIn("-t disableLeaveAlert=true", ttyd_run)
        self.assertIn("-t disableResizeOverlay=true", ttyd_run)
        self.assertIn("--url-arg", ttyd_run)
        self.assertIn("--port 7682", ttyd_run)
        self.assertIn("--interface 127.0.0.1", ttyd_run)
        self.assertIn("--index /usr/share/ttyd/index.html", ttyd_run)
        self.assertIn("/usr/local/bin/login-url-watcher", ttyd_run)

        # Verify tmux auto-exiting scrollback, user-keys, adaptive status bar, and no BROWSER / xdg-open
        self.assertIn("set -g mouse on", setup_script)
        self.assertIn("set -g window-size latest", setup_script)
        self.assertIn("[Antigravity: #S]", setup_script)
        self.assertNotIn("set -g mouse off", setup_script)
        for expected_tmux_token in (
            'set -g default-terminal "tmux-256color"',
            "set -sg escape-time 10",
            "#{||:#{alternate_on},#{||:#{pane_in_mode},#{mouse_any_flag}}}",
            "copy-mode -e",
            "WheelUpPane",
            "WheelDownPane",
            "MouseDragEnd1Pane",
            "copy-pipe-and-cancel",
            "user-keys[0]",
            "user-keys[1]",
            "user-keys[2]",
            "user-keys[3]",
            "User3",
            "refresh-client",
            "client_width",
            "pane_in_mode",
        ):
            self.assertIn(expected_tmux_token, setup_script)
        self.assertNotIn("BROWSER", setup_script)
        self.assertNotIn("xdg-open", setup_script)
        self.assertFalse((ADDON_DIR / "rootfs/usr/local/bin/xdg-open").exists())

        # Render the /root/.tmux.conf heredoc via bash to confirm escapes and formats survive intact
        start_marker = "cat <<EOF > /root/.tmux.conf\n"
        start_idx = setup_script.index(start_marker) + len(start_marker)
        end_idx = setup_script.index("\nEOF", start_idx)
        tmux_heredoc = setup_script[start_idx:end_idx]

        rendered = subprocess.run(
            ["bash", "-c", f'WORK_DIR_VAL="/homeassistant"\ncat <<EOF\n{tmux_heredoc}\nEOF'],
            capture_output=True,
            text=True,
            check=True,
        ).stdout
        self.assertIn("set -g mouse on", rendered)
        self.assertIn('set -g default-terminal "tmux-256color"', rendered)
        self.assertIn("set -sg escape-time 10", rendered)
        self.assertIn(
            'bind -n WheelUpPane if-shell -F -t = "#{||:#{alternate_on},#{||:#{pane_in_mode},#{mouse_any_flag}}}" "send-keys -M" "select-pane -t =; copy-mode -e; send-keys -M"',
            rendered,
        )
        self.assertIn(r"bind -T copy-mode WheelUpPane select-pane \; send-keys -X -N 3 scroll-up", rendered)
        self.assertIn(r'set -s user-keys[0] "\e[998~"', rendered)
        self.assertIn(r'set -s user-keys[1] "\e[997~"', rendered)
        self.assertIn(r'set -s user-keys[2] "\e[999~"', rendered)
        self.assertIn(r'set -s user-keys[3] "\e[996~"', rendered)
        self.assertIn(r"bind -T copy-mode User3 send-keys -X cancel \; refresh-client", rendered)
        self.assertIn(r"set -ag terminal-overrides ',*:Ms=\E]52;%p1%s;%p2%s\007'", rendered)
        self.assertIn(
            'set -g status-left "#{?#{<:#{client_width},70}, [#{=14:session_name}] , [Antigravity: #S] }"',
            rendered,
        )
        self.assertIn("set -g window-size latest", rendered)
        self.assertIn(
            'set -g status-right "#{?pane_in_mode,#[bg=#f0883e fg=#0f1419 bold] SCROLL #[default] ,}#{?#{<:#{client_width},70},%H:%M ,/homeassistant | %H:%M }"',
            rendered,
        )

    def test_agy_select_model_picks_cheapest_and_heals_retired_models(self):
        selector = ADDON_DIR / "rootfs/usr/local/bin/agy-select-model"

        with tempfile.TemporaryDirectory() as tmpdir:
            tmp_path = pathlib.Path(tmpdir)
            models_file = tmp_path / "models.txt"
            settings_file = tmp_path / "settings.json"

            # 1. Real `agy models` tab-separated output (with spinner line):
            #    picks Gemini Helium (Low), writes exact display label, removes stale "effort" key
            models_file.write_text(
                "\x1b[2K\r⠋ Fetching available models...\rFetching available models...\n"
                "gemini-4-neon-high\tGemini Neon (High)\n"
                "gemini-4-neon-low\tGemini Neon (Low)\n"
                "gemini-4-carbon-high\tGemini Carbon (High)\n"
                "gemini-helium-high\tGemini Helium (High)\n"
                "gemini-helium-xhigh\tGemini Helium (XHigh)\n"
                "gemini-helium-medium\tGemini Helium (Medium)\n"
                "gemini-helium-low\tGemini Helium (Low)\n"
                "gemini-4-hydrogen-high\tGemini Hydrogen (High)\n"
                "gemini-4-hydrogen-low\tGemini Hydrogen (Low)\n"
                "gemini-pro-orchestrator-neon\tOrchestrator (Neon)\n"
                "claude-opus-5-5-low\tClaude Opus 5.5 (Low)\n",
                encoding="utf-8",
            )
            settings_file.write_text(
                json.dumps({"colorScheme": "dark", "model": "gemini-4-hydrogen-high", "effort": "low"}),
                encoding="utf-8",
            )

            env = os.environ.copy()
            env["AGY_MODELS_FILE"] = str(models_file)
            env["AGY_SETTINGS_FILE"] = str(settings_file)
            env["AGY_DEFAULT_MODEL"] = "cheapest"
            env["AGY_DEFAULT_EFFORT"] = "low"

            res = subprocess.run(
                [str(selector), "--sync-settings", "--print-fields"],
                env=env,
                capture_output=True,
                text=True,
                check=True,
            )
            self.assertEqual(res.stdout.strip(), "gemini-helium-low\tGemini Helium (Low)\tlow")
            saved = json.loads(settings_file.read_text(encoding="utf-8"))
            self.assertEqual(saved["model"], "Gemini Helium (Low)")
            self.assertNotIn("effort", saved)
            self.assertEqual(saved["colorScheme"], "dark")

            # 2. When NO `low` variant exists, AGY_DEFAULT_EFFORT=low falls back to `medium`, never `high`
            models_file.write_text(
                "gemini-helium-high\tGemini Helium (High)\n"
                "gemini-helium-medium\tGemini Helium (Medium)\n"
                "gemini-4-hydrogen-high\tGemini Hydrogen (High)\n"
                "gemini-4-hydrogen-medium\tGemini Hydrogen (Medium)\n",
                encoding="utf-8",
            )
            res = subprocess.run(
                [str(selector), "--sync-settings", "--print-fields"],
                env=env,
                capture_output=True,
                text=True,
                check=True,
            )
            self.assertEqual(res.stdout.strip(), "gemini-helium-medium\tGemini Helium (Medium)\tmedium")
            self.assertEqual(
                json.loads(settings_file.read_text(encoding="utf-8"))["model"],
                "Gemini Helium (Medium)",
            )

            # 3. Explicit base family name (`gemini-helium`) pairs with AGY_DEFAULT_EFFORT=medium
            models_file.write_text(
                "gemini-helium-high\tGemini Helium (High)\n"
                "gemini-helium-medium\tGemini Helium (Medium)\n"
                "gemini-helium-low\tGemini Helium (Low)\n",
                encoding="utf-8",
            )
            env_base = env.copy()
            env_base["AGY_DEFAULT_MODEL"] = "gemini-helium"
            env_base["AGY_DEFAULT_EFFORT"] = "medium"
            res = subprocess.run(
                [str(selector), "--sync-settings", "--print-fields"],
                env=env_base,
                capture_output=True,
                text=True,
                check=True,
            )
            self.assertEqual(res.stdout.strip(), "gemini-helium-medium\tGemini Helium (Medium)\tmedium")
            self.assertEqual(
                json.loads(settings_file.read_text(encoding="utf-8"))["model"],
                "Gemini Helium (Medium)",
            )

            # 4. Prose-description table picks Hydrogen over Neon, Carbon, Orchestrator, and deprecated Flash
            models_file.write_text(
                "Available models:\n"
                "  Gemini 4 Carbon (High)      flagship reasoning\n"
                "  Gemini 4 Neon (High)        default mid tier (default)\n"
                "  Orchestrator (Neon)         planner + executor\n"
                "  Gemini 4 Hydrogen           fast everyday model\n"
                "  Gemini 2.5 Flash Lite       (deprecated)\n",
                encoding="utf-8",
            )
            res = subprocess.run(
                [str(selector), "--sync-settings", "--print-model"],
                env=env,
                capture_output=True,
                text=True,
                check=True,
            )
            self.assertEqual(res.stdout.strip(), "Gemini 4 Hydrogen")
            self.assertEqual(
                json.loads(settings_file.read_text(encoding="utf-8"))["model"],
                "Gemini 4 Hydrogen",
            )

            # 5. Prefers lite tier over Helium/Hydrogen when available (JSON format) & saves display label
            models_file.write_text(
                json.dumps(
                    [
                        {"id": "gemini-4-neon", "name": "Gemini 4 Neon"},
                        {"id": "gemini-helium-low", "name": "Gemini Helium (Low)"},
                        {"id": "gemini-4-flash-lite", "name": "Gemini 4 Flash Lite"},
                    ]
                ),
                encoding="utf-8",
            )
            res = subprocess.run(
                [str(selector), "--sync-settings", "--print-model"],
                env=env,
                capture_output=True,
                text=True,
                check=True,
            )
            self.assertEqual(res.stdout.strip(), "gemini-4-flash-lite")
            self.assertEqual(
                json.loads(settings_file.read_text(encoding="utf-8"))["model"],
                "Gemini 4 Flash Lite",
            )

            # 6. Heals retired explicit pinned model back to cheapest available model
            env_retired = env.copy()
            env_retired["AGY_DEFAULT_MODEL"] = "gemini-2.0-flash-retired"
            res = subprocess.run(
                [str(selector), "--sync-settings", "--print-model"],
                env=env_retired,
                capture_output=True,
                text=True,
                check=True,
            )
            self.assertEqual(res.stdout.strip(), "gemini-4-flash-lite")
            self.assertEqual(
                json.loads(settings_file.read_text(encoding="utf-8"))["model"],
                "Gemini 4 Flash Lite",
            )

            # 7. Keeps existing model unchanged when agy models returns empty (unauthenticated), strips legacy effort
            models_file.write_text("", encoding="utf-8")
            settings_file.write_text(json.dumps({"colorScheme": "dark", "effort": "high"}), encoding="utf-8")
            res = subprocess.run(
                [str(selector), "--sync-settings", "--print-model"],
                env=env,
                capture_output=True,
                text=True,
                check=True,
            )
            self.assertEqual(res.stdout.strip(), "")
            saved = json.loads(settings_file.read_text(encoding="utf-8"))
            self.assertNotIn("model", saved)
            self.assertNotIn("effort", saved)
            self.assertEqual(saved["colorScheme"], "dark")

            # 8. Respects AGY_DEFAULT_MODEL=default without overwriting settings.json["model"]
            models_file.write_text("gemini-helium-low\tGemini Helium (Low)\n", encoding="utf-8")
            settings_file.write_text(json.dumps({"model": "Gemini Neon (High)"}), encoding="utf-8")
            env_default = env.copy()
            env_default["AGY_DEFAULT_MODEL"] = "default"
            env_default["AGY_DEFAULT_EFFORT"] = "default"
            res = subprocess.run(
                [str(selector), "--sync-settings", "--print-model"],
                env=env_default,
                capture_output=True,
                text=True,
                check=True,
            )
            self.assertEqual(res.stdout.strip(), "")
            saved = json.loads(settings_file.read_text(encoding="utf-8"))
            self.assertEqual(saved["model"], "Gemini Neon (High)")

            # 9. Unclassified future Gemini model ranks ahead of known mid/frontier tiers (neon/carbon/opus)
            models_file.write_text(
                "gemini-4-neon-low\tGemini Neon (Low)\n"
                "gemini-4-carbon-low\tGemini Carbon (Low)\n"
                "claude-opus-5-5-low\tClaude Opus 5.5 (Low)\n"
                "gemini-5-breeze-low\tGemini 5 Breeze (Low)\n"
                "gemini-5-breeze-legacy\tGemini 5 Breeze Legacy\n",
                encoding="utf-8",
            )
            res = subprocess.run(
                [str(selector), "--sync-settings", "--print-fields"],
                env=env,
                capture_output=True,
                text=True,
                check=True,
            )
            self.assertEqual(res.stdout.strip(), "gemini-5-breeze-low\tGemini 5 Breeze (Low)\tlow")
            self.assertEqual(
                json.loads(settings_file.read_text(encoding="utf-8"))["model"],
                "Gemini 5 Breeze (Low)",
            )

    def test_ha_offline_summary_groups_by_integration_without_leaking_secrets(self):
        script = ADDON_DIR / "harness/skills/ha-diagnostics/scripts/ha_offline_summary.sh"
        with tempfile.TemporaryDirectory() as tmpdir:
            tmp_path = pathlib.Path(tmpdir)
            storage_dir = tmp_path / ".storage"
            storage_dir.mkdir(parents=True)
            cache_file = tmp_path / "ha_entity_cache.tsv"

            (storage_dir / "core.config_entries").write_text(
                json.dumps(
                    {
                        "data": {
                            "entries": [
                                {
                                    "entry_id": "ce-lutron",
                                    "domain": "lutron_caseta",
                                    "title": "Smart Bridge",
                                    "data": {"token": "SUPER_SECRET_TOKEN_XYZ", "password": "MY_SECRET_PASSWORD"},
                                },
                                {
                                    "entry_id": "ce-tplink",
                                    "domain": "tplink",
                                    "title": "Kasa Plugs",
                                    "data": {"api_key": "DO_NOT_LEAK_KEY_123"},
                                },
                            ]
                        }
                    }
                ),
                encoding="utf-8",
            )
            (storage_dir / "core.entity_registry").write_text(
                json.dumps(
                    {
                        "data": {
                            "entities": [
                                {"entity_id": "light.hall", "config_entry_id": "ce-lutron", "platform": "lutron_caseta"},
                                {"entity_id": "light.porch", "config_entry_id": "ce-lutron", "platform": "lutron_caseta"},
                                {"entity_id": "switch.lamp", "config_entry_id": "ce-tplink", "platform": "tplink"},
                                {"entity_id": "switch.tv", "config_entry_id": "ce-tplink", "platform": "tplink"},
                            ]
                        }
                    }
                ),
                encoding="utf-8",
            )
            cache_file.write_text(
                "light.hall\tunavailable\tHall\n"
                "light.porch\tunavailable\tPorch\n"
                "switch.lamp\tunknown\tLamp\n"
                "switch.tv\ton\tTV\n",
                encoding="utf-8",
            )

            env = os.environ.copy()
            env["HA_CONFIG_DIR"] = str(tmp_path)
            env["HA_CACHE_FILE"] = str(cache_file)
            env["HA_SKIP_CACHE_REFRESH"] = "1"

            res = subprocess.run([str(script)], env=env, capture_output=True, text=True, check=True)
            lines = res.stdout.strip().splitlines()
            self.assertEqual(len(lines), 2)
            self.assertIn("2 unavail |  0 unk |   0 ok :: lutron_caseta | Smart Bridge (ce-lutron)", lines[0])
            self.assertIn("0 unavail |  1 unk |   1 ok :: tplink | Kasa Plugs (ce-tplink)", lines[1])
            combined = res.stdout + res.stderr
            self.assertNotIn("SUPER_SECRET_TOKEN_XYZ", combined)
            self.assertNotIn("MY_SECRET_PASSWORD", combined)
            self.assertNotIn("DO_NOT_LEAK_KEY_123", combined)

    def test_agy_entrypoint_multi_session_routing(self):
        entrypoint = ADDON_DIR / "rootfs/usr/local/bin/agy-entrypoint"
        with tempfile.TemporaryDirectory() as tmpdir:
            tmp_path = pathlib.Path(tmpdir)
            mock_tmux = tmp_path / "tmux"
            sessions_file = tmp_path / "sessions.txt"
            log_file = tmp_path / "tmux_invocations.txt"

            mock_tmux.write_text(
                '#!/usr/bin/env bash\n'
                f'SESSIONS_FILE="{sessions_file}"\n'
                f'LOG_FILE="{log_file}"\n'
                'case "$1" in\n'
                '  has-session)\n'
                '    TARGET="$3"\n'
                '    if [[ "${TARGET}" != =* ]]; then\n'
                '      echo "expected exact target (=name), got ${TARGET}" >&2\n'
                '      exit 2\n'
                '    fi\n'
                '    grep -Fxq "${TARGET#=}" "${SESSIONS_FILE}" 2>/dev/null\n'
                '    exit $?\n'
                '    ;;\n'
                '  list-sessions)\n'
                '    if [ -s "${SESSIONS_FILE}" ]; then\n'
                '      cat "${SESSIONS_FILE}"\n'
                '      exit 0\n'
                '    fi\n'
                '    exit 1\n'
                '    ;;\n'
                '  new-session)\n'
                '    echo "$*" >> "${LOG_FILE}"\n'
                '    exit 0\n'
                '    ;;\n'
                'esac\n',
                encoding="utf-8",
            )
            mock_tmux.chmod(mock_tmux.stat().st_mode | stat.S_IEXEC)

            base_env = {k: v for k, v in os.environ.items() if k != "TMUX"}
            base_env["AGY_PROFILE_FILE"] = str(tmp_path / "nonexistent-profile.sh")
            base_env["AGY_USE_TMUX"] = "true"
            base_env["AGY_WORK_DIR"] = str(tmp_path)
            base_env["AGY_TMUX_BIN"] = str(mock_tmux)
            base_env["AGY_ENTRYPOINT_BIN"] = str(entrypoint)

            # 1. Explicit valid session name -> attaches/creates that session
            subprocess.run([str(entrypoint), "session-2"], env=base_env, check=True)

            # 2. Invalid/flag-like arg ("--inner" or injection) -> safely falls back to antigravity
            subprocess.run([str(entrypoint), "--inner"], env=base_env, check=True)
            subprocess.run([str(entrypoint), "bad;rm -rf /"], env=base_env, check=True)

            # 3. No arg when antigravity does not exist, but dashboards exists -> attaches dashboards
            sessions_file.write_text("dashboards\n", encoding="utf-8")
            subprocess.run([str(entrypoint)], env=base_env, check=True)

            # 4. No arg when antigravity AND dashboards exist -> prefers antigravity
            sessions_file.write_text("dashboards\nantigravity\n", encoding="utf-8")
            subprocess.run([str(entrypoint)], env=base_env, check=True)

            # 5. Exact '=' match: only antigravity-2 exists, so default falls back to antigravity-2
            sessions_file.write_text("antigravity-2\n", encoding="utf-8")
            subprocess.run([str(entrypoint)], env=base_env, check=True)

            # 6. AGY_MAX_SESSIONS cap: blocks spawning a new session, falls back to existing session
            cap_env = base_env.copy()
            cap_env["AGY_MAX_SESSIONS"] = "2"
            sessions_file.write_text("antigravity\nsession-2\n", encoding="utf-8")
            subprocess.run([str(entrypoint), "session-3"], env=cap_env, check=True)
            # Re-attaching an existing session still succeeds at the cap
            subprocess.run([str(entrypoint), "session-2"], env=cap_env, check=True)

            lines = log_file.read_text(encoding="utf-8").strip().splitlines()
            self.assertEqual(len(lines), 8)
            self.assertIn("-s session-2", lines[0])
            self.assertIn("-s antigravity", lines[1])
            self.assertIn("-s antigravity", lines[2])
            self.assertIn("-s dashboards", lines[3])
            self.assertIn("-s antigravity", lines[4])
            self.assertIn("-s antigravity-2", lines[5])
            self.assertIn("-s antigravity", lines[6])
            self.assertIn("-s session-2", lines[7])

            # 7. Inside a spawned named session, agy-entrypoint invokes agy-select-model and launches agy with model/effort
            mock_agy = tmp_path / "agy"
            agy_log = tmp_path / "agy_args.txt"
            mock_agy.write_text(
                '#!/usr/bin/env bash\n'
                f'if [ "$1" = "models" ]; then\n'
                '  echo "Gemini 4 Hydrogen"\n'
                '  echo "Gemini 4 Neon"\n'
                '  exit 0\n'
                'fi\n'
                f'echo "$*" > "{agy_log}"\n'
                'exit 0\n',
                encoding="utf-8",
            )
            mock_agy.chmod(mock_agy.stat().st_mode | stat.S_IEXEC)

            # Use a tiny wrapper tmux for display-message
            mock_tmux_inner = tmp_path / "tmux_inner"
            mock_tmux_inner.write_text(
                '#!/usr/bin/env bash\n'
                'if [ "$1" = "display-message" ]; then echo "session-2"; fi\n'
                'exit 0\n',
                encoding="utf-8",
            )
            mock_tmux_inner.chmod(mock_tmux_inner.stat().st_mode | stat.S_IEXEC)

            # 7a. Effort-suffixed model (low available): omits conflicting --effort flag
            (tmp_path / "models.txt").write_text(
                "gemini-helium-low\tGemini Helium (Low)\n"
                "gemini-helium-medium\tGemini Helium (Medium)\n"
                "gemini-helium-high\tGemini Helium (High)\n"
                "gemini-4-neon-high\tGemini Neon (High)\n",
                encoding="utf-8",
            )
            # Avoid exec /bin/bash -l hanging: replace tail in copy of entrypoint
            ep_copy = tmp_path / "agy-entrypoint-copy"
            ep_text = entrypoint.read_text(encoding="utf-8").replace("exec /bin/bash -l", "exit 0")
            ep_copy.write_text(ep_text, encoding="utf-8")
            ep_copy.chmod(ep_copy.stat().st_mode | stat.S_IEXEC)

            inner_env = os.environ.copy()
            inner_env.update(
                {
                    "TMUX": "mock-socket,1,0",
                    "AGY_TMUX_BIN": str(mock_tmux_inner),
                    "AGY_SELECT_MODEL_BIN": str(ADDON_DIR / "rootfs/usr/local/bin/agy-select-model"),
                    "AGY_AUTO_LAUNCH": "true",
                    "AGY_DEFAULT_MODE": "auto",
                    "AGY_DEFAULT_MODEL": "cheapest",
                    "AGY_DEFAULT_EFFORT": "low",
                    "AGY_SETTINGS_FILE": str(tmp_path / "settings.json"),
                    "AGY_MODELS_FILE": str(tmp_path / "models.txt"),
                    "AGY_PROFILE_FILE": str(tmp_path / "nonexistent-profile.sh"),
                    "AGY_WORK_DIR": str(tmp_path),
                    "PATH": f"{tmp_path}:{os.environ.get('PATH', '')}",
                }
            )
            res = subprocess.run([str(ep_copy)], env=inner_env, capture_output=True, text=True, check=True)
            self.assertIn("session-2", res.stdout)
            self.assertIn("Gemini Helium (Low)", res.stdout)
            agy_args = agy_log.read_text(encoding="utf-8").strip()
            self.assertEqual(agy_args, "--mode auto --model gemini-helium-low")

            # 7b. Medium-only fallback: passes --model gemini-helium-medium WITHOUT conflicting --effort
            (tmp_path / "models.txt").write_text(
                "gemini-helium-medium\tGemini Helium (Medium)\n"
                "gemini-helium-high\tGemini Helium (High)\n",
                encoding="utf-8",
            )
            res = subprocess.run([str(ep_copy)], env=inner_env, capture_output=True, text=True, check=True)
            self.assertIn("Gemini Helium (Medium)", res.stdout)
            self.assertEqual(agy_log.read_text(encoding="utf-8").strip(), "--mode auto --model gemini-helium-medium")

            # 7c. Un-suffixed model: still passes --effort low
            (tmp_path / "models.txt").write_text("Gemini 4 Hydrogen\nGemini 4 Neon\n", encoding="utf-8")
            res = subprocess.run([str(ep_copy)], env=inner_env, capture_output=True, text=True, check=True)
            self.assertIn("Gemini 4 Hydrogen", res.stdout)
            self.assertEqual(
                agy_log.read_text(encoding="utf-8").strip(),
                "--mode auto --model Gemini 4 Hydrogen --effort low",
            )

    def test_agy_login_url_scans_multiple_tmux_sessions(self):
        agy_login_url = ADDON_DIR / "rootfs/usr/local/bin/agy-login-url"
        oauth_url = (
            "https://accounts.google.com/o/oauth2/auth?access_type=offline"
            "&client_id=1071006060591-test.apps.googleusercontent.com"
            "&code_challenge=abc123&response_type=code&state=multi-session-state"
        )
        with tempfile.TemporaryDirectory() as tmpdir:
            tmp_path = pathlib.Path(tmpdir)
            mock_tmux = tmp_path / "tmux"
            mock_tmux.write_text(
                '#!/usr/bin/env bash\n'
                'case "$1" in\n'
                '  list-sessions)\n'
                '    printf "antigravity\\nsession-2\\n"\n'
                '    ;;\n'
                '  capture-pane)\n'
                '    TARGET=""\n'
                '    for ((i=1; i<=$#; i++)); do\n'
                '      if [ "${!i}" = "-t" ]; then\n'
                '        next=$((i+1))\n'
                '        TARGET="${!next}"\n'
                '      fi\n'
                '    done\n'
                '    if [ "$TARGET" = "=session-2" ]; then\n'
                f'      echo "Visit {oauth_url}"\n'
                '    else\n'
                '      echo "Ready in main session"\n'
                '    fi\n'
                '    ;;\n'
                'esac\n',
                encoding="utf-8",
            )
            mock_tmux.chmod(mock_tmux.stat().st_mode | stat.S_IEXEC)

            env = {k: v for k, v in os.environ.items() if k not in ("AGY_TMUX_SESSION", "AGY_PANE_CAPTURE_FILE")}
            env["AGY_TMUX_BIN"] = str(mock_tmux)

            res = subprocess.run(
                [str(agy_login_url), "--print-only"],
                env=env,
                capture_output=True,
                text=True,
                check=True,
            )
            self.assertEqual(res.stdout.strip(), oauth_url)

    def test_pre_edit_backup_hardening_traversal_auth_and_secrets(self):
        hook = ADDON_DIR / "harness/hooks/pre_edit_backup.sh"
        with tempfile.TemporaryDirectory() as tmpdir:
            tmp_path = pathlib.Path(tmpdir)
            backup_root = tmp_path / "backups"
            env = os.environ.copy()
            env["HA_AUTO_BACKUP"] = "true"
            env["HA_BACKUP_ROOT"] = str(backup_root)

            # 1. Traversal to secrets.yaml -> ask (and never backed up)
            traversal_secrets = str(tmp_path / "sub" / ".." / "secrets.yaml")
            res = subprocess.run(
                [str(hook)],
                input=json.dumps({"toolCall": {"args": {"Path": traversal_secrets}}}),
                env=env,
                capture_output=True,
                text=True,
                check=True,
            )
            self.assertEqual(json.loads(res.stdout)["decision"], "ask")

            # 2. .storage/auth -> force_ask
            res_auth = subprocess.run(
                [str(hook)],
                input=json.dumps({"toolCall": {"args": {"Path": "/config/.storage/auth"}}}),
                env=env,
                capture_output=True,
                text=True,
                check=True,
            )
            self.assertEqual(json.loads(res_auth.stdout)["decision"], "force_ask")

            # 3. options.json -> allow with zero backup created
            opts_file = tmp_path / "options.json"
            opts_file.write_text('{"gemini_api_key":"secret"}\n', encoding="utf-8")
            res_opts = subprocess.run(
                [str(hook)],
                input=json.dumps({"toolCall": {"args": {"Path": str(opts_file)}}}),
                env=env,
                capture_output=True,
                text=True,
                check=True,
            )
            self.assertEqual(json.loads(res_opts.stdout)["decision"], "allow")
            self.assertEqual(list(backup_root.glob("*/*.bak")), [])

    def test_session_start_uses_curl_config_instead_of_argv_token(self):
        hook = ADDON_DIR / "harness/hooks/session_start.sh"
        with tempfile.TemporaryDirectory() as tmpdir:
            bin_dir = pathlib.Path(tmpdir)
            args_log = bin_dir / "curl_args.log"
            mock_curl = bin_dir / "curl"
            mock_curl.write_text(
                '#!/usr/bin/env bash\n'
                f'printf "%s\\n" "$@" >> "{args_log}"\n'
                'for arg in "$@"; do\n'
                '  case "$arg" in\n'
                '    */config) echo \'{"version":"2026.12.0"}\'; exit 0 ;;\n'
                '    */states) echo \'[{"entity_id":"light.a"}]\'; exit 0 ;;\n'
                '  esac\n'
                'done\n',
                encoding="utf-8",
            )
            mock_curl.chmod(mock_curl.stat().st_mode | stat.S_IEXEC)

            env = os.environ.copy()
            env["PATH"] = f"{bin_dir}:{env.get('PATH', '')}"
            env["SUPERVISOR_TOKEN"] = "super-secret-token-xyz"
            env["HA_CACHE_FILE"] = f"{tmpdir}/ha_entity_cache.tsv"

            subprocess.run([str(hook)], input="{}", env=env, capture_output=True, text=True, check=True)
            logged = args_log.read_text(encoding="utf-8")
            self.assertIn("-K", logged.splitlines())
            self.assertNotIn("super-secret-token-xyz", logged)

    def test_ha_api_validation_and_app_controls(self):
        ha_api = ADDON_DIR / "rootfs/usr/local/bin/ha-api"
        with tempfile.TemporaryDirectory() as tmpdir:
            tmp_path = pathlib.Path(tmpdir)
            args_log = tmp_path / "curl_args.log"
            options_file = tmp_path / "options.json"
            options_file.write_text(
                json.dumps({"allowed_apps": ["5c53de3b_esphome"]}),
                encoding="utf-8",
            )
            mock_curl = tmp_path / "curl"
            mock_curl.write_text(
                '#!/usr/bin/env bash\n'
                f'printf "%s\\n" "$@" >> "{args_log}"\n'
                'LAST="${!#}"\n'
                'case "$LAST" in\n'
                '  */addons)\n'
                '    echo \'{"data":{"addons":[{"slug":"5c53de3b_esphome","state":"started","version":"2026.10.0","name":"ESPHome"},{"slug":"other_addon","state":"started","version":"1.0","name":"Other"}]}}\'\n'
                '    ;;\n'
                '  */addons/5c53de3b_esphome/info)\n'
                '    echo \'{"data":{"slug":"5c53de3b_esphome","name":"ESPHome","version":"2026.10.0","state":"started","hostname":"5c53de3b-esphome","ingress_port":6052,"ip_address":"172.30.33.10","url":"","options":{"password":"MUST_NOT_LEAK","port":6052}}}\'\n'
                '    ;;\n'
                '  */addons/5c53de3b_esphome/logs)\n'
                '    printf "Bearer abc.def.ghi\\nGET /private_1234567890abcdef/mcp\\n?token=s3cr3t&api_key=k999\\n"\n'
                '    ;;\n'
                '  */addons/5c53de3b_esphome/restart)\n'
                '    echo \'{"result":"ok"}\'\n'
                '    ;;\n'
                '  *)\n'
                '    echo \'{}\'\n'
                '    ;;\n'
                'esac\n',
                encoding="utf-8",
            )
            mock_curl.chmod(mock_curl.stat().st_mode | stat.S_IEXEC)

            env = os.environ.copy()
            env["PATH"] = f"{tmp_path}:{env.get('PATH', '')}"
            env["HA_CURL_BIN"] = str(mock_curl)
            env["SUPERVISOR_TOKEN"] = "tok-must-stay-out-of-argv"
            env["HA_OPTIONS_PATH"] = str(options_file)

            # validate_dotted_id rejects bad IDs
            for cmd_args in (
                ["toggle", "light;rm"],
                ["state", "no_dot"],
                ["call", "badtarget"],
                ["quick-call", "light.turn_on", "bad_entity"],
            ):
                bad = subprocess.run([str(ha_api), *cmd_args], env=env, capture_output=True, text=True, check=False)
                self.assertNotEqual(bad.returncode, 0, f"Expected failure for {cmd_args}")
                self.assertIn("Error: invalid", bad.stderr)

            # app list returns only allowlisted addon
            res_list = subprocess.run([str(ha_api), "app", "list"], env=env, capture_output=True, text=True, check=True)
            self.assertIn("5c53de3b_esphome", res_list.stdout)
            self.assertNotIn("other_addon", res_list.stdout)

            # app info exposes option_keys only, never values
            res_info = subprocess.run(
                [str(ha_api), "app", "info", "5c53de3b_esphome"],
                env=env,
                capture_output=True,
                text=True,
                check=True,
            )
            info_obj = json.loads(res_info.stdout)
            self.assertEqual(info_obj["option_keys"], ["password", "port"])
            self.assertNotIn("MUST_NOT_LEAK", res_info.stdout)

            # app logs redacts secrets and caps tail
            res_logs = subprocess.run(
                [str(ha_api), "app", "logs", "5c53de3b_esphome", "--tail", "999"],
                env=env,
                capture_output=True,
                text=True,
                check=True,
            )
            self.assertIn("Bearer [REDACTED]", res_logs.stdout)
            self.assertIn("/private_[REDACTED]", res_logs.stdout)
            self.assertIn("?token=[REDACTED]", res_logs.stdout)
            self.assertIn("api_key=[REDACTED]", res_logs.stdout)
            self.assertNotIn("abc.def.ghi", res_logs.stdout)
            self.assertNotIn("s3cr3t", res_logs.stdout)
            self.assertNotIn("k999", res_logs.stdout)

            # app restart succeeds for allowlisted slug
            res_restart = subprocess.run(
                [str(ha_api), "app", "restart", "5c53de3b_esphome"],
                env=env,
                capture_output=True,
                text=True,
                check=True,
            )
            self.assertEqual(json.loads(res_restart.stdout), {"result": "ok"})

            # app rejects non-allowlisted and self slugs
            for bad_slug in ("other_addon", "antigravity_terminal", "abc_antigravity_terminal", "self"):
                res_bad = subprocess.run(
                    [str(ha_api), "app", "info", bad_slug],
                    env=env,
                    capture_output=True,
                    text=True,
                    check=False,
                )
                self.assertNotEqual(res_bad.returncode, 0)

            # SUPERVISOR_TOKEN must never appear in curl argv
            self.assertNotIn("tok-must-stay-out-of-argv", args_log.read_text(encoding="utf-8"))


if __name__ == "__main__":
    unittest.main()
