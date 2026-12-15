"""A frontend test anchor must be text the public projection keeps.

The public projection rewrites item codes, internal document names and owner notes out of
comments and docstrings. A test that finds its anchor by quoting a comment together with such a
reference therefore passes on the source tree and finds nothing in the public tree: the lookup
returns -1, the slice is empty and the public CI fails while the source tree is green. This rule
refuses a one-line string literal in a frontend test in which a comment opener comes before a
reference, so the defect fails the backend stage before a candidate is projected.
"""

from __future__ import annotations

import re
from pathlib import Path

from scripts.public_redaction import REFERENCE

ROOT = Path(__file__).resolve().parents[1]
TESTS = ROOT / "frontend" / "tests"
SUFFIXES = frozenset({".ts", ".tsx", ".js", ".mjs"})

# CRITICAL: a literal is read on one physical line only. Pairing the closing backtick of one
# multi-line template literal with the opening backtick of the next produced false hits on the
# ordinary code between them, so a template literal that spans lines is not scanned as a whole.
# The `//` opener must not follow a colon, or every URL that carries a reference in its path
# would be refused.
LITERAL = re.compile(r"""\"((?:\\.|[^\"\\\n])*)\"|'((?:\\.|[^'\\\n])*)'|`((?:\\.|[^`\\\n])*)`""")
OPENER = re.compile(r"/\*|<!--|(?<!:)//")

# An exception is a (path, line) pair with the reason it may quote rewritten text. The table is
# empty on purpose: a new entry needs a reviewed reason, and an entry that no longer matches a
# literal is itself refused as stale.
ALLOWED: dict[tuple[str, int], str] = {}


def findings(text: str) -> list[tuple[int, str]]:
    """Return (line, literal) for each one-line literal with an opener before a reference."""
    found: list[tuple[int, str]] = []
    for number, line in enumerate(text.split("\n"), 1):
        for match in LITERAL.finditer(line):
            body = next(group for group in match.groups() if group is not None)
            if any(
                OPENER.search(body[: reference.start()]) for reference in REFERENCE.finditer(body)
            ):
                found.append((number, body))
    return found


def test_frontend_test_literals_never_quote_rewritten_comment_text() -> None:
    files = sorted(path for path in TESTS.rglob("*") if path.suffix in SUFFIXES and path.is_file())
    assert len(files) > 100, "the frontend test tree was not found; scanning nothing proves nothing"
    problems: list[str] = []
    seen: set[tuple[str, int]] = set()
    for path in files:
        relative = path.relative_to(ROOT).as_posix()
        for number, body in findings(path.read_text(encoding="utf-8", errors="replace")):
            if (relative, number) in ALLOWED:
                seen.add((relative, number))
                continue
            problems.append(f"{relative}:{number}: {body[:80]!r}")
    assert not problems, (
        "These literals quote comment text that the public projection rewrites, so the same "
        "test would find nothing in the public tree. Anchor on text the projection keeps (no "
        "item code, document name or owner note):\n" + "\n".join(problems)
    )
    stale = sorted(set(ALLOWED) - seen)
    assert not stale, f"stale exceptions that match no literal: {stale}"


def test_rule_refuses_the_defective_shapes() -> None:
    line = 'const START = "/* The block rules (M99-11).";\n'
    assert findings(line) == [(1, "/* The block rules (M99-11).")]
    assert [number for number, _ in findings("a\n  const x = '<!-- note HC-999';\n")] == [2]
    assert [number for number, _ in findings('const y = "// RM-999 stop";\n')] == [1]
    assert [number for number, _ in findings("const z = `/* rules (M99-11) ${name}`;\n")] == [1]


def test_rule_accepts_text_the_projection_keeps() -> None:
    assert findings('const START = "/* The block rules";\n') == []
    assert findings('const URL = "https://example.invalid/M99-11/file.json";\n') == []
    assert findings('const NAME = "M99-11-fixture";\n') == []
    assert findings('const NOTE = "rules (M99-11)";\n') == []


def test_a_template_literal_that_spans_lines_is_not_one_literal() -> None:
    text = "const a = `\n// M99-11 sample\n`;\nconst b = `x`;\n"
    assert findings(text) == []
