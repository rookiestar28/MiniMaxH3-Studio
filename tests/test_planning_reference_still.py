"""The still of a text-only long film: begun, completed or cancelled through the planning action.

One Start runs the still first. Its finished picture makes the plan's next revision, with a ready
card, and only that revision can be authorized.
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import pytest
from test_continuous_join_planning import _admitted, _propose
from test_m26_03_planning_service import action, environment, selectors
from test_planning_reference_route import TEXT_ONLY, _authorize, _imported, _one_shot
from test_reference_still_adoption import _approved, _receipt_for, _recipe_for, _waiting_for
from test_reference_still_store import _png

from comfyui_h3_context.adapters import comfyui_production_workspace
from comfyui_h3_context.adapters.comfyui_production_workspace import ProductionWorkbenchError
from comfyui_h3_context.adapters.reference_still_operation import (
    ReferenceStillStateV1,
    reference_still_members,
)
from comfyui_h3_context.adapters.reference_still_store import (
    ReferenceStillCardFileV1,
    ReferenceStillStore,
)
from comfyui_h3_context.core import production_accumulation
from comfyui_h3_context.core.contracts import TaskMode
from comfyui_h3_context.core.reference_still import (
    STILL_FROZEN_SETTINGS,
    ReferenceStillRecipeV1,
    adopt_reference_still,
    derive_reference_still_text,
)


class _Film:
    """A planned 20 s text film with a pending card, and a host folder the still is saved into."""

    def __init__(self, root: Path, **reference_route: Any) -> None:
        self.service, _sidebar, self.production, _source, prepare, _clock = environment()
        self.handle: str = prepare["workspace_handle"]
        self.output = root / "output"
        self.input = root / "input"
        self.output.mkdir()
        self.input.mkdir()
        self.service._stills = ReferenceStillStore(
            output_root_factory=lambda: self.output, input_root_factory=lambda: self.input
        )
        admitted = _admitted(self.service, {**prepare, "target_seconds": 20}, _one_shot(20))
        extra = {"reference_route": reference_route} if reference_route else {}
        self.latest = _propose(self.service, admitted, "propose", **extra)
        self._requests = 0

    def act(self, kind: str, **payload: Any) -> dict[str, Any]:
        self._requests += 1
        body = {
            **selectors(self.latest),
            "proposal_id": self.latest["proposal"]["proposal_id"],
            **payload,
        }
        self.latest = self.service.dispatch(action(kind, body, f"still.{self._requests}")).to_wire()
        return self.latest

    def begin(self) -> dict[str, Any]:
        return dict(self.act("begin_reference_still")["proposal"]["still_run"])

    def save(self, run: dict[str, Any], payload: bytes | None = None) -> dict[str, str]:
        subfolder, stem = run["output_prefix"].rsplit("/", 1)
        folder = self.output.joinpath(*subfolder.split("/"))
        folder.mkdir(parents=True, exist_ok=True)
        (folder / f"{stem}_00001_.png").write_bytes(_png() if payload is None else payload)
        return {
            "operation_id": run["operation_id"],
            "filename": f"{stem}_00001_.png",
            "subfolder": subfolder,
        }

    def card_state(self) -> str:
        return str(self.latest["proposal"]["execution"]["card"]["state"])

    def refused(self, kind: str, code: str, status: int, **payload: Any) -> None:
        before = self.latest
        with pytest.raises(ProductionWorkbenchError) as raised:
            self.act(kind, **payload)
        assert (raised.value.code, raised.value.status) == (code, status)
        assert self.latest is before


@pytest.fixture()
def film(tmp_path: Path) -> _Film:
    return _Film(tmp_path, **TEXT_ONLY)


def test_beginning_gives_the_browser_everything_the_graph_needs(film: _Film) -> None:
    planned = film.latest
    run = film.begin()
    proposal = film.service._entries[film.handle].proposal
    assert proposal is not None
    still = derive_reference_still_text(proposal)
    recipe = ReferenceStillRecipeV1(
        still.text_digest,
        still.still_text_rule,
        TEXT_ONLY["asset_binding_fingerprint"],
        8,
        True,
    )
    assert run == {
        "operation_id": run["operation_id"],
        "output_prefix": f"h3-context/stills/{run['operation_id']}/still",
        "text": still.text,
        "noise_seed": recipe.noise_seed,
        "steps": 8,
        "fast_generation": True,
        **dict(STILL_FROZEN_SETTINGS),
    }
    assert film.latest["planning_revision"] == planned["planning_revision"] + 1
    assert film.card_state() == "pending"
    assert "card_file" not in film.latest["proposal"]


def test_a_saved_still_makes_the_next_revision_ready(film: _Film) -> None:
    run = film.begin()
    planned_revision = film.latest["proposal"]["revision"]
    completed = film.act("complete_reference_still", **film.save(run))["proposal"]
    assert film.card_state() == "ready"
    assert completed["revision"] == planned_revision + 1
    assert "still_run" not in completed
    digest = completed["card_file"]["image_digest"]
    assert completed["card_file"]["locator"] == f"h3-context/stills/{digest[7:]}.png"
    assert (film.input / completed["card_file"]["locator"]).read_bytes() == _png()


def test_the_completed_film_imports_and_authorizes_on_its_card(film: _Film) -> None:
    film.act("complete_reference_still", **film.save(film.begin()))
    _imported_wire, authority = _imported(film.service, film.production, film.handle, film.latest)
    segments = _authorize(authority).segments
    assert [segment.task_mode for segment in segments] == [TaskMode.REF2VA, TaskMode.REF2VA]


def test_a_plain_plan_has_no_still_to_make(tmp_path: Path) -> None:
    # The user's own references need none either; test_planning_reference_route pins that.
    _Film(tmp_path).refused("begin_reference_still", "planning_reference_still_not_pending", 409)


def test_a_ready_card_is_not_made_again(film: _Film) -> None:
    film.act("complete_reference_still", **film.save(film.begin()))
    film.refused("begin_reference_still", "planning_reference_still_not_pending", 409)


def test_completing_a_run_that_was_never_begun_is_refused(film: _Film) -> None:
    report = {
        "operation_id": "still_ffffffffffffffff",
        "filename": "still_00001_.png",
        "subfolder": "h3-context/stills/still_ffffffffffffffff",
    }
    film.refused("complete_reference_still", "planning_reference_still_stale", 409, **report)


def test_beginning_again_supersedes_the_earlier_run(film: _Film) -> None:
    first = film.save(film.begin())
    second = film.begin()
    assert second["operation_id"] != first["operation_id"]
    film.refused("complete_reference_still", "planning_reference_still_stale", 409, **first)
    film.act("complete_reference_still", **film.save(second))
    assert film.card_state() == "ready"


def test_a_cancelled_run_can_no_longer_complete(film: _Film) -> None:
    run = film.begin()
    report = film.save(run)
    cancelled = film.act("cancel_reference_still", operation_id=run["operation_id"])
    assert "still_run" not in cancelled["proposal"]
    film.refused("complete_reference_still", "planning_reference_still_stale", 409, **report)
    assert film.card_state() == "pending"


def test_a_new_plan_forgets_the_run_of_the_old_one(film: _Film) -> None:
    report = film.save(film.begin())
    film.latest = _propose(film.service, film.latest, "propose.again", reference_route=TEXT_ONLY)
    assert "still_run" not in film.latest["proposal"]
    film.refused("complete_reference_still", "planning_reference_still_stale", 409, **report)


@pytest.mark.parametrize("payload", [b"not a picture", _png()[:-1]], ids=["text", "partial"])
def test_a_bad_output_leaves_the_card_pending_and_the_run_open(film: _Film, payload: bytes) -> None:
    run = film.begin()
    report = film.save(run, payload)
    film.refused("complete_reference_still", "planning_reference_still_refused", 422, **report)
    assert film.card_state() == "pending"
    film.act("complete_reference_still", **film.save(run))
    assert film.card_state() == "ready"


def test_a_host_without_its_folders_is_unavailable_not_a_bad_picture(film: _Film) -> None:
    report = film.save(film.begin())
    film.input.rmdir()
    film.refused("complete_reference_still", "planning_reference_still_unavailable", 503, **report)


@pytest.mark.parametrize(
    ("kind", "payload"),
    [
        ("begin_reference_still", {"operation_id": "still_ffffffffffffffff"}),
        ("cancel_reference_still", {}),
        ("complete_reference_still", {"operation_id": "still_ffffffffffffffff"}),
        (
            "complete_reference_still",
            {"operation_id": "still_ffffffffffffffff", "filename": 1, "subfolder": ""},
        ),
        (
            "complete_reference_still",
            {
                "operation_id": "still_ffffffffffffffff",
                "filename": "still_00001_.png",
                "subfolder": "x" * 257,
            },
        ),
    ],
)
def test_the_actions_have_closed_payloads(film: _Film, kind: str, payload: dict[str, Any]) -> None:
    film.refused(kind, "invalid_planning_action", 400, **payload)


def test_the_two_members_are_the_ones_the_client_reads() -> None:
    # `frontend/tests/productionPlanningReferenceRoute.test.ts` decodes this same file.
    shared = json.loads(
        (Path(__file__).parent / "fixtures" / "reference_still_members_v1.json").read_text("utf-8")
    )
    proposal = _approved()
    recipe = _recipe_for(proposal)
    waiting = _waiting_for(proposal, recipe)
    open_run = ReferenceStillStateV1(recipe, operation_id="still_0123456789abcdef")
    assert reference_still_members(waiting, open_run) == {"still_run": shared["still_run"]}
    receipt = _receipt_for(proposal, recipe)
    card_file = ReferenceStillCardFileV1(
        receipt, f"h3-context/stills/{receipt.image_digest[7:]}.png"
    )
    ready = adopt_reference_still(waiting, recipe, receipt)
    adopted = ReferenceStillStateV1(recipe, card_file=card_file)
    assert reference_still_members(ready, adopted) == {"card_file": shared["card_file"]}


def test_the_route_module_and_core_name_one_workbench_error() -> None:
    # The still operation raises the class from core; the routes catch the name they import from it.
    # Two classes would let a refused still escape the route's handler as a server failure.
    assert (
        comfyui_production_workspace.ProductionWorkbenchError
        is production_accumulation.ProductionWorkbenchError
    )
