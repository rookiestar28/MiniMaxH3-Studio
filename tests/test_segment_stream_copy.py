"""A segment whose sound was written by a newer PyAV can be joined.

ComfyUI's save node writes a segment with PyAV. The committed fixture was written by PyAV 19.1.0:
2 s of 64x64 picture at 24 fps and 32 kHz stereo sound whose 64 whole AAC frames hold 65,536
samples while the file declares 64,000. The certified reader refuses such a file, so the assembly
reads one stream copy of the stored bytes instead.

The assembly rows inject the copier, and the copier rows stand in for ffmpeg, so neither needs a
media tool. The rows on the real file need the pinned tool pair named in the environment.
"""

from __future__ import annotations

import hashlib
import logging
import os
import subprocess
from collections.abc import Callable
from dataclasses import replace
from pathlib import Path
from typing import cast

import pytest
from test_av_reconstruction_media import _stub_media_pins
from test_production_import import (
    _assembly_audio,
    _assembly_execute,
    _assembly_runtime,
    _assembly_subject,
    _assembly_successful_low_level_executor,
    _AssemblyClock,
    _AssemblyDerivedLease,
    _AssemblyMediaBridge,
    _AssemblyOriginalSource,
)

from comfyui_h3_context.adapters.av_reconstruction_media import (
    AVMediaAdapterError,
    M26DerivedMediaLease,
    QualifiedAVMediaAdapter,
)
from comfyui_h3_context.adapters.av_reconstruction_transport import (
    AVSegmentSource,
    AVTransportError,
)
from comfyui_h3_context.adapters.m26_production_assembly import (
    M26ProductionAssemblyError,
    M26ProductionAssemblyExecution,
    M26ProductionAssemblyRuntime,
    execute_m26_production_assembly,
)
from comfyui_h3_context.adapters.managed_segment_sound import (
    refused_by_the_reader,
    stream_copy_segment,
)
from comfyui_h3_context.adapters.media_subprocess import (
    CancellationProbe,
    MediaProcessInvocation,
    ProcessCapture,
    ProcessStatus,
    SubprocessMediaRunner,
    create_output_lease,
)
from comfyui_h3_context.adapters.segment_artifact_store import PrivateSegmentArtifactStore
from comfyui_h3_context.core.av_reconstruction import (
    AVRational,
    native_av_target_profile,
    qualified_av_limits,
)
from comfyui_h3_context.core.m26_assembly import mint_m26_assembly_authorization
from comfyui_h3_context.core.production_duration import SegmentationPolicyV1
from comfyui_h3_context.core.production_import import ProductionAutomaticPlanAuthorityV2
from comfyui_h3_context.core.segment_artifacts import SegmentArtifactReceipt

FIXTURE = Path(__file__).parent / "fixtures" / "segment_written_by_pyav_19_1.mp4"
ASSEMBLY_LOGGER = "comfyui_h3_context.adapters.m26_production_assembly"
COPY_WARNING = "production assembly read a stream copy of a segment the reader refused"


def _fingerprint(body: bytes) -> str:
    return "sha256:" + hashlib.sha256(body).hexdigest()


def _chained(code: str, cause: str | None = None) -> AVMediaAdapterError:
    error = AVMediaAdapterError(code)
    if cause is not None:
        error.__cause__ = AVMediaAdapterError(cause)
    return error


def _reader_refusal() -> AVMediaAdapterError:
    return _chained("media_output_invalid", "inspection_invalid")


class _BytesSource:
    """A stored segment; `claimed` makes it claim other bytes than the ones it streams."""

    def __init__(self, body: bytes, *, claimed: bytes | None = None) -> None:
        claim = body if claimed is None else claimed
        self.body = body
        self.byte_length = len(claim)
        self.content_fingerprint = _fingerprint(claim)

    def stream_into(
        self, destination: Path, *, cancellation: CancellationProbe | None = None
    ) -> tuple[int, str]:
        del cancellation
        destination.write_bytes(self.body)
        return len(self.body), _fingerprint(self.body)


class _Cancelled:
    def is_cancelled(self) -> bool:
        return True


# --- which refusal allows a copy
# ----------------------------------------------------------------


def test_the_readers_refusal_of_an_original_is_recognised() -> None:
    assert refused_by_the_reader(_reader_refusal()) is True


@pytest.mark.parametrize(
    "error",
    [
        _chained("media_output_invalid"),
        _chained("media_output_invalid", "inspection_unavailable"),
        _chained("inspection_invalid"),
        _chained("resource_limit", "inspection_invalid"),
        _chained("cancelled"),
        _chained("m26_source_contribution_invalid"),
        RuntimeError("media_output_invalid"),
    ],
)
def test_no_other_failure_is_taken_for_it(error: BaseException) -> None:
    assert refused_by_the_reader(error) is False


# --- the assembly
# ----------------------------------------------------------------


class _StreamCopy:
    """What the injected copier returns for one stored segment."""

    def __init__(self, receipt: SegmentArtifactReceipt) -> None:
        self.receipt = receipt
        self.byte_length = receipt.byte_length + 17
        self.content_fingerprint = _fingerprint(f"copy of {receipt.segment_id}".encode())

    def stream_into(
        self, destination: Path, *, cancellation: CancellationProbe | None = None
    ) -> tuple[int, str]:
        del destination, cancellation
        raise AssertionError("the injected media bridge must own the copy")


class _RefusingBridge(_AssemblyMediaBridge):
    """Refuses the originals of the named segments, and their copies when `copies_too`."""

    def __init__(
        self,
        refused: set[str],
        *,
        copies_too: bool = False,
        error: Callable[[], BaseException] = _reader_refusal,
    ) -> None:
        super().__init__()
        self.refused = refused
        self.copies_too = copies_too
        self.error = error
        self.calls: list[tuple[str, str]] = []

    def derive_m26_input(
        self,
        *,
        segment_id: str,
        original_receipt_fingerprint: str,
        original_source: AVSegmentSource,
        contribution_frames: int,
        contribution_samples: int,
        cancellation: CancellationProbe | None = None,
    ) -> _AssemblyDerivedLease:
        copy = original_source if isinstance(original_source, _StreamCopy) else None
        self.calls.append((segment_id, "original" if copy is None else "copy"))
        if segment_id in self.refused and (copy is None or self.copies_too):
            raise self.error()
        lease = super().derive_m26_input(
            segment_id=segment_id,
            original_receipt_fingerprint=original_receipt_fingerprint,
            original_source=(
                original_source if copy is None else _AssemblyOriginalSource(copy.receipt)
            ),
            contribution_frames=contribution_frames,
            contribution_samples=contribution_samples,
            cancellation=cancellation,
        )
        if copy is not None:
            # The reader describes the file it read: the copy's figures and the copy's sound.
            lease.original_descriptor = replace(
                lease.original_descriptor,
                artifact_output_fingerprint=copy.content_fingerprint,
                artifact_byte_length=copy.byte_length,
                audio=_assembly_audio(contribution_samples + 1_536),
            )
        return lease

    def kinds(self, segment_id: str) -> list[str]:
        return [kind for named, kind in self.calls if named == segment_id]


class _Copier:
    def __init__(self, error: BaseException | None = None) -> None:
        self.error = error
        self.calls: list[tuple[object, AVSegmentSource]] = []

    def __call__(
        self,
        adapter: object,
        source: AVSegmentSource,
        *,
        cancellation: CancellationProbe | None = None,
    ) -> AVSegmentSource:
        del cancellation
        self.calls.append((adapter, source))
        if self.error is not None:
            raise self.error
        assert isinstance(source, _AssemblyOriginalSource)
        return _StreamCopy(source.receipt)


_Subject = tuple[ProductionAutomaticPlanAuthorityV2, object, tuple[SegmentArtifactReceipt, ...]]


def _subject() -> _Subject:
    _context, _proposal, _registry, _projection, authority, sequence, receipts = _assembly_subject(
        SegmentationPolicyV1.FIXED_15
    )
    return authority, sequence, receipts


def _runtime(
    root: Path, bridge: _AssemblyMediaBridge | None = None
) -> M26ProductionAssemblyRuntime:
    runtime, _bridge = _assembly_runtime(
        root, PrivateSegmentArtifactStore(root / "artifacts", clock_ms=lambda: 2_000)
    )
    return runtime if bridge is None else replace(runtime, media_bridge=bridge)


def _execute(
    runtime: M26ProductionAssemblyRuntime,
    subject: _Subject,
    copier: object,
    *,
    source_factory: Callable[[SegmentArtifactReceipt], AVSegmentSource] = _AssemblyOriginalSource,
) -> M26ProductionAssemblyExecution:
    authority, sequence, receipts = subject
    authorization = mint_m26_assembly_authorization(
        authorization_id="m26auth.test.execution",
        automatic_plan=authority,
        generation_sequence=sequence,  # type: ignore[arg-type]
        artifact_receipts=receipts,
        cut_boundary_receipts=authority.cut_boundary_receipts,
        capability=runtime.capability,
        issued_at_ms=1_900,
        expires_at_ms=60_000,
    )
    return execute_m26_production_assembly(
        runtime=runtime,
        transaction_id="m26tx.test.execution",
        authorization=authorization,
        automatic_plan=authority,
        generation_sequence=sequence,  # type: ignore[arg-type]
        artifact_receipts=receipts,
        cut_boundary_receipts=authority.cut_boundary_receipts,
        clock_ms=_AssemblyClock(),
        low_level_executor=_assembly_successful_low_level_executor,
        source_factory=source_factory,
        segment_copier=copier,  # type: ignore[arg-type]
    )


def _copy_warnings(caplog: pytest.LogCaptureFixture) -> list[str]:
    return [
        record.getMessage()
        for record in caplog.records
        if record.name == ASSEMBLY_LOGGER and record.levelno >= logging.WARNING
    ]


def test_an_accepted_segment_is_not_copied_and_gives_the_same_receipt(
    tmp_path: Path, caplog: pytest.LogCaptureFixture
) -> None:
    authority, sequence, receipts = subject = _subject()
    baseline = _assembly_execute(
        runtime=_runtime(tmp_path / "baseline"),
        authority=authority,
        sequence=sequence,  # type: ignore[arg-type]
        receipts=receipts,
        clock=_AssemblyClock(),
    )
    copier = _Copier(AssertionError("an accepted segment was copied"))

    execution = _execute(_runtime(tmp_path / "observed"), subject, copier)

    assert copier.calls == []
    assert execution.assembly_receipt == baseline.assembly_receipt
    assert execution.outer_plan.derived_input_receipts == baseline.outer_plan.derived_input_receipts
    assert _copy_warnings(caplog) == []


def test_a_refused_segment_is_read_from_one_copy_and_keeps_the_stored_identity(
    tmp_path: Path, caplog: pytest.LogCaptureFixture
) -> None:
    _authority, _sequence, receipts = subject = _subject()
    stored = receipts[1]
    bridge = _RefusingBridge({stored.segment_id})
    runtime = _runtime(tmp_path, bridge)
    copier = _Copier()

    execution = _execute(runtime, subject, copier)

    assert len(copier.calls) == 1
    adapter, source = copier.calls[0]
    assert adapter is runtime.low_level_adapter
    assert isinstance(source, _AssemblyOriginalSource) and source.receipt == stored
    for receipt in receipts:
        assert bridge.kinds(receipt.segment_id) == (
            ["original", "copy"] if receipt == stored else ["original"]
        )
    derived = execution.outer_plan.derived_input_receipts
    assert derived[1].original_artifact_receipt_fingerprint == stored.fingerprint
    assert derived[1].original_artifact_output_fingerprint == stored.output_fingerprint
    assert derived[1].original_byte_length == stored.byte_length
    # The decoded counts are the copy's; the other segments keep the stand-in's figure.
    assert derived[1].original_decoded_sample_count == derived[1].audio_crop_end_sample + 1_536
    assert derived[0].original_decoded_sample_count == derived[0].audio_crop_end_sample + 320
    assert _copy_warnings(caplog) == [COPY_WARNING]
    assert stored.segment_id not in caplog.text


def test_every_refused_segment_gets_its_own_copy(
    tmp_path: Path, caplog: pytest.LogCaptureFixture
) -> None:
    _authority, _sequence, receipts = subject = _subject()
    bridge = _RefusingBridge({receipt.segment_id for receipt in receipts})
    copier = _Copier()

    _execute(_runtime(tmp_path, bridge), subject, copier)

    copied = [cast(_AssemblyOriginalSource, source).receipt for _adapter, source in copier.calls]
    assert copied == list(receipts)
    assert _copy_warnings(caplog) == [COPY_WARNING] * len(receipts)


def test_a_copy_the_reader_refuses_too_ends_in_todays_refusal(tmp_path: Path) -> None:
    _authority, _sequence, receipts = subject = _subject()
    bridge = _RefusingBridge({receipts[1].segment_id}, copies_too=True)
    copier = _Copier()

    with pytest.raises(M26ProductionAssemblyError) as caught:
        _execute(_runtime(tmp_path, bridge), subject, copier)

    assert caught.value.code == "assembly_derived_input_failed"
    assert caught.value.inner_code == "media:media_output_invalid"
    assert caught.value.stage == "inputs"
    assert len(copier.calls) == 1
    assert bridge.kinds(receipts[1].segment_id) == ["original", "copy"]
    assert [lease.released for lease in bridge.leases] == [True]


@pytest.mark.parametrize("code", ["cancelled", "media_process_failed", "resource_limit"])
def test_a_copy_that_fails_or_is_cancelled_ends_the_assembly_there(
    tmp_path: Path, code: str
) -> None:
    _authority, _sequence, receipts = subject = _subject()
    bridge = _RefusingBridge({receipts[1].segment_id})
    failure = AVMediaAdapterError(code)

    with pytest.raises(M26ProductionAssemblyError) as caught:
        _execute(_runtime(tmp_path, bridge), subject, _Copier(failure))

    # A cancel during the copy stays a cancel: it is the cause, as a cancel during derive is.
    assert caught.value.__cause__ is failure
    assert caught.value.code == "assembly_derived_input_failed"
    assert caught.value.inner_code == f"media:{code}"
    assert bridge.kinds(receipts[1].segment_id) == ["original"]
    assert [lease.released for lease in bridge.leases] == [True]


@pytest.mark.parametrize(
    ("code", "cause"),
    [
        ("media_output_invalid", None),
        ("media_output_invalid", "inspection_unavailable"),
        ("m26_source_contribution_invalid", None),
        ("resource_limit", None),
        ("cancelled", None),
    ],
)
def test_no_other_derive_failure_is_copied(tmp_path: Path, code: str, cause: str | None) -> None:
    _authority, _sequence, receipts = subject = _subject()
    bridge = _RefusingBridge({receipts[1].segment_id}, error=lambda: _chained(code, cause))
    copier = _Copier()

    with pytest.raises(M26ProductionAssemblyError) as caught:
        _execute(_runtime(tmp_path, bridge), subject, copier)

    assert caught.value.code == "assembly_derived_input_failed"
    assert caught.value.inner_code == f"media:{code}"
    assert copier.calls == []
    assert bridge.kinds(receipts[1].segment_id) == ["original"]


class _OtherFingerprint(_AssemblyOriginalSource):
    @property
    def content_fingerprint(self) -> str:
        return _fingerprint(b"other stored bytes")


class _OtherLength(_AssemblyOriginalSource):
    @property
    def byte_length(self) -> int:
        return self.receipt.byte_length - 1


@pytest.mark.parametrize("mismatched", [_OtherFingerprint, _OtherLength])
def test_stored_bytes_that_do_not_match_the_receipt_are_never_copied(
    tmp_path: Path, mismatched: type[_AssemblyOriginalSource]
) -> None:
    _authority, _sequence, receipts = subject = _subject()
    stored = receipts[1]
    bridge = _RefusingBridge({stored.segment_id})
    copier = _Copier()

    with pytest.raises(M26ProductionAssemblyError) as caught:
        _execute(
            _runtime(tmp_path, bridge),
            subject,
            copier,
            source_factory=lambda receipt: (
                mismatched(receipt) if receipt == stored else _AssemblyOriginalSource(receipt)
            ),
        )

    assert caught.value.code == "assembly_derived_input_failed"
    assert caught.value.inner_code == "media:media_output_invalid"
    assert copier.calls == []


def test_a_copier_that_cannot_be_called_is_refused_before_any_work(tmp_path: Path) -> None:
    subject = _subject()
    bridge = _RefusingBridge(set())

    with pytest.raises(M26ProductionAssemblyError) as caught:
        _execute(_runtime(tmp_path, bridge), subject, None)

    assert caught.value.code == "assembly_predecessor_type"
    assert bridge.calls == []


# --- the copy, with ffmpeg stood in
# ----------------------------------------------------------------


class _FakeFfmpeg:
    def __init__(
        self,
        *,
        output: bytes = b"copied segment bytes",
        status: ProcessStatus = ProcessStatus.SUCCEEDED,
        error: BaseException | None = None,
    ) -> None:
        self.output = output
        self.status = status
        self.error = error
        self.invocations: list[MediaProcessInvocation] = []
        self.read: list[bytes] = []

    def __call__(
        self, invocation: MediaProcessInvocation, cancellation: object = None
    ) -> ProcessCapture:
        del cancellation
        self.invocations.append(invocation)
        self.read.append(Path(invocation.argv[invocation.argv.index("-i") + 1]).read_bytes())
        if self.error is not None:
            raise self.error
        succeeded = self.status is ProcessStatus.SUCCEEDED
        if succeeded:
            invocation.output_leases[0].path.write_bytes(self.output)
        return ProcessCapture(
            status=self.status,
            stdout=b"",
            stderr=b"private diagnostic must not escape",
            exit_code=0 if succeeded else 1,
        )


def _stubbed_adapter(
    root: Path, monkeypatch: pytest.MonkeyPatch, ffmpeg: _FakeFfmpeg
) -> QualifiedAVMediaAdapter:
    tools = tuple((root / name).resolve() for name in ("ffmpeg.exe", "ffprobe.exe"))
    for tool in tools:
        tool.write_bytes(b"synthetic media tool")
    _stub_media_pins(monkeypatch)
    monkeypatch.setattr(SubprocessMediaRunner, "run", ffmpeg)
    return QualifiedAVMediaAdapter(
        ffmpeg_path=tools[0],
        ffprobe_path=tools[1],
        scratch_root=(root / "scratch").resolve(),
        clock_ms=lambda: 100,
    )


def _scratch_entries(root: Path) -> list[str]:
    scratch = root / "scratch"
    return sorted(item.name for item in scratch.iterdir()) if scratch.exists() else []


def _free_slots(adapter: QualifiedAVMediaAdapter) -> int:
    taken = 0
    while adapter._process_slots.acquire(blocking=False):
        taken += 1
    for _ in range(taken):
        adapter._process_slots.release()
    return taken


def test_the_copy_is_one_stream_copy_held_in_memory(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    ffmpeg = _FakeFfmpeg()
    adapter = _stubbed_adapter(tmp_path, monkeypatch, ffmpeg)
    free = _free_slots(adapter)

    copy = stream_copy_segment(adapter, _BytesSource(b"stored segment bytes"))

    assert ffmpeg.read == [b"stored segment bytes"]
    assert len(ffmpeg.invocations) == 1
    argv = ffmpeg.invocations[0].argv
    source_at = argv.index("-i") + 1
    assert argv[0] == str((tmp_path / "ffmpeg.exe").resolve())
    assert argv[source_at + 1 : source_at + 5] == ("-map", "0", "-c", "copy")
    assert argv[argv.index("-protocol_whitelist") + 1] == "file"
    assert argv[-1] != argv[source_at]
    # No scratch file outlives the call, and the copy still streams afterwards.
    assert _scratch_entries(tmp_path) == []
    assert _free_slots(adapter) == free
    assert isinstance(copy, AVSegmentSource)
    assert copy.byte_length == len(ffmpeg.output)
    assert copy.content_fingerprint == _fingerprint(ffmpeg.output)
    destination = tmp_path / "streamed.mp4"
    assert copy.stream_into(destination) == (copy.byte_length, copy.content_fingerprint)
    assert destination.read_bytes() == ffmpeg.output
    with pytest.raises(AVTransportError) as cancelled:
        copy.stream_into(tmp_path / "cancelled.mp4", cancellation=_Cancelled())
    assert cancelled.value.code == "transport_cancelled"


@pytest.mark.parametrize(
    ("ffmpeg", "code"),
    [
        (_FakeFfmpeg(status=ProcessStatus.FAILED), "media_process_failed"),
        (_FakeFfmpeg(status=ProcessStatus.CANCELLED), "cancelled"),
        (_FakeFfmpeg(status=ProcessStatus.TIMED_OUT), "timed_out"),
        (_FakeFfmpeg(error=OSError("private path")), "media_process_failed"),
        (_FakeFfmpeg(output=b""), None),
    ],
    ids=["failed", "cancelled", "timed-out", "spawn-error", "empty-output"],
)
def test_no_scratch_file_or_slot_is_left_when_the_copy_fails(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    ffmpeg: _FakeFfmpeg,
    code: str | None,
) -> None:
    adapter = _stubbed_adapter(tmp_path, monkeypatch, ffmpeg)
    free = _free_slots(adapter)

    with pytest.raises(AVMediaAdapterError) as caught:
        stream_copy_segment(adapter, _BytesSource(b"stored segment bytes"))

    if code is not None:
        assert caught.value.code == code
    assert _scratch_entries(tmp_path) == []
    assert _free_slots(adapter) == free


def test_bytes_other_than_the_claimed_ones_never_reach_ffmpeg(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    ffmpeg = _FakeFfmpeg()
    adapter = _stubbed_adapter(tmp_path, monkeypatch, ffmpeg)

    with pytest.raises(AVMediaAdapterError) as caught:
        stream_copy_segment(adapter, _BytesSource(b"swapped bytes", claimed=b"stored bytes"))

    assert caught.value.code == "inspection_stale"
    assert ffmpeg.invocations == []
    assert _scratch_entries(tmp_path) == []


class _CancelledWhileStreaming(_BytesSource):
    def stream_into(
        self, destination: Path, *, cancellation: CancellationProbe | None = None
    ) -> tuple[int, str]:
        del destination, cancellation
        raise AVTransportError("transport_cancelled")


@pytest.mark.parametrize("while_streaming", [True, False], ids=["streaming", "before-ffmpeg"])
def test_a_cancel_around_the_copy_stays_a_cancel(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, while_streaming: bool
) -> None:
    ffmpeg = _FakeFfmpeg()
    adapter = _stubbed_adapter(tmp_path, monkeypatch, ffmpeg)
    source = (_CancelledWhileStreaming if while_streaming else _BytesSource)(b"stored bytes")

    with pytest.raises(AVMediaAdapterError) as caught:
        stream_copy_segment(adapter, source, cancellation=_Cancelled())

    assert caught.value.code == "cancelled"
    assert ffmpeg.invocations == []
    assert _scratch_entries(tmp_path) == []


def test_a_busy_adapter_stages_nothing(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    ffmpeg = _FakeFfmpeg()
    adapter = _stubbed_adapter(tmp_path, monkeypatch, ffmpeg)
    taken = 0
    while adapter._process_slots.acquire(blocking=False):
        taken += 1
    try:
        with pytest.raises(AVMediaAdapterError) as caught:
            stream_copy_segment(adapter, _BytesSource(b"stored bytes"))
    finally:
        for _ in range(taken):
            adapter._process_slots.release()

    assert caught.value.code == "resource_limit"
    assert ffmpeg.invocations == []
    assert _scratch_entries(tmp_path) == []


# --- the real file, with the pinned tools
# ----------------------------------------------------------------


def _real_adapter(root: Path) -> tuple[QualifiedAVMediaAdapter, Path]:
    for prefix in ("H3_CONTEXT_AUTHORIZED", "H3_STREAM_COPY"):
        ffmpeg = os.environ.get(f"{prefix}_FFMPEG_PATH")
        ffprobe = os.environ.get(f"{prefix}_FFPROBE_PATH")
        if ffmpeg and ffprobe:
            break
    else:
        pytest.skip("exact authorized media tool paths were not explicitly supplied")
    executable = Path(ffmpeg).resolve(strict=True)
    adapter = QualifiedAVMediaAdapter(
        ffmpeg_path=executable,
        ffprobe_path=Path(ffprobe).resolve(strict=True),
        scratch_root=(root / "scratch").resolve(),
        clock_ms=lambda: 1,
    )
    return adapter, executable


def _derive(
    adapter: QualifiedAVMediaAdapter, source: AVSegmentSource, name: str
) -> M26DerivedMediaLease:
    """The whole 2 s of the fixture, as the assembly asks for a segment's contribution."""

    return adapter.derive_m26_input(
        segment_id=f"segment.{name}",
        original_receipt_fingerprint=_fingerprint(name.encode()),
        original_source=source,
        contribution_frames=48,
        contribution_samples=64_000,
    )


def _packets(ffmpeg: Path, media: Path, stream: str) -> bytes:
    command = [str(ffmpeg), "-hide_banner", "-loglevel", "error", "-nostdin", "-i", str(media)]
    command.extend(("-map", stream, "-c", "copy", "-f", "md5", "-"))
    return subprocess.run(command, check=True, capture_output=True, timeout=60).stdout


def test_the_reader_refuses_the_file_as_the_newer_pyav_wrote_it(tmp_path: Path) -> None:
    adapter, _ffmpeg = _real_adapter(tmp_path)

    with pytest.raises(AVMediaAdapterError) as caught:
        _derive(adapter, _BytesSource(FIXTURE.read_bytes()), "one")

    assert refused_by_the_reader(caught.value)
    assert _scratch_entries(tmp_path) == []


def test_its_stream_copy_is_derived_to_the_exact_contribution(tmp_path: Path) -> None:
    adapter, ffmpeg = _real_adapter(tmp_path)

    copy = stream_copy_segment(adapter, _BytesSource(FIXTURE.read_bytes()))
    copied = tmp_path / "copy.mp4"
    copy.stream_into(copied)
    # A stream copy changes no packet of either track.
    for stream in ("0:v:0", "0:a:0"):
        assert _packets(ffmpeg, copied, stream) == _packets(ffmpeg, FIXTURE, stream)
    lease = _derive(adapter, copy, "one")
    try:
        original = lease.original_descriptor
        assert original.video is not None and original.audio is not None
        assert original.video.decoded_frame_count == 48
        # 63 frames of 1024: the stream holds 64 packets and the first is encoder priming, which
        # the edit list skips. The fixture itself decodes to the same count.
        assert original.audio.decoded_sample_count == 64_512
        derived = lease.inspect(
            segment_id="segment.one", derived_receipt_fingerprint=_fingerprint(b"derived.one")
        )
        assert derived.video is not None and derived.audio is not None
        assert derived.video.decoded_frame_count == 48
        assert derived.audio.decoded_sample_count == 64_000
    finally:
        lease.release()
    assert _scratch_entries(tmp_path) == []


def test_two_such_segments_join_with_exact_frame_and_sample_counts(tmp_path: Path) -> None:
    adapter, _ffmpeg = _real_adapter(tmp_path)
    inputs: list[Path] = []
    for name in ("one", "two"):
        lease = _derive(
            adapter, stream_copy_segment(adapter, _BytesSource(FIXTURE.read_bytes())), name
        )
        try:
            inputs.append(tmp_path / f"{name}.mp4")
            lease.source.stream_into(inputs[-1])
        finally:
            lease.release()
    output = create_output_lease(tmp_path / "outputs", suffix=".mp4")
    try:
        adapter._run_ffmpeg(
            adapter._aggregate_invocation(
                tuple(inputs),
                output,
                64 * 1024 * 1024,
                expected_frames=96,
                expected_samples=128_000,
                segment_frames=(48, 48),
                segment_samples=(64_000, 64_000),
                target_profile=native_av_target_profile(64, 64),
            ),
            None,
        )
        joined = adapter._inspect_staged_output(
            output,
            segment_id="reconstruction.aggregate",
            authority_fingerprint=_fingerprint(b"aggregate"),
            maximum_bytes=64 * 1024 * 1024,
            maximum_duration_ms=qualified_av_limits().max_total_duration_ms,
            cancellation=None,
        )
    finally:
        output.release()
    assert joined.video is not None and joined.audio is not None
    assert joined.video.decoded_frame_count == 96
    assert joined.audio.decoded_sample_count == 128_000
    assert joined.video.end_time.fraction == joined.audio.end_time.fraction
    assert joined.video.frame_rate == AVRational(24, 1)


@pytest.mark.parametrize("damage", ["truncated", "foreign"])
def test_a_damaged_or_foreign_file_still_yields_no_segment(tmp_path: Path, damage: str) -> None:
    adapter, _ffmpeg = _real_adapter(tmp_path)
    body = FIXTURE.read_bytes()
    damaged = body[: len(body) * 3 // 5] if damage == "truncated" else b"not a media file\n" * 64

    # Either the copy refuses it or the derive step refuses the copy; no lease comes out.
    with pytest.raises(AVMediaAdapterError):
        _derive(adapter, stream_copy_segment(adapter, _BytesSource(damaged)), "one")

    assert _scratch_entries(tmp_path) == []


def test_the_copys_scratch_files_are_opened_through_the_native_operand(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from comfyui_h3_context.adapters import managed_segment_sound as subject

    opened: list[Path] = []

    def native(path: Path) -> Path:
        opened.append(path)
        return path

    adapter = _stubbed_adapter(tmp_path, monkeypatch, _FakeFfmpeg())
    monkeypatch.setattr(subject, "_native_io_path", native)
    copy = stream_copy_segment(adapter, _BytesSource(b"stored segment bytes"))
    destination = tmp_path / "streamed.mp4"
    copy.stream_into(destination)

    # The read of ffmpeg's output and the write of the staged copy, in that order.
    assert [path.suffix for path in opened] == [".mp4", ".mp4"]
    assert opened[-1] == destination
    # The staged copy is created, never written over.
    with pytest.raises(AVTransportError) as existing:
        copy.stream_into(destination)
    assert existing.value.code == "transport_unavailable"
