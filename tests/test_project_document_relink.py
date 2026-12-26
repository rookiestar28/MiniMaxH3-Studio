"""Fresh retained factories, not file facts, authorize reopened project media."""

from __future__ import annotations

import hashlib
import json
import os
import sys
import time
from collections import Counter
from dataclasses import replace
from pathlib import Path
from types import SimpleNamespace
from typing import Any, cast
from unittest.mock import Mock

import pytest
from test_project_document import document_wire
from test_retained_asset_restore import restore, retained

from comfyui_h3_context.adapters.authoring_derivative_generator import (
    AuthoringDerivativeGenerator,
    GeneratedDerivativeBody,
)
from comfyui_h3_context.adapters.authoring_media_leases import MediaLeaseAuthority
from comfyui_h3_context.adapters.authoring_render_leases import acquire_render_job_sources
from comfyui_h3_context.adapters.authoring_source_binding import (
    AuthoringSourceBindingError,
    claim_transferred_authoring_source,
)
from comfyui_h3_context.adapters.av_reconstruction_media import (
    QualifiedAVMediaAdapter,
    _read_regular_media_body,
)
from comfyui_h3_context.adapters.comfyui_authoring_workspace import (
    AuthoringMediaPreviewClaim,
    AuthoringWorkspaceRegistry,
)
from comfyui_h3_context.adapters.comfyui_production_workspace import ProductionWorkspaceRegistry
from comfyui_h3_context.adapters.durable_state_store import _read as read_record
from comfyui_h3_context.adapters.project_document_service import ProjectDocumentService
from comfyui_h3_context.adapters.project_source_binding import ProjectSourceBindingReceipt
from comfyui_h3_context.adapters.retained_asset_store import RetainedAssetStore
from comfyui_h3_context.adapters.retained_asset_use import RetainedVideoSource
from comfyui_h3_context.core.authoring_asset_manifest import build_nle_authoring_asset_manifest
from comfyui_h3_context.core.authoring_media import (
    NLE_AUTHORING_ASSET_LEASE_REQUEST_SCHEMA,
    RUNTIME_PROFILE_FINGERPRINT,
    CreateLeaseRequest,
    DerivativeKind,
    LeaseCommand,
    MediaLeaseError,
)
from comfyui_h3_context.core.authoring_preview_protocol import AuthoringPreviewRequest
from comfyui_h3_context.core.nle_authoring_contract import NleAuthoringState
from comfyui_h3_context.core.retained_assets import RetainedAsset


def service_with_retained(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> tuple[ProjectDocumentService, dict[str, Any], RetainedAssetStore, Mock]:
    return service_with_retained_adapter(tmp_path, monkeypatch)[:4]


def service_with_retained_adapter(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> tuple[
    ProjectDocumentService,
    dict[str, Any],
    RetainedAssetStore,
    Mock,
    QualifiedAVMediaAdapter,
]:
    store, _catalog, asset, adapter, _production, _projection = retained(tmp_path, monkeypatch)
    service, wire, port = service_over(store, asset, adapter, tmp_path)
    return service, wire, store, port, adapter


def service_over(
    store: RetainedAssetStore,
    asset: RetainedAsset,
    adapter: QualifiedAVMediaAdapter,
    tmp_path: Path,
) -> tuple[ProjectDocumentService, dict[str, Any], Mock]:
    """A fresh service, as after a restart, and the document that names the retained asset."""

    first = restore(store, asset, adapter, tmp_path)
    assert hasattr(first.source, "public_asset"), (
        "retained source needs an exact public facts projection"
    )
    wire = document_wire()
    wire["editor"]["assets"] = [first.source.public_asset("video.saved").to_wire()]
    wire["editor"]["clips"][0]["duration_frames"] = 2
    wire["editor"]["clips"][0].pop("audio")
    wire["editor"]["reference"]["sources"][0]["duration_milliseconds"] = (
        first.source.duration_milliseconds
    )
    wire["media"] = [
        {
            "asset_id": "video.saved",
            "content_fingerprint": first.source.facts.content_fingerprint,
            "byte_length": first.source.facts.byte_length,
            "retained_id": asset.asset_id,
        }
    ]
    first.release()
    port = Mock()
    port.restore_project_source.side_effect = lambda *args, **kwargs: restore(
        store, asset, adapter, tmp_path
    )
    port.adopt_project_source.side_effect = lambda use, project_id: store.adopt_project_use(
        use, project_id
    )
    service = ProjectDocumentService(
        ProductionWorkspaceRegistry(seed_claim=Mock()), AuthoringWorkspaceRegistry(), retained=port
    )
    return service, wire, port


def test_missing_open_is_data_only_then_explicit_relink_binds_fresh_source(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    service, wire, store, port = service_with_retained(tmp_path, monkeypatch)
    try:
        opened = service.open_document(wire)
        port.restore_project_source.assert_not_called()
        assert opened["missing_media"] == ["video.saved"]
        assert hasattr(service, "relink_document"), "explicit fresh relink port is required"
        response = service.relink_document(
            opened["owner"],
            "video.saved",
            wire["media"][0]["retained_id"],
            deadline=time.monotonic() + 10.0,
        )
        assert response["missing_media"] == []
        assert (
            response["owner"]["production_revision"] == opened["owner"]["production_revision"] + 1
        )
        assert (
            response["production"]["workspace_revision"] == response["owner"]["production_revision"]
        )
        with pytest.raises(ValueError, match="project_conflict"):
            service.snapshot_document(opened["owner"], wire["planning"], wire["title"])
        entry = service.authoring._entries[opened["owner"]["authoring_handle"]]
        assert entry.source_binding is not None and entry.initialized_sources is not None
        assert entry.initialized_sources.current()
        assert entry.timeline_history_v2 is not None
        assert entry.timeline_history_v2.authoring.clips[0].to_wire() == wire["editor"]["clips"][0]
        snapshot = service.snapshot_document(response["owner"], wire["planning"], wire["title"])
        assert snapshot["document"] == wire
        assert len(store._project_uses) == 1
        entry.source_binding.release()
        assert not store._uses and not store._project_uses
    finally:
        store.close()


def test_a_relinked_video_hands_its_bytes_to_a_render_job(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    service, wire, store, _port = service_with_retained(tmp_path, monkeypatch)
    try:
        opened = service.open_document(wire)
        service.relink_document(
            opened["owner"],
            "video.saved",
            wire["media"][0]["retained_id"],
            deadline=time.monotonic() + 10.0,
        )
        handle = opened["owner"]["authoring_handle"]
        binding = service.authoring._entries[handle].source_binding
        assert binding is not None
        bound = service.authoring.prepare_render_plan(handle)
        job = acquire_render_job_sources(bound, deadline=time.monotonic() + 30.0)
        try:
            digest = hashlib.sha256(job.read_source("video.saved")).hexdigest()
            assert "sha256:" + digest == wire["media"][0]["content_fingerprint"]
        finally:
            job.release()
        binding.release()
        assert not store._uses and not store._project_uses
    finally:
        store.close()


def test_a_relink_does_not_carry_a_holders_busy_mark_into_the_new_entry(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    service, wire, store, _port = service_with_retained(tmp_path, monkeypatch)
    try:
        opened = service.open_document(wire)
        handle = opened["owner"]["authoring_handle"]
        # A holder of the old entry is still running while the relink commits.
        held = service.authoring._entries[handle]
        held.importing, held.initializing = object(), object()
        service.relink_document(
            opened["owner"],
            "video.saved",
            wire["media"][0]["retained_id"],
            deadline=time.monotonic() + 10.0,
        )
        entry = service.authoring._entries[handle]
        assert entry.importing is None and entry.initializing is None
        assert entry.source_binding is not None
        entry.source_binding.release()
    finally:
        store.close()


@pytest.mark.parametrize("field", ("digest", "timing", "revision"))
def test_bad_relink_discards_only_new_use_preserving_document(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, field: str
) -> None:
    service, wire, store, _port = service_with_retained(tmp_path, monkeypatch)
    try:
        if field == "digest":
            wire["media"][0]["content_fingerprint"] = "sha256:" + "f" * 64
        elif field == "timing":
            wire["editor"]["assets"][0]["landmarks"][-1]["duration_ticks"] += 1
        opened = service.open_document(wire)
        owner = dict(opened["owner"])
        if field == "revision":
            owner["timeline_revision"] += 1
        assert hasattr(service, "relink_document"), "explicit fresh relink port is required"
        with pytest.raises(ValueError):
            service.relink_document(
                owner,
                "video.saved",
                wire["media"][0]["retained_id"],
                deadline=time.monotonic() + 10.0,
            )
        assert not store._uses
        entry = service.authoring._entries[opened["owner"]["authoring_handle"]]
        assert entry.source_binding is None and entry.initialized_sources is None
        assert (
            service.snapshot_document(opened["owner"], wire["planning"], wire["title"])["document"]
            == wire
        )
    finally:
        store.close()


def relinked(
    service: ProjectDocumentService, wire: dict[str, Any]
) -> tuple[NleAuthoringState, ProjectSourceBindingReceipt]:
    opened = service.open_document(wire)
    service.relink_document(
        opened["owner"],
        "video.saved",
        wire["media"][0]["retained_id"],
        deadline=time.monotonic() + 10.0,
    )
    entry = service.authoring._entries[opened["owner"]["authoring_handle"]]
    assert entry.timeline_history_v2 is not None
    assert isinstance(entry.source_binding, ProjectSourceBindingReceipt)
    return entry.timeline_history_v2.authoring, entry.source_binding


def relinked_lease_request(
    state: NleAuthoringState, kind: DerivativeKind, end_frame: int
) -> CreateLeaseRequest:
    manifest = build_nle_authoring_asset_manifest(state)
    return CreateLeaseRequest(
        request_id=f"relinked-{kind}",
        workspace_handle=state.workspace_handle,
        workspace_revision=state.workspace_revision,
        timeline_revision=state.timeline_revision,
        public_fingerprint=None,
        manifest_fingerprint=str(manifest["manifestFingerprint"]),
        profile_fingerprint=RUNTIME_PROFILE_FINGERPRINT,
        scope="asset",
        clip_id=None,
        asset_id="video.saved",
        derivative_kind=kind,
        owner_id=f"relinked-{kind}-owner",
        runtime_epoch=1,
        source_start_frame=0,
        source_end_frame=end_frame,
        request_schema=NLE_AUTHORING_ASSET_LEASE_REQUEST_SCHEMA,
        authoring_schema=state.schema,
        authoring_profile_id=state.profile_id,
        authoring_fingerprint=state.authoring_fingerprint,
    )


def recording_generator(staged: list[Path]) -> AuthoringDerivativeGenerator:
    """Stands in for FFmpeg only: the claim, the lease and the source proofs stay real."""

    def make(media_type: str) -> Any:
        def generate(path: Path, facts: Any, **_kwargs: Any) -> GeneratedDerivativeBody:
            staged.append(path)
            body = bytearray(b"relinked " + media_type.encode("ascii"))
            return GeneratedDerivativeBody(
                body,
                "h3.authoring.media_derivatives.v5",
                media_type,
                facts.width,
                facts.height,
                len(body),
                "sha256:" + hashlib.sha256(body).hexdigest(),
                "sha256:" + "a" * 64,
                None,
                "absent",
            )

        return generate

    return cast(
        AuthoringDerivativeGenerator,
        SimpleNamespace(
            profile_fingerprint="sha256:" + "a" * 64,
            generate_video_thumbnail=make("image/png"),
            generate_video_filmstrip=make("image/jpeg"),
            generate_video_proxy=make("video/mp4"),
        ),
    )


@pytest.mark.parametrize(
    ("kind", "end_frame", "media_type"),
    [
        ("thumbnail", 1, "image/png"),
        ("filmstrip", 5, "image/jpeg"),
        ("video_proxy", 5, "video/mp4"),
    ],
)
def test_a_relinked_video_is_leased_for_preview(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    kind: DerivativeKind,
    end_frame: int,
    media_type: str,
) -> None:
    service, wire, store, _port, adapter = service_with_retained_adapter(tmp_path, monkeypatch)
    staged: list[Path] = []
    try:
        state, binding = relinked(service, wire)
        authority = MediaLeaseAuthority(
            lambda request: service.authoring.admit_media_derivative(
                request, generator=recording_generator(staged), media_adapter=adapter
            ),
            start_reaper=False,
        )
        try:
            receipt, capability = authority.create(relinked_lease_request(state, kind, end_frame))
            opened = authority.open(
                LeaseCommand(
                    "open",
                    cast(str, receipt["requestId"]),
                    cast(str, receipt["leaseId"]),
                    cast(int, receipt["revision"]),
                    cast(str, receipt["ownerId"]),
                    cast(int, receipt["runtimeEpoch"]),
                ),
                capability,
            )
            assert opened.read_chunk() == b"relinked " + media_type.encode("ascii")
            assert staged == [binding.uses["video.saved"].source.lease.path]
        finally:
            authority.close()
        binding.release()
        assert not store._uses and not store._project_uses
    finally:
        store.close()


@pytest.mark.parametrize("shape", ("path", "subclass"))
def test_a_relinked_claim_admits_only_the_exact_retained_type(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, shape: str
) -> None:
    class Subclass(RetainedVideoSource):
        pass

    service, wire, store, _port, adapter = service_with_retained_adapter(tmp_path, monkeypatch)
    try:
        state, binding = relinked(service, wire)
        source = binding.uses["video.saved"].source
        stand_in = source.lease.path if shape == "path" else object.__new__(Subclass)
        monkeypatch.setattr(
            "comfyui_h3_context.adapters.authoring_derivative_source."
            "claim_transferred_authoring_source",
            lambda *_args: stand_in,
        )
        with pytest.raises(MediaLeaseError) as refused:
            service.authoring.admit_media_derivative(
                relinked_lease_request(state, "thumbnail", 1),
                generator=recording_generator([]),
                media_adapter=adapter,
            )
        assert refused.value.reason == "unsupported"
        binding.release()
    finally:
        store.close()


@pytest.mark.parametrize("loss", ("released", "changed"))
def test_a_relinked_video_that_is_gone_or_changed_gives_no_body(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, loss: str
) -> None:
    service, wire, store, _port, adapter = service_with_retained_adapter(tmp_path, monkeypatch)
    staged: list[Path] = []
    try:
        state, binding = relinked(service, wire)
        source = binding.uses["video.saved"].source
        authority = MediaLeaseAuthority(
            lambda request: service.authoring.admit_media_derivative(
                request, generator=recording_generator(staged), media_adapter=adapter
            ),
            start_reaper=False,
        )
        try:
            request = relinked_lease_request(state, "thumbnail", 1)
            receipt, capability = authority.create(request)
            if loss == "released":
                source.release()
            else:
                stat = source.lease.path.stat()
                source.lease.path.write_bytes(b"x" * stat.st_size)
                os.utime(source.lease.path, ns=(stat.st_atime_ns, stat.st_mtime_ns))
            with pytest.raises(MediaLeaseError):
                authority.open(
                    LeaseCommand(
                        "open",
                        cast(str, receipt["requestId"]),
                        cast(str, receipt["leaseId"]),
                        cast(int, receipt["revision"]),
                        cast(str, receipt["ownerId"]),
                        cast(int, receipt["runtimeEpoch"]),
                    ),
                    capability,
                )
            with pytest.raises(MediaLeaseError) as refused:
                authority.create(replace(request, request_id="relinked-thumbnail-again"))
            assert refused.value.reason == "stale"
            assert len(staged) == 1
        finally:
            authority.close()
        binding.release()
    finally:
        store.close()


def media_reads(monkeypatch: pytest.MonkeyPatch) -> list[Path]:
    """Every whole read of a video: a retained source's two proofs and a claim's own read."""

    reads: list[Path] = []

    def spy(target: str, real: Any) -> None:
        def read(path: Path, *args: Any, **kwargs: Any) -> Any:
            if path.suffix == ".mp4":
                reads.append(path)
            return real(path, *args, **kwargs)

        monkeypatch.setattr(f"comfyui_h3_context.adapters.{target}", read)

    spy("retained_asset_use._read", read_record)
    spy("retained_asset_store._read", read_record)
    spy("av_reconstruction_media._read_regular_media_body", _read_regular_media_body)
    return reads


def test_a_relinked_video_is_asked_without_reading_it(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    service, wire, store, _port, adapter = service_with_retained_adapter(tmp_path, monkeypatch)
    claims: list[Any] = []

    def claim_for(request: CreateLeaseRequest) -> Any:
        claims.append(
            service.authoring.admit_media_derivative(
                request, generator=recording_generator([]), media_adapter=adapter
            )
        )
        return claims[-1]

    try:
        state, binding = relinked(service, wire)
        copy_path = binding.uses["video.saved"].source.lease.path
        stored_path = store.owner_directory / (wire["media"][0]["retained_id"] + ".mp4")
        authority = MediaLeaseAuthority(claim_for, start_reaper=False)
        try:
            authority.create(relinked_lease_request(state, "thumbnail", 1))
            first = claims[0]
            probe = first.retention_probe()
            assert probe is not None
            reads = media_reads(monkeypatch)

            def questions_then_one_proof() -> Counter[Path]:
                reads.clear()
                for _ in range(20):
                    authority.reap()
                    assert first.current() and probe()
                assert reads == []
                first.confirm(time.monotonic() + 10.0)
                return Counter(reads)

            one = questions_then_one_proof()
            assert one == Counter({stored_path: 1, copy_path: 2})
            # Two live leases against one; an asset-scoped workspace holds no third
            # (MAX_WORKSPACE_DECORATION_LEASES).
            authority.create(relinked_lease_request(state, "filmstrip", 5))
            assert questions_then_one_proof() == one
        finally:
            authority.close()
        binding.release()
    finally:
        store.close()


def v1_preview_claim(
    service: ProjectDocumentService,
    binding: ProjectSourceBindingReceipt,
    handle: str,
    monkeypatch: pytest.MonkeyPatch,
) -> AuthoringMediaPreviewClaim:
    """The v1 clip preview's claim over the relinked source; only its timeline is a stand-in."""

    entry = service.authoring._entries[handle]
    clip = object()
    monkeypatch.setattr(
        entry,
        "timeline",
        SimpleNamespace(revision=1, content_fingerprint=lambda: "one-clip", clips=(clip,)),
    )
    request = SimpleNamespace(
        workspace_handle=handle,
        reference_revision=entry.reference.revision,
        timeline_revision=1,
        timeline_content_fingerprint="one-clip",
    )
    return AuthoringMediaPreviewClaim(
        cast(AuthoringPreviewRequest, request),
        "video.saved",
        0,
        1,
        24,
        entry,
        clip,
        binding,
        claim_transferred_authoring_source(binding, "video.saved"),
    )


def test_the_v1_preview_check_reads_no_content_of_a_relinked_video(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    service, wire, store, _port, _adapter = service_with_retained_adapter(tmp_path, monkeypatch)
    try:
        state, binding = relinked(service, wire)
        claim = v1_preview_claim(service, binding, state.workspace_handle, monkeypatch)
        reads = media_reads(monkeypatch)
        assert service.authoring.media_preview_is_current(claim)
        assert reads == []
        binding.release()
    finally:
        store.close()


@pytest.mark.parametrize("replaced", (None, "copy", "stored"))
def test_the_v1_preview_gives_a_body_only_of_proven_content(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, replaced: str | None
) -> None:
    service, wire, store, _port, adapter = service_with_retained_adapter(tmp_path, monkeypatch)
    try:
        state, binding = relinked(service, wire)
        claim = v1_preview_claim(service, binding, state.workspace_handle, monkeypatch)
        paths = {
            "copy": binding.uses["video.saved"].source.lease.path,
            "stored": store.owner_directory / (wire["media"][0]["retained_id"] + ".mp4"),
        }
        returned = bytearray(b"v1 preview body")

        def preview(_self: QualifiedAVMediaAdapter, **_kwargs: Any) -> tuple[bytearray, str]:
            if replaced is not None:
                # Same size, same time: only the content says it is another file.
                stat = paths[replaced].stat()
                paths[replaced].write_bytes(b"x" * stat.st_size)
                os.utime(paths[replaced], ns=(stat.st_atime_ns, stat.st_mtime_ns))
            return returned, "absent"

        monkeypatch.setattr(QualifiedAVMediaAdapter, "execute_authoring_preview", preview)
        if replaced is None:
            body, _ = claim.render(adapter, deadline=time.monotonic() + 10.0)
            assert body == b"v1 preview body"
        else:
            with pytest.raises(AuthoringSourceBindingError, match="source_stale"):
                claim.render(adapter, deadline=time.monotonic() + 10.0)
            assert returned == b""
        binding.release()
    finally:
        store.close()


def same_window(history: Any, asset_id: str, output: object | None) -> tuple[Any, object]:
    """One second of one asset at 64 by 64, with every render setting but the source held equal."""

    from comfyui_h3_context.adapters.authoring_render_source import prepare_bound_render_plan
    from comfyui_h3_context.core.composition_contract import (
        decode_public_snapshot,
        public_snapshot_fingerprint,
    )

    wire = cast(dict[str, Any], history.snapshot.to_wire())
    if output is None:
        wire["output"].update(width=64, height=64, duration_frames=24)
    else:
        wire["output"] = output
    wire["tracks"] = [
        dict(track_id="primary", kind="primary_video", order=0, enabled=True, locked=False)
    ]
    fixture = Path(__file__).parent / "fixtures/m25_10_composition_contract_v1.json"
    clip = json.loads(fixture.read_text(encoding="utf-8"))["snapshot"]["clips"][0]
    clip.update(
        clip_id="relink-window",
        asset_id=asset_id,
        track_id="primary",
        start_frame=0,
        duration_frames=24,
        source_start_frame=48,
    )
    wire["clips"] = [clip]
    wire["public_fingerprint"] = public_snapshot_fingerprint(wire)
    bound = prepare_bound_render_plan(history, decode_public_snapshot(wire), lambda: True)
    return bound, wire["output"]


def rendered_pictures(bound: Any, root: Path, ffmpeg: Path, ffprobe: Path) -> bytes:
    """Render with the pinned pair and give back every decoded picture, not the file's bytes."""

    from test_m25_authoring_audio_rate_compatibility import _ffmpeg
    from test_m25_authoring_render_process import process_session

    from comfyui_h3_context.adapters.authoring_render_executor import (
        prepare_render_assets,
        run_prepared_render,
    )
    from comfyui_h3_context.adapters.authoring_render_process import pin_render_executable
    from comfyui_h3_context.adapters.authoring_render_store import RenderOutputStore
    from comfyui_h3_context.core.av_reconstruction import qualified_ffmpeg_capability

    sources = acquire_render_job_sources(bound, deadline=time.monotonic() + 30)
    root.mkdir()
    render_store = RenderOutputStore(root)
    control = SimpleNamespace(deadline=time.monotonic() + 30, is_cancelled=lambda: False)
    capability = qualified_ffmpeg_capability()
    try:
        stage = render_store.begin("render-" + "e" * 32, "sha256:" + "e" * 64)
        prepared = prepare_render_assets(
            plan=bound.plan, sources=sources, stage=stage, control=control
        )
        with (
            pin_render_executable(
                ffmpeg, "sha256:" + capability.ffmpeg_sha256.lower(), control=control
            ) as renderer,
            pin_render_executable(
                ffprobe, "sha256:" + capability.ffprobe_sha256.lower(), control=control
            ),
            process_session() as session,
        ):
            run_prepared_render(
                plan=bound.plan,
                prepared=prepared,
                renderer=renderer,
                session=session,
                control=control,
            )
        return _ffmpeg(
            ffmpeg,
            "-i",
            str(stage.output_path),
            "-an",
            "-f",
            "rawvideo",
            "-pix_fmt",
            "rgb24",
            "pipe:1",
        )
    finally:
        sources.release()
        render_store.close()


@pytest.mark.skipif(sys.platform not in {"win32", "linux"}, reason="no render enforcement backend")
def test_a_relinked_clip_renders_the_pictures_it_rendered_before_the_restart(
    tmp_path: Path,
) -> None:
    from test_m25_29_production_authoring_import import (
        _authoring_action,
        _import_request,
        _place_imported_asset_for_render,
        _registries_with_ready_output,
    )
    from test_m25_authoring_audio_rate_compatibility import _ffmpeg, _qualified_tools
    from test_m25_authoring_render_process import expected_limits_verified
    from test_retained_asset_source import OWNER

    from comfyui_h3_context.adapters.retained_asset_source import stage_retention_source

    if not expected_limits_verified():
        pytest.skip("no job on this host is verified before the address-space limit exists")
    ffmpeg, ffprobe, adapter = _qualified_tools(tmp_path)
    encoded = (tmp_path / "original.mp4").resolve()
    _ffmpeg(
        ffmpeg,
        "-f",
        "lavfi",
        "-i",
        "testsrc2=size=320x240:rate=24:duration=3.75",
        "-f",
        "lavfi",
        "-i",
        "sine=frequency=337:sample_rate=48000:duration=3.75",
        "-c:v",
        "libx264",
        "-bf",
        "0",
        "-vf",
        "setparams=range=tv:color_primaries=bt709:color_trc=bt709:colorspace=bt709",
        "-pix_fmt",
        "yuv420p",
        "-color_range",
        "tv",
        "-colorspace",
        "bt709",
        "-color_primaries",
        "bt709",
        "-color_trc",
        "bt709",
        "-c:a",
        "aac",
        "-ac",
        "2",
        "-movflags",
        "+faststart",
        "-y",
        str(encoded),
    )
    production, projection, authoring, before, history, _store = _registries_with_ready_output(
        tmp_path, artifact_bodies=(encoded.read_bytes(),), frame_count=90
    )
    segment_id = projection.outputs[0].segment_id
    assert segment_id is not None
    claim = production.claim_authoring_output_batch(
        workspace_handle=projection.workspace_handle,
        workspace_id=projection.workspace_id,
        expected_workspace_revision=projection.workspace_revision,
        expected_workspace_fingerprint=projection.workspace_fingerprint,
        pairs=((segment_id, projection.outputs[0].output_handle),),
    )[0]
    request = _import_request(projection, before, history)
    response = authoring.import_production_outputs(
        request,
        production_registry=production,
        media_adapter=adapter,
        deadline=time.monotonic() + 30,
    )
    imported_id = response.receipt.rows[0].asset_id
    _place_imported_asset_for_render(
        authoring,
        workspace_handle=request.authoring_workspace_handle,
        asset_id=imported_id,
        request_id="relink-pictures",
    )
    original = authoring.prepare_render_plan(request.authoring_workspace_handle)
    bound, output = same_window(original._history, imported_id, None)
    pictures = rendered_pictures(bound, tmp_path / "before", ffmpeg, ffprobe)

    kept = stage_retention_source(
        claim=claim,
        owner_id=OWNER,
        media_adapter=adapter,
        scratch_root=tmp_path / "authoring-scratch",
        deadline=time.monotonic() + 30,
    )
    store = RetainedAssetStore(tmp_path / "private", OWNER)
    try:
        store.set_enabled(True, expected_revision=0)
        try:
            _, asset = store.admit(kept, expected_revision=1, deadline=time.monotonic() + 30)
        finally:
            kept.release()
        authoring.dispatch(
            _authoring_action(
                "authoring.release.relink",
                "release_workspace",
                workspace_handle=request.authoring_workspace_handle,
            )
        )
        service, wire, _port = service_over(store, asset, adapter, tmp_path)
        state, binding = relinked(service, wire)
        restarted = service.authoring.prepare_render_plan(state.workspace_handle)
        again, _ = same_window(restarted._history, "video.saved", output)
        assert len(pictures) == 24 * 64 * 64 * 3
        assert rendered_pictures(again, tmp_path / "after", ffmpeg, ffprobe) == pictures
        binding.release()
    finally:
        store.close()
