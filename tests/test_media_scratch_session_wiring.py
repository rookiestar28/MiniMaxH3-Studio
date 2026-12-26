"""The media runtime hands every consumer this process's scratch session, and survives its failure.

The adapter class pins a real FFmpeg pair, so a recording stand-in replaces it in the manager's
namespace. Everything else is the real code: the manager's own adapter factory, the real session
module and the real lease writer.
"""

from __future__ import annotations

import logging
import re
import uuid
from collections.abc import Callable, Iterator
from pathlib import Path
from typing import Any

import pytest

from comfyui_h3_context.adapters import comfyui_media_runtime as runtime_module
from comfyui_h3_context.adapters import composition_root, media_scratch_session
from comfyui_h3_context.adapters import media_runtime_manager as manager_module
from comfyui_h3_context.adapters.authoring_render_store import RenderOutputStore
from comfyui_h3_context.adapters.media_runtime_manager import MediaRuntimeManager
from comfyui_h3_context.adapters.media_runtime_resolution import (
    MediaRuntimeResolution,
    ResolutionReason,
    ResolutionState,
    SourceKind,
)
from comfyui_h3_context.adapters.media_scratch_session import (
    MARKER_NAME,
    SESSION_PREFIX,
    close_process_sessions,
    process_session_root,
    sweep_dead_sessions,
)
from comfyui_h3_context.adapters.media_subprocess import create_output_lease
from comfyui_h3_context.core.canonical import canonical_bytes

SESSION_NAME = re.compile(r"h3-session-[0-9a-f]{32}\Z")


class RecordingAdapter:
    """Stands in for the qualified adapter: records how the manager's factory built it."""

    built: list[dict[str, Any]] = []

    def __init__(self, **kwargs: Any) -> None:
        self.kwargs = kwargs
        type(self).built.append(kwargs)


class Resolver:
    def __init__(self, result: MediaRuntimeResolution) -> None:
        self.result = result

    def resolve(self, *, rescan: bool = False) -> MediaRuntimeResolution:
        return self.result

    def invalidate(self) -> None:
        return None

    def peek(self) -> MediaRuntimeResolution | None:
        return self.result


class Publisher:
    def publish(self, adapter: object) -> None:
        return None

    def clear(self, adapter: object) -> None:
        return None


def located(root: Path, scratch: Path) -> MediaRuntimeResolution:
    return MediaRuntimeResolution(
        ResolutionState.LOCATED,
        ResolutionReason.PAIR_ADMITTED,
        SourceKind.MANAGED,
        ffmpeg_path=(root / "bin" / "ffmpeg.exe").resolve(),
        ffprobe_path=(root / "bin" / "ffprobe.exe").resolve(),
        scratch_root=scratch,
        ffmpeg_identity=(1, 1, 3, 4),
        ffprobe_identity=(1, 1, 3, 5),
    )


@pytest.fixture(autouse=True)
def stand_in(monkeypatch: pytest.MonkeyPatch) -> Iterator[None]:
    RecordingAdapter.built = []
    monkeypatch.setattr(manager_module, "QualifiedAVMediaAdapter", RecordingAdapter)
    yield
    close_process_sessions()


@pytest.fixture
def installed() -> Iterator[Callable[[MediaRuntimeManager], None]]:
    previous = composition_root.installed(composition_root.MEDIA_RUNTIME)

    def install(manager: MediaRuntimeManager) -> None:
        composition_root.install(composition_root.MEDIA_RUNTIME, manager)

    yield install
    if previous is None:
        composition_root.reset(composition_root.MEDIA_RUNTIME)
    else:
        composition_root.install(composition_root.MEDIA_RUNTIME, previous)


def real_factory_manager(resolution: MediaRuntimeResolution) -> MediaRuntimeManager:
    # No adapter_factory argument: the manager's own default, the real `_construct_adapter`.
    return MediaRuntimeManager(
        resolver=Resolver(resolution),  # type: ignore[arg-type]
        publisher=Publisher(),
        thread_starter=lambda starter: None,
    )


def make_dead_session(root: Path, leases: int = 1) -> Path:
    name = SESSION_PREFIX + uuid.uuid4().hex
    session = root / name
    session.mkdir(mode=0o700)
    (session / MARKER_NAME).write_bytes(
        canonical_bytes({"schema": "h3.context.media_scratch_session.v1", "session": name})
    )
    for _ in range(leases):
        create_output_lease(session, suffix=".mp4").path.write_bytes(b"dead lease")
    return session


# -- G11: the wiring ----------------------------------------------------------------------------


def test_the_adapter_and_the_derivative_generator_share_this_processs_session(
    tmp_path: Path,
    installed: Callable[[MediaRuntimeManager], None],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from comfyui_h3_context.adapters import authoring_derivative_generator

    built: list[dict[str, object]] = []

    def generator(**kwargs: object) -> object:
        built.append(kwargs)
        return object()

    monkeypatch.setattr(authoring_derivative_generator, "AuthoringDerivativeGenerator", generator)
    scratch = tmp_path.resolve() / "scratch"
    manager = real_factory_manager(located(tmp_path.resolve(), scratch))
    installed(manager)

    binding = manager.ensure()

    assert binding is not None
    assert len(RecordingAdapter.built) == 1
    session = RecordingAdapter.built[0]["scratch_root"]
    # The adapter's scratch root is a session directory directly under the shared root.
    assert isinstance(session, Path)
    assert session.parent == scratch and SESSION_NAME.fullmatch(session.name)
    # The binding keeps the stable root, so its identity does not change with the session name.
    assert binding.scratch_root == scratch
    assert (session / MARKER_NAME).is_file()
    # A lease made under the adapter's root lies inside the session, not at the shared root.
    lease = create_output_lease(session, suffix=".mp4")
    try:
        assert lease.directory.parent == session
        assert [path.name for path in scratch.iterdir()] == [session.name]
    finally:
        lease.release()
    # The derivative generator is built on the same session and not on the old folder.
    assert runtime_module.authorized_authoring_derivative_runtime() is not None
    assert [row["scratch_root"] for row in built] == [session]
    assert built[0]["scratch_root"] != scratch / "authoring-derivatives"
    assert not (scratch / "authoring-derivatives").exists()


def test_a_second_activation_on_the_same_root_reuses_the_session(tmp_path: Path) -> None:
    scratch = tmp_path.resolve() / "scratch"
    resolution = located(tmp_path.resolve(), scratch)

    first = real_factory_manager(resolution)
    assert first.ensure() is not None
    second = real_factory_manager(resolution)
    assert second.ensure() is not None

    roots = [row["scratch_root"] for row in RecordingAdapter.built]
    assert len(roots) == 2 and roots[0] == roots[1]
    assert [path.name for path in scratch.iterdir()] == [roots[0].name]


def test_an_injected_factory_still_receives_the_plain_root_and_makes_no_session(
    tmp_path: Path,
) -> None:
    scratch = tmp_path.resolve() / "scratch"
    seen: list[Path] = []

    def factory(ffmpeg: Path, ffprobe: Path, root: Path) -> Any:
        seen.append(root)
        return object.__new__(RecordingAdapter)

    manager = MediaRuntimeManager(
        resolver=Resolver(located(tmp_path.resolve(), scratch)),  # type: ignore[arg-type]
        adapter_factory=factory,
        publisher=Publisher(),
        thread_starter=lambda starter: None,
    )

    assert manager.ensure() is not None
    assert seen == [scratch]
    assert not scratch.exists()


# -- G10: the render store opens on a root that held many dead sessions ---------------------------


def test_the_render_store_opens_beside_dead_sessions_and_the_counts_add_up(
    tmp_path: Path,
) -> None:
    root = tmp_path.resolve() / "scratch"
    root.mkdir()
    legacy = []
    for index in range(15):
        directory = root / f"h3-media-{index:08x}"
        directory.mkdir()
        (directory / "artifact.mp4").write_bytes(b"legacy lease")
        legacy.append(directory.name)
    for _ in range(200):
        make_dead_session(root, leases=1)

    own = process_session_root(root)
    # One sweep visits at most 128 sessions, so 72 dead ones are still there when the store opens.
    leftover = [
        path.name
        for path in root.iterdir()
        if SESSION_NAME.fullmatch(path.name) and path.name != own.name
    ]
    assert len(leftover) == 72
    store = RenderOutputStore(root)
    try:
        second = sweep_dead_sessions(root, skip=frozenset({own.name}))
        assert second.removed_sessions == 72 and second.live_sessions == 0
        names = sorted(path.name for path in root.iterdir())
        render_sessions = [name for name in names if name.startswith("h3-render-")]
        assert len(render_sessions) == 1
        # Legacy directories stay, plus this process's session, plus the store's own session.
        assert sorted(names) == sorted([*legacy, own.name, *render_sessions])
        assert len(names) == 15 + 1 + 1
    finally:
        store.close()


# -- G12: a failing session never stops activation -------------------------------------------------


def test_a_scratch_root_that_is_a_file_activates_on_the_plain_root(
    tmp_path: Path, caplog: pytest.LogCaptureFixture
) -> None:
    broken = tmp_path.resolve() / "scratch-is-a-file"
    broken.write_bytes(b"not a directory")
    caplog.set_level(logging.INFO, logger=media_scratch_session.__name__)
    manager = real_factory_manager(located(tmp_path.resolve(), broken))

    assert manager.ensure() is not None

    assert [row["scratch_root"] for row in RecordingAdapter.built] == [broken]
    lines = [record.getMessage() for record in caplog.records]
    assert lines == ["media scratch session unavailable: note=session_unavailable"]
    assert str(tmp_path) not in "".join(lines)


def test_a_failing_sweep_activates_on_the_session_with_one_content_free_line(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    scratch = tmp_path.resolve() / "scratch"

    def broken(root: Path, *, skip: frozenset[str] = frozenset()) -> object:
        raise RuntimeError(str(root))

    monkeypatch.setattr(media_scratch_session, "sweep_dead_sessions", broken)
    caplog.set_level(logging.INFO, logger=media_scratch_session.__name__)
    manager = real_factory_manager(located(tmp_path.resolve(), scratch))

    assert manager.ensure() is not None

    session = RecordingAdapter.built[0]["scratch_root"]
    assert session.parent == scratch and SESSION_NAME.fullmatch(session.name)
    lines = [record.getMessage() for record in caplog.records]
    assert lines == ["media scratch sweep failed: note=sweep_failed"]
    assert str(tmp_path) not in "".join(lines)
