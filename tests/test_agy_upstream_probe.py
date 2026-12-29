import importlib.util
import pathlib
import unittest

REPO_ROOT = pathlib.Path(__file__).resolve().parent.parent
PROBE_SCRIPT = REPO_ROOT / ".github/scripts/probe_agy_upstream.py"

_spec = importlib.util.spec_from_file_location("probe_agy_upstream", PROBE_SCRIPT)
assert _spec is not None and _spec.loader is not None
probe = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(probe)


class TestAgyUpstreamProbe(unittest.TestCase):
    def test_parse_cli_help(self):
        sample = """Usage: agy [flags]

Flags:
  --model   Model for the session
  --effort  Reasoning effort

Available subcommands:
  models    List available models
  acp       Start ACP server
"""
        parsed = probe.parse_cli_help(sample)
        self.assertEqual(parsed["flags"], {"--effort": "Reasoning effort", "--model": "Model for the session"})
        self.assertEqual(parsed["subcommands"], {"acp": "Start ACP server", "models": "List available models"})

    def test_parse_and_extract_new_changelog(self):
        changelog = """1.6.7:
- Improved --effort handling for new models
- Minor typo fix

1.6.6:
- Added sandbox option for headless runs

1.6.5:
- Previous baseline entry
"""
        sections = probe.parse_changelog_sections(changelog)
        self.assertEqual([v for v, _ in sections], ["1.6.7", "1.6.6", "1.6.5"])

        new_sections, truncated = probe.extract_new_changelog(changelog, "1.6.5")
        self.assertFalse(truncated)
        self.assertEqual([v for v, _ in new_sections], ["1.6.7", "1.6.6"])

        highlights = probe.extract_relevant_changelog_bullets(new_sections)
        self.assertEqual(len(highlights), 2)
        self.assertIn("[1.6.7]", highlights[0])
        self.assertIn("[1.6.6]", highlights[1])

    def test_compute_diff_and_render_issue_markdown(self):
        baseline = {
            "version": "1.6.5",
            "acp": {
                "protocolVersion": 1,
                "agentCapabilities": {"promptCapabilities": {"image": True}},
                "authMethods": [{"id": "oauth-personal", "name": "Google", "description": "Sign in"}],
            },
            "cli": {
                "flags": {"--model": "Model"},
                "subcommands": {"models": "List models"},
            },
            "acpCliFlags": {"--stdio": "Stdio"},
        }
        current = {
            "version": "1.6.6",
            "acp": {
                "protocolVersion": 1,
                "agentCapabilities": {"promptCapabilities": {"image": True, "video": True}},
                "authMethods": [{"id": "oauth-personal", "name": "Google", "description": "Sign in"}],
            },
            "cli": {
                "flags": {"--model": "Model", "--new-flag": "Brand new flag"},
                "subcommands": {"models": "List models", "diagnose": "Diagnostics"},
            },
            "acpCliFlags": {"--stdio": "Stdio"},
        }
        changelog = """1.6.6:
- Improved models table output
"""
        diff = probe.compute_diff(baseline, current, changelog_text=changelog)
        self.assertTrue(diff["version_changed"])
        self.assertTrue(diff["has_surface_changes"])
        self.assertEqual(len(diff["acp_capabilities"]["added"]), 1)
        self.assertEqual(len(diff["cli_flags"]["added"]), 1)
        self.assertEqual(len(diff["cli_subcommands"]["added"]), 1)

        md = probe.render_issue_markdown(diff)
        self.assertIn("`1.6.5` → `1.6.6`", md)
        self.assertIn("Antigravity Terminal Triage Checklist", md)
        self.assertIn("agy-select-model", md)
        self.assertIn("--new-flag", md)
        self.assertIn("promptCapabilities.video", md)
        self.assertIn("Improved models table output", md)


if __name__ == "__main__":
    unittest.main()
