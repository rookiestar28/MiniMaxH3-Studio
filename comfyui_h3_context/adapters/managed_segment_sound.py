"""A stream copy of a stored segment whose frames hold more sound than it declares.

ComfyUI's save node writes a segment with PyAV. PyAV 19.1.0 leaves the whole duration of the last
AAC frame in the sample table while the file declares the trimmed length, so the certified reader
refuses it. A stream copy made with the pinned ffmpeg declares what the frames hold; no packet
changes, and the derive step then cuts to the exact contribution.
"""

from __future__ import annotations

import hashlib
from decimal import Decimal
from pathlib import Path

from ..core.av_reconstruction import qualified_av_limits, qualified_ffmpeg_capability
from ..core.errors import MediaProcessError
from ..core.safe_paths import _native_io_path
from .av_reconstruction_media import (
    AVMediaAdapterError,
    QualifiedAVMediaAdapter,
    _pin_regular_media,
)
from .av_reconstruction_transport import AVSegmentSource, AVTransportError
from .media_subprocess import (
    CancellationProbe,
    MediaProcessInvocation,
    OwnedOutputLease,
    create_output_lease,
)


def refused_by_the_reader(error: BaseException) -> bool:
    """Whether the derive step refused because its reader could not accept the original file.

    The same outer code without that cause is a bad output of the crop, which a copy cannot help.
    """

    cause = error.__cause__
    return (
        isinstance(error, AVMediaAdapterError)
        and error.code == "media_output_invalid"
        and isinstance(cause, AVMediaAdapterError)
        and cause.code == "inspection_invalid"
    )


class _HeldSegmentSource:
    """The copy, held in memory so that no scratch file outlives the call that made it."""

    def __init__(self, body: bytes) -> None:
        self._body = body
        self._fingerprint = "sha256:" + hashlib.sha256(body).hexdigest()

    @property
    def byte_length(self) -> int:
        return len(self._body)

    @property
    def content_fingerprint(self) -> str:
        return self._fingerprint

    def stream_into(
        self,
        destination: Path,
        *,
        cancellation: CancellationProbe | None = None,
    ) -> tuple[int, str]:
        if cancellation is not None and cancellation.is_cancelled():
            raise AVTransportError("transport_cancelled")
        # IMPORTANT: scratch files are opened through the native operand. A plain path fails on
        # Windows without long paths under a deep user folder. Exclusive, as the store does.
        try:
            with _native_io_path(destination).open("xb") as handle:
                handle.write(self._body)
        except OSError as exc:
            raise AVTransportError("transport_unavailable") from exc
        return self.byte_length, self._fingerprint


def _copy_invocation(
    executable: Path, source: Path, output: OwnedOutputLease
) -> MediaProcessInvocation:
    capability = qualified_ffmpeg_capability()
    limits = qualified_av_limits()
    codecs = tuple(
        dict.fromkeys(
            (
                *capability.video_decoders,
                *capability.audio_decoders,
                *capability.video_encoders,
                *capability.audio_encoders,
            )
        )
    )
    argv = (
        str(executable),
        "-hide_banner",
        "-loglevel",
        "error",
        "-nostdin",
        "-protocol_whitelist",
        "file",
        "-format_whitelist",
        ",".join(capability.demuxers),
        "-codec_whitelist",
        ",".join(codecs),
        "-i",
        str(source),
        "-map",
        "0",
        "-c",
        "copy",
        "-f",
        "mp4",
        "-n",
        str(output.path),
    )
    return MediaProcessInvocation(
        tool="ffmpeg",
        executable=str(executable),
        argv=argv,
        protocol_whitelist=("file",),
        format_whitelist=capability.demuxers,
        codec_whitelist=codecs,
        timeout_seconds=Decimal(limits.process_timeout_ms) / Decimal(1000),
        max_stdout_bytes=limits.max_probe_stdout_bytes,
        max_stderr_bytes=limits.max_process_stderr_bytes,
        output_leases=(output,),
        max_owned_output_bytes=limits.max_input_bytes_per_segment,
    )


def stream_copy_segment(
    adapter: QualifiedAVMediaAdapter,
    source: AVSegmentSource,
    *,
    cancellation: CancellationProbe | None = None,
) -> AVSegmentSource:
    """Copy one verified segment with the pinned ffmpeg and return the copy's bytes."""

    # IMPORTANT: this uses the adapter's private members on purpose. Its file is bound by the
    # renderer certificate, so a public method cannot be added there without certifying again.
    limits = qualified_av_limits()
    if not 1 <= source.byte_length <= limits.max_input_bytes_per_segment:
        raise AVMediaAdapterError("resource_limit")
    if not adapter._process_slots.acquire(blocking=False):
        raise AVMediaAdapterError("resource_limit")
    leases: list[OwnedOutputLease] = []
    try:
        staged = create_output_lease(adapter._scratch_root, suffix=".media")
        leases.append(staged)
        length, fingerprint = source.stream_into(staged.path, cancellation=cancellation)
        if length != source.byte_length or fingerprint != source.content_fingerprint:
            raise AVMediaAdapterError("inspection_stale")
        copied = create_output_lease(adapter._scratch_root, suffix=".mp4")
        leases.append(copied)
        adapter._run_ffmpeg(
            _copy_invocation(adapter._ffmpeg_path, staged.path, copied), cancellation
        )
        with _pin_regular_media(
            copied.path, limits.max_input_bytes_per_segment, cancellation=cancellation
        ):
            body = _native_io_path(copied.path).read_bytes()
        if not body:
            raise AVMediaAdapterError("media_output_invalid")
        return _HeldSegmentSource(body)
    except AVTransportError as exc:
        if exc.code == "transport_cancelled":
            raise AVMediaAdapterError("cancelled") from exc
        raise AVMediaAdapterError("inspection_unavailable") from exc
    except (MediaProcessError, OSError) as exc:
        raise AVMediaAdapterError("media_process_failed") from exc
    finally:
        cleanup_failed = False
        for lease in leases:
            try:
                lease.release()
            except Exception:  # noqa: BLE001 - no private path crosses this seam.
                cleanup_failed = True
        adapter._process_slots.release()
        if cleanup_failed:
            raise AVMediaAdapterError("cleanup_failed")


__all__ = ["refused_by_the_reader", "stream_copy_segment"]
