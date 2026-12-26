"""Closed, platform-independent containment configuration contracts."""

from __future__ import annotations

import errno
import importlib
import math
import subprocess
from collections.abc import Iterator
from pathlib import Path
from typing import Any

import pytest


def test_limits_validate_closed_finite_values_and_round_trip() -> None:
    module = importlib.import_module("comfyui_h3_context.adapters.posix_containment")
    limits = module.JobLimits(
        wall_seconds=2,
        cpu_seconds=1,
        address_space_bytes=256 * 1024**2,
        file_size_bytes=1024,
        open_files=32,
        max_processes=3,
        memory_bytes=256 * 1024**2,
        tasks=16,
    )
    assert limits.to_config()["cpu_seconds"] == 1
    assert limits.to_config()["max_processes"] == 3
    for field, value in (
        ("wall_seconds", math.nan),
        ("cpu_seconds", True),
        ("open_files", 2),
        ("max_processes", 0),
        ("tasks", -1),
    ):
        with pytest.raises(ValueError):
            module.JobLimits(**{field: value})


def test_protocol_refuses_unknown_keys_and_oversized_arguments() -> None:
    module = importlib.import_module("comfyui_h3_context.adapters.posix_job_supervisor")
    limits_module = importlib.import_module("comfyui_h3_context.adapters.posix_containment")
    config = dict(
        schema="posix-tool-job/2",
        descriptors=[],
        environment={},
        cwd="/",
        argv=["tool"],
        limits=limits_module.JobLimits().to_config(),
        execution=dict(mode="fd_verified", identity=[0, 1, 1, 0, 0]),
    )
    module.validate_config(config)
    for broken in (
        {**config, "unrecognized": "not permitted"},
        {**config, "argv": ["x" * 9000]},
        {**config, "limits": {**config["limits"], "extra": 1}},
        {**config, "execution": {"mode": [], "identity": [0, 1, 1, 0, 0]}},
        {**config, "execution": {"mode": "fd_verified", "identity": [0, True, 1, 0, 0]}},
        {**config, "execution": {"mode": "unknown", "identity": [0, 1, 1, 0, 0]}},
    ):
        with pytest.raises(ValueError):
            module.validate_config(broken)


@pytest.mark.parametrize("value", [math.nan, math.inf, -math.inf])
def test_config_rejects_nonfinite_float_subclasses_independently_of_comparison_results(
    value: float,
) -> None:
    module = importlib.import_module("comfyui_h3_context.adapters.posix_job_supervisor")
    limits = importlib.import_module("comfyui_h3_context.adapters.posix_containment").JobLimits()

    class ClaimedRange(float):
        def __gt__(self, other: float, /) -> bool:
            return True

        def __le__(self, other: float, /) -> bool:
            return True

    config: dict[str, Any] = dict(
        schema="posix-tool-job/2",
        descriptors=[],
        environment={},
        cwd="/",
        argv=["tool"],
        limits=limits.to_config(),
        execution=dict(mode="fd_verified", identity=[1, 2, 3, 4, 5]),
    )
    config["limits"]["wall_seconds"] = ClaimedRange(value)
    with pytest.raises(ValueError, match="^invalid_job_wall_limit$"):
        module.validate_config(config)


def test_cgroup_translation_has_explicit_thread_and_memory_limits() -> None:
    module = importlib.import_module("comfyui_h3_context.adapters.posix_containment")
    argv = module.cgroup_prefix("h3-tool-0123456789abcdef.scope", module.JobLimits())
    assert argv[0] == "/usr/bin/systemd-run"
    assert "--user" in argv and "--scope" in argv and "--collect" in argv
    assert "--wait" not in argv
    assert "MemorySwapMax=0" in argv and any(value.startswith("TasksMax=") for value in argv)
    with pytest.raises(ValueError):
        module.cgroup_prefix("foreign.scope;bad", module.JobLimits())


def test_limits_preserve_distinct_constructor_fields_and_defaults() -> None:
    module = importlib.import_module("comfyui_h3_context.adapters.posix_containment")
    assert module.JobLimits().to_config() == dict(
        wall_seconds=30,
        cpu_seconds=30,
        address_space_bytes=None,
        file_size_bytes=1024**3,
        open_files=128,
        max_processes=None,
        memory_bytes=None,
        tasks=256,
    )
    limits = module.JobLimits(2.5, 3, 1024**3, 4096, 37, 5, 8192, 11)
    assert limits.to_config() == dict(
        wall_seconds=2.5,
        cpu_seconds=3,
        address_space_bytes=1024**3,
        file_size_bytes=4096,
        open_files=37,
        max_processes=5,
        memory_bytes=8192,
        tasks=11,
    )


@pytest.mark.parametrize("memory", [None, 123456789])
def test_scope_arguments_preserve_exact_limits_and_boundary(memory: int | None) -> None:
    module = importlib.import_module("comfyui_h3_context.adapters.posix_containment")
    unit = "h3-tool-0123456789abcdef.scope"
    actual = module.cgroup_prefix(unit, module.JobLimits(memory_bytes=memory, tasks=17))
    assert actual == (
        "/usr/bin/systemd-run",
        "--user",
        "--scope",
        "--collect",
        "--quiet",
        "--unit=" + unit,
        "-p",
        "MemoryMax=" + ("infinity" if memory is None else str(memory)),
        "-p",
        "MemorySwapMax=0",
        "-p",
        "TasksMax=17",
        "--",
    )
    for invalid in (
        "",
        unit + "\n",
        unit + "extra",
        "h3-tool-0123456789abcde.scope",
        "h3-tool-0123456789abcdeg.scope",
        "h3-tool-0123456789ABCDEF.scope",
        "h3-tool-0123456789abcdefXscope",
    ):
        with pytest.raises(ValueError, match="^invalid_job_scope$"):
            module.cgroup_prefix(invalid, module.JobLimits())


@pytest.mark.parametrize("blocked_at", [(), (0,), (1,), (0, 2)])
@pytest.mark.parametrize("write_size", [1, 3])
def test_config_pipe_keeps_exact_bytes_across_partial_writes_and_retry(
    monkeypatch: pytest.MonkeyPatch, blocked_at: tuple[int, ...], write_size: int
) -> None:
    import os
    import sys

    if sys.platform != "linux":
        pytest.skip("native nonblocking pipe")
    module = importlib.import_module("comfyui_h3_context.adapters.posix_containment")
    read_fd, write_fd = os.pipe()
    os.set_blocking(read_fd, False)
    payload = b"distinct configuration payload across partial writes"
    copied = 0
    calls = 0

    class Writes:
        def __getattr__(self, name: str) -> object:
            return getattr(os, name)

        def write(self, fd: int, data: bytes | memoryview) -> int:
            nonlocal copied, calls
            attempt = calls
            calls += 1
            assert calls <= len(payload) + len(blocked_at) + 1, "config copy made no progress"
            if attempt in blocked_at:
                raise BlockingIOError("injected transient pipe backpressure")
            count = min(write_size, len(data))
            assert copied + count <= len(payload), "config copy repeated bytes"
            written = os.write(fd, data[:count])
            copied += written
            return written

    monkeypatch.setattr(module, "os", Writes())
    from types import SimpleNamespace

    clock_reads = 0

    def near_deadline() -> float:
        nonlocal clock_reads
        clock_reads += 1
        return 10.0 if clock_reads == 1 else 12.5

    monkeypatch.setattr(module, "time", SimpleNamespace(monotonic=near_deadline))
    try:
        module._write_config(write_fd, payload)
        assert not os.get_blocking(write_fd)
        assert copied == len(payload)
        assert os.read(read_fd, len(payload) + 1) == payload
    finally:
        os.close(write_fd)
        os.close(read_fd)


@pytest.mark.parametrize("failure", ["elapsed", "not-ready", "zero-write", "negative-write"])
def test_config_pipe_refuses_deadline_and_nonprogress_without_writing(
    monkeypatch: pytest.MonkeyPatch, failure: str
) -> None:
    import os
    import sys
    from types import SimpleNamespace

    if sys.platform != "linux":
        pytest.skip("native nonblocking pipe")
    module = importlib.import_module("comfyui_h3_context.adapters.posix_containment")
    read_fd, write_fd = os.pipe()
    times = iter([10.0, 13.0 if failure == "elapsed" else 11.0])
    monkeypatch.setattr(module, "time", SimpleNamespace(monotonic=lambda: next(times)))
    selected: list[float] = []

    def ready(fds: tuple[int, ...], timeout: float, *, write: bool = False) -> list[int]:
        assert (fds, write) == ((write_fd,), True)
        selected.append(timeout)
        return [] if failure == "not-ready" else list(fds)

    writes: list[int] = []

    class Writes:
        def __getattr__(self, name: str) -> object:
            return getattr(os, name)

        def write(self, fd: int, data: bytes | memoryview) -> int:
            assert fd == write_fd and bytes(data) == b"config"
            writes.append(fd)
            return -1 if failure == "negative-write" else 0

    monkeypatch.setattr(module, "wait_ready", ready)
    monkeypatch.setattr(module, "os", Writes())
    try:
        expected = (
            "job_startup_deadline"
            if failure in {"elapsed", "not-ready"}
            else "job_config_write_failed"
        )
        with pytest.raises(RuntimeError, match="^" + expected + "$"):
            module._write_config(write_fd, b"config")
        assert selected == ([] if failure == "elapsed" else [2.0])
        assert writes == ([] if failure in {"elapsed", "not-ready"} else [write_fd])
        assert not os.get_blocking(write_fd)
    finally:
        os.close(write_fd)
        os.close(read_fd)


@pytest.mark.parametrize("cleanup", [True, False])
def test_wait_maps_distinct_usage_fields_and_caches_typed_result(
    monkeypatch: pytest.MonkeyPatch, cleanup: bool
) -> None:
    import json
    import os
    import subprocess
    import sys

    if sys.platform != "linux":
        pytest.skip("native status pipe")
    module = importlib.import_module("comfyui_h3_context.adapters.posix_containment")
    monkeypatch.setattr(
        module,
        "probe_containment",
        lambda: module.ContainmentCapability("supervisor", "user_manager_unavailable"),
    )
    job = module.PosixJob(module.JobLimits(), prefer="supervisor")
    read_fd, write_fd = os.pipe()
    process = subprocess.Popen([sys.executable, "-I", "-S", "-B", "-c", "pass"])
    try:
        process.wait(timeout=3)
        payload = dict(
            schema="posix-tool-job/2",
            reason="tool_exited",
            exit_code=23,
            cleanup_succeeded=cleanup,
            limits_verified=False,
            usage=dict(cpu_seconds=1.25, max_rss_kib=2345.5),
        )
        os.write(write_fd, json.dumps(payload).encode("ascii"))
        os.close(write_fd)
        write_fd = -1
        # Feed the consumer a real closed status pipe independently of the producer's
        # usual values, so field swaps cannot hide behind truthiness or equal counters.
        job.process, job._status = process, read_fd
        read_fd = -1
        result = job.wait(timeout=2)
        assert result.mode == "supervisor" and result.reason == "tool_exited"
        assert result.exit_code == 23 and type(result.exit_code) is int
        assert result.cleanup_succeeded is cleanup
        assert result.cpu_seconds == 1.25 and type(result.cpu_seconds) is float
        assert result.max_rss_kib == 2345.5 and type(result.max_rss_kib) is float
        assert result.cgroup_memory_peak is None and result.cgroup_cpu_usec is None
        assert job.wait(timeout=0) is result
    finally:
        if write_fd >= 0:
            os.close(write_fd)
        job.close()
        if read_fd >= 0:
            os.close(read_fd)


def test_limits_capability_and_results_cannot_be_rewritten() -> None:
    from dataclasses import FrozenInstanceError

    module = importlib.import_module("comfyui_h3_context.adapters.posix_containment")
    values = (
        (module.JobLimits(), "wall_seconds", 1),
        (
            module.ContainmentCapability("supervisor", "user_manager_unavailable"),
            "mode",
            "cgroup_scope",
        ),
        (
            module.JobStats("supervisor", "tool_exited", 0, True, 1.5, 2048.0),
            "cleanup_succeeded",
            False,
        ),
    )
    for value, name, replacement in values:
        with pytest.raises(FrozenInstanceError):
            setattr(value, name, replacement)


@pytest.mark.parametrize("missing", ["platform", "pidfd_open", "fork", "pidfd_send_signal"])
def test_capability_refuses_each_missing_native_primitive_without_probing(
    monkeypatch: pytest.MonkeyPatch, missing: str
) -> None:
    from types import SimpleNamespace

    module = importlib.import_module("comfyui_h3_context.adapters.posix_containment")
    monkeypatch.setattr(module, "_PROBE", None)
    monkeypatch.setattr(
        module, "sys", SimpleNamespace(platform="win32" if missing == "platform" else "linux")
    )
    primitives = {name: object() for name in ("pidfd_open", "fork") if name != missing}
    monkeypatch.setattr(module, "os", SimpleNamespace(**primitives))
    signal = {} if missing == "pidfd_send_signal" else dict(pidfd_send_signal=object())
    monkeypatch.setattr(module, "signal", SimpleNamespace(**signal))

    def forbidden(*args: object, **kwargs: object) -> None:
        pytest.fail("capability probe crossed a missing native prerequisite")

    monkeypatch.setattr(module, "Path", forbidden)
    monkeypatch.setattr(module, "pin_system_helper", forbidden)
    consulted: list[str] = []

    def refused_fallback() -> bool:
        consulted.append(missing)
        return False

    # A missing wrapper is not refused by itself: the direct kernel call is tried first.
    monkeypatch.setattr(module, "pidfd_fallback_probe", refused_fallback)
    result = module.probe_containment()
    assert result.mode == "unavailable"
    assert result.reason == "native_primitives_unavailable"
    assert consulted == ([missing] if missing.startswith("pidfd") else [])


@pytest.mark.parametrize("missing", ["pidfd_open", "pidfd_send_signal"])
def test_capability_goes_on_when_the_direct_call_stands_in_for_a_missing_wrapper(
    monkeypatch: pytest.MonkeyPatch, missing: str
) -> None:
    from types import SimpleNamespace

    module = importlib.import_module("comfyui_h3_context.adapters.posix_containment")
    monkeypatch.setattr(module, "_PROBE", None)
    monkeypatch.setattr(module, "sys", SimpleNamespace(platform="linux"))
    primitives: dict[str, object] = dict(fork=object(), geteuid=lambda: 1234)
    if missing != "pidfd_open":
        primitives["pidfd_open"] = object()
    monkeypatch.setattr(module, "os", SimpleNamespace(**primitives))
    signal = {} if missing == "pidfd_send_signal" else dict(pidfd_send_signal=object())
    monkeypatch.setattr(module, "signal", SimpleNamespace(**signal))
    monkeypatch.setattr(module, "pidfd_fallback_probe", lambda: True)
    monkeypatch.setattr(module, "Path", lambda name: SimpleNamespace(exists=lambda: False))
    result = module.probe_containment()
    assert (result.mode, result.reason) == ("supervisor", "user_manager_unavailable")


@pytest.mark.parametrize(
    "case",
    ["no-bus", "success", "no-controllers", "query-failed", "os-error", "runtime-error", "timeout"],
)
def test_capability_query_is_bounded_content_free_and_cached(
    monkeypatch: pytest.MonkeyPatch, case: str
) -> None:
    import subprocess
    from contextlib import contextmanager
    from types import SimpleNamespace

    module = importlib.import_module("comfyui_h3_context.adapters.posix_containment")
    monkeypatch.setattr(module, "_PROBE", None)
    monkeypatch.setattr(module, "sys", SimpleNamespace(platform="linux"))
    monkeypatch.setattr(
        module, "os", SimpleNamespace(pidfd_open=object(), fork=object(), geteuid=lambda: 1234)
    )
    monkeypatch.setattr(module, "signal", SimpleNamespace(pidfd_send_signal=object()))
    paths: list[str] = []
    calls: list[str] = []

    class ProbePath:
        def __init__(self, name: str) -> None:
            assert name in {"/run/user/1234/bus", "/sys/fs/cgroup/cgroup.controllers"}
            self.name = name
            paths.append(name)

        def exists(self) -> bool:
            assert self.name == "/run/user/1234/bus"
            return case != "no-bus"

        def is_file(self) -> bool:
            assert self.name == "/sys/fs/cgroup/cgroup.controllers"
            return case != "no-controllers"

    def validate() -> None:
        calls.append("validate")

    @contextmanager
    def helper(name: str) -> Iterator[SimpleNamespace]:
        assert name == "systemctl"
        calls.append("enter")
        try:
            yield SimpleNamespace(exec_path="/proc/self/fd/91", fd=91, validate=validate)
        finally:
            calls.append("exit")

    def run(argv: tuple[str, ...], **kwargs: object) -> subprocess.CompletedProcess[bytes]:
        assert argv == ("/proc/self/fd/91", "--user", "show", "--property=Version", "--value")
        assert kwargs == dict(
            pass_fds=(91,),
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            timeout=3,
            check=False,
        )
        calls.append("run")
        if case == "os-error":
            raise OSError("injected query failure")
        if case == "runtime-error":
            raise RuntimeError("injected helper refusal")
        if case == "timeout":
            raise subprocess.TimeoutExpired(argv, 3)
        return subprocess.CompletedProcess(argv, 1 if case == "query-failed" else 0)

    monkeypatch.setattr(module, "Path", ProbePath)
    monkeypatch.setattr(module, "pin_system_helper", helper)
    monkeypatch.setattr(
        module,
        "subprocess",
        SimpleNamespace(
            run=run, DEVNULL=subprocess.DEVNULL, TimeoutExpired=subprocess.TimeoutExpired
        ),
    )
    result = module.probe_containment()
    assert result.mode == ("cgroup_scope" if case == "success" else "supervisor")
    assert result.reason == (
        "scope_requires_native_admission" if case == "success" else "user_manager_unavailable"
    )
    assert calls == ([] if case == "no-bus" else ["enter", "validate", "run", "exit"])
    previous = (list(paths), list(calls))
    assert module.probe_containment() is result
    assert (paths, calls) == previous


def test_config_accepts_exact_protocol_and_numeric_endpoints() -> None:
    import copy

    supervisor = importlib.import_module("comfyui_h3_context.adapters.posix_job_supervisor")
    containment = importlib.import_module("comfyui_h3_context.adapters.posix_containment")
    base = dict(
        schema="posix-tool-job/2",
        descriptors=[],
        environment={},
        cwd="/",
        argv=["tool"],
        limits=containment.JobLimits().to_config(),
        execution=dict(mode="fd_verified", identity=[11, 22, 33, 44, 55]),
    )
    cases = [base]
    for mode in ("fd_verified", "sealed_memfd"):
        changed = copy.deepcopy(base)
        changed["execution"]["mode"] = mode
        cases.append(changed)
    for argv in (["a"], ["a"] * 4096, ["a" * 8192]):
        changed = copy.deepcopy(base)
        changed["argv"] = argv
        cases.append(changed)
    for field, values in (
        ("wall_seconds", [5e-324, 1.25, 86400]),
        ("cpu_seconds", [1, 86400]),
        ("open_files", [16, 65536]),
        ("tasks", [1, 65536]),
        ("file_size_bytes", [1, 2**60]),
        ("address_space_bytes", [None, 1, 2**60]),
        ("max_processes", [None, 1, 2**60]),
        ("memory_bytes", [None, 1, 2**60]),
    ):
        for value in values:
            changed = copy.deepcopy(base)
            changed["limits"][field] = value
            cases.append(changed)
    for config in cases:
        assert supervisor.validate_config(config) is config


def test_config_rejects_each_invalid_field_with_its_closed_diagnostic() -> None:
    import copy

    supervisor = importlib.import_module("comfyui_h3_context.adapters.posix_job_supervisor")
    containment = importlib.import_module("comfyui_h3_context.adapters.posix_containment")
    base = dict(
        schema="posix-tool-job/2",
        descriptors=[],
        environment={},
        cwd="/",
        argv=["tool"],
        limits=containment.JobLimits().to_config(),
        execution=dict(mode="fd_verified", identity=[11, 22, 33, 44, 55]),
    )
    cases: list[tuple[object, str]] = [
        (None, "invalid_job_config"),
        ([], "invalid_job_config"),
        ({**base, "extra": 1}, "invalid_job_config"),
        ({key: value for key, value in base.items() if key != "execution"}, "invalid_job_config"),
        ({**base, "schema": "other/1"}, "invalid_job_schema"),
    ]

    class IntegerSubclass(int):
        pass

    execution: object
    for execution in (
        None,
        [],
        {},
        {**base["execution"], "extra": 1},
        {"identity": [11, 22, 33, 44, 55]},
        {"mode": "fd_verified"},
        {"mode": [], "identity": [11, 22, 33, 44, 55]},
        {"mode": "unknown", "identity": [11, 22, 33, 44, 55]},
    ):
        cases.append(({**base, "execution": execution}, "invalid_execution_identity"))
    for identity in (
        (),
        None,
        [11] * 4,
        [11] * 6,
        [11, True, 33, 44, 55],
        [11, 22.0, 33, 44, 55],
        [11, IntegerSubclass(22), 33, 44, 55],
        [11, "22", 33, 44, 55],
    ):
        cases.append(
            (
                {**base, "execution": {**base["execution"], "identity": identity}},
                "invalid_execution_identity",
            )
        )
    for argv in ((), None, [], ["a"] * 4097, [""], ["a" * 8193], ["a\0b"], [1], ["tool", False]):
        cases.append(({**base, "argv": argv}, "invalid_job_argv"))
    limits: object
    for limits in (None, [], {}, {**base["limits"], "extra": 1}):
        cases.append(({**base, "limits": limits}, "invalid_job_limits"))
    for field in base["limits"]:
        values = [True, False, "1", None, 0, -1, 2**60 + 1, 1.5, IntegerSubclass(1)]
        if field == "wall_seconds":
            values = [True, False, "1", None, 0, -1, 86401, math.inf, -math.inf, math.nan]
        elif field in {"address_space_bytes", "max_processes", "memory_bytes"}:
            values.remove(None)
        for value in values:
            changed = copy.deepcopy(base)
            changed["limits"][field] = value
            reason = (
                "invalid_job_wall_limit" if field == "wall_seconds" else "invalid_job_integer_limit"
            )
            cases.append((changed, reason))
    for field, value, reason in (
        ("open_files", 15, "invalid_job_descriptor_limit"),
        ("open_files", 65537, "invalid_job_descriptor_limit"),
        ("tasks", 65537, "invalid_job_descriptor_limit"),
        ("cpu_seconds", 86401, "invalid_job_cpu_limit"),
    ):
        changed = copy.deepcopy(base)
        changed["limits"][field] = value
        cases.append((changed, reason))
    for value, reason in cases:
        with pytest.raises(ValueError, match="^" + reason + "$"):
            supervisor.validate_config(value)


@pytest.mark.parametrize("operation", ["write", "spawn", "wait", "close"])
def test_native_job_operations_refuse_other_platforms_before_os_access(
    monkeypatch: pytest.MonkeyPatch, operation: str
) -> None:
    from types import SimpleNamespace

    module = importlib.import_module("comfyui_h3_context.adapters.posix_containment")
    monkeypatch.setattr(
        module,
        "probe_containment",
        lambda: module.ContainmentCapability("supervisor", "user_manager_unavailable"),
    )
    job = module.PosixJob(module.JobLimits(), prefer="supervisor")
    monkeypatch.setattr(module, "sys", SimpleNamespace(platform="win32"))

    class NoOperatingSystem:
        def __getattr__(self, name: str) -> object:
            pytest.fail("native syscall reached on an unsupported platform: " + name)

    monkeypatch.setattr(module, "os", NoOperatingSystem())
    with pytest.raises(RuntimeError, match="^native_supervisor_unavailable$"):
        if operation == "write":
            module._write_config(-1, b"config")
        elif operation == "spawn":
            job.spawn(
                SimpleNamespace(), ("unopened-tool",), descriptors=(), environment={}, cwd="/"
            )
        elif operation == "wait":
            job.wait(timeout=0)
        else:
            job.close()


@pytest.mark.parametrize("write", [False, True])
def test_waiting_refuses_other_platforms_before_polling(
    monkeypatch: pytest.MonkeyPatch, write: bool
) -> None:
    from types import SimpleNamespace

    module = importlib.import_module("comfyui_h3_context.adapters.posix_job_supervisor")
    monkeypatch.setattr(module, "sys", SimpleNamespace(platform="win32"))

    class NoPoller:
        def __getattr__(self, name: str) -> object:
            pytest.fail("unsupported platform reached a native wait: " + name)

    monkeypatch.setattr(module, "select", NoPoller())
    with pytest.raises(RuntimeError, match="^native_supervisor_unavailable$"):
        module.wait_ready((-1,), 0, write=write)


@pytest.mark.parametrize(
    "operation", ["read", "send", "admit", "reap", "cleanup", "tool", "supervise"]
)
def test_supervisor_native_operations_refuse_other_platforms_before_os_access(
    monkeypatch: pytest.MonkeyPatch, operation: str
) -> None:
    from types import SimpleNamespace

    module = importlib.import_module("comfyui_h3_context.adapters.posix_job_supervisor")
    monkeypatch.setattr(module, "sys", SimpleNamespace(platform="win32"))

    class NoOperatingSystem:
        def __getattr__(self, name: str) -> object:
            pytest.fail("unsupported platform reached native operation: " + name)

    def forbidden(*args: object, **kwargs: object) -> None:
        pytest.fail("unsupported platform reached a native collaborator")

    monkeypatch.setattr(module, "os", NoOperatingSystem())
    monkeypatch.setattr(module, "signal", NoOperatingSystem())
    monkeypatch.setattr(module, "_prctl", forbidden)
    monkeypatch.setattr(module, "_identity", forbidden)
    monkeypatch.setattr(module, "_discover", forbidden)
    with pytest.raises(RuntimeError, match="^native_supervisor_unavailable$"):
        if operation == "read":
            module._read_config(-1, -1)
        elif operation == "send":
            module._OwnedProcess(0, 0, -1).send(0)
        elif operation == "admit":
            module._admit_child(0, 0)
        elif operation == "reap":
            module._reap({}, {})
        elif operation == "cleanup":
            module._cleanup({}, {}, {})
        elif operation == "tool":
            module._tool_child(-1, 0, {}, -1)
        else:
            module.supervise(-1, -1, -1, -1)


def test_status_consumer_rejects_independently_invalid_fields() -> None:
    import copy
    import json
    import os
    import subprocess
    import sys

    if sys.platform != "linux":
        pytest.skip("native status pipe")
    module = importlib.import_module("comfyui_h3_context.adapters.posix_containment")
    base: dict[str, Any] = dict(
        schema="posix-tool-job/2",
        reason="tool_exited",
        exit_code=0,
        cleanup_succeeded=True,
        limits_verified=False,
        usage=dict(cpu_seconds=1.25, max_rss_kib=2345.5),
    )
    cases: list[object] = [
        None,
        [],
        {},
        {**base, "extra": 1},
        {key: value for key, value in base.items() if key != "usage"},
        {**base, "schema": "unknown/1"},
        {**base, "reason": "unknown"},
        {**base, "reason": []},
    ]
    for cleanup in (None, 0, 1, "true"):
        cases.append({**base, "cleanup_succeeded": cleanup})
    for verified in (None, 0, 1, "true"):
        cases.append({**base, "limits_verified": verified})
    for exit_code in (True, False, 1.0, "0"):
        cases.append({**base, "exit_code": exit_code})
    usage: object
    for usage in (None, [], {}, ["cpu_seconds", "max_rss_kib"], {**base["usage"], "extra": 1}):
        cases.append({**base, "usage": usage})
    for field in ("cpu_seconds", "max_rss_kib"):
        for value in (True, "1", None, -0.25, math.inf, -math.inf, math.nan):
            changed = copy.deepcopy(base)
            changed["usage"][field] = value
            cases.append(changed)
    process = subprocess.Popen([sys.executable, "-I", "-S", "-B", "-c", "pass"])
    process.wait(timeout=3)
    for status_payload in cases:
        job = module.PosixJob(module.JobLimits(), prefer="supervisor")
        read_fd, write_fd = os.pipe()
        payload = json.dumps(status_payload).encode("ascii")
        assert len(payload) < 512
        try:
            assert os.write(write_fd, payload) == len(payload)
        finally:
            os.close(write_fd)
        job.process, job._status = process, read_fd
        try:
            with pytest.raises(RuntimeError, match="^invalid_job_status$"):
                job.wait(timeout=2)
        finally:
            try:
                job.close()
            except RuntimeError:
                # Re-reading an already-consumed invalid report can fail again;
                # close must still release its owned status descriptor.
                pass
            with pytest.raises(OSError):
                os.fstat(read_fd)


@pytest.mark.parametrize("size", [65536, 65537])
def test_config_reader_enforces_exact_encoded_byte_limit(tmp_path: Path, size: int) -> None:
    import json
    import os
    import sys

    if sys.platform != "linux":
        pytest.skip("native selectable descriptors")
    supervisor = importlib.import_module("comfyui_h3_context.adapters.posix_job_supervisor")
    containment = importlib.import_module("comfyui_h3_context.adapters.posix_containment")
    value = dict(
        schema="posix-tool-job/2",
        descriptors=[],
        environment={},
        cwd="/",
        argv=["tool"],
        limits=containment.JobLimits().to_config(),
        execution=dict(mode="fd_verified", identity=[11, 22, 33, 44, 55]),
    )
    encoded = json.dumps(value).encode("ascii")
    path = tmp_path / "config-bytes"
    path.write_bytes(encoded + b" " * (size - len(encoded)))
    reader, writer = os.pipe()
    try:
        with path.open("rb") as stream:
            if size == 65536:
                assert supervisor._read_config(stream.fileno(), reader) == value
            else:
                with pytest.raises(ValueError, match="^job_config_too_large$"):
                    supervisor._read_config(stream.fileno(), reader)
    finally:
        os.close(writer)
        os.close(reader)


def test_config_reader_prioritizes_closed_owner_and_exact_startup_deadline(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import os
    import sys
    from types import SimpleNamespace

    if sys.platform != "linux":
        pytest.skip("native configuration and lifeline pipes")
    supervisor = importlib.import_module("comfyui_h3_context.adapters.posix_job_supervisor")
    reader, writer = os.pipe()
    lifeline, owner = os.pipe()
    os.close(owner)
    os.close(writer)
    try:
        with pytest.raises(ValueError, match="^owner_closed_during_startup$"):
            supervisor._read_config(reader, lifeline)
        times = iter([10.0, 13.0])
        monkeypatch.setattr(supervisor, "time", SimpleNamespace(monotonic=lambda: next(times)))
        with pytest.raises(ValueError, match="^job_startup_deadline$"):
            supervisor._read_config(reader, lifeline)
    finally:
        os.close(reader)
        os.close(lifeline)


@pytest.mark.parametrize("size", [4096, 4097])
def test_status_pipe_enforces_exact_encoded_byte_limit(size: int) -> None:
    import json
    import os
    import subprocess
    import sys

    if sys.platform != "linux":
        pytest.skip("native status pipe")
    import fcntl

    module = importlib.import_module("comfyui_h3_context.adapters.posix_containment")
    value = dict(
        schema="posix-tool-job/2",
        reason="tool_exited",
        exit_code=0,
        cleanup_succeeded=True,
        limits_verified=False,
        usage=dict(cpu_seconds=1.25, max_rss_kib=2345.5),
    )
    encoded = json.dumps(value).encode("ascii")
    reader, writer = os.pipe()
    try:
        if fcntl.fcntl(writer, fcntl.F_GETPIPE_SZ) < size:
            pytest.skip("host pipe cannot buffer one complete boundary sample")
        assert os.write(writer, encoded + b" " * (size - len(encoded))) == size
    except BaseException:
        os.close(reader)
        raise
    finally:
        os.close(writer)
    process = subprocess.Popen([sys.executable, "-I", "-S", "-B", "-c", "pass"])
    process.wait(timeout=3)
    job = module.PosixJob(module.JobLimits(), prefer="supervisor")
    job.process, job._status = process, reader
    try:
        if size == 4096:
            assert job.wait(timeout=2).cleanup_succeeded is True
        else:
            with pytest.raises(RuntimeError, match="^job_status_too_large$"):
                job.wait(timeout=2)
    finally:
        try:
            job.close()
        except RuntimeError:
            pass
        with pytest.raises(OSError):
            os.fstat(reader)


def test_supervisor_entry_validates_cli_before_dispatch_and_preserves_result(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from types import SimpleNamespace

    module = importlib.import_module("comfyui_h3_context.adapters.posix_job_supervisor")
    calls: list[tuple[int, ...]] = []
    state = dict(code=0)

    def supervise(*values: int) -> int:
        calls.append(values)
        return state["code"]

    monkeypatch.setattr(module, "supervise", supervise)
    for platform, arguments in (
        ("win32", ["3", "4", "5", "6"]),
        ("linux", []),
        ("linux", ["3", "4", "5"]),
        ("linux", ["3", "4", "5", "6", "7"]),
        ("linux", ["3", "4", "5", "6", "6"]),
        ("linux", ["3", "4", "5", "5"]),
        ("linux", ["2", "4", "5", "6"]),
        ("linux", ["-1", "4", "5", "6"]),
        ("linux", ["3.0", "4", "5", "6"]),
    ):
        monkeypatch.setattr(
            module, "sys", SimpleNamespace(platform=platform, argv=["owner", *arguments])
        )
        assert module.main() == 2
        assert not calls
    for code in (0, 1):
        state["code"] = code
        monkeypatch.setattr(
            module, "sys", SimpleNamespace(platform="linux", argv=["owner", "3", "7", "11", "19"])
        )
        assert module.main() == code
        assert calls.pop() == (3, 7, 11, 19)
    assert not calls


def test_config_reader_sets_actual_nonblocking_flags_and_respects_readiness(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import json
    import os
    import sys
    from types import SimpleNamespace

    if sys.platform != "linux":
        pytest.skip("native configuration and lifeline flags")
    supervisor = importlib.import_module("comfyui_h3_context.adapters.posix_job_supervisor")
    limits = importlib.import_module("comfyui_h3_context.adapters.posix_containment").JobLimits()
    value = dict(
        schema="posix-tool-job/2",
        descriptors=[],
        environment={},
        cwd="/",
        argv=["tool"],
        limits=limits.to_config(),
        execution=dict(mode="fd_verified", identity=[11, 22, 33, 44, 55]),
    )
    reader, writer = os.pipe()
    lifeline, owner = os.pipe()
    os.write(writer, json.dumps(value).encode())
    os.close(writer)
    os.write(owner, b"x")
    selections = 0
    clock_reads = 0
    allowed: list[int] = []

    def now() -> float:
        nonlocal clock_reads
        clock_reads += 1
        return 10.0 if clock_reads == 1 else 12.75

    def ready(fds: tuple[int, ...], timeout: float, *, write: bool = False) -> list[int]:
        nonlocal selections
        assert fds == (reader, lifeline) and not write
        assert not os.get_blocking(reader) and not os.get_blocking(lifeline)
        assert timeout == 0.25
        selections += 1
        assert selections <= 3, "startup reader did not finish its finite input"
        allowed[:] = [lifeline if selections == 1 else reader]
        return list(allowed)

    class Reads:
        def __getattr__(self, name: str) -> object:
            return getattr(os, name)

        def read(self, fd: int, size: int) -> bytes:
            assert fd in allowed, "startup attempted a read before readiness"
            return os.read(fd, size)

    monkeypatch.setattr(supervisor, "os", Reads())
    monkeypatch.setattr(supervisor, "wait_ready", ready)
    monkeypatch.setattr(supervisor, "time", SimpleNamespace(monotonic=now))
    try:
        assert supervisor._read_config(reader, lifeline) == value
        assert selections == 3
    finally:
        os.close(reader)
        os.close(lifeline)
        os.close(owner)


@pytest.mark.parametrize("expired", [False, True])
@pytest.mark.parametrize("omitted", [False, True])
def test_status_wait_respects_actual_pipe_flags_and_the_requested_deadline(
    monkeypatch: pytest.MonkeyPatch, expired: bool, omitted: bool
) -> None:
    import json
    import os
    import sys
    from types import SimpleNamespace

    if sys.platform != "linux":
        pytest.skip("native status descriptor flags")
    module = importlib.import_module("comfyui_h3_context.adapters.posix_containment")
    job = module.PosixJob(module.JobLimits(wall_seconds=7), prefer="supervisor")
    budget = 12 if omitted else 2
    reader, writer = os.pipe()
    value = dict(
        schema="posix-tool-job/2",
        reason="tool_exited",
        exit_code=0,
        cleanup_succeeded=True,
        limits_verified=False,
        usage=dict(cpu_seconds=0, max_rss_kib=0),
    )
    os.write(writer, json.dumps(value).encode())
    os.close(writer)
    reads = 0
    waits: list[float] = []

    def now() -> float:
        nonlocal reads
        reads += 1
        assert reads < 15, "status wait ignored its requested deadline"
        return 10.0 if reads == 1 else 10.0 + budget - (0 if expired else 0.05)

    def ready(fds: tuple[int, ...], timeout: float, *, write: bool = False) -> list[int]:
        assert not expired, "status wait attempted I/O at its expired deadline"
        assert fds == (reader,) and not write
        assert not os.get_blocking(reader)
        assert timeout == pytest.approx(0.05)
        return list(fds)

    job.process = SimpleNamespace(returncode=0, wait=lambda *, timeout: waits.append(timeout))
    job._status = reader
    monkeypatch.setattr(module, "time", SimpleNamespace(monotonic=now))
    monkeypatch.setattr(module, "wait_ready", ready)
    try:
        if expired:
            with pytest.raises(TimeoutError, match="^job_status_deadline$"):
                job.wait(timeout=None if omitted else 2)
            assert waits == []
        else:
            assert job.wait(timeout=None if omitted else 2).cleanup_succeeded is True
            assert waits == [pytest.approx(0.05)]
        assert not os.get_blocking(reader)
    finally:
        os.close(reader)


@pytest.mark.parametrize("failed", [False, True])
def test_job_context_closes_its_owner_after_success_or_caller_failure(
    monkeypatch: pytest.MonkeyPatch, failed: bool
) -> None:
    from types import SimpleNamespace

    module = importlib.import_module("comfyui_h3_context.adapters.posix_containment")
    limits = module.JobLimits()
    closed: list[bool] = []
    owner = SimpleNamespace(close=lambda: closed.append(True))

    def create(actual: object, *, prefer: str) -> object:
        assert actual is limits and prefer == "supervisor"
        return owner

    monkeypatch.setattr(module, "PosixJob", create)
    failure = ValueError("caller failure")

    def invoke() -> None:
        with module.open_job(limits, prefer="supervisor") as entered:
            assert entered is owner and not closed
            if failed:
                raise failure

    if failed:
        with pytest.raises(ValueError) as caught:
            invoke()
        assert caught.value is failure
    else:
        invoke()
    assert closed == [True]


def test_supervisor_entry_closes_only_its_expected_dispatch_errors(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from types import SimpleNamespace

    module = importlib.import_module("comfyui_h3_context.adapters.posix_job_supervisor")
    monkeypatch.setattr(
        module, "sys", SimpleNamespace(platform="linux", argv=["owner", "3", "4", "5", "6"])
    )
    for failure in (
        OSError("closed descriptor"),
        ValueError("closed configuration"),
        RuntimeError("unexpected programmer fault"),
    ):

        def failed(*values: int, failure: BaseException = failure) -> int:
            raise failure

        monkeypatch.setattr(module, "supervise", failed)
        if isinstance(failure, RuntimeError):
            with pytest.raises(RuntimeError) as caught:
                module.main()
            assert caught.value is failure
        else:
            assert module.main() == 2


def test_reaping_keeps_distinct_exit_codes_additive_cpu_and_maximum_rss(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from types import SimpleNamespace

    module = importlib.import_module("comfyui_h3_context.adapters.posix_job_supervisor")
    monkeypatch.setattr(module, "sys", SimpleNamespace(platform="linux"))
    pending = iter(
        [
            (101, 0, SimpleNamespace(ru_utime=0.25, ru_stime=0.5, ru_maxrss=100)),
            (102, 7 << 8, SimpleNamespace(ru_utime=0.125, ru_stime=0.375, ru_maxrss=200)),
            (0, 0, None),
            ChildProcessError(),
        ]
    )

    def wait4(pid: int, flags: int) -> Any:
        assert (pid, flags) == (-1, 1)
        observed = next(pending)
        if isinstance(observed, BaseException):
            raise observed
        return observed

    monkeypatch.setattr(
        module,
        "os",
        SimpleNamespace(
            wait4=wait4, WNOHANG=1, waitstatus_to_exitcode=lambda value: {0: 0, 7 << 8: 7}[value]
        ),
    )
    exits: dict[int, int] = {}
    usage = dict(cpu_seconds=1.5, max_rss_kib=150.0)
    assert module._reap(exits, usage) is False
    assert exits == {101: 0, 102: 7}
    assert usage == dict(cpu_seconds=2.75, max_rss_kib=200)
    assert module._reap(exits, usage) is True
    assert exits == {101: 0, 102: 7} and usage == dict(cpu_seconds=2.75, max_rss_kib=200)


def test_job_construction_selects_capability_without_allocating_process_resources(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    module = importlib.import_module("comfyui_h3_context.adapters.posix_containment")
    limits = module.JobLimits(wall_seconds=7, cpu_seconds=3, tasks=19)
    for mode, reason in (
        ("supervisor", "user_manager_unavailable"),
        ("cgroup_scope", "scope_requires_native_admission"),
    ):
        capability = module.ContainmentCapability(mode, reason)
        monkeypatch.setattr(module, "probe_containment", lambda capability=capability: capability)
        for preference in ("auto", "supervisor", "cgroup_scope"):
            if preference == "cgroup_scope" and mode != "cgroup_scope":
                with pytest.raises(RuntimeError, match="^cgroup_scope_unavailable$"):
                    module.PosixJob(limits, prefer=preference)
                continue
            job = module.PosixJob(limits, prefer=preference)
            assert job.limits is limits
            assert job.mode == (mode if preference == "auto" else preference)
            assert job.reason == reason
            assert job.process is None
            assert job._lifeline is job._status is job._pidfd is job._stats is None
            assert job._closed is False
            assert job._cgroup is job._cgroup_identity is None and job._scope_teardown_done is False
            assert job._preference == preference
            assert module.cgroup_prefix(job._unit, limits)[5] == "--unit=" + job._unit
    monkeypatch.setattr(
        module,
        "probe_containment",
        lambda: module.ContainmentCapability("unavailable", "native_primitives_unavailable"),
    )
    with pytest.raises(RuntimeError, match="^native_primitives_unavailable$"):
        module.PosixJob(limits)
    for wrong_limits, preference in (({}, "auto"), (None, "auto"), (limits, "unknown")):
        with pytest.raises(ValueError, match="^invalid_job_request$"):
            module.PosixJob(wrong_limits, prefer=preference)


@pytest.mark.parametrize("memory", [None, 123456])
@pytest.mark.parametrize(
    "case",
    [
        "valid",
        "valid-colon",
        "valid-tilde",
        "stat-failed",
        "relative",
        "parent",
        "foreign-unit",
        "legacy-only",
        "memory",
        "tasks",
        "swap",
        "missing",
        "exited",
        "deadline",
    ],
)
def test_scope_admission_checks_mapped_kernel_records_before_remembering_identity(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    memory: int | None,
    case: str,
) -> None:
    from pathlib import PurePosixPath
    from types import SimpleNamespace

    module = importlib.import_module("comfyui_h3_context.adapters.posix_containment")
    monkeypatch.setattr(
        module,
        "probe_containment",
        lambda: module.ContainmentCapability("cgroup_scope", "scope_requires_native_admission"),
    )
    job = module.PosixJob(module.JobLimits(memory_bytes=memory, tasks=17), prefer="cgroup_scope")
    job.process = SimpleNamespace(pid=1234, poll=lambda: 1 if case == "exited" else None)
    root = tmp_path / "cgroups"
    root.mkdir()
    group = "/group/" + job._unit
    if case == "valid-colon":
        group = "/group:section/" + job._unit
    elif case == "valid-tilde":
        group = "/~group/" + job._unit
    if case == "relative":
        group = "group/" + job._unit
    elif case == "parent":
        group = "/group/../" + job._unit
    elif case == "foreign-unit":
        group = "/group/foreign.scope"
    # Kernel cgroup names may contain colons; map them to a portable owned
    # fixture while checking the exact relative locator passed by the unit.
    candidate: Path = root / "mapped-group" / job._unit
    candidate.mkdir(parents=True)
    expected = "max" if memory is None else str(memory)
    for name, value in (
        ("memory.max", "999" if case == "memory" else expected),
        ("pids.max", "18" if case == "tasks" else "17"),
        ("memory.swap.max", "1" if case == "swap" else "0"),
    ):
        (candidate / name).write_text(value + "\n", encoding="ascii")
    if case == "missing":
        (candidate / "pids.max").unlink()
    record = tmp_path / "proc-cgroup"
    record.write_text(
        "1:legacy:/foreign\n" + ("" if case == "legacy-only" else "0::" + group + "\n"),
        encoding="ascii",
    )

    class ScopeRoot:
        def __truediv__(self, relative: str) -> Path:
            assert relative == group.lstrip("/")
            return candidate

    def path(value: str) -> Any:
        if value == "/proc/1234/cgroup":
            return record
        if value == "/sys/fs/cgroup":
            return ScopeRoot()
        return PurePosixPath(value)

    clock = [10.0]
    clock_reads = 0

    def now() -> float:
        nonlocal clock_reads
        clock_reads += 1
        assert clock_reads < 10, "scope admission repeated without bounded progress"
        value = clock[0]
        if case == "deadline":
            clock[0] = 12.0
        return value

    def sleep(seconds: float) -> None:
        assert seconds > 0
        clock[0] += 2
        assert clock[0] <= 16, "scope admission ignored its startup deadline"

    monkeypatch.setattr(module, "Path", path)
    monkeypatch.setattr(module, "time", SimpleNamespace(monotonic=now, sleep=sleep))
    if case == "stat-failed":
        actual_stat = Path.stat

        def stat(queried: Path, *args: Any, **kwargs: Any) -> Any:
            if queried == candidate:
                raise PermissionError("injected admission identity refusal")
            return actual_stat(queried, *args, **kwargs)

        monkeypatch.setattr(Path, "stat", stat)
        with pytest.raises(PermissionError):
            job._admit_scope()
        assert job._cgroup is job._cgroup_identity is None
    elif case.startswith("valid"):
        job._admit_scope()
        observed = candidate.stat()
        assert job._cgroup == candidate and job._cgroup_identity == (
            observed.st_dev,
            observed.st_ino,
        )
    else:
        reason = (
            "cgroup_limits_mismatch"
            if case in {"memory", "tasks", "swap"}
            else "cgroup_scope_admission_failed"
        )
        with pytest.raises(RuntimeError, match="^" + reason + "$"):
            job._admit_scope()
        assert job._cgroup is job._cgroup_identity is None
        assert clock[0] <= 12, "scope admission exceeded its two-second startup budget"


@pytest.mark.parametrize("extra", [0, 2])
def test_config_reader_limits_consumption_across_short_reads(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    extra: int,
) -> None:
    import importlib
    import json
    import os as real_os
    import sys

    if sys.platform != "linux":
        pytest.skip("native selectable config descriptors")
    supervisor = importlib.import_module("comfyui_h3_context.adapters.posix_job_supervisor")
    containment = importlib.import_module("comfyui_h3_context.adapters.posix_containment")
    config = dict(
        schema="posix-tool-job/2",
        descriptors=[],
        environment={},
        cwd="/",
        argv=["unused-tool"],
        limits=containment.JobLimits().to_config(),
        execution=dict(mode="fd_verified", identity=[0, 1, 1, 0, 0]),
    )
    encoded = json.dumps(config, allow_nan=False).encode("ascii")
    size = supervisor.CONFIG_LIMIT + extra
    path = tmp_path / "config-stream"
    path.write_bytes(encoded + b" " * (size - len(encoded)))
    lifeline, owner = real_os.pipe()
    consumed = calls = 0
    with path.open("rb") as stream:
        config_fd = stream.fileno()

        class ShortReads:
            def __getattr__(self, name: str) -> object:
                return getattr(real_os, name)

            def read(self, fd: int, count: int) -> bytes:
                nonlocal consumed, calls
                if fd != config_fd:
                    return real_os.read(fd, count)
                calls += 1
                assert calls <= supervisor.CONFIG_LIMIT + 4, "reader did not progress"
                assert 0 < count
                assert consumed + count <= supervisor.CONFIG_LIMIT + 1
                part = real_os.read(fd, min(count, 997))
                consumed += len(part)
                return part

        monkeypatch.setattr(supervisor, "os", ShortReads())
        try:
            if extra == 0:
                assert supervisor._read_config(config_fd, lifeline) == config
                assert consumed == supervisor.CONFIG_LIMIT
            else:
                with pytest.raises(ValueError, match="^job_config_too_large$"):
                    supervisor._read_config(config_fd, lifeline)
                assert consumed == supervisor.CONFIG_LIMIT + 1
                assert stream.tell() == supervisor.CONFIG_LIMIT + 1
            assert calls > 2, "the regression did not exercise a partial stream"
        finally:
            real_os.close(owner)
            real_os.close(lifeline)


@pytest.mark.parametrize("extra", [0, 2])
def test_status_reader_keeps_one_sentinel_budget_across_real_partial_pipe_reads(
    monkeypatch: pytest.MonkeyPatch,
    extra: int,
) -> None:
    import importlib
    import json
    import os as real_os
    import sys
    from types import SimpleNamespace

    if sys.platform != "linux":
        pytest.skip("native selectable status pipe")
    module = importlib.import_module("comfyui_h3_context.adapters.posix_containment")
    value = dict(
        schema="posix-tool-job/2",
        reason="tool_exited",
        exit_code=0,
        cleanup_succeeded=True,
        limits_verified=False,
        usage=dict(cpu_seconds=0, max_rss_kib=0),
    )
    encoded = json.dumps(value, separators=(",", ":")).encode("ascii")
    cap = len(encoded)
    reader, writer = real_os.pipe()
    try:
        data = encoded + b" " * extra
        assert real_os.write(writer, data) == len(data)
    finally:
        real_os.close(writer)
    consumed = calls = 0
    waits: list[float] = []
    job = module.PosixJob(module.JobLimits(), prefer="supervisor")
    job._status = reader
    job.process = SimpleNamespace(returncode=0, wait=lambda timeout: waits.append(timeout))

    class ShortReads:
        def __getattr__(self, name: str) -> object:
            return getattr(real_os, name)

        def read(self, fd: int, count: int) -> bytes:
            nonlocal consumed, calls
            assert fd == reader
            calls += 1
            assert calls <= cap + 2 and 0 < count
            assert consumed + count <= cap + 1
            part = real_os.read(fd, min(count, 7))
            consumed += len(part)
            return part

    monkeypatch.setattr(module, "STATUS_LIMIT", cap)
    monkeypatch.setattr(module, "os", ShortReads())
    try:
        if extra:
            with pytest.raises(RuntimeError, match="^job_status_too_large$"):
                job.wait(timeout=1)
            assert consumed == cap + 1 and waits == []
        else:
            stats = job.wait(timeout=1)
            assert stats.reason == "tool_exited" and stats.exit_code == 0
            assert stats.cleanup_succeeded and consumed == cap and len(waits) == 1
        assert calls > 2
    finally:
        job._status = None
        real_os.close(reader)


@pytest.mark.parametrize("caller_error", [False, True])
def test_open_job_omitted_preference_is_auto_and_closes_the_exact_yielded_owner(
    monkeypatch: pytest.MonkeyPatch,
    caller_error: bool,
) -> None:
    import importlib
    from types import SimpleNamespace

    module = importlib.import_module("comfyui_h3_context.adapters.posix_containment")
    limits = module.JobLimits(wall_seconds=2)
    calls: list[tuple[object, str]] = []
    closed: list[bool] = []
    owner = SimpleNamespace(close=lambda: closed.append(True))
    primary = ValueError("caller failed inside default context")

    def construct(actual: object, *, prefer: str) -> object:
        calls.append((actual, prefer))
        return owner

    monkeypatch.setattr(module, "PosixJob", construct)
    if caller_error:
        with pytest.raises(ValueError) as caught:
            with module.open_job(limits) as actual:
                assert actual is owner
                raise primary
        assert caught.value is primary
    else:
        with module.open_job(limits) as actual:
            assert actual is owner
    assert calls == [(limits, "auto")] and calls[0][0] is limits
    assert closed == [True]


def _job_config() -> dict[str, Any]:
    limits = importlib.import_module("comfyui_h3_context.adapters.posix_containment").JobLimits()
    return dict(
        schema="posix-tool-job/2",
        argv=["tool"],
        limits=limits.to_config(),
        execution=dict(mode="fd_verified", identity=[0, 1, 1, 0, 0]),
        descriptors=[],
        environment={},
        cwd="/",
    )


@pytest.mark.parametrize(
    ("field", "value", "reason"),
    (
        ("descriptors", None, "invalid_job_descriptors"),
        ("descriptors", (3,), "invalid_job_descriptors"),
        ("descriptors", [2], "invalid_job_descriptors"),
        ("descriptors", [True], "invalid_job_descriptors"),
        ("descriptors", [5, 5], "invalid_job_descriptors"),
        ("descriptors", [2**20], "invalid_job_descriptors"),
        ("descriptors", list(range(3, 3 + 1025)), "invalid_job_descriptors"),
        ("environment", None, "invalid_job_environment"),
        ("environment", {"": "x"}, "invalid_job_environment"),
        ("environment", {"A=B": "x"}, "invalid_job_environment"),
        ("environment", {"A": 1}, "invalid_job_environment"),
        ("environment", {"A": "x\0y"}, "invalid_job_environment"),
        ("cwd", None, "invalid_job_directory"),
        ("cwd", "", "invalid_job_directory"),
        ("cwd", "relative/dir", "invalid_job_directory"),
        ("cwd", "/a\0b", "invalid_job_directory"),
    ),
)
def test_config_refuses_an_unusable_tool_context(field: str, value: object, reason: str) -> None:
    module = importlib.import_module("comfyui_h3_context.adapters.posix_job_supervisor")
    with pytest.raises(ValueError, match="^" + reason + "$"):
        module.validate_config({**_job_config(), field: value})


@pytest.mark.parametrize("field", ["descriptors", "environment", "cwd"])
def test_config_has_no_inherit_default_for_the_tool_context(field: str) -> None:
    module = importlib.import_module("comfyui_h3_context.adapters.posix_job_supervisor")
    config = _job_config()
    del config[field]
    with pytest.raises(ValueError, match="^invalid_job_config$"):
        module.validate_config(config)


def test_peak_committed_bytes_prefers_the_scope_peak() -> None:
    module = importlib.import_module("comfyui_h3_context.adapters.posix_containment")
    bare = module.JobStats("supervisor", "tool_exited", 0, True, 1.0, 2048.0)
    scoped = module.JobStats("cgroup_scope", "tool_exited", 0, True, 1.0, 2048.0, 12345, 1)
    assert bare.peak_committed_bytes == 2048 * 1024 and bare.limits_verified is False
    assert scoped.peak_committed_bytes == 12345


@pytest.mark.parametrize("raised", ["timeout", "other"])
def test_a_close_that_times_out_raises_a_built_in_error(
    monkeypatch: pytest.MonkeyPatch, raised: str
) -> None:
    module = importlib.import_module("comfyui_h3_context.adapters.posix_containment")
    failure: Exception = (
        subprocess.TimeoutExpired(("synthetic-tool",), 2) if raised == "timeout" else ValueError()
    )

    def release(_job: object) -> None:
        raise failure

    monkeypatch.setattr(module.PosixJob, "_release_owner", release)
    job = object.__new__(module.PosixJob)
    with pytest.raises(TimeoutError if raised == "timeout" else ValueError) as caught:
        job.close()
    if raised == "timeout":
        assert caught.value.__cause__ is failure
        assert "synthetic-tool" not in str(caught.value)
    else:
        assert caught.value is failure


def _linux_supervisor(monkeypatch: pytest.MonkeyPatch, machine: str) -> Any:
    from types import SimpleNamespace

    module = importlib.import_module("comfyui_h3_context.adapters.posix_job_supervisor")
    monkeypatch.setattr(module, "sys", SimpleNamespace(platform="linux"))
    monkeypatch.setattr(
        module,
        "os",
        SimpleNamespace(
            uname=lambda: SimpleNamespace(machine=machine),
            getpid=lambda: 41,
            close=lambda descriptor: None,
            strerror=lambda code: "kernel",
        ),
    )
    monkeypatch.setattr(module, "signal", SimpleNamespace())
    return module


def test_the_pidfd_helpers_use_the_callers_wrappers_first(monkeypatch: pytest.MonkeyPatch) -> None:
    from types import SimpleNamespace

    module = _linux_supervisor(monkeypatch, "x86_64")
    monkeypatch.setattr(module, "_pidfd_call", lambda *arguments: pytest.fail("direct call"))
    sent: list[tuple[int, int]] = []
    native = SimpleNamespace(
        pidfd_open=lambda pid: pid + 1,
        pidfd_send_signal=lambda descriptor, number: sent.append((descriptor, number)),
    )
    assert module.pidfd_open(5, native) == 6
    module.pidfd_send_signal(6, 9, native)
    assert sent == [(6, 9)]


def test_the_pidfd_helpers_call_the_kernel_where_the_wrappers_are_missing(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    module = _linux_supervisor(monkeypatch, "aarch64")
    calls: list[tuple[int, tuple[object, ...]]] = []

    def direct(number: int, argtypes: tuple[object, ...], *arguments: object) -> int:
        assert len(argtypes) == len(arguments)
        calls.append((number, arguments))
        return 77

    monkeypatch.setattr(module, "_pidfd_call", direct)
    assert module.pidfd_open(5, object()) == 77
    module.pidfd_send_signal(77, 9, object())
    assert calls == [(434, (5, 0)), (424, (77, 9, None, 0))]
    assert module.pidfd_fallback_probe() is True
    assert calls[2:] == [(434, (41, 0)), (424, (77, 0, None, 0))]


@pytest.mark.parametrize("code", [errno.ENOSYS, errno.EPERM, errno.EINVAL])
def test_a_refused_direct_call_reads_unavailable(
    monkeypatch: pytest.MonkeyPatch, code: int
) -> None:
    module = _linux_supervisor(monkeypatch, "x86_64")

    def refused(*arguments: object) -> int:
        raise OSError(code, "kernel")

    monkeypatch.setattr(module, "_pidfd_call", refused)
    assert module.pidfd_fallback_probe() is False


def test_the_direct_call_is_refused_on_an_unlisted_machine(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    module = _linux_supervisor(monkeypatch, "riscv64")
    with pytest.raises(OSError) as caught:
        module.pidfd_open(5, object())
    assert caught.value.errno == errno.ENOSYS
    assert module.pidfd_fallback_probe() is False


def _sealing(present: bool, seals: list[tuple[int, int]]) -> tuple[Any, Any]:
    """A fake ``os`` and ``fcntl`` pair, with or without the whole set of sealed-memory names."""
    from types import SimpleNamespace

    def command(descriptor: int, number: int, argument: int = 0) -> int:
        seals.append((number, argument))
        return 0 if number == 1033 else 15

    system = SimpleNamespace(memfd_create=lambda name, flags: 100 + flags)
    commands = SimpleNamespace(fcntl=command)
    if present:
        system.MFD_CLOEXEC, system.MFD_ALLOW_SEALING = 1, 2
        names = ("F_ADD_SEALS", "F_GET_SEALS", "F_SEAL_SEAL", "F_SEAL_SHRINK", "F_SEAL_GROW")
        for name, value in zip((*names, "F_SEAL_WRITE"), (1033, 1034, 1, 2, 4, 8), strict=True):
            setattr(commands, name, value)
    return system, commands


def test_the_interpreters_own_names_make_the_sealed_file_without_libc(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    module = _linux_supervisor(monkeypatch, "x86_64")
    monkeypatch.setattr(module, "libc_memfd_create", lambda: pytest.fail("libc call"))
    system, commands = _sealing(True, [])
    assert module.create_sealable_memfd("probe", system, commands) == 103
    assert module.sealed_memfd_usable(system, commands) is True
    assert module.required_seals(commands) == 15


@pytest.mark.parametrize("missing", ["memfd_create", "MFD_ALLOW_SEALING", "F_ADD_SEALS"])
def test_libc_makes_and_proves_the_sealed_file_where_a_name_is_missing(
    monkeypatch: pytest.MonkeyPatch, missing: str
) -> None:
    module = _linux_supervisor(monkeypatch, "x86_64")
    module.os.write = lambda descriptor, data: len(data)
    created: list[tuple[str, int]] = []

    def create(name: str, flags: int) -> int:
        created.append((name, flags))
        return 7

    monkeypatch.setattr(module, "libc_memfd_create", lambda: create)
    seals: list[tuple[int, int]] = []
    system, commands = _sealing(True, seals)
    delattr(commands if missing.startswith("F_") else system, missing)
    assert module.sealed_memfd_usable(system, commands) is True
    assert created == [("h3-seal-probe", 3)]
    assert seals == [(1033, 15), (1034, 0)]


@pytest.mark.parametrize("answer", ["no-function", "refused", "seals-not-held"])
def test_a_sealed_file_that_cannot_be_proven_reads_unavailable(
    monkeypatch: pytest.MonkeyPatch, answer: str
) -> None:
    module = _linux_supervisor(monkeypatch, "aarch64")
    module.os.write = lambda descriptor, data: len(data)
    system, commands = _sealing(False, [])

    def refused(name: str, flags: int) -> int:
        raise OSError(errno.ENOSYS, "kernel")

    creator = {"no-function": None, "refused": refused, "seals-not-held": lambda *arguments: 7}
    monkeypatch.setattr(module, "libc_memfd_create", lambda: creator[answer])
    if answer == "seals-not-held":
        commands.fcntl = lambda descriptor, number, argument=0: 0
    assert module.sealed_memfd_usable(system, commands) is False
