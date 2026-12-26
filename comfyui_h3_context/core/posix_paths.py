"""One recognizer of POSIX absolute paths for every redaction site.

IMPORTANT: this lives in a module of its own on purpose. ``core/safe_paths.py`` looks like its home,
but that file is part of the renderer-qualified implementation set: editing it revokes both renderer
profiles.

A POSIX path has no drive letter, so it is recognized where it starts and by one of two marks:

- a filesystem root name followed by ``/``; or
- one to 32 directories and a file name with a model, media or text extension, which catches a
  file under a directory of the user's own.

It starts only where the slash does not follow a letter, a digit, ``_``, ``/``, ``<``, ``.``,
``-`` or ``~``. That is what leaves prompt grammar (``<d>``/``</d>``, ``16/9``, time codes), URLs,
relative paths and this product's own routes alone. Text written without spaces, as in Chinese,
still starts a path under a filesystem root name.

The second mark has one more condition: its first slash does not follow a kana, Han or Hangul
letter. Such a slash separates two words, as in a relative path written in one of those languages,
and refusing it stopped users from naming their own files. What this lets through is a private
directory outside the known roots written directly against such a letter; punctuation, the
full-width forms included, still starts a path.

The frontend carries the same expression in ``contracts/posixPathPattern.ts``, and one case table is
read by the tests of both. Change the two together.
"""

from __future__ import annotations

import re

# Valid in Python and in JavaScript; always compiled without regard to case.
# CRITICAL: keep the run of segments bounded. Every slash can start a match, so an unlimited run
# makes a failing search quadratic in the text: a 64 KiB prompt of "/:" held a request for seconds.
POSIX_ABSOLUTE_PATH = (
    r"(?<![A-Za-z0-9_/<.~-])/"
    r"(?:(?:home|mnt|tmp|var|Users|private|workspace|root|opt|srv|data|media|usr|etc|run|Volumes|"
    r"nfs|content|scratch)/[^\s,;]*"
    # GUARD: this branch only; a named root is private wherever it starts. Keep CJK punctuation and
    # the full-width forms (U+3000-303F, U+FF00-FFEF) out of the class, or a path written after a
    # full-width colon or bracket is no longer found.
    r"|(?<![\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff\uac00-\ud7af]/)"
    r"(?:[^/\s\"'`<>|,;]+/){1,32}[^/\s\"'`<>|,;]*"
    r"\.(?:safetensors|gguf|ckpt|pt|pth|onnx|bin|json|png|jpg|jpeg|webp|gif|mp4|webm|mov|mkv|wav|"
    r"flac|mp3|txt|log|yaml|yml|toml|py)(?![A-Za-z0-9_]))"
)

_COMPILED = re.compile(POSIX_ABSOLUTE_PATH, re.IGNORECASE)


def contains_posix_path(text: str) -> bool:
    """Whether the text holds a POSIX absolute path."""

    return _COMPILED.search(text) is not None


__all__ = ["POSIX_ABSOLUTE_PATH", "contains_posix_path"]
