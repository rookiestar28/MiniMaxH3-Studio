"""Record the exact implementation subject and runtime before the corpus; assembly checks it."""

from __future__ import annotations

import json
import sys
from importlib.metadata import version
from typing import Any

from scripts.render_qualification.cases import RUNTIME_RECORD
from scripts.render_qualification.platform_session import (
    implementation_fingerprints,
    running_class,
)
from scripts.render_qualification.settings import Settings

_PACKAGES = (
    "scipy",
    "torch",
    "av",
    "comfy-aimdo",
    "safetensors",
    "einops",
    "Pillow",
    "tqdm",
    "pytest",
    "pre-commit",
)


def main() -> int:
    settings = Settings.from_environment()
    report: dict[str, Any] = {
        "python": sys.version,
        "packages": {name: version(name) for name in _PACKAGES},
        "host_class": running_class().value,
        "implementation": implementation_fingerprints(),
        "host_mutations": False,
    }
    (settings.evidence / RUNTIME_RECORD).write_text(
        json.dumps(report, indent=2) + "\n", encoding="utf-8"
    )
    print(json.dumps({k: (v if k != "implementation" else len(v)) for k, v in report.items()}))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
