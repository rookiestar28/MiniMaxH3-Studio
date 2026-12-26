"""Keeping a transition's video in the retained media, which never fails the transition."""

from __future__ import annotations

import hashlib
import time
from pathlib import Path
from typing import Any, cast

import pytest
from test_clip_transition_service import _probe_wire
from test_retained_asset_service import dispatch, service_fixture
from test_retained_asset_source import OWNER

from comfyui_h3_context.adapters.av_reconstruction_media import (
    AuthoringVideoProbePayload,
    QualifiedAVMediaAdapter,
)
from comfyui_h3_context.adapters.clip_transition_claim import (
    ClipTransitionOutputClaim,
    EditorLife,
)
from comfyui_h3_context.adapters.clip_transition_output import ClipTransitionStore
from comfyui_h3_context.adapters.recovery_owner import RecoveryOwner
from comfyui_h3_context.adapters.retained_asset_source import stage_retention_source
from comfyui_h3_context.adapters.retained_asset_store import RetainedAssetStore
from comfyui_h3_context.adapters.segment_artifact_store import PrivateSegmentArtifactStore
from comfyui_h3_context.core.retained_assets import RetainedAssetError


def _fixture(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> tuple[Any, RecoveryOwner, QualifiedAVMediaAdapter, ClipTransitionOutputClaim]:
    service, _, owner, adapter, _ = service_fixture(tmp_path, monkeypatch)

    def probe(
        _self: QualifiedAVMediaAdapter, *, source_path: Path, **_: object
    ) -> AuthoringVideoProbePayload:
        body = source_path.read_bytes()
        return AuthoringVideoProbePayload(
            _probe_wire(80), "sha256:" + hashlib.sha256(body).hexdigest(), len(body)
        )

    monkeypatch.setattr(QualifiedAVMediaAdapter, "probe_authoring_video_source", probe)
    kept = ClipTransitionStore(
        open_store=lambda: PrivateSegmentArtifactStore(
            tmp_path / "transition-store", clock_ms=lambda: 2_000
        ),
        clock_ms=lambda: 2_000,
    )
    receipt, store = kept.keep(
        b"transition-video",
        editor_handle="authoring-" + "1" * 32,
        editor_revision=1,
        operation_id="transition-" + "2" * 32,
        width=320,
        height=256,
    )
    return service, owner, adapter, ClipTransitionOutputClaim(receipt, store, EditorLife())


def _keep(service: Any, claim: ClipTransitionOutputClaim, **keywords: Any) -> str:
    return cast(str, service.keep_transition(claim, deadline=time.monotonic() + 30.0, **keywords))


def _count(service: Any) -> int:
    return cast(int, dispatch(service, {"intent": "status"})["projection"]["count"])


def _enable(service: Any) -> None:
    dispatch(service, {"intent": "set_enabled", "enabled": True, "expected_revision": 0})


def test_off_keeps_nothing_and_writes_nothing(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    service, owner, _, claim = _fixture(tmp_path, monkeypatch)
    try:
        assert _keep(service, claim) == "off"
        assert not owner.private_root.exists()
    finally:
        service.close()


def test_on_keeps_the_video_once_per_call_and_an_ended_editor_keeps_none(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    service, _, _, claim = _fixture(tmp_path, monkeypatch)
    try:
        _enable(service)
        claim.life.end()
        assert _keep(service, claim) == "unavailable"
        assert _count(service) == 0
        alive = ClipTransitionOutputClaim(claim.receipt, claim.store, EditorLife())
        assert _keep(service, alive) == "kept"
        assert _count(service) == 1
    finally:
        service.close()


@pytest.mark.parametrize(
    ("failure", "answer"),
    [
        (RetainedAssetError("quota_assets"), "full"),
        (RetainedAssetError("quota_bytes"), "full"),
        (RetainedAssetError("catalog_invalid"), "unavailable"),
        (OSError("disk"), "unavailable"),
        (RuntimeError("anything"), "unavailable"),
    ],
    ids=["assets", "bytes", "catalog", "os", "unexpected"],
)
def test_a_refused_admission_is_named_and_never_raised(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, failure: Exception, answer: str
) -> None:
    service, _, _, claim = _fixture(tmp_path, monkeypatch)
    try:
        _enable(service)

        def refuse(*_: object, **__: object) -> None:
            raise failure

        monkeypatch.setattr(RetainedAssetStore, "admit", refuse)
        assert _keep(service, claim) == answer
    finally:
        service.close()


def test_another_owner_keeps_nothing(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    service, owner, _, claim = _fixture(tmp_path, monkeypatch)
    try:
        _enable(service)
        other = RecoveryOwner("owner_" + "b" * 32, owner.private_root)
        assert _keep(service, claim, admitted_owner=other) == "unavailable"
        assert _count(service) == 0
    finally:
        service.close()


def test_only_the_two_claim_types_themselves_can_be_staged(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    service, _, adapter, claim = _fixture(tmp_path, monkeypatch)
    service.close()

    class Lookalike(ClipTransitionOutputClaim):
        def current(self) -> bool:
            return True

    forged = Lookalike(claim.receipt, claim.store, EditorLife())
    with pytest.raises(RetainedAssetError) as refusal:
        stage_retention_source(
            claim=forged,
            owner_id=OWNER,
            media_adapter=adapter,
            scratch_root=adapter._scratch_root,
            deadline=time.monotonic() + 30.0,
        )
    assert refusal.value.code == "source_unavailable"
