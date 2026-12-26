"""The drawtext probe's judgement, with a stand-in runner: no FFmpeg process is started."""

from __future__ import annotations

import dataclasses
import json
import os
import sys
from collections.abc import Callable, Iterator, Sequence
from pathlib import Path
from typing import Any

import pytest

from comfyui_h3_context.adapters import media_subprocess
from comfyui_h3_context.adapters.authoring_fonts import AuthoringFontError, ResolvedPackagedFont
from comfyui_h3_context.core.media_host_class import HostClass, running_host_class
from scripts import drawtext_probe

DRAWN = b"\x00" * (drawtext_probe.FRAME_BYTES - 1) + b"\xff"
FALLBACK = b"\xff" + b"\x00" * (drawtext_probe.FRAME_BYTES - 1)
BLANK = b"\x00" * drawtext_probe.FRAME_BYTES


class StandInRunner:
    """Answers by whether the filter graph names the absent font file."""

    def __init__(self, packaged: tuple[int, bytes], control: tuple[int, bytes]) -> None:
        self.packaged = packaged
        self.control = control
        self.calls: list[tuple[list[str], dict[str, bytes]]] = []

    def __call__(self, arguments: Sequence[str], cwd: Path) -> tuple[int, bytes]:
        files = {path.name: path.read_bytes() for path in cwd.iterdir()}
        self.calls.append((list(arguments), files))
        graph = arguments[arguments.index("-vf") + 1]
        absent = f"fontfile={drawtext_probe.ABSENT_PREFIX}"
        return self.control if absent in graph else self.packaged


def samples() -> list[tuple[str, ResolvedPackagedFont, str]]:
    return drawtext_probe.packaged_samples()


def verdicts(packaged: tuple[int, bytes], control: tuple[int, bytes]) -> list[object]:
    runner = StandInRunner(packaged, control)
    return [row["verdict"] for row in drawtext_probe.probe("ffmpeg", samples(), runner)]


def test_frames_that_differ_from_the_control_pass() -> None:
    assert verdicts((0, DRAWN), (0, FALLBACK)) == ["pass", "pass"]


def test_frames_equal_to_the_control_fail_even_with_exit_status_zero() -> None:
    assert verdicts((0, DRAWN), (0, DRAWN)) == ["equals_control", "equals_control"]


@pytest.mark.parametrize(
    ("packaged", "control", "verdict"),
    [
        ((1, DRAWN), (0, FALLBACK), "render_failed"),
        ((0, DRAWN[:-1]), (0, FALLBACK), "render_failed"),
        ((0, BLANK), (0, FALLBACK), "blank_frame"),
        ((0, DRAWN), (1, b""), "control_not_rendered"),
    ],
)
def test_a_render_without_both_frames_never_passes(
    packaged: tuple[int, bytes], control: tuple[int, bytes], verdict: str
) -> None:
    assert verdicts(packaged, control) == [verdict, verdict]


def test_each_sample_renders_the_verified_face_and_then_the_absent_one() -> None:
    runner = StandInRunner((0, DRAWN), (0, FALLBACK))
    chosen = samples()
    drawtext_probe.probe("ffmpeg", chosen, runner)

    assert len(runner.calls) == 2 * len(chosen)
    for index, (_, face, text) in enumerate(chosen):
        (packaged, files), (control, control_files) = runner.calls[2 * index : 2 * index + 2]
        name = "face" + Path(face.package_path).suffix
        assert files[name] == face.read_verified_bytes()
        assert files[drawtext_probe.TEXT_NAME] == text.encode("utf-8")
        assert control_files == files
        assert drawtext_probe.ABSENT_PREFIX + name not in control_files
        differing = [pair for pair in zip(packaged, control, strict=True) if pair[0] != pair[1]]
        assert differing == [
            (
                packaged[packaged.index("-vf") + 1],
                control[control.index("-vf") + 1],
            )
        ]
        assert f"fontfile={name}:" in differing[0][0]
        assert f"fontfile={drawtext_probe.ABSENT_PREFIX}{name}:" in differing[0][1]


def test_the_samples_are_one_latin_and_one_cjk_string_the_faces_cover() -> None:
    chosen = samples()
    assert [row for row, _, _ in chosen] == ["latin", "cjk"]
    assert chosen[0][2].isascii()
    assert any("一" <= character <= "鿿" for character in chosen[1][2])
    assert all(face.covers(text) for _, face, text in chosen)


def test_a_wrong_font_file_is_refused_before_the_runner(tmp_path: Path) -> None:
    latin, cjk = samples()
    row, face, text = cjk
    payload = bytearray(face.read_verified_bytes())
    payload[-1] ^= 0x01
    tampered = tmp_path / "tampered.otf"
    tampered.write_bytes(payload)
    runner = StandInRunner((0, DRAWN), (0, FALLBACK))

    # The second face is the wrong one: the first must not be rendered either.
    with pytest.raises(AuthoringFontError) as refused:
        drawtext_probe.probe(
            "ffmpeg",
            [latin, (row, dataclasses.replace(face, _filesystem_path=tampered), text)],
            runner,
        )

    assert refused.value.code == "font_artifact_hash_mismatch"
    assert runner.calls == []


def test_the_command_reports_each_row_and_exits_by_the_verdicts(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    ffmpeg = tmp_path / "ffmpeg"
    ffmpeg.write_bytes(b"")

    passing = StandInRunner((0, DRAWN), (0, FALLBACK))
    assert drawtext_probe.main(["--ffmpeg", str(ffmpeg)], passing) == 0
    report = json.loads(capsys.readouterr().out)
    assert report["passed"] is True
    assert [row["verdict"] for row in report["rows"]] == ["pass", "pass"]
    assert report["host"]["page_size"] > 0
    assert str(tmp_path) not in json.dumps(report)

    failing = StandInRunner((0, DRAWN), (0, DRAWN))
    assert drawtext_probe.main(["--ffmpeg", str(ffmpeg)], failing) == 1
    assert json.loads(capsys.readouterr().out)["passed"] is False


def test_the_command_refuses_a_missing_executable(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    runner = StandInRunner((0, DRAWN), (0, FALLBACK))
    assert drawtext_probe.main(["--ffmpeg", str(tmp_path / "absent")], runner) == 2
    assert json.loads(capsys.readouterr().out)["refused"] == "ffmpeg_not_a_file"
    assert runner.calls == []


NO_FACE_CONTROL = (254, b"")


def no_face_verdicts(
    packaged: tuple[int, bytes], control: tuple[int, bytes], faces_installed: int | None
) -> list[object]:
    runner = StandInRunner(packaged, control)
    rows = drawtext_probe.probe("ffmpeg", samples(), runner, faces_installed)
    return [row["verdict"] for row in rows]


def test_a_host_with_no_installed_face_passes_by_its_failed_control(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    ffmpeg = tmp_path / "ffmpeg"
    ffmpeg.write_bytes(b"")
    runner = StandInRunner((0, DRAWN), NO_FACE_CONTROL)

    assert drawtext_probe.main(["--ffmpeg", str(ffmpeg)], runner, lambda: 0) == 0

    report = json.loads(capsys.readouterr().out)
    assert report["passed"] is True
    assert report["faces_installed"] == 0
    assert [row["verdict"] for row in report["rows"]] == ["pass_no_fallback_face"] * 2
    assert [row["control_exit"] for row in report["rows"]] == [254, 254]
    assert [row["control_sha256"] for row in report["rows"]] == [None, None]


@pytest.mark.parametrize("faces_installed", [1, None])
def test_a_failed_control_stays_a_failure_unless_no_face_is_installed(
    tmp_path: Path, capsys: pytest.CaptureFixture[str], faces_installed: int | None
) -> None:
    ffmpeg = tmp_path / "ffmpeg"
    ffmpeg.write_bytes(b"")
    runner = StandInRunner((0, DRAWN), NO_FACE_CONTROL)

    assert drawtext_probe.main(["--ffmpeg", str(ffmpeg)], runner, lambda: faces_installed) == 1

    report = json.loads(capsys.readouterr().out)
    assert [row["verdict"] for row in report["rows"]] == ["control_not_rendered"] * 2


@pytest.mark.parametrize("control", [(-1, b""), (-9, b""), (0, b""), (254, b"x"), (254, DRAWN)])
def test_only_a_completed_failing_control_with_no_output_counts(
    control: tuple[int, bytes],
) -> None:
    assert no_face_verdicts((0, DRAWN), control, 0) == ["control_not_rendered"] * 2


@pytest.mark.parametrize(
    ("packaged", "verdict"),
    [
        ((1, DRAWN), "render_failed"),
        ((0, BLANK), "blank_frame"),
        ((0, DRAWN[:-1]), "render_failed"),
    ],
)
def test_the_packaged_render_is_judged_before_the_census(
    packaged: tuple[int, bytes], verdict: str
) -> None:
    assert no_face_verdicts(packaged, NO_FACE_CONTROL, 0) == [verdict] * 2


def test_a_control_frame_decides_whatever_the_census_says() -> None:
    assert no_face_verdicts((0, DRAWN), (0, FALLBACK), 0) == ["pass", "pass"]
    assert no_face_verdicts((0, DRAWN), (0, DRAWN), 0) == ["equals_control"] * 2


def font_tree(root: Path) -> Path:
    (root / "deep").mkdir(parents=True)
    for suffix in sorted(drawtext_probe.FONT_SUFFIXES):
        (root / "deep" / f"face{suffix}").write_bytes(b"")
    (root / "UPPER.TTF").write_bytes(b"")
    (root / "fonts.conf").write_bytes(b"")
    (root / "readme.txt").write_bytes(b"")
    return root


def test_the_census_counts_face_files_only(tmp_path: Path) -> None:
    tree = font_tree(tmp_path / "fonts")
    empty = tmp_path / "empty"
    empty.mkdir()
    count = drawtext_probe.count_installed_faces

    assert count((str(tree),), True) == len(drawtext_probe.FONT_SUFFIXES) + 1
    assert count((str(empty), str(tmp_path / "missing")), True) == 0


def test_the_census_is_unknown_when_it_cannot_be_taken(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    tree = font_tree(tmp_path / "fonts")
    assert drawtext_probe.count_installed_faces((str(tree),), False) is None

    def unreadable(*_: object, onerror: Callable[[OSError], None], **__: object) -> Iterator[Any]:
        onerror(PermissionError("unreadable"))
        yield from ()

    monkeypatch.setattr(os, "walk", unreadable)
    assert drawtext_probe.count_installed_faces((str(tree),), True) is None


def test_the_report_names_no_font_folder_and_no_path(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    ffmpeg = tmp_path / "ffmpeg"
    ffmpeg.write_bytes(b"")
    tree = font_tree(tmp_path / "fonts")
    runner = StandInRunner((0, DRAWN), NO_FACE_CONTROL)

    drawtext_probe.main(
        ["--ffmpeg", str(ffmpeg)],
        runner,
        lambda: drawtext_probe.count_installed_faces((str(tree),), True),
    )

    text = capsys.readouterr().out
    assert json.loads(text)["faces_installed"] == len(drawtext_probe.FONT_SUFFIXES) + 1
    for leaked in (str(tmp_path), tmp_path.name, "deep", "/usr/share", ".fonts"):
        assert leaked not in text


def test_the_ffmpeg_child_gets_the_closed_environment_of_the_product(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    # The base interpreter, not the venv launcher: the launcher adds __PYVENV_LAUNCHER__.
    interpreter = getattr(sys, "_base_executable", sys.executable)
    # Names only: a server variable's value must never reach a test log. The one value read is the
    # variable Windows on ARM64 itself gives a new process.
    child = (
        "import json, os, sys, sysconfig; sys.stdout.write(json.dumps("
        "[sorted(os.environ), os.environ.get('PROCESSOR_ARCHITECTURE'), sysconfig.get_platform()]))"
    )
    monkeypatch.setenv("H3_TEST_SERVER_SECRET", "must-not-reach-a-tool")
    monkeypatch.setenv("PROCESSOR_ARCHITECTURE", "H3_PARENT_VALUE")

    status, output = drawtext_probe.run_ffmpeg([interpreter, "-I", "-c", child], tmp_path)

    assert status == 0
    listed, architecture, build = json.loads(output)
    names = {name.upper() for name in listed}
    # IMPORTANT: that one name is admitted on windows-arm64 only; its value must be the child's own.
    added = {"PROCESSOR_ARCHITECTURE"} if running_host_class() is HostClass.WINDOWS_ARM64 else set()
    assert names - added == {name.upper() for name in media_subprocess._tool_environment()}
    if added & names:
        assert architecture == {"win-arm64": "ARM64", "win-amd64": "AMD64"}[build]
    assert "H3_TEST_SERVER_SECRET" not in names and "PATH" in {name.upper() for name in os.environ}
