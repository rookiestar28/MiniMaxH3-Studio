"""A tool location that a group or others can write is named as such, not as a wrong version."""

from __future__ import annotations

import sys
import time
from collections.abc import Callable
from contextlib import nullcontext
from pathlib import Path

import pytest
from test_media_runtime_posix_discovery import make_pair, request

from comfyui_h3_context.adapters import comfyui_media_runtime_setup as setup
from comfyui_h3_context.adapters import media_runtime_discovery_worker as worker_module
from comfyui_h3_context.adapters.executable_admission import ExecutableAdmissionError
from comfyui_h3_context.adapters.media_runtime_discovery_worker import (
    FFMPEG_NAME,
    FFPROBE_NAME,
    DiscoveryMode,
    DiscoveryOutcome,
    DiscoveryRequest,
    DiscoveryResponse,
    admit_request,
)
from comfyui_h3_context.adapters.media_runtime_resolution import (
    MediaRuntimeConfigError,
    MediaRuntimeResolver,
    MediaRuntimeSelection,
    ResolutionReason,
    ResolutionState,
    RuntimeInputs,
    SourceKind,
)

_SHA = "0" * 64
_WRITABLE = DiscoveryOutcome.WRITABLE_BY_OTHERS


class _Refusal(RuntimeError):
    def __init__(self, reason: str) -> None:
        super().__init__(reason)
        self.reason = reason


def _refuse(monkeypatch: pytest.MonkeyPatch, refused: dict[Path, str]) -> None:
    """A pin that refuses the programs below the listed folders and admits every other."""

    def pin(path: Path, _digest: str, **_kwargs: object) -> object:
        reason = refused.get(path.parent)
        if reason is None:
            return nullcontext((1, 2, 3, 4))
        raise ExecutableAdmissionError("adapter_capability_changed") from _Refusal(reason)

    monkeypatch.setattr(worker_module, "pin_exact_executable", pin)


def _tools(directory: Path) -> Path:
    directory.mkdir()
    for name in (FFMPEG_NAME, FFPROBE_NAME):
        (directory / name).write_bytes(b"program")
    return directory


def _admit(mode: DiscoveryMode, *directories: Path) -> DiscoveryResponse:
    candidates = tuple(str(directory) for directory in directories)
    return admit_request(DiscoveryRequest(mode, candidates, _SHA, _SHA, 30_000))


@pytest.mark.parametrize(
    ("reason", "outcome"),
    [
        ("writable_parent", _WRITABLE),
        ("unsafe_sticky_boundary", _WRITABLE),
        ("foreign_parent", DiscoveryOutcome.UNSUPPORTED_PAIR),
        ("foreign_owner", DiscoveryOutcome.UNSUPPORTED_PAIR),
        ("digest_mismatch", DiscoveryOutcome.UNSUPPORTED_PAIR),
    ],
)
def test_only_a_writable_location_changes_the_answer_for_a_selection(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, reason: str, outcome: DiscoveryOutcome
) -> None:
    tools = _tools(tmp_path / "tools")
    _refuse(monkeypatch, {tools: reason})
    assert _admit(DiscoveryMode.EXPLICIT, tools).outcome is outcome


@pytest.mark.parametrize("reason", ["writable_parent", "unsafe_sticky_boundary", "unsafe_mode"])
def test_an_automatic_search_names_it_when_the_managed_folder_was_refused_and_nothing_serves(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, reason: str
) -> None:
    managed, other = _tools(tmp_path / "managed"), _tools(tmp_path / "other")
    for name in (FFMPEG_NAME, FFPROBE_NAME):
        # `unsafe_mode` is a writable location only when a write bit says so.
        (managed / name).chmod(0o775)
    _refuse(monkeypatch, {managed: reason, other: "digest_mismatch"})
    assert _admit(DiscoveryMode.AUTO, managed, other).outcome is _WRITABLE


def test_an_automatic_search_still_uses_a_later_pair(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    managed, other = _tools(tmp_path / "managed"), _tools(tmp_path / "other")
    _refuse(monkeypatch, {managed: "writable_parent"})
    response = _admit(DiscoveryMode.AUTO, managed, other)
    assert (response.outcome, response.index) == (DiscoveryOutcome.ADMITTED, 1)


def test_a_refusal_on_the_path_alone_stays_silent(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    empty, other = tmp_path / "managed", _tools(tmp_path / "other")
    empty.mkdir()
    _refuse(monkeypatch, {other: "writable_parent"})
    assert _admit(DiscoveryMode.AUTO, empty, other).outcome is DiscoveryOutcome.EXHAUSTED


@pytest.mark.skipif(sys.platform != "linux", reason="Linux mode bits")
@pytest.mark.parametrize(
    ("mode", "outcome"),
    [
        (0o775, _WRITABLE),
        (0o757, _WRITABLE),
        (0o644, DiscoveryOutcome.UNSUPPORTED_PAIR),
    ],
)
def test_an_unsafe_mode_is_a_writable_location_only_when_a_write_bit_says_so(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, mode: int, outcome: DiscoveryOutcome
) -> None:
    tools = _tools(tmp_path / "tools")
    for name in (FFMPEG_NAME, FFPROBE_NAME):
        (tools / name).chmod(mode)
    _refuse(monkeypatch, {tools: "unsafe_mode"})
    assert _admit(DiscoveryMode.EXPLICIT, tools).outcome is outcome


@pytest.mark.skipif(sys.platform != "linux", reason="the Linux exec pin")
@pytest.mark.parametrize("target", ["folder", "program"])
def test_the_real_pin_reports_a_group_writable_folder_or_program(
    tmp_path: Path, target: str
) -> None:
    tools = make_pair(tmp_path / "tools")
    tools.chmod(0o700)
    asked = request(tools, mode=DiscoveryMode.EXPLICIT)
    # IMPORTANT: the control. The pin refuses a group-writable folder anywhere above, so without
    # it this test passes on any tree that already has one.
    assert admit_request(asked).outcome is DiscoveryOutcome.ADMITTED
    (tools if target == "folder" else tools / FFMPEG_NAME).chmod(0o775)
    assert admit_request(asked).outcome is _WRITABLE


class _Roots:
    def __init__(self, root: Path) -> None:
        self.root = root

    def private_root(self) -> Path:
        return self.root

    def served_roots(self) -> tuple[Path, ...]:
        return (self.root.parent / "served",)


class _Worker:
    def run(self, asked: DiscoveryRequest, *, timeout_seconds: float) -> DiscoveryResponse:
        return DiscoveryResponse(_WRITABLE)

    def cancel(self) -> None:
        return None


def _resolver(tmp_path: Path) -> MediaRuntimeResolver:
    inputs = RuntimeInputs(
        platform="win32",
        machine="AMD64",
        pointer_bits=64,
        python_prefix=str(tmp_path / "prefix"),
        path=None,
        legacy=(),
    )
    return MediaRuntimeResolver(
        host_roots=_Roots(tmp_path / "user" / "private"),
        worker=_Worker(),
        package_parent=tmp_path / "package",
        inputs_provider=lambda: inputs,
        ffmpeg_sha256=_SHA,
        ffprobe_sha256=_SHA,
    )


def test_an_automatic_resolution_names_the_location_and_offers_no_install(tmp_path: Path) -> None:
    resolution = _resolver(tmp_path).resolve()
    assert resolution.state is ResolutionState.UNAVAILABLE
    assert resolution.reason is ResolutionReason.LOCATION_WRITABLE_BY_OTHERS
    assert not resolution.install_resolves


def test_a_saved_selection_that_became_writable_is_an_invalid_setting(tmp_path: Path) -> None:
    select: Callable[..., object] = _resolver(tmp_path)._selected
    resolution = select(
        str(tmp_path / "tools"),
        tmp_path / "scratch",
        None,
        SourceKind.LOCAL_SELECTION,
        time.monotonic() + 30,
    )
    assert getattr(resolution, "state", None) is ResolutionState.INVALID_CONFIG
    assert getattr(resolution, "reason", None) is ResolutionReason.LOCATION_WRITABLE_BY_OTHERS


def test_choosing_such_a_folder_is_refused_by_its_own_code(tmp_path: Path) -> None:
    with pytest.raises(MediaRuntimeConfigError, match="selection_writable_by_others"):
        _resolver(tmp_path).write_config(
            expected_revision=0,
            selection=MediaRuntimeSelection.LOCAL,
            directory=str(_tools(tmp_path / "tools")),
        )
    assert setup._CONFIG_ERROR_STATUS["selection_writable_by_others"] == 422
    assert "selection_writable_by_others" in setup.REFUSAL_CODES
