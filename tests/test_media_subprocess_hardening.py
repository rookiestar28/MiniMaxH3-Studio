"""real media subprocess lifecycle regressions."""

from __future__ import annotations

import ast
import io
import json
import os
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from collections.abc import Callable, Iterator
from contextlib import contextmanager, suppress
from dataclasses import replace
from decimal import Decimal
from pathlib import Path
from queue import Empty, Queue
from typing import cast
from unittest.mock import patch

import pytest
from jsonschema import Draft202012Validator
from jsonschema.exceptions import ValidationError
from test_av_reconstruction_media import _fp, _stub_media_pins
from test_m25_media_derivative_generator import _fingerprint, _video_facts

from comfyui_h3_context import host_canary
from comfyui_h3_context.adapters import (
    authoring_derivative_generator,
    boundary_excerpt_media,
    keyframe_match_media,
    media_runtime_manager,
    seam_observation_media,
)
from comfyui_h3_context.adapters.av_reconstruction_media import QualifiedAVMediaAdapter
from comfyui_h3_context.adapters.media_subprocess import (
    MediaProcessInvocation,
    OwnedOutputLease,
    ProcessCapture,
    ProcessStatus,
    SubprocessMediaRunner,
    _terminate_process,
    _tool_environment,
    build_ffmpeg_invocation,
    create_output_lease,
)
from comfyui_h3_context.core.errors import MediaProcessError
from comfyui_h3_context.core.media_admission import MediaAllowlist, MediaLimits
from comfyui_h3_context.core.media_host_class import HostClass, running_host_class


def limits() -> MediaLimits:
    return MediaLimits(
        max_bytes=1_000_000,
        max_duration_seconds=Decimal("60"),
        max_width=4096,
        max_height=4096,
        max_frame_rate=Decimal("120"),
        max_frames=512,
        max_sample_rate=96_000,
        max_channels=8,
        max_references=4,
        max_temp_bytes=2_000_000,
        max_decoded_bytes=4_000_000,
        max_probe_stdout_bytes=64_000,
        max_probe_stderr_bytes=8_000,
        max_wall_time_seconds=Decimal("10"),
        max_redirects=2,
    )


def allowlist() -> MediaAllowlist:
    return MediaAllowlist(
        protocols=("file", "https"),
        containers=("mp4", "mov", "png", "wav"),
        video_codecs=("h264", "png"),
        audio_codecs=("aac", "pcm_s16le"),
    )


class _CountingCancellation:
    def __init__(self, cancel_at: int) -> None:
        self.calls = 0
        self.cancel_at = cancel_at

    def is_cancelled(self) -> bool:
        self.calls += 1
        return self.calls >= self.cancel_at


class _RaisingCancellation:
    def is_cancelled(self) -> bool:
        raise RuntimeError("private cancellation failure")


class _NeverReapedProcess:
    """Boundary fake for the post-signal non-reap classification branch."""

    def __init__(self) -> None:
        self.pid = 4242
        self.stdin = None
        self.stdout = io.BytesIO()
        self.stderr = io.BytesIO()
        self.returncode = None

    def poll(self) -> None:
        return None

    def wait(self, timeout: float) -> int:
        raise subprocess.TimeoutExpired(("ffmpeg",), timeout)


class _ExitedProcess:
    def __init__(self) -> None:
        self.pid = 4243
        self.stdin = None
        self.stdout = io.BytesIO()
        self.stderr = io.BytesIO()
        self.returncode = 0

    def poll(self) -> int:
        return 0

    def wait(self, timeout: float) -> int:
        return 0


class _StuckReaderThread:
    def start(self) -> None:
        return

    def join(self, timeout: float) -> None:
        return

    def is_alive(self) -> bool:
        return True


class MediaSubprocessHardeningTests(unittest.TestCase):
    @unittest.skipUnless(sys.platform == "linux", "native POSIX default-session cleanup")
    def test_default_session_terminates_term_ignoring_child_and_grandchild(self) -> None:
        harness = Path(__file__).parent / "fixtures" / "posix_media_session_probe.py"
        with tempfile.TemporaryDirectory() as temporary:
            for cause in ("cancel", "deadline"):
                with self.subTest(cause=cause):
                    result = subprocess.run(
                        [sys.executable, "-B", str(harness), cause, str(Path(temporary) / cause)],
                        capture_output=True,
                        start_new_session=True,
                        timeout=10,
                        check=True,
                    )
                    observed = json.loads(result.stdout)
                    self.assertTrue(observed["isolated"])
                    self.assertTrue(observed["cleanup_succeeded"])
                    self.assertEqual(observed["remaining"], [])
                    self.assertEqual(
                        observed["status"], "cancelled" if cause == "cancel" else "timed_out"
                    )
                    self.assertLess(observed["elapsed"], 2)

    @unittest.skipUnless(sys.platform == "linux", "native POSIX session ownership")
    def test_default_invocation_owns_session_without_opt_in(self) -> None:
        if sys.platform != "linux":
            self.skipTest("native POSIX session ownership")
        invocation = MediaProcessInvocation(
            tool="ffmpeg",
            executable=sys.executable,
            argv=(
                sys.executable,
                "-I",
                "-S",
                "-B",
                "-c",
                "import os,json; print(json.dumps([os.getpid(),os.getsid(0),os.getpgrp()]))",
            ),
            protocol_whitelist=("file",),
            format_whitelist=("mp4",),
            codec_whitelist=("h264",),
            timeout_seconds=Decimal("2"),
            max_stdout_bytes=1024,
            max_stderr_bytes=1024,
        )
        self.assertFalse(invocation.start_new_session)
        capture = SubprocessMediaRunner().run(invocation)
        self.assertEqual(capture.status, ProcessStatus.SUCCEEDED)
        pid, session, group = json.loads(capture.stdout)
        self.assertEqual(pid, session)
        self.assertEqual(pid, group)
        self.assertNotEqual(group, os.getpgrp())

    def test_issued_lease_identity_cannot_be_reassigned_to_caller_path(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            base = Path(temporary)
            lease = create_output_lease(base / "owned", suffix=".bin")
            foreign_directory = base / "caller-owned"
            foreign_directory.mkdir()
            foreign_file = foreign_directory / "keep.bin"
            foreign_file.write_bytes(b"keep")

            with self.assertRaises(AttributeError):
                lease.root = base  # type: ignore[misc]
            with self.assertRaises(AttributeError):
                lease.path = foreign_file  # type: ignore[misc]

            lease.release()
            self.assertEqual(foreign_file.read_bytes(), b"keep")
            self.assertTrue(foreign_directory.is_dir())

    def test_non_reaped_process_cannot_report_cleanup_success(self) -> None:
        process = _NeverReapedProcess()
        invocation = self._invocation(("ffmpeg",), timeout="0.01")
        with (
            patch(
                "comfyui_h3_context.adapters.media_subprocess.subprocess.Popen",
                return_value=process,
            ),
            patch(
                "comfyui_h3_context.adapters.media_subprocess._terminate_process",
                return_value=True,
            ),
        ):
            capture = SubprocessMediaRunner().run(invocation)

        self.assertEqual(capture.status, ProcessStatus.TIMED_OUT)
        self.assertFalse(capture.reaped)
        self.assertFalse(capture.cleanup_succeeded)
        self.assertGreaterEqual(capture.cleanup_errors, 1)

    def test_a_real_child_sees_only_the_closed_environment(self) -> None:
        # The base interpreter, not the venv launcher: the launcher adds __PYVENV_LAUNCHER__.
        interpreter = getattr(sys, "_base_executable", sys.executable)
        expected = (
            {"SYSTEMROOT", "WINDIR", "TEMP", "TMP", "AV_LOG_FORCE_NOCOLOR"}
            if os.name == "nt"
            else {"LC_ALL", "TMPDIR", "AV_LOG_FORCE_NOCOLOR"}
        )
        # IMPORTANT: Windows on ARM64 itself gives a new process PROCESSOR_ARCHITECTURE, with the
        # child's own architecture. Admit that one name, on that class only, and check that its
        # value is not the parent's.
        added = (
            {"PROCESSOR_ARCHITECTURE"} if running_host_class() is HostClass.WINDOWS_ARM64 else set()
        )
        # Names only for everything else: a server variable's value must never reach a test log.
        shown = expected | added
        child = (
            "import json, os, sysconfig; names = sorted(os.environ); "
            f"values = {{n: os.environ[n] for n in names if n in {shown!r}}}; "
            "print(json.dumps([names, values, sysconfig.get_platform()]))"
        )
        sentinel = "H3_TEST_SERVER_SECRET"
        parent = {sentinel: "must-not-reach-a-tool", "PROCESSOR_ARCHITECTURE": "H3_PARENT_VALUE"}
        with patch.dict(os.environ, parent):
            capture = SubprocessMediaRunner().run(self._python_invocation(interpreter, child))

        self.assertEqual(capture.status, ProcessStatus.SUCCEEDED)
        names, values, build = json.loads(capture.stdout)
        self.assertFalse(sentinel in names, "the child saw a server variable")
        self.assertEqual(sorted(set(names) - added), sorted(expected))
        if "PROCESSOR_ARCHITECTURE" in added.intersection(names):
            own = {"win-arm64": "ARM64", "win-amd64": "AMD64"}[build]
            self.assertEqual(values["PROCESSOR_ARCHITECTURE"], own)
        temporary = tempfile.gettempdir()
        self.assertEqual(values["AV_LOG_FORCE_NOCOLOR"], "1")
        if os.name == "nt":
            self.assertEqual((values["TEMP"], values["TMP"]), (temporary, temporary))
            self.assertEqual(values["SYSTEMROOT"], os.environ["SystemRoot"])
            self.assertEqual(values["WINDIR"], os.environ["SystemRoot"])
        else:
            self.assertEqual((values["TMPDIR"], values["LC_ALL"]), (temporary, "C"))

    @unittest.skipUnless(os.name == "nt", "the render backend's block is the Windows one")
    def test_windows_names_equal_the_render_backends(self) -> None:
        # Found by content, never by line: the backend is edited by other items.
        backend = (
            Path(__file__)
            .resolve()
            .parents[1]
            .joinpath("comfyui_h3_context", "adapters", "authoring_render_process.py")
        )
        blocks = [
            {key.value for key in node.value.keys if isinstance(key, ast.Constant)}
            for node in ast.walk(ast.parse(backend.read_text(encoding="utf-8")))
            if isinstance(node, ast.Assign)
            and isinstance(node.value, ast.Dict)
            and any(isinstance(t, ast.Name) and t.id == "environment" for t in node.targets)
        ]
        self.assertEqual(blocks, [set(_tool_environment())])

    def _python_invocation(self, interpreter: str, code: str) -> MediaProcessInvocation:
        return MediaProcessInvocation(
            tool="ffmpeg",
            argv=(interpreter, "-I", "-c", code),
            executable=interpreter,
            protocol_whitelist=("file",),
            format_whitelist=("mp4",),
            codec_whitelist=("h264",),
            timeout_seconds=Decimal("30"),
            max_stdout_bytes=65_536,
            max_stderr_bytes=4096,
            start_new_session=os.name == "posix",
        )

    def _refused_without_starting(self) -> None:
        invocation = self._python_invocation(sys.executable, "pass")
        with patch("comfyui_h3_context.adapters.media_subprocess.subprocess.Popen") as popen:
            capture = SubprocessMediaRunner().run(invocation)

        self.assertEqual(capture.status, ProcessStatus.SPAWN_FAILED)
        popen.assert_not_called()

    @unittest.skipUnless(os.name == "nt", "SystemRoot is a Windows variable")
    def test_a_server_without_system_root_starts_no_tool(self) -> None:
        with patch.dict(os.environ, {"SystemRoot": ""}):
            self._refused_without_starting()

    def test_no_usable_temporary_directory_starts_no_tool(self) -> None:
        with patch(
            "comfyui_h3_context.adapters.media_subprocess.tempfile.gettempdir",
            side_effect=FileNotFoundError("no usable temporary directory"),
        ):
            self._refused_without_starting()

    @unittest.skipUnless(os.name == "nt", "Windows system executable boundary")
    def test_windows_termination_ignores_path_poisoned_taskkill(self) -> None:
        process = _NeverReapedProcess()
        with tempfile.TemporaryDirectory() as temporary:
            poison = (Path(temporary) / "taskkill.exe").resolve()
            poison.write_bytes(b"attacker-controlled executable")
            with (
                patch.dict(os.environ, {"PATH": str(poison.parent)}, clear=False),
                patch(
                    "comfyui_h3_context.adapters.media_subprocess.subprocess.run",
                    return_value=subprocess.CompletedProcess(("taskkill",), 0),
                ) as run,
            ):
                self.assertEqual(Path(shutil.which("taskkill") or "").resolve(), poison)
                self.assertTrue(_terminate_process(cast(subprocess.Popen[bytes], process)))

            argv = run.call_args.args[0]
            selected = Path(argv[0]).resolve()
            self.assertTrue(selected.is_absolute())
            self.assertEqual(selected.name.casefold(), "taskkill.exe")
            self.assertNotEqual(selected, poison)
            self.assertIn("system32", tuple(part.casefold() for part in selected.parts))
            system_root = os.environ["SystemRoot"]
            self.assertEqual(
                run.call_args.kwargs.get("env"), {"SystemRoot": system_root, "WINDIR": system_root}
            )

    def test_stuck_reader_cannot_report_cleanup_success(self) -> None:
        process = _ExitedProcess()
        invocation = self._invocation(("ffmpeg",))
        with (
            patch(
                "comfyui_h3_context.adapters.media_subprocess.subprocess.Popen",
                return_value=process,
            ),
            patch(
                "comfyui_h3_context.adapters.media_subprocess.threading.Thread",
                side_effect=lambda **_kwargs: _StuckReaderThread(),
            ),
        ):
            capture = SubprocessMediaRunner().run(invocation)

        self.assertEqual(capture.status, ProcessStatus.PIPE_FAILED)
        self.assertTrue(capture.reaped)
        self.assertFalse(capture.reader_threads_joined)
        self.assertFalse(capture.cleanup_succeeded)
        self.assertGreaterEqual(capture.cleanup_errors, 1)

    def test_capture_invariant_rejects_false_cleanup_success(self) -> None:
        with self.assertRaises(MediaProcessError):
            ProcessCapture(
                status=ProcessStatus.TIMED_OUT,
                cleanup_succeeded=True,
                reaped=False,
            )

    def test_process_schema_validates_closed_invocation_and_capture_variants(self) -> None:
        schema_path = (
            Path(__file__).resolve().parents[1]
            / "governance"
            / "contracts"
            / "media_process_v1.schema.json"
        )
        schema = json.loads(schema_path.read_text(encoding="utf-8"))
        variants = schema.get("oneOf")
        self.assertIsInstance(variants, list)
        self.assertEqual(len(variants), 2)

        validator = Draft202012Validator(schema)
        Draft202012Validator.check_schema(schema)
        invocation = self._invocation(("ffmpeg",)).to_public_dict()
        capture = ProcessCapture(status=ProcessStatus.SUCCEEDED).to_public_dict()
        validator.validate(invocation)
        validator.validate(capture)

        for invalid in (
            {**invocation, "unexpected": True},
            {**invocation, "shell": True},
            {**invocation, "argv_count": "one"},
            {**capture, "status": "plausible_success"},
            {**capture, "cleanup_succeeded": "yes"},
            {"schema": "h3.media.process.v1"},
        ):
            with self.subTest(invalid=invalid):
                with self.assertRaises(ValidationError):
                    validator.validate(invalid)

        matching = [variant for variant in variants if set(variant["required"]) == set(capture)]
        self.assertEqual(len(matching), 1)
        self.assertEqual(
            matching[0]["properties"]["status"]["enum"],
            [status.value for status in ProcessStatus],
        )

    @staticmethod
    def _pid_exists(pid: int) -> bool:
        if os.name == "nt":
            import ctypes

            # CRITICAL: Linux Python stubs omit the Windows-only windll attribute; this branch
            # is reached only by the Windows process-liveness assertion.
            windll = getattr(ctypes, "windll")  # noqa: B009
            handle = windll.kernel32.OpenProcess(0x1000, False, pid)
            if not handle:
                return False
            try:
                code = ctypes.c_ulong()
                if not windll.kernel32.GetExitCodeProcess(handle, ctypes.byref(code)):
                    return False
                return code.value == 259
            finally:
                windll.kernel32.CloseHandle(handle)
        try:
            os.kill(pid, 0)
        except OSError:
            return False
        return True

    def _require_ffmpeg(self) -> str:
        found = shutil.which("ffmpeg")
        if found is None:
            self.fail("HC-03 real-process lane requires allowlisted ffmpeg")
        return os.path.abspath(found)

    def _sleep_argv(self) -> tuple[str, ...]:
        return (
            "ffmpeg",
            "-hide_banner",
            "-loglevel",
            "error",
            "-f",
            "lavfi",
            "-i",
            "testsrc=size=16x16:rate=30",
            "-f",
            "null",
            "-",
        )

    def _invocation(
        self, argv: tuple[str, ...], *, lease: OwnedOutputLease | None = None, timeout: str = "2"
    ) -> MediaProcessInvocation:
        return MediaProcessInvocation(
            tool="ffmpeg",
            argv=argv,
            protocol_whitelist=("file",),
            format_whitelist=("mp4",),
            codec_whitelist=("h264",),
            timeout_seconds=Decimal(timeout),
            max_stdout_bytes=1024,
            max_stderr_bytes=1024,
            start_new_session=os.name == "posix",
            output_leases=() if lease is None else (lease,),
            max_owned_output_bytes=1024,
        )

    def _located(
        self, executable: str, invocation: MediaProcessInvocation
    ) -> MediaProcessInvocation:
        # CRITICAL: a media child gets a closed environment without PATH, so it cannot find a bare
        # `ffmpeg` that this process finds. Hand the runner the located full path, as the product
        # does; a bare name passes only where ffmpeg happens to be in the system's default path.
        return replace(invocation, executable=executable, argv=(executable, *invocation.argv[1:]))

    def test_output_lease_is_root_owned_unique_and_no_clobber(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            first = create_output_lease(root, suffix=".mkv")
            second = create_output_lease(root, suffix=".mkv")
            self.assertNotEqual(first.path, second.path)
            self.assertFalse(first.path.exists())
            self.assertTrue(first.path.parent.is_dir())
            invocation = build_ffmpeg_invocation(
                "input.mp4", first, limits=limits(), allowlist=allowlist()
            )
            self.assertIn("-n", invocation.argv)
            self.assertNotIn("-y", invocation.argv)
            with self.assertRaises(MediaProcessError):
                build_ffmpeg_invocation(
                    "input.mp4",
                    root / "caller.mkv",  # type: ignore[arg-type]
                    limits=limits(),
                    allowlist=allowlist(),
                )
            first.release()
            first.release()
            second.release()

    def test_explicit_executable_is_absolute_exact_and_private(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            executable = (Path(temporary) / "ffprobe.exe").resolve()
            executable.write_bytes(b"synthetic executable identity")
            invocation = MediaProcessInvocation(
                tool="ffprobe",
                executable=str(executable),
                argv=(str(executable), "-version"),
                protocol_whitelist=("file",),
                format_whitelist=("mp4",),
                codec_whitelist=("h264",),
                timeout_seconds=Decimal("1"),
                max_stdout_bytes=1024,
                max_stderr_bytes=1024,
            )

            public = json.dumps(invocation.to_public_dict(), sort_keys=True)
            self.assertNotIn(str(executable), public)
            self.assertEqual(invocation.argv[0], str(executable))
            with self.assertRaises(MediaProcessError):
                replace(invocation, argv=("ffprobe", "-version"))
            with self.assertRaises(MediaProcessError):
                replace(invocation, executable="ffprobe", argv=("ffprobe", "-version"))

    def test_pre_cancelled_invocation_does_not_spawn(self) -> None:
        with patch(
            "comfyui_h3_context.adapters.media_subprocess.subprocess.Popen",
            side_effect=AssertionError("pre-cancelled invocation must not spawn"),
        ) as popen:
            capture = SubprocessMediaRunner().run(
                self._invocation(("ffmpeg", "-version")),
                cancellation=_CountingCancellation(1),
            )

        self.assertEqual(capture.status, ProcessStatus.CANCELLED)
        self.assertEqual(capture.poll_observations, 0)
        popen.assert_not_called()

    def test_output_lease_rejects_symlink_or_reparse_root(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            base = Path(temporary)
            target = base / "target"
            target.mkdir()
            link = base / "link"
            try:
                link.symlink_to(target, target_is_directory=True)
            except OSError:
                if os.name != "nt":
                    self.fail("HC-03 symlink safety lane could not create its fixture")
                result = subprocess.run(
                    [os.environ["COMSPEC"], "/d", "/c", "mklink", "/J", str(link), str(target)],
                    stdin=subprocess.DEVNULL,
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                    shell=False,
                    check=False,
                    timeout=5,
                )
                self.assertEqual(result.returncode, 0, "could not create Windows junction fixture")
            with self.assertRaises(MediaProcessError):
                create_output_lease(link, suffix=".bin")
            link.unlink() if link.is_symlink() else link.rmdir()

    def test_real_process_success_handoff_is_usable_until_explicit_release(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            ffmpeg = self._require_ffmpeg()
            lease = create_output_lease(root / "owned", suffix=".mkv")
            argv = (
                "ffmpeg",
                "-hide_banner",
                "-loglevel",
                "error",
                "-f",
                "lavfi",
                "-i",
                "color=c=black:s=16x16:d=0.05",
                "-frames:v",
                "1",
                "-c:v",
                "ffv1",
                "-n",
                str(lease.path),
            )
            # IMPORTANT: a start of the system ffmpeg has taken over the helper's 2 s on Linux. The
            # bound only stops a hung child; this case asserts the handoff, not the start's speed.
            invocation = self._located(ffmpeg, self._invocation(argv, lease=lease, timeout="30"))
            capture = SubprocessMediaRunner().run(invocation)
            self.assertEqual(capture.status, ProcessStatus.SUCCEEDED)
            self.assertTrue(capture.reaped)
            self.assertEqual(capture.poll_observations >= 1, True)
            self.assertEqual(capture.artifacts, (lease,))
            self.assertTrue(lease.path.is_file())
            self.assertGreater(lease.path.stat().st_size, 0)
            capture.release_artifacts()
            capture.release_artifacts()
            self.assertFalse(lease.path.exists())

    def test_real_polling_cancellation_timeout_and_probe_exception_reap(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            del temporary
            ffmpeg = self._require_ffmpeg()
            sleep_argv = self._sleep_argv()
            sleeping = self._located(ffmpeg, self._invocation(sleep_argv))
            cancel = _CountingCancellation(3)
            cancelled = SubprocessMediaRunner().run(sleeping, cancellation=cancel)
            timed_out = SubprocessMediaRunner().run(
                self._located(ffmpeg, self._invocation(sleep_argv, timeout="0.05"))
            )
            probe_failed = SubprocessMediaRunner().run(
                sleeping, cancellation=_RaisingCancellation()
            )
            output_limited = SubprocessMediaRunner().run(
                replace(
                    # IMPORTANT: unlike the three cases above, this one needs ffmpeg to have
                    # printed, and a cold start on Linux has taken over the helper's 2 s. Keep the
                    # wide bound.
                    self._located(
                        ffmpeg,
                        self._invocation(("ffmpeg", "-hide_banner", "-h"), timeout="30"),
                    ),
                    max_stdout_bytes=1,
                    max_stderr_bytes=1,
                )
            )
            self.assertEqual(cancelled.status, ProcessStatus.CANCELLED)
            self.assertGreaterEqual(cancel.calls, 3)
            self.assertGreaterEqual(cancelled.poll_observations, 2)
            self.assertTrue(cancelled.reaped)
            self.assertEqual(timed_out.status, ProcessStatus.TIMED_OUT)
            self.assertTrue(timed_out.reaped)
            self.assertEqual(probe_failed.status, ProcessStatus.CANCELLATION_FAILED)
            self.assertTrue(probe_failed.reaped)
            self.assertNotIn("private cancellation failure", str(probe_failed.to_public_dict()))
            self.assertEqual(output_limited.status, ProcessStatus.OUTPUT_LIMIT)
            self.assertTrue(output_limited.reaped)

    def test_real_descendant_process_tree_is_terminated_and_reaped(self) -> None:
        child_code = "import time; time.sleep(30)"
        parent_code = (
            "import subprocess,sys,time;"
            f"p=subprocess.Popen([sys.executable,'-c',{child_code!r}]);"
            # CRITICAL: a renamed PID file can be visible before Windows permits reading it.
            # Publish the complete PID over a pipe; existence polling still races sharing locks.
            "print(p.pid,flush=True);time.sleep(30)"
        )
        if os.name == "nt":
            parent = subprocess.Popen(
                [sys.executable, "-c", parent_code],
                stdin=subprocess.DEVNULL,
                stdout=subprocess.PIPE,
                stderr=subprocess.DEVNULL,
                shell=False,
                creationflags=getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0),
            )
        else:
            parent = subprocess.Popen(
                [sys.executable, "-c", parent_code],
                stdin=subprocess.DEVNULL,
                stdout=subprocess.PIPE,
                stderr=subprocess.DEVNULL,
                shell=False,
                start_new_session=True,
            )
        pipe = parent.stdout
        assert pipe is not None
        readiness: Queue[bytes] = Queue()
        reader = threading.Thread(target=lambda: readiness.put(pipe.readline()), daemon=True)
        reader.start()
        try:
            try:
                pid_line = readiness.get(timeout=5)
            except Empty:
                self.fail("descendant PID fixture was not published")
            self.assertRegex(pid_line, rb"^[0-9]+\r?\n$")
            child_pid = int(pid_line)
            self.assertTrue(self._pid_exists(child_pid))
            self.assertTrue(_terminate_process(parent))
            parent.wait(timeout=3)
            deadline = time.monotonic() + 3
            while self._pid_exists(child_pid) and time.monotonic() < deadline:
                time.sleep(0.02)
            self.assertFalse(self._pid_exists(child_pid), "descendant process escaped cleanup")
        finally:
            if parent.poll() is None:
                _terminate_process(parent)
            parent.wait(timeout=3)
            reader.join(timeout=3)
            if not reader.is_alive():
                pipe.close()
            self.assertFalse(reader.is_alive(), "descendant readiness reader escaped cleanup")

    def test_cleanup_failure_does_not_overwrite_primary_failure(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            lease = create_output_lease(Path(temporary), suffix=".bin")
            invocation = self._invocation(("ffmpeg",), lease=lease)
            failed = replace(
                invocation,
                argv=("ffmpeg",),
            )
            with (
                patch(
                    "comfyui_h3_context.adapters.media_subprocess.subprocess.Popen",
                    side_effect=OSError("spawn failed"),
                ),
                patch.object(OwnedOutputLease, "release", side_effect=OSError("locked")),
            ):
                capture = SubprocessMediaRunner().run(failed)
            self.assertEqual(capture.status, ProcessStatus.SPAWN_FAILED)
            self.assertFalse(capture.cleanup_succeeded)
            self.assertEqual(capture.cleanup_errors, 1)
            self.assertNotEqual(capture.status, ProcessStatus.SUCCEEDED)


@contextmanager
def _unpinned(*_args: object, **_kwargs: object) -> Iterator[None]:
    yield


class MediaCallerEnvironmentTests(unittest.TestCase):
    """Each module that starts a media tool goes through the runner, so its child gets one map."""

    def setUp(self) -> None:
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name).resolve()

    def _file(self, name: str) -> Path:
        path = self.root / name
        path.write_bytes(b"synthetic file double")
        return path

    def _assert_spawns_closed(self, entry: Callable[[], object]) -> None:
        seen: list[object] = []

        def spy(*_args: object, **kwargs: object) -> None:
            seen.append(kwargs.get("env"))
            raise OSError("this test starts no tool")

        with patch("comfyui_h3_context.adapters.media_subprocess.subprocess.Popen", spy):
            # Each module refuses a failed spawn in its own error type.
            with suppress(Exception):
                entry()
        self.assertTrue(seen, "the entry never reached the spawn")
        self.assertEqual(seen, [_tool_environment()] * len(seen))

    def test_derivative_generator(self) -> None:
        source = self._file("source.mp4")
        body = source.read_bytes()
        with patch.object(authoring_derivative_generator, "_pin_exact_executable", _unpinned):
            generator = authoring_derivative_generator.AuthoringDerivativeGenerator(
                ffmpeg_path=self._file("ffmpeg.exe"),
                ffprobe_path=self._file("ffprobe.exe"),
                scratch_root=self.root / "scratch",
            )
            self._assert_spawns_closed(
                lambda: generator.generate_video_thumbnail(
                    source,
                    _video_facts(body),
                    expected_source_fingerprint=_fingerprint(body),
                    source_frame=0,
                    deadline=time.monotonic() + 30.0,
                )
            )

    def test_reconstruction_media_adapter(self) -> None:
        payload = b"synthetic-private-segment"
        with pytest.MonkeyPatch.context() as patcher:
            _stub_media_pins(patcher)
            adapter = QualifiedAVMediaAdapter(
                ffmpeg_path=self._file("ffmpeg.exe"),
                ffprobe_path=self._file("ffprobe.exe"),
                scratch_root=self.root / "scratch",
                clock_ms=lambda: 100,
            )
            self._assert_spawns_closed(
                lambda: adapter.inspect_payload(
                    segment_id="segment.1",
                    artifact_receipt_fingerprint=_fp(b"receipt"),
                    artifact_output_fingerprint=_fp(payload),
                    payload=payload,
                )
            )

    def test_keyframe_match_decoder(self) -> None:
        source = self._file("source.png")
        with patch.object(keyframe_match_media, "pin_exact_executable", _unpinned):
            decoder = keyframe_match_media.KeyframeMatchDecoder(self._file("ffmpeg.exe"))
            self._assert_spawns_closed(
                lambda: decoder.image_frame(source, source_width=64, source_height=64)
            )

    def test_seam_observation_decoder(self) -> None:
        source = self._file("source.mp4")
        with patch.object(seam_observation_media, "pin_exact_executable", _unpinned):
            decoder = seam_observation_media.SeamObservationDecoder(self._file("ffmpeg.exe"))
            self._assert_spawns_closed(lambda: decoder.mono_audio(source, samples=10))

    def test_boundary_excerpt_reader(self) -> None:
        source = self._file("source.mp4")
        with patch.object(boundary_excerpt_media, "pin_exact_executable", _unpinned):
            reader = boundary_excerpt_media.BoundaryExcerptReader(
                self._file("ffmpeg.exe"), self._file("ffprobe.exe")
            )
            self._assert_spawns_closed(lambda: reader.inspect(source))

    def test_host_canary(self) -> None:
        root = self.root / "h2-canary"
        root.mkdir()
        (root / ".h3-context-owned-h2-canary").write_text(
            "h3-context-h2-canary/1\n", encoding="utf-8"
        )
        environment = {
            "H3_CONTEXT_HOST_H2_CANARY": "1",
            "H3_CONTEXT_H2_CANARY_ROOT": str(root),
            "H3_CONTEXT_H2_CANARY_FFMPEG": str(self._file("ffmpeg.exe")),
        }
        with patch.dict(os.environ, environment):
            node = host_canary.H3MediaLifecycleCanaryNode()
            self._assert_spawns_closed(lambda: node.execute("success"))

    @unittest.skipUnless(os.name == "posix", "the activation execution check runs on Linux only")
    def test_linux_execution_check(self) -> None:
        with (
            patch.object(media_runtime_manager, "pin_exact_executable", _unpinned),
            patch.object(media_runtime_manager, "executable_pin_scope", _unpinned),
        ):
            self._assert_spawns_closed(
                lambda: media_runtime_manager.linux_execution_check(self._file("ffprobe"))
            )


if __name__ == "__main__":
    unittest.main()
