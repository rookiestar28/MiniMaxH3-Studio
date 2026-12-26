"""The video a plan continues: its identity deadline, and reading it again after its claim."""

from __future__ import annotations

import time
from pathlib import Path

import pytest
from test_m23_18_input_geometry import _registry, _request

from comfyui_h3_context.adapters import comfyui_input_geometry as geometry


def test_a_video_identity_and_its_claim_get_fifteen_seconds(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    source = tmp_path / "input" / "synthetic" / "clip.mp4"
    source.parent.mkdir(parents=True)
    source.write_bytes(b"\x00\x00\x00\x18ftypmp42" + b"\x00" * 64)
    real = geometry._probe_video_file
    left: list[float] = []

    def spy(path: Path, *, deadline: float) -> geometry._VideoFileProbe:
        left.append(deadline - time.monotonic())
        return real(path, deadline=deadline)

    monkeypatch.setattr(geometry, "_probe_video_file", spy)
    registry = _registry(tmp_path / "input")
    request = _request("synthetic/clip.mp4")
    request["schema"] = geometry.INPUT_VIDEO_IDENTITY_REQUEST_SCHEMA
    request["kind"] = "video"

    receipt = registry.observe_video(request)
    registry.claim_video(receipt.to_wire(), locator="synthetic/clip.mp4")

    assert len(left) == 2
    assert all(14.0 < seconds <= 15.0 for seconds in left)


def _claimed(tmp_path: Path) -> tuple[geometry.InputGeometryRegistry, Path, str]:
    source = tmp_path / "input" / "synthetic" / "clip.mp4"
    source.parent.mkdir(parents=True)
    source.write_bytes(b"\x00\x00\x00\x18ftypmp42" + b"\x00" * 64)
    registry = _registry(tmp_path / "input")
    request = _request("synthetic/clip.mp4")
    request["schema"] = geometry.INPUT_VIDEO_IDENTITY_REQUEST_SCHEMA
    request["kind"] = "video"
    receipt = registry.observe_video(request)
    registry.claim_video(receipt.to_wire(), locator="synthetic/clip.mp4")
    return registry, source, receipt.source_fingerprint


def test_a_claimed_video_is_read_again_without_a_receipt(tmp_path: Path) -> None:
    registry, source, fingerprint = _claimed(tmp_path)

    for _ in range(2):
        length = registry.read_claimed_video(
            fingerprint, locator="synthetic/clip.mp4", read=lambda path: len(path.read_bytes())
        )
        assert length == source.stat().st_size


def test_a_video_changed_since_its_claim_is_never_read(tmp_path: Path) -> None:
    registry, source, fingerprint = _claimed(tmp_path)
    source.write_bytes(b"\x00\x00\x00\x18ftypmp42" + b"\x01" * 64)
    reads: list[Path] = []

    with pytest.raises(geometry.GeometryPreflightError) as caught:
        registry.read_claimed_video(fingerprint, locator="synthetic/clip.mp4", read=reads.append)
    assert caught.value.code == "input_changed"
    assert reads == []


def test_a_video_that_changes_while_it_is_read_is_refused(tmp_path: Path) -> None:
    registry, source, fingerprint = _claimed(tmp_path)

    def grow(path: Path) -> bytes:
        with path.open("ab") as handle:
            handle.write(b"\x02")
        return path.read_bytes()

    with pytest.raises(geometry.GeometryPreflightError) as caught:
        registry.read_claimed_video(fingerprint, locator="synthetic/clip.mp4", read=grow)
    assert caught.value.code == "input_changed"
