"""Pure checks of the tracked renderer qualification apparatus; nothing here renders.

The reports used are the packaged Windows subject with synthetic changes. They grant no native
evidence.
"""

from __future__ import annotations

import argparse
import copy
import importlib
import json
import re
from collections import Counter
from enum import Enum
from pathlib import Path
from types import SimpleNamespace
from typing import Any, Final

import pytest
from test_renderer_qualification_subjects import _source_report

from comfyui_h3_context.adapters import authoring_renderer_qualification as qualification
from comfyui_h3_context.adapters.authoring_render_service import RenderServiceError
from comfyui_h3_context.core.av_reconstruction import qualified_av_limits
from comfyui_h3_context.core.canonical import canonical_fingerprint
from comfyui_h3_context.core.composition_contract import (
    MAX_CLIPS,
    MAX_LANDMARKS_PER_ASSET,
    NLE_OPERATION_IDS,
    WIPE_KINDS,
    decode_public_snapshot,
    public_snapshot_fingerprint,
)
from comfyui_h3_context.core.media_host_class import HostClass
from scripts.render_qualification import (
    assemble_qualification,
    calibrate,
    cases,
    common,
    compare,
    frame_marks,
    install,
    issue,
    long_run,
    platform_session,
    prepare,
    run_phase,
    settings,
    title_browser,
    wide_edits,
)

_DRIVE_PATH = re.compile(r"(?<![A-Za-z0-9])[A-Za-z]:[\\/]")
_ITEM_CODE = re.compile(r"[Mm]\d{2}|(?<![A-Za-z])[Mm]\d+[-_]\d")


def _digest(character: str) -> str:
    return "sha256:" + character * 64


def _arguments(tmp_path: Path) -> list[str]:
    host = tmp_path / "host"
    media = host / "media"
    values = {
        "--evidence": tmp_path / "evidence",
        "--ffmpeg": media / "ffmpeg",
        "--ffprobe": media / "ffprobe",
        "--comfyui-root": host,
        "--corpus": tmp_path / "corpus.json",
        "--planner-helpers": tmp_path / "planner.py",
        "--lease-helpers": tmp_path / "leases.py",
        "--import-helpers": tmp_path / "imports.py",
        "--ffmpeg-sha256": "a" * 64,
        "--ffprobe-sha256": "b" * 64,
        "--build-marker": "build",
        "--license-marker": "license",
        "--license-spdx": "GPL-3.0-or-later",
    }
    return [part for flag, value in values.items() for part in (flag, str(value))]


def _parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser()
    settings.add_arguments(parser)
    return parser


def _report(host: HostClass) -> dict[str, Any]:
    report = _source_report()
    report["implementation"] = qualification.profile_implementation_fingerprints(host)
    return report


def _passing_comparison() -> dict[str, Any]:
    return {
        "schema": compare.COMPARISON_SCHEMA,
        "status": "PASS",
        "mismatches": [],
        "hostClass": HostClass.WINDOWS_X86_64.value,
        "apparatusSha256": common.apparatus_sha256(),
        "acceptedFingerprint": qualification._ACCEPTED_EVIDENCE,
    }


def test_the_package_carries_no_host_path_or_work_item_code() -> None:
    sources = common.apparatus_files()
    assert {path.name for path in sources} >= {"run_phase.py", "prepare.py", "issue.py"}
    for path in sources:
        text = path.read_text(encoding="utf-8")
        assert not _DRIVE_PATH.search(text), path.name
        assert not _ITEM_CODE.search(text), path.name
        assert not _ITEM_CODE.search(path.name), path.name


def test_every_module_of_the_package_imports() -> None:
    # The phases run as scripts on a qualification host; an import that no longer resolves must
    # fail here instead. The scan of top-level scripts does not reach this package.
    for path in common.apparatus_files():
        if path.stem != "__init__":
            importlib.import_module(f"scripts.render_qualification.{path.stem}")


def test_the_assembled_report_is_checked_by_the_loader_as_admission_checks_it() -> None:
    report = _report(HostClass.WINDOWS_X86_64)
    assemble_qualification.check_report(report, report["implementation"])
    del report["title_rendering"]
    # A refusal of the report, never a TypeError from a call the loader no longer accepts.
    with pytest.raises(ValueError):
        assemble_qualification.check_report(report, report["implementation"])


def test_the_case_lists_are_the_ones_the_packaged_subject_records() -> None:
    accepted = _source_report()
    commands = [name for part in cases.COMMAND_PARTS for name in part.split()]
    assert sorted(commands) == sorted(NLE_OPERATION_IDS)
    titles = [name for name, _, _ in cases.TITLE_CASES]
    wipes = [f"{kind}-{rotation}" for kind in WIPE_KINDS for rotation in (0, 1)]
    rasters = [*cases.RASTER_CASES, *wipes, *titles]
    assert len(rasters) == len(set(rasters))
    assert set(rasters) == set(accepted["raster_rows"])
    assert set(cases.SOURCE_CASES) == set(accepted["source_rows"])
    assert cases.SERVICE_ROW_CASES == tuple(row["case"] for row in accepted["native_service_rows"])


def test_the_long_rows_are_receipted_before_a_subject_can_be_issued() -> None:
    assert cases.PHASES.index("long-run") < cases.PHASES.index("qualified")
    args, _, outputs, _ = run_phase.configuration("long-run", Path("evidence"))
    assert (args, outputs) == (["long_run.py"], [cases.LONG_RUN_REPORT])
    rates = [rate for _, rate, _ in cases.LONG_RUN_CASES]
    lengths = [frames for _, _, frames in cases.LONG_RUN_CASES]
    assert rates[0] == 24 and lengths[0] > 400
    assert rates[1] in (30, 60) and lengths[1] == MAX_LANDMARKS_PER_ASSET
    # A source longer than the product admits is refused before anything renders.
    limit_ms = qualified_av_limits().max_duration_ms_per_segment
    assert all(frames * 1000 <= rate * limit_ms for _, rate, frames in cases.LONG_RUN_CASES)


def test_a_long_row_is_composed_at_the_contracts_frame_rate() -> None:
    lengths = [
        cases.long_run_output_frames(rate, frames) for _, rate, frames in cases.LONG_RUN_CASES
    ]
    assert lengths == [408, MAX_LANDMARKS_PER_ASSET * 24 // 60]
    rate = {"num": 24, "den": 1}
    wire = long_run._wire({"output": {"frame_rate": rate}}, (), "video_2", lengths[1])
    assert wire["output"]["frame_rate"] == rate
    assert wire["output"]["duration_frames"] == wire["clips"][0]["duration_frames"] == lengths[1]


def _video_asset(number: int) -> dict[str, Any]:
    frames = 96
    return {
        "asset_id": f"video_{number}",
        "kind": "video",
        "source_time_base": {"num": 1, "den": 24},
        "source_frame_count": frames,
        "source_sample_count": frames * 2000,
        "embedded_audio": "present_bound",
        "timestamp_policy": "nonnegative_monotonic_v1",
        "landmarks": [
            {"frame_index": at, "pts": at, "dts": at, "duration_ticks": 1} for at in range(frames)
        ],
    }


def _picture_asset(number: int) -> dict[str, Any]:
    return {**wide_edits.font_asset(), "asset_id": f"image_{number}", "kind": "image"}


@pytest.mark.parametrize("case", wide_edits.CASES, ids=[case.name for case in wide_edits.CASES])
def test_a_calibration_edit_is_admitted_by_the_contract_and_opens_what_it_claims(
    case: wide_edits.Case,
) -> None:
    tracks, clips, length = wide_edits.layout(case.name)
    fixture = common.ROOT / "tests/fixtures/m25_10_composition_contract_v1.json"
    wire = json.loads(fixture.read_bytes())["snapshot"]
    wire["assets"] = [
        *(_video_asset(number) for number in (1, 2, 3)),
        *(_picture_asset(number) for number in range(1, 10)),
        wide_edits.font_asset(),
    ]
    wire["output"].update(width=1920, height=1080, duration_frames=length)
    wire["tracks"], wire["clips"] = tracks, clips
    wire["public_fingerprint"] = public_snapshot_fingerprint(wire)
    decode_public_snapshot(wire)

    video = [row for row in clips if str(row["asset_id"]).startswith("video_")]
    for frame in range(length):
        shown = [
            row
            for row in clips
            if row["start_frame"] <= frame < row["start_frame"] + row["duration_frames"]
        ]
        # One clip of a track at a time: a track with an overlap gets no replay input.
        assert len({row["track_id"] for row in shown}) == len(shown), (case.name, frame)
    # A video shown twice or more on a track without a transition opens one more input.
    wiped = {row["track_id"] for row in clips if row["transition"]["kind"] != "none"}
    placed = Counter(
        (row["track_id"], row["asset_id"]) for row in video if row["track_id"] not in wiped
    )
    replays = sum(count >= 2 for count in placed.values())
    pictures = {row["asset_id"] for row in clips if str(row["asset_id"]).startswith("image_")}
    videos = {row["asset_id"] for row in video}
    assert len(videos) + len(pictures) + replays == case.inputs


def test_the_wide_cases_are_as_wide_as_the_contract_allows_and_are_calibrated() -> None:
    sizes = {case.name: len(wide_edits.layout(case.name)[1]) for case in wide_edits.CASES}
    assert sizes["most-clips"] == MAX_CLIPS
    assert sizes["most-inputs"] == sizes["most-inputs-small"] == 51
    widest = {case.inputs for case in wide_edits.CASES if case.name.startswith("most-")}
    assert widest == {33}
    assert "wide_edits" in calibrate.SCRIPTS


def test_a_marked_frame_reads_back_as_its_own_index() -> None:
    step = frame_marks.SIDE // frame_marks.CELLS
    decoded = bytearray()
    indexes = (0, 1, 399, 400, MAX_LANDMARKS_PER_ASSET - 1, 65535)
    for index in indexes:
        frame = frame_marks.marked_frame(index)
        assert len(frame) == frame_marks.SIDE * frame_marks.SIDE * 3
        # One sample inside each block, as a decode scaled to one pixel per block gives.
        for row in range(frame_marks.CELLS):
            for column in range(frame_marks.CELLS):
                at = ((row * step + step // 2) * frame_marks.SIDE + column * step + step // 2) * 3
                decoded.append(frame[at])
    assert frame_marks.read_marks(bytes(decoded)) == list(indexes)
    # Encoding moves a block's level; the threshold holds either side of the limited range.
    assert frame_marks.read_marks(bytes([16, 235] + [16] * 14)) == [2]
    with pytest.raises(ValueError):
        frame_marks.read_marks(bytes(decoded[:-1]))


def test_the_calibration_figures_are_read_from_the_kernel_files() -> None:
    status = "Name:\tffmpeg\nVmPeak:\t  812344 kB\nThreads:\t19\n"
    assert calibrate.status_fields(status) == (812344, 19)
    assert calibrate.status_fields("Name:\tzombie\n") == (0, 0)
    assert calibrate.stat_fields("anon 4096\nfile 8192\nslab 1\n") == (4096, 8192)


def test_the_recorder_takes_one_row_for_each_job_and_forces_the_mode() -> None:
    class Job:
        def __init__(self, limits: object, *, prefer: str = "auto") -> None:
            self.mode, self.process, self._cgroup = prefer, None, None
            self._stats: Any = None

        def spawn(self, pin: object, argv: tuple[str, ...], **options: object) -> str:
            return "started"

        def wait(self, timeout: float | None = None) -> Any:
            if self._stats is None:
                self._stats = SimpleNamespace(
                    mode=self.mode,
                    reason="tool_exited",
                    exit_code=0,
                    limits_verified=True,
                    cpu_seconds=1.5,
                    cgroup_cpu_usec=None,
                    max_rss_kib=2048.0,
                    cgroup_memory_peak=None,
                )
            return self._stats

    rows: list[dict[str, Any]] = []
    job = calibrate.recording_job(Job, "supervisor", rows)(object())
    assert job.mode == "supervisor"
    assert job.spawn(object(), ("/tools/ffmpeg", "-version")) == "started"
    job.wait()
    job.wait()
    assert [(row["tool"], row["mode"], row["cpu_seconds"]) for row in rows] == [
        ("ffmpeg", "supervisor", 1.5)
    ]
    summary = calibrate.summarize([*rows, {**rows[0], "max_rss_kib": 4096.0}])
    assert (summary["jobs"], summary["cpu_seconds_total"]) == (2, 3.0)
    assert summary["largest"]["max_rss_kib"] == 4096.0


@pytest.mark.parametrize(
    ("modes", "provable"),
    [(None, True), ({7: "cgroup_scope"}, True), ({7: "supervisor"}, False)],
    ids=("windows_job_object", "cgroup_scope", "supervisor"),
)
def test_a_job_claims_exactly_the_membership_its_containment_proves(
    modes: dict[int, str] | None, provable: bool
) -> None:
    def claim(value: bool) -> list[dict[str, Any]]:
        return [{"process_id": 7, "job_membership_verified": value}]

    assert platform_session.membership_as_proved(claim(provable), modes)
    assert not platform_session.membership_as_proved(claim(not provable), modes)


def test_the_expected_line_geometry_follows_from_the_title_text() -> None:
    assert title_browser.expected_line_geometry("half-line-plain") == 64
    assert title_browser.expected_line_geometry("half-line-decorated-terminal") == 66
    assert title_browser.expected_line_geometry("half-line-interior-blank") == 8


def test_every_phase_runs_a_packaged_script_into_its_own_log(tmp_path: Path) -> None:
    configured = [run_phase.configuration(phase, tmp_path) for phase in cases.PHASES]
    assert len({stem for _, stem, _, _ in configured}) == len(cases.PHASES)
    for arguments, _, _, _ in configured:
        assert (common.PACKAGE / arguments[0]).is_file(), arguments[0]


def test_settings_reach_a_phase_child_unchanged(tmp_path: Path) -> None:
    value = settings.from_arguments(_parser().parse_args(_arguments(tmp_path)))
    assert value.venv == common.ROOT / ".venv"
    assert settings.Settings.from_environment(value.to_environment()) == value


@pytest.mark.parametrize(
    ("flag", "value"),
    [("--ffmpeg-sha256", "A" * 64), ("--ffprobe-sha256", "a" * 63), ("--build-marker", " ")],
)
def test_a_malformed_argument_is_refused(tmp_path: Path, flag: str, value: str) -> None:
    arguments = _arguments(tmp_path)
    arguments[arguments.index(flag) + 1] = value
    with pytest.raises(SystemExit):
        _parser().parse_args(arguments)


def test_an_unknown_phase_is_refused(tmp_path: Path) -> None:
    with pytest.raises(SystemExit):
        run_phase.main(["no-such-phase", *_arguments(tmp_path)])


def test_redaction_names_the_nested_root_and_leaves_no_path(tmp_path: Path) -> None:
    value = settings.from_arguments(_parser().parse_args(_arguments(tmp_path)))
    body = json.dumps([str(value.ffmpeg), str(value.comfyui_root / "comfy")]).encode("utf-8")
    text = common.redact(body, value.redaction_roots()).decode("utf-8")
    assert "<qualified-media>" in text
    assert "<supplied-host>" in text
    assert json.dumps(str(tmp_path))[1:-1] not in text


def test_external_type_inputs_are_rehashed_and_drift_is_reported(tmp_path: Path) -> None:
    (tmp_path / "comfy").mkdir()
    (tmp_path / "comfy" / "types.py").write_bytes(b"types")
    rows, drifted = prepare.external_type_inputs(["comfy/types.py"], tmp_path)
    assert [row["path"] for row in rows] == ["comfy/types.py"]
    assert drifted == []
    recorded = {"external_type_inputs": [{"path": "comfy/types.py", "sha256": "0" * 64}]}
    _, drifted = prepare.external_type_inputs(recorded, tmp_path)
    assert [row["path"] for row in drifted] == ["comfy/types.py"]
    refusals: tuple[object, ...] = ([], {}, ["../types.py"], ["comfy/absent.py"])
    for refused in refusals:
        with pytest.raises(RuntimeError, match="external_type_input"):
            prepare.external_type_inputs(refused, tmp_path)


_REFUSED_COMPARISONS: Final[dict[str, tuple[str, object]]] = {
    "failed": ("status", "FAIL"),
    "mismatch": ("mismatches", ["raster_rows.normal"]),
    "other_host": ("hostClass", HostClass.LINUX_X86_64.value),
    "other_apparatus": ("apparatusSha256", "sha256:" + "0" * 64),
    "other_contract": ("acceptedFingerprint", "sha256:" + "0" * 64),
}


@pytest.mark.parametrize("fault", ["absent", *_REFUSED_COMPARISONS])
def test_no_linux_subject_is_issued_without_a_passing_comparison(fault: str) -> None:
    receipt: dict[str, Any] | None = None
    if fault != "absent":
        key, value = _REFUSED_COMPARISONS[fault]
        receipt = {**_passing_comparison(), key: value}
    profiles = {HostClass.LINUX_X86_64.value: {"source": _report(HostClass.LINUX_X86_64)}}
    with pytest.raises(RuntimeError, match="profile_requires_passing_windows_comparison"):
        issue.build_document(profiles, comparison=receipt)


class _LaterHostClasses(str, Enum):
    WINDOWS_X86_64 = "windows-x86_64"
    WINDOWS_ARM64 = "windows-arm64"
    LINUX_X86_64 = "linux-x86_64"
    LINUX_ARM64 = "linux-arm64"
    LINUX_RISCV64 = "linux-riscv64"


def test_a_later_host_class_gets_its_options_and_needs_the_windows_comparison(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    present = [
        "windows_source",
        "windows_public",
        "windows_arm64_source",
        "windows_arm64_public",
        "linux_source",
        "linux_public",
        "linux_arm64_source",
        "linux_arm64_public",
    ]
    assert [name for name, _, _ in issue.evidence_slots()] == present
    monkeypatch.setattr(issue, "HostClass", _LaterHostClasses)
    assert [name for name, _, _ in issue.evidence_slots()] == [
        *present,
        "linux_riscv64_source",
        "linux_riscv64_public",
    ]
    profiles: dict[str, dict[str, Any]] = {_LaterHostClasses.LINUX_RISCV64.value: {"source": {}}}
    with pytest.raises(RuntimeError, match="profile_requires_passing_windows_comparison"):
        issue.build_document(profiles, comparison=None)


def test_a_later_comparison_reads_the_windows_profile_of_the_installed_contract(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """After the version 3 install, kept Windows evidence is compared with that file again."""
    accepted, candidate, accepted_rows, rows = _pair()
    document = issue.build_document(
        {HostClass.WINDOWS_X86_64.value: {"source": accepted}}, comparison=None
    )
    contract = tmp_path / Path(install.CONTRACT).name
    contract.write_bytes(issue.encode_document(document))
    monkeypatch.setattr(qualification, "_EVIDENCE", contract)
    monkeypatch.setattr(qualification, "_ACCEPTED_EVIDENCE", canonical_fingerprint(document))
    evidence = tmp_path / "evidence"
    evidence.mkdir()
    monkeypatch.setattr(compare, "safe_path", lambda path: None)
    monkeypatch.setattr(compare, "read_report", lambda directory, host: candidate)
    commands = tmp_path / "accepted-commands.json"
    commands.write_text(json.dumps({"corpus": "unit", "rows": accepted_rows}), encoding="utf-8")
    (evidence / cases.COMMAND_REPORT).write_text(
        json.dumps({"corpus": "unit", "rows": rows}), encoding="utf-8"
    )
    status = compare.main(["--evidence", str(evidence), "--accepted-commands", str(commands)])
    receipt = json.loads((evidence / "comparison.receipt.json").read_bytes())
    assert (status, receipt["status"], receipt["mismatches"]) == (0, "PASS", [])
    assert receipt["acceptedFingerprint"] == canonical_fingerprint(document)
    issue.require_comparison(receipt)


def test_the_issued_document_is_admitted_for_each_host_class() -> None:
    profiles = {host.value: {"source": _report(host)} for host in qualification._PROFILE_PATHS}
    document = issue.build_document(profiles, comparison=_passing_comparison())
    assert document["schema"] == issue.ISSUED_SCHEMA
    for host in qualification._PROFILE_PATHS:
        identity = qualification._select_profile_identity(document, host)
        report = profiles[host.value]["source"]
        assert identity.qualification_fingerprint == canonical_fingerprint(report)


def test_a_host_class_without_a_profile_key_is_not_issued(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # Every class has its key. One added later without it is still refused, at both entrances.
    assert set(HostClass) == set(qualification._PROFILE_PATHS)
    monkeypatch.delitem(qualification._PROFILE_PATHS, HostClass.WINDOWS_ARM64)
    with pytest.raises(RenderServiceError) as refused:
        qualification.profile_implementation_fingerprints(HostClass.WINDOWS_ARM64)
    assert refused.value.code == "runtime_unavailable"
    profiles = {HostClass.WINDOWS_ARM64.value: {"source": _report(HostClass.WINDOWS_X86_64)}}
    with pytest.raises(RuntimeError, match="profile_subjects_not_admissible"):
        issue.build_document(profiles, comparison=_passing_comparison())


@pytest.mark.parametrize("fault", ["no_subject_of_this_tree", "other_platforms_files"])
def test_a_profile_without_its_own_exact_subject_is_refused(fault: str) -> None:
    report = _report(HostClass.WINDOWS_X86_64)
    host = HostClass.WINDOWS_X86_64
    if fault == "no_subject_of_this_tree":
        report["implementation"][next(iter(report["implementation"]))] = _digest("0")
    else:
        host = HostClass.LINUX_X86_64
    with pytest.raises(RuntimeError, match="profile_subjects_not_admissible"):
        issue.build_document({host.value: {"source": report}}, comparison=_passing_comparison())


def _with_commands(report: dict[str, Any], rows: list[dict[str, Any]]) -> None:
    report["commands"] = {row["command"]: canonical_fingerprint(row) for row in rows}


def _pair() -> tuple[dict[str, Any], dict[str, Any], list[dict[str, Any]], list[dict[str, Any]]]:
    """An accepted subject and a rerun that differs only in what a rerun must differ in."""
    accepted_rows: list[dict[str, Any]] = [
        {
            "command": name,
            "history_receipt": _digest("1"),
            "outputs": [{"phase": "before", "artifact": _digest("2"), "receipt": _digest("3")}],
            "status": "PASS",
        }
        for name in NLE_OPERATION_IDS
    ]
    accepted = _report(HostClass.WINDOWS_X86_64)
    _with_commands(accepted, accepted_rows)
    accepted["qualification_rows"]["output_profile"] = canonical_fingerprint(
        accepted["runtime_boundary"]
    )
    candidate, rows = copy.deepcopy(accepted), copy.deepcopy(accepted_rows)
    for row in rows:
        row["outputs"][0]["receipt"] = _digest("4")
    _with_commands(candidate, rows)
    candidate["runtime_boundary"]["record_type"] = "RealRuntimeQualificationV1"
    candidate["qualification_rows"]["semantic_commands"] = _digest("5")
    candidate["native_service_rows"][0]["receipt"] = _digest("6")
    candidate["title_rendering"]["complete_decorated_budget"]["wall_milliseconds"] += 1
    return accepted, candidate, accepted_rows, rows


def test_run_specific_values_do_not_fail_the_comparison() -> None:
    assert compare.compare_reports(*_pair()) == []


def test_a_changed_row_is_named() -> None:
    accepted, candidate, accepted_rows, rows = _pair()
    candidate["raster_rows"]["normal"]["artifact"] = _digest("7")
    rows[0]["outputs"][0]["artifact"] = _digest("8")
    _with_commands(candidate, rows)
    assert compare.compare_reports(accepted, candidate, accepted_rows, rows) == [
        "raster_rows.normal",
        f"commands.{rows[0]['command']}",
    ]


def test_command_rows_that_are_not_the_accepted_run_are_refused() -> None:
    accepted, candidate, accepted_rows, rows = _pair()
    accepted_rows[0]["outputs"][0]["artifact"] = _digest("9")
    with pytest.raises(RuntimeError, match="accepted_commands_not_the_accepted_run"):
        compare.compare_reports(accepted, candidate, accepted_rows, rows)


def test_a_document_over_the_loaders_bound_is_not_issued(monkeypatch: pytest.MonkeyPatch) -> None:
    document = _issued_document()
    assert issue.encode_document(document)
    monkeypatch.setattr(qualification, "_CONTRACT_BYTES", 1024)
    with pytest.raises(RuntimeError, match="document_exceeds_loader_bound"):
        issue.encode_document(document)


def test_the_accepted_windows_rows_are_read_by_the_contracts_own_schema(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    earlier = {
        "schema": "h3.authoring.native_renderer_qualification.v2",
        "subjects": {"source": _report(HostClass.WINDOWS_X86_64)},
    }
    body = json.dumps(earlier).encode("utf-8")
    accepted = json.loads(body)["subjects"]["source"]
    name = Path(install.CONTRACT).name
    # Wired to version 3 and not installed: version 2 is still the reviewed contract.
    (tmp_path / "authoring_renderer_qualification_v2.json").write_bytes(body)
    monkeypatch.setattr(qualification, "_EVIDENCE", tmp_path / name)
    monkeypatch.setattr(
        qualification, "_ACCEPTED_EVIDENCE", canonical_fingerprint(json.loads(body))
    )
    assert compare.accepted_windows_subject("source")[0] == accepted
    document = _issued_document()
    path = tmp_path / name
    path.write_text(json.dumps(document), encoding="utf-8")
    monkeypatch.setattr(qualification, "_EVIDENCE", path)
    monkeypatch.setattr(qualification, "_ACCEPTED_EVIDENCE", canonical_fingerprint(document))
    subject, fingerprint = compare.accepted_windows_subject("source")
    assert subject == document["profiles"][HostClass.WINDOWS_X86_64.value]["subjects"]["source"]
    assert fingerprint == canonical_fingerprint(document)


def _issued_document() -> dict[str, Any]:
    profiles = {host.value: {"source": _report(host)} for host in qualification._PROFILE_PATHS}
    return issue.build_document(profiles, comparison=_passing_comparison())


def _installable(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> tuple[Path, Path, Path]:
    """A tree of its own with the loader wired to version 3, a frozen run of it, and a document."""
    root = tmp_path / "tree"
    loader = root / install.LOADER
    loader.parent.mkdir(parents=True)
    loader.write_bytes(Path(qualification.__file__).read_bytes())
    (root / install.CONTRACT).parent.mkdir(parents=True)
    (root / "other.py").write_bytes(b"other")
    evidence = tmp_path / "evidence"
    evidence.mkdir()
    _freeze(root, evidence)
    issued = tmp_path / "issued.json"
    issued.write_bytes(issue.encode_document(_issued_document()))
    monkeypatch.setattr(qualification, "_EVIDENCE", root / install.CONTRACT)
    return root, evidence, issued


def _freeze(root: Path, evidence: Path) -> None:
    rows = [
        {"path": name, "sha256": common.sha256_file(root / name)}
        for name in (install.LOADER, "other.py")
    ]
    (evidence / "frozen-inputs.json").write_text(
        json.dumps({"subject_catalogue": rows, "external_type_inputs": []}), encoding="utf-8"
    )


def _identity_of(issued: Path) -> str:
    identity = qualification._select_profile_identity(
        json.loads(issued.read_bytes()), platform_session.running_class()
    )
    return identity.qualification_fingerprint


def test_installing_writes_the_contract_and_one_literal(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    root, evidence, issued = _installable(tmp_path, monkeypatch)
    before = (root / install.LOADER).read_text(encoding="utf-8")
    receipt = install.install(issued, evidence, root=root, identify=lambda: _identity_of(issued))
    assert (root / install.CONTRACT).read_bytes() == issued.read_bytes()
    old, new = qualification._ACCEPTED_EVIDENCE, receipt["documentFingerprint"]
    assert old is not None and before.count(old) == 1
    assert (root / install.LOADER).read_text(encoding="utf-8") == before.replace(old, new)
    assert receipt["frozenInputsSha256"] == common.sha256_file(evidence / "frozen-inputs.json")
    assert receipt["files"][install.CONTRACT]["frozenSha256"] is None
    assert install.installed_files(evidence) == {
        name: common.sha256_file(root / name) for name in (install.LOADER, install.CONTRACT)
    }


@pytest.mark.parametrize(
    "fault,code",
    [
        ("not_wired", "loader_not_wired_to_version_3"),
        ("two_literals", "accepted_digest_literal_not_found_once"),
        ("not_this_tree", "document_not_admissible_for_this_tree"),
        ("loader_changed", "loader_changed_since_freeze"),
        ("contract_present", "contract_changed_since_freeze"),
    ],
)
def test_installing_refuses_and_writes_nothing(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, fault: str, code: str
) -> None:
    root, evidence, issued = _installable(tmp_path, monkeypatch)
    loader, contract = root / install.LOADER, root / install.CONTRACT
    if fault == "not_wired":
        name = "authoring_renderer_qualification_v2.json"
        monkeypatch.setattr(qualification, "_EVIDENCE", contract.with_name(name))
    elif fault == "two_literals":
        loader.write_bytes(loader.read_bytes() + b"_ACCEPTED_EVIDENCE: Final[str | None] = None\n")
        _freeze(root, evidence)
    elif fault == "not_this_tree":
        document = json.loads(issued.read_bytes())
        for profile in document["profiles"].values():
            report = profile["subjects"]["source"]
            report["implementation"][next(iter(report["implementation"]))] = _digest("0")
        issued.write_text(json.dumps(document), encoding="utf-8")
    elif fault == "loader_changed":
        loader.write_bytes(loader.read_bytes() + b"# edited\n")
    else:
        contract.write_bytes(b"{}")
    written = (loader.read_bytes(), contract.read_bytes() if contract.is_file() else None)
    with pytest.raises(RuntimeError, match=code):
        install.install(issued, evidence, root=root, identify=lambda: _identity_of(issued))
    assert (loader.read_bytes(), contract.read_bytes() if contract.is_file() else None) == written
    assert not (evidence / install.RECEIPT).exists()


def test_a_loader_that_answers_otherwise_leaves_no_receipt(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    root, evidence, issued = _installable(tmp_path, monkeypatch)
    with pytest.raises(RuntimeError, match="installed_loader_identity_differs"):
        install.install(issued, evidence, root=root, identify=lambda: _digest("0"))
    assert not (evidence / install.RECEIPT).exists()


def _installed(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> tuple[Path, Path, dict[str, Any], Any]:
    root, evidence, issued = _installable(tmp_path, monkeypatch)
    frozen = json.loads((evidence / "frozen-inputs.json").read_bytes())
    install.install(issued, evidence, root=root, identify=lambda: _identity_of(issued))
    monkeypatch.setattr(run_phase, "ROOT", root)
    return root, evidence, frozen, SimpleNamespace(evidence=evidence, comfyui_root=root)


@pytest.mark.parametrize("phase", run_phase.PACKAGED_PHASES)
def test_a_packaged_phase_accepts_exactly_the_installed_files(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, phase: str
) -> None:
    _, _, frozen, settings_ = _installed(tmp_path, monkeypatch)
    run_phase.verify_frozen_inputs(frozen, settings_, phase)


@pytest.mark.parametrize(
    "fault,code",
    [
        ("other_phase", "public_corpus_input_changed"),
        ("third_file", "public_corpus_input_changed"),
        ("loader_after", "public_corpus_input_changed"),
        ("contract_after", "installed_file_changed"),
        ("other_freeze", "installation_not_valid"),
    ],
)
def test_an_installed_tree_is_refused_otherwise(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, fault: str, code: str
) -> None:
    root, evidence, frozen, settings_ = _installed(tmp_path, monkeypatch)
    phase = "assemble" if fault == "other_phase" else "qualified"
    if fault == "third_file":
        (root / "other.py").write_bytes(b"changed")
    elif fault in {"loader_after", "contract_after"}:
        path = root / (install.LOADER if fault == "loader_after" else install.CONTRACT)
        path.write_bytes(path.read_bytes() + b"\n")
    elif fault == "other_freeze":
        path = evidence / "frozen-inputs.json"
        path.write_bytes(path.read_bytes() + b"\n")
    with pytest.raises(RuntimeError, match=code):
        run_phase.verify_frozen_inputs(frozen, settings_, phase)


def test_the_identity_is_asked_of_a_fresh_interpreter_of_this_tree(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    compile(install._IDENTIFY, "<identify>", "exec")
    monkeypatch.setattr(
        install,
        "_IDENTIFY",
        "import comfyui_h3_context as package\nprint(package.__file__)\n",
    )
    found = Path(install._identify_in_a_fresh_interpreter())
    assert found.parent == common.ROOT / "comfyui_h3_context"
    monkeypatch.setattr(install, "_IDENTIFY", "raise SystemExit(3)\n")
    with pytest.raises(RuntimeError, match="installed_loader_refuses"):
        install._identify_in_a_fresh_interpreter()
