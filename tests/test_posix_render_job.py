"""Linux render jobs: the mapping rows run on any platform, the process rows on Linux."""

from __future__ import annotations

import functools
import hashlib
import importlib
import json
import os
import subprocess
import sys
import time
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from dataclasses import replace
from pathlib import Path, PurePosixPath
from types import SimpleNamespace
from typing import Any, cast

import pytest
from test_m25_authoring_render_process import expected_limits_verified, expected_membership
from test_m25_render_job_leases import image_bound as image_bound

from comfyui_h3_context.core.authoring_render_jobs import RenderJobLimits

PosixTool = Callable[[str, str | None], tuple[Path, str]]
native = pytest.mark.skipif(sys.platform != "linux", reason="native Linux render job")


def module() -> Any:
    return importlib.import_module("comfyui_h3_context.adapters.posix_render_job")


def stats(**changes: object) -> Any:
    containment = importlib.import_module("comfyui_h3_context.adapters.posix_containment")
    finished = containment.JobStats(
        mode="supervisor",
        reason="tool_exited",
        exit_code=0,
        cleanup_succeeded=True,
        cpu_seconds=1.5,
        max_rss_kib=2.0,
        limits_verified=True,
    )
    return replace(finished, **changes)


class _Control:
    def __init__(self, cancelled: bool = False) -> None:
        self.deadline = time.monotonic() + 30
        self.cancelled = cancelled

    def is_cancelled(self) -> bool:
        return self.cancelled


def test_the_tool_environment_is_closed_and_ignores_the_servers(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    monkeypatch.setenv("H3_CONTEXT_SENTINEL", "server-value")
    assert module().tool_environment(tmp_path) == {
        "LC_ALL": "C",
        "TMPDIR": str(tmp_path),
        "AV_LOG_FORCE_NOCOLOR": "1",
    }


def test_job_limits_follow_the_render_limits_and_the_held_descriptors() -> None:
    limits = RenderJobLimits()
    built = module().render_job_limits(limits, wall_seconds=12.5, cpu_seconds=40, held=0)
    assert (built.wall_seconds, built.cpu_seconds, built.max_processes) == (12.5, 40, 1)
    assert built.memory_bytes == limits.child_memory_bytes
    assert built.file_size_bytes == limits.max_staging_bytes
    assert built.open_files == 128
    # The measured figure: without it a job outside a cgroup scope is never verified.
    assert built.address_space_bytes == 4 * 1024**3
    many = module().render_job_limits(limits, wall_seconds=-1.0, cpu_seconds=1, held=200)
    # Each held file twice, one more for each of 64 replays, and the spare.
    assert many.open_files == 528
    assert many.wall_seconds == 0.001


def test_a_finished_job_is_read_as_the_render_result() -> None:
    result = module().render_result(stats(), stdout=b"out", diagnostic_bytes=0, cpu_budget=600)
    assert (result.exit_code, result.stdout, result.active_processes) == (0, b"out", 0)
    assert result.peak_committed_bytes == 2048
    assert result.cpu_ticks == 15_000_000
    assert result.limits_verified is True
    scoped = module().render_result(
        stats(cgroup_memory_peak=4096, cgroup_cpu_usec=2_500_000, limits_verified=False),
        stdout=b"",
        diagnostic_bytes=7,
        cpu_budget=600,
    )
    assert (scoped.peak_committed_bytes, scoped.cpu_ticks) == (4096, 25_000_000)
    assert (scoped.diagnostic_bytes, scoped.limits_verified) == (7, False)


@pytest.mark.parametrize(
    "changes,code",
    [
        ({"cleanup_succeeded": False}, "cleanup_failed"),
        ({"reason": "deadline", "exit_code": None}, "deadline"),
        ({"reason": "process_limit"}, "resource_limit"),
        ({"reason": "startup_failed", "exit_code": None}, "process_failed"),
        ({"reason": "owner_closed"}, "process_failed"),
        ({"exit_code": None}, "process_failed"),
        ({"exit_code": -24}, "resource_limit"),
        ({"exit_code": -25}, "resource_limit"),
        # Equal soft and hard CPU limits end the tool with SIGKILL, so the figures decide.
        ({"exit_code": -9, "cpu_seconds": 600.0}, "resource_limit"),
        ({"exit_code": -9, "cgroup_cpu_usec": 600_000_000}, "resource_limit"),
    ],
)
def test_a_job_that_cannot_be_reported_is_refused(changes: dict[str, object], code: str) -> None:
    process = importlib.import_module("comfyui_h3_context.adapters.authoring_render_process")
    with pytest.raises(process.RenderProcessError) as caught:
        module().render_result(stats(**changes), stdout=b"", diagnostic_bytes=0, cpu_budget=600)
    assert caught.value.code == code


def test_a_tool_that_failed_within_its_limits_is_returned_to_the_caller() -> None:
    result = module().render_result(
        stats(exit_code=-9), stdout=b"", diagnostic_bytes=0, cpu_budget=600
    )
    assert result.exit_code == -9


# Measured on Linux under a 2 s budget: the kernel ended the tool with SIGKILL while the figure
# read back was 1.983625 s, and in another run 1.999027 s.
@pytest.mark.parametrize(
    "changes",
    [
        {"exit_code": -9, "cpu_seconds": 1.983625},
        {"exit_code": -9, "cpu_seconds": 1.95},
        {"exit_code": -9, "cpu_seconds": 1.8},
        {"exit_code": -9, "cgroup_cpu_usec": 1_950_000},
    ],
)
def test_a_kill_close_under_the_cpu_budget_is_the_cpu_limit(changes: dict[str, object]) -> None:
    process = importlib.import_module("comfyui_h3_context.adapters.authoring_render_process")
    with pytest.raises(process.RenderProcessError) as caught:
        module().render_result(stats(**changes), stdout=b"", diagnostic_bytes=0, cpu_budget=2)
    assert caught.value.code == "resource_limit"


@pytest.mark.parametrize(
    "changes",
    [
        {"exit_code": -9, "cpu_seconds": 1.79},
        {"exit_code": -9, "cpu_seconds": 0.3},
        {"exit_code": -15, "cpu_seconds": 1.95},
        {"exit_code": 0, "cpu_seconds": 1.95},
    ],
)
def test_any_other_end_under_the_cpu_budget_is_returned(changes: dict[str, object]) -> None:
    result = module().render_result(stats(**changes), stdout=b"", diagnostic_bytes=0, cpu_budget=2)
    assert result.exit_code == changes["exit_code"]


@pytest.mark.parametrize("operation", ["pin", "session"])
def test_the_linux_render_job_refuses_other_platforms(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, operation: str
) -> None:
    native_module = module()
    process = importlib.import_module("comfyui_h3_context.adapters.authoring_render_process")
    monkeypatch.setattr(native_module, "sys", SimpleNamespace(platform="win32"))
    with pytest.raises(process.RenderProcessError) as caught:
        if operation == "pin":
            native_module.pin_posix_render_executable(
                tmp_path / "unopened", "sha256:" + "0" * 64, control=_Control()
            )
        else:
            native_module.PosixRenderProcessSession()
    assert caught.value.code == "runtime_unavailable"


def _pinned(posix_tool: PosixTool, tool: str) -> Any:
    path, digest = posix_tool(tool, "tool")
    return module().pin_posix_render_executable(path, "sha256:" + digest, control=_Control())


def test_the_shared_pin_hands_linux_to_the_posix_pin(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    shared = importlib.import_module("comfyui_h3_context.adapters.authoring_render_process")
    calls: list[tuple[Path, str, object]] = []
    marker = object()

    def pinned(path: Path, fingerprint: str, *, control: object) -> object:
        calls.append((path, fingerprint, control))
        return marker

    monkeypatch.setattr(shared, "sys", SimpleNamespace(platform="linux"))
    monkeypatch.setattr(shared, "_kernel", _unreachable)
    monkeypatch.setattr(module(), "pin_posix_render_executable", pinned)
    control = _Control()
    fingerprint = "sha256:" + "0" * 64

    assert shared.pin_render_executable(tmp_path / "tool", fingerprint, control=control) is marker
    assert calls == [(tmp_path / "tool", fingerprint, control)]


def _unreachable(*_args: object, **_kwargs: object) -> Any:
    raise AssertionError("a Linux call reached Windows-only code")


def test_the_shared_executor_hands_linux_to_the_staged_render(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    shared = importlib.import_module("comfyui_h3_context.adapters.authoring_render_executor")
    calls: list[dict[str, object]] = []
    monkeypatch.setattr(shared, "sys", SimpleNamespace(platform="linux"))
    monkeypatch.setattr(shared, "_pin_stage_inputs", _unreachable)
    monkeypatch.setattr(module(), "run_staged_render", lambda **kwargs: calls.append(kwargs))
    marker: Any = object()
    control = _Control()

    shared.run_prepared_render(
        plan=marker, prepared=marker, renderer=marker, session=marker, control=control
    )

    assert calls == [
        dict(plan=marker, prepared=marker, renderer=marker, session=marker, control=control)
    ]


def test_the_shared_probe_hands_linux_to_the_held_measurement(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    shared = importlib.import_module("comfyui_h3_context.adapters.authoring_render_probe")
    calls: list[dict[str, object]] = []
    measured = object()
    monkeypatch.setattr(shared, "sys", SimpleNamespace(platform="linux"))
    monkeypatch.setattr(shared, "_kernel", _unreachable)

    def held(**kwargs: object) -> object:
        calls.append(kwargs)
        return measured

    monkeypatch.setattr(module(), "measure_held_output", held)
    marker: Any = object()

    result = shared.measure_render_output(
        path=tmp_path / "output.mp4", probe=marker, session=marker, control=marker, limits=marker
    )

    assert result is measured
    assert [call["path"] for call in calls] == [tmp_path / "output.mp4"]


@native
def test_a_pinned_tool_runs_and_its_output_is_returned(
    posix_tool: PosixTool, tmp_path: Path
) -> None:
    observed: list[Any] = []
    with (
        _pinned(posix_tool, "echo") as executable,
        module().PosixRenderProcessSession(
            prefer="supervisor", observer=observed.append
        ) as session,
    ):
        result = session.run(executable, ("rendered",), cwd=tmp_path, control=_Control())
        assert session.active_processes == 0
        fingerprint = executable.fingerprint
    assert (result.exit_code, result.stdout, result.diagnostic_bytes) == (0, b"rendered\n", 0)
    # A job outside a scope is verified by its address-space limit, which every render job carries.
    assert result.limits_verified is True
    assert [row.executable_fingerprint for row in observed] == [fingerprint]
    with pytest.raises(RuntimeError, match="^runtime_unavailable$"):
        executable.require_current()


@native
def test_a_job_outside_a_scope_without_an_address_space_limit_is_not_verified(
    posix_tool: PosixTool, monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    monkeypatch.setattr(module(), "_ADDRESS_SPACE_BYTES", None)
    with (
        _pinned(posix_tool, "echo") as executable,
        module().PosixRenderProcessSession(prefer="supervisor") as session,
    ):
        result = session.run(executable, ("rendered",), cwd=tmp_path, control=_Control())
    assert (result.exit_code, result.stdout) == (0, b"rendered\n")
    assert result.limits_verified is False


@native
def test_a_job_close_that_times_out_fails_the_run_as_cleanup(
    posix_tool: PosixTool, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    containment = importlib.import_module("comfyui_h3_context.adapters.posix_containment")
    release = containment.PosixJob._release_owner

    def release_then_time_out(job: Any) -> None:
        release(job)
        raise subprocess.TimeoutExpired(("synthetic-tool",), 2)

    monkeypatch.setattr(containment.PosixJob, "_release_owner", release_then_time_out)
    with (
        _pinned(posix_tool, "echo") as executable,
        module().PosixRenderProcessSession(prefer="supervisor") as session,
    ):
        with pytest.raises(module().RenderProcessError, match="cleanup_failed"):
            session.run(executable, ("rendered",), cwd=tmp_path, control=_Control())


@native
def test_output_over_the_bound_fails_the_run_and_stops_the_session(
    posix_tool: PosixTool, tmp_path: Path
) -> None:
    with (
        _pinned(posix_tool, "echo") as executable,
        module().PosixRenderProcessSession(prefer="supervisor") as session,
    ):
        with pytest.raises(RuntimeError, match="^resource_limit$"):
            session.run(
                executable, ("rendered",), cwd=tmp_path, control=_Control(), maximum_stdout=1
            )
        with pytest.raises(RuntimeError, match="^cancelled$"):
            session.run(executable, ("rendered",), cwd=tmp_path, control=_Control())


@native
def test_a_cancelled_run_starts_no_tool(posix_tool: PosixTool, tmp_path: Path) -> None:
    observed: list[Any] = []
    with (
        _pinned(posix_tool, "true") as executable,
        module().PosixRenderProcessSession(
            prefer="supervisor", observer=observed.append
        ) as session,
    ):
        with pytest.raises(RuntimeError, match="^cancelled$"):
            session.run(executable, (), cwd=tmp_path, control=_Control(cancelled=True))
    assert observed == []


def _hold(
    root: Path,
    files: dict[str, bytes],
    *,
    passed: tuple[str, ...] = (),
    sealed: tuple[str, ...] = (),
    expected: dict[str, bytes] | None = None,
) -> Any:
    fingerprints = {}
    for name, data in files.items():
        (root / name).write_bytes(data)
        content = data if expected is None else expected.get(name, data)
        fingerprints[root / name] = "sha256:" + hashlib.sha256(content).hexdigest()
    return module().hold_stage_inputs(
        root,
        set(files),
        fingerprints,
        passed={root / name for name in passed},
        sealed={root / name for name in sealed},
        control=_Control(),
    )


def preparation_error() -> type[Exception]:
    executor = importlib.import_module("comfyui_h3_context.adapters.authoring_render_executor")
    return cast("type[Exception]", executor.RenderPreparationError)


_FILES = {"media.mp4": b"media", "font.bin": b"font", "line.txt": b"line"}


@native
def test_held_inputs_are_named_as_the_tool_opens_them(tmp_path: Path) -> None:
    with _hold(tmp_path, _FILES, passed=("media.mp4",), sealed=("font.bin",)) as inputs:
        media = inputs.locate(tmp_path / "media.mp4")
        font = inputs.locate(tmp_path / "font.bin")
        assert inputs.locate(tmp_path / "line.txt") == "line.txt"
        assert media.startswith("/proc/self/fd/") and font.startswith("/proc/self/fd/")
        assert Path(media).read_bytes() == b"media" and Path(font).read_bytes() == b"font"
        numbers = [int(name.rsplit("/", 1)[1]) for name in (media, font)]
        assert sorted(numbers) == sorted(inputs.descriptors)
        with pytest.raises(OSError):
            os.write(numbers[1], b"x")
    for number in numbers:
        with pytest.raises(OSError):
            os.fstat(number)


@native
@pytest.mark.parametrize("change", ["media_rewritten", "line_replaced", "font_rewritten"])
def test_an_input_changed_during_the_run_fails_it(tmp_path: Path, change: str) -> None:
    with pytest.raises(preparation_error(), match="^source_invalid$"):
        with _hold(tmp_path, _FILES, passed=("media.mp4",), sealed=("font.bin",)):
            if change == "media_rewritten":
                (tmp_path / "media.mp4").write_bytes(b"mediA")
            elif change == "font_rewritten":
                (tmp_path / "font.bin").write_bytes(b"fonT")
            else:
                # The same bytes under the same name, in another file: only the name moved.
                (tmp_path / "other").write_bytes(b"line")
                os.replace(tmp_path / "other", tmp_path / "line.txt")


@native
@pytest.mark.parametrize("fault", ["digest", "hard_link", "symbolic_link", "outside"])
def test_an_input_that_cannot_be_admitted_never_reaches_the_tool(
    tmp_path: Path, fault: str
) -> None:
    root = tmp_path / "job"
    root.mkdir()
    (root / "media.mp4").write_bytes(b"media")
    path = root / "media.mp4"
    if fault == "hard_link":
        os.link(path, root / "second.mp4")
    elif fault == "symbolic_link":
        path = root / "link.mp4"
        path.symlink_to(root / "media.mp4")
    elif fault == "outside":
        path = tmp_path / "media.mp4"
        path.write_bytes(b"media")
    content = b"other" if fault == "digest" else b"media"
    held = module().hold_stage_inputs(
        root,
        {path.name},
        {path: "sha256:" + hashlib.sha256(content).hexdigest()},
        passed={path},
        sealed=set(),
        control=_Control(),
    )
    with pytest.raises(preparation_error(), match="^source_invalid$"):
        with held:
            pytest.fail("an input that cannot be admitted was handed over")


def test_holding_inputs_refuses_other_platforms(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    native_module = module()
    monkeypatch.setattr(native_module, "sys", SimpleNamespace(platform="win32"))
    with pytest.raises(preparation_error(), match="^runtime_unavailable$"):
        with _hold(tmp_path, {"media.mp4": b"media"}):
            pytest.fail("held inputs on an unsupported platform")
    with pytest.raises(preparation_error(), match="^runtime_unavailable$"):
        native_module.HeldStageInputs().seal(b"graph")


_MP4_HEADER = b"\x00\x00\x00 ftypisom\x00\x00\x02\x00isomiso2avc1mp41"


def probe_error() -> type[Exception]:
    probe = importlib.import_module("comfyui_h3_context.adapters.authoring_render_probe")
    return cast("type[Exception]", probe.RenderProbeError)


def test_measuring_an_output_refuses_other_platforms(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    native_module = module()
    monkeypatch.setattr(native_module, "sys", SimpleNamespace(platform="win32"))
    with pytest.raises(probe_error()):
        native_module.measure_held_output(
            path=tmp_path / "unopened",
            probe=object(),
            session=object(),
            control=_Control(),
            limits=RenderJobLimits(),
            check_staging=None,
        )


@native
@pytest.mark.parametrize("swapped", [False, True])
def test_an_output_replaced_while_it_is_measured_is_refused(
    monkeypatch: pytest.MonkeyPatch, posix_tool: PosixTool, tmp_path: Path, swapped: bool
) -> None:
    native_module = module()
    output = tmp_path / "output.mp4"
    output.write_bytes(_MP4_HEADER + b"\0" * 64)

    def observe(extract: object, *, fingerprint: Callable[[], str], **_rest: object) -> str:
        digest = fingerprint()
        if swapped:
            # The same bytes in another file: the held file still reads the same.
            (tmp_path / "other").write_bytes(output.read_bytes())
            os.replace(tmp_path / "other", output)
        return digest

    monkeypatch.setattr(native_module, "_observe_output", observe)
    with (
        _pinned(posix_tool, "true") as probe,
        native_module.PosixRenderProcessSession(prefer="supervisor") as session,
    ):
        measure = functools.partial(
            native_module.measure_held_output,
            path=output,
            probe=probe,
            session=session,
            control=_Control(),
            limits=RenderJobLimits(),
            check_staging=None,
        )
        if swapped:
            with pytest.raises(probe_error()):
                measure()
        else:
            assert measure() == "sha256:" + hashlib.sha256(output.read_bytes()).hexdigest()


@contextmanager
def _prepared_render(root: Path, bound: Any) -> Iterator[tuple[Any, Any]]:
    from test_m25_render_job_leases import acquire

    from comfyui_h3_context.adapters.authoring_render_executor import prepare_render_assets
    from comfyui_h3_context.adapters.authoring_render_store import RenderOutputStore

    root.mkdir(parents=True, exist_ok=True)
    sources = acquire(bound)
    store = RenderOutputStore(root)
    try:
        stage = store.begin("render-" + "e" * 32, bound.plan.idempotency_fingerprint)
        prepared = prepare_render_assets(
            plan=bound.plan, sources=sources, stage=stage, control=_Control()
        )
        yield stage, prepared
    finally:
        sources.release()
        store.close()


def _with_inputs(stage: Any, prepared: Any, count: int) -> Any:
    """The prepared render with copies of its first input added, so the tool opens ``count``.

    The copies are synthetic inputs that no layer reads; they grant no render evidence.
    """
    first = prepared.media[0]
    payload = first.path.read_bytes()
    extra = tuple(
        replace(first, asset_id=f"extra_{number}", path=stage.write_input(payload, suffix=".bin"))
        for number in range(count - len(prepared.media))
    )
    return replace(prepared, media=(*prepared.media, *extra))


def _replay_group(root: Path) -> tuple[str, ...]:
    """The arguments one replay input adds, as the graph builder writes them."""
    from test_m25_authoring_render_graph import _sequential
    from test_m25_render_job_leases import video_bound

    from comfyui_h3_context.adapters.authoring_render_graph import build_render_graph

    (root / "source").mkdir(parents=True)
    _, receipt, bound = video_bound(root / "source", edit_snapshot=_sequential(2))
    try:
        with _prepared_render(root, bound) as (_stage, prepared):
            arguments = build_render_graph(plan=bound.plan, prepared=prepared).arguments
    finally:
        receipt.release()
    looping = arguments.index("-an")
    group = arguments[looping - 12 : looping + 5]
    assert group[-2] == "-i" and "-stream_loop" in group
    return group


def test_the_largest_admitted_render_fits_one_job_configuration(
    image_bound: Any, tmp_path: Path
) -> None:
    from comfyui_h3_context.adapters.authoring_render_graph import build_render_graph
    from comfyui_h3_context.core.composition_contract import MAX_ASSETS, MAX_CLIPS

    supervisor = importlib.import_module("comfyui_h3_context.adapters.posix_job_supervisor")
    bound = image_bound[5]
    longest = "/proc/self/fd/1048575"
    replay = _replay_group(tmp_path / "replay")
    with _prepared_render(tmp_path / "images", bound) as (stage, prepared):
        program = build_render_graph(
            plan=bound.plan,
            prepared=_with_inputs(stage, prepared, MAX_ASSETS),
            locate=lambda _path: longest,
        )
    argv = [
        "/" + "t" * 255,
        "-filter_complex_script",
        longest,
        *program.arguments,
        *(replay[:-1] + (longest,)) * (MAX_CLIPS // 2),
    ]
    descriptors = list(range(2**20 - 300, 2**20))
    directory = PurePosixPath("/" + "d" * 512)
    config = {
        "schema": supervisor.SCHEMA,
        "argv": argv,
        "limits": module()
        .render_job_limits(
            RenderJobLimits(), wall_seconds=900, cpu_seconds=600, held=len(descriptors)
        )
        .to_config(),
        "execution": {"mode": "sealed_memfd", "identity": [2**63] * 5},
        "descriptors": descriptors,
        "environment": module().tool_environment(cast(Path, directory)),
        "cwd": str(directory),
    }

    assert len(argv) > 2000
    assert supervisor.validate_config(config) is config
    assert len(json.dumps(config, separators=(",", ":")).encode()) <= supervisor.CONFIG_LIMIT


def _authorized_ffmpeg() -> tuple[Path, str]:
    value = os.environ.get("H3_CONTEXT_AUTHORIZED_FFMPEG_PATH")
    if value is None:
        pytest.skip("exact authorized media tool paths were not explicitly supplied")
    path = Path(value)
    return path, "sha256:" + hashlib.sha256(path.read_bytes()).hexdigest()


@native
@pytest.mark.parametrize("inputs", [15, 128])
def test_a_render_with_many_inputs_runs_inside_the_job(
    inputs: int, image_bound: Any, tmp_path: Path
) -> None:
    from comfyui_h3_context.adapters.authoring_render_executor import run_prepared_render

    ffmpeg, fingerprint = _authorized_ffmpeg()
    bound = image_bound[5]
    observed: list[Any] = []
    results: list[Any] = []
    outcome = "accepted"
    with _prepared_render(tmp_path, bound) as (stage, prepared):
        with (
            module().pin_posix_render_executable(
                ffmpeg, fingerprint, control=_Control()
            ) as renderer,
            module().PosixRenderProcessSession(observer=observed.append) as session,
        ):
            run = session.run

            def recorded(*arguments: Any, **options: Any) -> Any:
                results.append(run(*arguments, **options))
                return results[-1]

            vars(session)["run"] = recorded
            try:
                run_prepared_render(
                    plan=bound.plan,
                    prepared=_with_inputs(stage, prepared, inputs),
                    renderer=renderer,
                    session=session,
                    control=_Control(),
                )
            except RuntimeError as error:
                outcome = str(error)
        output_bytes = stage.output_path.stat().st_size
    # A job the limits stopped leaves no result: say which stop it was.
    assert (len(results), len(observed)) == (1, 1), outcome
    result, in_scope = results[0], observed[0].job_membership_verified
    assert in_scope is expected_membership()
    print(f"in_scope={in_scope} limits_verified={result.limits_verified} outcome={outcome}")
    assert (result.exit_code, result.diagnostic_bytes, result.active_processes) == (0, 0, 0)
    assert output_bytes > 0
    # A job is verified in a scope, or once an address-space value is set; the product accepts no
    # other render, however well the tool ran.
    assert result.limits_verified is expected_limits_verified()
    assert outcome == ("accepted" if result.limits_verified else "process_failed")


@native
@pytest.mark.parametrize("prefer", ["supervisor", "auto"])
def test_the_cpu_limit_stops_the_tool_and_is_named_as_such(
    prefer: str, monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    ffmpeg, fingerprint = _authorized_ffmpeg()
    seen: list[tuple[object, ...]] = []
    render_result = module().render_result

    def recording(job: Any, **kwargs: Any) -> Any:
        seen.append((job.exit_code, job.cpu_seconds, job.cgroup_cpu_usec, kwargs["cpu_budget"]))
        return render_result(job, **kwargs)

    monkeypatch.setattr(module(), "render_result", recording)
    arguments = (
        "-hide_banner",
        "-nostdin",
        "-loglevel",
        "error",
        "-filter_complex_threads",
        "1",
        "-filter_complex",
        "testsrc2=size=1920x1080:rate=60[v]",
        "-map",
        "[v]",
        "-t",
        "3600",
        "-c:v",
        "libx264",
        "-threads:v",
        "1",
        "-f",
        "mp4",
        "out.mp4",
    )
    limits = replace(RenderJobLimits(), child_cpu_seconds=2)
    outcome: object
    with (
        module().pin_posix_render_executable(ffmpeg, fingerprint, control=_Control()) as tool,
        module().PosixRenderProcessSession(limits=limits, prefer=prefer) as session,
    ):
        try:
            outcome = session.run(tool, arguments, cwd=tmp_path, control=_Control()).exit_code
        except RuntimeError as error:
            outcome = str(error)
    # Exit code, the job's CPU figures and the budget: the two figures the stop is read from.
    print(seen)
    assert outcome == "resource_limit", seen


@native
@pytest.mark.parametrize("limit", ["address_space", "scope_memory"])
def test_a_memory_limit_stops_the_tool_in_the_render_session(
    limit: str, monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    if limit == "scope_memory" and not expected_membership():
        pytest.skip("no user manager: the scope's memory limit does not exist on this host")
    ffmpeg, fingerprint = _authorized_ffmpeg()
    prefer = "supervisor" if limit == "address_space" else "auto"
    # One picture of 216,000,000 bytes and no output file: over each lowered limit below, far
    # inside the product's own, and no real load.
    arguments = (
        "-hide_banner",
        "-nostdin",
        "-loglevel",
        "error",
        "-filter_complex_threads",
        "1",
        "-filter_complex",
        "color=size=12000x12000:rate=1[v]",
        "-map",
        "[v]",
        "-frames:v",
        "1",
        "-f",
        "null",
        "-",
    )

    def outcome_under(limits: RenderJobLimits) -> object:
        with (
            module().pin_posix_render_executable(ffmpeg, fingerprint, control=_Control()) as tool,
            module().PosixRenderProcessSession(limits=limits, prefer=prefer) as session,
        ):
            try:
                return session.run(tool, arguments, cwd=tmp_path, control=_Control()).exit_code
            except RuntimeError as error:
                return str(error)

    # The same command under the product's limits, so that a stop below is the lowered limit's.
    assert outcome_under(RenderJobLimits()) == 0

    if limit == "address_space":
        monkeypatch.setattr(module(), "_ADDRESS_SPACE_BYTES", 192 * 1024**2)
        outcome = outcome_under(RenderJobLimits())
        # The tool's allocation fails and it ends by itself; how is the tool's own matter.
        assert isinstance(outcome, int) and outcome != 0, outcome
    else:
        outcome = outcome_under(replace(RenderJobLimits(), child_memory_bytes=128 * 1024**2))
        # SIGKILL from the scope's OOM killer. It takes the supervisor after the tool now and
        # then, and no status comes back.
        assert outcome in (-9, "cleanup_failed"), outcome


_SENTINEL = "H3_TEST_SERVER_SENTINEL"


def _started_environments(monkeypatch: pytest.MonkeyPatch) -> list[dict[str, str]]:
    """Record the map each job is started with while the server holds a sentinel variable."""
    job_class = module().PosixJob
    start = job_class.spawn
    seen: list[dict[str, str]] = []

    def spawn(job: Any, *arguments: Any, **options: Any) -> Any:
        seen.append(dict(options["environment"]))
        return start(job, *arguments, **options)

    monkeypatch.setattr(job_class, "spawn", spawn)
    monkeypatch.setenv(_SENTINEL, "carried")
    return seen


def _require_closed(environments: list[dict[str, str]]) -> None:
    # Empty means the caller started its tool some other way, with a map of its own.
    assert environments, "the caller started no job through the session"
    for environment in environments:
        assert _SENTINEL not in environment
        assert environment == module().tool_environment(Path(environment["TMPDIR"]))


def _parent_facts(body: bytes) -> Any:
    from comfyui_h3_context.core.authoring_render_receipts import MeasuredRenderOutput

    return MeasuredRenderOutput(
        output_fingerprint="sha256:" + hashlib.sha256(body).hexdigest(),
        byte_length=len(body),
        container="mp4",
        video_codec="h264",
        video_streams=1,
        other_streams=0,
        width=64,
        height=64,
        frame_count=24,
        frame_rate_num=24,
        frame_rate_den=1,
        time_base_num=1,
        time_base_den=24,
        pixel_format="yuv420p",
        pixel_aspect_num=1,
        pixel_aspect_den=1,
        color_range="tv",
        color_space="bt709",
        color_primaries="bt709",
        color_transfer="bt709",
        video_timing_fingerprint="sha256:" + "0" * 64,
        audio_streams=0,
        audio_codec=None,
        audio_sample_rate=None,
        audio_channels=None,
        audio_effective_samples=None,
    )


@native
def test_the_render_job_gives_the_tool_no_server_variable(
    monkeypatch: pytest.MonkeyPatch, image_bound: Any, posix_tool: PosixTool, tmp_path: Path
) -> None:
    from comfyui_h3_context.adapters.authoring_render_executor import run_prepared_render

    bound = image_bound[5]
    with (
        _prepared_render(tmp_path / "render", bound) as (_stage, prepared),
        _pinned(posix_tool, "true") as renderer,
        module().PosixRenderProcessSession() as session,
    ):
        seen = _started_environments(monkeypatch)
        # The stand-in writes no output, so the render is refused after its job.
        with pytest.raises(RuntimeError, match="^process_failed$"):
            run_prepared_render(
                plan=bound.plan,
                prepared=prepared,
                renderer=renderer,
                session=session,
                control=_Control(),
            )
    _require_closed(seen)


@native
def test_the_output_probe_gives_the_tool_no_server_variable(
    monkeypatch: pytest.MonkeyPatch, posix_tool: PosixTool, tmp_path: Path
) -> None:
    output = tmp_path / "output.mp4"
    output.write_bytes(_MP4_HEADER + b"\0" * 64)
    with (
        _pinned(posix_tool, "true") as probe,
        module().PosixRenderProcessSession() as session,
    ):
        seen = _started_environments(monkeypatch)
        with pytest.raises(probe_error()):
            module().measure_held_output(
                path=output,
                probe=probe,
                session=session,
                control=_Control(),
                limits=RenderJobLimits(),
                check_staging=None,
            )
    _require_closed(seen)


@native
def test_the_output_preview_gives_the_tool_no_server_variable(
    monkeypatch: pytest.MonkeyPatch, posix_tool: PosixTool, tmp_path: Path
) -> None:
    preview = importlib.import_module("comfyui_h3_context.adapters.authoring_output_preview")
    path, digest = posix_tool("true", "tool")
    identity = SimpleNamespace(
        renderer_fingerprint="sha256:" + digest, probe_fingerprint="sha256:" + digest
    )
    monkeypatch.setattr(preview, "load_renderer_qualification", lambda: identity)
    body = _MP4_HEADER + b"\0" * 64
    root = tmp_path / "preview"
    root.mkdir()
    backend = preview.NativeOutputPreview(root=root, renderer_path=path, probe_path=path)
    seen = _started_environments(monkeypatch)
    try:
        with pytest.raises(preview.OutputProtocolError, match="^preview_unavailable$"):
            backend.render(body, _parent_facts(body), lambda: None)
    finally:
        backend.close()
    _require_closed(seen)
