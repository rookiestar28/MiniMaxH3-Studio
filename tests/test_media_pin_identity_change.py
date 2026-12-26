"""What an install keeps when a pinned FFmpeg build is replaced by another one.

The capability fingerprint follows the pinned pair, so these cases check the records that outlive a
restart: the reconstruction store and a saved project with its retained video.
"""

from __future__ import annotations

import os
import sys
import tempfile
import time
from dataclasses import replace
from pathlib import Path
from typing import Any

import pytest
from test_av_reconstruction_store import _begin, _policy, _receipt

from comfyui_h3_context.adapters.av_reconstruction_media import QualifiedAVMediaAdapter
from comfyui_h3_context.adapters.av_reconstruction_store import (
    AVStoreInspectionStatus,
    PrivateAVReconstructionStore,
)
from comfyui_h3_context.core.av_reconstruction import (
    AVOutputKind,
    AVReconstructionReceipt,
    qualified_ffmpeg_capability,
)
from comfyui_h3_context.core.media_host_class import HostClass
from comfyui_h3_context.core.media_tool_pins import MEDIA_TOOL_PINS, media_tool_pin

# The Windows x64 build that 1.4.x and the first 1.5.0 candidates admitted.
_PREVIOUS_BUILD = "2026-02-26-git-6695528af6"
_PREVIOUS_FFMPEG_SHA256 = (
    "ABF5E1652DFDD3F8D7CFBB4900A4B590"  # pragma: allowlist secret
    "B7E8D192876164B7B7E9EFAEBE26D67F"  # pragma: allowlist secret
)
_PREVIOUS_FFPROBE_SHA256 = (
    "FB81E32EA05D77049291D9CFFB0EC267"  # pragma: allowlist secret
    "7CFBE5E1CE2021BBCB9EB5ABDC6AC576"  # pragma: allowlist secret
)


def _write(
    store: PrivateAVReconstructionStore,
    receipt: AVReconstructionReceipt,
    payload: bytes,
) -> None:
    transaction = _begin(store, transaction_id=receipt.transaction_id)
    handle = receipt.outputs[0].handle
    lease = store.allocate_output(transaction, handle=handle, kind=AVOutputKind.RECONSTRUCTION_FULL)
    lease.path.write_bytes(payload)
    assert store.commit(transaction, receipt, output_leases=((handle, lease),)) == receipt


def test_a_store_reopens_a_receipt_written_under_another_capability(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    current = qualified_ffmpeg_capability().fingerprint
    row = media_tool_pin()
    with monkeypatch.context() as earlier:
        earlier.setitem(
            MEDIA_TOOL_PINS,
            row.host,
            replace(row, build_version="another-build", ffmpeg_sha256="1" * 64),
        )
        other = qualified_ffmpeg_capability().fingerprint
    assert other != current
    old_payload, new_payload = b"film-before-the-change", b"film-after-the-change"
    # A receipt seals its own fields, so a changed one is sealed again.
    old = replace(_receipt(old_payload), capability_fingerprint=other, receipt_fingerprint=None)
    new = replace(
        _receipt(
            new_payload,
            transaction_id="transaction.after.change",
            output_handle="avout_fedcba9876543210fedcba9876543210",
        ),
        capability_fingerprint=current,
        receipt_fingerprint=None,
    )
    with tempfile.TemporaryDirectory() as temporary:
        root = Path(temporary) / "private-av-store"
        _write(
            PrivateAVReconstructionStore(root, policy=_policy(), clock_ms=lambda: 100),
            old,
            old_payload,
        )

        reopened = PrivateAVReconstructionStore(root, policy=_policy(), clock_ms=lambda: 100)

        loaded = reopened.load_complete(
            transaction_id=old.transaction_id,
            plan_fingerprint=old.plan_fingerprint,
            approval_fingerprint=old.approval_fingerprint,
        )
        assert loaded == old
        assert (
            reopened.read_output(old, old.outputs[0].handle, maximum_bytes=len(old_payload))
            == old_payload
        )
        _write(reopened, new, new_payload)
        assert reopened.inspect(new).status is AVStoreInspectionStatus.COMPLETE
        assert reopened.inspect(old).status is AVStoreInspectionStatus.COMPLETE


def _previous_pair() -> tuple[Path, Path]:
    ffmpeg = os.environ.get("H3_CONTEXT_PREVIOUS_FFMPEG_PATH")
    ffprobe = os.environ.get("H3_CONTEXT_PREVIOUS_FFPROBE_PATH")
    if not ffmpeg or not ffprobe:
        pytest.skip("the previously pinned media tool pair was not supplied")
    return Path(ffmpeg).resolve(strict=True), Path(ffprobe).resolve(strict=True)


def _imported_output(root: Path, adapter: Any, encoded: bytes) -> tuple[Any, str, Any, Any]:
    """One production output imported into a fresh editor, with its claim and its request."""

    from test_m25_29_production_authoring_import import (
        _import_request,
        _registries_with_ready_output,
    )

    root.mkdir()
    production, projection, authoring, before, history, _store = _registries_with_ready_output(
        root, artifact_bodies=(encoded,), frame_count=90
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
    return authoring, response.receipt.rows[0].asset_id, claim, request


@pytest.mark.skipif(sys.platform != "win32", reason="only the Windows x64 pin was replaced")
def test_a_saved_project_restores_and_imports_under_the_configured_pair(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from test_m25_authoring_audio_rate_compatibility import _ffmpeg, _qualified_tools
    from test_m25_authoring_render_process import expected_limits_verified
    from test_project_document_relink import (
        relinked,
        rendered_pictures,
        same_window,
        service_over,
    )
    from test_retained_asset_source import OWNER

    from comfyui_h3_context.adapters.retained_asset_source import stage_retention_source
    from comfyui_h3_context.adapters.retained_asset_store import RetainedAssetStore

    row = media_tool_pin()
    if row.host is not HostClass.WINDOWS_X86_64:
        pytest.skip("only the Windows x64 pin was replaced")
    previous_ffmpeg, previous_ffprobe = _previous_pair()
    if not expected_limits_verified():
        pytest.skip("no job on this host is verified before the address-space limit exists")
    encoded = (tmp_path / "original.mp4").resolve()

    # Saved by the earlier version: the earlier row is in the table and its own pair does the work.
    with monkeypatch.context() as earlier:
        earlier.setitem(
            MEDIA_TOOL_PINS,
            row.host,
            replace(
                row,
                distribution="gyan.dev-full_build",
                profile_component=f"gyan-full-{_PREVIOUS_BUILD}",
                build_version=_PREVIOUS_BUILD,
                ffmpeg_sha256=_PREVIOUS_FFMPEG_SHA256,
                ffprobe_sha256=_PREVIOUS_FFPROBE_SHA256,
            ),
        )
        previous = QualifiedAVMediaAdapter(
            ffmpeg_path=previous_ffmpeg,
            ffprobe_path=previous_ffprobe,
            scratch_root=(tmp_path / "previous-scratch").resolve(),
            clock_ms=lambda: 1,
        )
        _ffmpeg(
            previous_ffmpeg,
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
        _authoring, _asset_id, claim, _request = _imported_output(
            tmp_path / "previous", previous, encoded.read_bytes()
        )
        kept = stage_retention_source(
            claim=claim,
            owner_id=OWNER,
            media_adapter=previous,
            scratch_root=tmp_path / "authoring-scratch",
            deadline=time.monotonic() + 30,
        )
        store = RetainedAssetStore(tmp_path / "private", OWNER)
        store.set_enabled(True, expected_revision=0)
        try:
            _, asset = store.admit(kept, expected_revision=1, deadline=time.monotonic() + 30)
        finally:
            kept.release()
        _service, saved, _port = service_over(store, asset, previous, tmp_path)

    # After the update: the shipped row and the configured pair.
    try:
        ffmpeg, ffprobe, adapter = _qualified_tools(tmp_path)
        service, _wire, _port = service_over(store, asset, adapter, tmp_path)
        state, binding = relinked(service, saved)
        restored = service.authoring.prepare_render_plan(state.workspace_handle)
        bound, _ = same_window(restored._history, "video.saved", None)
        pictures = rendered_pictures(bound, tmp_path / "restored", ffmpeg, ffprobe)
        assert len(pictures) == 24 * 64 * 64 * 3
        binding.release()

        # The same file imports again under the configured pair.
        _authoring, asset_id, _claim, _request = _imported_output(
            tmp_path / "current", adapter, encoded.read_bytes()
        )
        assert asset_id
    finally:
        store.close()
