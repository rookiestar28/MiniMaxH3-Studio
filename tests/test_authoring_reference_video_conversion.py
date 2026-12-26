"""A refused MP4 reference video is read through one converted private copy.

The stand-in adapter replaces the two FFmpeg seams only (probe and conversion). The facts parser,
the claim, the verification, the source lifetime and the workspace are the real ones.
"""

from __future__ import annotations

import hashlib
import json
import logging
import os
import subprocess
import threading
import time
import warnings
from collections.abc import Iterator
from dataclasses import replace
from pathlib import Path
from types import SimpleNamespace
from typing import Any
from unittest.mock import Mock

import pytest
from media_pin_fixture import semantic_media_pin
from test_m25_75_generation_profile import _accepted_pin
from test_m25_authoring_initialization import action, initialize
from test_m25_authoring_video_facts import _probe_wire, _wire_with_video_ticks
from test_m25_render_planner import _snapshot_wire
from test_m25_render_source_currentness import TYPE_AUTHORITY, _file_video
from test_project_document import document_wire

from comfyui_h3_context.adapters import authoring_render_source as render_source
from comfyui_h3_context.adapters import authoring_source_binding as source_binding
from comfyui_h3_context.adapters import av_reconstruction_media as media_module
from comfyui_h3_context.adapters import comfyui_authoring_media_preview as media_preview
from comfyui_h3_context.adapters import comfyui_authoring_workspace as authoring_workspace
from comfyui_h3_context.adapters.authoring_derivative_generator import (
    AuthoringDerivativeGenerator,
)
from comfyui_h3_context.adapters.authoring_derivative_source import AuthoringDerivativeClaim
from comfyui_h3_context.adapters.authoring_fonts import load_packaged_font_manifest
from comfyui_h3_context.adapters.authoring_render_leases import (
    RenderSourceLeaseError,
    acquire_render_job_sources,
)
from comfyui_h3_context.adapters.authoring_source_binding import (
    AuthoringSourceBindingError,
    AuthoringSourceBindingReceipt,
    PathBackedComfyVideoFromFileV1Factory,
    claim_transferred_authoring_source,
    execute_transferred_authoring_preview,
)
from comfyui_h3_context.adapters.authoring_video_facts import (
    AuthoringVideoFactsError,
    probe_authoring_video_facts,
)
from comfyui_h3_context.adapters.av_reconstruction_media import (
    AuthoringVideoProbePayload,
    AVMediaAdapterError,
    QualifiedAVMediaAdapter,
)
from comfyui_h3_context.adapters.comfyui_production_workspace import ProductionWorkspaceRegistry
from comfyui_h3_context.adapters.comfyui_sidebar_workspace import (
    SidebarAuthoringSeed,
    SidebarAuthoringSource,
    SidebarAuthoringWorkspaceClaim,
)
from comfyui_h3_context.adapters.media_subprocess import (
    MediaProcessInvocation,
    OwnedOutputLease,
    ProcessCapture,
    ProcessStatus,
    SubprocessMediaRunner,
    create_output_lease,
)
from comfyui_h3_context.adapters.project_document_service import ProjectDocumentService
from comfyui_h3_context.core.canonical import canonical_fingerprint
from comfyui_h3_context.core.composition_contract import (
    MAX_LANDMARKS_PER_ASSET,
    decode_public_snapshot,
    public_snapshot_fingerprint,
)
from comfyui_h3_context.core.contracts import AssetRole, MediaKind, TaskMode
from comfyui_h3_context.core.registry import ReferenceAsset, build_reference_registry

REFUSED = b"refused:"
READABLE = b"readable:"
_COLOUR = ("color_range", "color_space", "color_primaries", "color_transfer")


def _sha(body: bytes) -> str:
    return "sha256:" + hashlib.sha256(body).hexdigest()


def _refused_wire(missing: tuple[str, ...]) -> bytes:
    """A probe answer the facts parser refuses: colour fields absent, or a frame without pkt_dts."""

    value = json.loads(_probe_wire())
    for name in missing:
        del value["streams"][0][name]
    if not missing:
        del value["frames"][2]["pkt_dts"]
    return json.dumps(value).encode("utf-8")


class Media:
    """The two FFmpeg seams of the qualified adapter, recorded."""

    def __init__(self, scratch: Path) -> None:
        self.scratch = scratch
        self.missing: tuple[str, ...] = _COLOUR
        self.conversions: list[tuple[bytes, frozenset[str]]] = []
        self.progress_leases: list[Any] = []
        self.cancellations: list[object | None] = []
        self.failure: str | None = None
        self.wire: bytes | None = None
        self.probe_failure: str | None = None
        # Stage D: the qualified whitelists refuse the file, the reference input reads it.
        self.qualified_refuses = False
        self.reference_inputs: list[Any] = []
        self.standard_definition: list[bool] = []
        self.downscales: list[tuple[bool, bool]] = []
        self.hold: threading.Event | None = None
        self.entered = threading.Event()
        self.delay = 0.0
        self.adapter = object.__new__(QualifiedAVMediaAdapter)
        self.adapter._scratch_root = scratch

    def probe(
        self,
        *,
        source_path: Path,
        deadline: float,
        cancellation: object | None = None,
        reference_input: Any = None,
    ) -> AuthoringVideoProbePayload:
        if time.monotonic() >= deadline:
            raise AVMediaAdapterError("preview_deadline")
        self.reference_inputs.append(reference_input)
        if self.probe_failure is not None:
            raise AVMediaAdapterError(self.probe_failure)
        if (
            self.qualified_refuses
            and reference_input is None
            and not (source_path.read_bytes().startswith(READABLE))
        ):
            raise AVMediaAdapterError("media_process_failed")
        body = source_path.read_bytes()
        wire = _refused_wire(self.missing) if body.startswith(REFUSED) else _probe_wire()
        if self.wire is not None and body.startswith(REFUSED):
            wire = self.wire
        return AuthoringVideoProbePayload(wire, _sha(body), len(body))

    def normalize(
        self,
        *,
        source_path: Path,
        output: Any,
        deadline: float,
        cancellation: object | None = None,
        unspecified_colour: frozenset[str] = frozenset(),
        progress: Any = None,
        reference_input: Any = None,
        standard_definition: bool = False,
        downscale: bool = False,
        square_pixels: bool = True,
    ) -> None:
        body = source_path.read_bytes()
        self.reference_inputs.append(reference_input)
        self.standard_definition.append(standard_definition)
        self.downscales.append((downscale, square_pixels))
        self.conversions.append((body, unspecified_colour))
        self.progress_leases.append(progress)
        self.cancellations.append(cancellation)
        self.entered.set()
        if self.hold is not None:
            assert self.hold.wait(10)
        time.sleep(self.delay)
        if self.failure is not None:
            raise AVMediaAdapterError(self.failure)
        output.path.write_bytes(READABLE + body)

    def copies(self) -> list[Path]:
        return [path for path in self.scratch.rglob("*.mp4")] if self.scratch.exists() else []


@pytest.fixture
def media(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Media:
    value = Media(tmp_path / "scratch")
    value.scratch.mkdir()
    monkeypatch.setattr(
        QualifiedAVMediaAdapter,
        "probe_authoring_video_source",
        lambda _self, **kwargs: value.probe(**kwargs),
    )
    monkeypatch.setattr(
        QualifiedAVMediaAdapter,
        "normalize_generated_authoring_source",
        lambda _self, **kwargs: value.normalize(**kwargs),
    )
    monkeypatch.setattr(
        media_preview, "current_authoring_media_preview_adapter", lambda: value.adapter
    )
    return value


class _Never:
    def is_cancelled(self) -> bool:
        return False


def _claim(receipt: AuthoringSourceBindingReceipt, source_id: str, **kwargs: Any) -> Any:
    """Claim as the conversion job does: only inside a run may a clip be converted."""

    run = render_source.ReferenceConversionRun(cancellation=_Never(), report=lambda _bp: None)
    with render_source.reference_conversion_run(run):
        return render_source.claim_render_source(receipt, source_id, **kwargs)


def _bound(
    tmp_path: Path, body: bytes, name: str = "clip.mp4"
) -> tuple[Path, AuthoringSourceBindingReceipt]:
    root = tmp_path / "input"
    root.mkdir(exist_ok=True)
    path = root / name
    path.write_bytes(body)
    os.utime(path, ns=(1_700_000_000_000_000_000,) * 2)
    registry = build_reference_registry(
        (ReferenceAsset("video_1", MediaKind.VIDEO, AssetRole.REFERENCE, 1),)
    )
    receipt = PathBackedComfyVideoFromFileV1Factory(
        type_authority=TYPE_AUTHORITY,
        input_root_factory=lambda: root,
        max_source_bytes=1024 * 1024,
        duration_probe=lambda _source: 1000,
    ).capture(
        exact_registry=registry,
        generation=1,
        sources=(("video_1", MediaKind.VIDEO, _file_video(path.name)),),
    )
    return path, receipt


@pytest.fixture
def refused(
    tmp_path: Path, media: Media
) -> Iterator[tuple[Path, AuthoringSourceBindingReceipt, Media]]:
    path, receipt = _bound(tmp_path, REFUSED + b"original")
    yield path, receipt, media
    receipt.release()


def _source(receipt: AuthoringSourceBindingReceipt) -> Any:
    return claim_transferred_authoring_source(receipt, "video_1")


@pytest.mark.parametrize(
    ("missing", "expected"),
    [
        (_COLOUR, frozenset(_COLOUR)),
        (("color_primaries", "color_transfer"), frozenset({"color_primaries", "color_transfer"})),
        ((), frozenset()),
    ],
    ids=["untagged", "partly-tagged", "tagged-with-b-frames"],
)
def test_refused_mp4_is_claimed_through_a_converted_copy(
    refused: tuple[Path, AuthoringSourceBindingReceipt, Media],
    missing: tuple[str, ...],
    expected: frozenset[str],
) -> None:
    path, receipt, media = refused
    media.missing = missing
    original = path.read_bytes()

    claim = _claim(receipt, "video_1")

    assert media.conversions == [(original, expected)]
    assert claim.source_fingerprint == _sha(READABLE + original)
    source = _source(receipt)
    assert source.media_path != path
    assert source.media_path.read_bytes() == READABLE + original
    assert media.copies() == [source.media_path]
    assert path.read_bytes() == original
    claim.verify_currentness(time.monotonic() + 5)


def test_a_claim_outside_a_run_asks_for_the_job_and_starts_no_conversion(
    tmp_path: Path, media: Media
) -> None:
    _path, receipt = _bound(tmp_path, REFUSED + b"original", name="clip.mov")

    with pytest.raises(AuthoringSourceBindingError) as asked:
        render_source.claim_render_source(receipt, "video_1")

    assert asked.value.code == "reference_conversion_required"
    assert media.conversions == []
    assert media.copies() == []
    assert _source(receipt).original_fingerprint is None


def test_the_early_refusals_come_before_the_request_for_the_job(
    tmp_path: Path, media: Media
) -> None:
    media.wire = _timed_wire(1_801, 1, tagged=True)
    _path, receipt = _bound(tmp_path, REFUSED + b"original", name="clip.mov")

    with pytest.raises(AuthoringSourceBindingError) as refusal:
        render_source.claim_render_source(receipt, "video_1")

    assert refusal.value.code == "reference_too_long"
    assert media.conversions == []


def test_a_run_hands_the_conversion_its_cancellation_and_a_progress_lease(
    tmp_path: Path, media: Media
) -> None:
    _path, receipt = _bound(tmp_path, REFUSED + b"original", name="clip.mov")
    token = _Never()
    run = render_source.ReferenceConversionRun(cancellation=token, report=lambda _bp: None)

    with render_source.reference_conversion_run(run):
        render_source.claim_render_source(receipt, "video_1")

    assert media.cancellations == [token]
    (lease,) = media.progress_leases
    assert lease is not None and lease.path.name == "artifact.progress"
    assert lease.path.parent.parent == media.scratch


def test_a_cancelled_run_is_not_reported_as_a_failed_conversion(
    tmp_path: Path, media: Media
) -> None:
    media.failure = "cancelled"
    _path, receipt = _bound(tmp_path, REFUSED + b"original", name="clip.mov")

    class Cancelled:
        def is_cancelled(self) -> bool:
            return True

    run = render_source.ReferenceConversionRun(cancellation=Cancelled(), report=lambda _bp: None)
    with (
        render_source.reference_conversion_run(run),
        pytest.raises(AuthoringSourceBindingError) as refusal,
    ):
        render_source.claim_render_source(receipt, "video_1")

    assert refusal.value.code != "reference_conversion_failed"
    assert media.copies() == []


def test_progress_is_read_as_basis_points_of_the_clip_span_and_never_reads_full(
    tmp_path: Path,
) -> None:
    report = tmp_path / "artifact.progress"
    report.write_text("out_time_us=5000000\nprogress=continue\n", encoding="ascii")
    assert render_source._read_progress_basis_points(report, 20_000) == 2_500
    report.write_text("out_time_us=25000000\nprogress=end\n", encoding="ascii")
    assert render_source._read_progress_basis_points(report, 20_000) == 9_999
    report.write_text("out_time_us=N/A\nprogress=continue\n", encoding="ascii")
    assert render_source._read_progress_basis_points(report, 20_000) is None
    assert render_source._read_progress_basis_points(tmp_path / "missing", 20_000) is None


def test_accepted_video_is_not_converted(tmp_path: Path, media: Media) -> None:
    path, receipt = _bound(tmp_path, READABLE + b"original")

    _claim(receipt, "video_1")

    assert media.conversions == []
    assert _source(receipt).media_path == path
    receipt.release()


@pytest.mark.parametrize("name", ["clip.mov", "clip.m4v", "clip.bin"])
def test_the_file_name_does_not_decide_admission(tmp_path: Path, media: Media, name: str) -> None:
    # IMPORTANT: admission follows what the probe reads, so a `.mov` and a misnamed file take
    # the road an `.mp4` takes.
    _path, receipt = _bound(tmp_path, REFUSED + b"original", name=name)

    _claim(receipt, "video_1")

    assert [body for body, _ in media.conversions] == [REFUSED + b"original"]
    receipt.release()


def _timed_wire(frames: int, tick: int, *, tagged: bool) -> bytes:
    value = json.loads(_wire_with_video_ticks([tick] * frames))
    if not tagged:
        for name in _COLOUR:
            del value["streams"][0][name]
    return json.dumps(value).encode("utf-8")


@pytest.mark.parametrize(
    ("frames", "tick", "tagged"),
    [
        (1_801, 1_500, False),
        (1_801, 1_500, True),
        (744, 3_750, False),
        (744, 3_750, True),
    ],
    ids=["frames-untagged", "frames-tagged", "seconds-untagged", "seconds-tagged"],
)
def test_a_clip_over_the_bound_is_refused_before_any_conversion(
    tmp_path: Path, media: Media, frames: int, tick: int, tagged: bool
) -> None:
    # 1,801 frames at 1/60 s, and 744 frames at 1/24 s (31 s) are over the per-asset bound.
    media.wire = _timed_wire(frames, tick, tagged=tagged)
    _path, receipt = _bound(tmp_path, REFUSED + b"original", name="clip.mov")
    started = time.monotonic()

    with pytest.raises(AuthoringSourceBindingError) as refusal:
        _claim(receipt, "video_1")

    assert refusal.value.code == "reference_too_long"
    assert media.conversions == []
    assert media.copies() == []
    assert time.monotonic() - started < 5.0
    receipt.release()


def _tagged_wire(**colour: str) -> bytes:
    value = json.loads(_probe_wire())
    value["streams"][0].update(colour)
    return json.dumps(value).encode("utf-8")


@pytest.mark.parametrize(
    "colour",
    [
        {"color_transfer": "smpte2084"},
        {"color_transfer": "arib-std-b67"},
        {"color_primaries": "bt2020"},
        {"color_primaries": "bt2020", "color_transfer": "smpte2084", "color_space": "bt2020nc"},
    ],
    ids=["pq", "hlg", "bt2020-primaries", "pq-bt2020"],
)
def test_an_hdr_or_wide_gamut_clip_is_refused_before_any_conversion(
    tmp_path: Path, media: Media, colour: dict[str, str]
) -> None:
    media.wire = _tagged_wire(**colour)
    _path, receipt = _bound(tmp_path, REFUSED + b"original", name="clip.mov")

    with pytest.raises(AuthoringSourceBindingError) as refusal:
        _claim(receipt, "video_1")

    assert refusal.value.code == "reference_colour_unsupported"
    assert media.conversions == []
    assert media.copies() == []
    receipt.release()


@pytest.mark.parametrize(
    ("colour", "converted"),
    [
        ({"color_space": "bt2020nc"}, 1),
        ({"color_transfer": "bt709", "color_primaries": "bt709"}, 0),
        ({"color_transfer": "unknown", "color_primaries": "unknown"}, 1),
    ],
    ids=["matrix-only", "tagged-sdr", "unknown-fields"],
)
def test_a_clip_that_is_not_hdr_is_not_refused_for_colour(
    tmp_path: Path, media: Media, colour: dict[str, str], converted: int
) -> None:
    # Only the transfer and the primaries mark HDR: a matrix alone and an unknown field never do.
    # A clip already in the target profile is admitted as it is, so it needs no conversion.
    media.wire = _tagged_wire(**colour)
    _path, receipt = _bound(tmp_path, REFUSED + b"original", name="clip.mov")

    _claim(receipt, "video_1")

    assert len(media.conversions) == converted
    receipt.release()


def test_the_colour_refusal_is_a_closed_member_of_the_conversion_and_refusal_vocabulary() -> None:
    from comfyui_h3_context.core.authoring_reference_conversion_protocol import (
        CONVERSION_FAILURE_CODES,
    )

    fixture = json.loads(
        (Path(__file__).parent / "fixtures" / "authoring_refusal_vocabulary_v1.json").read_text(
            encoding="utf-8"
        )
    )
    assert "reference_colour_unsupported" in CONVERSION_FAILURE_CODES
    assert "reference_colour_unsupported" in fixture["codes"]


def test_a_clip_with_a_third_stream_is_converted_not_called_too_long(
    tmp_path: Path, media: Media
) -> None:
    # The facts parser answers `resource_limit` for a third (timecode or metadata) stream; the
    # conversion keeps the first video and audio streams, so the clip is admitted, not refused.
    value = json.loads(_probe_wire())
    value["streams"].append({"index": 2, "codec_type": "data"})
    media.wire = json.dumps(value).encode("utf-8")
    _path, receipt = _bound(tmp_path, REFUSED + b"original", name="clip.mov")

    _claim(receipt, "video_1")

    assert len(media.conversions) == 1
    receipt.release()


def test_a_clip_with_a_display_rotation_asks_for_the_job_and_is_converted(
    tmp_path: Path, media: Media
) -> None:
    # Everything else about the stream is admissible: only the rotation's side-data marker is extra.
    value = json.loads(_probe_wire())
    value["streams"][0]["side_data_list"] = [{}]
    media.wire = json.dumps(value).encode("utf-8")
    _path, receipt = _bound(tmp_path, REFUSED + b"original", name="clip.mp4")

    with pytest.raises(AuthoringSourceBindingError) as asked:
        render_source.claim_render_source(receipt, "video_1")
    assert asked.value.code == "reference_conversion_required"
    assert media.conversions == []

    _claim(receipt, "video_1")

    assert len(media.conversions) == 1
    receipt.release()


def test_a_clip_at_the_bound_is_converted(tmp_path: Path, media: Media) -> None:
    media.wire = _timed_wire(1_800, 1_500, tagged=False)
    _path, receipt = _bound(tmp_path, REFUSED + b"original", name="clip.mov")

    _claim(receipt, "video_1")

    assert len(media.conversions) == 1
    receipt.release()


def test_the_limits_the_readme_names_are_the_numbers_the_code_enforces() -> None:
    # The README states 30 seconds, 1,800 frames, and 64 MiB on the original and on the prepared
    # copy (both read the one constant). The rows around this one pin each boundary relative to a
    # constant; this row pins the constants, so a changed number cannot pass without the statement.
    assert media_module._AUTHORING_PREVIEW_MAX_DURATION_MS == 30_000
    assert MAX_LANDMARKS_PER_ASSET == 1_800
    assert media_module._PREVIEW_MAX_SOURCE_BYTES == 64 * 1024 * 1024


def test_a_file_the_probe_cannot_read_is_a_container_refusal(tmp_path: Path, media: Media) -> None:
    # A Matroska file named `.mov`: the qualified demuxer whitelist refuses it, whatever its name.
    media.probe_failure = "media_process_failed"
    _path, receipt = _bound(tmp_path, REFUSED + b"original", name="clip.mov")

    with pytest.raises(AuthoringSourceBindingError) as refusal:
        _claim(receipt, "video_1")

    assert refusal.value.code == "reference_container_unsupported"
    assert media.conversions == []
    receipt.release()


def test_a_matroska_file_the_qualified_probe_refuses_is_converted_from_its_reference_input(
    tmp_path: Path, media: Media
) -> None:
    # Stage D: Matroska and WebM are not in the qualified demuxer list, so the first probe refuses
    # them; the conversion's probe and converter read them under the closed reference input.
    from comfyui_h3_context.core import authoring_reference_input as allowlist

    media.qualified_refuses = True
    body = allowlist._EBML_MAGIC + REFUSED + b"original"
    _path, receipt = _bound(tmp_path, body, name="clip.mkv")

    _claim(receipt, "video_1")

    assert len(media.conversions) == 1
    used = [value for value in media.reference_inputs if value is not None]
    assert used, "the conversion read with no reference input"
    for value in used:
        assert value.demuxers == allowlist.REFERENCE_INPUT_DEMUXERS
        assert value.video_decoders == allowlist.REFERENCE_INPUT_VIDEO_DECODERS
        assert value.audio_decoders == allowlist.REFERENCE_INPUT_AUDIO_DECODERS
    receipt.release()


def test_a_container_we_read_with_a_codec_we_do_not_decode_is_a_codec_refusal(
    tmp_path: Path, media: Media
) -> None:
    # The reference probe also refuses it (an HEVC or ProRes stream): the bytes show a container
    # we read, so the refusal names the codec; bytes of no known container name the container.
    media.probe_failure = "media_process_failed"
    for name, head, code in (
        ("clip.mkv", b"\x1a\x45\xdf\xa3", "reference_codec_unsupported"),
        ("clip.mov", b"\x00\x00\x00\x18ftypqt  ", "reference_codec_unsupported"),
        ("clip.mp4", b"not a media file", "reference_container_unsupported"),
    ):
        _path, receipt = _bound(tmp_path, head + REFUSED + b"x", name=name)
        with pytest.raises(AuthoringSourceBindingError) as refusal:
            _claim(receipt, "video_1")
        assert refusal.value.code == code, name
        receipt.release()
    assert media.conversions == []


def test_a_refusal_outside_the_convertible_set_is_not_converted(
    tmp_path: Path, media: Media
) -> None:
    media.probe_failure = "cancelled"
    _path, receipt = _bound(tmp_path, REFUSED + b"original", name="clip.mov")

    with pytest.raises(AuthoringSourceBindingError) as refusal:
        _claim(receipt, "video_1")

    assert refusal.value.code == "cancelled"
    assert media.conversions == []
    receipt.release()


@pytest.mark.parametrize(
    ("cap_delta", "expected"),
    [(-1, "reference_copy_too_large"), (0, "reference_too_long")],
    ids=["one-byte-over-the-cap", "exactly-the-cap"],
)
def test_the_private_copy_cap_names_its_own_refusal(
    tmp_path: Path,
    media: Media,
    monkeypatch: pytest.MonkeyPatch,
    cap_delta: int,
    expected: str,
) -> None:
    # The probe answers `resource_limit` for a file over the cap and for a clip the parser finds
    # too long; the file size alone tells them apart.
    body = REFUSED + b"original"
    monkeypatch.setattr(media_module, "_PREVIEW_MAX_SOURCE_BYTES", len(body) + cap_delta)
    media.probe_failure = "resource_limit"
    _path, receipt = _bound(tmp_path, body, name="clip.mp4")

    with pytest.raises(AuthoringSourceBindingError) as refusal:
        _claim(receipt, "video_1")

    assert refusal.value.code == expected
    assert media.conversions == []
    receipt.release()


def test_a_converted_copy_over_the_cap_is_refused_after_conversion(
    refused: tuple[Path, AuthoringSourceBindingReceipt, Media],
) -> None:
    path, receipt, media = refused
    media.failure = "resource_limit"

    with pytest.raises(AuthoringSourceBindingError) as refusal:
        _claim(receipt, "video_1")

    assert refusal.value.code == "reference_copy_too_large"
    assert media.copies() == []
    assert _source(receipt).media_path == path


def test_failed_conversion_keeps_the_refusal_and_leaves_no_copy(
    refused: tuple[Path, AuthoringSourceBindingReceipt, Media],
    caplog: pytest.LogCaptureFixture,
) -> None:
    path, receipt, media = refused
    media.failure = "media_process_failed"

    with caplog.at_level(logging.WARNING), pytest.raises(AuthoringSourceBindingError) as refusal:
        _claim(receipt, "video_1")

    assert refusal.value.code == "reference_conversion_failed"
    assert media.copies() == []
    assert _source(receipt).media_path == path
    assert "media_process_failed" in caplog.text
    assert path.name not in caplog.text and str(path.parent) not in caplog.text


def test_busy_media_slot_is_adapter_unavailable(
    refused: tuple[Path, AuthoringSourceBindingReceipt, Media],
) -> None:
    _path, receipt, media = refused
    media.failure = "preview_busy"

    with pytest.raises(AuthoringSourceBindingError) as refusal:
        _claim(receipt, "video_1")

    assert refusal.value.code == "adapter_unavailable"
    assert media.copies() == []


def test_spent_budget_is_source_timeout_with_nothing_attached(
    refused: tuple[Path, AuthoringSourceBindingReceipt, Media],
) -> None:
    path, receipt, media = refused
    media.delay, media.failure = 0.6, "process_timeout"

    with pytest.raises(AuthoringSourceBindingError) as refusal:
        _claim(receipt, "video_1", deadline=time.monotonic() + 0.5)

    assert refusal.value.code == "source_timeout"
    assert media.copies() == []
    assert _source(receipt).media_path == path


def test_one_conversion_serves_later_claims(
    refused: tuple[Path, AuthoringSourceBindingReceipt, Media],
) -> None:
    _path, receipt, media = refused

    first = _claim(receipt, "video_1")
    second = _claim(receipt, "video_1")

    assert len(media.conversions) == 1
    assert first.source_fingerprint == second.source_fingerprint
    assert first.source_facts_fingerprint == second.source_facts_fingerprint


def test_release_and_the_render_duplicate_share_the_copy(
    refused: tuple[Path, AuthoringSourceBindingReceipt, Media],
) -> None:
    _path, receipt, media = refused
    _claim(receipt, "video_1")
    source = _source(receipt)
    copy = source.media_path
    duplicate = source.duplicate(maximum_bytes=1024)

    receipt.release()

    assert copy.exists() and duplicate.current() and duplicate.media_path == copy
    duplicate.release()
    assert not copy.exists()
    assert media.copies() == []


def test_exit_deletes_the_copy_of_a_source_nothing_released(
    refused: tuple[Path, AuthoringSourceBindingReceipt, Media],
) -> None:
    _path, receipt, media = refused
    _claim(receipt, "video_1")
    source = _source(receipt)

    source_binding._delete_converted_copies()

    assert media.copies() == []
    assert not source.current()


def test_a_blocked_delete_is_retried_at_exit(
    refused: tuple[Path, AuthoringSourceBindingReceipt, Media],
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    _path, receipt, media = refused
    _claim(receipt, "video_1")
    release = OwnedOutputLease.release

    def held(_self: OwnedOutputLease) -> None:
        raise PermissionError("a reader holds " + str(media.scratch))

    monkeypatch.setattr(OwnedOutputLease, "release", held)
    with caplog.at_level(logging.WARNING, logger=source_binding.__name__):
        receipt.release()
    assert len(media.copies()) == 1
    assert "error=PermissionError" in caplog.text
    assert str(media.scratch) not in caplog.text

    monkeypatch.setattr(OwnedOutputLease, "release", release)
    source_binding._delete_converted_copies()
    assert media.copies() == []


def test_changed_original_with_restored_stat_is_replaced(
    refused: tuple[Path, AuthoringSourceBindingReceipt, Media],
) -> None:
    path, receipt, _media = refused
    claim = _claim(receipt, "video_1")
    metadata = path.stat()

    path.write_bytes(b"x" * metadata.st_size)
    os.utime(path, ns=(metadata.st_atime_ns, metadata.st_mtime_ns))

    with pytest.raises(AuthoringSourceBindingError, match="source_replaced"):
        claim.verify_currentness(time.monotonic() + 5)


def test_preview_reads_the_converted_copy(
    refused: tuple[Path, AuthoringSourceBindingReceipt, Media],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    path, receipt, media = refused
    _claim(receipt, "video_1")
    source = _source(receipt)
    read: list[Path] = []

    def preview(_self: object, **kwargs: Any) -> tuple[bytearray, str]:
        read.append(kwargs["source_path"])
        return bytearray(b"preview"), "absent"

    monkeypatch.setattr(QualifiedAVMediaAdapter, "execute_authoring_preview", preview)

    execute_transferred_authoring_preview(
        source,
        media.adapter,
        source_start_frame=0,
        frames=2,
        source_fps=24,
        deadline=time.monotonic() + 5,
    )

    assert read == [source.media_path] and read != [path]


def _video_workspace(
    receipt: AuthoringSourceBindingReceipt,
) -> tuple[authoring_workspace.AuthoringWorkspaceRegistry, dict[str, Any]]:
    seed = SidebarAuthoringSeed(
        source_id="report-video",
        task_mode=TaskMode.REF2VA,
        registry_fingerprint=canonical_fingerprint({"registry": "video"}),
        sources=(
            SidebarAuthoringSource(
                asset_id="video_1",
                kind=MediaKind.VIDEO,
                duration_milliseconds=1000,
                paired_video_id=None,
                connection_order=1,
                identity_fingerprint=canonical_fingerprint({"asset": "video_1"}),
            ),
        ),
    )
    workspace = authoring_workspace.AuthoringWorkspaceRegistry(
        workspace_claim=lambda _: SidebarAuthoringWorkspaceClaim(seed, receipt)
    )
    created = workspace.dispatch(
        action("create", "create_authoring_workspace", context_workspace_handle="context-video")
    )
    assert created.body is not None
    return workspace, created.body


def test_initialize_asks_for_the_job_and_starts_no_conversion(
    refused: tuple[Path, AuthoringSourceBindingReceipt, Media],
) -> None:
    _path, receipt, media = refused
    workspace, projection = _video_workspace(receipt)

    started = time.monotonic()
    with pytest.raises(authoring_workspace.AuthoringWorkbenchError) as asked:
        workspace.dispatch(initialize(projection))
    elapsed = time.monotonic() - started

    assert (asked.value.status, asked.value.code) == (422, "reference_conversion_required")
    assert media.conversions == []
    assert media.copies() == []
    assert elapsed < 2.0
    read = workspace.dispatch(
        action("read", "read_projection", workspace_handle=projection["workspace_handle"])
    )
    assert read.status == 200


def test_the_job_converts_then_a_second_initialize_succeeds_with_one_conversion(
    refused: tuple[Path, AuthoringSourceBindingReceipt, Media],
) -> None:
    from comfyui_h3_context.adapters.authoring_reference_conversion import (
        ReferenceConversionRegistry,
    )

    _path, receipt, media = refused
    workspace, projection = _video_workspace(receipt)
    handle = str(projection["workspace_handle"])
    with pytest.raises(authoring_workspace.AuthoringWorkbenchError, match="conversion_required"):
        workspace.dispatch(initialize(projection))
    assert media.conversions == []

    registry = ReferenceConversionRegistry(workspace, render_source.RenderSourceConversionDriver())
    try:
        job = str(registry.create(handle)["job_handle"])
        deadline = time.monotonic() + 10
        while registry.status(job, handle)["state"] not in {"succeeded", "failed", "cancelled"}:
            assert time.monotonic() < deadline
            time.sleep(0.01)
        done = registry.status(job, handle)
    finally:
        registry.close()

    assert done["state"] == "succeeded" and done["progress_bp"] == 10_000
    assert len(media.conversions) == 1
    assert workspace.dispatch(initialize(projection)).status == 200
    assert len(media.conversions) == 1


def _bound_videos(tmp_path: Path, bodies: dict[str, bytes]) -> AuthoringSourceBindingReceipt:
    """One binding over several reference videos, named by their source identifiers."""

    root = tmp_path / "input"
    root.mkdir(parents=True, exist_ok=True)
    for name, body in bodies.items():
        (root / f"{name}.mov").write_bytes(body)
        os.utime(root / f"{name}.mov", ns=(1_700_000_000_000_000_000,) * 2)
    registry = build_reference_registry(
        tuple(
            ReferenceAsset(name, MediaKind.VIDEO, AssetRole.REFERENCE, order)
            for order, name in enumerate(bodies, 1)
        )
    )
    return PathBackedComfyVideoFromFileV1Factory(
        type_authority=TYPE_AUTHORITY,
        input_root_factory=lambda: root,
        max_source_bytes=1024 * 1024,
        duration_probe=lambda _source: 1000,
    ).capture(
        exact_registry=registry,
        generation=1,
        sources=tuple((name, MediaKind.VIDEO, _file_video(f"{name}.mov")) for name in bodies),
    )


def _seed_row(
    source_id: str, order: int, *, duration: int = 1000, paired: str | None = None
) -> SidebarAuthoringSource:
    return SidebarAuthoringSource(
        asset_id=source_id,
        kind=MediaKind.VIDEO if source_id.startswith("video") else MediaKind.AUDIO,
        duration_milliseconds=duration,
        paired_video_id=paired,
        connection_order=order,
        identity_fingerprint=canonical_fingerprint({"asset": source_id}),
    )


def _videos_workspace(
    receipt: AuthoringSourceBindingReceipt, *rows: SidebarAuthoringSource
) -> tuple[authoring_workspace.AuthoringWorkspaceRegistry, dict[str, Any]]:
    seed = SidebarAuthoringSeed(
        source_id="report-videos",
        task_mode=TaskMode.REF2VA,
        registry_fingerprint=canonical_fingerprint({"registry": "videos"}),
        sources=rows,
    )
    workspace = authoring_workspace.AuthoringWorkspaceRegistry(
        workspace_claim=lambda _: SidebarAuthoringWorkspaceClaim(seed, receipt)
    )
    created = workspace.dispatch(
        action("create", "create_authoring_workspace", context_workspace_handle="context-videos")
    )
    assert created.body is not None
    return workspace, created.body


def _run_job(
    workspace: authoring_workspace.AuthoringWorkspaceRegistry, handle: str
) -> dict[str, Any]:
    from comfyui_h3_context.adapters.authoring_reference_conversion import (
        ReferenceConversionRegistry,
    )

    registry = ReferenceConversionRegistry(workspace, render_source.RenderSourceConversionDriver())
    try:
        job = str(registry.create(handle)["job_handle"])
        deadline = time.monotonic() + 10
        while True:
            status = registry.status(job, handle)
            if status["state"] in {"succeeded", "failed", "cancelled"}:
                return dict(status)
            assert time.monotonic() < deadline
            time.sleep(0.01)
    finally:
        registry.close()


def _read(
    workspace: authoring_workspace.AuthoringWorkspaceRegistry, handle: str, request: str
) -> dict[str, Any]:
    body = workspace.dispatch(action(request, "read_projection", workspace_handle=handle)).body
    assert body is not None
    return body


def _rows(projection: dict[str, Any]) -> dict[str, tuple[bool, bool, object]]:
    return {
        row["source_id"]: (row["admitted"], row["admissible"], row["reason"])
        for row in projection["reference"]["sources"]
    }


_ADMITTED = (True, True, None)


def _listed(code: str) -> tuple[bool, bool, str]:
    return (False, False, code)


def _refusal_of_add(
    workspace: authoring_workspace.AuthoringWorkspaceRegistry,
    projection: dict[str, Any],
    source_id: str,
) -> tuple[int, str]:
    with pytest.raises(authoring_workspace.AuthoringWorkbenchError) as added:
        workspace.dispatch(
            action(
                f"add-{source_id}",
                "add_source",
                workspace_handle=projection["workspace_handle"],
                source_id=source_id,
                expected_reference_revision=projection["reference"]["revision"],
            )
        )
    return added.value.status, added.value.code


@pytest.mark.parametrize(
    "colour",
    [
        {"color_transfer": "smpte2084"},
        {"color_transfer": "arib-std-b67"},
        {"color_primaries": "bt2020"},
    ],
    ids=["pq", "hlg", "bt2020-primaries"],
)
def test_references_with_refused_colours_are_listed_and_the_rest_opens(
    tmp_path: Path, media: Media, colour: dict[str, str]
) -> None:
    media.wire = _tagged_wire(**colour)
    receipt = _bound_videos(
        tmp_path,
        {
            "video_1": REFUSED + b"wide-one",
            "video_2": READABLE + b"good",
            "video_3": REFUSED + b"wide-two",
        },
    )
    workspace, created = _videos_workspace(
        receipt, _seed_row("video_1", 1), _seed_row("video_2", 2), _seed_row("video_3", 3)
    )
    handle = str(created["workspace_handle"])
    with pytest.raises(authoring_workspace.AuthoringWorkbenchError, match="colour_unsupported"):
        workspace.dispatch(initialize(created))

    done = _run_job(workspace, handle)
    read = _read(workspace, handle, "read-after-job")

    assert (done["state"], done["sources_done"], done["sources_total"]) == ("succeeded", 3, 3)
    assert _rows(read) == {
        "video_1": _listed("reference_colour_unsupported"),
        "video_2": _ADMITTED,
        "video_3": _listed("reference_colour_unsupported"),
    }
    assert _refusal_of_add(workspace, read, "video_1") == (422, "reference_colour_unsupported")
    with pytest.raises(authoring_workspace.AuthoringWorkbenchError, match="revision_conflict"):
        workspace.dispatch(initialize(created, "init-stale"))
    assert workspace.dispatch(initialize(read, "init-second")).status == 200
    receipt.release()


def test_an_editor_whose_only_reference_is_refused_opens_with_it_listed(
    tmp_path: Path, media: Media
) -> None:
    media.wire = _tagged_wire(color_primaries="bt2020")
    receipt = _bound_videos(tmp_path, {"video_1": REFUSED + b"wide"})
    workspace, created = _videos_workspace(receipt, _seed_row("video_1", 1))
    handle = str(created["workspace_handle"])
    with pytest.raises(authoring_workspace.AuthoringWorkbenchError, match="colour_unsupported"):
        workspace.dispatch(initialize(created))

    assert _run_job(workspace, handle)["state"] == "succeeded"
    read = _read(workspace, handle, "read-after-job")

    assert _rows(read) == {"video_1": _listed("reference_colour_unsupported")}
    assert workspace.dispatch(initialize(read, "init-second")).status == 200
    receipt.release()


@pytest.mark.parametrize(
    ("duration", "listed"),
    [(31_000, True), (149_000, True), (30_020, False)],
    ids=["31s", "149s", "30s-and-padding"],
)
def test_a_video_clearly_over_the_bound_is_listed_when_the_editor_is_created(
    tmp_path: Path, media: Media, duration: int, listed: bool
) -> None:
    receipt = _bound_videos(tmp_path, {"video_1": READABLE + b"long"})
    workspace, created = _videos_workspace(receipt, _seed_row("video_1", 1, duration=duration))
    expected = _listed("reference_too_long") if listed else _ADMITTED

    assert _rows(created) == {"video_1": expected}
    assert workspace.dispatch(initialize(created)).status == 200
    # A listed file is never probed; a file at the edge is left to the claim.
    assert bool(media.reference_inputs) is not listed
    if listed:
        assert _refusal_of_add(workspace, created, "video_1") == (422, "reference_too_long")
    receipt.release()


def test_a_refused_video_keeps_its_row_in_the_saved_project(tmp_path: Path, media: Media) -> None:
    media.wire = _tagged_wire(color_primaries="bt2020")
    receipt = _bound_videos(tmp_path, {"video_1": REFUSED + b"wide"})
    workspace, created = _videos_workspace(receipt, _seed_row("video_1", 1))
    handle = str(created["workspace_handle"])
    saved = json.dumps({"sources": [{"source_id": "video_1"}], "soundtracks": []})
    workspace._entries[handle].document_reference_json = saved

    assert _run_job(workspace, handle)["state"] == "succeeded"

    assert workspace._entries[handle].document_reference_json == saved
    receipt.release()


def test_a_soundtrack_of_a_refused_video_stays_as_a_reference(tmp_path: Path, media: Media) -> None:
    media.wire = _tagged_wire(color_primaries="bt2020")
    receipt = _bound_videos(tmp_path, {"video_1": REFUSED + b"wide", "video_2": READABLE + b"good"})
    workspace, created = _videos_workspace(
        receipt,
        _seed_row("video_1", 1),
        _seed_row("video_2", 2),
        _seed_row("audio_1", 3, paired="video_1"),
    )
    handle = str(created["workspace_handle"])

    assert _run_job(workspace, handle)["state"] == "succeeded"
    read = _read(workspace, handle, "read-after-job")

    assert _rows(read) == {
        "video_1": _listed("reference_colour_unsupported"),
        "video_2": _ADMITTED,
        "audio_1": _ADMITTED,
    }
    paired = {row["source_id"]: row["paired_with"] for row in read["reference"]["sources"]}
    assert paired["audio_1"] is None
    assert workspace.dispatch(initialize(read)).status == 200
    receipt.release()


def test_a_source_is_set_aside_only_for_its_binding_and_before_the_first_history(
    tmp_path: Path, media: Media
) -> None:
    bodies = {"video_1": READABLE + b"good"}
    receipt = _bound_videos(tmp_path, bodies)
    other = _bound_videos(tmp_path / "other", bodies)
    workspace, created = _videos_workspace(receipt, _seed_row("video_1", 1))
    handle = str(created["workspace_handle"])

    def set_aside(binding: AuthoringSourceBindingReceipt, source_id: str) -> bool:
        return workspace.refuse_reference_source(
            handle, binding, source_id, "reference_colour_unsupported"
        )

    assert set_aside(other, "video_1") is False
    assert set_aside(receipt, "video_9") is False
    assert workspace.dispatch(initialize(created)).status == 200
    assert set_aside(receipt, "video_1") is False
    assert _rows(_read(workspace, handle, "read-after")) == {"video_1": _ADMITTED}
    other.release()
    receipt.release()


def test_a_released_binding_sets_nothing_aside(tmp_path: Path, media: Media) -> None:
    receipt = _bound_videos(tmp_path, {"video_1": READABLE + b"good"})
    workspace, created = _videos_workspace(receipt, _seed_row("video_1", 1))
    handle = str(created["workspace_handle"])
    receipt.release()

    assert (
        workspace.refuse_reference_source(
            handle, receipt, "video_1", "reference_colour_unsupported"
        )
        is False
    )
    assert _rows(_read(workspace, handle, "read-after")) == {"video_1": _ADMITTED}


def test_refusal_is_logged_with_its_action_and_code_only(
    refused: tuple[Path, AuthoringSourceBindingReceipt, Media],
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    path, receipt, media = refused
    media.failure = "media_process_failed"
    workspace, projection = _video_workspace(receipt)
    monkeypatch.setattr(authoring_workspace, "dispatch_authoring_action", workspace.dispatch)

    with (
        caplog.at_level(logging.INFO, logger=authoring_workspace.__name__),
        pytest.raises(authoring_workspace.AuthoringWorkbenchError),
    ):
        authoring_workspace._dispatch_body(json.dumps(initialize(projection)).encode("utf-8"))

    lines = [r.getMessage() for r in caplog.records if r.name == authoring_workspace.__name__]
    assert lines == [
        "authoring action refused: action=initialize_timeline_history "
        "code=reference_conversion_required status=422"
    ]
    assert path.name not in caplog.text


def _bound_render_plan(receipt: AuthoringSourceBindingReceipt) -> Any:
    """A render plan over the real claim; only the public snapshot is a stand-in."""

    claim = _claim(receipt, "video_1")
    wire = _snapshot_wire()
    wire["assets"] = wire["assets"][:1]
    wire["assets"][0]["asset_id"] = "video_1"
    wire["tracks"] = wire["tracks"][:1]
    wire["clips"] = wire["clips"][:1]
    wire["clips"][0]["asset_id"] = "video_1"
    wire["public_fingerprint"] = public_snapshot_fingerprint(wire)
    snapshot = decode_public_snapshot(wire)
    history = render_source.PreparedAuthoringHistory(
        snapshot,
        receipt.generation,
        (replace(claim, asset=snapshot.assets[0]),),
        load_packaged_font_manifest(),
    )
    return render_source.prepare_bound_render_plan(history, snapshot, lambda: not receipt.released)


def test_render_job_reads_the_converted_copy_and_keeps_proving_the_original(
    refused: tuple[Path, AuthoringSourceBindingReceipt, Media],
) -> None:
    path, receipt, media = refused
    original = path.read_bytes()
    bound = _bound_render_plan(receipt)
    job = acquire_render_job_sources(bound, deadline=time.monotonic() + 30)
    try:
        assert job.read_source("video_1") == READABLE + original
        receipt.release()
        assert job.read_source("video_1") == READABLE + original

        metadata = path.stat()
        path.write_bytes(b"x" * metadata.st_size)
        os.utime(path, ns=(metadata.st_atime_ns, metadata.st_mtime_ns))
        with pytest.raises(RenderSourceLeaseError, match="source_replaced"):
            job.read_source("video_1")
    finally:
        job.release()
    assert media.copies() == []


def test_derivatives_read_the_converted_copy(
    refused: tuple[Path, AuthoringSourceBindingReceipt, Media],
) -> None:
    path, receipt, media = refused
    claim = _claim(receipt, "video_1")
    facts = claim._video_facts
    assert facts is not None
    derivative: Any = object.__new__(AuthoringDerivativeClaim)
    derivative._source = _source(receipt)
    derivative._media_adapter = media.adapter
    derivative._original = claim
    derivative._source_manifest = SimpleNamespace(source_fingerprint=claim.source_fingerprint)
    derivative._asset = SimpleNamespace(
        source_time_base=facts.source_time_base,
        source_frame_count=facts.frame_count,
        landmarks=facts.landmarks,
    )

    read, _facts = derivative._video_facts(time.monotonic() + 5, None)

    assert read != path and _sha(read.read_bytes()) == claim.source_fingerprint


_TIMING_STEP = ",setpts='if(eq(N,0),min(PTS,0),PTS)'"
_GENERATED_FILTER = (
    "colorspace=all=bt709,setparams=range=tv:color_primaries=bt709:color_trc=bt709:colorspace=bt709"
)


@pytest.mark.parametrize(
    ("unspecified", "standard_definition", "expected"),
    [
        (None, False, _GENERATED_FILTER),
        (None, True, _GENERATED_FILTER),
        (
            frozenset(_COLOUR),
            False,
            _GENERATED_FILTER.replace(
                "all=bt709",
                "all=bt709:iprimaries=bt709:itrc=bt709:ispace=bt709:irange=tv",
            ),
        ),
        (
            frozenset(_COLOUR),
            True,
            _GENERATED_FILTER.replace(
                "all=bt709",
                "all=bt709:iprimaries=bt709:itrc=bt709:ispace=smpte170m:irange=tv",
            ),
        ),
        (
            frozenset({"color_transfer"}),
            False,
            _GENERATED_FILTER.replace("all=bt709", "all=bt709:itrc=bt709"),
        ),
        (
            frozenset({"color_transfer", "color_range"}),
            True,
            _GENERATED_FILTER.replace("all=bt709", "all=bt709:itrc=bt709:irange=tv"),
        ),
    ],
    ids=[
        "generated-path-unchanged",
        "generated-sd-flag-changes-nothing",
        "untagged",
        "untagged-standard-definition",
        "one-field",
        "two-fields-standard-definition",
    ],
)
def test_converter_adds_input_defaults_only_for_unspecified_fields(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    unspecified: frozenset[str] | None,
    standard_definition: bool,
    expected: str,
) -> None:
    ffmpeg = (tmp_path / "ffmpeg.exe").resolve()
    ffprobe = (tmp_path / "ffprobe.exe").resolve()
    ffmpeg.write_bytes(b"synthetic ffmpeg")
    ffprobe.write_bytes(b"synthetic ffprobe")
    invocations: list[MediaProcessInvocation] = []

    def fake_run(
        _self: SubprocessMediaRunner,
        invocation: MediaProcessInvocation,
        cancellation: object = None,
    ) -> ProcessCapture:
        invocations.append(invocation)
        (lease,) = invocation.output_leases
        lease.path.write_bytes(b"normalized")
        return ProcessCapture(status=ProcessStatus.SUCCEEDED, exit_code=0)

    monkeypatch.setattr(media_module, "_pin_exact_executable", _accepted_pin)
    monkeypatch.setattr(media_module, "_pin_regular_media", semantic_media_pin)
    monkeypatch.setattr(SubprocessMediaRunner, "run", fake_run)
    adapter = QualifiedAVMediaAdapter(
        ffmpeg_path=ffmpeg,
        ffprobe_path=ffprobe,
        scratch_root=(tmp_path / "scratch").resolve(),
        clock_ms=lambda: 100,
    )
    source = (tmp_path / "source.mp4").resolve()
    source.write_bytes(b"private source mp4")
    output = create_output_lease(adapter._scratch_root, suffix=".mp4")
    extra: dict[str, Any] = ({} if unspecified is None else {"unspecified_colour": unspecified}) | {
        "standard_definition": standard_definition
    }
    try:
        adapter.normalize_generated_authoring_source(
            source_path=source, output=output, deadline=time.monotonic() + 30, **extra
        )
        with pytest.raises(AVMediaAdapterError, match="source_unavailable"):
            adapter.normalize_generated_authoring_source(
                source_path=source,
                output=output,
                deadline=time.monotonic() + 30,
                unspecified_colour=frozenset({"color_space,scale=2"}),
            )
    finally:
        output.release()

    (invocation,) = invocations
    assert invocation.argv[invocation.argv.index("-vf") + 1] == expected + _TIMING_STEP
    assert (
        invocation.argv[invocation.argv.index("-af") + 1]
        == "aresample=async=1:min_hard_comp=0.02:first_pts=0"
    )


def _vf_text(tmp_path: Path, monkeypatch: pytest.MonkeyPatch, **normalize_kwargs: Any) -> str:
    """The `-vf` text of one conversion, with the process runner replaced."""

    ffmpeg = (tmp_path / "ffmpeg.exe").resolve()
    ffprobe = (tmp_path / "ffprobe.exe").resolve()
    ffmpeg.write_bytes(b"synthetic ffmpeg")
    ffprobe.write_bytes(b"synthetic ffprobe")
    invocations: list[MediaProcessInvocation] = []

    def fake_run(
        _self: SubprocessMediaRunner,
        invocation: MediaProcessInvocation,
        cancellation: object = None,
    ) -> ProcessCapture:
        invocations.append(invocation)
        (lease,) = invocation.output_leases
        lease.path.write_bytes(b"normalized")
        return ProcessCapture(status=ProcessStatus.SUCCEEDED, exit_code=0)

    monkeypatch.setattr(media_module, "_pin_exact_executable", _accepted_pin)
    monkeypatch.setattr(media_module, "_pin_regular_media", semantic_media_pin)
    monkeypatch.setattr(SubprocessMediaRunner, "run", fake_run)
    adapter = QualifiedAVMediaAdapter(
        ffmpeg_path=ffmpeg,
        ffprobe_path=ffprobe,
        scratch_root=(tmp_path / "scratch").resolve(),
        clock_ms=lambda: 100,
    )
    source = (tmp_path / "source.mp4").resolve()
    source.write_bytes(b"private source mp4")
    output = create_output_lease(adapter._scratch_root, suffix=".mp4")
    try:
        adapter.normalize_generated_authoring_source(
            source_path=source, output=output, deadline=time.monotonic() + 30, **normalize_kwargs
        )
    finally:
        output.release()
    (invocation,) = invocations
    return invocation.argv[invocation.argv.index("-vf") + 1]


_DOWNSCALE_STEP = (
    "scale=w='min(2048,iw)':h='min(2048,ih)'"
    ":force_original_aspect_ratio=decrease:force_divisible_by=2"
)


@pytest.mark.parametrize(
    ("kwargs", "expected"),
    [
        ({}, _GENERATED_FILTER),
        ({"downscale": False, "square_pixels": False}, _GENERATED_FILTER),
        (
            {"downscale": True},
            _GENERATED_FILTER.replace(",setparams", f",{_DOWNSCALE_STEP},setsar=1,setparams"),
        ),
        (
            {"downscale": True, "square_pixels": True},
            _GENERATED_FILTER.replace(",setparams", f",{_DOWNSCALE_STEP},setsar=1,setparams"),
        ),
        (
            {"downscale": True, "square_pixels": False},
            _GENERATED_FILTER.replace(",setparams", f",{_DOWNSCALE_STEP},setparams"),
        ),
        (
            {
                "downscale": True,
                "unspecified_colour": frozenset(_COLOUR),
                "standard_definition": True,
            },
            _GENERATED_FILTER.replace(
                "all=bt709",
                "all=bt709:iprimaries=bt709:itrc=bt709:ispace=smpte170m:irange=tv",
            ).replace(",setparams", f",{_DOWNSCALE_STEP},setsar=1,setparams"),
        ),
    ],
    ids=[
        "within-bound-unchanged",
        "within-bound-ignores-the-pixel-flag",
        "over-bound-square-pixels",
        "over-bound-square-pixels-explicit",
        "over-bound-anamorphic-keeps-the-computed-sar",
        "over-bound-untagged-standard-definition-colour-first",
    ],
)
def test_the_downscale_step_sits_between_the_colour_filter_and_setparams(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, kwargs: dict[str, Any], expected: str
) -> None:
    assert _vf_text(tmp_path, monkeypatch, **kwargs) == expected + _TIMING_STEP


@pytest.mark.parametrize(
    ("width", "height", "expected"),
    [
        (2048, 1152, False),
        (2048, 2048, False),
        (1080, 1920, False),
        (1920, 1080, False),
        (2049, 1152, True),
        (2048, 2050, True),
        (3840, 2160, True),
        (2160, 3840, True),
        ("2049; drop", 100, False),
        (None, None, False),
    ],
)
def test_a_source_is_oversize_only_beyond_the_qualified_limits(
    width: object, height: object, expected: bool
) -> None:
    payload = json.dumps(
        {"streams": [{"codec_type": "video", "width": width, "height": height}]}
    ).encode("utf-8")

    assert media_module.oversize_source(payload) is expected


@pytest.mark.parametrize(
    ("ratio", "expected"),
    [
        (None, True),
        ("1:1", True),
        ("0:1", True),
        ("2:2", True),
        ("2:1", False),
        ("4:3", False),
        ("1:1,scale=1:1", False),
        ("", False),
        ("garbage", False),
    ],
)
def test_pixels_are_square_when_the_ratio_is_absent_unknown_or_equal(
    ratio: str | None, expected: bool
) -> None:
    video: dict[str, object] = {"codec_type": "video"}
    if ratio is not None:
        video["sample_aspect_ratio"] = ratio
    payload = json.dumps({"streams": [video]}).encode("utf-8")

    assert media_module.square_pixel_source(payload) is expected


@pytest.mark.parametrize(
    ("width", "height", "ratio", "expected"),
    [
        (320, 240, "1:1", (False, True)),
        (2048, 2048, "1:1", (False, True)),
        (3840, 2160, "1:1", (True, True)),
        (3840, 2160, None, (True, True)),
        (2560, 720, "2:1", (True, False)),
    ],
)
def test_the_conversion_is_told_when_to_downscale_and_how_to_treat_the_pixels(
    refused: tuple[Path, AuthoringSourceBindingReceipt, Media],
    width: int,
    height: int,
    ratio: str | None,
    expected: tuple[bool, bool],
) -> None:
    _path, receipt, media = refused
    wire = json.loads(_probe_wire())
    video = wire["streams"][0]
    video["width"], video["height"] = width, height
    for name in _COLOUR:
        del video[name]
    if ratio is None:
        video.pop("sample_aspect_ratio", None)
    else:
        video["sample_aspect_ratio"] = ratio
    media.wire = json.dumps(wire).encode("utf-8")

    _claim(receipt, "video_1")

    assert media.downscales == [expected]


@pytest.mark.parametrize(
    ("declared", "expected"),
    [
        ({}, frozenset(_COLOUR)),
        ({"color_space": "unknown", "color_range": "pc"}, frozenset(_COLOUR) - {"color_range"}),
        (dict.fromkeys(_COLOUR, "bt709"), frozenset()),
    ],
    ids=["absent", "unknown-and-full-range", "declared"],
)
def test_only_absent_or_unknown_colour_fields_are_unspecified(
    declared: dict[str, str], expected: frozenset[str]
) -> None:
    payload = json.dumps(
        {"streams": [{"codec_type": "audio"}, {"codec_type": "video", **declared}]}
    ).encode("utf-8")

    assert media_module.unspecified_colour_fields(payload) == expected


def test_the_two_readings_of_an_untagged_clip_name_the_same_fields() -> None:
    hd = [name for name, _option in media_module._UNSPECIFIED_COLOUR_INPUTS]
    sd = [name for name, _option in media_module._UNSPECIFIED_COLOUR_INPUTS_SD]

    assert hd == sd == ["color_primaries", "color_transfer", "color_space", "color_range"]


@pytest.mark.parametrize(
    ("height", "expected"),
    [(480, True), (576, True), (718, True), (719, True), (720, False), (1080, False), (0, False)],
)
def test_a_video_below_720_lines_is_standard_definition(height: int, expected: bool) -> None:
    payload = json.dumps(
        {"streams": [{"codec_type": "audio"}, {"codec_type": "video", "height": height}]}
    ).encode("utf-8")

    assert media_module.standard_definition_source(payload) is expected


@pytest.mark.parametrize(("height", "expected"), [(240, True), (576, True), (720, False)])
def test_the_conversion_is_told_whether_the_source_is_standard_definition(
    refused: tuple[Path, AuthoringSourceBindingReceipt, Media], height: int, expected: bool
) -> None:
    _path, receipt, media = refused
    wire = json.loads(_probe_wire())
    wire["streams"][0]["height"] = height
    for name in _COLOUR:
        del wire["streams"][0][name]
    media.wire = json.dumps(wire).encode("utf-8")

    _claim(receipt, "video_1")

    assert media.standard_definition == [expected]


def _project_service(
    workspace: authoring_workspace.AuthoringWorkspaceRegistry,
) -> ProjectDocumentService:
    return ProjectDocumentService(
        ProductionWorkspaceRegistry(seed_claim=Mock()), workspace, retained=Mock()
    )


def test_saved_project_with_a_converted_reference_reopens_and_asks_for_relink(
    refused: tuple[Path, AuthoringSourceBindingReceipt, Media],
) -> None:
    path, receipt, media = refused
    original = path.read_bytes()
    workspace, projection = _video_workspace(receipt)
    # The initialize request never converts: it asks for the job, which attaches the copy.
    with pytest.raises(authoring_workspace.AuthoringWorkbenchError, match="conversion_required"):
        workspace.dispatch(initialize(projection))
    _claim(receipt, "video_1")
    assert workspace.dispatch(initialize(projection)).status == 200
    service = _project_service(workspace)
    handle = projection["workspace_handle"]
    owner = service._owner(None, None, None, None, handle, workspace._entries[handle])

    exported = service.snapshot_document(owner, document_wire()["planning"], "Converted")
    saved = exported["document"]

    converted = READABLE + original
    assert saved["media"] == [
        {
            "asset_id": "video_1",
            "content_fingerprint": _sha(converted),
            "byte_length": len(converted),
            "retained_id": None,
        }
    ]
    receipt.release()
    opened = _project_service(authoring_workspace.AuthoringWorkspaceRegistry()).open_document(saved)
    assert opened["missing_media"] == ["video_1"]
    assert len(media.conversions) == 1


# The tests below use the qualified FFmpeg build. They encode their own sources; a skip does not
# qualify the change.


@pytest.fixture
def real_media(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> tuple[Path, Path, QualifiedAVMediaAdapter]:
    ffmpeg = os.environ.get("H3_CONTEXT_AUTHORIZED_FFMPEG_PATH")
    ffprobe = os.environ.get("H3_CONTEXT_AUTHORIZED_FFPROBE_PATH")
    if not ffmpeg or not ffprobe:
        pytest.skip("the qualified FFmpeg build is not configured")
    adapter = QualifiedAVMediaAdapter(
        ffmpeg_path=Path(ffmpeg),
        ffprobe_path=Path(ffprobe),
        scratch_root=(tmp_path / "scratch").resolve(),
        clock_ms=lambda: int(time.time() * 1000),
    )
    monkeypatch.setattr(media_preview, "current_authoring_media_preview_adapter", lambda: adapter)
    return Path(ffmpeg), Path(ffprobe), adapter


def _encode(ffmpeg: Path, target: Path, *, tagged: bool, b_frames: int) -> bytes:
    colour = "bt709" if tagged else "unknown"
    limited = "tv" if tagged else "unspecified"
    subprocess.run(
        [
            str(ffmpeg),
            "-v",
            "error",
            "-nostdin",
            "-f",
            "lavfi",
            "-i",
            "testsrc2=size=320x240:rate=24:duration=1",
            "-f",
            "lavfi",
            "-i",
            "sine=frequency=440:sample_rate=48000:duration=1",
            "-vf",
            f"setparams=range={limited}:color_primaries={colour}"
            f":color_trc={colour}:colorspace={colour}",
            "-pix_fmt",
            "yuv420p",
            "-c:v",
            "libx264",
            "-bf",
            str(b_frames),
            "-x264-params",
            "b-adapt=0",
            "-c:a",
            "aac",
            "-ac",
            "2",
            str(target),
        ],
        check=True,
        timeout=60,
    )
    return target.read_bytes()


def _real_bound(
    tmp_path: Path, ffmpeg: Path, *, tagged: bool, b_frames: int
) -> tuple[Path, AuthoringSourceBindingReceipt]:
    body = _encode(ffmpeg, tmp_path / "encoded.mp4", tagged=tagged, b_frames=b_frames)
    return _bound(tmp_path, body)


@pytest.mark.parametrize(
    ("tagged", "b_frames", "converted"),
    [(True, 2, True), (False, 0, True), (False, 2, True), (True, 0, False)],
    ids=["tagged-b-frames", "untagged", "untagged-b-frames", "tagged-no-b-frames"],
)
def test_real_reference_video_is_claimed_and_read(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    real_media: tuple[Path, Path, QualifiedAVMediaAdapter],
    tagged: bool,
    b_frames: int,
    converted: bool,
) -> None:
    ffmpeg, ffprobe, adapter = real_media
    path, receipt = _real_bound(tmp_path, ffmpeg, tagged=tagged, b_frames=b_frames)
    original = path.read_bytes()
    # The fixture is only meaningful if the parser really refuses (or accepts) the file as written.
    if converted:
        with pytest.raises(AuthoringVideoFactsError):
            probe_authoring_video_facts(path, adapter, time.monotonic() + 30)
    else:
        probe_authoring_video_facts(path, adapter, time.monotonic() + 30)

    claim = _claim(receipt, "video_1")
    bound = _bound_render_plan(receipt)
    source = _source(receipt)
    read, facts = source.media_path, claim._video_facts

    assert facts is not None
    assert (read != path) is converted
    assert path.read_bytes() == original
    # Preview, waveform and render must all read bytes that hash to the claim's fingerprint.
    assert _sha(read.read_bytes()) == claim.source_fingerprint

    previewed: list[Path] = []
    preview = QualifiedAVMediaAdapter.execute_authoring_preview

    def recorded(this: QualifiedAVMediaAdapter, **kwargs: Any) -> Any:
        previewed.append(kwargs["source_path"])
        return preview(this, **kwargs)

    monkeypatch.setattr(QualifiedAVMediaAdapter, "execute_authoring_preview", recorded)
    execute_transferred_authoring_preview(
        source,
        adapter,
        source_start_frame=0,
        frames=2,
        source_fps=24,
        deadline=time.monotonic() + 30,
    )
    assert previewed == [read]
    # The generator hashes what it stages and refuses any other fingerprint.
    AuthoringDerivativeGenerator(
        ffmpeg_path=ffmpeg,
        ffprobe_path=ffprobe,
        scratch_root=(tmp_path / "derivatives").resolve(),
    ).generate_video_audio_peaks(
        read,
        facts,
        expected_source_fingerprint=claim.source_fingerprint,
        deadline=time.monotonic() + 30,
    )
    job = acquire_render_job_sources(bound, deadline=time.monotonic() + 60)
    try:
        assert _sha(job.read_source("video_1")) == claim.source_fingerprint
    finally:
        job.release()
    receipt.release()
    assert read.exists() is not converted


def test_real_conversion_is_deterministic(
    tmp_path: Path, real_media: tuple[Path, Path, QualifiedAVMediaAdapter]
) -> None:
    ffmpeg, _ffprobe, _adapter = real_media
    body = _encode(ffmpeg, tmp_path / "encoded.mp4", tagged=False, b_frames=2)
    fingerprints = []
    for _attempt in range(2):
        _path, receipt = _bound(tmp_path, body)
        fingerprints.append(_claim(receipt, "video_1").source_fingerprint)
        receipt.release()

    assert fingerprints[0] == fingerprints[1] != _sha(body)


def _encode_shape(
    ffmpeg: Path, target: Path, video: tuple[str, ...], audio: tuple[str, ...]
) -> bytes:
    """One second of tagged colour bars and a tone, in the container the file name asks for."""

    subprocess.run(
        [
            str(ffmpeg),
            "-v",
            "error",
            "-nostdin",
            "-f",
            "lavfi",
            "-i",
            "testsrc2=size=320x240:rate=24:duration=1",
            "-f",
            "lavfi",
            "-i",
            "sine=frequency=440:sample_rate=48000:duration=1",
            "-vf",
            "setparams=range=tv:color_primaries=bt709:color_trc=bt709:colorspace=bt709",
            "-pix_fmt",
            "yuv420p",
            *video,
            *audio,
            str(target),
        ],
        check=True,
        timeout=120,
    )
    return target.read_bytes()


# Stage D (D1): the representative shapes of the three closed input lists, each read from its own
# container by the pinned binary and converted to the qualified profile. A shape that fails here
# leaves the lists; it is never worked around.
_ADMITTED_SHAPES = [
    ("webm", ("-c:v", "libvpx-vp9", "-b:v", "1M"), ("-c:a", "libopus")),
    ("mkv", ("-c:v", "libx264"), ("-c:a", "aac")),
    ("mkv", ("-c:v", "libx264"), ("-c:a", "libopus")),
    ("mkv", ("-c:v", "libvpx-vp9", "-b:v", "1M"), ("-c:a", "aac")),
]
# The pinned build decodes these too (fact 1), yet they stay off the lists until a colour ruling.
_REFUSED_SHAPES = [
    ("mkv", ("-c:v", "libx265", "-x265-params", "log-level=error"), ("-c:a", "aac")),
    ("webm", ("-c:v", "libsvtav1"), ("-c:a", "libopus")),
]


@pytest.mark.parametrize(
    ("suffix", "video", "audio"),
    _ADMITTED_SHAPES,
    ids=["webm-vp9-opus", "mkv-h264-aac", "mkv-h264-opus", "mkv-vp9-aac"],
)
def test_real_reference_video_of_an_admitted_input_shape_is_converted(
    tmp_path: Path,
    real_media: tuple[Path, Path, QualifiedAVMediaAdapter],
    suffix: str,
    video: tuple[str, ...],
    audio: tuple[str, ...],
) -> None:
    ffmpeg, _ffprobe, _adapter = real_media
    body = _encode_shape(ffmpeg, tmp_path / f"encoded.{suffix}", video, audio)
    path, receipt = _bound(tmp_path, body, name=f"clip.{suffix}")

    claim = _claim(receipt, "video_1")
    source = _source(receipt)

    assert claim._video_facts is not None
    assert source.media_path != path
    assert path.read_bytes() == body
    assert _sha(source.media_path.read_bytes()) == claim.source_fingerprint
    receipt.release()


@pytest.mark.parametrize(
    ("suffix", "video", "audio"), _REFUSED_SHAPES, ids=["mkv-hevc-aac", "webm-av1-opus"]
)
def test_real_reference_video_of_a_refused_codec_is_a_codec_refusal(
    tmp_path: Path,
    real_media: tuple[Path, Path, QualifiedAVMediaAdapter],
    suffix: str,
    video: tuple[str, ...],
    audio: tuple[str, ...],
) -> None:
    ffmpeg, _ffprobe, _adapter = real_media
    try:
        body = _encode_shape(ffmpeg, tmp_path / f"encoded.{suffix}", video, audio)
    except subprocess.CalledProcessError:
        pytest.skip("the pinned build cannot encode this fixture")
    _path, receipt = _bound(tmp_path, body, name=f"clip.{suffix}")

    with pytest.raises(AuthoringSourceBindingError) as refusal:
        _claim(receipt, "video_1")

    assert refusal.value.code == "reference_codec_unsupported"
    receipt.release()


def test_a_real_text_file_named_like_a_video_is_a_container_refusal(
    tmp_path: Path, real_media: tuple[Path, Path, QualifiedAVMediaAdapter]
) -> None:
    _path, receipt = _bound(tmp_path, b"this is not a media file at all", name="clip.mkv")

    with pytest.raises(AuthoringSourceBindingError) as refusal:
        _claim(receipt, "video_1")

    assert refusal.value.code == "reference_container_unsupported"
    receipt.release()


def _first_frame_rgb(ffmpeg: Path, source: Path, matrix: str) -> bytes:
    """The first frame as RGB, read with an explicit input matrix (what a browser applies)."""

    done = subprocess.run(
        [
            str(ffmpeg),
            "-v",
            "error",
            "-nostdin",
            "-i",
            str(source),
            "-vf",
            f"scale=in_color_matrix={matrix}:in_range=tv,format=rgb24",
            "-frames:v",
            "1",
            "-f",
            "rawvideo",
            "-",
        ],
        check=True,
        capture_output=True,
        timeout=60,
    )
    return done.stdout


@pytest.mark.parametrize(
    ("size", "matrix"),
    [("720x576", "bt601"), ("960x540", "bt601"), ("1276x718", "bt601"), ("1280x720", "bt709")],
    ids=["sd576", "sd540", "sd718", "hd720"],
)
def test_real_untagged_clip_keeps_the_colours_a_browser_shows(
    tmp_path: Path,
    real_media: tuple[Path, Path, QualifiedAVMediaAdapter],
    size: str,
    matrix: str,
) -> None:
    """Fact 4: a browser reads an untagged clip below 720 lines as BT.601; the copy matches it."""

    ffmpeg, _ffprobe, _adapter = real_media
    target = tmp_path / "encoded.mp4"
    subprocess.run(
        [
            str(ffmpeg),
            "-v",
            "error",
            "-nostdin",
            "-f",
            "lavfi",
            "-i",
            f"smptebars=size={size}:rate=24:duration=1",
            "-vf",
            "setparams=range=tv:color_primaries=unknown:color_trc=unknown:colorspace=unknown",
            "-pix_fmt",
            "yuv420p",
            "-c:v",
            "libx264",
            "-bf",
            "0",
            "-an",
            str(target),
        ],
        check=True,
        timeout=60,
    )
    _path, receipt = _bound(tmp_path, target.read_bytes())

    _claim(receipt, "video_1")
    converted = _source(receipt).media_path

    copy = _first_frame_rgb(ffmpeg, converted, "bt709")

    def distance(read_as: str) -> float:
        shown = _first_frame_rgb(ffmpeg, target, read_as)
        assert len(shown) == len(copy)
        return sum(abs(a - b) for a, b in zip(shown, copy, strict=True)) / len(copy)

    other = "bt709" if matrix == "bt601" else "bt601"
    # The copy is a lossy re-encode, so equal is not zero; the wrong matrix is several times worse.
    assert distance(matrix) < 1.5
    assert distance(matrix) * 3 < distance(other)
    receipt.release()


def _encode_size(ffmpeg: Path, target: Path, size: str, sar: str | None = None) -> bytes:
    """One second of untagged colour bars of one size, with an optional sample aspect ratio.

    The sides stay even: libx264 refuses an odd side in 4:2:0, and the converter's colour filter
    (ffmpeg `colorspace`) refuses an odd-width 4:2:0 frame even when another codec can carry one.
    """

    flags = "setparams=range=tv:color_primaries=unknown:color_trc=unknown:colorspace=unknown"
    subprocess.run(
        [
            str(ffmpeg),
            "-v",
            "error",
            "-nostdin",
            "-f",
            "lavfi",
            "-i",
            f"smptebars=size={size}:rate=24:duration=1",
            "-vf",
            flags if sar is None else f"{flags},setsar={sar}",
            "-pix_fmt",
            "yuv420p",
            "-c:v",
            "libx264",
            "-preset",
            "ultrafast",
            "-bf",
            "0",
            "-an",
            str(target),
        ],
        check=True,
        timeout=120,
    )
    return target.read_bytes()


def _copy_facts(
    tmp_path: Path, ffmpeg: Path, size: str, sar: str | None = None, name: str = "clip.mp4"
) -> Any:
    body = _encode_size(ffmpeg, tmp_path / "encoded.mp4", size, sar)
    # The bound source cap of the harness is 1 MiB; flat colour bars stay far below it.
    _path, receipt = _bound(tmp_path, body, name=name)
    try:
        claim = _claim(receipt, "video_1")
        return claim._video_facts
    finally:
        receipt.release()


def _fits_the_rule(source: tuple[int, int], copy: tuple[int, int]) -> None:
    """Both sides at most 2048 and even, the longer side 2048, the shape within one even step."""

    (sw, sh), (cw, ch) = source, copy
    assert max(cw, ch) <= 2048 and cw % 2 == 0 and ch % 2 == 0
    assert max(cw, ch) == 2048
    long_src, short_src = max(sw, sh), min(sw, sh)
    expected_short = 2048 * short_src / long_src
    assert abs(min(cw, ch) - expected_short) <= 2
    assert (cw >= ch) == (sw >= sh) or cw == ch


@pytest.mark.parametrize(
    ("size", "exact"),
    [
        ("3840x2160", (2048, 1152)),
        ("2560x1440", (2048, 1152)),
        ("2160x3840", (1152, 2048)),
        ("2050x1024", None),
    ],
    ids=["uhd", "1440p", "portrait-uhd", "two-pixels-over"],
)
def test_real_source_over_the_qualified_size_is_converted_to_fit(
    tmp_path: Path,
    real_media: tuple[Path, Path, QualifiedAVMediaAdapter],
    size: str,
    exact: tuple[int, int] | None,
) -> None:
    """D14: a source wider or taller than 2048 gets a copy that fits, instead of a refusal."""

    ffmpeg, _ffprobe, _adapter = real_media
    facts = _copy_facts(tmp_path, ffmpeg, size)

    width, height = (int(part) for part in size.split("x"))
    _fits_the_rule((width, height), (facts.width, facts.height))
    if exact is not None:
        assert (facts.width, facts.height) == exact
    print(f"D14 measured {size} -> {facts.width}x{facts.height}")


@pytest.mark.parametrize(
    "size", ["2048x1152", "2048x2048", "1080x1920", "1920x1080"], ids=lambda value: value
)
def test_real_source_within_the_qualified_size_keeps_its_size(
    tmp_path: Path, real_media: tuple[Path, Path, QualifiedAVMediaAdapter], size: str
) -> None:
    ffmpeg, _ffprobe, _adapter = real_media
    facts = _copy_facts(tmp_path, ffmpeg, size)

    assert f"{facts.width}x{facts.height}" == size


def test_real_square_pixel_source_over_the_size_gets_square_pixels(
    tmp_path: Path, real_media: tuple[Path, Path, QualifiedAVMediaAdapter]
) -> None:
    ffmpeg, _ffprobe, _adapter = real_media
    facts = _copy_facts(tmp_path, ffmpeg, "2050x1024")

    ratio = facts.pixel_aspect_ratio
    assert ratio is None or (ratio.num, ratio.den) == (1, 1)
    print(f"D14 measured 2050x1024 sar -> {ratio}")


def test_real_anamorphic_source_over_the_size_keeps_its_display_aspect(
    tmp_path: Path, real_media: tuple[Path, Path, QualifiedAVMediaAdapter]
) -> None:
    ffmpeg, _ffprobe, _adapter = real_media
    facts = _copy_facts(tmp_path, ffmpeg, "2560x720", sar="2/1")

    ratio = facts.pixel_aspect_ratio
    assert ratio is not None
    assert (facts.width, facts.height) == (2048, 576)
    source_display = 2560 * 2 / 720
    copy_display = facts.width * ratio.num / ratio.den / facts.height
    assert abs(copy_display - source_display) / source_display < 0.02
    print(f"D14 measured 2560x720 sar 2:1 -> {facts.width}x{facts.height} sar {ratio}")


def _encode_timing(ffmpeg: Path, target: Path, case: str) -> bytes:
    """Two seconds of bars and a tone, with one timing property; untagged, so the copy is needed."""

    video = ["-f", "lavfi", "-i", "testsrc2=size=320x240:rate=30:duration=2"]
    audio = ["-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=2"]
    encode = ["-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p"]
    sound = ["-c:a", "aac"]
    if case == "no-audio":
        audio, sound = [], []
    if case == "sound-late":
        audio = ["-itsoffset", "0.08", *audio]
    if case == "picture-late":
        video = ["-itsoffset", "0.08", *video]
    if case == "sound-gap":
        sound = ["-af", "aselect='not(between(t,0.7,1.0))'", *sound]
    if case == "picture-3s-late":
        video = ["-itsoffset", "3", *video]
        audio = ["-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=5"]
    plain = (
        target.with_name(f"plain-{target.name}")
        if case in ("one-stamp-late", "before-zero")
        else target
    )
    subprocess.run(
        [str(ffmpeg), "-v", "error", "-nostdin", *video, *audio, *encode, *sound, str(plain)],
        check=True,
        timeout=120,
    )
    if case == "one-stamp-late":
        # One packet stamped 10 ms late, evened out by the next: what a recorder's clock does.
        shift = "if(eq(N,4),{0}+488,{0})"
        setts = f"setts=pts='{shift.format('PTS')}':dts='{shift.format('DTS')}'"
        subprocess.run(
            [
                str(ffmpeg),
                "-v",
                "error",
                "-nostdin",
                "-i",
                str(plain),
                "-c",
                "copy",
                "-bsf:a",
                setts,
                str(target),
            ],
            check=True,
            timeout=120,
        )
    if case == "before-zero":
        # A copied stream whose first half second is stamped before 0, pictures and sound alike.
        subprocess.run(
            [
                str(ffmpeg),
                "-v",
                "error",
                "-nostdin",
                "-itsoffset",
                "-0.5",
                "-i",
                str(plain),
                "-c",
                "copy",
                "-avoid_negative_ts",
                "disabled",
                str(target),
            ],
            check=True,
            timeout=120,
        )
    return target.read_bytes()


def _stamps(ffprobe: Path, path: Path, stream: str) -> list[float]:
    answer = subprocess.run(
        [
            str(ffprobe),
            "-v",
            "error",
            "-select_streams",
            stream,
            "-show_entries",
            "frame=pts_time",
            "-of",
            "csv=p=0",
            str(path),
        ],
        check=True,
        capture_output=True,
        timeout=60,
    )
    return [float(row.split(",")[0]) for row in answer.stdout.decode().split() if row.strip(",")]


@pytest.mark.parametrize(
    "case",
    [
        "regular",
        "one-stamp-late",
        "sound-gap",
        "sound-late",
        "picture-late",
        "picture-3s-late",
        "before-zero",
        "no-audio",
    ],
)
def test_real_recording_timing_is_converted_and_kept_in_step(
    tmp_path: Path,
    real_media: tuple[Path, Path, QualifiedAVMediaAdapter],
    case: str,
) -> None:
    ffmpeg, ffprobe, _adapter = real_media
    body = _encode_timing(ffmpeg, tmp_path / "encoded.mp4", case)
    path, receipt = _bound(tmp_path, body, name="clip.mp4")

    claim = _claim(receipt, "video_1")
    source = _source(receipt)

    assert claim._video_facts is not None
    assert source.media_path != path
    pictures = _stamps(ffprobe, source.media_path, "v:0")
    assert pictures[0] == 0.0
    # Every later picture keeps its own time, so it stays with its sound.
    assert pictures == sorted(set(pictures))
    offset = {"picture-late": 0.08, "picture-3s-late": 3.0}.get(case, 0.0)
    if case != "before-zero":
        assert pictures[-1] == pytest.approx(59 / 30 + offset, abs=0.02)
    if case not in ("no-audio", "before-zero", "picture-3s-late"):
        sound = _stamps(ffprobe, source.media_path, "a:0")
        assert sound[0] == 0.0
        # A gap or a late start becomes silence: the sound is not pulled earlier.
        assert sound[-1] == pytest.approx(2.0 + (0.08 if case == "sound-late" else 0.0), abs=0.05)
    receipt.release()


def test_real_recording_over_the_length_limit_after_its_late_start_stays_refused(
    tmp_path: Path,
    real_media: tuple[Path, Path, QualifiedAVMediaAdapter],
) -> None:
    ffmpeg, _ffprobe, _adapter = real_media
    target = tmp_path / "long.mp4"
    subprocess.run(
        [
            str(ffmpeg),
            "-v",
            "error",
            "-nostdin",
            "-itsoffset",
            "2",
            "-f",
            "lavfi",
            "-i",
            "testsrc2=size=160x120:rate=30:duration=29",
            "-f",
            "lavfi",
            "-i",
            "sine=frequency=440:sample_rate=48000:duration=31",
            "-c:v",
            "libx264",
            "-preset",
            "ultrafast",
            "-pix_fmt",
            "yuv420p",
            "-c:a",
            "aac",
            str(target),
        ],
        check=True,
        timeout=120,
    )
    _path, receipt = _bound(tmp_path, target.read_bytes(), name="clip.mp4")

    with pytest.raises(AuthoringSourceBindingError):
        _claim(receipt, "video_1")
    receipt.release()


def _decoded(ffmpeg: Path, path: Path, stream: str) -> list[str]:
    """One stream's decoded pictures or samples, each with its time, as FFmpeg's frame hashes."""

    codec = ["-c:a", "pcm_f32le"] if stream == "a" else []
    answer = subprocess.run(
        [
            str(ffmpeg),
            "-v",
            "error",
            "-nostdin",
            "-i",
            str(path),
            "-map",
            f"0:{stream}",
            *codec,
            "-f",
            "framemd5",
            "-",
        ],
        check=True,
        capture_output=True,
        timeout=120,
    )
    rows = answer.stdout.decode().splitlines()
    return [row for row in rows if row.startswith("#tb") or not row.startswith("#")]


def test_real_recording_regular_timing_gives_the_same_bytes_as_without_the_timing_options(
    tmp_path: Path,
    real_media: tuple[Path, Path, QualifiedAVMediaAdapter],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Regular input is not resampled or shifted, so earlier conversions of it still stand."""

    ffmpeg, _ffprobe, _adapter = real_media
    body = _encode_timing(ffmpeg, tmp_path / "encoded.mp4", "regular")

    def converted(name: str) -> bytes:
        folder = tmp_path / name
        folder.mkdir()
        _path, receipt = _bound(folder, body, name="clip.mp4")
        _claim(receipt, "video_1")
        data: bytes = _source(receipt).media_path.read_bytes()
        receipt.release()
        return data

    with_options = converted("with")
    run = QualifiedAVMediaAdapter._run_ffmpeg
    stripped = []

    def run_without(self: Any, invocation: Any, cancellation: Any) -> None:
        argv = list(invocation.argv)
        if "aresample=async=1:min_hard_comp=0.02:first_pts=0" in argv:
            at = argv.index("-af")
            del argv[at : at + 2]
            at = argv.index("-vf") + 1
            assert argv[at].endswith(_TIMING_STEP)
            argv[at] = argv[at].removesuffix(_TIMING_STEP)
            invocation = replace(invocation, argv=tuple(argv))
            stripped.append(True)
        run(self, invocation, cancellation)

    monkeypatch.setattr(QualifiedAVMediaAdapter, "_run_ffmpeg", run_without)
    without_options = converted("without")

    # Nothing to strip, or a copy reused from the first pass, would make the comparison empty.
    assert stripped == [True]
    if without_options == with_options:
        return

    # A build may write other bytes: it passes only with equal pictures, samples and times.
    first, second = tmp_path / "first.mp4", tmp_path / "second.mp4"
    first.write_bytes(with_options)
    second.write_bytes(without_options)
    same = {
        stream: _decoded(ffmpeg, first, stream) == _decoded(ffmpeg, second, stream)
        for stream in ("v", "a")
    }
    digests = [hashlib.sha256(data).hexdigest()[:16] for data in (with_options, without_options)]
    message = (
        f"regular input, bytes differ: {len(with_options)} against {len(without_options)}, "
        f"sha256 {digests[0]} against {digests[1]}; "
        f"pictures and times equal: {same['v']}; samples and times equal: {same['a']}"
    )
    assert all(same.values()), message
    warnings.warn(message, stacklevel=1)


def test_real_recording_short_sound_gap_is_filled_where_it_was(
    tmp_path: Path,
    real_media: tuple[Path, Path, QualifiedAVMediaAdapter],
) -> None:
    """A gap under a tenth of a second is filled, not closed: closing it runs the sound ahead."""

    ffmpeg, _ffprobe, _adapter = real_media
    command = [str(ffmpeg), "-v", "error", "-nostdin"]
    plain, target = tmp_path / "plain-gap.mp4", tmp_path / "gap.mp4"
    subprocess.run(
        [
            *command,
            *("-f", "lavfi", "-i", "testsrc2=size=320x240:rate=30:duration=2"),
            *("-f", "lavfi", "-i", "aevalsrc='if(between(t,1.5,1.5005),0.9,0)':s=48000:d=2"),
            *("-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "aac"),
            str(plain),
        ],
        check=True,
        timeout=120,
    )
    # Every sound packet from 1 s on is stamped 60 ms later, as when a recorder drops some.
    setts = "setts=pts='PTS+2880*gte(PTS,48000)':dts='DTS+2880*gte(DTS,48000)'"
    subprocess.run(
        [*command, "-i", str(plain), "-c", "copy", "-bsf:a", setts, str(target)],
        check=True,
        timeout=120,
    )
    _path, receipt = _bound(tmp_path, target.read_bytes(), name="clip.mp4")
    _claim(receipt, "video_1")
    source = _source(receipt)

    def click(path: Path) -> float:
        """Where the one click lies in the decoded sound, in seconds."""

        answer = subprocess.run(
            [*command, "-i", str(path), "-map", "0:a:0", "-ac", "1", "-f", "f32le", "-"],
            check=True,
            capture_output=True,
            timeout=120,
        )
        samples = memoryview(answer.stdout).cast("f")
        return max(range(len(samples)), key=lambda index: abs(samples[index])) / 48_000

    assert click(source.media_path) == pytest.approx(click(plain) + 0.06, abs=0.005)
    receipt.release()
