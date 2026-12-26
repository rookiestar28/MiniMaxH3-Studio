"""Guards, digests, exclusive evidence writes and path redaction shared by the apparatus."""

from __future__ import annotations

import hashlib
import json
import os
import re
import stat
import sys
from collections.abc import Iterable
from pathlib import Path
from typing import Any, Final

ROOT: Final = Path(__file__).resolve().parents[2]
PACKAGE: Final = Path(__file__).resolve().parent
# A script names the case it is running here, so that each recorded job carries it.
CASE_VARIABLE: Final = "H3_CONTEXT_CALIBRATION_CASE"


def require(value: object, code: str) -> None:
    if not value:
        raise RuntimeError(code)


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        while chunk := stream.read(1 << 20):
            digest.update(chunk)
    return digest.hexdigest()


def _linked(path: Path) -> bool:
    # GUARD: Python 3.10 has no `Path.is_junction`, and a Windows junction is not a symlink.
    # Dropping the reparse-point test lets a junction carry evidence writes out of the tree.
    try:
        info = os.lstat(path)
    except FileNotFoundError:
        return False
    reparse = getattr(stat, "FILE_ATTRIBUTE_REPARSE_POINT", 0)
    return stat.S_ISLNK(info.st_mode) or bool(getattr(info, "st_file_attributes", 0) & reparse)


def safe_path(path: Path) -> None:
    """Refuse a path outside this tree or behind a link. ``path`` is absolute, not resolved."""
    require(path.resolve().is_relative_to(ROOT), "workspace_boundary")
    for part in (path, *path.parents):
        require(not _linked(part), "linked_workspace_path")
        if part == ROOT:
            break


def write_json(path: Path, value: object) -> None:
    with path.open("x", encoding="utf-8", newline="\n") as stream:
        json.dump(value, stream, indent=2, ensure_ascii=True)
        stream.write("\n")


def read_json(path: Path) -> Any:
    return json.loads(path.read_bytes())


def redact(body: bytes, roots: Iterable[tuple[Path, str]]) -> bytes:
    """Replace every spelling of every root with its label, the longest spelling first."""
    text = body.decode("utf-8", errors="replace")
    labels: dict[str, str] = {}
    for root, label in roots:
        # A drive or filesystem root identifies nobody, and replacing it rewrites every path.
        if root.parent == root:
            continue
        for spelling in (str(root), str(root).replace("\\", "/")):
            for form in (json.dumps(spelling)[1:-1], spelling.replace("\\", "\\\\"), spelling):
                labels.setdefault(form, label)
    flags = re.IGNORECASE if sys.platform == "win32" else 0
    # CRITICAL: longest first. A media directory inside the supplied host, or a repository
    # inside the home directory, must not be left as a half-redacted remainder.
    for form in sorted(labels, key=len, reverse=True):
        text = re.sub(re.escape(form), labels[form], text, flags=flags)
    return text.encode("utf-8")


def apparatus_files() -> list[Path]:
    return sorted(PACKAGE.glob("*.py"))


def apparatus_sha256() -> str:
    """One digest of this package that a Windows and a Linux checkout agree on."""
    rows = {
        path.name: hashlib.sha256(path.read_bytes().replace(b"\r\n", b"\n")).hexdigest()
        for path in apparatus_files()
    }
    encoded = json.dumps(rows, sort_keys=True, separators=(",", ":")).encode("utf-8")
    return "sha256:" + hashlib.sha256(encoded).hexdigest()


def work_directory(evidence: Path, name: str) -> Path:
    """A short scratch name under the tree's ``.tmp``, distinct for each evidence directory."""
    relative = os.path.relpath(evidence, ROOT).replace("\\", "/")
    tag = hashlib.sha256(relative.encode("utf-8")).hexdigest()[:8]
    return ROOT / ".tmp" / f"rq-{name}-{tag}"
