"""The editor offers every readable reference video; capture never decides what is admissible.

The workflow's reference node probes each video once, at capture, and only a source with a duration
reaches the reference set and `initialize`. These tests drive the whole path with the real
`PathBackedComfyVideoFromFileV1Factory.capture`, its real default duration probe, the real seed
builder, the real workspace and the real `initialize` action. Only the FFmpeg process boundary is
replaced: a stand-in ffprobe answers as the pinned build answered for the same classes of file (the
measured container, whitelist and duration behaviour), and the two FFmpeg seams `initialize` uses
are the ones the conversion tests already replace. A real-binary row repeats the classes.

A readable reference video ends in exactly one of three outcomes: `initialize` answers 200; or it
answers 422 `reference_conversion_required` and the job then converts it; or the editor shows a
closed refusal code. `missing_duration` is left only for a source with no readable duration at all.
"""

from __future__ import annotations

import builtins
import contextlib
import hashlib
import io
import json
import os
import re
import threading
import time
from collections.abc import Iterator
from dataclasses import dataclass
from fractions import Fraction
from pathlib import Path
from types import SimpleNamespace
from typing import Any, cast

import pytest
from test_authoring_reference_video_conversion import (
    _COLOUR,
    READABLE,
    Media,
    _refused_wire,
    _timed_wire,
)
from test_m25_authoring_initialization import action, initialize
from test_m25_authoring_video_facts import _probe_wire
from test_m25_render_source_currentness import TYPE_AUTHORITY, _file_video

from comfyui_h3_context.adapters import authoring_render_source as render_source
from comfyui_h3_context.adapters import authoring_source_binding as source_binding
from comfyui_h3_context.adapters import av_reconstruction_media as media_module
from comfyui_h3_context.adapters import comfyui_authoring_media_preview as media_preview
from comfyui_h3_context.adapters import comfyui_authoring_workspace as authoring_workspace
from comfyui_h3_context.adapters import comfyui_media_runtime
from comfyui_h3_context.adapters.authoring_reference_conversion import ReferenceConversionRegistry
from comfyui_h3_context.adapters.authoring_source_binding import (
    AuthoringSourceBindingReceipt,
    PathBackedComfyVideoFromFileV1Factory,
)
from comfyui_h3_context.adapters.av_reconstruction_media import (
    AuthoringVideoProbePayload,
    AVMediaAdapterError,
    QualifiedAVMediaAdapter,
)
from comfyui_h3_context.adapters.comfyui_sidebar_workspace import (
    SidebarAuthoringWorkspaceClaim,
    SidebarWorkspaceRegistry,
)
from comfyui_h3_context.adapters.media_runtime_manager import MediaRuntimeBusy
from comfyui_h3_context.adapters.media_subprocess import (
    MediaProcessInvocation,
    ProcessCapture,
    ProcessStatus,
)
from comfyui_h3_context.core import length
from comfyui_h3_context.core.contracts import AssetRole, MediaKind, TaskMode
from comfyui_h3_context.core.registry import ReferenceAsset, build_reference_registry

SPEC_TAG = b"\nCLIPSPEC:"
MP4_HEAD = b"\x00\x00\x00\x18ftypmp42\x00\x00\x00\x00mp42isom"
EBML_HEAD = b"\x1a\x45\xdf\xa3\x9f\x42\x86\x81\x01\x42\xf7\x81\x01\x42\xf2\x81\x04"
TEXT_HEAD = b"this is a plain text file, not a video"
CAP = 64 * 1024 * 1024
REFERENCE_CODES = ("reference_codec_unsupported", "reference_container_unsupported")


def _video(
    codec: str = "h264",
    width: int = 320,
    height: int = 240,
    rate: str = "24/1",
    pix_fmt: str = "yuv420p",
) -> dict[str, object]:
    return {
        "codec_type": "video",
        "codec_name": codec,
        "width": width,
        "height": height,
        "pix_fmt": pix_fmt,
        "avg_frame_rate": rate,
    }


def _audio(codec: str = "aac") -> dict[str, object]:
    return {
        "codec_type": "audio",
        "codec_name": codec,
        "sample_rate": "48000",
        "channels": 2,
        "channel_layout": "stereo",
    }


def _body(head: bytes, spec: dict[str, object] | None, pad: int = 0) -> bytes:
    text = b"" if spec is None else SPEC_TAG + json.dumps(spec).encode("utf-8") + b"\n"
    return head + text + b"\0" * pad


def _spec(
    family: str,
    streams: list[dict[str, object]],
    seconds: str | None = "1.000000",
) -> dict[str, object]:
    return {"family": family, "streams": streams, "duration": seconds}


class StandInFfprobe:
    """Answers ffprobe for the clip described at the head of the staged copy it is asked to read.

    The answers are the ones the pinned build gave in the measured classes: a demuxer outside
    `-format_whitelist` or a decoder outside `-codec_whitelist` fails with exit 1, a container with
    no duration field answers `{"format":{}}`, and a file no demuxer reads fails with exit 1.
    """

    FORMAT_NAMES = {"mov": "mov,mp4,m4a,3gp,3g2,mj2", "matroska": "matroska,webm"}
    DEMUXERS = {"mov": ("mov",), "matroska": ("matroska", "webm")}

    def __init__(self) -> None:
        self.invocations: list[MediaProcessInvocation] = []

    def run(
        self, invocation: MediaProcessInvocation, cancellation: object = None
    ) -> ProcessCapture:
        self.invocations.append(invocation)
        argv = list(invocation.argv)
        entries = argv[argv.index("-show_entries") + 1]
        with open(argv[-1], "rb") as staged:
            head = staged.read(4096)
        spec: dict[str, Any] | None = None
        if SPEC_TAG in head:
            spec = json.loads(head.split(SPEC_TAG, 1)[1].split(b"\n", 1)[0])
        if spec is None:
            return self._failed(b"moov atom not found")
        if not any(name in invocation.format_whitelist for name in self.DEMUXERS[spec["family"]]):
            return self._failed(b"no demuxer is allowed to read the file")
        for stream in spec["streams"]:
            name = stream.get("codec_name")
            if (
                stream["codec_type"] in ("video", "audio")
                and name not in invocation.codec_whitelist
            ):
                return self._failed(f"Codec ({name}) not on whitelist".encode())
        if entries == "format=duration":
            fmt = {} if spec["duration"] is None else {"duration": spec["duration"]}
            return self._succeeded({"format": fmt})
        if entries.startswith("format=format_name,duration:stream="):
            assert spec["duration"] is not None
            return self._succeeded(
                {
                    "programs": [],
                    "stream_groups": [],
                    "streams": spec["streams"],
                    "format": {
                        "format_name": self.FORMAT_NAMES[spec["family"]],
                        "duration": spec["duration"],
                    },
                }
            )
        raise AssertionError(f"the stand-in has no answer for -show_entries {entries!r}")

    @staticmethod
    def _succeeded(value: object) -> ProcessCapture:
        return ProcessCapture(
            status=ProcessStatus.SUCCEEDED, stdout=json.dumps(value).encode(), exit_code=0
        )

    @staticmethod
    def _failed(stderr: bytes) -> ProcessCapture:
        return ProcessCapture(status=ProcessStatus.FAILED, stderr=stderr, exit_code=1)


class ChainMedia(Media):
    """The conversion tests' two FFmpeg seams, with `initialize`'s answer chosen per clip."""

    def __init__(self, scratch: Path, ffprobe: StandInFfprobe) -> None:
        super().__init__(scratch)
        self.ffprobe = ffprobe
        adapter: Any = self.adapter
        adapter._runner = ffprobe
        adapter._process_slots = threading.BoundedSemaphore(2)
        self.adapter._ffprobe_path = scratch.parent / "ffprobe"
        self.adapter._ffmpeg_path = scratch.parent / "ffmpeg"

    def probe(
        self,
        *,
        source_path: Path,
        deadline: float,
        cancellation: object | None = None,
        reference_input: Any = None,
    ) -> AuthoringVideoProbePayload:
        body = source_path.read_bytes()
        digest = "sha256:" + hashlib.sha256(body).hexdigest()
        if time.monotonic() >= deadline:
            raise AVMediaAdapterError("preview_deadline")
        self.reference_inputs.append(reference_input)
        if body.startswith(READABLE):
            return AuthoringVideoProbePayload(_probe_wire(), digest, len(body))
        mode = json.loads(body.split(SPEC_TAG, 1)[1].split(b"\n", 1)[0]).get("initialize", "ok")
        if mode == "ok":
            wire = _probe_wire()
        elif mode == "convert":
            wire = _refused_wire(_COLOUR)
        elif mode == "convert_with_reference_lists":
            if reference_input is None:
                raise AVMediaAdapterError("media_process_failed")
            wire = _refused_wire(_COLOUR)
        elif mode == "too_long":
            wire = _timed_wire(1_080, 3_750, tagged=False)
        else:
            raise AssertionError(mode)
        return AuthoringVideoProbePayload(wire, digest, len(body))


@pytest.fixture
def chain(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Iterator[ChainMedia]:
    scratch = tmp_path / "scratch"
    scratch.mkdir()
    value = ChainMedia(scratch, StandInFfprobe())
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
    # The executable pin and the media runtime lease are host seams: the stand-in process needs no
    # real executable, and the runtime manager is not started.
    monkeypatch.setattr(
        media_module, "_pin_exact_executable", lambda *_a, **_k: contextlib.nullcontext()
    )
    monkeypatch.setattr(
        comfyui_media_runtime, "media_runtime_lease", lambda: contextlib.nullcontext()
    )
    yield value


def _capture(
    tmp_path: Path, name: str, body: bytes | None = None
) -> tuple[Path, Any, AuthoringSourceBindingReceipt]:
    root = tmp_path / "input"
    root.mkdir(exist_ok=True)
    path = root / name
    if body is not None:
        path.write_bytes(body)
    registry = build_reference_registry(
        (ReferenceAsset("video_1", MediaKind.VIDEO, AssetRole.REFERENCE, 1),)
    )
    # The factory is built as the workflow node builds it: no duration probe is injected, so the
    # capture's own default probe runs, and the source limit is the factory's own default.
    receipt = PathBackedComfyVideoFromFileV1Factory(
        type_authority=TYPE_AUTHORITY, input_root_factory=lambda: root
    ).capture(
        exact_registry=registry,
        generation=1,
        sources=(("video_1", MediaKind.VIDEO, _file_video(path.name)),),
    )
    return path, registry, receipt


def _workspace(
    registry: Any, receipt: AuthoringSourceBindingReceipt
) -> tuple[authoring_workspace.AuthoringWorkspaceRegistry, dict[str, Any], dict[str, Any]]:
    entry = SimpleNamespace(
        report=SimpleNamespace(
            is_successful=True,
            validation=SimpleNamespace(is_valid=True),
            request=SimpleNamespace(reference_registry=registry, task_mode=TaskMode.REF2VA),
            report_id="capture-path",
        ),
        authoring_source_binding=receipt,
        lineage_token=None,
    )
    seed = SidebarWorkspaceRegistry._build_authoring_seed(cast(Any, entry))
    workspace = authoring_workspace.AuthoringWorkspaceRegistry(
        workspace_claim=lambda _: SidebarAuthoringWorkspaceClaim(seed, receipt)
    )
    created = workspace.dispatch(
        action("create", "create_authoring_workspace", context_workspace_handle="context-video")
    )
    assert created.body is not None
    body = cast(dict[str, Any], created.body)
    row = next(r for r in body["reference"]["sources"] if r["source_id"] == "video_1")
    return workspace, body, row


def _convert(
    workspace: authoring_workspace.AuthoringWorkspaceRegistry, handle: str
) -> dict[str, Any]:
    registry = ReferenceConversionRegistry(workspace, render_source.RenderSourceConversionDriver())
    try:
        job = str(registry.create(handle)["job_handle"])
        deadline = time.monotonic() + 10
        while registry.status(job, handle)["state"] not in {"succeeded", "failed", "cancelled"}:
            assert time.monotonic() < deadline
            time.sleep(0.01)
        return dict(registry.status(job, handle))
    finally:
        registry.close()


@dataclass(frozen=True)
class Case:
    id: str
    name: str
    body: bytes
    #: "ok", "convert", "too_long" are admitted; "refused" shows `code` at selection.
    outcome: str
    code: str | None = None
    milliseconds: int | None = None


def _clip(
    family: str,
    streams: list[dict[str, object]],
    seconds: str | None,
    initialize_mode: str,
    head: bytes | None = None,
) -> bytes:
    spec = _spec(family, streams, seconds)
    spec["initialize"] = initialize_mode
    return _body(head or (MP4_HEAD if family == "mov" else EBML_HEAD), spec)


H264_AAC = [_video(), _audio()]
CASES = (
    # Within the preview's own bounds: the capture already admitted these.
    Case("in-bound-mp4", "a.mp4", _clip("mov", H264_AAC, "1.000000", "ok"), "ok", None, 1000),
    Case("in-bound-mov", "a.mov", _clip("mov", H264_AAC, "1.500000", "ok"), "ok", None, 1500),
    # Over the size bound: converted down by `initialize`.
    Case(
        "over-2048-wide",
        "uhd.mp4",
        _clip("mov", [_video(width=3840, height=2160), _audio()], "1.000000", "convert"),
        "convert",
        None,
        1000,
    ),
    Case(
        "just-over-2048-wide",
        "wide.mp4",
        _clip("mov", [_video(width=2050, height=1024), _audio()], "1.000000", "convert"),
        "convert",
        None,
        1000,
    ),
    # Admitted containers and codecs the preview's lists do not hold: converted.
    Case(
        "webm-vp9-opus",
        "a.webm",
        _clip(
            "matroska",
            [_video("vp9"), _audio("opus")],
            "2.008000",
            "convert_with_reference_lists",
        ),
        "convert",
        None,
        2008,
    ),
    Case(
        "mkv-h264-aac",
        "a.mkv",
        _clip("matroska", H264_AAC, "2.021000", "convert_with_reference_lists"),
        "convert",
        None,
        2021,
    ),
    Case(
        "mkv-h264-opus",
        "b.mkv",
        _clip(
            "matroska",
            [_video(), _audio("opus")],
            "2.008000",
            "convert_with_reference_lists",
        ),
        "convert",
        None,
        2008,
    ),
    Case(
        "mkv-vp9-aac",
        "c.mkv",
        _clip(
            "matroska",
            [_video("vp9"), _audio()],
            "2.021000",
            "convert_with_reference_lists",
        ),
        "convert",
        None,
        2021,
    ),
    # Shapes of an admitted codec the preview refuses: converted.
    Case(
        "non-integer-frame-rate",
        "ntsc.mp4",
        _clip("mov", [_video(rate="30000/1001"), _audio()], "2.002000", "convert"),
        "convert",
        None,
        2002,
    ),
    Case(
        "ten-bit",
        "deep.mp4",
        _clip("mov", [_video(pix_fmt="yuv420p10le"), _audio()], "2.000000", "convert"),
        "convert",
        None,
        2000,
    ),
    Case(
        "second-audio-stream",
        "two.mp4",
        _clip("mov", [_video(), _audio(), _audio()], "2.000000", "convert"),
        "convert",
        None,
        2000,
    ),
    Case(
        "timecode-stream",
        "tc.mov",
        _clip(
            "mov",
            [_video(), _audio(), {"codec_type": "data", "avg_frame_rate": "12288/512"}],
            "2.000000",
            "convert",
        ),
        "convert",
        None,
        2000,
    ),
    # At the 30 s edge the container duration may include audio padding: admitted by the reference
    # set, and `initialize` decides with its closed code.
    Case(
        "just-over-30-seconds",
        "long.mp4",
        _clip("mov", H264_AAC, "30.001000", "too_long"),
        "too_long",
        None,
        30001,
    ),
    # Clearly over the bound: listed at selection, never claimed.
    Case(
        "forty-five-seconds",
        "long45.mp4",
        _clip("mov", H264_AAC, "45.000000", "too_long"),
        "refused",
        "reference_too_long",
    ),
    Case(
        "registry-length-exactly",
        "edge.mp4",
        _clip("mov", H264_AAC, f"{length.MAX_ACCEPTED_MILLISECONDS / 1000:.3f}", "too_long"),
        "refused",
        "reference_too_long",
    ),
    Case(
        "registry-length-plus-one-millisecond",
        "over.mp4",
        _clip("mov", H264_AAC, f"{(length.MAX_ACCEPTED_MILLISECONDS + 1) / 1000:.3f}", "too_long"),
        "refused",
        "reference_too_long",
    ),
    # A codec outside the reference lists, or bytes no demuxer reads: closed codes at selection.
    Case(
        "hevc-in-mkv",
        "hevc.mkv",
        _clip("matroska", [_video("hevc"), _audio()], "2.021000", "convert"),
        "refused",
        "reference_codec_unsupported",
    ),
    Case(
        "av1-in-webm",
        "av1.webm",
        _clip("matroska", [_video("av1"), _audio("opus")], "2.008000", "convert"),
        "refused",
        "reference_codec_unsupported",
    ),
    Case(
        "truncated-mp4",
        "cut.mp4",
        MP4_HEAD + b"\0" * 64,
        "refused",
        "reference_codec_unsupported",
    ),
    Case(
        "text-file-named-mkv",
        "text.mkv",
        TEXT_HEAD * 20,
        "refused",
        "reference_container_unsupported",
    ),
    Case(
        "random-bytes-named-mp4",
        "noise.mp4",
        bytes(range(256)) * 16,
        "refused",
        "reference_container_unsupported",
    ),
    # No readable duration at all: the one case `missing_duration` is left for.
    Case(
        "no-duration-field",
        "live.webm",
        _clip("matroska", [_video("vp9"), _audio("opus")], None, "convert"),
        "refused",
        "missing_duration",
    ),
    Case(
        "over-twenty-four-hours",
        "day.mp4",
        _clip("mov", H264_AAC, "86400.001000", "too_long"),
        "refused",
        "missing_duration",
    ),
)


@pytest.mark.parametrize("case", CASES, ids=[case.id for case in CASES])
def test_a_readable_reference_video_ends_in_one_of_three_outcomes(
    tmp_path: Path, chain: ChainMedia, case: Case
) -> None:
    _path, registry, receipt = _capture(tmp_path, case.name, case.body)
    try:
        workspace, projection, row = _workspace(registry, receipt)
        handle = str(projection["workspace_handle"])
        if case.outcome == "refused":
            assert (row["admissible"], row["reason"]) == (False, case.code)
            assert row["admitted"] is False
            # Never claimed: `initialize` runs and neither probes nor converts the source.
            assert workspace.dispatch(initialize(projection)).status == 200
            assert chain.reference_inputs == [] and chain.conversions == []
            return
        assert (row["admissible"], row["admitted"], row["reason"]) == (True, True, None)
        assert row["duration_milliseconds"] == case.milliseconds
        if case.outcome == "ok":
            assert workspace.dispatch(initialize(projection)).status == 200
            assert chain.conversions == []
        elif case.outcome == "convert":
            with pytest.raises(authoring_workspace.AuthoringWorkbenchError) as asked:
                workspace.dispatch(initialize(projection))
            assert (asked.value.status, asked.value.code) == (422, "reference_conversion_required")
            assert chain.conversions == []
            done = _convert(workspace, handle)
            assert done["state"] == "succeeded"
            assert len(chain.conversions) == 1
            assert workspace.dispatch(initialize(projection)).status == 200
            assert len(chain.conversions) == 1
        else:
            started = time.monotonic()
            with pytest.raises(authoring_workspace.AuthoringWorkbenchError) as refused:
                workspace.dispatch(initialize(projection))
            assert refused.value.code == "reference_too_long"
            assert time.monotonic() - started < 5.0
            assert chain.conversions == []
    finally:
        receipt.release()


def test_a_busy_media_runtime_leaves_the_duration_unknown_and_raises_no_refusal(
    tmp_path: Path, chain: ChainMedia, monkeypatch: pytest.MonkeyPatch
) -> None:
    def busy() -> Any:
        raise MediaRuntimeBusy()

    monkeypatch.setattr(comfyui_media_runtime, "media_runtime_lease", busy)
    body = _clip("matroska", [_video("hevc"), _audio()], "2.021000", "convert")
    _path, registry, receipt = _capture(tmp_path, "hevc.mkv", body)
    try:
        _workspace_value, _projection, row = _workspace(registry, receipt)
        assert (row["admissible"], row["reason"]) == (False, "missing_duration")
        assert chain.ffprobe.invocations == []
    finally:
        receipt.release()


def _forbid_any_open_of(monkeypatch: pytest.MonkeyPatch, target: Path) -> list[str]:
    """Fail the moment anything opens, pins or reads `target`; returns the list of attempts."""

    attempts: list[str] = []
    wanted = os.path.normcase(str(target))

    def matches(value: object) -> bool:
        if isinstance(value, (str, bytes, os.PathLike)):
            return os.path.normcase(os.fsdecode(value)) == wanted
        return False

    real_open, real_os_open = builtins.open, os.open

    def guarded_open(file: Any, *args: Any, **kwargs: Any) -> Any:
        if matches(file):
            attempts.append("open")
            raise AssertionError("the over-cap file was opened")
        return real_open(file, *args, **kwargs)

    def guarded_os_open(path: Any, *args: Any, **kwargs: Any) -> Any:
        if matches(path):
            attempts.append("os.open")
            raise AssertionError("the over-cap file was opened")
        return real_os_open(path, *args, **kwargs)

    monkeypatch.setattr(builtins, "open", guarded_open)
    monkeypatch.setattr(io, "open", guarded_open)
    monkeypatch.setattr(os, "open", guarded_os_open)
    for name in ("_read_regular_media_body", "_pin_regular_media"):
        real = getattr(media_module, name)

        def guarded(
            path: Any, *args: Any, _real: Any = real, _name: str = name, **kwargs: Any
        ) -> Any:
            if matches(path):
                attempts.append(_name)
                raise AssertionError(f"the over-cap file reached {_name}")
            return _real(path, *args, **kwargs)

        monkeypatch.setattr(media_module, name, guarded)
    return attempts


def test_the_copy_cap_is_sixty_four_mebibytes_and_the_edges_are_decided_by_the_stat(
    tmp_path: Path, chain: ChainMedia, monkeypatch: pytest.MonkeyPatch
) -> None:
    assert CAP == media_module._PREVIEW_MAX_SOURCE_BYTES
    exact = _clip("mov", H264_AAC, "1.000000", "ok")
    root = tmp_path / "input"
    root.mkdir()
    at_cap = root / "at-cap.mp4"
    with at_cap.open("wb") as handle:
        handle.write(exact)
        handle.truncate(CAP)
    over = root / "over-cap.mp4"
    with over.open("wb") as handle:
        handle.write(exact)
        handle.truncate(CAP + 1)
    attempts = _forbid_any_open_of(monkeypatch, over)

    _p1, at_registry, at_receipt = _capture(tmp_path, at_cap.name)
    _p2, over_registry, over_receipt = _capture(tmp_path, over.name)
    try:
        _w1, _projection1, at_row = _workspace(at_registry, at_receipt)
        _w2, _projection2, over_row = _workspace(over_registry, over_receipt)
        # The file at exactly the cap is probed, so it is offered with its duration.
        assert (at_row["admissible"], at_row["duration_milliseconds"]) == (True, 1000)
        assert (over_row["admissible"], over_row["reason"]) == (False, "reference_copy_too_large")
        # Never opened, copied, pinned, hashed or given to a process: the stat decided.
        assert attempts == []
        assert len(chain.ffprobe.invocations) == 1
        assert all(over.name not in " ".join(call.argv) for call in chain.ffprobe.invocations)
    finally:
        at_receipt.release()
        over_receipt.release()


def _adapter_probe(chain: ChainMedia, tmp_path: Path, body: bytes) -> int:
    path = tmp_path / "clip.mp4"
    path.write_bytes(body)
    return chain.adapter.probe_reference_duration(source_path=path, deadline=time.monotonic() + 5.0)


@pytest.mark.parametrize(
    ("seconds", "milliseconds"),
    [
        ("2.000000", 2000),
        ("1.500000", 1500),
        ("2.040000", 2040),
        ("29.916667", 29916),
        ("2.0405", 2040),
        ("86400.000000", 86_400_000),
    ],
)
def test_the_duration_probe_keeps_the_millisecond_arithmetic_of_the_preview_probe(
    tmp_path: Path, chain: ChainMedia, seconds: str, milliseconds: int
) -> None:
    body = _clip("mov", H264_AAC, seconds, "ok")

    assert _adapter_probe(chain, tmp_path, body) == milliseconds
    assert milliseconds == int(Fraction(seconds) * 1000)


@pytest.mark.parametrize("seconds", ["0", "0.000500", "-1.000000", "nan", "inf", "", None])
def test_the_duration_probe_answers_no_duration_for_a_value_that_is_not_positive_and_finite(
    tmp_path: Path, chain: ChainMedia, seconds: str | None
) -> None:
    body = _clip("mov", H264_AAC, seconds, "ok")

    with pytest.raises(AVMediaAdapterError) as refused:
        _adapter_probe(chain, tmp_path, body)
    assert refused.value.code not in REFERENCE_CODES


def test_the_duration_probe_runs_the_reference_lists_and_asks_for_the_duration_only(
    tmp_path: Path, chain: ChainMedia
) -> None:
    from comfyui_h3_context.core.authoring_reference_input import (
        REFERENCE_INPUT_AUDIO_DECODERS,
        REFERENCE_INPUT_DEMUXERS,
        REFERENCE_INPUT_VIDEO_DECODERS,
    )

    _adapter_probe(chain, tmp_path, _clip("mov", H264_AAC, "1.000000", "ok"))

    (call,) = chain.ffprobe.invocations
    argv = list(call.argv)
    # The golden command: closed lists, one entry, no stream or frame listing, a small stdout.
    assert argv[1:-2] == [
        "-hide_banner",
        "-loglevel",
        "error",
        "-protocol_whitelist",
        "file",
        "-format_whitelist",
        ",".join(REFERENCE_INPUT_DEMUXERS),
        "-codec_whitelist",
        ",".join((*REFERENCE_INPUT_VIDEO_DECODERS, *REFERENCE_INPUT_AUDIO_DECODERS)),
        "-show_entries",
        "format=duration",
        "-of",
        "json",
    ]
    assert argv[-2] == "-i"
    assert "-show_streams" not in argv and "-show_frames" not in argv
    assert call.max_stdout_bytes <= 16 * 1024
    assert call.protocol_whitelist == ("file",)
    assert call.format_whitelist == REFERENCE_INPUT_DEMUXERS
    # The process reads the private copy in the scratch folder, never the user's own file.
    assert chain.scratch in Path(argv[-1]).parents
    assert Path(argv[-1]).name != "clip.mp4"


def test_the_qualified_capability_is_not_widened_by_the_duration_probe() -> None:
    from comfyui_h3_context.core.av_reconstruction import qualified_ffmpeg_capability

    capability = qualified_ffmpeg_capability()
    assert capability.demuxers == ("mov", "wav")
    assert capability.video_decoders == ("h264",)
    assert capability.audio_decoders == ("aac", "pcm_s16le")


def test_the_capture_ceiling_is_the_wires_source_duration_range_and_not_thirty_seconds() -> None:
    codec = (
        Path(__file__).resolve().parents[1]
        / "frontend"
        / "src"
        / "contracts"
        / "authoringWorkbenchCodec.ts"
    ).read_text(encoding="utf-8")
    found = re.search(
        r"exactInteger\(\s*wire\.duration_milliseconds,\s*1,\s*([0-9_]+),\s*\"source duration\"",
        codec,
    )
    assert found is not None
    wire_ceiling = int(found.group(1).replace("_", ""))

    assert source_binding.MAX_AUTHORING_SOURCE_DURATION_MILLISECONDS == wire_ceiling == 86_400_000
    assert length.MAX_ACCEPTED_MILLISECONDS < wire_ceiling


def test_an_unavailable_media_adapter_leaves_the_duration_unknown_and_raises_no_refusal(
    tmp_path: Path, chain: ChainMedia, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(media_preview, "current_authoring_media_preview_adapter", lambda: None)
    body = _clip("matroska", [_video("hevc"), _audio()], "2.021000", "convert")
    _path, registry, receipt = _capture(tmp_path, "hevc.mkv", body)
    try:
        _w, _projection, row = _workspace(registry, receipt)
        assert (row["admissible"], row["reason"]) == (False, "missing_duration")
    finally:
        receipt.release()


@pytest.mark.parametrize("name", ["hevc.mkv", "uhd.mp4"])
def test_capture_logs_no_file_name_path_or_probed_value(
    tmp_path: Path,
    chain: ChainMedia,
    caplog: pytest.LogCaptureFixture,
    name: str,
) -> None:
    body = (
        _clip("matroska", [_video("hevc"), _audio()], "2.021000", "convert")
        if name.endswith(".mkv")
        else _clip("mov", [_video(width=3840, height=2160), _audio()], "1.234000", "convert")
    )
    with caplog.at_level("DEBUG"):
        _path, registry, receipt = _capture(tmp_path, name, body)
        try:
            _workspace(registry, receipt)
        finally:
            receipt.release()

    text = caplog.text
    assert name not in text and str(tmp_path) not in text
    assert "2.021" not in text and "1.234" not in text and "2021" not in text and "1234" not in text


def test_the_retired_capture_probe_is_gone_so_no_preview_bound_can_drop_a_source() -> None:
    assert not hasattr(QualifiedAVMediaAdapter, "probe_authoring_source_duration")
    assert callable(getattr(QualifiedAVMediaAdapter, "probe_reference_duration", None))


@pytest.mark.parametrize(
    ("heading", "head", "expected"),
    [
        ("an mp4 whose index is missing", MP4_HEAD, "reference_codec_unsupported"),
        (
            "a matroska file with a codec outside the lists",
            EBML_HEAD,
            "reference_codec_unsupported",
        ),
        ("a text file", TEXT_HEAD, "reference_container_unsupported"),
        ("random bytes", bytes(range(16)), "reference_container_unsupported"),
        ("nothing", b"", "reference_container_unsupported"),
    ],
)
def test_one_function_names_the_code_of_a_refused_probe_for_capture_and_initialize(
    heading: str, head: bytes, expected: str
) -> None:
    from comfyui_h3_context.core.authoring_reference_input import reference_probe_refusal_code

    assert reference_probe_refusal_code(head) == expected, heading
    assert render_source._reference_refusal_code(None, "media_process_failed", head) == expected


@pytest.mark.parametrize(
    ("seconds", "width", "height", "rate", "pix_fmt", "family"),
    [
        ("2.000000", 3840, 2160, "24/1", "yuv420p", "mov,mp4,m4a,3gp,3g2,mj2"),
        ("2.000000", 640, 360, "30000/1001", "yuv420p", "mov,mp4,m4a,3gp,3g2,mj2"),
        ("2.000000", 640, 360, "24/1", "yuv420p10le", "mov,mp4,m4a,3gp,3g2,mj2"),
        ("30.001000", 640, 360, "24/1", "yuv420p", "mov,mp4,m4a,3gp,3g2,mj2"),
        ("2.000000", 640, 360, "24/1", "yuv420p", "matroska,webm"),
    ],
    ids=["size", "frame-rate", "pixel-format", "over-thirty-seconds", "container"],
)
def test_the_preview_keeps_every_admission_bound_the_capture_probe_no_longer_applies(
    seconds: str, width: int, height: int, rate: str, pix_fmt: str, family: str
) -> None:
    value = {
        "format": {"format_name": family, "duration": seconds},
        "streams": [_video(width=width, height=height, rate=rate, pix_fmt=pix_fmt), _audio()],
    }

    with pytest.raises(AVMediaAdapterError) as refused:
        QualifiedAVMediaAdapter._authoring_preview_source_facts(
            cast(Any, value), source_fps=24, source_start_frame=0, frames=1
        )
    assert refused.value.code in {"preview_source_unsupported", "preview_source_too_long"}
