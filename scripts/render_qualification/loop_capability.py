"""Bounded actual admitted-binary RGBA loop capability and timestamp observation.

Argument: the output directory, which must not exist yet.
"""

from __future__ import annotations

import hashlib
import json
import sys
from collections.abc import Sequence
from pathlib import Path

from scripts.render_qualification.common import require
from scripts.render_qualification.platform_session import render_process_session
from scripts.render_qualification.render_support import Control, pinned_renderer
from scripts.render_qualification.settings import Settings

_FRAMES = 12
_FRAME_BYTES = 16 * 16 * 4


def main(argv: Sequence[str] | None = None) -> int:
    arguments = list(sys.argv[1:] if argv is None else argv)
    settings = Settings.from_environment()
    out = Path(arguments[0]).resolve()
    out.mkdir()
    control = Control(60)
    with pinned_renderer(settings, control) as renderer, render_process_session() as session:
        # fmt: off
        args = (
            "-v", "error", "-threads", "1", "-filter_threads", "1", "-f", "lavfi", "-i",
            "color=c=red@0.5:s=16x16:r=24,format=rgba,trim=end_frame=1,"
            "loop=loop=-1:size=1:start=0,trim=end_frame=12,settb=1/24,setpts=N",
            "-frames:v", "12", "-f", "rawvideo", "-pix_fmt", "rgba", "pipe:1",
        )
        # fmt: on
        result = session.run(renderer, args, cwd=out, control=control)
        raw = result.stdout
        require(
            result.exit_code == 0
            and result.diagnostic_bytes == 0
            and len(raw) == _FRAMES * _FRAME_BYTES
            and session.active_processes == 0,
            "loop_readback_failed",
        )
        frames = [raw[index * _FRAME_BYTES : (index + 1) * _FRAME_BYTES] for index in range(12)]
        require(
            len(set(frames)) == 1
            and 0 < frames[0][3] < 255
            and frames[0][0] > 200
            and frames[0][1] < 20,
            "loop_pixels_differ",
        )
        row = {
            "status": "PASS",
            "frames": _FRAMES,
            "first_middle_last_identical": True,
            "rgba": list(frames[0][:4]),
            "frame_sha256": hashlib.sha256(frames[0]).hexdigest(),
            "active_processes": session.active_processes,
            "arguments": args,
        }
        (out / "result.json").write_text(json.dumps(row, indent=2) + "\n", encoding="utf-8")
        print(json.dumps(row))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
