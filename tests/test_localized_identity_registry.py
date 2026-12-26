"""The generated browser identity inventories stay bound to the Python enum authorities."""

from __future__ import annotations

import re
import subprocess
import sys
import unittest
from pathlib import Path

from comfyui_h3_context.core.prompt_fidelity import PLAN_READINESS_IDS

ROOT = Path(__file__).resolve().parents[1]
SCRIPT = ROOT / "scripts" / "localized_identity_registry.py"
GENERATED = ROOT / "frontend" / "src" / "i18n" / "generatedBackendIdentities.ts"
CODEC = ROOT / "frontend" / "src" / "contracts" / "sidebarWorkspaceCodec.ts"


class LocalizedIdentityRegistryTests(unittest.TestCase):
    def test_generator_check_passes_for_the_committed_browser_inventory(self) -> None:
        result = subprocess.run(
            [sys.executable, str(SCRIPT), "--check"],
            cwd=ROOT,
            check=False,
            capture_output=True,
            text=True,
            timeout=20,
        )
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        text = GENERATED.read_text(encoding="utf-8")
        self.assertIn("promptFidelityDiagnosticIds", text)
        self.assertIn("promptModelOutcomeIds", text)
        self.assertNotIn("http://", text)
        self.assertNotIn("https://", text)

    def test_browser_readiness_reasons_are_exactly_the_backend_set(self) -> None:
        # CRITICAL: the sidebar refuses a whole Context result for a reason it does not list,
        # and says nothing. A new backend id must reach both browser lists.
        source = CODEC.read_text(encoding="utf-8")
        expected = {item.value for item in PLAN_READINESS_IDS}
        lists = {
            "wire type": r"reasons: Array<(.*?)>;",
            "decoder set": r"const guideReadinessReasons = new Set<[^=]*?>\(\[(.*?)\]\);",
        }
        for label, pattern in lists.items():
            with self.subTest(label):
                found = re.findall(pattern, source, re.DOTALL)
                self.assertEqual(len(found), 1, label)
                # An id that is only commented out is not in the list.
                code = re.sub(r"//[^\n]*|/\*.*?\*/", "", found[0], flags=re.DOTALL)
                named = re.findall(r'"(fidelity\.[a-z0-9_.]+)"', code)
                self.assertEqual(sorted(named), sorted(expected), label)


if __name__ == "__main__":
    unittest.main()
