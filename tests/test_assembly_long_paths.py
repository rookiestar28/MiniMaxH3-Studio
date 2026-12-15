"""the production assembly path on Windows without long paths, at real depths past 248/260.

The fixtures never use the product's path converter: directories and files are created and checked
with the test's own extended-length helpers from `test_store_long_paths`. `LongPathsEnabled` is
never read; the tests assume it is 0, which makes the plain spelling fail at these depths.
"""

from __future__ import annotations

import os
from pathlib import Path

import pytest
from test_av_reconstruction_store import _begin, _policy, _receipt
from test_store_long_paths import _extended, _sized_path

from comfyui_h3_context.adapters import av_reconstruction_media as media
from comfyui_h3_context.adapters.av_reconstruction_store import (
    AVStoreInspectionStatus,
    PrivateAVReconstructionStore,
)
from comfyui_h3_context.adapters.media_subprocess import create_output_lease
from comfyui_h3_context.core.av_reconstruction import AVOutputKind

pytestmark = pytest.mark.skipif(os.name != "nt", reason="real Windows path and handle operations")

# `<root>\staging\tx.<64 hex>`: the store appends this many UTF-16 units to its root.
_TRANSACTION_SUFFIX = len("\\staging\\tx.") + 64
_PAYLOAD = b"m26-44-long-path-assembly-output"


def _units(path: Path) -> int:
    return len(str(path).encode("utf-16-le", errors="surrogatepass")) // 2


def _store_root(factory: pytest.TempPathFactory, transaction_length: int) -> Path:
    return _sized_path(factory.mktemp("avstore"), transaction_length - _TRANSACTION_SUFFIX, "store")


def _store(root: Path, now: list[int]) -> PrivateAVReconstructionStore:
    return PrivateAVReconstructionStore(root, policy=_policy(), clock_ms=lambda: now[0])


@pytest.mark.parametrize("length", [248, 249, 260, 291])
def test_transaction_lifecycle_with_the_transaction_directory_at_length(
    tmp_path_factory: pytest.TempPathFactory, length: int
) -> None:
    """R-D failed at 249: begin, leases, commit, inspection and cleanup need conversion."""

    now = [100]
    store = _store(_store_root(tmp_path_factory, length), now)
    receipt = _receipt(_PAYLOAD)
    transaction = _begin(store)
    assert _units(store._transaction_path(transaction)) == length
    lease = store.allocate_output(
        transaction, handle=receipt.outputs[0].handle, kind=AVOutputKind.RECONSTRUCTION_FULL
    )
    assert _units(lease.path) > length
    _extended(lease.path).write_bytes(_PAYLOAD)
    assert store.inspect(receipt).status is AVStoreInspectionStatus.MISSING
    assert (
        store.commit(transaction, receipt, output_leases=((receipt.outputs[0].handle, lease),))
        == receipt
    )
    assert store.inspect(receipt).status is AVStoreInspectionStatus.COMPLETE
    assert (
        store.read_output(receipt, receipt.outputs[0].handle, maximum_bytes=len(_PAYLOAD))
        == _PAYLOAD
    )
    # The committed transaction directory is gone, and recovery over the deep store is a no-op.
    assert not _extended(store._transaction_path(transaction)).exists()
    assert store.recover().staging_removed == 0


@pytest.mark.parametrize("length", [249, 291])
def test_abort_and_expiry_recovery_clean_a_deep_transaction(
    tmp_path_factory: pytest.TempPathFactory, length: int
) -> None:
    now = [100]
    store = _store(_store_root(tmp_path_factory, length), now)
    aborted = _begin(store, transaction_id="transaction.abort")
    lease = store.allocate_output(
        aborted,
        handle="avout_abort0000000000000000000000000",
        kind=AVOutputKind.RECONSTRUCTION_FULL,
    )
    _extended(lease.path).write_bytes(_PAYLOAD)
    store.abort(aborted)
    assert not _extended(store._transaction_path(aborted)).exists()

    expired = _begin(
        store,
        transaction_id="transaction.expired",
        plan_fingerprint="sha256:" + "1" * 64,
        approval_fingerprint="sha256:" + "2" * 64,
    )
    store.allocate_output(
        expired,
        handle="avout_expire0000000000000000000000000",
        kind=AVOutputKind.RECONSTRUCTION_FULL,
    )
    now[0] = 20_000
    assert store.recover().staging_removed >= 1
    assert not _extended(store._transaction_path(expired)).exists()


@pytest.mark.parametrize("length", [248, 260, 291])
def test_output_lease_family_at_a_deep_owned_root(
    tmp_path_factory: pytest.TempPathFactory, length: int
) -> None:
    root = _sized_path(tmp_path_factory.mktemp("lease"), length, "owned")
    _extended(root).mkdir()
    lease = create_output_lease(root, suffix=".bin")
    assert _units(lease.path) > length
    lease.validate_for_spawn()
    _extended(lease.path).write_bytes(_PAYLOAD)
    assert lease.inspect_artifact(1024) == ("ok", len(_PAYLOAD))
    assert lease.to_public_dict()["artifact_present"] is True
    lease.release()
    assert lease.released
    assert not _extended(lease.directory).exists()


@pytest.mark.parametrize("length", [259, 260, 270, 300])
def test_staged_media_pin_and_body_read_at_length(
    tmp_path_factory: pytest.TempPathFactory, length: int
) -> None:
    path = _sized_path(tmp_path_factory.mktemp("media"), length, "artifact.mp4")
    _extended(path).write_bytes(_PAYLOAD)
    with media._pin_regular_media(path, 1024) as (size, fingerprint):
        assert size == len(_PAYLOAD)
    import time

    body, body_fingerprint = media._read_regular_media_body(
        path, 1024, deadline=time.monotonic() + 30
    )
    assert bytes(body) == _PAYLOAD
    assert body_fingerprint == fingerprint


@pytest.mark.parametrize("length", [259, 260, 300])
def test_seam_decoder_admits_a_deep_staged_input(
    tmp_path_factory: pytest.TempPathFactory, length: int
) -> None:
    from comfyui_h3_context.adapters.seam_observation_media import SeamObservationDecoder

    path = _sized_path(tmp_path_factory.mktemp("seam"), length, "artifact.mp4")
    _extended(path).write_bytes(_PAYLOAD)
    # The decoder pins a real executable at construction; the input rule is a pure method.
    decoder = object.__new__(SeamObservationDecoder)
    decoder._ffmpeg = Path("C:\ffmpeg\bin\ffmpeg.exe")
    argv = decoder._input(path)
    assert str(path) in argv
