"""Native owned-process resource tests, not FFmpeg composition qualification.

Each row runs on the backend of the platform it is on: the Windows job or the Linux job.
"""

from __future__ import annotations

import copy
import hashlib
import importlib
import os
import shutil
import sys
import threading
import time
from dataclasses import replace
from pathlib import Path
from typing import Any

import pytest

from comfyui_h3_context.core.authoring_render_jobs import RenderJobLimits

pytestmark = pytest.mark.skipif(
    sys.platform not in {"win32", "linux"}, reason="no render enforcement backend"
)


class Control:
    def __init__(self, seconds: float = 10.0) -> None:
        self.deadline = time.monotonic() + seconds
        self.cancelled = threading.Event()

    def is_cancelled(self) -> bool:
        return self.cancelled.is_set()


def processes() -> Any:
    return importlib.import_module("comfyui_h3_context.adapters.authoring_render_process")


def posix_module(name: str = "posix_render_job") -> Any:
    return importlib.import_module(f"comfyui_h3_context.adapters.{name}")


def command_path(directory: Path | None = None) -> Path:
    """The platform's shell. Linux pins only a leaf the server user owns, so it gets a copy."""
    if sys.platform == "win32":
        return Path(os.environ["SystemRoot"]) / "System32" / "cmd.exe"
    assert directory is not None
    copy_path = directory / "job-shell"
    if not copy_path.exists():
        shutil.copyfile(Path("/bin/sh").resolve(strict=True), copy_path)
        copy_path.chmod(0o500)
    return copy_path


def command_pin(control: Control, directory: Path | None = None) -> Any:
    path = command_path(directory)
    digest = "sha256:" + hashlib.sha256(path.read_bytes()).hexdigest()
    return processes().pin_render_executable(path, digest, control=control)


def process_session(**options: Any) -> Any:
    if sys.platform == "win32":
        return processes().WindowsRenderProcessSession(**options)
    return posix_module().PosixRenderProcessSession(**options)


def shell(windows: str, linux: str) -> tuple[str, ...]:
    return ("/d", "/c", windows) if sys.platform == "win32" else ("-c", linux)


def expected_membership() -> bool:
    """Whether this host verifies job membership, read from the host and never from a result."""
    if sys.platform == "win32":
        return True
    mode = posix_module("posix_containment").probe_containment().mode
    return bool(mode == "cgroup_scope")


def expected_limits_verified() -> bool:
    # Outside a cgroup scope a Linux job is verified only by an address-space limit. The row reads
    # that constant, so it turns when the value is set instead of staying green by habit.
    if expected_membership():
        return True
    return posix_module()._ADDRESS_SPACE_BYTES is not None


def test_owned_process_reads_back_real_job_limits_and_closes_handles(tmp_path: Path) -> None:
    control = Control()
    with command_pin(control, tmp_path) as executable:
        with process_session() as session:
            result = session.run(
                executable,
                shell("echo synthetic", "echo synthetic"),
                cwd=tmp_path,
                control=control,
            )
            assert result.exit_code == 0
            assert result.stdout.strip() == b"synthetic"
            assert result.active_processes == 0
            assert 0 < result.peak_committed_bytes <= RenderJobLimits().child_memory_bytes
            assert result.limits_verified is expected_limits_verified()
            assert str(command_path(tmp_path)) not in repr(result)


def test_opt_in_observer_binds_working_set_to_the_actual_job_process(tmp_path: Path) -> None:
    control = Control()
    observations: list[Any] = []
    with command_pin(control, tmp_path) as executable:
        with process_session(observer=observations.append) as session:
            result = session.run(
                executable,
                shell("echo observed", "echo observed"),
                cwd=tmp_path,
                control=control,
            )
    assert result.exit_code == 0
    assert len(observations) == 1
    observation = observations[0]
    assert observation.process_id > 0
    assert observation.job_membership_verified is expected_membership()
    assert observation.working_set_valid
    assert observation.working_set_failure is None
    assert observation.working_set_sample_count > 0
    assert observation.peak_working_set_bytes > 0
    assert observation.peak_committed_bytes == result.peak_committed_bytes
    assert observation.limits_verified is expected_limits_verified()
    assert observation.executable_fingerprint == executable.fingerprint


def test_closed_multi_input_argument_vector_is_not_limited_to_255_entries(tmp_path: Path) -> None:
    control = Control()
    many = ("x",) * 300
    echo_all = (
        ("/d", "/c", "echo", *many) if sys.platform == "win32" else ("-c", 'echo "$@"', "sh", *many)
    )
    with command_pin(control, tmp_path) as executable, process_session() as session:
        result = session.run(executable, echo_all, cwd=tmp_path, control=control)
        assert result.exit_code == 0 and result.stdout.split() == [b"x"] * 300
        assert session.active_processes == 0
        with pytest.raises(processes().RenderProcessError, match="invalid_request"):
            session.run(executable, ("x",) * 4097, cwd=tmp_path, control=control)


@pytest.mark.parametrize("reason", ["cancelled", "deadline"])
def test_owned_process_cancellation_and_deadline_reap_before_return(
    tmp_path: Path, reason: str
) -> None:
    control = Control(0.2 if reason == "deadline" else 10.0)
    timer = threading.Timer(0.15, control.cancelled.set)
    with command_pin(control, tmp_path) as executable:
        with process_session() as session:
            if reason == "cancelled":
                timer.start()
            try:
                with pytest.raises(processes().RenderProcessError, match=reason):
                    session.run(
                        executable,
                        shell("for /L %n in (0,0,1) do @rem", "while :; do :; done"),
                        cwd=tmp_path,
                        control=control,
                    )
                assert session.active_processes == 0
            finally:
                timer.cancel()
                if reason == "cancelled":
                    timer.join(1)


def test_owned_process_capture_budget_terminates_noisy_child(tmp_path: Path) -> None:
    control = Control()
    with command_pin(control, tmp_path) as executable:
        with process_session() as session:
            with pytest.raises(processes().RenderProcessError, match="resource_limit"):
                session.run(
                    executable,
                    shell(
                        "for /L %n in (1,1,999999) do @echo synthetic",
                        "while :; do echo synthetic; done",
                    ),
                    cwd=tmp_path,
                    control=control,
                    maximum_stdout=64,
                )
            assert session.active_processes == 0


def test_owned_job_denies_a_second_process_instead_of_leaking_a_child(tmp_path: Path) -> None:
    control = Control()
    with command_pin(control, tmp_path) as executable:
        with process_session() as session:
            if sys.platform == "win32":
                result = session.run(
                    executable,
                    ("/d", "/c", "cmd /d /c echo forbidden-child-output"),
                    cwd=tmp_path,
                    control=control,
                )
                assert result.exit_code != 0
                assert b"forbidden-child-output" not in result.stdout
                assert result.active_processes == 0
            else:
                # Linux finds a second process by polling and then ends the whole job, so this
                # child lives long enough to be seen: a much shorter one can end unnoticed.
                script = "/bin/sh -c '/bin/sleep 5'; echo forbidden-child-output"
                with pytest.raises(processes().RenderProcessError, match="resource_limit"):
                    session.run(executable, ("-c", script), cwd=tmp_path, control=control)
                assert session.active_processes == 0


@pytest.mark.skipif(sys.platform != "win32", reason="the Linux job has its own memory rows")
def test_owned_job_refuses_memory_past_its_limit(tmp_path: Path) -> None:
    # The shell cannot allocate on demand, so the child is the base interpreter: the launcher of a
    # virtual environment would start a second process, which the job refuses for another reason.
    control = Control()
    path = Path(getattr(sys, "_base_executable", sys.executable))
    digest = "sha256:" + hashlib.sha256(path.read_bytes()).hexdigest()
    block = 512 * 1024**2
    allocate = (
        "-I",
        "-S",
        "-c",
        f"import sys\ntry: held = bytearray({block})\nexcept MemoryError: sys.exit(7)",
    )
    with processes().pin_render_executable(path, digest, control=control) as executable:
        # The same child under the accepted limit: the block is counted against the job.
        with process_session() as session:
            admitted = session.run(executable, allocate, cwd=tmp_path, control=control)
        assert admitted.exit_code == 0
        assert block <= admitted.peak_committed_bytes <= RenderJobLimits().child_memory_bytes

        limits = replace(RenderJobLimits(), child_memory_bytes=block // 2)
        with process_session(limits=limits) as session:
            refused = session.run(executable, allocate, cwd=tmp_path, control=control)
            assert session.active_processes == 0
        # Windows does not end a process at this limit: the allocation fails inside it, and the exit
        # code beside the admitted control is the proof. The reported peak is not compared with the
        # limit: the job can count the refused commit in it, so it may read above the limit.
        assert refused.exit_code == 7


def test_wrong_executable_digest_is_rejected_without_process_creation(tmp_path: Path) -> None:
    path = command_path(tmp_path)
    with pytest.raises(processes().RenderProcessError, match="runtime_unavailable"):
        processes().pin_render_executable(path, "sha256:" + "0" * 64, control=Control())


def test_process_session_cannot_be_copied() -> None:
    with process_session() as session:
        with pytest.raises(TypeError):
            copy.copy(session)


def test_pin_close_during_running_child_defers_os_handle_release(tmp_path: Path) -> None:
    control = Control()
    executable = command_pin(control, tmp_path)
    releases: list[bool] = []
    executable._scope.callback(lambda: releases.append(True))

    def while_running() -> None:
        executable.close()
        assert not releases

    try:
        with process_session() as session:
            session.run(
                executable,
                shell("echo pin", "echo pin"),
                cwd=tmp_path,
                control=control,
                check_staging=while_running,
            )
        assert releases == [True]
    finally:
        executable.close()


def test_process_reports_error_byte_count_without_exposing_diagnostics(tmp_path: Path) -> None:
    control = Control()
    with command_pin(control, tmp_path) as executable, process_session() as session:
        result = session.run(
            executable,
            shell("echo synthetic-error 1>&2", "echo synthetic-error >&2"),
            cwd=tmp_path,
            control=control,
        )
        assert result.exit_code == 0
        assert result.diagnostic_bytes > 0
        assert b"synthetic-error" not in result.stdout
        assert "synthetic-error" not in repr(result)


def test_process_environment_excludes_parent_synthetic_secret(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("H3_SYNTHETIC_PARENT", "synthetic-marker")
    control = Control()
    with command_pin(control, tmp_path) as executable, process_session() as session:
        result = session.run(
            executable,
            shell(
                "if defined H3_SYNTHETIC_PARENT (echo leaked) else (echo excluded)",
                'if [ -n "${H3_SYNTHETIC_PARENT+x}" ]; then echo leaked; else echo excluded; fi',
            ),
            cwd=tmp_path,
            control=control,
        )
        assert result.stdout.strip() == b"excluded"


def test_process_enforces_actual_cumulative_cpu_budget(tmp_path: Path) -> None:
    control = Control()
    limits = replace(RenderJobLimits(), child_cpu_seconds=1)
    with (
        command_pin(control, tmp_path) as executable,
        process_session(limits=limits) as session,
    ):
        with pytest.raises(processes().RenderProcessError, match="resource_limit"):
            session.run(
                executable,
                shell("for /L %n in (0,0,1) do @rem", "while :; do :; done"),
                cwd=tmp_path,
                control=control,
            )
        assert session.active_processes == 0
