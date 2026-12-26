#!/usr/bin/env python3
"""Require every Linux-only test of the named set to have run.

Tests that need Linux are skipped everywhere else, and a skip does not turn a run red. This reads
the junit report of the backend run on Linux and fails when a test that has to run there is
missing, skipped or failed. The named set is ``tests/fixtures/linux_only_tests.json``.

    python scripts/linux_only_tests.py --junit backend.xml
"""

from __future__ import annotations

import argparse
import json
import sys
import xml.etree.ElementTree as ElementTree
from collections.abc import Callable, Mapping, Sequence
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
NAMED_SET = ROOT / "tests" / "fixtures" / "linux_only_tests.json"
SCHEMA = "h3.linux_only_tests.v1"
# The two containment modes of a Linux host. Some tests can only run in one of them, so the side
# that has to run follows the mode of the job. Any other answer of the probe fails the check.
MODES = ("cgroup_scope", "supervisor")
_GROUPS = ("required", *MODES, "not_required")
_SEVERITY = {"passed": 0, "skipped": 1, "failed": 2}

NamedSet = dict[str, dict[str, tuple[str, ...]]]
Outcomes = dict[str, dict[str, str]]


class NamedSetError(ValueError):
    """The named set cannot be used."""


def load_named_set(path: Path) -> NamedSet:
    """Read the named set as ``{file: {group: names}}`` and check the count of each file."""

    document = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(document, dict) or document.get("schema") != SCHEMA:
        raise NamedSetError("the named set has an unknown schema")
    files = document.get("files")
    if not isinstance(files, dict) or not files:
        raise NamedSetError("the named set lists no file")
    named: NamedSet = {}
    for file, entry in files.items():
        if not isinstance(entry, dict) or set(entry) - {"count", *_GROUPS}:
            raise NamedSetError(f"{file}: the entry has an unknown member")
        groups = {group: tuple(entry.get(group, ())) for group in _GROUPS}
        names = [name for group in _GROUPS for name in groups[group]]
        if len(names) != len(set(names)):
            raise NamedSetError(f"{file}: a name is listed twice")
        if entry.get("count") != len(names):
            raise NamedSetError(f"{file}: the count does not match the {len(names)} listed names")
        named[file] = groups
    return named


def read_report(path: Path, files: Sequence[str]) -> Outcomes:
    """Return ``{file: {name: outcome}}`` for the named files; the worst entry of a name wins."""

    modules = {file.removesuffix(".py").replace("/", "."): file for file in files}
    outcomes: Outcomes = {file: {} for file in files}
    # The report is the one this job has just written.
    for case in ElementTree.parse(path).getroot().iter("testcase"):  # noqa: S314
        classname = case.get("classname", "")
        for module, file in modules.items():
            if classname != module and not classname.startswith(module + "."):
                continue
            prefix = classname[len(module) + 1 :].replace(".", "::")
            name = case.get("name", "")
            name = f"{prefix}::{name}" if prefix else name
            if case.find("failure") is not None or case.find("error") is not None:
                outcome = "failed"
            elif case.find("skipped") is not None:
                outcome = "skipped"
            else:
                outcome = "passed"
            previous = outcomes[file].get(name, "passed")
            outcomes[file][name] = max(previous, outcome, key=_SEVERITY.__getitem__)
    return outcomes


def evaluate(named: NamedSet, outcomes: Mapping[str, Mapping[str, str]], mode: str) -> list[str]:
    """Return what keeps the check from passing; an empty list is a pass."""

    problems: list[str] = []
    if mode not in MODES:
        problems.append(f"unknown containment mode: {mode}")
    for file, groups in named.items():
        seen = outcomes.get(file, {})
        for name in (*groups["required"], *groups.get(mode, ())):
            outcome = seen.get(name, "missing")
            if outcome != "passed":
                problems.append(f"{outcome}: {file}::{name}")
        listed = {name for group in groups.values() for name in group}
        for name in sorted(set(seen) - listed):
            problems.append(f"not in the named set: {file}::{name}")
    return problems


def _probe() -> tuple[str, str]:
    # The product's own probe, in the job step that ran the tests, so that both see one host.
    from comfyui_h3_context.adapters.posix_containment import probe_containment

    capability = probe_containment()
    return capability.mode, capability.reason


def main(
    argv: Sequence[str] | None = None, *, probe: Callable[[], tuple[str, str]] = _probe
) -> int:
    parser = argparse.ArgumentParser(description="Require the Linux-only tests to have run.")
    parser.add_argument("--junit", type=Path, required=True, help="the run's junit report")
    parser.add_argument("--named-set", type=Path, default=NAMED_SET)
    args = parser.parse_args(argv)
    try:
        named = load_named_set(args.named_set)
        outcomes = read_report(args.junit, tuple(named))
    except (OSError, ValueError, ElementTree.ParseError) as error:
        print(f"linux-only tests: cannot check: {error}", file=sys.stderr)
        return 2

    mode, reason = probe()
    seen = [outcome for rows in outcomes.values() for outcome in rows.values()]
    print(
        f"linux-only tests: mode={mode} ({reason}) reported={len(seen)} "
        f"passed={seen.count('passed')} skipped={seen.count('skipped')} "
        f"failed={seen.count('failed')}"
    )
    for file, groups in named.items():
        for other in MODES:
            if other != mode:
                for name in groups[other]:
                    print(f"  needs mode {other}, not required here: {file}::{name}")
    problems = evaluate(named, outcomes, mode)
    for problem in problems:
        print(f"  {problem}", file=sys.stderr)
    if problems:
        print(f"linux-only tests: FAIL ({len(problems)})", file=sys.stderr)
        return 1
    required = sum(len(g["required"]) + len(g.get(mode, ())) for g in named.values())
    print(f"linux-only tests: PASS, {required} required tests ran and passed")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
