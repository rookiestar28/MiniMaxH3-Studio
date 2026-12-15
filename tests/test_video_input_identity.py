"""Video identity is bounded file authority, never a native decode or stream promise."""

from __future__ import annotations

import asyncio
import itertools
import json
import os
import struct
import threading
import zlib
from collections.abc import Iterator
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from pathlib import Path

import pytest

from comfyui_h3_context.adapters import comfyui_input_geometry as adapter
from comfyui_h3_context.adapters import composition_root
from comfyui_h3_context.adapters.segment_artifact_store import ArtifactStoreError, _identity

VIDEO_REQUEST = "h3.context.input_geometry.request.v3"
VIDEO_RECEIPT = "h3.context.input_geometry.receipt.v3"
VIDEO_LIMIT = 512 * 1024 * 1024


def _request(locator: str = "private-source.native") -> dict[str, object]:
    return {"schema": VIDEO_REQUEST, "kind": "video", "locator": locator}


def _receipt() -> dict[str, object]:
    return {
        "schema": VIDEO_RECEIPT,
        "kind": "video",
        "receipt_handle": "ig_" + "r" * 40,
        "source_fingerprint": "sha256:" + "a" * 64,
    }


def _registry(
    root: Path, clock: list[float] | None = None, *, max_entries: int = 16
) -> adapter.InputGeometryRegistry:
    tick = [100.0] if clock is None else clock
    tokens = itertools.count()
    return adapter.InputGeometryRegistry(
        input_root_factory=lambda: root,
        clock=lambda: tick[0],
        token_factory=lambda: f"r{next(tokens):039d}",
        fingerprint_secret=b"s" * 32,
        max_entries=max_entries,
    )


def _source(root: Path, payload: bytes = b"synthetic native visual data") -> Path:
    root.mkdir()
    source = root / "private-source.native"
    source.write_bytes(payload)
    return source


def _png() -> bytes:
    header = struct.pack(">IIBBBBB", 120, 160, 8, 2, 0, 0, 0)
    chunk = b"IHDR" + header
    return (
        b"\x89PNG\r\n\x1a\n"  # pragma: allowlist secret (public PNG)
        + struct.pack(">I", 13)
        + chunk
        + struct.pack(">I", zlib.crc32(chunk))
    )


def test_video_receipt_is_closed_private_identity_and_claims_once(tmp_path: Path) -> None:
    root = tmp_path / "private-video-root"
    _source(root)
    registry = _registry(root)

    receipt = registry.observe_video(_request())

    assert receipt.to_wire() == {
        "schema": VIDEO_RECEIPT,
        "kind": "video",
        "receipt_handle": receipt.receipt_handle,
        "source_fingerprint": receipt.source_fingerprint,
    }
    assert receipt.source_fingerprint.startswith("sha256:")
    public = json.dumps(receipt.to_wire()) + repr(receipt)
    for private in (str(root), "private-source.native", "synthetic native visual data"):
        assert private not in public
    assert registry.claim_video(receipt.to_wire(), locator="private-source.native") == receipt
    with pytest.raises(adapter.GeometryPreflightError, match="^geometry_receipt_stale$"):
        registry.claim_video(receipt.to_wire())


@pytest.mark.parametrize(
    "payload",
    (b"", b"RIF", b"OggS", b"GIF89a", b"RIFF" + bytes(4) + b"WEBP", bytes(64) + b"ID3"),
    ids=("empty", "truncated", "ogg", "gif", "webp", "signature-past-cap"),
)
def test_identity_does_not_narrow_native_unknown_or_ambiguous_inputs(
    tmp_path: Path, payload: bytes
) -> None:
    root = tmp_path / "input"
    _source(root, payload)
    registry = _registry(root)

    receipt = registry.observe_video(_request())

    assert registry.claim_video(receipt.to_wire()) == receipt


@pytest.mark.parametrize("payload", (b"ID3", b"fLaC", b"%PDF-", _png()))
def test_definite_non_video_refuses_with_existing_safe_category(
    tmp_path: Path, payload: bytes
) -> None:
    root = tmp_path / "private-video-root"
    _source(root, payload)

    with pytest.raises(adapter.GeometryPreflightError, match="^media_type_rejected$") as failure:
        _registry(root).observe_video(_request())

    assert failure.value.status == 415
    assert str(failure.value) == "media_type_rejected"
    assert "private" not in repr(failure.value)


@pytest.mark.parametrize(
    "changes",
    (
        {"kind": "image"},
        {"kind": None},
        {"schema": adapter.INPUT_GEOMETRY_REQUEST_SCHEMA},
        {"duration": 3},
        {"width": 120},
        {"source_fingerprint": "sha256:" + "a" * 64},
        {"locator": None},
    ),
)
def test_video_request_rejects_wrong_kind_schema_and_browser_facts(
    changes: dict[str, object],
) -> None:
    wire = _request() | changes

    with pytest.raises(adapter.GeometryPreflightError):
        adapter.InputVideoIdentityRequest.from_wire(wire)


@pytest.mark.parametrize(
    "changes",
    (
        {"kind": "image"},
        {"schema": adapter.INPUT_GEOMETRY_RECEIPT_SCHEMA},
        {"locator": "private-source.native"},
        {"duration": 3},
        {"height": 160},
        {"receipt_handle": "ig_short"},
        {"receipt_handle": None},
        {"source_fingerprint": "invalid"},
        {"source_fingerprint": None},
    ),
)
def test_video_receipt_decoder_refuses_extra_facts_and_cross_kind_wires(
    changes: dict[str, object],
) -> None:
    with pytest.raises(adapter.GeometryPreflightError):
        adapter.InputVideoIdentityReceipt.from_wire(_receipt() | changes)


@pytest.mark.parametrize(
    "locator",
    (
        "../private.native",
        "/private.native",
        "C:\\private.native",
        "private.native:stream",
        "folder//private.native",
        "./private.native",
        "private.native.",
        "CON.native",
        "folder/private?.native",
    ),
)
def test_video_locator_preserves_image_path_guards(tmp_path: Path, locator: str) -> None:
    root = tmp_path / "input"
    root.mkdir()

    with pytest.raises(adapter.GeometryPreflightError, match="^input_locator_unsafe$"):
        _registry(root).observe_video(_request(locator))


def test_reobservation_renews_handle_without_changing_stable_identity(tmp_path: Path) -> None:
    root = tmp_path / "input"
    _source(root)
    registry = _registry(root)

    first = registry.observe_video(_request())
    renewed = registry.observe_video(_request())

    assert first.receipt_handle != renewed.receipt_handle
    assert first.source_fingerprint == renewed.source_fingerprint
    assert registry.claim_video(first.to_wire()) == first
    assert registry.claim_video(renewed.to_wire()) == renewed


def test_claim_hashes_tail_even_when_size_mtime_and_header_are_unchanged(tmp_path: Path) -> None:
    root = tmp_path / "input"
    source = _source(root, b"native visual prefix" + bytes(4096))
    registry = _registry(root)
    receipt = registry.observe_video(_request())
    before = source.stat()
    with source.open("r+b") as stream:
        stream.seek(-1, os.SEEK_END)
        stream.write(b"x")
    os.utime(source, ns=(before.st_atime_ns, before.st_mtime_ns))
    assert _identity(source.stat()) == _identity(before)

    with pytest.raises(adapter.GeometryPreflightError, match="^input_changed$"):
        registry.claim_video(receipt.to_wire())
    with pytest.raises(adapter.GeometryPreflightError, match="^geometry_receipt_stale$"):
        registry.claim_video(receipt.to_wire())


@pytest.mark.parametrize("change", ("gone", "replacement"))
def test_claim_refuses_gone_or_replaced_sources(tmp_path: Path, change: str) -> None:
    root = tmp_path / "input"
    source = _source(root)
    registry = _registry(root)
    receipt = registry.observe_video(_request())
    if change == "gone":
        source.unlink()
    else:
        replacement = root / "replacement.native"
        replacement.write_bytes(source.read_bytes())
        replacement.replace(source)

    with pytest.raises(adapter.GeometryPreflightError, match="^input_changed$") as failure:
        registry.claim_video(receipt.to_wire())

    assert failure.value.status == 409


def test_claim_requires_exact_retained_locator_before_reprobe(tmp_path: Path) -> None:
    root = tmp_path / "input"
    _source(root)
    registry = _registry(root)
    receipt = registry.observe_video(_request())

    with pytest.raises(adapter.GeometryPreflightError, match="^geometry_receipt_mismatch$"):
        registry.claim_video(receipt.to_wire(), locator="another.native")
    with pytest.raises(adapter.GeometryPreflightError, match="^geometry_receipt_stale$"):
        registry.claim_video(receipt.to_wire())


def test_video_expiry_keeps_existing_bounded_receipt_window(tmp_path: Path) -> None:
    root = tmp_path / "input"
    _source(root)
    clock = [100.0]
    registry = _registry(root, clock)
    receipt = registry.observe_video(_request())
    clock[0] += adapter.GEOMETRY_RECEIPT_TTL_SECONDS + 1

    with pytest.raises(adapter.GeometryPreflightError, match="^geometry_receipt_stale$"):
        registry.claim_video(receipt.to_wire())


@pytest.mark.parametrize("video_first", (True, False))
def test_image_and_video_share_one_receipt_pool(tmp_path: Path, video_first: bool) -> None:
    root = tmp_path / "input"
    _source(root)
    (root / "image.png").write_bytes(_png())
    registry = _registry(root, max_entries=1)
    image_request = {"schema": adapter.INPUT_GEOMETRY_REQUEST_SCHEMA, "locator": "image.png"}

    if video_first:
        registry.observe_video(_request())
        with pytest.raises(adapter.GeometryPreflightError, match="^geometry_capacity$"):
            registry.observe(image_request)
    else:
        registry.observe(image_request)
        with pytest.raises(adapter.GeometryPreflightError, match="^geometry_capacity$"):
            registry.observe_video(_request())


@pytest.mark.parametrize("claim", (False, True))
def test_video_observation_and_claim_share_the_existing_two_slots(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, claim: bool
) -> None:
    root = tmp_path / "input"
    _source(root)
    (root / "image.png").write_bytes(_png())
    registry = _registry(root)
    original_probe = adapter._probe_video_file
    receipts = [registry.observe_video(_request()) for _ in range(3)] if claim else []
    entered = threading.Barrier(3)
    release = threading.Event()

    def blocked_probe(path: Path, *, deadline: float) -> adapter._VideoFileProbe:
        entered.wait(timeout=5)
        assert release.wait(timeout=5)
        return original_probe(path, deadline=deadline)

    monkeypatch.setattr(adapter, "_probe_video_file", blocked_probe)
    with ThreadPoolExecutor(max_workers=2) as pool:
        if claim:
            pending = [pool.submit(registry.claim_video, row.to_wire()) for row in receipts[:2]]
        else:
            pending = [pool.submit(registry.observe_video, _request()) for _ in range(2)]
        try:
            entered.wait(timeout=5)
            with pytest.raises(adapter.GeometryPreflightError, match="^geometry_capacity$"):
                registry.observe_video(_request())
            with pytest.raises(adapter.GeometryPreflightError, match="^geometry_capacity$"):
                registry.observe(
                    {"schema": adapter.INPUT_GEOMETRY_REQUEST_SCHEMA, "locator": "image.png"}
                )
            if claim:
                with pytest.raises(adapter.GeometryPreflightError, match="^geometry_capacity$"):
                    registry.claim_video(receipts[2].to_wire())
        finally:
            release.set()
        assert all(future.result(timeout=5).source_fingerprint for future in pending)
    monkeypatch.setattr(adapter, "_probe_video_file", original_probe)
    if claim:
        assert registry.claim_video(receipts[2].to_wire()) == receipts[2]


def test_exact_512_mib_video_is_admitted_with_bounded_stream_reads(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    root = tmp_path / "input"
    source = _source(root, b"")
    with source.open("r+b") as stream:
        stream.truncate(VIDEO_LIMIT)
    original_read = os.read
    reads: list[tuple[int, int]] = []

    def read(descriptor: int, count: int) -> bytes:
        block = original_read(descriptor, count)
        reads.append((count, len(block)))
        return block

    monkeypatch.setattr(os, "read", read)
    assert adapter.MAX_INPUT_VIDEO_BYTES == VIDEO_LIMIT

    receipt = _registry(root).observe_video(_request())

    assert receipt.source_fingerprint.startswith("sha256:")
    assert reads[0][0] == 64
    assert sum(actual for _, actual in reads) == VIDEO_LIMIT
    assert max(requested for requested, _ in reads) <= 1024 * 1024
    assert len(reads) > 1


def test_one_byte_over_video_limit_refuses_before_any_stream_read(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    root = tmp_path / "input"
    source = _source(root, b"")
    with source.open("r+b") as stream:
        stream.truncate(VIDEO_LIMIT + 1)
    reads: list[int] = []

    def read(_descriptor: int, count: int) -> bytes:
        reads.append(count)
        return b""

    monkeypatch.setattr(os, "read", read)

    with pytest.raises(adapter.GeometryPreflightError, match="^input_too_large$") as failure:
        _registry(root).observe_video(_request())

    assert failure.value.status == 413
    assert reads == []


def test_video_classification_gets_exactly_one_available_64_byte_prefix(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    root = tmp_path / "input"
    payload = b"synthetic native video prefix" + bytes(4096)
    _source(root, payload)
    observed: list[bytes] = []

    def classify(header: bytes) -> str:
        observed.append(header)
        return "native"

    monkeypatch.setattr(adapter, "classify_video_header", classify)

    _registry(root).observe_video(_request())

    assert observed == [payload[:64]]


def test_expired_stream_deadline_fails_before_reading_video(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    root = tmp_path / "input"
    source = _source(root)
    reads: list[int] = []

    def read(_descriptor: int, count: int) -> bytes:
        reads.append(count)
        return b""

    monkeypatch.setattr(os, "read", read)

    with pytest.raises(adapter.GeometryPreflightError, match="^input_unavailable$"):
        adapter._probe_video_file(source, deadline=0.0)

    assert reads == []


@pytest.mark.parametrize("change", ("growth", "truncation"))
def test_video_mutation_during_stream_cannot_issue_an_identity(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, change: str
) -> None:
    root = tmp_path / "input"
    source = _source(root, b"native visual prefix" + bytes(4096))
    original_read = os.read
    changed = False

    def read(descriptor: int, count: int) -> bytes:
        nonlocal changed
        block = original_read(descriptor, count)
        if not changed:
            changed = True
            with source.open("r+b") as stream:
                if change == "growth":
                    stream.seek(0, os.SEEK_END)
                    stream.write(b"changed")
                else:
                    stream.truncate(64)
        return block

    monkeypatch.setattr(os, "read", read)

    with pytest.raises(adapter.GeometryPreflightError, match="^input_changed$"):
        _registry(root).observe_video(_request())

    assert changed


@pytest.mark.parametrize(
    "name, code", (("missing.native", "input_unavailable"), ("folder", "input_unsafe"))
)
def test_video_observation_refuses_missing_or_non_file_sources(
    tmp_path: Path, name: str, code: str
) -> None:
    root = tmp_path / "input"
    root.mkdir()
    (root / "folder").mkdir()

    with pytest.raises(adapter.GeometryPreflightError, match=f"^{code}$"):
        _registry(root).observe_video(_request(name))


def test_video_hardlinks_refuse_on_observe_and_after_receipt(tmp_path: Path) -> None:
    root = tmp_path / "input"
    source = _source(root)
    registry = _registry(root)
    receipt = registry.observe_video(_request())
    alias = root / "alias.native"
    os.link(source, alias)

    with pytest.raises(adapter.GeometryPreflightError, match="^input_unsafe$"):
        registry.observe_video(_request("alias.native"))
    with pytest.raises(adapter.GeometryPreflightError, match="^input_unsafe$"):
        registry.claim_video(receipt.to_wire())


def test_video_reparse_guard_is_not_dependent_on_symlink_creation_privileges(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    root = tmp_path / "input"
    source = _source(root)
    monkeypatch.setattr(adapter, "_is_link_or_reparse", lambda path, _stat: path == source)

    with pytest.raises(adapter.GeometryPreflightError, match="^input_unsafe$"):
        _registry(root).observe_video(_request())


def test_video_directory_pin_failures_stay_typed_and_content_free(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    root = tmp_path / "input"
    _source(root)

    @contextmanager
    def refuse(*_directories: Path) -> Iterator[None]:
        raise ArtifactStoreError("unsafe_store_entry")
        yield

    monkeypatch.setattr(adapter, "_validated_directories", refuse)

    with pytest.raises(adapter.GeometryPreflightError, match="^input_unsafe$") as failure:
        _registry(root).observe_video(_request())

    assert failure.value.status == 422
    assert str(failure.value) == "input_unsafe"


def test_existing_route_decodes_and_dispatches_video_without_image_wire_drift(
    tmp_path: Path,
) -> None:
    root = tmp_path / "input"
    _source(root)
    (root / "image.png").write_bytes(_png())
    registry = _registry(root)
    video_request = _request()
    image_request = {"schema": adapter.INPUT_GEOMETRY_REQUEST_SCHEMA, "locator": "image.png"}

    async def exercise() -> None:
        with composition_root.substituted(composition_root.INPUT_GEOMETRY, registry):
            video = await adapter._observe(json.dumps(video_request).encode(), None)
            image = await adapter._observe(json.dumps(image_request).encode(), None)
        assert video.status == image.status == 200
        assert isinstance(video.wire, dict)
        assert isinstance(image.wire, dict)
        assert video.wire["schema"] == VIDEO_RECEIPT
        assert video.wire["kind"] == "video"
        assert set(image.wire) == {"schema", "receipt_handle", "source_fingerprint"}
        assert image.wire["schema"] == adapter.INPUT_GEOMETRY_RECEIPT_SCHEMA

    asyncio.run(exercise())


def test_video_json_decoder_preserves_closed_duplicate_and_byte_bounds() -> None:
    request = _request()
    encoded = json.dumps(request).encode()
    assert adapter.decode_input_geometry_request_json(encoded) == request
    malformed = (
        encoded[:-1] + b',"kind":"video"}',
        json.dumps(request | {"duration": 3}).encode(),
        b" " * (adapter.MAX_INPUT_GEOMETRY_REQUEST_BYTES + 1),
    )
    for payload in malformed:
        with pytest.raises(adapter.GeometryPreflightError):
            adapter.decode_input_geometry_request_json(payload)
