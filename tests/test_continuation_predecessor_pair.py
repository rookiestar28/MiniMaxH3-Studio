"""A continuous join gives its managed child the predecessor pair; a cut still carries none.

Four guards, each a test below (planner REPLY-1468, conditions 1 to 4):

1. ``extend_recompute_plan`` keeps its default, and a plan with no dependency edge is byte-identical
   whichever way the new option is set.
2. The coordinator's narrowed edge guard still refuses everything but the proposal's own edges.
3. ``propagate_forced=False`` is reachable from exactly one place: the managed child path.
4. The publication refuses a forged, missing or foreign predecessor pair, and still requires
   ``None`` for a cut or independent segment.
"""

from __future__ import annotations

import ast
import inspect
from collections.abc import Callable
from dataclasses import replace
from pathlib import Path
from types import SimpleNamespace
from typing import Any, cast

import pytest
from test_generation_sequence import _fp, _segment, _spec, _workspace

import comfyui_h3_context.adapters.comfyui_sequence_coordinator as coordinator_module
from comfyui_h3_context.core.contracts import TaskMode
from comfyui_h3_context.core.generation_sequence import (
    GenerationSequenceError,
    GenerationSequenceState,
    build_generation_sequence_plan,
    create_generation_sequence_state,
    record_generation_projection,
    record_generation_running,
    record_generation_submission,
    record_generation_success,
)
from comfyui_h3_context.core.managed_generation_publication import (
    compose_completed_managed_generation,
)
from comfyui_h3_context.core.production_import import ProductionAutomaticPlanAuthorityV2
from comfyui_h3_context.core.recompute_closure import (
    RecomputeDisposition,
    extend_recompute_plan,
    plan_recompute,
)
from comfyui_h3_context.core.segment_artifacts import (
    SegmentArtifactReceipt,
    begin_segment_artifact_receipt,
    complete_segment_artifact_receipt,
)
from comfyui_h3_context.core.segment_workspace import (
    MultiSegmentWorkspace,
    SegmentContextManifest,
    SegmentRelationKind,
    derive_segment_manifests,
)
from comfyui_h3_context.core.sequence_continuation import JOIN_CONTINUATION_V1, JOIN_CUT
from comfyui_h3_context.core.ui_projection import ExecutionCorrelation

_PACKAGE = Path(coordinator_module.__file__).resolve().parent.parent
_PAIR_FIELDS = ["predecessor_receipt_fingerprint", "predecessor_artifact_fingerprint"]

_Chain = tuple[MultiSegmentWorkspace, tuple[SegmentContextManifest, ...]]


def _chain(
    relations: tuple[SegmentRelationKind, ...],
    predecessors: tuple[str | None, ...],
) -> _Chain:
    workspace = _workspace(
        tuple(
            _segment(
                f"segment.{index}",
                TaskMode.T2VA,
                settings=f"settings.{index}",
                relation=relation,
                predecessor=predecessor,
            )
            for index, (relation, predecessor) in enumerate(
                zip(relations, predecessors, strict=True), start=1
            )
        )
    )
    return workspace, derive_segment_manifests(workspace)


def _pair_chain() -> _Chain:
    return _chain(
        (SegmentRelationKind.INDEPENDENT, SegmentRelationKind.PREDECESSOR),
        (None, "segment.1"),
    )


def _cut_chain() -> _Chain:
    return _chain((SegmentRelationKind.INDEPENDENT, SegmentRelationKind.CUT), (None, None))


def _skip_chain() -> _Chain:
    """Segment 3 depends on segment 1: an edge that skips the segment immediately before it."""

    return _chain(
        (
            SegmentRelationKind.INDEPENDENT,
            SegmentRelationKind.CUT,
            SegmentRelationKind.PREDECESSOR,
        ),
        (None, None, "segment.1"),
    )


def _one_job_state(
    workspace: MultiSegmentWorkspace,
    manifests: tuple[SegmentContextManifest, ...],
    manifest: SegmentContextManifest,
    *,
    reusable: tuple[SegmentArtifactReceipt, ...],
) -> GenerationSequenceState:
    """One child's plan, built the way the managed child path builds it.

    The switch is per workspace and not per segment: the first segment of a chain has a dependent
    too, so forcing it dirty would widen the plan exactly as forcing a later one does.
    """

    has_edges = any(row.dependency_segment_ids for row in manifests)
    recompute = extend_recompute_plan(
        manifests,
        plan_recompute(manifests, manifests),
        forced_dirty_segment_ids=(manifest.segment_id,),
        propagate_forced=not has_edges,
    )
    return create_generation_sequence_state(
        build_generation_sequence_plan(
            workspace,
            manifests,
            recompute,
            (_spec(manifest.segment_id),),
            reusable_receipts=reusable,
        )
    )


def _run_child(
    state: GenerationSequenceState,
    manifest: SegmentContextManifest,
    *,
    label: str,
    predecessor_output: str | None,
) -> tuple[GenerationSequenceState, SegmentArtifactReceipt]:
    job = state.plan.jobs[0]
    state = record_generation_projection(
        state,
        job.job_id,
        transaction_id=f"transaction.{label}.{job.segment_id}",
        graph_fingerprint=_fp(f"observed.graph.{label}.{job.segment_id}"),
        compiled_prompt_fingerprint=job.compiled_prompt_fingerprint,
        fingerprint_domain=job.fingerprint_domain,
    )
    state = record_generation_submission(
        state, job.job_id, queue_prompt_id=f"queue.{label}.{job.segment_id}"
    )
    state = record_generation_running(state, job.job_id, host_owner_id=f"host.owner.{label}")
    transaction = state.runtimes[0].transaction
    assert transaction is not None
    receipt = complete_segment_artifact_receipt(
        begin_segment_artifact_receipt(
            manifest=manifest,
            transaction=transaction,
            artifact_id=f"artifact.{label}.{job.segment_id}",
            model_fingerprint=job.model_fingerprint,
            runtime_fingerprint=job.runtime_fingerprint,
            execution_fingerprint=_fp(f"execution.{label}.{job.segment_id}"),
            predecessor_artifact_fingerprint=predecessor_output,
            format_label=job.expected_format,
            shape=job.expected_shape,
            created_at_ms=100,
            expires_at_ms=10_000,
        ),
        output_fingerprint=_fp(f"output.{label}.{job.segment_id}"),
        byte_length=1024,
    )
    done = record_generation_success(
        state,
        job.job_id,
        result_fingerprint=_fp(f"result.{label}.{job.segment_id}"),
        receipt=receipt,
    )
    return done, receipt


def _children(
    chain: _Chain,
    *,
    label: str = "a",
    pair_overrides: dict[str, SegmentArtifactReceipt] | None = None,
) -> tuple[tuple[GenerationSequenceState, ...], tuple[SegmentArtifactReceipt, ...]]:
    """Every segment run as its own one-job child, in order.

    A segment with a dependency edge takes its predecessor's retained receipt, or the receipt named
    in ``pair_overrides`` for that segment (a pair that did not come from its own predecessor).
    """

    workspace, manifests = chain
    states: list[GenerationSequenceState] = []
    receipts: dict[str, SegmentArtifactReceipt] = {}
    for manifest in manifests:
        pair: SegmentArtifactReceipt | None = None
        if manifest.dependency_segment_ids:
            pair = (pair_overrides or {}).get(manifest.segment_id)
            if pair is None:
                pair = receipts[manifest.dependency_segment_ids[0]]
        state = _one_job_state(
            workspace, manifests, manifest, reusable=() if pair is None else (pair,)
        )
        done, receipt = _run_child(
            state,
            manifest,
            label=label,
            predecessor_output=None if pair is None else pair.output_fingerprint,
        )
        states.append(done)
        receipts[manifest.segment_id] = receipt
    return tuple(states), tuple(receipts[row.segment_id] for row in manifests)


def _correlation() -> ExecutionCorrelation:
    return ExecutionCorrelation("queue.segment.2", "sink.2")


# --- Condition 1: the default is unchanged -------------------------------------------------------


def test_default_propagation_still_widens_a_chain_and_the_option_narrows_it() -> None:
    _, manifests = _pair_chain()
    base = plan_recompute(manifests, manifests)
    default = extend_recompute_plan(manifests, base, forced_dirty_segment_ids=("segment.1",))
    explicit = extend_recompute_plan(
        manifests, base, forced_dirty_segment_ids=("segment.1",), propagate_forced=True
    )
    narrow = extend_recompute_plan(
        manifests, base, forced_dirty_segment_ids=("segment.1",), propagate_forced=False
    )

    assert default.to_public_dict() == explicit.to_public_dict()
    assert default.mandatory_segment_ids == ("segment.1", "segment.2")
    assert narrow.mandatory_segment_ids == ("segment.1",)
    dispositions = {row.segment_id: row.disposition for row in narrow.decisions}
    assert dispositions == {
        "segment.1": RecomputeDisposition.DIRTY_SELF,
        "segment.2": RecomputeDisposition.CLEAN,
    }


@pytest.mark.parametrize("forced", [("segment.1",), ("segment.2",), ("segment.1", "segment.2")])
def test_a_plan_without_edges_is_identical_with_either_setting(forced: tuple[str, ...]) -> None:
    """Cut stays byte-identical: with no dependent to widen to, the option changes nothing."""

    _, manifests = _cut_chain()
    base = plan_recompute(manifests, manifests)
    wires = {
        repr(
            extend_recompute_plan(
                manifests,
                base,
                forced_dirty_segment_ids=forced,
                forced_reason_codes=((forced[0], ("initial_managed_generation",)),),
                propagate_forced=flag,
            ).to_public_dict()
        )
        for flag in (True, False)
    }
    assert len(wires) == 1


def test_the_widened_default_plan_cannot_become_a_one_job_child() -> None:
    """The reason the option exists: one spec cannot cover a plan that made its successor dirty."""

    workspace, manifests = _pair_chain()
    widened = extend_recompute_plan(
        manifests,
        plan_recompute(manifests, manifests),
        forced_dirty_segment_ids=("segment.1",),
    )
    with pytest.raises(GenerationSequenceError, match="job_spec_closure_mismatch"):
        build_generation_sequence_plan(workspace, manifests, widened, (_spec("segment.1"),))


def test_the_option_defaults_to_the_authoritative_propagation() -> None:
    parameter = inspect.signature(extend_recompute_plan).parameters["propagate_forced"]
    assert parameter.default is True
    assert parameter.kind is inspect.Parameter.KEYWORD_ONLY


# --- The pair reaches the successor's job through the existing core path -------------------------


def test_the_continuation_child_job_carries_the_predecessor_pair_and_no_dirty_dependency() -> None:
    children, receipts = _children(_pair_chain())
    job = children[1].plan.jobs[0]

    assert job.dependency_segment_ids == ()
    assert job.predecessor_receipt_fingerprint == receipts[0].fingerprint
    assert job.predecessor_artifact_fingerprint == receipts[0].output_fingerprint
    assert receipts[1].predecessor_artifact_fingerprint == receipts[0].output_fingerprint
    assert children[1].plan.clean_segment_ids == ("segment.1",)


def test_a_continuation_child_without_its_predecessors_receipt_cannot_be_planned() -> None:
    workspace, manifests = _pair_chain()
    with pytest.raises(GenerationSequenceError, match="missing_predecessor_receipt"):
        _one_job_state(workspace, manifests, manifests[1], reusable=())


# --- Condition 4: the publication ----------------------------------------------------------------


def test_publication_admits_a_continuation_with_exactly_its_predecessors_pair() -> None:
    chain = _pair_chain()
    children, receipts = _children(chain)

    projection = compose_completed_managed_generation(chain[0], children, receipts, _correlation())

    assert projection.state.complete
    first, second = projection.state.plan.jobs
    child_first, child_second = (child.plan.jobs[0] for child in children)
    # A cut-style first segment is still the retained job itself.
    assert first is child_first
    # The continuation keeps the child's identity and its pair; only the edge is re-presented,
    # because in the joined plan its predecessor is a job and no longer a clean segment.
    assert second.dependency_segment_ids == ("segment.1",)
    assert child_second.dependency_segment_ids == ()
    assert replace(second, dependency_segment_ids=()) == child_second
    assert second.predecessor_receipt_fingerprint == receipts[0].fingerprint
    assert second.predecessor_artifact_fingerprint == receipts[0].output_fingerprint
    assert projection.state.runtimes[1] is children[1].runtimes[0]
    assert projection.state.runtimes[1].job_id == second.job_id


def test_publication_of_a_cut_chain_still_keeps_every_retained_job_itself() -> None:
    chain = _cut_chain()
    children, receipts = _children(chain)

    projection = compose_completed_managed_generation(chain[0], children, receipts, _correlation())

    for joined, child in zip(projection.state.plan.jobs, children, strict=True):
        assert joined is child.plan.jobs[0]


def test_publication_refuses_a_pair_taken_from_another_child() -> None:
    """Both children are individually valid; the second names a first that did not run before it."""

    chain = _pair_chain()
    own, own_receipts = _children(chain, label="own")
    foreign, foreign_receipts = _children(chain, label="foreign")
    assert own_receipts[0].output_fingerprint != foreign_receipts[0].output_fingerprint

    with pytest.raises(GenerationSequenceError, match="managed_publication_child_completion"):
        compose_completed_managed_generation(
            chain[0],
            (foreign[0], own[1]),
            (foreign_receipts[0], own_receipts[1]),
            _correlation(),
        )


@pytest.mark.parametrize("field", _PAIR_FIELDS)
@pytest.mark.parametrize("forged", [None, _fp("forged.pair")])
def test_publication_refuses_a_missing_or_changed_pair_fingerprint(
    field: str, forged: str | None
) -> None:
    chain = _pair_chain()
    children, receipts = _children(chain)
    # A frozen record is rewritten in place to stand for a tampered retained child.
    object.__setattr__(children[1].plan.jobs[0], field, forged)

    with pytest.raises(GenerationSequenceError, match="managed_publication_child_completion"):
        compose_completed_managed_generation(chain[0], children, receipts, _correlation())


def test_publication_refuses_a_receipt_whose_predecessor_output_was_changed() -> None:
    chain = _pair_chain()
    children, receipts = _children(chain)
    object.__setattr__(receipts[1], "predecessor_artifact_fingerprint", _fp("forged.output"))

    with pytest.raises(GenerationSequenceError, match="managed_publication_receipt_identity"):
        compose_completed_managed_generation(chain[0], children, receipts, _correlation())


@pytest.mark.parametrize("field", _PAIR_FIELDS)
def test_publication_still_requires_none_for_a_cut_segment(field: str) -> None:
    chain = _cut_chain()
    children, receipts = _children(chain)
    compose_completed_managed_generation(chain[0], children, receipts, _correlation())

    object.__setattr__(children[1].plan.jobs[0], field, receipts[0].fingerprint)
    with pytest.raises(GenerationSequenceError, match="managed_publication_child_completion"):
        compose_completed_managed_generation(chain[0], children, receipts, _correlation())


def test_publication_refuses_a_cut_child_whose_receipt_names_a_predecessor() -> None:
    chain = _cut_chain()
    children, receipts = _children(chain)
    object.__setattr__(
        receipts[1], "predecessor_artifact_fingerprint", receipts[0].output_fingerprint
    )

    with pytest.raises(GenerationSequenceError, match="managed_publication_receipt_identity"):
        compose_completed_managed_generation(chain[0], children, receipts, _correlation())


def test_publication_refuses_an_edge_that_skips_a_segment() -> None:
    chain = _skip_chain()
    children, receipts = _children(chain)

    with pytest.raises(GenerationSequenceError, match="managed_publication_dependent_segment"):
        compose_completed_managed_generation(chain[0], children, receipts, _correlation())


# --- Condition 2: the narrowed guard -------------------------------------------------------------


def _proposal(*rows: tuple[str, str, str | None]) -> ProductionAutomaticPlanAuthorityV2:
    """The three members the guard reads, as a stand-in for a retained authority."""

    return cast(
        ProductionAutomaticPlanAuthorityV2,
        SimpleNamespace(
            proposal=SimpleNamespace(
                segments=tuple(
                    SimpleNamespace(
                        segment_id=segment_id, join_policy=join, predecessor_segment_id=predecessor
                    )
                    for segment_id, join, predecessor in rows
                )
            )
        ),
    )


def _edges_match(
    authority: ProductionAutomaticPlanAuthorityV2,
    manifests: tuple[SegmentContextManifest, ...],
) -> bool:
    match = cast(
        Callable[[ProductionAutomaticPlanAuthorityV2, tuple[SegmentContextManifest, ...]], bool],
        coordinator_module._managed_dependency_edges_match,
    )
    return match(authority, manifests)


def test_the_guard_accepts_exactly_the_proposals_continuation_edge() -> None:
    _, manifests = _chain(
        (
            SegmentRelationKind.INDEPENDENT,
            SegmentRelationKind.PREDECESSOR,
            SegmentRelationKind.CUT,
        ),
        (None, "segment.1", None),
    )
    assert _edges_match(
        _proposal(
            ("segment.1", JOIN_CUT, None),
            ("segment.2", JOIN_CONTINUATION_V1, "segment.1"),
            ("segment.3", JOIN_CUT, None),
        ),
        manifests,
    )


def test_the_guard_keeps_cut_plans_and_refuses_an_edge_the_proposal_never_listed() -> None:
    _, cut_manifests = _cut_chain()
    cuts = _proposal(("segment.1", JOIN_CUT, None), ("segment.2", JOIN_CUT, None))
    assert _edges_match(cuts, cut_manifests)

    _, joined = _pair_chain()
    # The workspace carries an edge into segment 2 that the proposal marks as a cut: an edge across
    # a boundary the proposal says is a cut, and one the proposal does not list at all.
    assert not _edges_match(cuts, joined)


def test_the_guard_refuses_an_edge_that_is_not_to_the_immediate_predecessor() -> None:
    _, manifests = _skip_chain()
    assert not _edges_match(
        _proposal(
            ("segment.1", JOIN_CUT, None),
            ("segment.2", JOIN_CUT, None),
            ("segment.3", JOIN_CONTINUATION_V1, "segment.1"),
        ),
        manifests,
    )


def test_the_guard_refuses_a_proposal_edge_the_workspace_does_not_carry() -> None:
    _, cut_manifests = _cut_chain()
    assert not _edges_match(
        _proposal(
            ("segment.1", JOIN_CUT, None),
            ("segment.2", JOIN_CONTINUATION_V1, "segment.1"),
        ),
        cut_manifests,
    )


def test_the_guard_refuses_the_first_segment_as_a_continuation() -> None:
    _, cut_manifests = _cut_chain()
    assert not _edges_match(
        _proposal(
            ("segment.1", JOIN_CONTINUATION_V1, None),
            ("segment.2", JOIN_CUT, None),
        ),
        cut_manifests,
    )


def test_the_guard_refuses_two_edges_on_one_manifest() -> None:
    _, manifests = _pair_chain()
    hostile = cast(
        SegmentContextManifest,
        SimpleNamespace(segment_id="segment.2", dependency_segment_ids=("segment.1", "segment.0")),
    )
    assert not _edges_match(
        _proposal(
            ("segment.1", JOIN_CUT, None),
            ("segment.2", JOIN_CONTINUATION_V1, "segment.1"),
        ),
        (manifests[0], hostile),
    )


def test_the_guard_refuses_a_proposal_and_workspace_of_different_shape() -> None:
    _, manifests = _pair_chain()
    assert not _edges_match(_proposal(("segment.1", JOIN_CUT, None)), manifests)
    assert not _edges_match(
        _proposal(
            ("segment.1", JOIN_CUT, None),
            ("segment.other", JOIN_CONTINUATION_V1, "segment.1"),
        ),
        manifests,
    )


def test_the_guard_refuses_a_proposal_whose_predecessor_names_another_segment() -> None:
    _, manifests = _pair_chain()
    assert not _edges_match(
        _proposal(
            ("segment.1", JOIN_CUT, None),
            ("segment.2", JOIN_CONTINUATION_V1, "segment.9"),
        ),
        manifests,
    )


# --- Condition 3: only the managed child path may switch propagation off -------------------------


def _enclosing_function(tree: ast.AST, line: int) -> str:
    """The innermost function that contains ``line``."""

    best: tuple[int, str] | None = None
    for node in ast.walk(tree):
        if isinstance(node, ast.FunctionDef | ast.AsyncFunctionDef):
            end = node.end_lineno or node.lineno
            if node.lineno <= line <= end and (best is None or node.lineno > best[0]):
                best = (node.lineno, node.name)
    assert best is not None
    return best[1]


def test_only_the_managed_child_binding_passes_propagate_forced() -> None:
    found: list[tuple[str, str]] = []
    for path in sorted(_PACKAGE.rglob("*.py")):
        tree = ast.parse(path.read_text(encoding="utf-8"))
        for node in ast.walk(tree):
            if isinstance(node, ast.Call) and any(
                keyword.arg == "propagate_forced" for keyword in node.keywords
            ):
                found.append(
                    (path.relative_to(_PACKAGE).as_posix(), _enclosing_function(tree, node.lineno))
                )
    assert found == [("adapters/comfyui_sequence_coordinator.py", "_bind_original_managed_child")]


def test_no_request_route_or_wire_member_carries_the_option() -> None:
    offenders: list[str] = []
    for path in sorted(_PACKAGE.rglob("*.py")):
        if path.name == "recompute_closure.py":
            continue
        for node in ast.walk(ast.parse(path.read_text(encoding="utf-8"))):
            is_member = (
                isinstance(node, ast.AnnAssign)
                and isinstance(node.target, ast.Name)
                and node.target.id == "propagate_forced"
            )
            is_wire_key = isinstance(node, ast.Constant) and node.value == "propagate_forced"
            if is_member or is_wire_key:
                offenders.append(path.relative_to(_PACKAGE).as_posix())
    assert offenders == []


def _continuing_a_video(
    *rows: tuple[str, str, str | None],
) -> ProductionAutomaticPlanAuthorityV2:
    authority = _proposal(*rows)
    cast(Any, authority.proposal).opening_source_fingerprint = "sha256:" + "7" * 64
    return authority


def test_the_guard_accepts_a_joined_first_segment_only_without_an_edge() -> None:
    # Segment 1 continues the user's video, not a segment of the workspace.
    _, cut_manifests = _cut_chain()
    assert _edges_match(
        _continuing_a_video(
            ("segment.1", JOIN_CONTINUATION_V1, None), ("segment.2", JOIN_CUT, None)
        ),
        cut_manifests,
    )
    assert not _edges_match(
        _continuing_a_video(
            ("segment.1", JOIN_CONTINUATION_V1, "segment.2"), ("segment.2", JOIN_CUT, None)
        ),
        cut_manifests,
    )
