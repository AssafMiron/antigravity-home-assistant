import json
import os
import pathlib
import subprocess
import sys
import tempfile
import unittest

REPO_ROOT = pathlib.Path(__file__).resolve().parent.parent
ADDON_DIR = REPO_ROOT / "antigravity-terminal"
SCRIPTS_DIR = ADDON_DIR / "harness" / "scripts"
HOOK_SCRIPT = ADDON_DIR / "harness" / "hooks" / "post_edit_check.sh"
HA_API = ADDON_DIR / "rootfs" / "usr" / "local" / "bin" / "ha-api"

sys.path.insert(0, str(SCRIPTS_DIR))

try:
    import yaml  # noqa: F401

    HAS_YAML = True
except ImportError:
    HAS_YAML = False


@unittest.skipUnless(HAS_YAML, "PyYAML is required for HA validator tests")
class TestHAValidators(unittest.TestCase):
    def test_ha_yaml_tags_duplicates_and_redaction(self):
        import ha_yaml

        sample = (
            "homeassistant:\n"
            "  packages: !include_dir_named packages\n"
            "automation: !include automations.yaml\n"
            "api_key: !secret my_key\n"
            "env_tok: !env_var MY_TOKEN\n"
            "dupe: 1\n"
            "dupe: 2\n"
        )
        data, dupes = ha_yaml.load_text(sample)
        self.assertEqual(data["automation"].tag, "include")
        self.assertEqual(str(data["api_key"]), "my_key")
        self.assertEqual(data["api_key"].tag, "secret")
        self.assertEqual(data["env_tok"].tag, "env_var")
        self.assertEqual(len(dupes), 1)
        self.assertEqual(dupes[0][0], "dupe")

        # ESPHome custom tags and merge include
        esphome_sample = (
            "esphome:\n"
            "  name: node1\n"
            "packages:\n"
            "  <<: !include common.yaml\n"
            "sensor:\n"
            "  - platform: template\n"
            "    lambda: !lambda 'return 1.0;'\n"
        )
        esp_data, esp_dupes = ha_yaml.load_text(esphome_sample)
        self.assertEqual(esp_data["sensor"][0]["lambda"].tag, "lambda")
        self.assertEqual(esp_dupes, [])

        # Redaction masks plain credentials & URL passwords, preserves !secret and !env_var
        raw = (
            "password: supersecretvalue\n"
            "api_key: abcdef123456\n"
            "url: mqtt://user:mypassword@192.168.1.5:1883\n"
            "safe_secret: !secret real_secret_name\n"
            "token: !env_var TOKEN_NAME\n"
        )
        masked = ha_yaml.redact(raw)
        self.assertNotIn("supersecretvalue", masked)
        self.assertNotIn("abcdef123456", masked)
        self.assertNotIn("mypassword", masked)
        self.assertIn("!secret real_secret_name", masked)
        self.assertIn("!env_var TOKEN_NAME", masked)

    def test_ha_yaml_loaded_files_and_version(self):
        import ha_yaml

        with tempfile.TemporaryDirectory() as tmpdir:
            root = pathlib.Path(tmpdir)
            (root / ".HA_VERSION").write_text("2026.11.1\n", encoding="utf-8")
            (root / "configuration.yaml").write_text(
                "automation: !include automations.yaml\n", encoding="utf-8"
            )
            (root / "automations.yaml").write_text("[]\n", encoding="utf-8")
            (root / "archive").mkdir()
            (root / "archive" / "old.yaml").write_text("[]\n", encoding="utf-8")

            self.assertEqual(ha_yaml.installed_version(root / "automations.yaml"), "2026.11.1")
            loaded = ha_yaml.loaded_files(root)
            self.assertFalse(ha_yaml.is_unloaded(root / "automations.yaml", root, loaded))
            self.assertTrue(ha_yaml.is_unloaded(root / "archive" / "old.yaml", root, loaded))

    def test_validate_yaml_rules_and_version_gating(self):
        from validate_yaml import HAYamlValidator

        with tempfile.TemporaryDirectory() as tmpdir:
            root = pathlib.Path(tmpdir)
            (root / "configuration.yaml").write_text(
                "http:\n"
                "  use_x_forwarded_for: true\n"
                "lovelace:\n"
                "  mode: yaml\n"
                "sensor:\n"
                "  - platform: template\n"
                "    sensors:\n"
                "      old_temp:\n"
                "        value_template: '{{ 1 }}'\n"
                "notify:\n"
                "  - name: telegram\n"
                "    platform: telegram\n",
                encoding="utf-8",
            )
            # Against 2026.2: 2026.6 template & 2026.8 http & 2026.11 telegram are upcoming
            res_old = HAYamlValidator(ha_version="2026.2").validate_file(
                str(root / "configuration.yaml")
            )
            self.assertTrue(res_old["valid"])
            self.assertTrue(res_old["upcoming"])
            self.assertTrue(any("lovelace" in w.lower() for w in res_old["warnings"]))

            # Against 2026.11: legacy template is an error, http & telegram are warnings
            res_new = HAYamlValidator(ha_version="2026.11").validate_file(
                str(root / "configuration.yaml")
            )
            self.assertFalse(res_new["valid"])
            self.assertTrue(any("platform: template" in e for e in res_new["errors"]))
            self.assertTrue(any("http" in w for w in res_new["warnings"]))
            self.assertTrue(any("telegram" in w for w in res_new["warnings"]))

            # Light color_temp, removed triggers, mixed keys, tabs
            bad_auto = root / "bad_auto.yaml"
            bad_auto.write_text(
                "- id: test_bad\n"
                "  trigger:\n"
                "    - trigger: battery.low\n"
                "  triggers:\n"
                "    - trigger: state\n"
                "      entity_id: binary_sensor.door\n"
                "      to: on\n"
                "  actions:\n"
                "    - action: light.turn_on\n"
                "      target:\n"
                "        entity_id: light.desk\n"
                "      data:\n"
                "        color_temp: 300\n",
                encoding="utf-8",
            )
            res_bad = HAYamlValidator(ha_version="2026.11").validate_file(str(bad_auto))
            self.assertFalse(res_bad["valid"])
            joined_err = "\n".join(res_bad["errors"])
            self.assertIn("Both 'trigger' and 'triggers'", joined_err)
            self.assertIn("battery.became_low", joined_err)
            self.assertIn("color_temp_kelvin", joined_err)
            self.assertTrue(any("Unquoted on" in w for w in res_bad["warnings"]))

            # Scene `state: on` should NOT trigger unquoted boolean warning
            scenes = root / "scenes.yaml"
            scenes.write_text(
                "- name: Evening\n"
                "  entities:\n"
                "    light.living_room:\n"
                "      state: on\n",
                encoding="utf-8",
            )
            res_scene = HAYamlValidator(ha_rules=True, ha_version="2026.11").validate_file(str(scenes))
            self.assertEqual(res_scene["warnings"], [])

            # Tab indentation error
            tab_file = root / "tabs.yaml"
            tab_file.write_text("a:\n\tb: 1\n", encoding="utf-8")
            res_tab = HAYamlValidator(ha_version="2026.11").validate_file(str(tab_file))
            self.assertFalse(res_tab["valid"])
            self.assertTrue(any("Tab used" in e for e in res_tab["errors"]))

            # ESPHome skips HA rules
            esp_dir = root / "esphome"
            esp_dir.mkdir()
            esp_file = esp_dir / "node.yaml"
            esp_file.write_text(
                "esphome:\n  name: test\nsensor:\n  - platform: template\n", encoding="utf-8"
            )
            res_esp = HAYamlValidator(ha_version="2026.11").validate_file(str(esp_file))
            self.assertTrue(res_esp["valid"])
            self.assertFalse(res_esp["ha_rules"])

            # Imported blueprints with source_url are counted separately in directory mode
            bp_dir = root / "blueprints" / "automation" / "vendor"
            bp_dir.mkdir(parents=True)
            (bp_dir / "imported.yaml").write_text(
                "blueprint:\n"
                "  name: Imported\n"
                "  domain: automation\n"
                "  source_url: https://example.com/bp.yaml\n"
                "trigger:\n"
                "  - platform: state\n"
                "    entity_id: binary_sensor.a\n"
                "action:\n"
                "  - service: light.turn_on\n",
                encoding="utf-8",
            )
            (root / "secrets.yaml").write_text("bad: [unterminated\n", encoding="utf-8")
            proc = subprocess.run(
                [sys.executable, str(SCRIPTS_DIR / "validate_yaml.py"), str(root), "--quiet"],
                capture_output=True,
                text=True,
                check=False,
            )
            out = json.loads(proc.stdout)
            self.assertIn("imported_blueprints", out["summary"])
            self.assertEqual(out["summary"]["imported_blueprints"]["count"], 1)
            # secrets.yaml must never be opened during directory scan
            self.assertFalse(any("secrets.yaml" in r.get("file", "") for r in out["results"]))

    def test_lovelace_validator_yaml_and_storage_json_where(self):
        from lovelace_validator import LovelaceValidator

        with tempfile.TemporaryDirectory() as tmpdir:
            root = pathlib.Path(tmpdir)
            modern = root / "ui-lovelace.yaml"
            modern.write_text(
                "title: Home\n"
                "views:\n"
                "  - title: Overview\n"
                "    path: overview\n"
                "    type: sections\n"
                "    sections:\n"
                "      - type: grid\n"
                "        cards:\n"
                "          - type: heading\n"
                "            heading: Lights\n"
                "          - type: tile\n"
                "            entity: light.kitchen\n"
                "            grid_options:\n"
                "              columns: 6\n"
                "              rows: 1\n"
                "            tap_action:\n"
                "              action: perform-action\n"
                "              perform_action: light.toggle\n"
                "              target:\n"
                "                entity_id: light.kitchen\n",
                encoding="utf-8",
            )
            res_modern = LovelaceValidator().validate_file(str(modern))
            self.assertTrue(res_modern["valid"])
            self.assertEqual(res_modern["errors"], [])

            legacy = root / "legacy.yaml"
            legacy.write_text(
                "views:\n"
                "  - title: Old\n"
                "    sections:\n"
                "      - title: Legacy Sec\n"
                "        cards:\n"
                "          - type: webpage\n"
                "            url: https://example.com\n"
                "          - type: button\n"
                "            entity: light.sofa\n"
                "            layout_options:\n"
                "              grid_columns: 2\n"
                "            tap_action:\n"
                "              action: call-service\n"
                "              service: light.toggle\n",
                encoding="utf-8",
            )
            res_legacy = LovelaceValidator().validate_file(str(legacy))
            self.assertTrue(res_legacy["valid"])
            self.assertTrue(any("iframe" in w for w in res_legacy["warnings"]))
            self.assertTrue(any("perform-action" in w for w in res_legacy["warnings"]))
            self.assertTrue(any("grid_options" in w for w in res_legacy["warnings"]))
            res_legacy_strict = LovelaceValidator(strict=True).validate_file(str(legacy))
            self.assertFalse(res_legacy_strict["valid"])

            storage = root / ".storage"
            storage.mkdir()
            storage_dash = storage / "lovelace"
            storage_dash.write_text(
                json.dumps({
                    "data": {
                        "config": {
                            "views": [
                                {
                                    "title": "Living Room",
                                    "path": "living-room",
                                    "type": "sections",
                                    "sections": [
                                        {
                                            "type": "grid",
                                            "cards": [
                                                {"type": "heading", "heading": "Lights"},
                                                {
                                                    "type": "button",
                                                    "entity": "light.sofa",
                                                    "tap_action": {
                                                        "action": "call-service",
                                                        "service": "light.toggle",
                                                    },
                                                },
                                            ],
                                        }
                                    ],
                                }
                            ]
                        }
                    }
                }),
                encoding="utf-8",
            )
            res_storage = LovelaceValidator().validate_file(str(storage_dash))
            wheres = [f.get("where", "") for f in res_storage["findings"]]
            self.assertTrue(any('view "Living Room"' in w and 'section "Lights"' in w for w in wheres))

            # Registry files skipped
            reg = storage / "lovelace_dashboards"
            reg.write_text(json.dumps({"data": {"items": []}}), encoding="utf-8")
            res_reg = LovelaceValidator().validate_file(str(reg))
            self.assertTrue(res_reg["valid"])
            self.assertTrue(res_reg.get("skipped"))

    def test_check_config_and_find_duplicates(self):
        with tempfile.TemporaryDirectory() as tmpdir:
            root = pathlib.Path(tmpdir)
            (root / "secrets.yaml").write_text(
                "known_key: TOP_SECRET_VALUE_XYZ\n", encoding="utf-8"
            )
            (root / "configuration.yaml").write_text(
                "# !secret commented_out_secret\n"
                "homeassistant:\n"
                "  name: Test\n"
                "automation: !include automations.yaml\n"
                "script: !include scripts.yaml\n"
                "missing_ref: !include does_not_exist.yaml\n"
                "notify:\n"
                "  - name: bad\n"
                "    api_key: !secret missing_secret_name\n",
                encoding="utf-8",
            )
            (root / "automations.yaml").write_text(
                "- id: dup_id\n"
                "  alias: Old Style Motion\n"
                "  trigger:\n"
                "    - platform: state\n"
                "      entity_id: binary_sensor.hall\n"
                "      to: 'on'\n"
                "  action:\n"
                "    - service: light.turn_on\n"
                "      target:\n"
                "        entity_id: light.hall\n"
                "- id: dup_id\n"
                "  alias: New Style Motion\n"
                "  triggers:\n"
                "    - trigger: state\n"
                "      entity_id: binary_sensor.hall\n"
                "      to: 'on'\n"
                "  actions:\n"
                "    - action: light.turn_on\n"
                "      target:\n"
                "        entity_id: light.hall\n",
                encoding="utf-8",
            )
            (root / "scripts.yaml").write_text(
                "script_a:\n"
                "  alias: Script A\n"
                "  variables:\n"
                "    room: kitchen\n"
                "  sequence:\n"
                "    - action: light.turn_on\n"
                "      target:\n"
                "        entity_id: light.main\n"
                "script_b:\n"
                "  alias: Script B\n"
                "  variables:\n"
                "    room: office\n"
                "  sequence:\n"
                "    - action: light.turn_on\n"
                "      target:\n"
                "        entity_id: light.main\n",
                encoding="utf-8",
            )

            chk = subprocess.run(
                [sys.executable, str(SCRIPTS_DIR / "check_config.py"), str(root)],
                capture_output=True,
                text=True,
                check=False,
            )
            chk_data = json.loads(chk.stdout)
            issue_types = {i["type"] for i in chk_data["issues"]}
            self.assertIn("missing_include", issue_types)
            self.assertIn("undefined_secret", issue_types)
            self.assertIn("duplicate_automation_id", issue_types)
            self.assertNotIn("TOP_SECRET_VALUE_XYZ", chk.stdout)
            self.assertNotIn("commented_out_secret", chk.stdout)

            dup = subprocess.run(
                [sys.executable, str(SCRIPTS_DIR / "find_duplicates.py"), str(root), "--verbose"],
                capture_output=True,
                text=True,
                check=False,
            )
            dup_data = json.loads(dup.stdout)
            # Old and new syntax motion automations match as exact duplicates
            self.assertEqual(len(dup_data["exact_duplicates"]["automations"]), 1)
            # Scripts with different `variables` are NOT exact duplicates
            self.assertEqual(len(dup_data["exact_duplicates"]["scripts"]), 0)

    def test_post_edit_check_hook_end_to_end(self):
        with tempfile.TemporaryDirectory() as tmpdir:
            root = pathlib.Path(tmpdir)
            (root / ".HA_VERSION").write_text("2026.11.1\n", encoding="utf-8")
            (root / "configuration.yaml").write_text("default_config:\n", encoding="utf-8")

            env = os.environ.copy()
            env["HA_VALIDATORS_DIR"] = str(SCRIPTS_DIR)
            # Ensure post_edit_check.sh invokes the same Python interpreter that has PyYAML
            venv_bin = str(pathlib.Path(sys.executable).parent)
            env["PATH"] = f"{venv_bin}:{env.get('PATH', '')}"

            # 1. Clean YAML -> {}
            clean_file = root / "automations.yaml"
            clean_file.write_text(
                "- id: ok_1\n"
                "  alias: OK\n"
                "  triggers:\n"
                "    - trigger: state\n"
                "      entity_id: binary_sensor.a\n"
                "      to: 'on'\n"
                "  actions:\n"
                "    - action: light.turn_on\n"
                "      target:\n"
                "        entity_id: light.a\n",
                encoding="utf-8",
            )
            res = subprocess.run(
                [str(HOOK_SCRIPT)],
                input=json.dumps({"toolCall": {"args": {"Path": str(clean_file)}}}),
                env=env,
                capture_output=True,
                text=True,
                check=True,
            )
            self.assertEqual(json.loads(res.stdout), {})

            # 2. Broken YAML -> overwriteResult with redaction
            bad_file = root / "broken.yaml"
            bad_file.write_text("api_key: leakme12345\n\tbad_indent: [1\n", encoding="utf-8")
            res = subprocess.run(
                [str(HOOK_SCRIPT)],
                input=json.dumps({"toolCall": {"args": {"Path": str(bad_file)}}}),
                env=env,
                capture_output=True,
                text=True,
                check=True,
            )
            out = json.loads(res.stdout)
            self.assertIn("overwriteResult", out)
            self.assertNotIn("leakme12345", out["overwriteResult"])

            # 3. Removed HA 2026 syntax -> overwriteResult
            stale_file = root / "stale.yaml"
            stale_file.write_text(
                "- id: old_1\n"
                "  alias: Old Light\n"
                "  triggers:\n"
                "    - trigger: state\n"
                "      entity_id: binary_sensor.a\n"
                "      to: 'on'\n"
                "  actions:\n"
                "    - action: light.turn_on\n"
                "      target:\n"
                "        entity_id: light.a\n"
                "      data:\n"
                "        color_temp: 350\n",
                encoding="utf-8",
            )
            res = subprocess.run(
                [str(HOOK_SCRIPT)],
                input=json.dumps({"toolCall": {"args": {"Path": str(stale_file)}}}),
                env=env,
                capture_output=True,
                text=True,
                check=True,
            )
            out = json.loads(res.stdout)
            self.assertIn("overwriteResult", out)
            self.assertIn("color_temp_kelvin", out["overwriteResult"])

            # 4. Storage lovelace JSON -> overwriteResult with `where` breadcrumb
            storage = root / ".storage"
            storage.mkdir()
            s_dash = storage / "lovelace"
            s_dash.write_text(
                json.dumps({
                    "data": {
                        "config": {
                            "views": [{
                                "title": "Main",
                                "type": "sections",
                                "sections": [{
                                    "type": "grid",
                                    "cards": [{
                                        "type": "button",
                                        "entity": "light.hall",
                                        "tap_action": {"action": "call-service", "service": "light.toggle"},
                                    }],
                                }],
                            }]
                        }
                    }
                }),
                encoding="utf-8",
            )
            res = subprocess.run(
                [str(HOOK_SCRIPT)],
                input=json.dumps({"toolCall": {"args": {"Path": str(s_dash)}}}),
                env=env,
                capture_output=True,
                text=True,
                check=True,
            )
            out = json.loads(res.stdout)
            self.assertIn("overwriteResult", out)
            self.assertIn('view "Main"', out["overwriteResult"])

            # 5. secrets.yaml, non-YAML, and tool errors -> {}
            secrets = root / "secrets.yaml"
            secrets.write_text("bad: [unterminated\n", encoding="utf-8")
            for payload in (
                {"toolCall": {"args": {"Path": str(secrets)}}},
                {"toolCall": {"args": {"Path": str(root / "notes.md")}}},
                {"error": "write failed", "toolCall": {"args": {"Path": str(stale_file)}}},
            ):
                res = subprocess.run(
                    [str(HOOK_SCRIPT)],
                    input=json.dumps(payload),
                    env=env,
                    capture_output=True,
                    text=True,
                    check=True,
                )
                self.assertEqual(json.loads(res.stdout), {})

    def test_ha_api_offline_commands_without_supervisor_token(self):
        with tempfile.TemporaryDirectory() as tmpdir:
            root = pathlib.Path(tmpdir)
            (root / ".HA_VERSION").write_text("2026.11.1\n", encoding="utf-8")
            (root / "configuration.yaml").write_text(
                "default_config:\nautomation: !include automations.yaml\n", encoding="utf-8"
            )
            (root / "automations.yaml").write_text(
                "- id: a1\n"
                "  alias: Test\n"
                "  triggers:\n"
                "    - trigger: state\n"
                "      entity_id: binary_sensor.a\n"
                "      to: 'on'\n"
                "  actions:\n"
                "    - action: light.turn_on\n"
                "      target:\n"
                "        entity_id: light.a\n",
                encoding="utf-8",
            )
            storage = root / ".storage"
            storage.mkdir()
            (storage / "core.floor_registry").write_text(
                json.dumps({"data": {"floors": [{"floor_id": "f1", "name": "Downstairs"}]}}),
                encoding="utf-8",
            )
            (storage / "core.area_registry").write_text(
                json.dumps({"data": {"areas": [{"id": "kitchen", "name": "Kitchen", "floor_id": "f1"}]}}),
                encoding="utf-8",
            )
            (storage / "core.label_registry").write_text(
                json.dumps({"data": {"labels": [{"label_id": "lights", "name": "Lights"}]}}),
                encoding="utf-8",
            )
            (storage / "core.entity_registry").write_text(
                json.dumps({
                    "data": {
                        "entities": [
                            {"entity_id": "light.kitchen", "area_id": "kitchen", "labels": ["lights"]}
                        ]
                    }
                }),
                encoding="utf-8",
            )
            dash = root / "ui-lovelace.yaml"
            dash.write_text("views:\n  - title: Home\n    type: sections\n    sections: []\n", encoding="utf-8")

            env = {k: v for k, v in os.environ.items() if k != "SUPERVISOR_TOKEN"}
            env["HA_CONFIG_DIR"] = str(root)
            env["HA_VALIDATORS_DIR"] = str(SCRIPTS_DIR)
            venv_bin = str(pathlib.Path(sys.executable).parent)
            env["PATH"] = f"{venv_bin}:{env.get('PATH', '')}"

            # validate (directory)
            res = subprocess.run([str(HA_API), "validate", str(root)], env=env, capture_output=True, text=True, check=True)
            val_out = json.loads(res.stdout)
            self.assertTrue(val_out["yaml"]["summary"]["valid"])
            self.assertIn("structure", val_out)

            # validate-dashboard
            res = subprocess.run([str(HA_API), "validate-dashboard", str(dash)], env=env, capture_output=True, text=True, check=True)
            self.assertTrue(json.loads(res.stdout)["valid"])

            # duplicates
            res = subprocess.run([str(HA_API), "duplicates", str(root)], env=env, capture_output=True, text=True, check=True)
            self.assertEqual(json.loads(res.stdout)["status"], "clean")

            # areas & registry
            res = subprocess.run([str(HA_API), "areas"], env=env, capture_output=True, text=True, check=True)
            self.assertIn("kitchen\tKitchen\tDownstairs\t1", res.stdout)

            res = subprocess.run([str(HA_API), "registry", "summary"], env=env, capture_output=True, text=True, check=True)
            self.assertIn("areas=1 floors=1 labels=1 entities=1", res.stdout)


if __name__ == "__main__":
    unittest.main()
