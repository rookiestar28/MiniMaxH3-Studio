"""The planning action that selects the video a film continues."""

from __future__ import annotations

import re
from pathlib import Path
from typing import Any

import pytest
from test_continuous_join_planning import _admitted, _propose
from test_m26_03_planning_service import action, environment

from comfyui_h3_context.adapters import production_planning_service as planning_service
from comfyui_h3_context.adapters.comfyui_input_geometry import InputVideoIdentityReceipt
from comfyui_h3_context.adapters.comfyui_production_workspace import ProductionWorkbenchError
from comfyui_h3_context.adapters.production_planning_service import (
    OPENING_VIDEO_REFUSALS,
    OpeningVideoError,
    OpeningVideoFacts,
    ProductionPlanningService,
)
from comfyui_h3_context.core.production_storyboard import StoryboardShotV1

IDENTITY = InputVideoIdentityReceipt(
    receipt_handle="ig_" + "r" * 40, source_fingerprint="sha256:" + "7" * 64
)
FACTS = OpeningVideoFacts(width=1280, height=720, duration_milliseconds=8_000, has_sound=True)
#: A decomposed accent: canonical text would compose it, and the file would not be found.
LOCATOR = "clips/cafe\u0301.mp4"
ONE_SHOT = (StoryboardShotV1("shot_1", 1, 0, 20_000, "The blue sphere turns."),)


class _Inspector:
    def __init__(self, refusal: str | None = None) -> None:
        self.refusal = refusal
        self.calls: list[tuple[InputVideoIdentityReceipt, str]] = []

    def __call__(self, identity: InputVideoIdentityReceipt, locator: str) -> OpeningVideoFacts:
        self.calls.append((identity, locator))
        if self.refusal is not None:
            raise OpeningVideoError(self.refusal)
        return FACTS


def _with_inspector(
    refusal: str | None = None,
) -> tuple[ProductionPlanningService, dict[str, Any], _Inspector]:
    service, _sidebar, _production, _source, prepare, _clock = environment()
    inspector = _Inspector(refusal)
    service._inspect_opening_video = inspector
    return service, prepare, inspector


def _continuing(prepare: dict[str, Any], locator: str = LOCATOR) -> dict[str, Any]:
    return {
        **prepare,
        "opening_source": {"locator": locator, "source_identity": IDENTITY.to_wire()},
    }


def test_prepare_claims_the_video_by_its_raw_spelling_and_says_what_it_is() -> None:
    service, prepare, inspector = _with_inspector()

    prepared = service.dispatch(
        action("prepare_context", _continuing(prepare), "prepare")
    ).to_wire()

    assert prepared["opening_source"] == FACTS.to_wire()
    assert inspector.calls == [(IDENTITY, LOCATOR)]


def test_a_prepare_without_a_video_keeps_its_projection_keys() -> None:
    service, prepare, inspector = _with_inspector()

    prepared = service.dispatch(action("prepare_context", prepare, "prepare")).to_wire()

    assert "opening_source" not in prepared
    assert inspector.calls == []


def test_the_plan_of_a_video_joins_its_first_segment() -> None:
    service, prepare, _inspector = _with_inspector()

    admitted = _admitted(service, _continuing(prepare), ONE_SHOT)
    proposed = _propose(service, admitted, "propose")

    assert proposed["opening_source"] == FACTS.to_wire()
    assert [row["join_policy"] for row in proposed["proposal"]["segments"]] == [
        "continuation_v1",
        "continuation_v1",
    ]


def test_a_plan_that_may_not_join_refuses_the_video_without_claiming_it() -> None:
    service, prepare, inspector = _with_inspector()
    payload = {**_continuing(prepare), "segment_joins": "cuts"}

    with pytest.raises(ProductionWorkbenchError, match="opening_source_mode") as refused:
        service.dispatch(action("prepare_context", payload, "prepare"))

    assert refused.value.status == 422
    assert inspector.calls == []


@pytest.mark.parametrize(
    ("code", "status"),
    [("opening_source_too_short", 422), ("input_changed", 409), ("media_tools_unavailable", 503)],
)
def test_a_refused_video_is_answered_with_its_own_code(code: str, status: int) -> None:
    service, prepare, _inspector = _with_inspector(code)

    with pytest.raises(ProductionWorkbenchError, match=code) as refused:
        service.dispatch(action("prepare_context", _continuing(prepare), "prepare"))

    assert refused.value.status == status


def test_a_replay_claims_nothing_again_and_another_spelling_is_another_request() -> None:
    service, prepare, inspector = _with_inspector()
    first = service.dispatch(action("prepare_context", _continuing(prepare), "prepare")).to_wire()

    again = service.dispatch(action("prepare_context", _continuing(prepare), "prepare")).to_wire()
    assert again == first
    assert len(inspector.calls) == 1

    composed = _continuing(prepare, "clips/caf\u00e9.mp4")
    with pytest.raises(ProductionWorkbenchError, match="request_id_conflict"):
        service.dispatch(action("prepare_context", composed, "prepare"))
    assert len(inspector.calls) == 1


@pytest.mark.parametrize(
    "source",
    [
        None,
        {"locator": LOCATOR},
        {"locator": "", "source_identity": IDENTITY.to_wire()},
        {"locator": LOCATOR, "source_identity": {}},
        {"locator": LOCATOR, "source_identity": IDENTITY.to_wire(), "extra": 1},
    ],
)
def test_a_malformed_video_selection_is_a_malformed_request(source: object) -> None:
    service, prepare, inspector = _with_inspector()

    with pytest.raises(ProductionWorkbenchError, match="invalid_planning_action"):
        service.dispatch(
            action("prepare_context", {**prepare, "opening_source": source}, "prepare")
        )

    assert inspector.calls == []


@pytest.mark.parametrize(
    ("code", "answered"),
    [
        ("media_tools_unavailable", "media_tools_unavailable"),
        ("source_unavailable", "input_unavailable"),
        ("reference_container_unsupported", "reference_container_unsupported"),
        ("reference_codec_unsupported", "reference_codec_unsupported"),
        ("opening_source_colour_unsupported", "opening_source_colour_unsupported"),
        ("opening_source_too_short", "opening_source_too_short"),
        ("input_too_large", "input_too_large"),
        ("decode_failed", "opening_source_unreadable"),
    ],
)
def test_each_code_of_the_excerpt_module_has_an_answer(code: str, answered: str) -> None:
    assert planning_service.opening_video_error(code).code == answered


def test_an_impossible_request_is_never_blamed_on_the_file() -> None:
    with pytest.raises(RuntimeError, match="impossible"):
        planning_service.opening_video_error("invalid_request")


def test_only_a_refused_video_is_answered_with_a_body() -> None:
    service, prepare, _inspector = _with_inspector("opening_source_too_short")
    with pytest.raises(ProductionWorkbenchError) as refused:
        service.dispatch(action("prepare_context", _continuing(prepare), "prepare"))
    answered = planning_service._refuse(refused.value)
    assert answered.status == 422
    assert answered.wire == {"error": "opening_source_too_short"}

    other = planning_service._refuse(ProductionWorkbenchError("planning_stale", 409))
    assert other.status == 409
    assert other.wire is None


def test_the_browser_knows_the_same_refusal_codes() -> None:
    source = (
        Path(__file__).resolve().parents[1] / "frontend/src/contracts/productionPlanningCodec.ts"
    ).read_text(encoding="utf-8")
    listed = re.search(r"export const OPENING_VIDEO_REFUSALS = \[(.*?)\] as const;", source, re.S)

    assert listed is not None
    assert set(re.findall(r'"([a-z_]+)"', listed[1])) == set(OPENING_VIDEO_REFUSALS)


def test_a_service_without_media_tools_refuses_the_video() -> None:
    service, _sidebar, _production, _source, prepare, _clock = environment()

    with pytest.raises(ProductionWorkbenchError, match="media_tools_unavailable"):
        service.dispatch(action("prepare_context", _continuing(prepare), "prepare"))
