"""The run's inputs: command-line arguments, carried to each phase child in its environment."""

from __future__ import annotations

import argparse
import os
import re
from collections.abc import Mapping
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Final

from scripts.render_qualification.common import ROOT

PREFIX: Final = "H3_QUAL_"
_PATHS: Final = (
    "evidence",
    "venv",
    "ffmpeg",
    "ffprobe",
    "comfyui_root",
    "corpus",
    "planner_helpers",
    "lease_helpers",
    "import_helpers",
)
_DIGESTS: Final = ("ffmpeg_sha256", "ffprobe_sha256")
_TEXTS: Final = ("build_marker", "license_marker", "license_spdx")
_HELP: Final = {
    "evidence": "directory inside this tree that receives receipts, logs and reports",
    "venv": "virtual environment inside this tree that runs every phase (default: .venv)",
    "ffmpeg": "the renderer executable",
    "ffprobe": "the probe executable",
    "comfyui_root": "ComfyUI checkout that supplies the external type inputs; read only",
    "corpus": "tracked composition fixture whose `snapshot` seeds the corpus",
    "planner_helpers": "tracked test module that offers `_snapshot_wire`",
    "lease_helpers": "tracked test module that offers `image_bound` and `ImageFactory`",
    "import_helpers": "tracked test module that offers the generated-output import helpers",
    "ffmpeg_sha256": "expected digest of the renderer, 64 hex digits",
    "ffprobe_sha256": "expected digest of the probe, 64 hex digits",
    "build_marker": "text the renderer's version output must contain",
    "license_marker": "text the renderer's license output must contain",
    "license_spdx": "license identifier recorded for that license text",
}


@dataclass(frozen=True, kw_only=True)
class Settings:
    evidence: Path
    venv: Path
    ffmpeg: Path
    ffmpeg_sha256: str
    ffprobe: Path
    ffprobe_sha256: str
    comfyui_root: Path
    corpus: Path
    planner_helpers: Path
    lease_helpers: Path
    import_helpers: Path
    build_marker: str
    license_marker: str
    license_spdx: str
    media_dir: Path | None = None
    e2e_port: int | None = None

    @property
    def ffmpeg_fingerprint(self) -> str:
        return "sha256:" + self.ffmpeg_sha256

    @property
    def ffprobe_fingerprint(self) -> str:
        return "sha256:" + self.ffprobe_sha256

    def media_claim(self) -> dict[str, str]:
        """The path-free part of the media inputs, frozen before the run."""
        return {name: getattr(self, name) for name in (*_DIGESTS, *_TEXTS)}

    def redaction_roots(self) -> tuple[tuple[Path, str], ...]:
        # Each executable's own directory always, and a wider media directory when one is named:
        # a tool outside the named directory must not keep its path.
        media = [self.ffmpeg.parent, self.ffprobe.parent]
        if self.media_dir:
            media.append(self.media_dir)
        return (
            (ROOT, "<repository>"),
            (self.comfyui_root, "<supplied-host>"),
            *((path, "<qualified-media>") for path in media),
            (Path.home(), "<user-home>"),
        )

    def to_environment(self) -> dict[str, str]:
        names = (*_PATHS, *_DIGESTS, *_TEXTS, "media_dir", "e2e_port")
        return {
            PREFIX + name.upper(): str(getattr(self, name))
            for name in names
            if getattr(self, name) is not None
        }

    @classmethod
    def from_environment(cls, environment: Mapping[str, str] | None = None) -> Settings:
        source = os.environ if environment is None else environment
        values: dict[str, Any] = {name: Path(source[PREFIX + name.upper()]) for name in _PATHS}
        values.update({name: source[PREFIX + name.upper()] for name in (*_DIGESTS, *_TEXTS)})
        media = source.get(PREFIX + "MEDIA_DIR")
        port = source.get(PREFIX + "E2E_PORT")
        return cls(
            **values,
            media_dir=Path(media) if media else None,
            e2e_port=int(port) if port else None,
        )


def _absolute(value: str) -> Path:
    # Absolute but not resolved: `safe_path` has to see a link to refuse it.
    return Path(os.path.abspath(value))


def _digest(value: str) -> str:
    if re.fullmatch(r"[0-9a-f]{64}", value) is None:
        raise argparse.ArgumentTypeError("expected 64 lowercase hex digits")
    return value


def _text(value: str) -> str:
    if not value.strip():
        raise argparse.ArgumentTypeError("expected non-empty text")
    return value


def add_arguments(parser: argparse.ArgumentParser) -> None:
    for name in _PATHS:
        flag = "--" + name.replace("_", "-")
        if name == "venv":
            parser.add_argument(flag, type=_absolute, default=ROOT / ".venv", help=_HELP[name])
        else:
            parser.add_argument(flag, type=_absolute, required=True, help=_HELP[name])
    for name in _DIGESTS:
        flag = "--" + name.replace("_", "-")
        parser.add_argument(flag, type=_digest, required=True, help=_HELP[name])
    for name in _TEXTS:
        flag = "--" + name.replace("_", "-")
        parser.add_argument(flag, type=_text, required=True, help=_HELP[name])
    parser.add_argument(
        "--media-dir",
        type=_absolute,
        help="wider directory to redact as the media runtime, besides each executable's own",
    )
    parser.add_argument("--e2e-port", type=int, help="free port for the browser raster phase")


def from_arguments(arguments: argparse.Namespace) -> Settings:
    names = (*_PATHS, *_DIGESTS, *_TEXTS, "media_dir", "e2e_port")
    return Settings(**{name: getattr(arguments, name) for name in names})
