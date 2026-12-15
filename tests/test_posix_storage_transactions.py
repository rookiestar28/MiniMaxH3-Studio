"""Real process exits in the native receipt-last publication window."""

from __future__ import annotations

import errno
import os
import select
import subprocess
import sys
from contextlib import ExitStack
from pathlib import Path

import pytest
import test_av_reconstruction_store as av_fixture
import test_joint_av_latent_store as joint_fixture
import test_segment_artifact_store as segment_fixture

from comfyui_h3_context.adapters import posix_storage_ops
from comfyui_h3_context.adapters.authoring_render_store import RenderOutputStore, RenderStoreError
from comfyui_h3_context.adapters.av_reconstruction_store import (
    AVStoreInspectionStatus,
    PrivateAVReconstructionStore,
)
from comfyui_h3_context.adapters.joint_av_latent_store import PrivateJointAVLatentStore
from comfyui_h3_context.adapters.segment_artifact_store import (
    ArtifactStoreError,
    PrivateSegmentArtifactStore,
    _safe_unlink,
)
from comfyui_h3_context.core.authoring_render_jobs import RenderJobLimits
from comfyui_h3_context.core.av_reconstruction import AVOutputKind
from comfyui_h3_context.core.joint_av_latent import decode_joint_av_latent_receipt
from comfyui_h3_context.core.segment_artifacts import decode_segment_artifact_receipt

pytestmark = pytest.mark.skipif(sys.platform != "linux", reason="native Linux publication cuts")


_INITIAL_PUBLICATION_CHILD = r"""
import os
import sys
from pathlib import Path

sys.path.insert(0, str(Path.cwd() / 'tests'))
from test_posix_storage_transactions import _open_initial_store
from comfyui_h3_context.adapters.posix_storage_ops import PosixStorageOps

kind, target_name, cut, root = sys.argv[1:]
publish = PosixStorageOps.publish_new

def interrupted(self, source, target, expected, **kwargs):
    if target == target_name and cut == 'before':
        os._exit(73)
    publish(self, source, target, expected, **kwargs)
    if target == target_name and cut == 'after':
        os._exit(73)

PosixStorageOps.publish_new = interrupted
_open_initial_store(kind, Path(root))
raise SystemExit('initial publication cut was not reached')
"""


def _open_initial_store(
    kind: str, root: Path
) -> PrivateSegmentArtifactStore | PrivateJointAVLatentStore:
    if kind == "segment":
        return PrivateSegmentArtifactStore(
            root, policy=segment_fixture._policy(), clock_ms=lambda: 100
        )
    return PrivateJointAVLatentStore(root, policy=joint_fixture._policy(), clock_ms=lambda: 100)


def _first_publish_cut(kind: str, target: str, cut: str, root: Path) -> Path:
    child = subprocess.run(
        [
            sys.executable,
            "-E",
            "-s",
            "-B",
            "-c",
            _INITIAL_PUBLICATION_CHILD,
            kind,
            target,
            cut,
            str(root),
        ],
        cwd=Path(__file__).resolve().parents[1],
        capture_output=True,
        text=True,
        timeout=25,
        check=False,
    )
    assert child.returncode == 73, child.stderr
    (staged,) = root.glob(f"{target}.*.tmp")
    return staged


@pytest.mark.parametrize("kind", ("segment", "joint"))
@pytest.mark.parametrize("subject", ("marker", "state"))
@pytest.mark.parametrize("cut", ("before", "after"))
def test_initial_publication_restart(tmp_path: Path, kind: str, subject: str, cut: str) -> None:
    root = tmp_path / "store"
    sentinel = tmp_path / "foreign-sentinel"
    sentinel.write_bytes(b"foreign content")
    sentinel_before = sentinel.stat()
    marker = (
        ".h3-segment-artifact-store-v1" if kind == "segment" else ".h3-joint-av-latent-store-v1"
    )
    target = marker if subject == "marker" else "store-state.json"
    staged = _first_publish_cut(kind, target, cut, root)
    identity = staged.stat()
    payload = staged.read_bytes()
    final = root / target

    if cut == "before":
        assert identity.st_nlink == 1 and not final.exists()
        with pytest.raises(ArtifactStoreError, match="^foreign_store_root$") as refusal:
            _open_initial_store(kind, root)
        assert getattr(refusal.value, "reason", None) == "unproven_initial_staging"
        assert staged.stat().st_ino == identity.st_ino and staged.read_bytes() == payload
        assert not final.exists()
    else:
        assert identity.st_nlink == 2 and staged.samefile(final)
        _open_initial_store(kind, root)
        assert not staged.exists()
        assert final.stat().st_ino == identity.st_ino and final.stat().st_nlink == 1
        assert final.read_bytes() == payload
        assert (root / marker).is_file() and (root / "store-state.json").is_file()

    assert sentinel.stat().st_ino == sentinel_before.st_ino
    assert sentinel.read_bytes() == b"foreign content"


@pytest.mark.parametrize("kind", ("segment", "joint"))
def test_initial_state_recovery_refuses_link_outside_owned_inventory(
    tmp_path: Path, kind: str
) -> None:
    root = tmp_path / "store"
    target = "store-state.json"
    staged = _first_publish_cut(kind, target, "after", root)
    final = root / target
    foreign = tmp_path / "outside-owned-inventory"
    os.link(final, foreign)
    before = final.stat()
    payload = final.read_bytes()

    with pytest.raises(ArtifactStoreError, match="^foreign_store_root$"):
        _open_initial_store(kind, root)

    for name in (staged, final, foreign):
        current = name.stat()
        assert (current.st_dev, current.st_ino, current.st_nlink) == (
            before.st_dev,
            before.st_ino,
            3,
        )
        assert name.read_bytes() == payload


def test_unproven_hard_link_refused_without_retiring_either_name(tmp_path: Path) -> None:
    sentinel = tmp_path / "foreign"
    sentinel.write_bytes(b"foreign witness")
    root = tmp_path / "store"
    root.mkdir(mode=0o700)
    candidate = root / "member"
    os.link(sentinel, candidate)
    before = sentinel.stat()

    with pytest.raises(ArtifactStoreError, match="^unsafe_store_entry$"):
        _safe_unlink(candidate, missing_ok=False)

    for name in (sentinel, candidate):
        after = name.stat()
        assert (after.st_dev, after.st_ino, after.st_nlink) == (before.st_dev, before.st_ino, 2)
        assert name.read_bytes() == b"foreign witness"


_CHILD = r"""
import os
import sys
from pathlib import Path

sys.path.insert(0, str(Path.cwd() / 'tests'))
from test_posix_storage_transactions import (
    PrivateAVReconstructionStore, PrivateJointAVLatentStore, PrivateSegmentArtifactStore,
    av_fixture, joint_fixture, segment_fixture,
)
from comfyui_h3_context.adapters.posix_storage_ops import PosixStorageOps
from comfyui_h3_context.core.av_reconstruction import AVOutputKind

kind, cut, root = sys.argv[1:]
root = Path(root)
if kind == 'segment':
    store = PrivateSegmentArtifactStore(
        root, policy=segment_fixture._policy(), clock_ms=lambda: 100
    )
    partial = store.begin(segment_fixture._partial())
    payload = b'segment witness'
    artifact_id = partial.artifact_id
    member_filename = artifact_id + '.bin'
elif kind == 'joint':
    store = PrivateJointAVLatentStore(root, policy=joint_fixture._policy(), clock_ms=lambda: 100)
    partial = store.begin(joint_fixture._partial())
    payload = joint_fixture._PAYLOAD
    artifact_id = partial.artifact_id
    member_filename = store._latent_path(artifact_id).name
else:
    store = PrivateAVReconstructionStore(root, policy=av_fixture._policy(), clock_ms=lambda: 100)
    payload = b'reconstruction witness'
    receipt = av_fixture._receipt(payload)
    partial = av_fixture._begin(store)
    handle = receipt.outputs[0].handle
    lease = store.allocate_output(partial, handle=handle, kind=AVOutputKind.RECONSTRUCTION_FULL)
    lease.path.write_bytes(payload)
    artifact_id = receipt.transaction_id
    member_filename = handle + '.bin'

subject, point = cut.split('-')
chosen_name = member_filename if subject == 'member' else artifact_id + '.json'
publish = PosixStorageOps.publish_new

def intercepted(self, source, target, expected, **kwargs):
    if target == chosen_name and point == 'before':
        os._exit(73)
    publish(self, source, target, expected, **kwargs)
    if target == chosen_name and point == 'after':
        os._exit(73)

PosixStorageOps.publish_new = intercepted
if kind == 'av':
    store.commit(partial, receipt, output_leases=((handle, lease),))
else:
    store.commit(partial, payload)
raise SystemExit('publication cut was not reached')
"""


@pytest.mark.parametrize("kind", ("segment", "joint", "av"))
@pytest.mark.parametrize(
    "cut", ("member-before", "member-after", "receipt-before", "receipt-after")
)
def test_exact_staging_links_recover_across_receipt_last_cut(
    tmp_path: Path, kind: str, cut: str
) -> None:
    root = tmp_path / "store"
    sentinel = tmp_path / "foreign-sentinel"
    sentinel.write_bytes(b"foreign bytes")
    identity = sentinel.stat().st_dev, sentinel.stat().st_ino
    child = subprocess.run(
        [sys.executable, "-E", "-s", "-B", "-c", _CHILD, kind, cut, str(root)],
        cwd=Path(__file__).resolve().parents[1],
        capture_output=True,
        text=True,
        timeout=25,
        check=False,
    )
    assert child.returncode == 73, child.stderr
    committed = cut == "receipt-after"
    assert sentinel.read_bytes() == b"foreign bytes"
    if kind == "segment":
        store = PrivateSegmentArtifactStore(
            root, policy=segment_fixture._policy(), clock_ms=lambda: 100
        )
        store.recover()
        receipt_path = root / "receipts" / "artifact.1.json"
        assert receipt_path.exists() == committed
        if committed:
            assert (
                store.read(decode_segment_artifact_receipt(receipt_path.read_bytes()))
                == b"segment witness"
            )
        assert not any((root / "staging").iterdir())
    elif kind == "joint":
        latent = PrivateJointAVLatentStore(
            root, policy=joint_fixture._policy(), clock_ms=lambda: 100
        )
        latent.recover()
        receipt_path = root / "receipts" / "latent.1.json"
        assert receipt_path.exists() == committed
        if committed:
            assert (
                latent.read(decode_joint_av_latent_receipt(receipt_path.read_bytes()))
                == joint_fixture._PAYLOAD
            )
        assert not any((root / "staging").iterdir())
    else:
        reconstruction = PrivateAVReconstructionStore(
            root, policy=av_fixture._policy(), clock_ms=lambda: 10_001
        )
        reconstruction.recover()
        receipt = av_fixture._receipt(b"reconstruction witness")
        expected = (
            AVStoreInspectionStatus.COMPLETE if committed else AVStoreInspectionStatus.MISSING
        )
        assert reconstruction.inspect(receipt).status is expected
        if committed:
            assert (
                reconstruction.read_output(receipt, receipt.outputs[0].handle, maximum_bytes=256)
                == b"reconstruction witness"
            )
        assert not any((root / "staging").iterdir())
    assert sentinel.read_bytes() == b"foreign bytes"
    assert (sentinel.stat().st_dev, sentinel.stat().st_ino) == identity


def test_authoring_render_admission_proves_the_directory_move_and_cleans_its_probe(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    capable = RenderOutputStore(tmp_path, limits=RenderJobLimits(), clock=lambda: 100.0)
    try:
        assert {path.name for path in tmp_path.iterdir()} == {capable._session.name}
    finally:
        capable.close()
    assert not any(tmp_path.iterdir())

    def unsupported() -> None:
        raise OSError(errno.EOPNOTSUPP, "directory no-replace unsupported")

    monkeypatch.setattr(posix_storage_ops, "_renameat2", unsupported)
    with pytest.raises(RenderStoreError, match="^store_unavailable$"):
        RenderOutputStore(tmp_path, limits=RenderJobLimits(), clock=lambda: 100.0)
    assert not any(tmp_path.iterdir())


@pytest.mark.parametrize("flush", (1, 2, 3))
def test_directory_probe_cleans_after_mkdir_flush_failure(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, flush: int
) -> None:
    calls = 0
    fsync = os.fsync

    def fail_once(descriptor: int) -> None:
        nonlocal calls
        calls += 1
        if calls == flush:
            raise OSError(errno.EIO, "probe flush fault")
        fsync(descriptor)

    with posix_storage_ops.PosixStorageOps.leased(tmp_path) as root:
        monkeypatch.setattr(os, "fsync", fail_once)
        with pytest.raises(OSError, match="probe flush fault"):
            root.verify_directory_publication()
    assert not any(tmp_path.iterdir())


_RENDER_CUT = r"""
import hashlib
import os
import sys
from dataclasses import replace
from pathlib import Path

sys.path.insert(0, str(Path.cwd() / 'tests'))
from test_m25_authoring_render_receipts import _receipt
from comfyui_h3_context.adapters.authoring_render_store import RenderOutputStore
from comfyui_h3_context.adapters.posix_storage_ops import PosixStorageOps

root, cut = sys.argv[1:]
store = RenderOutputStore(Path(root))
payload = b'render crash witness'
receipt = _receipt()
observed = replace(
    receipt.observed,
    byte_length=len(payload),
    output_fingerprint='sha256:' + hashlib.sha256(payload).hexdigest(),
)
receipt = replace(receipt, observed=observed)
stage = store.begin('render-' + 'a' * 32, receipt.request.fingerprint)
stage.write_input(b'owned input')
stage.output_path.write_bytes(payload)
write, publish = PosixStorageOps.write_new, PosixStorageOps.publish_directory

def write_then_exit(self, name, payload):
    result = write(self, name, payload)
    if name == 'receipt.json' and cut == 'receipt_closed':
        os._exit(73)
    return result

def publish_with_cut(self, source, target, expected):
    if cut == 'directory_before':
        os._exit(73)
    publish(self, source, target, expected)
    if cut == 'directory_after':
        os._exit(73)

PosixStorageOps.write_new = write_then_exit
PosixStorageOps.publish_directory = publish_with_cut
store.commit(stage, receipt, verify_output=lambda _path: observed)
raise SystemExit('render publication cut was not reached')
"""


@pytest.mark.parametrize("cut", ("receipt_closed", "directory_before", "directory_after"))
def test_render_restart_recovers_only_the_dead_session(tmp_path: Path, cut: str) -> None:
    sentinel = tmp_path / "foreign.sentinel"
    sentinel.write_bytes(b"foreign")
    identity = (sentinel.stat().st_dev, sentinel.stat().st_ino)
    live = RenderOutputStore(tmp_path)
    try:
        live_stage = live.begin("render-" + "b" * 32, "sha256:" + "0" * 64)
        live_input = live_stage.write_input(b"live input")
        child = subprocess.run(
            [sys.executable, "-E", "-s", "-B", "-c", _RENDER_CUT, str(tmp_path), cut],
            cwd=Path(__file__).resolve().parents[1],
            capture_output=True,
            text=True,
            timeout=25,
            check=False,
        )
        assert child.returncode == 73, child.stderr
        (dead,) = set(tmp_path.glob("h3-render-*")) - {live._session}
        prefix = "artifact-" if cut == "directory_after" else "stage-"
        (pair,) = tuple(dead.glob(prefix + "*"))
        assert (pair / "output.mp4").read_bytes() == b"render crash witness"
        assert (pair / "receipt.json").is_file()
        if cut != "receipt_closed":
            assert {path.name for path in pair.iterdir()} == {"output.mp4", "receipt.json"}

        reopened = RenderOutputStore(tmp_path)
        try:
            assert not dead.exists()
            assert reopened.staging_count == reopened.retained_count == 0
            assert live.staging_count == 1 and live_input.read_bytes() == b"live input"
            assert sentinel.read_bytes() == b"foreign"
            assert (sentinel.stat().st_dev, sentinel.stat().st_ino) == identity
        finally:
            reopened.close()
    finally:
        live.close()
    assert tuple(tmp_path.iterdir()) == (sentinel,)


_RECOVER = r"""
import fcntl
import os
import sys
from pathlib import Path

sys.path.insert(0, str(Path.cwd() / 'tests'))
from test_posix_storage_transactions import (
    PrivateAVReconstructionStore, PrivateJointAVLatentStore, PrivateSegmentArtifactStore,
    av_fixture, joint_fixture, segment_fixture,
)
from comfyui_h3_context.adapters.av_reconstruction_store import AVStoreError

kind, root = sys.argv[1:]
root = Path(root)
if kind == 'segment':
    store = PrivateSegmentArtifactStore(
        root, policy=segment_fixture._policy(), clock_ms=lambda: 100
    )
elif kind == 'joint':
    store = PrivateJointAVLatentStore(root, policy=joint_fixture._policy(), clock_ms=lambda: 100)
else:
    store = PrivateAVReconstructionStore(root, policy=av_fixture._policy(), clock_ms=lambda: 100)
    try:
        store.recover()
    except AVStoreError as error:
        if error.code == 'transaction_in_progress':
            raise SystemExit(73)
        raise
    raise SystemExit('recovered a live transaction')

marker = store._marker.stat()
flock = fcntl.flock

def announce(fd, operation):
    current = os.fstat(fd)
    if (current.st_dev, current.st_ino) == (marker.st_dev, marker.st_ino):
        print('attempted', flush=True)
    flock(fd, operation)

fcntl.flock = announce
store.recover()
print('recovered', flush=True)
"""


@pytest.mark.parametrize("kind", ("segment", "joint"))
def test_real_recovery_peer_waits_for_store_publication_lease(tmp_path: Path, kind: str) -> None:
    root = tmp_path / "store"
    if kind == "segment":
        marker = PrivateSegmentArtifactStore(
            root, policy=segment_fixture._policy(), clock_ms=lambda: 100
        )._marker
    else:
        marker = PrivateJointAVLatentStore(
            root, policy=joint_fixture._policy(), clock_ms=lambda: 100
        )._marker
    with ExitStack() as lease:
        lease.enter_context(posix_storage_ops.lock_storage_marker(marker))
        with subprocess.Popen(
            [sys.executable, "-E", "-s", "-B", "-c", _RECOVER, kind, str(root)],
            cwd=Path(__file__).resolve().parents[1],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        ) as child:
            try:
                assert child.stdout is not None
                readable, _, _ = select.select([child.stdout], [], [], 10)
                assert readable and child.stdout.readline() == "attempted\n"
                assert select.select([child.stdout], [], [], 0.15)[0] == []
                lease.close()
                stdout, stderr = child.communicate(timeout=10)
                assert (child.returncode, stdout) == (0, "recovered\n"), stderr
            finally:
                if child.poll() is None:
                    child.kill()
                    child.communicate(timeout=5)


def test_real_recovery_peer_refuses_a_live_av_execution_claim(tmp_path: Path) -> None:
    root = tmp_path / "store"
    store = PrivateAVReconstructionStore(root, policy=av_fixture._policy(), clock_ms=lambda: 100)
    transaction = av_fixture._begin(store)
    with store.claim_execution(transaction) as claim:
        handle = av_fixture._receipt(b"live").outputs[0].handle
        lease = store.allocate_output(
            transaction, handle=handle, kind=AVOutputKind.RECONSTRUCTION_FULL, claim=claim
        )
        lease.path.write_bytes(b"live")
        identity = (lease.path.stat().st_dev, lease.path.stat().st_ino)
        child = subprocess.run(
            [sys.executable, "-E", "-s", "-B", "-c", _RECOVER, "av", str(root)],
            cwd=Path(__file__).resolve().parents[1],
            capture_output=True,
            text=True,
            timeout=25,
            check=False,
        )
        assert child.returncode == 73, child.stderr
        assert lease.path.read_bytes() == b"live"
        assert (lease.path.stat().st_dev, lease.path.stat().st_ino) == identity
    store.abort(transaction)
    assert not any((root / "staging").iterdir())
