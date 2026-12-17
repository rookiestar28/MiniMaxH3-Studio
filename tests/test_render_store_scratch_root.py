"""The render store shares the media scratch root; only its own sessions are bounded at 64."""

from __future__ import annotations

import errno
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest

from comfyui_h3_context.adapters import authoring_render_store as render
from comfyui_h3_context.core.canonical import canonical_bytes


def _foreign_leases(root: Path, count: int) -> list[Path]:
    leases = [root / f"h3-media-{index:04d}" for index in range(count)]
    for lease in leases:
        lease.mkdir()
        (lease / "source.bin").write_bytes(b"lease-bytes")
    return leases


def _stale_sessions(root: Path, count: int) -> list[Path]:
    # A marker that no process has locked is what a killed process leaves behind.
    sessions = [root / f"h3-render-{index:032x}" for index in range(count)]
    for session in sessions:
        session.mkdir(mode=0o700)
        payload = {"schema": render._MARKER_SCHEMA, "session": session.name}
        (session / "owner.json").write_bytes(canonical_bytes(payload))
    return sessions


def test_store_opens_with_more_foreign_entries_than_the_session_bound(tmp_path: Path) -> None:
    leases = _foreign_leases(tmp_path, 65)

    store = render.RenderOutputStore(tmp_path)
    store.close()

    # Other owners' entries are never opened, moved or removed.
    assert sorted(tmp_path.iterdir()) == leases
    assert all((lease / "source.bin").read_bytes() == b"lease-bytes" for lease in leases)


def test_stale_session_is_recovered_beside_many_foreign_entries(tmp_path: Path) -> None:
    leases = _foreign_leases(tmp_path, 64)
    [stale] = _stale_sessions(tmp_path, 1)

    store = render.RenderOutputStore(tmp_path)
    try:
        assert not stale.exists()
    finally:
        store.close()

    assert sorted(tmp_path.iterdir()) == leases


def test_as_many_sessions_as_the_bound_are_recovered_beside_foreign_entries(
    tmp_path: Path,
) -> None:
    leases = _foreign_leases(tmp_path, 8)
    _stale_sessions(tmp_path, 64)

    render.RenderOutputStore(tmp_path).close()

    assert sorted(tmp_path.iterdir()) == leases


def test_more_sessions_than_the_bound_still_refuse(tmp_path: Path) -> None:
    sessions = _stale_sessions(tmp_path, 65)

    with pytest.raises(render.RenderStoreError, match="resource_limit"):
        render.RenderOutputStore(tmp_path)

    assert sorted(tmp_path.iterdir()) == sessions


def test_a_root_beyond_the_total_bound_refuses(tmp_path: Path) -> None:
    for index in range(4097):
        (tmp_path / f"h3-media-{index:04d}").touch()

    with pytest.raises(render.RenderStoreError, match="resource_limit"):
        render.RenderOutputStore(tmp_path)

    assert sum(1 for _ in tmp_path.iterdir()) == 4097


def _linux_listing(
    monkeypatch: pytest.MonkeyPatch, listing: Callable[[int], tuple[str, ...]]
) -> None:
    # Stand-ins for the Linux branch of the recovery listing, which only Linux storage reaches.
    @contextmanager
    def leased(_root: Path) -> Iterator[Any]:
        yield SimpleNamespace(names=listing)

    monkeypatch.setattr(render, "sys", SimpleNamespace(platform="linux"))
    monkeypatch.setattr(render, "PosixStorageOps", SimpleNamespace(leased=leased))


def test_the_linux_listing_is_bounded_by_the_total_bound(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    asked: list[int] = []

    def listing(maximum: int) -> tuple[str, ...]:
        asked.append(maximum)
        return tuple(f"h3-media-{index:04d}" for index in range(65))

    _linux_listing(monkeypatch, listing)

    render._recover_orphans(tmp_path)

    assert asked == [render._MAX_ROOT_ENTRIES]


def test_the_linux_listing_refuses_more_sessions_than_the_bound(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    sessions = tuple(f"h3-render-{index:032x}" for index in range(65))
    _linux_listing(monkeypatch, lambda _maximum: sessions)
    monkeypatch.setattr(
        render, "validate_directory", lambda *_args: pytest.fail("a session was opened")
    )

    with pytest.raises(render.RenderStoreError, match="resource_limit"):
        render._recover_orphans(tmp_path)


def test_the_linux_listing_over_its_bound_reads_resource_limit(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    refusal = OSError(errno.E2BIG, "storage directory has too many entries")

    def listing(_maximum: int) -> tuple[str, ...]:
        raise refusal

    _linux_listing(monkeypatch, listing)

    with pytest.raises(render.RenderStoreError) as caught:
        render._recover_orphans(tmp_path)

    assert caught.value.code == "resource_limit"
    assert caught.value.__cause__ is refusal


def test_the_linux_listing_passes_other_errors_through(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    refusal = OSError(errno.EACCES, "storage directory unavailable")

    def listing(_maximum: int) -> tuple[str, ...]:
        raise refusal

    _linux_listing(monkeypatch, listing)

    with pytest.raises(OSError) as caught:
        render._recover_orphans(tmp_path)

    assert caught.value is refusal
