"""Run the fixed corpus phases sequentially; stop on the first native failure."""

from __future__ import annotations

import argparse
import subprocess
import sys
from collections.abc import Sequence
from datetime import datetime, timezone
from pathlib import Path

_TREE = Path(__file__).resolve().parents[2]
if str(_TREE) not in sys.path:
    sys.path.insert(0, str(_TREE))

from scripts.render_qualification import settings as run_settings  # noqa: E402
from scripts.render_qualification.cases import PHASES  # noqa: E402
from scripts.render_qualification.common import PACKAGE, ROOT  # noqa: E402


def main(argv: Sequence[str] | None = None) -> int:
    forwarded = list(sys.argv[1:] if argv is None else argv)
    parser = argparse.ArgumentParser(description=__doc__)
    run_settings.add_arguments(parser)
    parser.parse_args(forwarded)
    for phase in PHASES[: PHASES.index("qualified")]:
        print(f"{datetime.now(timezone.utc).isoformat()} starting {phase}", flush=True)
        result = subprocess.run(
            [sys.executable, "-B", str(PACKAGE / "run_phase.py"), phase, *forwarded], cwd=ROOT
        )
        if result.returncode:
            return result.returncode
    print("CORPUS COMPLETE; comparison, issuance and packaged phases still required", flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
