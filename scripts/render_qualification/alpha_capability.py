"""Observe the admitted drawtext alpha convention and the bounded in-place correction.

Argument: the output directory, which must not exist yet.
"""

from __future__ import annotations

import hashlib
import json
import sys
from collections.abc import Sequence
from pathlib import Path

from scripts.render_qualification.common import ROOT, require
from scripts.render_qualification.platform_session import render_process_session
from scripts.render_qualification.render_support import Control, pinned_renderer
from scripts.render_qualification.settings import Settings

_TEXT = "drawtext=fontfile=font.ttf:text=H:fontsize=8:x=0:y=0:fontcolor=white@0:box=1:boxw=16"
_RED_BOX = _TEXT + ":boxh=16:boxcolor=red@0.5"
_WHITE_BOX = _TEXT + ":boxh=16:boxcolor=white@0.5"
_BASE = "color=c=black@0:s=16x16:r=24,format=rgba," + _RED_BOX
_GRAPHS = (
    ("drawtext", _BASE),
    ("unpremultiply", _BASE + ",format=gbrap,unpremultiply=inplace=1,format=rgba"),
    (
        "separate_coverage",
        "color=c=black:s=16x16:r=24,format=rgba,split=2[c][a];"
        f"[c]{_RED_BOX},format=rgb24[color];"
        f"[a]{_WHITE_BOX},format=gray[alpha];"
        "[color][alpha]alphamerge,setparams=alpha_mode=premultiplied,format=gbrap,"
        "unpremultiply=inplace=1,format=rgba",
    ),
)


def main(argv: Sequence[str] | None = None) -> int:
    arguments = list(sys.argv[1:] if argv is None else argv)
    settings = Settings.from_environment()
    out = Path(arguments[0]).resolve()
    out.mkdir()
    font = (ROOT / "comfyui_h3_context/fonts/NotoSans-Regular.ttf").read_bytes()
    (out / "font.ttf").write_bytes(font)
    control = Control(60)
    rows = []
    observed: dict[str, list[int]] = {}
    with pinned_renderer(settings, control) as renderer, render_process_session() as session:
        for name, graph in _GRAPHS:
            # fmt: off
            args = (
                "-v", "error", "-filter_threads", "1", "-f", "lavfi", "-i", graph,
                "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "rgba", "pipe:1",
            )
            # fmt: on
            result = session.run(renderer, args, cwd=out, control=control)
            require(
                result.exit_code == 0
                and result.diagnostic_bytes == 0
                and len(result.stdout) == 16 * 16 * 4
                and session.active_processes == 0,
                f"alpha_readback_failed:{name}",
            )
            observed[name] = list(result.stdout[400:404])
            rows.append(
                {
                    "case": name,
                    "rgba": observed[name],
                    "arguments": args,
                    "sha256": hashlib.sha256(result.stdout).hexdigest(),
                    "active": session.active_processes,
                }
            )
    (out / "result.json").write_text(json.dumps(rows, indent=2) + "\n", encoding="utf-8")
    print(json.dumps(rows))
    # How the pinned build's drawtext treats alpha: a half-opaque box reads back at a quarter
    # coverage, and undoing premultiplication on the same frame cannot restore it. The render graph
    # takes colour and coverage apart for this reason, so a build that differs must be looked at.
    require(
        observed["drawtext"] == [127, 0, 0, 63] and observed["unpremultiply"] == [255, 0, 0, 63],
        "alpha_convention_differs",
    )
    # The corrected path is the capability the render graph depends on: opaque red at the half
    # coverage that `red@0.5` asks for.
    corrected = observed["separate_coverage"]
    require(corrected[0] >= 250 and corrected[3] in range(125, 130), "alpha_correction_failed")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
