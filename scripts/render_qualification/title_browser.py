"""Execute the product Canvas against this exact freshly rendered native corpus."""

from __future__ import annotations

import hashlib
import json
import os
import subprocess
import sys
from typing import Any

from scripts.render_qualification.cases import TITLE_CASES, TITLE_SAMPLE_FRAMES
from scripts.render_qualification.common import ROOT, read_json, redact, require
from scripts.render_qualification.settings import Settings


def expected_line_geometry(name: str) -> int:
    """One entry per text line and per sampled kind: ink, or white and red over a background."""
    text = next(changes for case, changes, _ in TITLE_CASES if case == name)
    kinds = 2 if "background_rgba" in text else 1
    return len(str(text["content"]).split("\n")) * kinds


def main() -> int:
    settings = Settings.from_environment()
    require(settings.e2e_port is not None, "e2e_port_required")
    evidence = settings.evidence
    environment = os.environ.copy()
    environment.update(
        H3_CONTEXT_E2E_PORT=str(settings.e2e_port),
        H3_TITLE_RASTERS=str(evidence / "title-matrix"),
        H3_CONTEXT_PLAYWRIGHT_OUTPUT=str(evidence / "title-browser"),
    )
    command = [
        "pnpm.cmd" if sys.platform == "win32" else "pnpm",
        "--dir",
        "frontend",
        "exec",
        "playwright",
        "test",
        "--config",
        "playwright.title-pixels.config.ts",
    ]
    result = subprocess.run(
        command, cwd=ROOT, env=environment, stdin=subprocess.DEVNULL, capture_output=True
    )
    (evidence / "title-browser.native.log").write_bytes(
        redact(result.stdout + result.stderr, settings.redaction_roots())
    )
    rows: list[dict[str, Any]] = []
    for path in sorted((evidence / "title-browser").glob("*/geometry.json")):
        body = read_json(path)
        facts = body["facts"]
        name = body["case"]
        rows.append(
            {
                "case": name,
                "frames": len(facts),
                "observation": "sha256:" + hashlib.sha256(path.read_bytes()).hexdigest(),
            }
        )
        require(len(facts) == len(TITLE_SAMPLE_FRAMES), f"sampled_frames_differ:{name}")
        for fact in facts:
            require(fact["receipt"]["status"] == "presented", f"not_presented:{name}")
            if name.startswith("half-line-"):
                require(
                    len(fact["lineGeometry"]) == expected_line_geometry(name),
                    f"line_count_differs:{name}",
                )
                for geometry in fact["lineGeometry"]:
                    require(
                        (geometry["preview"] is None) == geometry["empty"]
                        and (geometry["final"] is None) == geometry["empty"],
                        f"line_presence_differs:{name}",
                    )
            for geometry in [*fact["geometry"], *fact["lineGeometry"]]:
                preview, final = geometry["preview"], geometry["final"]
                require((preview is None) == (final is None), f"presence_differs:{name}")
                if preview is not None:
                    require(
                        max(abs(a - b) for a, b in zip(preview, final, strict=True)) <= 2,
                        f"geometry_differs:{name}",
                    )
    report = {
        "status": "PASS" if result.returncode == 0 else "FAIL",
        "nativeExit": result.returncode,
        "cases": len(rows),
        "frames": sum(row["frames"] for row in rows),
        "rows": rows,
    }
    (evidence / "title-browser-report.json").write_text(
        json.dumps(report, indent=2) + "\n", encoding="utf-8"
    )
    print(json.dumps(report))
    require(
        result.returncode == 0
        and len(rows) == len(TITLE_CASES)
        and report["frames"] == len(TITLE_CASES) * len(TITLE_SAMPLE_FRAMES),
        "browser_phase_failed",
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
