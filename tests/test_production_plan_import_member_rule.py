"""The server's rule for a plan import, and what the accumulated-project read says about it.

A plan import replaces a Production project's whole workspace, so the server refuses it while the
project holds retained members (`planned_project_required`, 409). The browser sees no member list
on the workbench projection. The only read that can name a member is the read-only
accumulated-project read, so these tests record, against the real registries and without product
code changes, how far that read can stand in for the server's rule.
"""

from __future__ import annotations

from dataclasses import replace
from pathlib import Path
from typing import Any

import pytest
from test_m25_35_production_membership import _Harness
from test_production_import import _authorities, _Materializer, _production, _request

from comfyui_h3_context.adapters.comfyui_production_workspace import (
    PRODUCTION_ACTION_SCHEMA,
    ProductionWorkbenchError,
    ProductionWorkspaceRegistry,
)
from comfyui_h3_context.core.production_accumulation import (
    PRODUCTION_ACCUMULATION_ACTION_VERSION,
)
from comfyui_h3_context.core.production_workbench import ProductionWorkbenchProjection


def _import(
    registry: ProductionWorkspaceRegistry,
    project: ProductionWorkbenchProjection,
    *,
    request_id: str = "production.import.proposal",
    parts: tuple[int, ...] = (15, 15),
) -> Any:
    context, _admission, proposal = _authorities(parts=parts)
    return registry.import_automatic_plan(
        replace(_request(project, context, proposal), request_id=request_id),
        planning_context=context,
        proposal=proposal,
        materialize=_Materializer(context),
    )


def _read_accumulated(
    registry: ProductionWorkspaceRegistry, handle: str, workspace_id: str, request_id: str
) -> Any:
    return registry.dispatch(
        {
            "schema": PRODUCTION_ACTION_SCHEMA,
            "request_id": request_id,
            "action": "read_accumulated_project",
            "payload": {
                "version": PRODUCTION_ACCUMULATION_ACTION_VERSION,
                "workspace_handle": handle,
                "workspace_id": workspace_id,
            },
        }
    ).projection


def _assert_plan_refused(
    registry: ProductionWorkspaceRegistry, project: ProductionWorkbenchProjection
) -> None:
    with pytest.raises(ProductionWorkbenchError) as refused:
        _import(registry, project)
    assert (refused.value.code, refused.value.status) == ("planned_project_required", 409)


def test_a_committed_member_refuses_a_plan_import_and_the_read_reports_it(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    harness = _Harness(tmp_path, monkeypatch)
    accumulated, _closed = harness.start_v2("rule.one")
    assert accumulated.workspace is not None
    # The read names the member: one attempt, committed, joined to a segment of the workspace.
    assert [(row.status, row.committed) for row in accumulated.attempts] == [("succeeded", True)]
    segments = {row.segment_id for row in accumulated.workspace.segments}
    assert accumulated.attempts[0].member_segment_id in segments
    entry = harness.production._entries[accumulated.workspace_handle]
    assert entry.members is not None and len(entry.members) == 1
    _assert_plan_refused(harness.production, accumulated.workspace)


def test_the_read_is_the_latest_attempts_and_never_the_member_list(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    harness = _Harness(tmp_path, monkeypatch)
    first, _ = harness.start_v2("rule.a")
    second, _ = harness.start_v2("rule.b", project=first)
    third, _ = harness.start_v2("rule.c", project=second)
    assert third.workspace is not None
    entry = harness.production._entries[third.workspace_handle]
    assert entry.members is not None and len(entry.members) == 3
    # An older success is not repeated once a newer attempt is visible, so three members read as
    # one committed attempt. The read says "a member exists"; it does not count members.
    assert [(row.status, row.committed) for row in third.attempts] == [("succeeded", True)]
    _assert_plan_refused(harness.production, third.workspace)


def test_a_failed_append_hides_the_older_committed_member_from_the_read(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    harness = _Harness(tmp_path, monkeypatch)
    first, _ = harness.start_v2("rule.ok")
    failed, _ = harness.start_v2("rule.err", project=first, kind="error")
    assert failed.workspace is not None
    entry = harness.production._entries[failed.workspace_handle]
    assert entry.members, "the first success is a retained member"
    # The newest attempt is the failed one and the older success is hidden behind it, so no
    # attempt in the read is committed although the server still refuses the plan.
    assert [row.committed for row in failed.attempts] == [False]
    _assert_plan_refused(harness.production, failed.workspace)


def test_an_open_admission_is_an_attempt_without_being_a_member(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    harness = _Harness(tmp_path, monkeypatch)
    first, _ = harness.start_v2("rule.held")
    admitted = harness.admit_v2("admit.rule.open", first)
    assert admitted.status == 200
    opened = harness.read_v2(first.workspace_handle, first.workspace_id)
    # The open admission is listed as an attempt that is not yet a member (status admitted), ahead
    # of the committed member, so a rule that treats every listed attempt as a member would be
    # wrong for a project whose only attempt is an admission.
    assert [row.status for row in opened.attempts][:1] == ["admitted"]
    assert opened.attempts[0].committed is False


def test_an_imported_plan_only_project_accepts_another_plan_and_reads_as_unversioned() -> None:
    context, _admission, proposal = _authorities()
    _sidebar, registry, created = _production(context)
    imported = registry.import_automatic_plan(
        _request(created, context, proposal),
        planning_context=context,
        proposal=proposal,
        materialize=_Materializer(context),
    )
    assert imported.status == 200
    planned = registry.dispatch(
        {
            "schema": PRODUCTION_ACTION_SCHEMA,
            "request_id": "plan.only.read",
            "action": "read_projection",
            "payload": {"workspace_handle": created.workspace_handle},
        }
    ).projection
    assert isinstance(planned, ProductionWorkbenchProjection)
    entry = registry._entries[planned.workspace_handle]
    assert entry.members is None and len(planned.segments) == len(proposal.segments)
    # The project has segments and no members: the server accepts another plan into it.
    again = registry.import_automatic_plan(
        replace(_request(planned, context, proposal), request_id="production.import.again"),
        planning_context=context,
        proposal=proposal,
        materialize=_Materializer(context),
    )
    assert again.status == 200
    # The read answers a closed refusal for a project that was never accumulated, which a client
    # must treat as "no member", never as a reason to refuse.
    with pytest.raises(ProductionWorkbenchError) as unversioned:
        _read_accumulated(registry, planned.workspace_handle, planned.workspace_id, "plan.only.acc")
    assert (unversioned.value.code, unversioned.value.status) == (
        "accumulation_version_mismatch",
        409,
    )


# --- the same inputs, planned twice, in two projects made from one Context -------------------


def _differences(first: Any, second: Any, path: str = "") -> list[str]:
    """The paths at which two wire values differ, with list positions folded into `[]`."""
    if isinstance(first, dict) and isinstance(second, dict):
        found: list[str] = []
        for key in sorted(set(first) | set(second)):
            if key not in first or key not in second:
                found.append(f"{path}.{key}")
            else:
                found += _differences(first[key], second[key], f"{path}.{key}")
        return found
    if isinstance(first, list) and isinstance(second, list):
        if len(first) != len(second):
            return [f"{path}[] length"]
        found = []
        for left, right in zip(first, second, strict=True):
            found += _differences(left, right, f"{path}[]")
        return sorted(set(found))
    return [] if first == second else [path]


def _plan_in_a_new_project(
    prefix: str, *, canonical: bool
) -> tuple[dict[str, Any], dict[str, Any], dict[str, Any]]:
    """Plan twice from one Context: the second project is the one a replay would plan into."""
    from test_m26_03_planning_service import action, environment, selectors

    from comfyui_h3_context.core.production_storyboard import StoryboardShotV1

    service, _sidebar, production, source, prepare, _clock = environment()
    rows = (
        StoryboardShotV1("reviewed_1", 1, 0, 10_000, "A blue sphere turns slowly."),
        StoryboardShotV1("reviewed_2", 2, 10_000, 20_000, "The same sphere stops."),
    )

    def run(tag: str, payload: dict[str, Any]) -> tuple[dict[str, Any], dict[str, Any]]:
        prepared: dict[str, Any] = service.dispatch(
            action("prepare_context", payload, f"{prefix}.{tag}.prepare")
        ).to_wire()
        admitted: dict[str, Any] = service.dispatch(
            action(
                "admit_storyboard",
                {
                    **selectors(prepared),
                    "source_kind": "canonical_optimized_prompt"
                    if canonical
                    else "user_reviewed_typed_rows",
                    "typed_rows": [] if canonical else [row.to_wire() for row in rows],
                    "user_reviewed": not canonical,
                },
                f"{prefix}.{tag}.admit",
            )
        ).to_wire()
        proposal: dict[str, Any] = service.dispatch(
            action(
                "propose",
                {**selectors(admitted), "admission_id": admitted["admission_id"]},
                f"{prefix}.{tag}.propose",
            )
        ).to_wire()
        return prepared, proposal

    first_prepared, first = run("one", prepare)
    created = production.dispatch(
        {
            "schema": PRODUCTION_ACTION_SCHEMA,
            "request_id": f"{prefix}.create.again",
            "action": "create_workspace_from_context",
            "payload": {"context_workspace_handle": source.workspace_id},
        }
    ).projection
    assert isinstance(created, ProductionWorkbenchProjection)
    assert created.workspace_handle != prepare["workspace_handle"]
    second_payload = {
        **prepare,
        "workspace_handle": created.workspace_handle,
        "expected_workspace_revision": created.workspace_revision,
        "expected_workspace_fingerprint": created.workspace_fingerprint,
    }
    second_prepared, second = run("two", second_payload)
    return (
        {"first": first, "second": second},
        {"first": first_prepared, "second": second_prepared},
        {},
    )


# The ids minted per project and per prepare. Everything else of a proposal is content.
_MINTED_PREPARE_FIELDS = [
    ".planning_context_id",
    ".request_id",
    ".workspace_fingerprint",
    ".workspace_handle",
    ".workspace_id",
]
_MINTED_PROPOSAL_FIELDS = [
    ".admission_id",
    ".planning_context_id",
    ".proposal.fingerprint",
    ".proposal.proposal_id",
    ".proposal.segments[].segment_id",
    ".request_id",
    ".workspace_fingerprint",
    ".workspace_handle",
    ".workspace_id",
]


@pytest.mark.parametrize("canonical", [False, True])
def test_the_same_inputs_give_an_equal_proposal_in_a_new_project(canonical: bool) -> None:
    proposals, prepared, _unused = _plan_in_a_new_project("determinism", canonical=canonical)
    first, second = proposals["first"], proposals["second"]
    # Content: the same segments in the same order with the same durations, joins and prompts, and
    # the same importability. Only the ids minted per project and per prepare differ.
    assert len(first["proposal"]["segments"]) == len(second["proposal"]["segments"]) == 2
    assert _differences(prepared["first"], prepared["second"]) == _MINTED_PREPARE_FIELDS
    assert _differences(first, second) == _MINTED_PROPOSAL_FIELDS
    assert (
        first["proposal"]["segments"][0]["segment_id"]
        != second["proposal"]["segments"][0]["segment_id"]
    )
