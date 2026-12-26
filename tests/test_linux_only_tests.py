"""The check that the Linux-only tests of the named set really ran.

The named set itself is checked here against the test sources, so that a renamed or added test
shows up on every system and not only in the Linux job.
"""

from __future__ import annotations

import ast
import json
import xml.etree.ElementTree as ElementTree
from pathlib import Path

import pytest

from scripts import linux_only_tests as check

ROOT = Path(__file__).resolve().parents[1]
# Written out so that the gate sees which test files this module reads.
MEMBER_FILES = (
    "tests/test_media_runtime_posix_discovery.py",
    "tests/test_posix_exec_pin.py",
    "tests/test_posix_exec_pin_stamp_wait.py",
    "tests/test_posix_job_supervisor.py",
    "tests/test_posix_media_read_pin.py",
    "tests/test_posix_render_job.py",
)


def _named() -> check.NamedSet:
    return check.load_named_set(check.NAMED_SET)


def _report(
    path: Path, named: check.NamedSet, mode: str, changed: dict[tuple[str, str], str | None]
) -> Path:
    """A junit report of a run in ``mode``; ``changed`` alters or removes single entries."""

    suite = ElementTree.Element("testsuite")
    for file, groups in named.items():
        module = file.removesuffix(".py").replace("/", ".")
        for group, names in groups.items():
            for name in names:
                ran = group in ("required", mode)
                outcome = changed.get((file, name), "passed" if ran else "skipped")
                if outcome is None:
                    continue
                case = ElementTree.SubElement(suite, "testcase", classname=module, name=name)
                if outcome != "passed":
                    ElementTree.SubElement(case, outcome)
    ElementTree.ElementTree(suite).write(path, encoding="utf-8")
    return path


def _first(named: check.NamedSet, group: str) -> tuple[str, str]:
    return next((file, groups[group][0]) for file, groups in named.items() if groups[group])


def test_the_named_set_covers_every_test_function_of_its_files() -> None:
    named = _named()
    assert tuple(sorted(named)) == MEMBER_FILES
    for file, groups in named.items():
        tree = ast.parse((ROOT / file).read_text(encoding="utf-8"))
        written = {
            node.name
            for node in ast.walk(tree)
            if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef))
            and node.name.startswith("test_")
        }
        listed = {name.split("[", 1)[0] for names in groups.values() for name in names}
        assert listed == written, file


@pytest.mark.parametrize("mode", check.MODES)
def test_a_complete_run_passes_in_either_mode(tmp_path: Path, mode: str) -> None:
    named = _named()
    outcomes = check.read_report(_report(tmp_path / "r.xml", named, mode, {}), tuple(named))
    assert check.evaluate(named, outcomes, mode) == []


@pytest.mark.parametrize(
    ("outcome", "word"),
    [(None, "missing"), ("skipped", "skipped"), ("failure", "failed"), ("error", "failed")],
)
def test_a_required_test_that_did_not_pass_fails(
    tmp_path: Path, outcome: str | None, word: str
) -> None:
    named = _named()
    file, name = _first(named, "required")
    report = _report(tmp_path / "r.xml", named, "supervisor", {(file, name): outcome})
    outcomes = check.read_report(report, tuple(named))
    assert check.evaluate(named, outcomes, "supervisor") == [f"{word}: {file}::{name}"]


@pytest.mark.parametrize("mode", check.MODES)
def test_the_side_of_the_mode_is_required_and_the_other_is_not(tmp_path: Path, mode: str) -> None:
    named = _named()
    other = next(value for value in check.MODES if value != mode)
    file, name = _first(named, mode)
    report = _report(tmp_path / "r.xml", named, mode, {(file, name): "skipped"})
    outcomes = check.read_report(report, tuple(named))
    assert check.evaluate(named, outcomes, mode) == [f"skipped: {file}::{name}"]
    # The same report read in the other mode requires the other side, which it skipped.
    assert all(
        problem.startswith("skipped: ") for problem in check.evaluate(named, outcomes, other)
    )
    assert check.evaluate(named, outcomes, other)


def test_an_unknown_mode_fails(tmp_path: Path) -> None:
    named = _named()
    report = _report(tmp_path / "r.xml", named, "supervisor", {})
    outcomes = check.read_report(report, tuple(named))
    assert "unknown containment mode: unavailable" in check.evaluate(named, outcomes, "unavailable")


def test_a_test_the_named_set_does_not_list_fails(tmp_path: Path) -> None:
    named = _named()
    report = _report(tmp_path / "r.xml", named, "supervisor", {})
    tree = ElementTree.parse(report)  # noqa: S314
    ElementTree.SubElement(
        tree.getroot(), "testcase", classname="tests.test_posix_media_read_pin", name="test_new"
    )
    tree.write(report, encoding="utf-8")
    outcomes = check.read_report(report, tuple(named))
    assert check.evaluate(named, outcomes, "supervisor") == [
        "not in the named set: tests/test_posix_media_read_pin.py::test_new"
    ]


def test_a_count_that_does_not_match_the_names_is_refused(tmp_path: Path) -> None:
    document = json.loads(check.NAMED_SET.read_text(encoding="utf-8"))
    document["files"]["tests/test_posix_media_read_pin.py"]["count"] += 1
    path = tmp_path / "named.json"
    path.write_text(json.dumps(document), encoding="utf-8")
    with pytest.raises(check.NamedSetError, match="count does not match"):
        check.load_named_set(path)


def test_the_command_reports_pass_fail_and_cannot_check(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    named = _named()
    file, name = _first(named, "required")
    probe = lambda: ("supervisor", "user_manager_unavailable")  # noqa: E731

    complete = _report(tmp_path / "complete.xml", named, "supervisor", {})
    assert check.main(["--junit", str(complete)], probe=probe) == 0
    assert "PASS" in capsys.readouterr().out

    short = _report(tmp_path / "short.xml", named, "supervisor", {(file, name): "skipped"})
    assert check.main(["--junit", str(short)], probe=probe) == 1
    assert f"skipped: {file}::{name}" in capsys.readouterr().err

    assert check.main(["--junit", str(tmp_path / "absent.xml")], probe=probe) == 2
    assert "cannot check" in capsys.readouterr().err
