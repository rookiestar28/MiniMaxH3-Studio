"""The final render's sound spans for sources whose time base does not divide by 24.

The composition contract floors a frame's source time to a whole source tick and then to a sample,
so a 25 fps source gives spans a few samples off the 2000 of one output frame. The render graph
must accept that rounding, place each run from one anchor, and still refuse a real disagreement.
"""

from __future__ import annotations

import hashlib
import importlib
import json
import logging
import os
import shutil
import subprocess
import time
from collections.abc import Callable
from dataclasses import replace
from fractions import Fraction
from pathlib import Path
from types import SimpleNamespace
from typing import Any, cast

import pytest
from test_m25_authoring_render_jobs import long_plan
from test_m25_authoring_render_process import process_session
from test_m25_render_planner import _currentness, _enabled_source_fact

from comfyui_h3_context.adapters import authoring_render_executor as executor
from comfyui_h3_context.adapters import av_reconstruction_media as media_module
from comfyui_h3_context.adapters.authoring_render_leases import RenderSourceTiming
from comfyui_h3_context.adapters.authoring_render_probe import measure_render_output
from comfyui_h3_context.adapters.authoring_render_process import pin_render_executable
from comfyui_h3_context.adapters.authoring_render_source import _reference_input_whitelists
from comfyui_h3_context.adapters.authoring_render_store import RenderOutputStore
from comfyui_h3_context.adapters.authoring_video_facts import (
    AuthoringVideoFactsError,
    probe_authoring_video_facts,
)
from comfyui_h3_context.adapters.av_reconstruction_media import QualifiedAVMediaAdapter
from comfyui_h3_context.adapters.media_subprocess import create_output_lease
from comfyui_h3_context.core import render_planner
from comfyui_h3_context.core.authoring_render_jobs import render_plan_fingerprint
from comfyui_h3_context.core.av_reconstruction import qualified_ffmpeg_capability
from comfyui_h3_context.core.canonical import canonical_fingerprint
from comfyui_h3_context.core.composition_contract import (
    PublicAsset,
    Rational,
    TimingLandmark,
    decode_public_snapshot,
    public_snapshot_fingerprint,
)

_ROOT = Path(__file__).resolve().parents[1]
_LOGGER_NAME = "comfyui_h3_context.adapters.authoring_render_graph"


def _graphs() -> Any:
    return importlib.import_module(_LOGGER_NAME)


# --------------------------------------------------------------------------- schedule, no media


def _with_spans(plan: Any, change: Callable[[int, Any], Any]) -> Any:
    """The same plan with each frame's sound span changed, and its chunk fingerprints remade."""

    chunks = []
    for chunk in plan.resolved_operations:
        frames = tuple(
            replace(frame, audio_span=change(frame.frame, frame.audio_span))
            for frame in chunk.frames
        )
        changed = replace(chunk, frames=frames)
        chunks.append(
            replace(
                changed, chunk_fingerprint=canonical_fingerprint(changed.fingerprint_material())
            )
        )
    return replace(plan, resolved_operations=tuple(chunks))


def _first_sounding_run() -> tuple[Any, int, int]:
    """A plan with sound, and the first and end frame of one run long enough to disturb."""

    plan = long_plan()
    for run in _graphs().compile_render_schedule(plan).audio:
        if run.asset_id is not None and run.end - run.start >= 6 * 2000:
            return plan, run.start // 2000, run.end // 2000
    raise AssertionError("the fixture plan has no run of six sounding frames")


def _shift_source(span: Any, samples: int) -> Any:
    return replace(
        span,
        source_start_sample=span.source_start_sample + samples,
        source_end_sample=span.source_end_sample + samples,
    )


@pytest.mark.parametrize("length", [1951, 2000, 2049])
def test_a_span_within_the_rounding_bound_keeps_the_runs(length: int) -> None:
    plan, first, _ = _first_sounding_run()

    def change(frame: int, span: Any) -> Any:
        if frame != first + 2:
            return span
        return replace(span, source_end_sample=span.source_start_sample + length)

    expected = _graphs().compile_render_schedule(plan).audio
    assert _graphs().compile_render_schedule(_with_spans(plan, change)).audio == expected


@pytest.mark.parametrize("length", [1900, 1950, 2050])
def test_a_span_outside_the_rounding_bound_is_refused(length: int) -> None:
    plan, first, _ = _first_sounding_run()

    def change(frame: int, span: Any) -> Any:
        if frame != first + 2:
            return span
        return replace(span, source_end_sample=span.source_start_sample + length)

    with pytest.raises(_graphs().RenderGraphError, match="plan_mismatch"):
        _graphs().compile_render_schedule(_with_spans(plan, change))


@pytest.mark.parametrize("shift", [-48, 1, 49])
def test_a_floored_start_inside_a_run_does_not_split_it(shift: int) -> None:
    plan, first, _ = _first_sounding_run()

    def change(frame: int, span: Any) -> Any:
        if frame != first + 3 or span.source_start_sample + shift < 0:
            return span
        return _shift_source(span, shift)

    expected = _graphs().compile_render_schedule(plan).audio
    assert _graphs().compile_render_schedule(_with_spans(plan, change)).audio == expected


def test_a_jump_inside_a_run_is_refused() -> None:
    plan, first, _ = _first_sounding_run()

    def change(frame: int, span: Any) -> Any:
        return _shift_source(span, 50) if frame == first + 3 else span

    with pytest.raises(_graphs().RenderGraphError, match="plan_mismatch"):
        _graphs().compile_render_schedule(_with_spans(plan, change))


def test_a_run_resumed_after_a_gap_takes_its_own_anchor() -> None:
    plan, first, end = _first_sounding_run()
    gap = first + 2

    def change(frame: int, span: Any) -> Any:
        if frame == gap:
            return None
        # The part after the gap sits 700 samples later in the source: too far for one anchor.
        return _shift_source(span, 700) if gap < frame < end else span

    schedule = _graphs().compile_render_schedule(_with_spans(plan, change))
    resumed = next(run for run in schedule.audio if run.start == (gap + 1) * 2000)
    before = next(run for run in schedule.audio if run.end == gap * 2000)
    assert resumed.asset_id == before.asset_id
    assert resumed.source_start == before.source_start + (gap + 1 - first) * 2000 + 700


def test_a_refused_graph_writes_one_line_without_content(
    caplog: pytest.LogCaptureFixture,
) -> None:
    plan, first, _ = _first_sounding_run()

    def change(frame: int, span: Any) -> Any:
        return _shift_source(span, 5000) if frame == first + 3 else span

    changed = _with_spans(plan, change)
    prepared = object.__new__(executor.PreparedRenderAssets)
    object.__setattr__(prepared, "plan_fingerprint", render_plan_fingerprint(changed))
    with caplog.at_level(logging.WARNING, logger=_LOGGER_NAME):
        with pytest.raises(_graphs().RenderGraphError):
            _graphs().build_render_graph(plan=changed, prepared=prepared)
    lines = [record.getMessage() for record in caplog.records if record.name == _LOGGER_NAME]
    assert len(lines) == 1
    assert lines[0].startswith("authoring render graph refused: code=plan_mismatch site=")
    assert lines[0].rsplit("=", 1)[1].isdigit()


# --------------------------------------------------------------------------- real media

# name, frame rate, extra muxer options
_RATES = [
    ("24", "24", ()),
    ("25", "25", ()),
    ("2997", "30000/1001", ()),
    ("30", "30", ()),
    ("50", "50", ()),
    ("29089", "29089/1000", ()),
    ("30-ms-timebase", "30", ("-video_track_timescale", "1000")),
    ("30-fine-timebase", "30", ("-video_track_timescale", "90000")),
]


def _tools() -> tuple[Path, Path]:
    ffmpeg = os.environ.get("H3_CONTEXT_AUTHORIZED_FFMPEG_PATH")
    ffprobe = os.environ.get("H3_CONTEXT_AUTHORIZED_FFPROBE_PATH")
    if not ffmpeg or not ffprobe:
        pytest.skip("authorized FFmpeg paths are not set")
    return Path(ffmpeg), Path(ffprobe)


def _source(
    ffmpeg: Path, target: Path, rate: str, extra: tuple[str, ...], sound: str = "whole"
) -> Path:
    command = [str(ffmpeg), "-v", "error", "-nostdin", "-n"]
    command += ["-f", "lavfi", "-i", f"testsrc2=size=640x360:rate={rate}:duration=2"]
    if sound == "late":
        command += ["-itsoffset", "0.08"]
    command += ["-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=2"]
    if sound == "gap":
        command += ["-af", "aselect='not(between(t,0.7,1.0))'"]
    command += ["-vf", "setparams=range=tv:color_primaries=bt709:color_trc=bt709:colorspace=bt709,"]
    command[-1] += "setsar=1"
    command += [
        "-c:v",
        "libx264",
        "-preset",
        "veryfast",
        "-crf",
        "20",
        "-bf",
        "0",
        "-pix_fmt",
        "yuv420p",
    ]
    command += ["-color_range", "tv", "-colorspace", "bt709", "-color_primaries", "bt709"]
    command += ["-color_trc", "bt709", "-c:a", "aac", "-ar", "48000", "-ac", "2", *extra]
    command += ["-movflags", "+faststart", str(target)]
    subprocess.run(command, check=True, stdin=subprocess.DEVNULL, capture_output=True, timeout=120)
    return target


def _converted(adapter: QualifiedAVMediaAdapter, path: Path, target: Path) -> Path:
    payload = adapter.probe_authoring_video_source(
        source_path=path,
        deadline=time.monotonic() + 120,
        reference_input=_reference_input_whitelists(),
    ).probe_payload
    output = create_output_lease(adapter._scratch_root, suffix=".mp4")
    try:
        adapter.normalize_generated_authoring_source(
            source_path=path,
            output=output,
            deadline=time.monotonic() + 300,
            unspecified_colour=media_module.unspecified_colour_fields(payload),
            reference_input=_reference_input_whitelists(),
            standard_definition=media_module.standard_definition_source(payload),
            downscale=media_module.oversize_source(payload),
            square_pixels=media_module.square_pixel_source(payload),
        )
        shutil.copyfile(output.path, target)
    finally:
        output.release()
    return target


def _film(
    tmp_path: Path,
    rate: str,
    extra: tuple[str, ...],
    *,
    audio: dict[str, object] | None = None,
    sound_short_by: int | None = None,
    sound: str = "whole",
) -> tuple[Any, Any, Any, Path]:
    """One clip of the whole source: facts, plan and graph, then the rendered and measured film."""

    ffmpeg, ffprobe = _tools()
    path = _source(ffmpeg, tmp_path / "source.mp4", rate, extra, sound)
    adapter = QualifiedAVMediaAdapter(
        ffmpeg_path=ffmpeg,
        ffprobe_path=ffprobe,
        scratch_root=(tmp_path / "probe").resolve(),
        clock_ms=lambda: int(time.time() * 1000),
    )
    if sound != "whole":
        with pytest.raises(AuthoringVideoFactsError):
            probe_authoring_video_facts(path, adapter, time.monotonic() + 120)
        path = _converted(adapter, path, tmp_path / "converted.mp4")
    facts = probe_authoring_video_facts(path, adapter, time.monotonic() + 120)
    if sound != "whole":
        # The converted copy must still have a time base that the floor rounds.
        assert facts.source_time_base.den % 24 != 0
    embedded = facts.embedded_audio
    asset = PublicAsset(
        "asset-source",
        "video",
        Rational(facts.source_time_base.num, facts.source_time_base.den),
        facts.frame_count,
        embedded.canonical_sample_count,
        embedded.disposition,
        "nonnegative_monotonic_v1",
        tuple(
            TimingLandmark(row.frame_index, row.pts, row.dts, row.duration_ticks)
            for row in facts.landmarks
        ),
    )
    base = Fraction(facts.source_time_base.num, facts.source_time_base.den)
    last = facts.landmarks[-1]
    seconds = (last.pts + last.duration_ticks - facts.landmarks[0].pts) * base
    frames = int(seconds * 24)

    fixture = _ROOT / "tests" / "fixtures" / "m25_10_composition_contract_v1.json"
    wire = json.loads(fixture.read_text("utf-8"))["snapshot"]
    template = wire["clips"][0]
    wire["output"].update(width=640, height=360, duration_frames=frames)
    wire["tracks"] = [
        dict(track_id="track-primary", kind="primary_video", order=0, enabled=True, locked=False)
    ]
    wire["assets"] = [asset.to_wire()]
    clip = {
        **template,
        "clip_id": "clip-source",
        "asset_id": "asset-source",
        "start_frame": 0,
        "duration_frames": frames,
        "source_start_frame": 0,
    }
    if audio is not None:
        clip["audio"] = audio
    wire["clips"] = [clip]
    wire["public_fingerprint"] = public_snapshot_fingerprint(wire)
    snapshot = decode_public_snapshot(wire)

    body = path.read_bytes()
    fingerprint = "sha256:" + hashlib.sha256(body).hexdigest()
    end_ms = int((last.pts + last.duration_ticks) * base * 1000 + Fraction(999, 1000))
    fact = _enabled_source_fact(
        asset_id="asset-source",
        origin="context_video",
        width=facts.width,
        height=facts.height,
        duration_ms=end_ms,
    )
    fact = replace(
        fact,
        source_fingerprint=fingerprint,
        size_bytes=len(body),
        source_facts_fingerprint=render_planner.source_facts_fingerprint(
            asset_id="asset-source",
            source_id="asset-source",
            origin="context_video",
            width=facts.width,
            height=facts.height,
            size_bytes=len(body),
            duration_milliseconds=end_ms,
            source_profile_fingerprint=cast(str, fact.source_profile_fingerprint),
            color_facts_fingerprint=cast(str, fact.color_facts_fingerprint),
        ),
    )
    manifest = render_planner.PrivateSourceFactsManifest(
        schema_version=render_planner.PRIVATE_SOURCE_FACTS_MANIFEST_SCHEMA,
        workspace_handle=snapshot.workspace_handle,
        workspace_revision=snapshot.workspace_revision,
        timeline_revision=snapshot.timeline_revision,
        public_fingerprint=snapshot.public_fingerprint,
        generation=3,
        facts=(fact,),
        manifest_fingerprint="sha256:" + "0" * 64,
    )
    manifest = replace(
        manifest,
        manifest_fingerprint=render_planner.private_source_manifest_fingerprint(manifest),
    )
    from test_m25_render_planner import (
        FONT_LICENSE_FINGERPRINT,
        FONT_MANIFEST_FINGERPRINT,
        FONT_PACKAGE_FINGERPRINT,
    )

    fonts = render_planner.PackagedFontFacts(
        schema_version=render_planner.FONT_FACTS_SCHEMA,
        manifest_schema_version="h3.authoring.packaged_font_manifest.v1",
        profile_id="h3.authoring.font_profile.v1",
        fallback_order=("h3.font.noto_sans.v1",),
        license_spdx_id="OFL-1.1",
        manifest_fingerprint=FONT_MANIFEST_FINGERPRINT,
        package_fingerprint=FONT_PACKAGE_FINGERPRINT,
        license_file_fingerprint=FONT_LICENSE_FINGERPRINT,
        title_bindings=(),
        facts_fingerprint="sha256:" + "0" * 64,
    )
    fonts = replace(fonts, facts_fingerprint=render_planner.packaged_font_facts_fingerprint(fonts))
    plan = render_planner.plan_render(
        snapshot=snapshot,
        source_manifest=manifest,
        currentness=_currentness(manifest),
        font_facts=fonts,
    )

    (tmp_path / "renders").mkdir()
    stage = RenderOutputStore(tmp_path / "renders").begin(
        "render-" + "e" * 32, "sha256:" + "e" * 64
    )
    sample_count = asset.source_sample_count
    if sound_short_by is not None:
        sample_count = 2000 * frames - sound_short_by
    media = executor.PreparedRenderMedia(
        asset_id="asset-source",
        origin="context_video",
        path=stage.write_input(body, suffix=".mp4"),
        width=facts.width,
        height=facts.height,
        source_fingerprint=fingerprint,
        staged_fingerprint=fingerprint,
        timing=RenderSourceTiming(asset.source_frame_count, sample_count, asset.landmarks),
    )
    prepared = executor.PreparedRenderAssets((media,), (), render_plan_fingerprint(plan), stage)
    program = _graphs().build_render_graph(plan=plan, prepared=prepared)
    control = SimpleNamespace(deadline=time.monotonic() + 300, is_cancelled=lambda: False)
    capability = qualified_ffmpeg_capability()
    with (
        pin_render_executable(
            ffmpeg, "sha256:" + capability.ffmpeg_sha256.lower(), control=control
        ) as renderer,
        pin_render_executable(
            ffprobe, "sha256:" + capability.ffprobe_sha256.lower(), control=control
        ) as probe,
        process_session() as session,
    ):
        executor.run_prepared_render(
            plan=plan,
            prepared=prepared,
            renderer=renderer,
            session=session,
            control=control,
        )
        measured = measure_render_output(
            path=stage.output_path,
            probe=probe,
            session=session,
            control=control,
            check_staging=stage.check_budget,
        )
    return plan, program, measured, stage.output_path


@pytest.mark.parametrize(("rate", "extra"), [r[1:] for r in _RATES], ids=[r[0] for r in _RATES])
def test_a_clip_with_sound_renders_at_every_frame_rate(
    tmp_path: Path, rate: str, extra: tuple[str, ...]
) -> None:
    plan, program, measured, _ = _film(tmp_path, rate, extra)
    frames = plan.output_profile.duration_frames
    assert plan.emits_audio_stream
    assert measured.frame_count == frames
    assert measured.audio_effective_samples == 2000 * frames
    if rate == "24":
        assert "apad" not in program.filter_graph


def test_a_clip_with_volume_and_fades_renders_at_25_frames(tmp_path: Path) -> None:
    plan, _, measured, _ = _film(
        tmp_path,
        "25",
        (),
        audio={"gain_mb": -600, "muted": False, "fade_in_frames": 6, "fade_out_frames": 6},
    )
    assert measured.audio_effective_samples == 2000 * plan.output_profile.duration_frames


def test_a_run_past_the_counted_sound_is_padded_to_its_length(tmp_path: Path) -> None:
    # Only the staged timing is shortened: the plan and the file are those of a whole clip.
    plan, program, measured, _ = _film(tmp_path, "25", (), sound_short_by=40)
    frames = plan.output_profile.duration_frames
    assert f"apad=whole_len={2000 * frames}" in program.filter_graph
    assert measured.audio_effective_samples == 2000 * frames


def _peak(samples: memoryview, start: float, end: float) -> int:
    return max(abs(value) for value in samples[int(start * 48_000) : int(end * 48_000)])


@pytest.mark.parametrize("rate", ["25", "29089/1000"])
@pytest.mark.parametrize("sound", ["late", "gap"])
def test_a_converted_clip_with_late_or_gapped_sound_renders_in_step(
    tmp_path: Path, rate: str, sound: str
) -> None:
    # The two repairs together: the converter fills the sound, then the graph places it.
    plan, _, measured, film = _film(tmp_path, rate, (), sound=sound)
    frames = plan.output_profile.duration_frames
    assert measured.frame_count == frames
    assert measured.audio_effective_samples == 2000 * frames
    ffmpeg, _ffprobe = _tools()
    command = [str(ffmpeg), "-v", "error", "-nostdin", "-i", str(film), "-map", "0:a:0"]
    command += ["-ac", "1", "-ar", "48000", "-f", "s16le", "-"]
    decoded = subprocess.run(
        command, check=True, stdin=subprocess.DEVNULL, capture_output=True, timeout=120
    ).stdout
    samples = memoryview(decoded).cast("h")
    silent = (0.01, 0.06) if sound == "late" else (0.75, 0.95)
    loud = [(0.2, 0.6), (1.2, 1.8)]
    assert _peak(samples, *silent) < 200
    assert all(_peak(samples, *window) > 2000 for window in loud)
