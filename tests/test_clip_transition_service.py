"""The clip transition service over a real editor: its four actions and what they publish.

The editor, the Production import, the admission and the placement are real. Two media steps are
substituted: reading a window's pictures, and probing a video file.
"""

from __future__ import annotations

import hashlib
import itertools
import json
import threading
import time
from collections.abc import Iterator
from contextlib import contextmanager
from dataclasses import replace
from pathlib import Path
from types import SimpleNamespace
from typing import Any, cast

import pytest
from test_m25_29_production_authoring_import import (
    _authoring_action,
    _import_request,
    _registries_with_ready_output,
)

from comfyui_h3_context.adapters import clip_transition_service as service_module
from comfyui_h3_context.adapters import comfyui_authoring_workspace as workspace_module
from comfyui_h3_context.adapters.authoring_generated_source import stage_generated_authoring_source
from comfyui_h3_context.adapters.authoring_render_source import claim_render_source
from comfyui_h3_context.adapters.av_reconstruction_media import (
    AuthoringVideoProbePayload,
    QualifiedAVMediaAdapter,
)
from comfyui_h3_context.adapters.clip_transition_authority import ClipTransitionAuthority
from comfyui_h3_context.adapters.clip_transition_output import (
    ClipTransitionStore,
    read_saved_output,
)
from comfyui_h3_context.adapters.clip_transition_service import ClipTransitionService
from comfyui_h3_context.adapters.segment_artifact_store import PrivateSegmentArtifactStore
from comfyui_h3_context.adapters.sequence_continuation_store import TailPayload
from comfyui_h3_context.core.clip_transition import CheckResult, ClipTransitionError
from comfyui_h3_context.core.clip_transition_protocol import (
    BeginRequest,
    CancelRequest,
    CheckRequest,
    CompleteRequest,
    SavedOutput,
)
from comfyui_h3_context.core.nle_authoring_contract import (
    NLE_AUTHORING_PROFILE_ID,
    NLE_AUTHORING_SCHEMA,
    NLE_OPERATION_PROFILE_ID,
    TIMELINE_TRANSACTION_SCHEMA_V2,
)
from comfyui_h3_context.core.sequence_continuation import SequenceContinuationError

FRAMES = 56
WIDTH, HEIGHT = 320, 256
NAME = "transition_00001_.mp4"
# Request ids of the editor actions: a repeated id is answered from the ledger, not run again.
_SERIAL = itertools.count(1)


def _probe_wire(frame_count: int, *, sound: bool = False) -> bytes:
    """A 24 fps H.264 video of ``frame_count`` square-pixel pictures, silent unless ``sound``."""

    wire: dict[str, Any] = {
        "streams": [
            {
                "index": 0,
                "codec_type": "video",
                "codec_name": "h264",
                "width": WIDTH,
                "height": HEIGHT,
                "pix_fmt": "yuv420p",
                "sample_aspect_ratio": "1:1",
                "color_range": "tv",
                "color_space": "bt709",
                "color_primaries": "bt709",
                "color_transfer": "bt709",
                "time_base": "1/90000",
                "start_pts": 0,
            }
        ],
        "frames": [
            {
                "media_type": "video",
                "stream_index": 0,
                "pts": pts,
                "pkt_dts": pts,
                "duration": 3750,
            }
            for pts in range(0, frame_count * 3750, 3750)
        ],
        "programs": [],
        "stream_groups": [],
    }
    if sound:
        # 48 kHz AAC, 2,000 samples for each picture; only the last frame carries padding.
        samples = frame_count * 2_000
        wire["streams"].append(
            {
                "index": 1,
                "codec_type": "audio",
                "codec_name": "aac",
                "sample_fmt": "fltp",
                "sample_rate": "48000",
                "channels": 2,
                "channel_layout": "stereo",
                "time_base": "1/48000",
                "start_pts": 0,
            }
        )
        wire["frames"] += [
            {
                "media_type": "audio",
                "stream_index": 1,
                "pts": start,
                "pkt_dts": start,
                "duration": min(1024, samples - start),
                "nb_samples": 1024,
            }
            for start in range(0, samples, 1024)
        ]
    return json.dumps(wire, separators=(",", ":")).encode()


def _adapter(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> QualifiedAVMediaAdapter:
    scratch = (tmp_path / "authoring-scratch").resolve()
    scratch.mkdir()
    adapter = object.__new__(QualifiedAVMediaAdapter)
    adapter._scratch_root = scratch

    def probe(
        _self: QualifiedAVMediaAdapter, *, source_path: Path, **_: object
    ) -> AuthoringVideoProbePayload:
        body = source_path.read_bytes()
        transition = body.startswith(b"transition")
        # A generation's video always has the finished sound; "transition-silent" is the fault.
        sound = transition and not body.startswith(b"transition-silent")
        return AuthoringVideoProbePayload(
            _probe_wire(80 if transition else FRAMES, sound=sound),
            "sha256:" + hashlib.sha256(body).hexdigest(),
            len(body),
        )

    monkeypatch.setattr(QualifiedAVMediaAdapter, "probe_authoring_video_source", probe)
    return adapter


def _window(*_: object, width: int, height: int, **__: object) -> TailPayload:
    return TailPayload(
        frames=bytes(39 * width * height * 3), pcm=b"", width=width, height=height, channels=0
    )


def _clip(clip_id: str, asset_id: str, track_id: str, start: int) -> dict[str, object]:
    return {
        "kind": "insert_asset_clip",
        "payload": {
            "clip": {
                "clip_id": clip_id,
                "asset_id": asset_id,
                "track_id": track_id,
                "start_frame": start,
                "duration_frames": FRAMES,
                "source_start_frame": 0,
                "enabled": True,
                "transform": {
                    "anchor_x_bp": 5000,
                    "anchor_y_bp": 5000,
                    "position_x_bp": 0,
                    "position_y_bp": 0,
                    "scale_x_bp": 10000,
                    "scale_y_bp": 10000,
                    "rotation_mdeg": 0,
                },
                "crop": {"left_bp": 0, "top_bp": 0, "right_bp": 0, "bottom_bp": 0},
                "opacity_bp": 10000,
                "blend": "normal",
                "text": None,
                "transition": {"kind": "none", "duration_frames": 0},
                "effect": {
                    "kind": "none",
                    "brightness_permille": 0,
                    "contrast_permille": 1000,
                    "saturation_permille": 1000,
                },
            }
        },
    }


class Studio:
    """An editor with two touching clips of two imported videos, and the service over it."""

    def __init__(
        self,
        tmp_path: Path,
        monkeypatch: pytest.MonkeyPatch,
        *,
        segments: int = 2,
        imports: tuple[int, ...] = (0, 1),
    ) -> None:
        self.tmp_path = tmp_path
        self.adapter = _adapter(tmp_path, monkeypatch)
        production, projection, authoring, before, history, _ = _registries_with_ready_output(
            tmp_path, segment_count=segments, frame_count=FRAMES, width=WIDTH, height=HEIGHT
        )
        self.production, self.projection, self.authoring = production, projection, authoring
        first = authoring.import_production_outputs(
            _import_request(projection, before, history, output_indexes=imports),
            production_registry=production,
            media_adapter=self.adapter,
            deadline=time.monotonic() + 30.0,
        )
        self.handle = cast(str, before["workspace_handle"])
        assets = [row.asset_id for row in first.receipt.rows]
        # With one imported video both clips show it.
        self.left_asset, self.right_asset = assets[0], assets[-1]
        state = self.history()["authoring"]
        self.track = next(
            row["track_id"] for row in state["tracks"] if row["kind"] == "primary_video"
        )
        self.apply(
            _clip("clip.a", self.left_asset, self.track, 0),
            _clip("clip.b", self.right_asset, self.track, FRAMES),
        )

        monkeypatch.setattr(service_module, "read_transition_window", _window)
        self.skew = 0.0
        self.output_root = tmp_path / "output"
        self.output_root.mkdir()
        self.stores: list[PrivateSegmentArtifactStore] = []
        self.authority = ClipTransitionAuthority(clock=self.clock)
        self.service = ClipTransitionService(
            registry=authoring,
            authority=self.authority,
            store=ClipTransitionStore(open_store=self._open_store, clock_ms=lambda: 2_000),
            media=self._media,
            reader=lambda *_: cast(Any, object()),
            host_runs=lambda: True,
            output_root=lambda: self.output_root,
            clock=self.clock,
        )

    def clock(self) -> float:
        return time.monotonic() + self.skew

    def _open_store(self) -> PrivateSegmentArtifactStore:
        self.stores.append(
            PrivateSegmentArtifactStore(self.tmp_path / "transition-store", clock_ms=lambda: 2_000)
        )
        return self.stores[-1]

    @contextmanager
    def _media(self, _deadline: float) -> Iterator[Any]:
        yield SimpleNamespace(
            ffmpeg_path=Path("ffmpeg"), ffprobe_path=Path("ffprobe"), adapter=self.adapter
        )

    def history(self) -> dict[str, Any]:
        answer = self.authoring.dispatch(
            _authoring_action(
                f"read.{next(_SERIAL)}",
                "read_timeline_history",
                workspace_handle=self.handle,
            )
        )
        assert answer.body is not None
        return cast(dict[str, Any], answer.body)

    def apply(self, *commands: dict[str, object]) -> dict[str, Any]:
        state = self.history()["authoring"]
        request = f"edit.{next(_SERIAL)}"
        answer = self.authoring.dispatch(
            _authoring_action(request, "apply_timeline_transaction")
            | {
                "payload": {
                    "schema": TIMELINE_TRANSACTION_SCHEMA_V2,
                    "authoring_schema": NLE_AUTHORING_SCHEMA,
                    "profile_id": NLE_AUTHORING_PROFILE_ID,
                    "operation_profile_id": NLE_OPERATION_PROFILE_ID,
                    "request_id": request,
                    "transaction_id": "tx." + request,
                    "workspace_handle": self.handle,
                    "expected_workspace_revision": state["workspace_revision"],
                    "expected_timeline_revision": state["timeline_revision"],
                    "expected_timeline_fingerprint": state["timeline_fingerprint"],
                    "expected_authoring_fingerprint": state["authoring_fingerprint"],
                    "commands": list(commands),
                }
            }
        )
        assert answer.status == 200 and answer.body is not None
        return cast(dict[str, Any], answer.body)

    def clips(self) -> list[tuple[int, int, str]]:
        return sorted(
            (row["start_frame"], row["duration_frames"], row["asset_id"])
            for row in self.history()["authoring"]["clips"]
        )

    def begin(self) -> dict[str, Any]:
        answer = self.service.begin(
            BeginRequest(self.handle, "clip.a", "clip.b", "keep_going", None, None, True, 8)
        )
        return cast(dict[str, Any], answer["run"])

    def finish(self, run: dict[str, Any], *, connects: bool = True, worst: int = 100) -> None:
        """What the try's graph does to the handles."""

        self.authority.redeem_window(run["left"]["handle"])
        self.authority.redeem_window(run["right"]["handle"])
        self.authority.redeem_capture(run["capture_handle"])
        self.authority.record_check(run["capture_handle"], CheckResult(connects, worst))

    def saved(self, run: dict[str, Any], body: bytes) -> SavedOutput:
        folder = self.output_root / "h3_clip_transition" / f"{run['operation_id']}-{run['try']}"
        folder.mkdir(parents=True, exist_ok=True)
        (folder / NAME).write_bytes(body)
        # As a Windows host reports the folder.
        return SavedOutput(NAME, f"h3_clip_transition\\{run['operation_id']}-{run['try']}")

    def complete(
        self, run: dict[str, Any], output: SavedOutput | None, **keywords: Any
    ) -> dict[str, Any]:
        return cast(
            dict[str, Any],
            self.service.complete(
                CompleteRequest(self.handle, run["operation_id"], run["try"], output), **keywords
            ),
        )

    def check(self) -> dict[str, Any]:
        return cast(
            dict[str, Any], self.service.check(CheckRequest(self.handle, "clip.a", "clip.b"))
        )

    def release(self) -> None:
        self.authoring.dispatch(
            _authoring_action(
                f"release.{next(_SERIAL)}",
                "release_workspace",
                workspace_handle=self.handle,
            )
        )

    def projection_now(self) -> dict[str, Any]:
        entry = self.authoring._entries[self.handle]
        return cast(dict[str, Any], self.authoring._projection(self.handle, entry))

    def stored(self) -> int:
        root = self.tmp_path / "transition-store"
        return sum(1 for path in root.rglob("*") if path.is_file() and path.suffix == ".bin")

    def placed_body(self, asset_id: str) -> bytes:
        """The bytes of the video the editor renders for ``asset_id``."""

        source = self.authoring._entries[self.handle].transition_outputs[asset_id].source
        borrower = source.borrow_for_render()
        try:
            path = borrower.path
            assert path is not None
            return path.read_bytes()
        finally:
            borrower.release()


def _code(action: Any) -> str:
    with pytest.raises(ClipTransitionError) as refusal:
        action()
    return refusal.value.code


def test_check_says_what_the_control_shows_and_reads_no_media(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    studio = Studio(tmp_path, monkeypatch)

    def refused(_deadline: float) -> Any:
        raise AssertionError("check read media")

    studio.service._media = refused
    answer = studio.check()

    assert answer["outcome"] == "eligible"
    assert (answer["width"], answer["height"], answer["smaller"]) == (WIDTH, HEIGHT, False)
    assert answer["other"] == "none"


def test_a_connecting_first_try_is_placed_once_and_one_undo_takes_it_back(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    studio = Studio(tmp_path, monkeypatch)
    before = studio.clips()
    run = studio.begin()
    assert run["try"] == 1 and run["output_prefix"].endswith(f"{run['operation_id']}-1/transition")
    assert run["left"]["has_sound"] is False and 0 <= run["noise_seed"] < 2**53
    studio.finish(run)
    output = studio.saved(run, b"transition-one")

    answer = studio.complete(run, output)

    assert answer["outcome"] == "placed" and answer["connects"] is True
    assert answer["retained"] == "unavailable"
    assert studio.clips() == [
        (0, FRAMES, studio.left_asset),
        (FRAMES, 80, answer["asset_id"]),
        (FRAMES + 80, FRAMES, studio.right_asset),
    ]
    assert studio.placed_body(answer["asset_id"]) == b"transition-one"
    assert studio.stored() == 1
    assert studio.complete(run, output) == answer
    assert len(studio.clips()) == 3

    history = studio.history()
    studio.apply({"kind": "undo", "payload": {"history_cursor": history["undo_cursor"]}})
    assert studio.clips() == before
    history = studio.history()
    studio.apply({"kind": "redo", "payload": {"history_cursor": history["redo_cursor"]}})
    assert len(studio.clips()) == 3


@pytest.mark.parametrize(
    ("second", "kept", "connects"),
    [
        ((True, 100), b"transition-two", True),
        ((False, 500), b"transition-two", False),
        ((False, 1_200), b"transition-one", False),
        (None, b"transition-one", False),
    ],
    ids=["second-connects", "second-is-better", "first-is-better", "second-has-no-video"],
)
def test_a_first_try_that_does_not_connect_runs_again(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    second: tuple[bool, int] | None,
    kept: bytes,
    connects: bool,
) -> None:
    studio = Studio(tmp_path, monkeypatch)
    first = studio.begin()
    studio.finish(first, connects=False, worst=900)
    output = studio.saved(first, b"transition-one")

    again = studio.complete(first, output)

    assert again["outcome"] == "run" and again["run"]["try"] == 2
    run = again["run"]
    assert run["operation_id"] == first["operation_id"]
    assert run["noise_seed"] != first["noise_seed"]
    assert run["output_prefix"] != first["output_prefix"]
    with pytest.raises(SequenceContinuationError):
        studio.authority.redeem_window(first["left"]["handle"])
    assert studio.complete(first, output) == again
    assert studio.stored() == 0 and len(studio.clips()) == 2
    # The first try's video was read when it arrived; its folder may be cleaned meanwhile.
    (studio.output_root / "h3_clip_transition" / f"{first['operation_id']}-1" / NAME).unlink()

    if second is None:
        answer = studio.complete(run, None)
    else:
        studio.finish(run, connects=second[0], worst=second[1])
        answer = studio.complete(run, studio.saved(run, b"transition-two"))

    assert answer["outcome"] == "placed" and answer["connects"] is connects
    assert studio.placed_body(answer["asset_id"]) == kept
    assert studio.stored() == 1


def test_a_first_try_without_a_video_ends_the_operation(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    studio = Studio(tmp_path, monkeypatch)
    run = studio.begin()

    answer = studio.complete(run, None)

    assert answer["outcome"] == "ended"
    assert studio.complete(run, None) == answer
    assert len(studio.clips()) == 2 and studio.check()["other"] == "none"
    assert _code(lambda: studio.complete(dict(run, **{"try": 2}), None)) == "transition_stale"
    with pytest.raises(SequenceContinuationError):
        studio.authority.redeem_window(run["left"]["handle"])


def test_a_file_that_is_not_the_tries_own_is_refused_and_the_try_can_still_end(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    studio = Studio(tmp_path, monkeypatch)
    run = studio.begin()
    output = studio.saved(run, b"transition-one")
    # No Finish of this try ran.
    assert _code(lambda: studio.complete(run, output)) == "transition_output_refused"
    studio.finish(run)
    foreign = SavedOutput(NAME, "h3_clip_transition")
    assert _code(lambda: studio.complete(run, foreign)) == "transition_output_refused"

    assert studio.complete(run, None)["outcome"] == "ended"
    assert studio.stored() == 0


def test_a_video_of_other_extents_is_refused_and_forgotten(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    studio = Studio(tmp_path, monkeypatch)
    run = studio.begin()
    studio.finish(run)
    output = studio.saved(run, b"other extents")

    assert _code(lambda: studio.complete(run, output)) == "transition_output_refused"
    assert len(studio.clips()) == 2
    assert studio.complete(run, None)["outcome"] == "ended"


def _to_the_second_try(studio: Studio, first: bytes = b"transition-one") -> dict[str, Any]:
    """A first try that does not connect, reported with ``first`` as its video."""

    run = studio.begin()
    studio.finish(run, connects=False, worst=900)
    again = studio.complete(run, studio.saved(run, first))
    return cast(dict[str, Any], again["run"])


@pytest.mark.parametrize("refused", ["at-the-file", "at-the-admission", "without-sound"])
def test_a_refused_second_video_leaves_the_first_to_be_placed(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, refused: str
) -> None:
    studio = Studio(tmp_path, monkeypatch)
    run = _to_the_second_try(studio)
    studio.finish(run)
    if refused == "at-the-file":
        studio.saved(run, b"transition-two")
        output = SavedOutput(NAME, "h3_clip_transition")
    elif refused == "without-sound":
        output = studio.saved(run, b"transition-silent")
    else:
        output = studio.saved(run, b"other extents")
    clips, listed = studio.clips(), len(studio.history()["authoring"]["assets"])
    assert _code(lambda: studio.complete(run, output)) == "transition_output_refused"
    assert studio.clips() == clips and len(studio.history()["authoring"]["assets"]) == listed

    # What the page does next: the same try, reported without a video.
    answer = studio.complete(run, None)

    assert answer["outcome"] == "placed" and answer["connects"] is False
    assert studio.placed_body(answer["asset_id"]) == b"transition-one"
    assert studio.service._operations[run["operation_id"]].status == "done"


@pytest.mark.parametrize(
    "body", [b"other extents", b"transition-silent"], ids=["extents", "silent"]
)
def test_a_refused_first_video_ends_an_operation_whose_second_try_has_none(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, body: bytes
) -> None:
    studio = Studio(tmp_path, monkeypatch)
    run = _to_the_second_try(studio, body)
    assert _code(lambda: studio.complete(run, None)) == "transition_output_refused"

    answer = studio.complete(run, None)

    assert answer["outcome"] == "ended"
    assert len(studio.clips()) == 2 and studio.check()["other"] == "none"


@pytest.mark.parametrize(
    "body", [b"other extents", b"transition-silent"], ids=["extents", "silent"]
)
def test_a_refused_first_video_leaves_the_second_to_be_placed(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, body: bytes
) -> None:
    studio = Studio(tmp_path, monkeypatch)
    run = _to_the_second_try(studio, body)
    studio.finish(run, connects=False, worst=1_200)
    output = studio.saved(run, b"transition-two")
    # The first is the better one, so it is the one the editor is asked to admit.
    assert _code(lambda: studio.complete(run, output)) == "transition_output_refused"

    answer = studio.complete(run, None)

    assert answer["outcome"] == "placed" and answer["connects"] is False
    assert studio.placed_body(answer["asset_id"]) == b"transition-two"


def test_a_connecting_first_video_without_sound_is_refused_and_ends_the_operation(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    studio = Studio(tmp_path, monkeypatch)
    before, listed = studio.clips(), len(studio.history()["authoring"]["assets"])
    run = studio.begin()
    studio.finish(run)
    output = studio.saved(run, b"transition-silent")

    assert _code(lambda: studio.complete(run, output)) == "transition_output_refused"
    answer = studio.complete(run, None)

    assert answer["outcome"] == "ended"
    assert studio.clips() == before
    assert len(studio.history()["authoring"]["assets"]) == listed


def test_a_placement_that_cannot_be_made_lists_the_video_and_says_why(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    studio = Studio(tmp_path, monkeypatch)
    before = studio.clips()
    run = studio.begin()
    studio.finish(run)

    # No timeline on which every command order fails is cheap to build, so the placement's own
    # refusal stands in for it: what is under test is that the service names it.
    def no_order(*_: object, **__: object) -> None:
        raise ClipTransitionError("transition_placement_unavailable")

    monkeypatch.setattr(service_module, "plan_placement", no_order)
    answer = studio.complete(run, studio.saved(run, b"transition-one"))

    assert answer["outcome"] == "not_placed" and answer["reason"] == "placement_unavailable"
    assert studio.clips() == before


@pytest.mark.parametrize("what", ["editor", "life"])
def test_an_operation_that_ends_while_the_first_try_is_read_keeps_no_window(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, what: str
) -> None:
    studio = Studio(tmp_path, monkeypatch)
    run = studio.begin()
    studio.finish(run, connects=False, worst=900)
    output = studio.saved(run, b"transition-one")
    read_try = studio.service._read_try

    def then_it_ends(*arguments: Any) -> Any:
        read = read_try(*arguments)
        if what == "editor":
            studio.release()
        else:
            # Another request finds the life over while this one is still reading.
            studio.skew = 3_901.0
            studio.check()
        return read

    monkeypatch.setattr(studio.service, "_read_try", then_it_ends)

    assert _code(lambda: studio.complete(run, output)) == "transition_over"
    assert not studio.authority._windows and not studio.authority._captures


def test_a_newer_begin_supersedes_and_the_older_page_is_told(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    studio = Studio(tmp_path, monkeypatch)
    older = studio.begin()
    assert studio.check()["other"] == "running"
    newer = studio.begin()

    assert _code(lambda: studio.complete(older, None)) == "transition_superseded"
    assert (
        _code(lambda: studio.service.cancel(CancelRequest(studio.handle, older["operation_id"])))
        == "transition_superseded"
    )
    with pytest.raises(SequenceContinuationError):
        studio.authority.redeem_window(older["left"]["handle"])
    studio.finish(newer)


def _inside_reading(monkeypatch: pytest.MonkeyPatch, act: Any) -> None:
    """Run ``act`` once while a ``complete`` is reading its try's video."""

    read = read_saved_output
    pending = [act]

    def reading(*arguments: Any) -> bytes:
        payload = read(*arguments)
        if pending:
            pending.pop()()
        return payload

    monkeypatch.setattr(service_module, "read_saved_output", reading)


def _starts_and_waits(thread: threading.Thread) -> Any:
    def act() -> None:
        thread.start()
        thread.join(0.5)
        assert thread.is_alive()

    return act


def test_a_cancel_waits_for_a_running_complete_and_finds_it_finished(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    studio = Studio(tmp_path, monkeypatch)
    run = studio.begin()
    studio.finish(run)
    request = CancelRequest(studio.handle, run["operation_id"])
    refusals: list[str] = []
    other = threading.Thread(
        target=lambda: refusals.append(_code(lambda: studio.service.cancel(request)))
    )
    _inside_reading(monkeypatch, _starts_and_waits(other))

    answer = studio.complete(run, studio.saved(run, b"transition-one"))
    other.join(30.0)

    assert answer["outcome"] == "placed"
    assert refusals == ["transition_stale"]


def test_a_newer_begin_waits_for_a_running_complete_and_then_supersedes(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    studio = Studio(tmp_path, monkeypatch)
    first = studio.begin()
    studio.finish(first, connects=False, worst=900)
    newer: list[dict[str, Any]] = []
    other = threading.Thread(target=lambda: newer.append(studio.begin()))
    _inside_reading(monkeypatch, _starts_and_waits(other))

    again = studio.complete(first, studio.saved(first, b"transition-one"))
    other.join(30.0)

    assert again["outcome"] == "run" and len(newer) == 1
    assert _code(lambda: studio.complete(again["run"], None)) == "transition_superseded"


@pytest.mark.parametrize(
    "end", ["ended", "cancelled", "superseded", "released", "expired", "placed"]
)
def test_nothing_of_an_operation_is_held_after_it_ends(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, end: str
) -> None:
    studio = Studio(tmp_path, monkeypatch)
    run = studio.begin()
    if end == "ended":
        studio.complete(run, None)
    elif end == "cancelled":
        studio.service.cancel(CancelRequest(studio.handle, run["operation_id"]))
    elif end == "superseded":
        studio.begin()
    elif end == "released":
        studio.release()
    elif end == "expired":
        studio.skew = 3_901.0
        studio.check()
    else:
        studio.finish(run)
        studio.complete(run, studio.saved(run, b"transition-one"))

    assert studio.service._operations[run["operation_id"]].held is None
    live = {*studio.authority._windows, *studio.authority._captures, *studio.authority._open}
    assert live.isdisjoint({run["left"]["handle"], run["right"]["handle"], run["capture_handle"]})


def test_cancel_retires_the_run_and_answers_the_same_again(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    studio = Studio(tmp_path, monkeypatch)
    run = studio.begin()
    request = CancelRequest(studio.handle, run["operation_id"])

    assert studio.service.cancel(request)["outcome"] == "cancelled"
    assert studio.service.cancel(request)["outcome"] == "cancelled"
    assert _code(lambda: studio.complete(run, None)) == "transition_stale"
    with pytest.raises(SequenceContinuationError):
        studio.authority.redeem_capture(run["capture_handle"])
    other = CancelRequest("authoring-" + "0" * 32, run["operation_id"])
    assert _code(lambda: studio.service.cancel(other)) == "transition_stale"


def test_a_try_lives_as_long_as_a_queued_generation_and_five_minutes(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    studio = Studio(tmp_path, monkeypatch)
    run = studio.begin()
    studio.skew = 3_600.0
    studio.finish(run)
    assert studio.complete(run, studio.saved(run, b"transition-one"))["outcome"] == "placed"


def test_an_operation_is_over_after_its_life(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    studio = Studio(tmp_path, monkeypatch)
    run = studio.begin()
    studio.skew = 3_901.0

    assert _code(lambda: studio.complete(run, None)) == "transition_over"
    assert studio.check()["other"] == "none"
    with pytest.raises(SequenceContinuationError):
        studio.authority.redeem_window(run["left"]["handle"])


def test_the_editors_end_drops_the_operation(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    studio = Studio(tmp_path, monkeypatch)
    run = studio.begin()

    studio.release()

    with pytest.raises(SequenceContinuationError):
        studio.authority.redeem_window(run["left"]["handle"])
    assert _code(lambda: studio.complete(run, None)) == "transition_over"


def _inside_admission(monkeypatch: pytest.MonkeyPatch, act: Any) -> None:
    """Run ``act`` once, after the video is staged and before the editor is changed."""

    stage = stage_generated_authoring_source
    pending = [act]

    def staged(**keywords: Any) -> Any:
        source = stage(**keywords)
        if pending:
            pending.pop()()
        return source

    monkeypatch.setattr(workspace_module, "stage_generated_authoring_source", staged)


def test_an_editor_that_ends_during_the_admission_answers_over(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    studio = Studio(tmp_path, monkeypatch)
    run = studio.begin()
    studio.finish(run)
    output = studio.saved(run, b"transition-one")
    _inside_admission(monkeypatch, studio.release)

    assert _code(lambda: studio.complete(run, output)) == "transition_over"
    assert studio.handle not in studio.authoring._entries


def test_an_entry_replaced_during_the_admission_answers_busy_then_places(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    studio = Studio(tmp_path, monkeypatch)
    run = studio.begin()
    studio.finish(run)
    output = studio.saved(run, b"transition-one")

    def relinked() -> None:
        # What a relink does: the same editor, a new entry without the holder's mark.
        entries = studio.authoring._entries
        entries[studio.handle] = replace(entries[studio.handle], importing=None, initializing=None)

    _inside_admission(monkeypatch, relinked)
    assert _code(lambda: studio.complete(run, output)) == "workspace_busy"
    assert len(studio.clips()) == 2
    assert studio.authoring._entries[studio.handle].importing is None
    # Read once, on arrival: the same request places it although the folder was cleaned.
    (studio.output_root / "h3_clip_transition" / f"{run['operation_id']}-1" / NAME).unlink()

    assert studio.complete(run, output)["outcome"] == "placed"
    assert studio.stored() == 1


def test_a_full_media_list_keeps_the_operation_until_there_is_room(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    studio = Studio(tmp_path, monkeypatch, segments=3)
    run = studio.begin()
    third = studio.authoring.import_production_outputs(
        _import_request(
            studio.projection,
            studio.projection_now(),
            studio.history(),
            request_id="import.third",
            output_indexes=(2,),
        ),
        production_registry=studio.production,
        media_adapter=studio.adapter,
        deadline=time.monotonic() + 30.0,
    )
    studio.finish(run)
    output = studio.saved(run, b"transition-one")

    assert _code(lambda: studio.complete(run, output)) == "transition_source_limit"
    assert studio.stored() == 0 and len(studio.clips()) == 2
    assert _code(studio.check) == "transition_source_limit"
    (studio.output_root / "h3_clip_transition" / f"{run['operation_id']}-1" / NAME).unlink()
    reference = cast(dict[str, Any], third.authoring_projection["reference"])
    studio.authoring.dispatch(
        _authoring_action(
            "remove.third",
            "remove_source",
            workspace_handle=studio.handle,
            expected_reference_revision=reference["revision"],
            source_id=third.receipt.rows[0].asset_id,
        )
    )
    assert studio.check()["other"] == "waiting"

    assert studio.complete(run, output)["outcome"] == "placed"
    assert studio.stored() == 1


# A mute needs a source with bound sound, which these videos do not have: that case of the cut is
# in ``test_clip_transition.py``.
@pytest.mark.parametrize(
    ("kind", "members"),
    [
        ("move_clip", {"delta_frames": 8}),
        ("trim_clip", {"edge": "start", "delta_frames": 8}),
        ("set_opacity_blend", {"opacity_bp": 5_000, "blend": "normal"}),
        ("remove_clip", {}),
    ],
    ids=["moved", "trimmed", "restyled", "deleted"],
)
def test_an_edit_at_the_cut_lists_the_video_and_places_nothing(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, kind: str, members: dict[str, object]
) -> None:
    studio = Studio(tmp_path, monkeypatch)
    run = studio.begin()
    target = {"target_track_id": studio.track} if kind == "move_clip" else {}
    studio.apply({"kind": kind, "payload": {"clip_id": "clip.b", **members, **target}})
    edited = studio.clips()
    studio.finish(run)

    answer = studio.complete(run, studio.saved(run, b"transition-one"))

    assert answer["outcome"] == "not_placed" and answer["reason"] == "cut_changed"
    assert studio.clips() == edited
    assets = {row["asset_id"] for row in studio.history()["authoring"]["assets"]}
    assert answer["asset_id"] in assets


def test_an_edit_away_from_the_cut_still_places_the_transition(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    studio = Studio(tmp_path, monkeypatch)
    run = studio.begin()
    studio.apply(
        {
            "kind": "trim_clip",
            "payload": {"clip_id": "clip.b", "edge": "end", "delta_frames": -8},
        }
    )
    studio.finish(run)

    answer = studio.complete(run, studio.saved(run, b"transition-one"))

    assert answer["outcome"] == "placed"
    assert studio.clips() == [
        (0, FRAMES, studio.left_asset),
        (FRAMES, 80, answer["asset_id"]),
        (FRAMES + 80, FRAMES - 8, studio.right_asset),
    ]


def test_a_second_complete_waits_for_the_first_and_keeping_happens_once(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    studio = Studio(tmp_path, monkeypatch)
    run = studio.begin()
    studio.finish(run)
    output = studio.saved(run, b"transition-one")
    entered, release = threading.Event(), threading.Event()
    kept: list[object] = []
    answers: list[dict[str, Any]] = []

    def keep(claim: Any, _deadline: float) -> str:
        kept.append(claim)
        entered.set()
        assert release.wait(30.0)
        return "kept"

    def run_complete() -> None:
        answers.append(studio.complete(run, output, keep=keep))

    threads = [threading.Thread(target=run_complete) for _ in range(2)]
    threads[0].start()
    assert entered.wait(30.0)
    threads[1].start()
    release.set()
    for thread in threads:
        thread.join(30.0)

    assert len(answers) == 2 and answers[0] == answers[1]
    assert answers[0]["retained"] == "kept" and len(kept) == 1
    assert len(studio.clips()) == 3


def test_a_keep_that_raises_neither_fails_the_request_nor_places_twice(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    studio = Studio(tmp_path, monkeypatch)
    run = studio.begin()
    studio.finish(run)
    output = studio.saved(run, b"transition-one")

    def keep(_claim: Any, _deadline: float) -> str:
        raise RuntimeError("no retained service")

    answer = studio.complete(run, output, keep=keep)

    assert answer["outcome"] == "placed" and answer["retained"] == "unavailable"
    assert studio.complete(run, output, keep=keep) == answer
    assert len(studio.clips()) == 3


def test_the_claim_is_current_while_another_thread_holds_the_registry(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    studio = Studio(tmp_path, monkeypatch)
    run = studio.begin()
    studio.finish(run)
    asset = studio.complete(run, studio.saved(run, b"transition-one"))["asset_id"]
    claim = studio.authoring._entries[studio.handle].transition_outputs[asset].claim
    seen: list[bool] = []

    with studio.authoring._lock:
        other = threading.Thread(target=lambda: seen.append(claim.current()))
        other.start()
        other.join(10.0)

    assert seen == [True]
    studio.release()
    assert claim.current() is False


def test_the_transition_stays_across_an_import_and_the_next_open(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # One video on both sides, so the list has room for the transition and one more import.
    studio = Studio(tmp_path, monkeypatch, imports=(0,))
    run = studio.begin()
    studio.finish(run)
    answer = studio.complete(run, studio.saved(run, b"transition-one"))
    asset = answer["asset_id"]
    life = studio.authoring._entries[studio.handle].life
    third = studio.authoring.import_production_outputs(
        _import_request(
            studio.projection,
            studio.projection_now(),
            studio.history(),
            request_id="import.after",
            output_indexes=(1,),
        ),
        production_registry=studio.production,
        media_adapter=studio.adapter,
        deadline=time.monotonic() + 30.0,
    )
    assert third.receipt.rows[0].disposition == "created"
    entry = studio.authoring._entries[studio.handle]
    assert entry.life is life and asset in entry.transition_outputs
    assert entry.source_binding is not None
    assert claim_render_source(entry.source_binding, asset).current()
    assert studio.placed_body(asset) == b"transition-one"
    # A transition is not a Production import: the next open finds this editor again.
    assert asset not in {imported.asset_id for imported in entry.imported_outputs.values()}


def test_the_next_open_gives_the_same_editor_with_the_transition_in_it(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    studio = Studio(tmp_path, monkeypatch)
    run = studio.begin()
    studio.finish(run)
    asset = studio.complete(run, studio.saved(run, b"transition-one"))["asset_id"]

    opened = studio.authoring.ensure_from_production(
        studio.production,
        workspace_handle=studio.projection.workspace_handle,
        workspace_id=studio.projection.workspace_id,
        preferred_authoring_handle=studio.handle,
    )

    assert opened.status == 200 and opened.body is not None
    assert opened.body["workspace_handle"] == studio.handle
    assert asset in {row[2] for row in studio.clips()}
    assert studio.placed_body(asset) == b"transition-one"


@pytest.mark.parametrize("holds", [False, True], ids=["empty", "only-a-transition"])
def test_an_expired_project_editor_with_a_transition_is_not_replaced(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, holds: bool
) -> None:
    studio = Studio(tmp_path, monkeypatch)
    run = studio.begin()
    studio.finish(run)
    studio.complete(run, studio.saved(run, b"transition-one"))
    outputs = studio.authoring._entries[studio.handle].transition_outputs
    assert outputs
    # A second project whose editor the product creates, so that it may be replaced when empty.
    other = tmp_path / "project"
    other.mkdir()
    production, projection, _, _, _, _ = _registries_with_ready_output(other)
    now = [1_000.0]
    authoring = workspace_module.AuthoringWorkspaceRegistry(
        seed_claim=lambda _handle: cast(Any, None), clock=lambda: now[0]
    )

    def ensure() -> Any:
        return authoring.ensure_from_production(
            production,
            workspace_handle=projection.workspace_handle,
            workspace_id=projection.workspace_id,
            preferred_authoring_handle=None,
        )

    created = ensure()
    assert created.status == 201 and created.body is not None
    handle = cast(str, created.body["workspace_handle"])
    if holds:
        authoring._entries[handle] = replace(
            authoring._entries[handle], transition_outputs=dict(outputs)
        )
    now[0] += authoring._ttl_seconds + 1

    if holds:
        with pytest.raises(workspace_module.AuthoringWorkbenchError) as lost:
            ensure()
        assert (lost.value.status, lost.value.code) == (410, "associated_editor_gone")
    else:
        again = ensure()
        assert again.status == 201 and again.body is not None
        assert again.body["workspace_handle"] != handle


def test_a_project_editors_saved_source_list_gains_the_video(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    studio = Studio(tmp_path, monkeypatch)
    missing = {"source_id": "video.missing", "kind": "video", "duration_milliseconds": 100}
    studio.authoring._entries[studio.handle].document_reference_json = json.dumps(
        {"sources": [missing], "soundtracks": []}
    )
    run = studio.begin()
    studio.finish(run)

    answer = studio.complete(run, studio.saved(run, b"transition-one"))

    saved = studio.authoring._entries[studio.handle].document_reference_json
    assert saved is not None
    assert [row["source_id"] for row in json.loads(saved)["sources"]] == [
        "video.missing",
        answer["asset_id"],
    ]


def test_a_host_or_runtime_that_cannot_run_the_graph_is_named(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    studio = Studio(tmp_path, monkeypatch)
    studio.service._host_runs = lambda: False
    assert _code(studio.begin) == "transition_host_unsupported"
    studio.service._host_runs = lambda: True

    @contextmanager
    def missing(_deadline: float) -> Iterator[None]:
        yield None

    studio.service._media = missing
    assert _code(studio.begin) == "media_tools_unavailable"
    assert studio.check()["other"] == "none"
