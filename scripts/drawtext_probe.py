"""Prove that an FFmpeg build draws text with the packaged font, not with another face.

``drawtext`` can exit 0 and draw with a system face when ``fontfile`` does not resolve, so neither
the exit status nor the log proves which font was used. Each sample is rendered twice in one run:
with the packaged face, and with a ``fontfile`` that does not exist. A row passes when both renders
produce a frame and the two frames differ. On a host with no installed face the second render has
nothing to draw with; a row then passes as ``pass_no_fallback_face`` (see ``judge``).

    python scripts/drawtext_probe.py --ffmpeg <path to the ffmpeg under test>

Exit status: 0 every row passed, 1 a row failed, 2 the probe refused to run.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import mmap
import os
import platform
import subprocess
import sys
import tempfile
from collections.abc import Callable, Sequence
from pathlib import Path, PurePosixPath

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from comfyui_h3_context.adapters import media_subprocess  # noqa: E402
from comfyui_h3_context.adapters.authoring_fonts import (  # noqa: E402
    AuthoringFontError,
    ResolvedPackagedFont,
    load_packaged_font_manifest,
    resolve_packaged_font,
)

WIDTH = 640
HEIGHT = 160
# One 8-bit grey frame: one byte per pixel.
FRAME_BYTES = WIDTH * HEIGHT
TIMEOUT_SECONDS = 60
ABSENT_PREFIX = "absent-"
TEXT_NAME = "text.txt"
# (row, packaged font asset, text). One Latin and one CJK string.
SAMPLES = (
    ("latin", "h3.font.noto_sans.v1", "Sphinx of black quartz"),
    ("cjk", "h3.font.noto_sans_tc.v1", "中文字幕測試"),
)
PASSING_VERDICTS = frozenset({"pass", "pass_no_fallback_face"})
# The POSIX folders a fallback face could be read from, and the file names that are faces.
FONT_ROOTS = ("/usr/share/fonts", "/usr/local/share/fonts", "~/.fonts", "~/.local/share/fonts")
FONT_SUFFIXES = frozenset(
    {".ttf", ".otf", ".ttc", ".otc", ".pfb", ".pfa", ".pcf", ".woff", ".woff2"}
)

# Runs one FFmpeg argument list in a directory and returns (exit status, standard output).
Runner = Callable[[Sequence[str], Path], tuple[int, bytes]]


def run_ffmpeg(arguments: Sequence[str], cwd: Path) -> tuple[int, bytes]:
    try:
        done = subprocess.run(
            list(arguments),
            cwd=cwd,
            # The map the product's media children get, so the verdict is measured as they run.
            env=media_subprocess._tool_environment(),
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            timeout=TIMEOUT_SECONDS,
            check=False,
        )
    except (OSError, subprocess.TimeoutExpired):
        return -1, b""
    return done.returncode, done.stdout


def count_installed_faces(
    roots: Sequence[str] = FONT_ROOTS, posix: bool = os.name == "posix"
) -> int | None:
    """Count the face files of the system font folders, or `None` when that cannot be known."""

    if not posix:
        return None

    def refuse(error: OSError) -> None:
        raise error

    total = 0
    seen: set[str] = set()
    try:
        for root in roots:
            folder = Path(root).expanduser()
            if not folder.exists():
                continue
            # Links are followed, because a face behind one is still a face FFmpeg can read.
            for directory, children, names in os.walk(folder, onerror=refuse, followlinks=True):
                real = os.path.realpath(directory)
                if real in seen:
                    children.clear()
                    continue
                seen.add(real)
                total += sum(PurePosixPath(name).suffix.lower() in FONT_SUFFIXES for name in names)
    except OSError:
        return None
    return total


def draw_arguments(ffmpeg: str, font_name: str) -> list[str]:
    # The font and the text are relative names, as in the product's render graph, so that no
    # host path has to be escaped inside the filter graph.
    drawtext = (
        f"drawtext=fontfile={font_name}:textfile={TEXT_NAME}:expansion=none"
        ":fontsize=64:fontcolor=white:x=16:y=40"
    )
    return [
        ffmpeg,
        "-nostdin",
        "-hide_banner",
        "-loglevel",
        "error",
        "-f",
        "lavfi",
        "-i",
        f"color=c=black:s={WIDTH}x{HEIGHT}:r=24:d=1",
        "-vf",
        drawtext,
        "-frames:v",
        "1",
        "-f",
        "rawvideo",
        "-pix_fmt",
        "gray",
        "pipe:1",
    ]


def _frame(result: tuple[int, bytes]) -> bytes | None:
    status, output = result
    return output if status == 0 and len(output) == FRAME_BYTES else None


def judge(
    packaged: tuple[int, bytes],
    control: tuple[int, bytes],
    faces_installed: int | None = None,
) -> str:
    # CRITICAL: FFmpeg exits 0 after drawing with a fallback face, so neither an exit status nor a
    # log line ever passes a row.
    # 1. The control's exit status counts only together with the packaged frame and a census of
    #    zero installed faces.
    # 2. A row passes without a control frame only when the host holds no installed face: FFmpeg
    #    then had no other face to read. An unknown count fails closed.
    # 3. Breaking this lets the probe pass on a face FFmpeg never read.
    # 4. Do not relax it by reading FFmpeg's log, or by accepting the exit status alone.
    frame = _frame(packaged)
    if frame is None:
        return "render_failed"
    if len(set(frame)) == 1:
        return "blank_frame"
    fallback = _frame(control)
    if fallback is not None:
        return "equals_control" if fallback == frame else "pass"
    status, output = control
    if faces_installed == 0 and status > 0 and not output:
        return "pass_no_fallback_face"
    return "control_not_rendered"


def _digest(result: tuple[int, bytes]) -> str | None:
    frame = _frame(result)
    return None if frame is None else hashlib.sha256(frame).hexdigest()


def probe(
    ffmpeg: str,
    samples: Sequence[tuple[str, ResolvedPackagedFont, str]],
    runner: Runner = run_ffmpeg,
    faces_installed: int | None = None,
) -> list[dict[str, object]]:
    """Render every sample and its control. A wrong font file raises before FFmpeg runs."""

    # Every face is checked against the manifest (size and SHA-256) before the first process.
    payloads = [face.read_verified_bytes() for _, face, _ in samples]
    rows: list[dict[str, object]] = []
    for (row, face, text), payload in zip(samples, payloads, strict=True):
        # A missing glyph would be drawn as a box, which also differs from the control.
        if not face.covers(text):
            raise AuthoringFontError("font_glyph_unsupported", "the sample exceeds the face")
        with tempfile.TemporaryDirectory() as directory:
            work = Path(directory)
            name = "face" + PurePosixPath(face.package_path).suffix
            (work / name).write_bytes(payload)
            (work / TEXT_NAME).write_bytes(text.encode("utf-8"))
            packaged = runner(draw_arguments(ffmpeg, name), work)
            control = runner(draw_arguments(ffmpeg, ABSENT_PREFIX + name), work)
        rows.append(
            {
                "row": row,
                "font_asset_id": face.font_asset_id,
                "face_sha256": face.file_fingerprint,
                "frame_sha256": _digest(packaged),
                "control_sha256": _digest(control),
                # A control that did not run to an exit has none.
                "control_exit": control[0] if control[0] >= 0 else None,
                "verdict": judge(packaged, control, faces_installed),
            }
        )
    return rows


def packaged_samples() -> list[tuple[str, ResolvedPackagedFont, str]]:
    manifest = load_packaged_font_manifest()
    return [
        (row, resolve_packaged_font(manifest, asset, 400, "normal"), text)
        for row, asset, text in SAMPLES
    ]


def host_facts() -> dict[str, object]:
    return {
        "cpu_count": os.cpu_count(),
        "page_size": mmap.PAGESIZE,
        "libc": " ".join(platform.libc_ver()).strip() or None,
        "machine": platform.machine(),
        "system": platform.system(),
    }


def main(
    argv: Sequence[str] | None = None,
    runner: Runner = run_ffmpeg,
    census: Callable[[], int | None] = count_installed_faces,
) -> int:
    parser = argparse.ArgumentParser(description=(__doc__ or "").partition("\n")[0])
    parser.add_argument("--ffmpeg", required=True, help="the ffmpeg executable under test")
    ffmpeg = Path(parser.parse_args(argv).ffmpeg)
    report: dict[str, object] = {"host": host_facts(), "passed": False}
    status = 2
    if not ffmpeg.is_file():
        report["refused"] = "ffmpeg_not_a_file"
    else:
        faces_installed = census()
        try:
            # Resolved, because each render runs in its own temporary directory.
            rows = probe(str(ffmpeg.resolve()), packaged_samples(), runner, faces_installed)
        except AuthoringFontError as error:
            report["refused"] = error.code
        else:
            report["rows"] = rows
            report["faces_installed"] = faces_installed
            report["passed"] = all(row["verdict"] in PASSING_VERDICTS for row in rows)
            status = 0 if report["passed"] else 1
    print(json.dumps(report, ensure_ascii=True, indent=2, sort_keys=True))
    return status


if __name__ == "__main__":
    sys.exit(main())
