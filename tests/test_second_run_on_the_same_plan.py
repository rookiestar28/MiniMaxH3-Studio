"""A second managed run on the plan a film was already made from starts nothing.

The results of a run are published only when its last segment has succeeded, and publication never
replaces retained ones. Admitted, a second run on the same plan would render every segment and then
lose the film. The registry therefore refuses the plan's claim once its results are there. A project
that holds an imported plan admits no second Prepare, and says so with its code, so the way on is a
new project from the same Context. These tests run through the product's own composition (the
harness of ``test_selection_during_managed_sequence``).
"""

from __future__ import annotations

from collections.abc import Callable
from pathlib import Path
from typing import Any

import pytest
from test_degraded_continuation_join import _segment_id
from test_m26_03_planning_service import action, environment, selectors
from test_m26_04_managed_sequence_service import _fp
from test_production_import import (
    _m26_assemble_action,
    _m26_store_backed_low_level_executor,
    _M26OriginalSource,
)
from test_selection_during_managed_sequence import _ManagedRun

import comfyui_h3_context.adapters.comfyui_production_workspace as production_workspace_module
from comfyui_h3_context.adapters.comfyui_production_workspace import (
    PRODUCTION_ACTION_SCHEMA,
    ProductionWorkbenchError,
)
from comfyui_h3_context.adapters.m26_production_assembly import (
    M26ProductionAssemblyError,
    execute_m26_production_assembly,
)
from comfyui_h3_context.adapters.managed_sequence_service import (
    AuthorizeManagedSequenceRequestV1,
    ManagedSequenceServiceError,
)
from comfyui_h3_context.adapters.production_planning_service import _refuse
from comfyui_h3_context.core.managed_sequence import (
    GenerationAccelerationV1,
    GroupAccelerationV1,
    ManagedSequenceStateV1,
)
from comfyui_h3_context.core.production_import import ProductionAutomaticPlanAuthorityV2
from comfyui_h3_context.core.production_storyboard import StoryboardShotV1
from comfyui_h3_context.core.production_workbench import ProductionWorkbenchProjection
from comfyui_h3_context.core.segment_workspace import derive_segment_manifests

_PREVIEW_ROUTE = (
    "comfyui_h3_context.adapters.comfyui_media_preview.ensure_media_preview_route_registered"
)


@pytest.fixture(autouse=True)
def _no_preview_route(monkeypatch: pytest.MonkeyPatch) -> None:
    # As the harness does: an offline process registers no preview route.
    monkeypatch.setattr(_PREVIEW_ROUTE, lambda: False)


def _claim(run: _ManagedRun) -> object:
    return run.production.claim_automatic_plan_authority(
        run.handle,
        expected_workspace_revision=run.authority.workspace.revision,
        expected_workspace_fingerprint=run.authority.workspace.fingerprint,
        expected_plan_fingerprint=run.authority.fingerprint,
    )


def _authorize_again(run: _ManagedRun) -> None:
    """What the page sends for another Start, and the start itself when it is admitted."""

    run.authorized = run.service.authorize(
        AuthorizeManagedSequenceRequestV1(
            request_id="second.authorize",
            workspace_handle=run.handle,
            expected_workspace_revision=run.authority.workspace.revision,
            expected_workspace_fingerprint=run.authority.workspace.fingerprint,
            expected_plan_fingerprint=run.authority.fingerprint,
            generation_plan_fingerprint=_fp("generation.plan"),
            compiler_fingerprint=_fp("compiler.current"),
            host_capability_fingerprint=run.authority.materialization_receipts[
                0
            ].capability_fingerprint,
            generation_acceleration=GenerationAccelerationV1(
                image_to_video=GroupAccelerationV1("lightning", 6)
            ),
            explicit_intent="generate_approved_sequence",
        )
    )
    run.tag = "second"
    run.revision = run.authorized.revision
    run.terminal = None
    run.prepared = None
    run.owned = _fp("owned.before.sequence")
    run.claims.clear()
    run.start("second.start")


def _end_the_first_assembly(
    run: _ManagedRun, monkeypatch: pytest.MonkeyPatch, *, succeeds: bool
) -> None:
    callbacks: list[Callable[[], None]] = []
    run.production._assembly_submitter = callbacks.append

    def execute(**kwargs: Any) -> Any:
        if not succeeds:
            raise M26ProductionAssemblyError("synthetic_execution_failure")
        return execute_m26_production_assembly(
            **kwargs,
            low_level_executor=_m26_store_backed_low_level_executor,
            source_factory=_M26OriginalSource,
        )

    monkeypatch.setattr(production_workspace_module, "execute_m26_production_assembly", execute)
    monkeypatch.setattr(_PREVIEW_ROUTE, lambda: True)
    run.production.dispatch(_m26_assemble_action(run.read(), "second.first.assemble"))
    callbacks.pop()()


def _finished_run(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> _ManagedRun:
    run = _ManagedRun(tmp_path, joined=False, start=False)
    # One clock for the captured originals, the registry and the reconstruction store, set before
    # start: opening the artifact store keeps the coordinator's clock of that moment.
    monkeypatch.setattr(run.coordinator, "_clock_ms", lambda: 2_000)
    monkeypatch.setattr(run.production, "_clock_ms", lambda: 2_000)
    run.start()
    run.run_from(1)
    assert run.parent_state() == "succeeded"
    return run


@pytest.mark.parametrize("first_film", ["not_assembled", "assembly_failed", "assembled"])
def test_a_plan_with_results_starts_nothing(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, first_film: str
) -> None:
    run = _finished_run(tmp_path, monkeypatch)
    if first_film == "not_assembled":
        assert "assemble_sequence" in run.read().allowed_actions
    else:
        _end_the_first_assembly(run, monkeypatch, succeeds=first_film == "assembled")
        ended = "succeeded" if first_film == "assembled" else "failed"
        assembly = run.read().assembly
        assert assembly.state == ended, assembly

    before = run.read().to_wire()
    child_runs = set(run.coordinator._runs)

    # The one claim every start path passes: readiness, authorize and each child bind.
    with pytest.raises(ProductionWorkbenchError) as claimed:
        _claim(run)
    assert (claimed.value.code, claimed.value.status) == ("generation_authority_closed", 409)
    with pytest.raises(ManagedSequenceServiceError) as refused:
        _authorize_again(run)
    assert (refused.value.code, refused.value.status) == ("generation_authority_closed", 409)

    assert set(run.coordinator._runs) == child_runs
    assert run.parent_state() == "succeeded"
    assert run.read().to_wire() == before


@pytest.mark.parametrize("ending", ["cancelled", "failed"])
def test_a_run_that_published_nothing_starts_again_on_the_same_plan(
    tmp_path: Path, ending: str
) -> None:
    run = _ManagedRun(tmp_path, joined=False)
    run.child(1)
    if ending == "failed":
        run.prepare(2)
        # An observation whose frame count the coordinator refuses pauses the parent as failed.
        assert run.bind(2, frame_drift=1) == "paused_failure"
    cancelled = run.service.cancel(run.mutation("first.cancel"))
    assert cancelled.state is ManagedSequenceStateV1.CANCELLED

    _authorize_again(run)
    run.run_from(1)

    assert run.parent_state() == "succeeded"
    published = run.production._entries[run.handle].accepted_authorities.artifact_receipts
    assert tuple(row.segment_id for row in published) == tuple(run.ids)


def _record_planning(monkeypatch: pytest.MonkeyPatch) -> list[tuple[Any, ...]]:
    """The planning environment the harness builds, so a test can plan again through it."""

    built: list[tuple[Any, ...]] = []

    def recording(**kwargs: Any) -> Any:
        made = environment(**kwargs)
        built.append(made)
        return made

    monkeypatch.setattr("test_degraded_continuation_join.environment", recording)
    return built


def _prepare_again(
    prepare: dict[str, Any], handle: str, workspace: Any, planning_revision: int
) -> dict[str, Any]:
    return {
        **prepare,
        "workspace_handle": handle,
        "expected_workspace_revision": workspace.workspace_revision,
        "expected_workspace_fingerprint": workspace.workspace_fingerprint,
        "expected_planning_revision": planning_revision,
        "target_seconds": 15,
        "policy": "fixed_5",
    }


def _plan_in_a_new_project(run: _ManagedRun, made: tuple[Any, ...]) -> None:
    """What Create planned project does: a new project from the same Context, planned again."""

    planning, _sidebar, production, _source, prepare, _clock = made
    created = production.dispatch(
        {
            "schema": PRODUCTION_ACTION_SCHEMA,
            "request_id": "second.create",
            "action": "create_workspace_from_context",
            "payload": {"context_workspace_handle": prepare["context_workspace_handle"]},
        }
    ).projection
    assert isinstance(created, ProductionWorkbenchProjection)
    prepared = planning.dispatch(
        action(
            "prepare_context",
            _prepare_again(prepare, created.workspace_handle, created, 0),
            "second.prepare",
        )
    ).to_wire()
    rows = [
        StoryboardShotV1(
            f"reviewed_{ordinal}", ordinal, start * 1000, (start + 5) * 1000, "A sphere."
        ).to_wire()
        for ordinal, start in enumerate((0, 5, 10), start=1)
    ]
    admitted = planning.dispatch(
        action(
            "admit_storyboard",
            {
                **selectors(prepared),
                "source_kind": "user_reviewed_typed_rows",
                "typed_rows": rows,
                "user_reviewed": True,
            },
            "second.admit",
        )
    ).to_wire()
    proposed = planning.dispatch(
        action(
            "propose",
            {**selectors(admitted), "admission_id": admitted["admission_id"]},
            "second.propose",
        )
    ).to_wire()
    imported = planning.dispatch(
        action(
            "import_plan",
            {**selectors(proposed), "proposal_id": proposed["proposal"]["proposal_id"]},
            "second.import",
        )
    ).to_wire()

    run.handle = created.workspace_handle
    run.authority = production.claim_automatic_plan_authority(
        run.handle,
        expected_workspace_revision=imported["workspace_revision"],
        expected_workspace_fingerprint=imported["workspace_fingerprint"],
        expected_plan_fingerprint=imported["plan_fingerprint"],
    )
    run.ids = [_segment_id(run.authority, ordinal) for ordinal in (1, 2, 3)]
    run.manifests = {
        row.segment_id: row for row in derive_segment_manifests(run.authority.workspace)
    }


def test_a_planned_project_is_the_way_on(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    built = _record_planning(monkeypatch)
    run = _finished_run(tmp_path, monkeypatch)
    first_handle = run.handle
    first = run.production._entries[first_handle].accepted_authorities
    first_outputs = {row.output_fingerprint for row in first.artifact_receipts}
    first_projection = run.read().to_wire()
    with pytest.raises(ManagedSequenceServiceError, match="generation_authority_closed"):
        _authorize_again(run)

    _plan_in_a_new_project(run, built[0])
    _authorize_again(run)
    run.run_from(1)

    assert run.parent_state() == "succeeded"
    second = run.production._entries[run.handle].accepted_authorities.artifact_receipts
    assert tuple(row.segment_id for row in second) == tuple(run.ids)
    assert first_outputs.isdisjoint(row.output_fingerprint for row in second)
    assert run.handle != first_handle
    assert run.production._entries[first_handle].accepted_authorities is first
    run.handle = first_handle
    assert run.read().to_wire() == first_projection


@pytest.mark.parametrize("finished", [False, True])
def test_prepare_in_a_project_holding_an_imported_plan_names_its_refusal(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, finished: bool
) -> None:
    built = _record_planning(monkeypatch)
    run = _finished_run(tmp_path, monkeypatch) if finished else _ManagedRun(tmp_path, joined=False)
    planning, _sidebar, _production, _source, prepare, _clock = built[0]
    held = planning._entries.get(run.handle)
    # The import keeps the planning binding, so a reloaded page, which sends 0, is behind it.
    assert held is not None and held.revision > 0

    for revision in (held.revision, 0):
        again = _prepare_again(prepare, run.handle, run.read(), revision)
        with pytest.raises(ProductionWorkbenchError) as refused:
            planning.dispatch(action("prepare_context", again, f"again.prepare.{revision}"))
        answer = _refuse(refused.value)
        assert (answer.status, answer.wire) == (409, {"error": "planning_source_mismatch"})


def test_a_stale_planning_revision_keeps_its_bodiless_answer() -> None:
    planning, _sidebar, _production, _source, prepare, _clock = environment()
    planning.dispatch(action("prepare_context", prepare, "first.prepare"))

    # Prepared and not imported: the source still joins, and only the revision is behind.
    with pytest.raises(ProductionWorkbenchError) as stale:
        planning.dispatch(action("prepare_context", prepare, "behind.prepare"))
    answer = _refuse(stale.value)
    assert stale.value.code == "planning_stale"
    assert (answer.status, answer.wire) == (409, None)


def test_a_replayed_publication_still_answers_on_a_plan_with_results(tmp_path: Path) -> None:
    # A publication can succeed and the parent's cleanup fail; the retry publishes exactly the
    # same results, without claiming the plan.
    run = _ManagedRun(tmp_path, joined=False)
    run.run_from(1)
    entry = run.production._entries[run.handle]
    retained = entry.accepted_authorities
    assert retained.generation_sequence is not None
    plan = entry.automatic_plan
    assert isinstance(plan, ProductionAutomaticPlanAuthorityV2)

    replayed = run.production.replace_generation_authority(
        run.handle,
        expected_workspace_revision=run.authority.workspace.revision,
        expected_workspace_fingerprint=run.authority.workspace.fingerprint,
        expected_sequence_state_fingerprint=None,
        generation_sequence=retained.generation_sequence,
        artifact_receipts=retained.artifact_receipts,
        artifact_store=entry.artifact_store,
        expected_automatic_authority=plan,
    )

    assert replayed.to_wire() == run.read().to_wire()
