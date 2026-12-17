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
from test_m25_authoring_video_facts import _probe_wire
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
        self.failure: str | None = None
        self.hold: threading.Event | None = None
        self.entered = threading.Event()
        self.delay = 0.0
        self.adapter = object.__new__(QualifiedAVMediaAdapter)
        self.adapter._scratch_root = scratch

    def probe(
        self, *, source_path: Path, deadline: float, cancellation: object | None = None
    ) -> AuthoringVideoProbePayload:
        if time.monotonic() >= deadline:
            raise AVMediaAdapterError("preview_deadline")
        body = source_path.read_bytes()
        wire = _refused_wire(self.missing) if body.startswith(REFUSED) else _probe_wire()
        return AuthoringVideoProbePayload(wire, _sha(body), len(body))

    def normalize(
        self,
        *,
        source_path: Path,
        output: Any,
        deadline: float,
        cancellation: object | None = None,
        unspecified_colour: frozenset[str] = frozenset(),
    ) -> None:
        body = source_path.read_bytes()
        self.conversions.append((body, unspecified_colour))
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

    claim = render_source.claim_render_source(receipt, "video_1")

    assert media.conversions == [(original, expected)]
    assert claim.source_fingerprint == _sha(READABLE + original)
    source = _source(receipt)
    assert source.media_path != path
    assert source.media_path.read_bytes() == READABLE + original
    assert media.copies() == [source.media_path]
    assert path.read_bytes() == original
    claim.verify_currentness(time.monotonic() + 5)


def test_accepted_video_is_not_converted(tmp_path: Path, media: Media) -> None:
    path, receipt = _bound(tmp_path, READABLE + b"original")

    render_source.claim_render_source(receipt, "video_1")

    assert media.conversions == []
    assert _source(receipt).media_path == path
    receipt.release()


def test_refused_non_mp4_stays_refused(tmp_path: Path, media: Media) -> None:
    _path, receipt = _bound(tmp_path, REFUSED + b"original", name="clip.mov")

    with pytest.raises(AuthoringSourceBindingError) as refusal:
        render_source.claim_render_source(receipt, "video_1")

    assert refusal.value.code == "video_facts_unavailable"
    assert media.conversions == []
    receipt.release()


def test_failed_conversion_keeps_the_refusal_and_leaves_no_copy(
    refused: tuple[Path, AuthoringSourceBindingReceipt, Media],
    caplog: pytest.LogCaptureFixture,
) -> None:
    path, receipt, media = refused
    media.failure = "media_process_failed"

    with caplog.at_level(logging.WARNING), pytest.raises(AuthoringSourceBindingError) as refusal:
        render_source.claim_render_source(receipt, "video_1")

    assert refusal.value.code == "video_facts_unavailable"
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
        render_source.claim_render_source(receipt, "video_1")

    assert refusal.value.code == "adapter_unavailable"
    assert media.copies() == []


def test_spent_budget_is_source_timeout_with_nothing_attached(
    refused: tuple[Path, AuthoringSourceBindingReceipt, Media],
) -> None:
    path, receipt, media = refused
    media.delay, media.failure = 0.6, "process_timeout"

    with pytest.raises(AuthoringSourceBindingError) as refusal:
        render_source.claim_render_source(receipt, "video_1", deadline=time.monotonic() + 0.5)

    assert refusal.value.code == "source_timeout"
    assert media.copies() == []
    assert _source(receipt).media_path == path


def test_one_conversion_serves_later_claims(
    refused: tuple[Path, AuthoringSourceBindingReceipt, Media],
) -> None:
    _path, receipt, media = refused

    first = render_source.claim_render_source(receipt, "video_1")
    second = render_source.claim_render_source(receipt, "video_1")

    assert len(media.conversions) == 1
    assert first.source_fingerprint == second.source_fingerprint
    assert first.source_facts_fingerprint == second.source_facts_fingerprint


def test_release_and_the_render_duplicate_share_the_copy(
    refused: tuple[Path, AuthoringSourceBindingReceipt, Media],
) -> None:
    _path, receipt, media = refused
    render_source.claim_render_source(receipt, "video_1")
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
    render_source.claim_render_source(receipt, "video_1")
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
    render_source.claim_render_source(receipt, "video_1")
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
    claim = render_source.claim_render_source(receipt, "video_1")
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
    render_source.claim_render_source(receipt, "video_1")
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


def test_projection_is_answered_while_a_conversion_runs(
    refused: tuple[Path, AuthoringSourceBindingReceipt, Media],
) -> None:
    _path, receipt, media = refused
    workspace, projection = _video_workspace(receipt)
    media.hold = threading.Event()
    answers: list[int] = []
    worker = threading.Thread(
        target=lambda: answers.append(workspace.dispatch(initialize(projection)).status)
    )
    worker.start()
    try:
        assert media.entered.wait(5)
        read = workspace.dispatch(
            action("read", "read_projection", workspace_handle=projection["workspace_handle"])
        )
        assert read.status == 200
        assert answers == []
    finally:
        media.hold.set()
        worker.join(10)

    assert answers == [200]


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
        "code=video_facts_unavailable status=422"
    ]
    assert path.name not in caplog.text


def _bound_render_plan(receipt: AuthoringSourceBindingReceipt) -> Any:
    """A render plan over the real claim; only the public snapshot is a stand-in."""

    claim = render_source.claim_render_source(receipt, "video_1")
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
    claim = render_source.claim_render_source(receipt, "video_1")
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


_GENERATED_FILTER = (
    "colorspace=all=bt709,setparams=range=tv:color_primaries=bt709:color_trc=bt709:colorspace=bt709"
)


@pytest.mark.parametrize(
    ("unspecified", "expected"),
    [
        (None, _GENERATED_FILTER),
        (
            frozenset(_COLOUR),
            _GENERATED_FILTER.replace(
                "all=bt709",
                "all=bt709:iprimaries=bt709:itrc=bt709:ispace=bt709:irange=tv",
            ),
        ),
        (
            frozenset({"color_transfer"}),
            _GENERATED_FILTER.replace("all=bt709", "all=bt709:itrc=bt709"),
        ),
    ],
    ids=["generated-path-unchanged", "untagged", "one-field"],
)
def test_converter_adds_input_defaults_only_for_unspecified_fields(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    unspecified: frozenset[str] | None,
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
    extra: dict[str, Any] = {} if unspecified is None else {"unspecified_colour": unspecified}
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
    assert invocation.argv[invocation.argv.index("-vf") + 1] == expected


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

    claim = render_source.claim_render_source(receipt, "video_1")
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
        fingerprints.append(
            render_source.claim_render_source(receipt, "video_1").source_fingerprint
        )
        receipt.release()

    assert fingerprints[0] == fingerprints[1] != _sha(body)
