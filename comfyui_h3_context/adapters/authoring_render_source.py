"""Private source-origin claims and source-authoritative Authoring initialization."""

from __future__ import annotations

import hashlib
import logging
import math
import secrets
import threading
import time
from collections.abc import Callable, Iterator, Mapping
from contextlib import contextmanager
from contextvars import ContextVar
from dataclasses import dataclass, field, replace
from enum import Enum
from pathlib import Path
from typing import TYPE_CHECKING, NoReturn, SupportsIndex, cast

from ..core.authoring_reference_conversion_protocol import ConversionSourceError
from ..core.canonical import canonical_fingerprint
from ..core.composition_contract import (
    PublicAsset,
    PublicCompositionSnapshot,
    Rational,
    TimingLandmark,
    composition_contract_fingerprint,
)
from ..core.nle_authoring_contract import (
    NleAuthoringState,
    adapt_legacy_authoring_projection_to_nle_state,
    materialize_render_snapshot,
)
from ..core.render_planner import (
    FONT_FACTS_SCHEMA,
    PRIVATE_SOURCE_FACTS_MANIFEST_SCHEMA,
    SOURCE_CURRENTNESS_SCHEMA,
    FontTitleBindingFact,
    PackagedFontFacts,
    PrivateSourceFact,
    PrivateSourceFactsManifest,
    RenderPlanV1,
    SourceCurrentnessConfirmation,
    SourceCurrentnessToken,
    packaged_font_facts_fingerprint,
    plan_render,
    private_source_manifest_fingerprint,
    revalidate_render_plan_currentness,
    source_facts_fingerprint,
)
from .authoring_fonts import (
    AuthoringFontError,
    PackagedFontManifest,
    load_packaged_font_manifest,
    require_text_coverage,
)
from .authoring_image_source import IMAGE_SOURCE_PROFILE, OwnedImageSource
from .authoring_source_binding import (
    AuthoringSourceBindingError,
    AuthoringSourceBindingReceipt,
    _ConvertedReferenceMedia,
    _PathBackedAuthoringVideoSource,
    claim_transferred_authoring_source,
)

if TYPE_CHECKING:
    from .authoring_generated_source import GeneratedAuthoringVideoSource
    from .authoring_video_facts import AuthoringVideoFacts
    from .av_reconstruction_media import QualifiedAVMediaAdapter, ReferenceInputWhitelists
    from .media_subprocess import CancellationProbe
    from .retained_asset_use import RetainedVideoSource

_LOGGER = logging.getLogger(__name__)

_CLAIM_PROBE_SECONDS = 30.0
# IMPORTANT: the authoring action runs under the host's 60 s fetch limit and claims up to three
# reference videos one after another, so one preparation shares this budget.
_PREPARATION_BUDGET_SECONDS = 45.0
# The only probe refusals a converted copy can cure.
_CONVERTIBLE_FACTS_CODES = frozenset({"video_facts_unsupported", "video_facts_unavailable"})


def _reference_size_or_length_code(path: Path | None) -> str:
    """Name a `resource_limit` refusal: a file over the copy cap, else a clip over the bound."""

    from .av_reconstruction_media import _PREVIEW_MAX_SOURCE_BYTES

    try:
        if path is not None and path.stat().st_size > _PREVIEW_MAX_SOURCE_BYTES:
            return "reference_copy_too_large"
    except OSError:
        pass
    return "reference_too_long"


def _reference_input_whitelists() -> ReferenceInputWhitelists:
    """The conversion's own input whitelists (D8); the qualified capability is never widened."""

    from ..core.authoring_reference_input import (
        REFERENCE_INPUT_AUDIO_DECODERS,
        REFERENCE_INPUT_DEMUXERS,
        REFERENCE_INPUT_VIDEO_DECODERS,
    )
    from .av_reconstruction_media import ReferenceInputWhitelists

    return ReferenceInputWhitelists(
        demuxers=REFERENCE_INPUT_DEMUXERS,
        video_decoders=REFERENCE_INPUT_VIDEO_DECODERS,
        audio_decoders=REFERENCE_INPUT_AUDIO_DECODERS,
    )


def _reference_refusal_code(path: Path | None, code: str, head: bytes = b"") -> str | None:
    """The closed reference refusal a probe refusal code names, or `None` to keep the code."""

    if code == "resource_limit":
        return _reference_size_or_length_code(path)
    if code == "media_process_failed":
        # The probe runs under the reference input whitelists; the one shared function names the
        # cause, so capture and this claim never disagree about the same file.
        from ..core.authoring_reference_input import reference_probe_refusal_code

        return reference_probe_refusal_code(head)
    return None


def _refuse_reference_over_the_bound(probe_payload: bytes) -> int | None:
    """Refuse a clip over the per-asset bound from the probe answer, before any conversion.

    CRITICAL: this reads the frame list the converter's own probe already produced, so the early
    refusal costs no extra process. A clip over the bound would otherwise be converted for
    seconds and then refused by the facts parser with the same answer. A payload this cannot read
    is left to the conversion, which keeps its own refusal. It returns the clip's span in
    milliseconds, the divisor of the conversion job's progress, or `None` when it is unknown.
    """

    import json
    from fractions import Fraction

    from ..core.av_reconstruction import qualified_av_limits
    from ..core.composition_contract import MAX_LANDMARKS_PER_ASSET

    try:
        document = json.loads(probe_payload)
        video = next(row for row in document["streams"] if row["codec_type"] == "video")
        numerator, denominator = (int(part) for part in str(video["time_base"]).split("/"))
        rows = [
            row
            for row in document["frames"]
            if row.get("media_type") == "video" and row.get("stream_index") == video["index"]
        ]
        if len(rows) > MAX_LANDMARKS_PER_ASSET:
            raise AuthoringSourceBindingError("reference_too_long")
        if rows:
            first = min(int(row["pts"]) for row in rows)
            last = max(int(row["pts"]) + int(row["duration"]) for row in rows)
            span_ms = Fraction(last - first) * numerator * 1000 / denominator
            if span_ms > qualified_av_limits().max_duration_ms_per_segment:
                raise AuthoringSourceBindingError("reference_too_long")
            return math.ceil(span_ms)
    except (KeyError, StopIteration, TypeError, ValueError, ZeroDivisionError):
        return None
    return None


@dataclass(frozen=True, slots=True)
class ReferenceConversionRun:
    """The conversion job's hooks: the only way a claim may start an FFmpeg conversion.

    CRITICAL: outside `reference_conversion_run` a source that needs conversion is refused with
    `reference_conversion_required` and no conversion process starts. A request that converted
    inline would hold the host's 60 s fetch window for a clip that takes minutes (three sources,
    1080p60, 4K); the job exists so that no request waits for FFmpeg. Never default `run` to a
    value that converts: the request path must keep refusing.
    """

    cancellation: CancellationProbe
    # Progress of the source being converted, in basis points (0..10000).
    report: Callable[[int], None]


_CONVERSION_RUN: ContextVar[ReferenceConversionRun | None] = ContextVar(
    "h3_reference_conversion_run", default=None
)


@contextmanager
def reference_conversion_run(run: ReferenceConversionRun) -> Iterator[None]:
    """Let claims made inside this block convert a refused reference video, with these hooks."""

    token = _CONVERSION_RUN.set(run)
    try:
        yield
    finally:
        _CONVERSION_RUN.reset(token)


_PROGRESS_POLL_SECONDS = 0.5
_PROGRESS_TAIL_BYTES = 4096


def _watch_conversion_progress(
    path: Path, span_ms: int | None, run: ReferenceConversionRun, stop: threading.Event
) -> None:
    """Report the conversion's progress until `stop`; a failed read or report ends the watch."""

    if span_ms is None:
        return
    last = -1
    while not stop.wait(_PROGRESS_POLL_SECONDS):
        value = _read_progress_basis_points(path, span_ms)
        if value is None or value <= last:
            continue
        last = value
        try:
            run.report(value)
        except Exception:  # noqa: BLE001 - a reporting failure must never fail the conversion
            return


def _read_progress_basis_points(path: Path, span_ms: int) -> int | None:
    """The newest `out_time_us` of an FFmpeg `-progress` file against the clip span, or `None`."""

    try:
        with path.open("rb") as handle:
            size = handle.seek(0, 2)
            handle.seek(max(0, size - _PROGRESS_TAIL_BYTES))
            tail = handle.read(_PROGRESS_TAIL_BYTES).decode("ascii", "replace")
    except OSError:
        return None
    value: int | None = None
    for line in tail.splitlines():
        name, _, text = line.partition("=")
        if name == "out_time_us" and text.strip().isdecimal():
            value = int(text)
    if value is None or span_ms <= 0:
        return None
    # IMPORTANT: 10,000 is reported only by the job after the copy is attached; a running
    # conversion never reads as finished, so a late write cannot show a full bar early.
    return max(0, min(9_999, value * 10_000 // (span_ms * 1_000)))


class SourceOrigin(str, Enum):
    CONTEXT_VIDEO = "context_video"
    RUNTIME_IMAGE = "runtime_image"
    GENERATED = "generated"


class _OpaqueClaim:
    __slots__ = ()

    def __copy__(self) -> NoReturn:
        raise TypeError("private source claims are not copyable")

    def __deepcopy__(self, _memo: object) -> NoReturn:
        raise TypeError("private source claims are not copyable")

    def __reduce_ex__(self, _protocol: SupportsIndex) -> NoReturn:
        raise TypeError("private source claims are not serializable")


def _require_verification_deadline(deadline: float) -> None:
    if type(deadline) is not float or not math.isfinite(deadline):
        raise AuthoringSourceBindingError("source_deadline_invalid")
    if time.monotonic() >= deadline:
        raise AuthoringSourceBindingError("source_timeout")


def _read_image_source_fingerprint(source: OwnedImageSource, deadline: float) -> str:
    _require_verification_deadline(deadline)
    pixels = source.read_bytes()
    digest = hashlib.sha256()
    digest.update(f"{IMAGE_SOURCE_PROFILE}:{source.width}:{source.height}:".encode("ascii"))
    digest.update(pixels)
    _require_verification_deadline(deadline)
    return "sha256:" + digest.hexdigest()


def _read_path_source_fingerprint(
    source: _PathBackedAuthoringVideoSource,
    deadline: float,
) -> str:
    _require_verification_deadline(deadline)
    path, original_path = source.media_path, source._path
    if not source.current() or path is None or original_path is None:
        raise AuthoringSourceBindingError("source_stale")
    original = source.original_fingerprint
    if original is not None:
        # CRITICAL: the claim speaks for the converted copy. Hash the admitted original as well, or
        # a replaced original with restored size and time would still verify.
        if _read_path_hash(original_path, source._maximum_bytes, deadline) != original:
            raise AuthoringSourceBindingError("source_replaced")
    return _read_path_hash(path, source._maximum_bytes, deadline)


def _read_path_hash(path: Path, maximum_bytes: int, deadline: float) -> str:
    from .av_reconstruction_media import AVMediaAdapterError, _read_regular_media_body

    body: bytearray | None = None
    try:
        body, fingerprint = _read_regular_media_body(
            path,
            maximum_bytes,
            deadline=deadline,
        )
        _require_verification_deadline(deadline)
        return fingerprint
    except AVMediaAdapterError as exc:
        if exc.code in {"preview_deadline", "preview_timeout", "process_timeout"}:
            raise AuthoringSourceBindingError("source_timeout") from None
        raise AuthoringSourceBindingError("source_stale") from None
    finally:
        if body is not None:
            body.clear()


def _read_generated_source_fingerprint(
    source: GeneratedAuthoringVideoSource | RetainedVideoSource, deadline: float
) -> str:
    from .authoring_generated_source import GeneratedAuthoringVideoSource
    from .av_reconstruction_media import AVMediaAdapterError, _read_regular_media_body

    _require_verification_deadline(deadline)
    # A confirmation proves the stored artifact's content here, exactly once; every other
    # currentness question about this source is answered from the identity this records.
    from .retained_asset_use import RetainedVideoSource

    if (
        type(source) not in {GeneratedAuthoringVideoSource, RetainedVideoSource}
        or not source.verify_artifact()
    ):
        raise AuthoringSourceBindingError("source_stale")
    body: bytearray | None = None
    try:
        body, fingerprint = _read_regular_media_body(
            source.lease.path,
            # The admitted lease may be a color/timestamp-normalized copy; its own
            # probed byte bound guards the read while Production retains the raw receipt.
            source.facts.byte_length,
            deadline=deadline,
        )
        _require_verification_deadline(deadline)
        return fingerprint
    except AVMediaAdapterError as exc:
        if exc.code in {"preview_deadline", "preview_timeout", "process_timeout"}:
            raise AuthoringSourceBindingError("source_timeout") from None
        raise AuthoringSourceBindingError("source_stale") from None
    finally:
        if body is not None:
            body.clear()


@dataclass(frozen=True, slots=True, repr=False)
class _AuthoringSourceVerification(_OpaqueClaim):
    """One factory-minted byte verifier with no origin visible to downstream consumers."""

    expected_fingerprint: str
    _current: Callable[[], bool] = field(repr=False)
    _read_fingerprint: Callable[[float], str] = field(repr=False)

    def current(self) -> bool:
        return self._current()

    def confirm(self, deadline: float) -> None:
        _require_verification_deadline(deadline)
        if not self.current():
            raise AuthoringSourceBindingError("source_stale")
        observed = self._read_fingerprint(deadline)
        # CRITICAL: stat identity alone cannot prove current bytes. Recheck the factory authority
        # after the bounded read, then require its captured content hash before plan handoff.
        if not self.current():
            raise AuthoringSourceBindingError("source_stale")
        _require_verification_deadline(deadline)
        if observed != self.expected_fingerprint:
            raise AuthoringSourceBindingError("source_replaced")


def _mint_source_verification(
    source: object,
    expected_fingerprint: str,
) -> _AuthoringSourceVerification:
    if type(source) is OwnedImageSource:
        return _AuthoringSourceVerification(
            expected_fingerprint,
            source.current,
            lambda deadline: _read_image_source_fingerprint(source, deadline),
        )
    if type(source) is _PathBackedAuthoringVideoSource:
        return _AuthoringSourceVerification(
            expected_fingerprint,
            source.current,
            lambda deadline: _read_path_source_fingerprint(source, deadline),
        )
    from .authoring_generated_source import GeneratedAuthoringVideoSource
    from .retained_asset_use import RetainedVideoSource

    if type(source) in {GeneratedAuthoringVideoSource, RetainedVideoSource}:
        owned = cast("GeneratedAuthoringVideoSource | RetainedVideoSource", source)
        return _AuthoringSourceVerification(
            expected_fingerprint,
            owned.current,
            lambda deadline: _read_generated_source_fingerprint(owned, deadline),
        )
    raise AuthoringSourceBindingError("source_origin_unregistered")


@dataclass(frozen=True, slots=True, repr=False)
class AuthoringRenderSourceClaim(_OpaqueClaim):
    """An origin-neutral consumer contract minted only by the registered factories below."""

    asset: PublicAsset
    origin: SourceOrigin
    generation: int
    source_fingerprint: str
    source_facts_fingerprint: str
    source_profile_fingerprint: str
    color_facts_fingerprint: str
    currentness_token: str
    byte_count: int
    width: int
    height: int
    duration_milliseconds: int | None
    _verification: _AuthoringSourceVerification = field(repr=False)
    _receipt: AuthoringSourceBindingReceipt = field(repr=False)
    # The facts probed for exactly `source_fingerprint`; a VIDEO origin keeps them so that a
    # derivative of the same verified content does not probe the source again.
    _video_facts: AuthoringVideoFacts | None = field(default=None, repr=False)

    def current(self) -> bool:
        return (
            not self._receipt.released
            and self._receipt.generation == self.generation
            and self._verification.current()
        )

    def verify_currentness(self, deadline: float) -> None:
        if not self.current():
            raise AuthoringSourceBindingError("source_stale")
        self._verification.confirm(deadline)
        if not self.current():
            raise AuthoringSourceBindingError("source_stale")

    def __repr__(self) -> str:
        return "<AuthoringRenderSourceClaim opaque>"


def _reference_video_facts(
    source: _PathBackedAuthoringVideoSource,
    adapter: QualifiedAVMediaAdapter,
    deadline: float,
) -> AuthoringVideoFacts:
    """Probe the source's media; convert a refused reference video into a private copy, once."""

    from .authoring_video_facts import AuthoringVideoFactsError, probe_authoring_video_facts

    if not source.conversion_lock.acquire(timeout=max(0.0, deadline - time.monotonic())):
        raise AuthoringSourceBindingError("source_timeout")
    try:
        path = source.media_path
        if path is None:
            raise AuthoringSourceBindingError("source_stale")
        try:
            return probe_authoring_video_facts(path, adapter, deadline)
        except AuthoringVideoFactsError as refusal:
            if time.monotonic() >= deadline:
                raise AuthoringSourceBindingError("source_timeout") from None
            if source.original_fingerprint is not None:
                raise
            # IMPORTANT: `media_process_failed` is not refused here any more. The qualified probe
            # cannot read Matroska or WebM, nor a codec beyond its own list; the conversion's
            # probe reads the wider reference input and names the refusal (codec or container).
            # CRITICAL: the facts parser answers `resource_limit` for a clip over the bound AND
            # for a file with more than the two admitted streams (a phone clip with a timecode or
            # metadata track), so the code alone cannot say "too long". Only a file over the copy
            # cap is refused here; any other `resource_limit` goes to the conversion, whose own
            # probe and early check tell a long clip (refused before converting) from a clip
            # that merely carries extra streams (converted to the two admitted ones).
            if refusal.code == "resource_limit":
                if _reference_size_or_length_code(path) == "reference_copy_too_large":
                    raise AuthoringSourceBindingError("reference_copy_too_large") from None
            # IMPORTANT: admission is decided by what the probe reads, never by the file name; a
            # misnamed file and a `.mov` take the same road. Only a convertible refusal converts.
            elif refusal.code not in _CONVERTIBLE_FACTS_CODES | {"media_process_failed"}:
                raise
            run = _CONVERSION_RUN.get()
            facts = _convert_reference_video(source, adapter, deadline, run)
            if facts is None:
                if run is not None and not run.cancellation.is_cancelled():
                    raise AuthoringSourceBindingError("reference_conversion_failed") from None
                raise
            return facts
    finally:
        source.conversion_lock.release()


def _convert_reference_video(
    source: _PathBackedAuthoringVideoSource,
    adapter: QualifiedAVMediaAdapter,
    deadline: float,
    run: ReferenceConversionRun | None,
) -> AuthoringVideoFacts | None:
    """Attach a converted private copy and return its facts; `None` keeps the first refusal.

    The original is only read. The conversion's input is a private copy hashed while it was taken,
    so the attached output derives from exactly the hashed bytes. Without a `run` the clip is
    probed and its early refusals apply, then `reference_conversion_required` ends the call
    before any conversion process starts.
    """

    from .authoring_video_facts import probe_authoring_video_facts
    from .av_reconstruction_media import (
        _PREVIEW_MAX_SOURCE_BYTES,
        AVMediaAdapterError,
        _read_regular_media_body,
        hdr_or_wide_gamut_source,
        oversize_source,
        square_pixel_source,
        standard_definition_source,
        unspecified_colour_fields,
    )
    from .media_subprocess import OwnedOutputLease, create_output_lease
    from .segment_artifact_store import _write_new_file

    leases: list[OwnedOutputLease] = []
    attached: OwnedOutputLease | None = None
    try:
        original_path = source._path
        if original_path is None:
            raise AuthoringSourceBindingError("source_stale")
        staged = create_output_lease(adapter._scratch_root, suffix=".mp4")
        leases.append(staged)
        output = create_output_lease(adapter._scratch_root, suffix=".mp4")
        leases.append(output)
        # The probe and the converter refuse a larger source, so it is not read to the end either.
        body, original = _read_regular_media_body(
            original_path,
            min(source._maximum_bytes, _PREVIEW_MAX_SOURCE_BYTES),
            deadline=deadline,
        )
        from ..core.authoring_reference_input import REFERENCE_SNIFF_BYTES

        head = bytes(body[:REFERENCE_SNIFF_BYTES])
        try:
            _write_new_file(staged.path, bytes(body))
        finally:
            body.clear()
        reference_input = _reference_input_whitelists()
        try:
            payload = adapter.probe_authoring_video_source(
                source_path=staged.path, deadline=deadline, reference_input=reference_input
            ).probe_payload
        except AVMediaAdapterError as exc:
            closed = _reference_refusal_code(original_path, exc.code, head)
            if closed is not None:
                raise AuthoringSourceBindingError(closed) from None
            raise
        span_ms = _refuse_reference_over_the_bound(payload)
        # IMPORTANT: before the `run is None` answer and before any process starts, so a clip the
        # copy could only reproduce with wrong colour is refused the same way in both paths.
        if hdr_or_wide_gamut_source(payload):
            raise AuthoringSourceBindingError("reference_colour_unsupported")
        if run is None:
            raise AuthoringSourceBindingError("reference_conversion_required")
        progress = create_output_lease(adapter._scratch_root, suffix=".progress")
        leases.append(progress)
        stop = threading.Event()
        watcher = threading.Thread(
            target=_watch_conversion_progress,
            args=(progress.path, span_ms, run, stop),
            name="h3-reference-progress",
            daemon=True,
        )
        watcher.start()
        try:
            adapter.normalize_generated_authoring_source(
                source_path=staged.path,
                output=output,
                deadline=deadline,
                cancellation=run.cancellation,
                unspecified_colour=unspecified_colour_fields(payload),
                progress=progress,
                reference_input=reference_input,
                standard_definition=standard_definition_source(payload),
                downscale=oversize_source(payload),
                square_pixels=square_pixel_source(payload),
            )
        finally:
            # The watcher is this call's own thread: it is stopped and joined here, never left.
            stop.set()
            watcher.join(timeout=5.0)
        facts = probe_authoring_video_facts(output.path, adapter, deadline)
        if not source.current() or not source.attach_converted(
            _ConvertedReferenceMedia(output, original_fingerprint=original)
        ):
            raise AuthoringSourceBindingError("source_stale")
        attached = output
        return facts
    except AuthoringSourceBindingError:
        raise
    except (KeyError, OSError, RuntimeError, StopIteration, TypeError, ValueError) as exc:
        if time.monotonic() >= deadline:
            raise AuthoringSourceBindingError("source_timeout") from None
        code = getattr(exc, "code", "conversion_unavailable")
        if code in {"cancelled", "cancellation_failed"}:
            return None
        if code == "preview_busy":
            raise AuthoringSourceBindingError("adapter_unavailable") from None
        if code == "resource_limit":
            # The converter refuses a copy that would pass the private-copy cap: the clip needs a
            # smaller or shorter source, which is a closed answer of its own.
            raise AuthoringSourceBindingError("reference_copy_too_large") from None
        _LOGGER.warning("reference video conversion failed: code=%s", code)
        return None
    finally:
        for lease in leases:
            if lease is not attached:
                try:
                    lease.release()
                except (OSError, ValueError):
                    pass


def claim_render_source(
    receipt: AuthoringSourceBindingReceipt,
    source_id: str,
    *,
    deadline: float | None = None,
) -> AuthoringRenderSourceClaim:
    source = claim_transferred_authoring_source(receipt, source_id)
    token = "source-" + secrets.token_hex(16)
    if type(source) is OwnedImageSource:
        asset = PublicAsset(source_id, "image", None, None, None, "absent", "not_applicable", ())
        profile_fp = canonical_fingerprint(
            {"profile": IMAGE_SOURCE_PROFILE, "asset": asset.to_wire()}
        )
        color_fp = canonical_fingerprint({"color": "unspecified_rgb_float32_v1"})
        byte_count = source.width * source.height * 12
        source_fingerprint = "sha256:" + source.fingerprint
        facts = source_facts_fingerprint(
            asset_id=source_id,
            source_id=source_id,
            origin=SourceOrigin.RUNTIME_IMAGE.value,
            width=source.width,
            height=source.height,
            size_bytes=byte_count,
            duration_milliseconds=None,
            source_profile_fingerprint=profile_fp,
            color_facts_fingerprint=color_fp,
        )
        result = AuthoringRenderSourceClaim(
            asset,
            SourceOrigin.RUNTIME_IMAGE,
            receipt.generation,
            source_fingerprint,
            facts,
            profile_fp,
            color_fp,
            token,
            byte_count,
            source.width,
            source.height,
            None,
            _mint_source_verification(source, source_fingerprint),
            receipt,
        )
    elif type(source) is _PathBackedAuthoringVideoSource:
        from .authoring_video_facts import AuthoringVideoFactsError
        from .av_reconstruction_media import QualifiedAVMediaAdapter
        from .comfyui_authoring_media_preview import current_authoring_media_preview_adapter
        from .comfyui_media_runtime import media_runtime_lease
        from .media_runtime_manager import MediaRuntimeBusy

        try:
            with media_runtime_lease():
                adapter = current_authoring_media_preview_adapter()
                if type(adapter) is not QualifiedAVMediaAdapter:
                    raise AuthoringSourceBindingError("adapter_unavailable")
                if not source.current() or source._path is None:
                    raise AuthoringSourceBindingError("source_stale")
                facts_value = _reference_video_facts(
                    source,
                    adapter,
                    time.monotonic() + _CLAIM_PROBE_SECONDS if deadline is None else deadline,
                )
        except AuthoringVideoFactsError as exc:
            raise AuthoringSourceBindingError(exc.code) from None
        except MediaRuntimeBusy:
            raise AuthoringSourceBindingError("adapter_unavailable") from None
        audio = facts_value.embedded_audio
        asset = PublicAsset(
            source_id,
            "video",
            Rational(facts_value.source_time_base.num, facts_value.source_time_base.den),
            facts_value.frame_count,
            audio.canonical_sample_count,
            audio.disposition,
            "nonnegative_monotonic_v1",
            tuple(
                TimingLandmark(row.frame_index, row.pts, row.dts, row.duration_ticks)
                for row in facts_value.landmarks
            ),
        )
        last = asset.landmarks[-1]
        time_base = facts_value.source_time_base
        duration_ms = (
            (last.pts + last.duration_ticks) * time_base.num * 1000 + time_base.den - 1
        ) // time_base.den
        # CRITICAL: path-backed and generated videos share the admitted per-asset timing rows.
        # A generic 256-row hash rejects the former before preview/render can claim it.
        profile_fp = composition_contract_fingerprint(
            {
                "profile": facts_value.schema_version,
                "asset": asset.to_wire(),
                "pixel_format": facts_value.pixel_format,
                "pixel_aspect": (
                    None
                    if facts_value.pixel_aspect_ratio is None
                    else facts_value.pixel_aspect_ratio.to_wire()
                ),
            }
        )
        color_fp = canonical_fingerprint(
            {
                "range": facts_value.color_range,
                "space": facts_value.color_space,
                "primaries": facts_value.color_primaries,
                "transfer": facts_value.color_transfer,
            }
        )
        facts = source_facts_fingerprint(
            asset_id=source_id,
            source_id=source_id,
            origin=SourceOrigin.CONTEXT_VIDEO.value,
            width=facts_value.width,
            height=facts_value.height,
            size_bytes=facts_value.byte_length,
            duration_milliseconds=duration_ms,
            source_profile_fingerprint=profile_fp,
            color_facts_fingerprint=color_fp,
        )
        result = AuthoringRenderSourceClaim(
            asset,
            SourceOrigin.CONTEXT_VIDEO,
            receipt.generation,
            facts_value.content_fingerprint,
            facts,
            profile_fp,
            color_fp,
            token,
            facts_value.byte_length,
            facts_value.width,
            facts_value.height,
            duration_ms,
            _mint_source_verification(source, facts_value.content_fingerprint),
            receipt,
            facts_value,
        )
    else:
        from .authoring_generated_source import GeneratedAuthoringVideoSource
        from .retained_asset_use import RetainedVideoSource

        if type(source) not in {GeneratedAuthoringVideoSource, RetainedVideoSource}:
            # CRITICAL: only registered generated/retained factories can claim managed video.
            # A file's PublicAsset or a path-shaped wrapper is never a source authority.
            raise AuthoringSourceBindingError("source_origin_unregistered")
        owned = cast("GeneratedAuthoringVideoSource | RetainedVideoSource", source)
        facts_value = owned.facts
        asset = owned.public_asset(source_id)
        duration_ms = owned.duration_milliseconds
        profile_fp = owned.source_profile_fingerprint(source_id)
        color_fp = owned.color_facts_fingerprint()
        facts = source_facts_fingerprint(
            asset_id=source_id,
            source_id=source_id,
            origin=SourceOrigin.GENERATED.value,
            width=facts_value.width,
            height=facts_value.height,
            size_bytes=facts_value.byte_length,
            duration_milliseconds=duration_ms,
            source_profile_fingerprint=profile_fp,
            color_facts_fingerprint=color_fp,
        )
        result = AuthoringRenderSourceClaim(
            asset,
            SourceOrigin.GENERATED,
            receipt.generation,
            facts_value.content_fingerprint,
            facts,
            profile_fp,
            color_fp,
            token,
            facts_value.byte_length,
            facts_value.width,
            facts_value.height,
            duration_ms,
            _mint_source_verification(source, facts_value.content_fingerprint),
            receipt,
            facts_value,
        )
    if not result.current():
        raise AuthoringSourceBindingError("source_stale")
    return result


@dataclass(slots=True, repr=False)
class PreparedAuthoringHistory(_OpaqueClaim):
    snapshot: PublicCompositionSnapshot | None
    generation: int
    sources: tuple[AuthoringRenderSourceClaim, ...]
    fonts: PackagedFontManifest
    authoring_state: NleAuthoringState | None = None
    source_reference_revision: int | None = None
    source_timeline_revision: int | None = None
    _discarded: bool = False

    def current(self) -> bool:
        return not self._discarded and all(source.current() for source in self.sources)

    def discard(self) -> None:
        # Preparation borrows workspace-owned leases. A failed CAS drops only provisional
        # references; releasing their receipt here would destroy the still-current workspace.
        self.sources = ()
        self._discarded = True


@dataclass(frozen=True, slots=True, repr=False)
class BoundAuthoringRenderPlan(_OpaqueClaim):
    plan: RenderPlanV1
    _history: PreparedAuthoringHistory
    _workspace_is_current: Callable[[], bool]
    _issued_snapshot: PublicCompositionSnapshot | None = field(default=None, repr=False)

    def confirm_currentness(
        self,
        *,
        deadline: float | None = None,
    ) -> SourceCurrentnessConfirmation:
        cutoff = time.monotonic() + 30.0 if deadline is None else deadline
        _require_verification_deadline(cutoff)
        if not self._workspace_is_current() or not self._history.current():
            raise AuthoringSourceBindingError("source_stale")
        fonts = load_packaged_font_manifest()
        if fonts != self._history.fonts:
            raise AuthoringSourceBindingError("font_manifest_changed")
        # Currentness is checked again after font I/O. Release/replacement or a timeline edit
        # during that window cannot return the confirmation carried by an older accepted plan.
        if not self._workspace_is_current() or not self._history.current():
            raise AuthoringSourceBindingError("source_stale")
        for source in self._history.sources:
            source.verify_currentness(cutoff)
            if not self._workspace_is_current() or not self._history.current():
                raise AuthoringSourceBindingError("source_stale")
        confirmation = self.plan.source_currentness_claim
        revalidate_render_plan_currentness(plan=self.plan, confirmation=confirmation)
        _require_verification_deadline(cutoff)
        if not self._workspace_is_current() or not self._history.current():
            raise AuthoringSourceBindingError("source_stale")
        return confirmation


def _require_resolved_font_bindings(
    snapshot: PublicCompositionSnapshot,
    fonts: PackagedFontManifest,
    facts: PackagedFontFacts,
) -> None:
    # CRITICAL: package membership alone admits wrong regional glyphs. Check the exact
    # deterministic resolved face before planning; requested and resolved ids may differ.
    clips = {clip.clip_id: clip for clip in snapshot.clips}
    identity_fields = (
        "font_asset_id",
        "artifact_id",
        "weight",
        "style",
        "file_fingerprint",
        "cmap_fingerprint",
        "build_version",
    )
    for binding in facts.title_bindings:
        clip = clips.get(binding.clip_id)
        if clip is None or clip.text is None:
            raise AuthoringSourceBindingError("font_glyph_unsupported")
        text = clip.text
        try:
            expected = require_text_coverage(
                fonts, text.font_asset_id, text.weight, text.style, text.content
            )
        except AuthoringFontError as exc:
            raise AuthoringSourceBindingError(exc.code) from None
        if any(getattr(binding, field) != getattr(expected, field) for field in identity_fields):
            raise AuthoringSourceBindingError("font_glyph_unsupported")


def prepare_bound_render_plan(
    history: PreparedAuthoringHistory,
    snapshot: PublicCompositionSnapshot,
    workspace_is_current: Callable[[], bool],
    *,
    deadline: float | None = None,
) -> BoundAuthoringRenderPlan:
    if deadline is not None:
        _require_verification_deadline(deadline)
    if not history.current() or not workspace_is_current():
        raise AuthoringSourceBindingError("source_stale")
    expected = {source.asset.asset_id: source.asset for source in history.sources}
    actual = {asset.asset_id: asset for asset in snapshot.assets if asset.kind != "font"}
    # CRITICAL: compare complete measured assets, including audio. Overlay muting belongs to the
    # track resolver; omitting or relabelling facts here lets forged source claims reach rendering.
    history_workspace_handle = (
        history.authoring_state.workspace_handle
        if history.authoring_state is not None
        else history.snapshot.workspace_handle
        if history.snapshot is not None
        else None
    )
    if actual != expected or snapshot.workspace_handle != history_workspace_handle:
        raise AuthoringSourceBindingError("source_facts_mismatch")
    facts: list[PrivateSourceFact] = []
    for source in sorted(history.sources, key=lambda item: item.asset.asset_id):
        asset_id = source.asset.asset_id
        lease_fp = canonical_fingerprint(
            {
                "generation": source.generation,
                "token": source.currentness_token,
                "source": source.source_fingerprint,
                "facts": source.source_facts_fingerprint,
            }
        )
        facts.append(
            PrivateSourceFact(
                asset_id=asset_id,
                source_id=asset_id,
                origin=source.origin.value,
                disposition="enabled",
                generation=source.generation,
                source_fingerprint=source.source_fingerprint,
                source_facts_fingerprint=source.source_facts_fingerprint,
                source_profile_fingerprint=source.source_profile_fingerprint,
                color_facts_fingerprint=source.color_facts_fingerprint,
                currentness_token=source.currentness_token,
                lease_fingerprint=lease_fp,
                width=source.width,
                height=source.height,
                size_bytes=source.byte_count,
                duration_milliseconds=source.duration_milliseconds,
            )
        )
    manifest = PrivateSourceFactsManifest(
        schema_version=PRIVATE_SOURCE_FACTS_MANIFEST_SCHEMA,
        workspace_handle=snapshot.workspace_handle,
        workspace_revision=snapshot.workspace_revision,
        timeline_revision=snapshot.timeline_revision,
        public_fingerprint=snapshot.public_fingerprint,
        generation=history.generation if facts else 0,
        facts=tuple(facts),
        manifest_fingerprint="sha256:" + "0" * 64,
    )
    manifest = replace(manifest, manifest_fingerprint=private_source_manifest_fingerprint(manifest))
    confirmation = SourceCurrentnessConfirmation(
        schema_version=SOURCE_CURRENTNESS_SCHEMA,
        manifest_fingerprint=manifest.manifest_fingerprint,
        workspace_handle=snapshot.workspace_handle,
        workspace_revision=snapshot.workspace_revision,
        timeline_revision=snapshot.timeline_revision,
        public_fingerprint=snapshot.public_fingerprint,
        generation=manifest.generation,
        tokens=tuple(
            SourceCurrentnessToken(
                asset_id=fact.asset_id,
                source_fingerprint=str(fact.source_fingerprint),
                source_facts_fingerprint=str(fact.source_facts_fingerprint),
                currentness_token=str(fact.currentness_token),
                lease_fingerprint=str(fact.lease_fingerprint),
            )
            for fact in facts
        ),
    )
    fonts = load_packaged_font_manifest()
    if fonts != history.fonts:
        raise AuthoringSourceBindingError("font_manifest_changed")
    bindings: list[FontTitleBindingFact] = []
    tracks = {track.track_id: track for track in snapshot.tracks}
    for clip in sorted(snapshot.clips, key=lambda item: item.clip_id):
        if not clip.enabled or not tracks[clip.track_id].enabled or clip.text is None:
            continue
        text = clip.text
        font = require_text_coverage(
            fonts, text.font_asset_id, text.weight, text.style, text.content
        )
        bindings.append(
            FontTitleBindingFact(
                clip_id=clip.clip_id,
                font_asset_id=font.font_asset_id,
                artifact_id=font.artifact_id,
                weight=font.weight,
                style=font.style,
                text_fingerprint=canonical_fingerprint({"content": text.content}),
                file_fingerprint=font.file_fingerprint,
                cmap_fingerprint=font.cmap_fingerprint,
                build_version=font.build_version,
            )
        )
    font_facts = PackagedFontFacts(
        schema_version=FONT_FACTS_SCHEMA,
        manifest_schema_version=fonts.schema_version,
        profile_id=fonts.profile_id,
        fallback_order=fonts.fallback_order,
        license_spdx_id=fonts.license_spdx_id,
        manifest_fingerprint=fonts.manifest_fingerprint,
        package_fingerprint=fonts.package_fingerprint,
        license_file_fingerprint=fonts.license_file_fingerprint,
        title_bindings=tuple(bindings),
        facts_fingerprint="sha256:" + "0" * 64,
    )
    font_facts = replace(font_facts, facts_fingerprint=packaged_font_facts_fingerprint(font_facts))
    _require_resolved_font_bindings(snapshot, fonts, font_facts)
    plan = plan_render(
        snapshot=snapshot, source_manifest=manifest, currentness=confirmation, font_facts=font_facts
    )
    bound = BoundAuthoringRenderPlan(plan, history, workspace_is_current, snapshot)
    bound.confirm_currentness(deadline=deadline)
    return bound


def admitted_reference_source_ids(projection: Mapping[str, object]) -> tuple[str, ...]:
    """The video and image sources an initialization claims, in the projection's order."""

    reference = projection["reference"]
    if not isinstance(reference, Mapping) or not isinstance(reference["sources"], list):
        raise AuthoringSourceBindingError("initialization_projection_invalid")
    ids: list[str] = []
    for row in reference["sources"]:
        if not isinstance(row, Mapping):
            raise AuthoringSourceBindingError("initialization_projection_invalid")
        if row["admitted"] is True and row["kind"] != "audio":
            ids.append(str(row["source_id"]))
    return tuple(ids)


class RenderSourceConversionDriver:
    """What the conversion job asks of the render source: which sources, and one conversion.

    IMPORTANT: the job registry receives this object instead of importing this module. The
    composition root builds it, so the registry module stays out of the import cycle that every
    composed component already forms with the root; an import from here would add the registry to
    that cycle, whose size the architecture inventory caps.
    """

    def __init__(
        self,
        claim: Callable[..., object] | None = None,
    ) -> None:
        self._claim = claim

    def source_ids(self, projection: Mapping[str, object]) -> tuple[str, ...]:
        return admitted_reference_source_ids(projection)

    def convert(
        self,
        receipt: AuthoringSourceBindingReceipt,
        source_id: str,
        *,
        cancellation: CancellationProbe,
        report: Callable[[int], None],
        deadline: float,
    ) -> None:
        claim = self._claim if self._claim is not None else claim_render_source
        try:
            with reference_conversion_run(
                ReferenceConversionRun(cancellation=cancellation, report=report)
            ):
                claim(receipt, source_id, deadline=deadline)
        except AuthoringSourceBindingError as exc:
            # The job module cannot import the binding module (see the class note), so it
            # receives the refusal under a type of its own.
            raise ConversionSourceError(exc.code) from exc


def prepare_authoring_history(
    projection: Mapping[str, object],
    receipt: AuthoringSourceBindingReceipt | None,
) -> PreparedAuthoringHistory:
    reference = projection["reference"]
    timeline = projection["timeline"]
    if not isinstance(reference, Mapping) or not isinstance(timeline, Mapping):
        raise AuthoringSourceBindingError("initialization_projection_invalid")
    rows = reference["sources"]
    clips = timeline["clips"]
    if not isinstance(rows, list) or not isinstance(clips, list):
        raise AuthoringSourceBindingError("initialization_projection_invalid")
    if timeline["links"] or any(
        not isinstance(clip, Mapping)
        or clip.get("kind") != "video"
        or clip.get("lane") != 0
        or clip.get("envelope") != []
        for clip in clips
    ):
        raise AuthoringSourceBindingError("audio_editing_deferred")
    sources: list[AuthoringRenderSourceClaim] = []
    budget = time.monotonic() + _PREPARATION_BUDGET_SECONDS
    for row in rows:
        if not isinstance(row, Mapping):
            raise AuthoringSourceBindingError("initialization_projection_invalid")
        if row["admitted"] is not True or row["kind"] == "audio":
            continue
        if receipt is None:
            raise AuthoringSourceBindingError("source_not_bound")
        sources.append(
            claim_render_source(
                receipt,
                str(row["source_id"]),
                deadline=min(time.monotonic() + _CLAIM_PROBE_SECONDS, budget),
            )
        )
    try:
        fonts = load_packaged_font_manifest()
    except AuthoringFontError as exc:
        raise AuthoringSourceBindingError(exc.code) from None
    assets = {source.asset.asset_id: source.asset.to_wire() for source in sources}
    for font_id in fonts.fallback_order:
        assets[font_id] = PublicAsset(
            font_id, "font", None, None, None, "absent", "not_applicable", ()
        ).to_wire()
    authoring_state = adapt_legacy_authoring_projection_to_nle_state(
        projection,
        project_id=str(projection["workspace_handle"]),
        workspace_revision=int(str(reference["revision"])),
        asset_timings=assets,
    )
    snapshot = materialize_render_snapshot(authoring_state)
    prepared = PreparedAuthoringHistory(
        snapshot,
        receipt.generation if receipt else 0,
        tuple(sources),
        fonts,
        authoring_state,
        int(str(reference["revision"])),
        int(str(timeline["revision"])),
    )
    if not prepared.current():
        prepared.discard()
        raise AuthoringSourceBindingError("source_stale")
    return prepared
