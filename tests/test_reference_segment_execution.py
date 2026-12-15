"""What each segment of a text-only film runs once its reference still has been adopted.

The proposal stays the user's text-only plan. Every segment then carries the still as its one
reference and runs its own words in the full-reference layout, which says what the picture is; a
segment inside one shot also continues from its predecessor's tail, and a segment after a shot
change does not.
"""

from __future__ import annotations

from dataclasses import replace
from itertools import pairwise
from typing import Any, cast

import pytest
from test_continuous_join_planning import _admitted, _propose
from test_m26_03_planning_service import environment
from test_native_source_admission_producer import _prepare, _ready_environment
from test_planning_reference_route import _authorize, _imported
from test_production_storyboard import _admit_rows, _context
from test_sibling_readiness_reasons import _prose, _single
from test_visual_reference_sequences import _admitted_source

from comfyui_h3_context.adapters import composition_root
from comfyui_h3_context.adapters.production_context_materializer import (
    MAX_PRODUCTION_CANONICAL_LOWERING_PROMPT_LENGTH as _LOWERING_BOUND,
)
from comfyui_h3_context.adapters.production_context_materializer import (
    CanonicalProductionMaterializer,
)
from comfyui_h3_context.core.audit_override import stage_audit_override
from comfyui_h3_context.core.canonical import fingerprint_context_report
from comfyui_h3_context.core.canonical_context_pipeline import (
    build_canonical_context_plan,
    compile_canonical_context_plan,
    validate_canonical_context_document,
)
from comfyui_h3_context.core.contracts import AssetRole, MediaKind, TaskMode
from comfyui_h3_context.core.normalization import RawContextRequest
from comfyui_h3_context.core.production_duration import SegmentationPolicyV1
from comfyui_h3_context.core.production_import import (
    ProductionImportError,
    derive_degraded_cut_materialization_receipt,
    derive_degraded_join_record,
    derive_segment_context_materialization_receipt,
)
from comfyui_h3_context.core.production_storyboard import (
    ProductionStoryboardAdmissionV2,
    SegmentationProposalV2,
    SegmentationProposalV3,
    StoryboardShotV1,
    build_segmentation_proposal,
    degraded_cut_segment,
    fingerprint_prompt_text,
)
from comfyui_h3_context.core.reference_segment_execution import (
    REFERENCE_BINDING_SENTENCE,
    ReferenceSegmentExecutionError,
    derive_reference_segment_executions,
    reference_prompt,
    reference_prompts_fit,
)
from comfyui_h3_context.core.registry import ReferenceAsset, build_reference_registry
from comfyui_h3_context.core.segment_workspace import SegmentRelationKind
from comfyui_h3_context.core.sequence_continuation import JOIN_CONTINUATION_V1
from comfyui_h3_context.core.sequence_execution import (
    SequenceExecutionDescriptorV1,
    SequenceExecutionError,
)

_SENTENCE = "<Picture 1> shows the subject of the film."
_PENDING = SequenceExecutionDescriptorV1.pending_text_only("sha256:" + "a" * 64)
_READY = _PENDING.adopt_card("sha256:" + "b" * 64)
_LIMIT = 4_096
_TEXT_DESCRIPTION = "integrated_multimodal_description: "
# The plan's layout, written out here and not taken from the product.
_LAYOUT_HEAD = (
    f"subject_definitions: {_SENTENCE}\n\n"
    "summary: N/A\n\n"
    "retention_analysis: N/A\n\n"
    "detailed_description: "
)
_ADDED = len(_LAYOUT_HEAD) - len(_TEXT_DESCRIPTION)


def _layout(local_prompt: str) -> str:
    assert local_prompt.startswith(_TEXT_DESCRIPTION)
    return _LAYOUT_HEAD + local_prompt[len(_TEXT_DESCRIPTION) :]


def _proposal(
    *texts: str, edges: tuple[int, ...], task_mode: TaskMode = TaskMode.T2VA
) -> SegmentationProposalV2:
    rows = tuple(
        StoryboardShotV1(
            shot_id=f"shot_{index + 1}",
            ordinal=index + 1,
            start_milliseconds=start,
            end_milliseconds=end,
            text=text,
        )
        for index, ((start, end), text) in enumerate(zip(pairwise(edges), texts, strict=True))
    )
    context = _context(target=15, policy=SegmentationPolicyV1.FIXED_5, task_mode=task_mode)
    admission = _admit_rows(context, rows)
    assert isinstance(admission, ProductionStoryboardAdmissionV2), admission
    proposal = build_segmentation_proposal(context, admission)
    assert isinstance(proposal, SegmentationProposalV2), proposal
    return proposal


def _ready(plan: SegmentationProposalV2) -> SegmentationProposalV3:
    return SegmentationProposalV3.over(plan, _READY)


def _one_long_shot_then_a_shot_change() -> SegmentationProposalV2:
    # Three 5 s segments: the boundary at 5 s is inside shot 1, the one at 10 s is a shot change.
    proposal = _proposal(
        "A red car follows the coast road.",
        "A lighthouse stands above the bay.",
        edges=(0, 10_000, 15_000),
    )
    assert tuple(row.join_policy == JOIN_CONTINUATION_V1 for row in proposal.segments) == (
        False,
        True,
        False,
    )
    return proposal


def test_every_segment_runs_its_own_words_in_the_full_reference_layout() -> None:
    assert REFERENCE_BINDING_SENTENCE == _SENTENCE
    proposal = _one_long_shot_then_a_shot_change()
    executions = derive_reference_segment_executions(_ready(proposal), max_prompt_length=_LIMIT)
    assert [row.segment_id for row in executions] == [row.segment_id for row in proposal.segments]
    assert [row.ordinal for row in executions] == [1, 2, 3]
    assert [row.prompt for row in executions] == [
        _layout(row.local_prompt) for row in proposal.segments
    ]


def test_a_pin_follows_a_continuous_boundary_and_never_a_shot_change() -> None:
    executions = derive_reference_segment_executions(
        _ready(_one_long_shot_then_a_shot_change()), max_prompt_length=_LIMIT
    )
    assert [row.carries_pin for row in executions] == [False, True, False]
    # A segment keeps its tail only for a successor that will continue from it.
    assert [row.captures_tail for row in executions] == [True, False, False]


def test_a_film_of_shot_changes_alone_pins_nothing() -> None:
    proposal = _proposal(
        "A red car.", "A lighthouse.", "A harbour at night.", edges=(0, 5_000, 10_000, 15_000)
    )
    executions = derive_reference_segment_executions(_ready(proposal), max_prompt_length=_LIMIT)
    assert [(row.carries_pin, row.captures_tail) for row in executions] == [(False, False)] * 3
    assert all(row.prompt.startswith(_LAYOUT_HEAD) for row in executions)


def test_a_card_that_is_still_to_be_made_runs_nothing() -> None:
    pending = SegmentationProposalV3.over(_one_long_shot_then_a_shot_change(), _PENDING)
    with pytest.raises(SequenceExecutionError, match="execution_card_pending"):
        derive_reference_segment_executions(pending, max_prompt_length=_LIMIT)


def test_the_users_own_references_are_not_a_card() -> None:
    plan = _proposal("A car.", edges=(0, 15_000), task_mode=TaskMode.REF2VA)
    theirs = SegmentationProposalV3.over(plan, SequenceExecutionDescriptorV1.user_references())
    with pytest.raises(ReferenceSegmentExecutionError, match="reference_execution_origin"):
        derive_reference_segment_executions(theirs, max_prompt_length=_LIMIT)


def test_a_plan_without_a_descriptor_runs_nothing_here() -> None:
    with pytest.raises(ReferenceSegmentExecutionError, match="reference_execution_proposal"):
        derive_reference_segment_executions(
            _one_long_shot_then_a_shot_change(),  # type: ignore[arg-type]
            max_prompt_length=_LIMIT,
        )


def test_the_layout_counts_against_the_prompt_limit() -> None:
    proposal = _one_long_shot_then_a_shot_change()
    longest = max(len(_layout(row.local_prompt)) for row in proposal.segments)
    assert derive_reference_segment_executions(_ready(proposal), max_prompt_length=longest)
    # One character less: the prompts alone still fit, but not in the layout. Nothing is cut.
    with pytest.raises(ReferenceSegmentExecutionError, match="reference_execution_prompt_too_long"):
        derive_reference_segment_executions(_ready(proposal), max_prompt_length=longest - 1)


# --- The boundary of the seventh fallback reason, at the lowering's own bound ---------------------


def _film_whose_second_prompt_is(
    length: int, *, first_character: str = "x"
) -> SegmentationProposalV2:
    """Three shots, one segment each; segment 2's own prompt has ``length`` characters."""

    edges = (0, 5_000, 10_000, 15_000)
    short = _proposal("A car.", "x", "A harbour.", edges=edges)
    around = len(short.segments[1].local_prompt) - 1
    text = first_character + "x" * (length - around - 1)
    proposal = _proposal("A car.", text, "A harbour.", edges=edges)
    assert len(proposal.segments[1].local_prompt) == length
    return proposal


@pytest.mark.parametrize(("over", "fits"), [(-1, True), (0, True), (1, False)])
def test_a_prompt_fits_up_to_the_lowering_bound_and_not_one_character_more(
    over: int, fits: bool
) -> None:
    # What the layout adds takes its room out of the segment's own prompt.
    proposal = _film_whose_second_prompt_is(_LOWERING_BOUND - _ADDED + over)
    assert len(reference_prompt(proposal.segments[1].local_prompt)) == _LOWERING_BOUND + over
    assert reference_prompts_fit(proposal, max_prompt_length=_LOWERING_BOUND) is fits
    # Only segment 2 is long, and the other two would fit: the film is judged as a whole.
    if fits:
        assert derive_reference_segment_executions(
            _ready(proposal), max_prompt_length=_LOWERING_BOUND
        )
    else:
        with pytest.raises(ReferenceSegmentExecutionError, match="prompt_too_long"):
            derive_reference_segment_executions(_ready(proposal), max_prompt_length=_LOWERING_BOUND)


def test_length_is_counted_in_code_points_as_the_lowering_counts_it() -> None:
    proposal = _film_whose_second_prompt_is(_LOWERING_BOUND - _ADDED, first_character="\U0001f697")
    prompt = reference_prompt(proposal.segments[1].local_prompt)
    # One character outside the BMP: two UTF-16 units, so a browser's own length would refuse it.
    assert len(prompt.encode("utf-16-le")) // 2 == _LOWERING_BOUND + 1
    assert reference_prompts_fit(proposal, max_prompt_length=_LOWERING_BOUND)


def test_the_record_of_an_execution_names_no_words_of_the_prompt() -> None:
    executions = derive_reference_segment_executions(
        _ready(_one_long_shot_then_a_shot_change()), max_prompt_length=_LIMIT
    )
    assert "red car" in executions[0].prompt
    assert "red car" not in repr(executions)


@pytest.mark.parametrize(
    "local_prompt",
    [
        "",
        "A red car.",
        "detailed_description: [Shot 1] A red car.",
        f"summary: a car\n\n{_TEXT_DESCRIPTION}[Shot 1] A red car.",
    ],
)
def test_a_prompt_that_is_not_a_text_only_render_is_refused(local_prompt: str) -> None:
    with pytest.raises(ReferenceSegmentExecutionError, match="reference_execution_prompt_shape"):
        reference_prompt(local_prompt)


# --- Each child's prompt against the product's own full-reference validator -----------------------


# The shot that starts inside segment 2 puts a clock in its render, which the join moves and its
# degraded cut does not.
_THIRTY_SECONDS = (
    StoryboardShotV1("shot_1", 1, 0, 15_000, "A blue sphere turns slowly on a white table."),
    StoryboardShotV1("shot_2", 2, 15_000, 20_000, "The sphere comes to rest."),
    StoryboardShotV1("shot_3", 3, 20_000, 30_000, "A lighthouse stands above the bay."),
)


def _planned_film() -> tuple[Any, Any, SegmentationProposalV2]:
    """30 s as the planning service builds it: first, joined, then a shot change."""

    service, sidebar, _production, _source, prepare, _clock = environment()
    admitted = _admitted(service, {**prepare, "target_seconds": 30}, _THIRTY_SECONDS)
    _propose(service, admitted, "propose")
    entry = service._entries[prepare["workspace_handle"]]
    proposal = entry.proposal
    assert isinstance(proposal, SegmentationProposalV2)
    assert [row.join_policy == JOIN_CONTINUATION_V1 for row in proposal.segments] == [
        False,
        True,
        False,
    ]
    return sidebar, entry, proposal


def _a_film_with_every_kind_of_segment() -> SegmentationProposalV2:
    return _planned_film()[2]


def _refusals(prompt: str, seconds: float) -> set[str]:
    """The codes of the errors the Ref2VA pipeline raises on ``prompt`` with the one still bound."""

    registry = build_reference_registry(
        (ReferenceAsset("image_1", MediaKind.IMAGE, AssetRole.REFERENCE, 1),)
    )
    request = RawContextRequest(
        mode=TaskMode.REF2VA,
        user_intent=prompt,
        duration_seconds=seconds,
        assets=registry.to_asset_descriptors(),
        reference_registry=registry,
    )
    plan = build_canonical_context_plan(request, registry)[0]
    compiled = compile_canonical_context_plan(plan)[1]
    staged = stage_audit_override(
        compiled,
        expected_revision=compiled.revision,
        expected_report_fingerprint=fingerprint_context_report(compiled),
        reason="segment prompt under test",
        prompt_text=prompt,
    )
    validation, _report = validate_canonical_context_document(plan, staged.prompt_document)
    diagnostics = cast(list[dict[str, object]], validation.to_wire()["diagnostics"])
    errors = {str(row["code"]) for row in diagnostics if row["severity"] == "error"}
    assert validation.is_valid is not bool(errors)
    return errors


@pytest.mark.parametrize("kind", ["first", "joined", "shot_change", "degraded_cut"])
def test_each_childs_prompt_passes_the_full_reference_validator(kind: str) -> None:
    proposal = _a_film_with_every_kind_of_segment()
    first, joined, shot_change = proposal.segments
    segment = {
        "first": first,
        "joined": joined,
        "shot_change": shot_change,
        "degraded_cut": degraded_cut_segment(proposal, joined.segment_id),
    }[kind]
    if kind == "degraded_cut":
        assert segment.local_prompt != joined.local_prompt

    # The description and both sound sections are the text-only render's, byte for byte.
    assert "\n\noverall_soundscape: " in segment.local_prompt
    assert "\n\nnon_diegetic_music: " in segment.local_prompt
    prompt = reference_prompt(segment.local_prompt)
    assert prompt == _layout(segment.local_prompt)
    assert _refusals(prompt, segment.duration.requested_seconds) == set()


def test_the_text_only_render_with_the_sentence_after_it_is_refused() -> None:
    # The shape the first still study sent to the graph. The product cannot submit it.
    segment = _a_film_with_every_kind_of_segment().segments[0]
    refused = _refusals(f"{segment.local_prompt} {_SENTENCE}", segment.duration.requested_seconds)
    assert {"prompt.missing_section", "prompt.section_order"} <= refused


# --- The Context and receipt of each child once the still is adopted ------------------------------


@pytest.mark.parametrize("kind", ["first", "joined", "shot_change", "degraded_cut"])
def test_a_child_of_a_ready_film_is_ref2va_with_the_still_as_its_one_picture(kind: str) -> None:
    sidebar, entry, plan = _planned_film()
    ready = _ready(plan)
    first, joined, shot_change = ready.segments
    member = {"first": first, "shot_change": shot_change}.get(kind, joined)
    degraded = kind == "degraded_cut"
    segment = degraded_cut_segment(ready, member.segment_id) if degraded else member
    materialize = CanonicalProductionMaterializer(entry.source, workspace_registry=sidebar)
    claim = materialize(entry.context, ready, segment)
    try:
        expected = _layout(segment.local_prompt)
        assert claim.report.request.task_mode is TaskMode.REF2VA
        assert claim.wiring.prompt == expected
        assert [
            (asset.asset_id, asset.kind, asset.role)
            for asset in claim.report.request.reference_registry.assets
        ] == [("image_1", MediaKind.IMAGE, AssetRole.REFERENCE)]
        derive = (
            derive_degraded_cut_materialization_receipt
            if degraded
            else derive_segment_context_materialization_receipt
        )
        receipt = derive(entry.context, ready, member, claim)
    finally:
        claim.release()
    assert receipt.segment_id == member.segment_id
    assert receipt.proposal_fingerprint == ready.fingerprint
    assert receipt.task_mode is TaskMode.REF2VA
    assert receipt.ordered_reference_ids == ("image_1",)
    assert receipt.local_prompt_fingerprint == fingerprint_prompt_text(expected)


@pytest.mark.parametrize("descriptor", [None, _PENDING])
def test_until_the_still_is_adopted_a_child_is_the_text_one(
    descriptor: SequenceExecutionDescriptorV1 | None,
) -> None:
    sidebar, entry, plan = _planned_film()
    proposal = plan if descriptor is None else SegmentationProposalV3.over(plan, descriptor)
    segment = proposal.segments[1]
    materialize = CanonicalProductionMaterializer(entry.source, workspace_registry=sidebar)
    claim = materialize(entry.context, proposal, segment)
    try:
        assert claim.report.request.task_mode is TaskMode.T2VA
        assert claim.wiring.prompt == segment.local_prompt
        assert claim.report.request.reference_registry.assets == ()
        receipt = derive_segment_context_materialization_receipt(
            entry.context, proposal, segment, claim
        )
    finally:
        claim.release()
    assert receipt.task_mode is TaskMode.T2VA
    assert receipt.ordered_reference_ids == ()


def test_a_text_childs_context_gets_no_receipt_in_a_ready_film() -> None:
    sidebar, entry, plan = _planned_film()
    ready = _ready(plan)
    materialize = CanonicalProductionMaterializer(entry.source, workspace_registry=sidebar)
    claim = materialize(entry.context, plan, plan.segments[0])
    try:
        with pytest.raises(ProductionImportError, match="segment_context_materialization_mismatch"):
            derive_segment_context_materialization_receipt(
                entry.context, ready, ready.segments[0], claim
            )
    finally:
        claim.release()


# --- Importing the ready film ---------------------------------------------------------------------


def _imported_ready_film() -> tuple[SegmentationProposalV3, Any]:
    service, _sidebar, production, _source, prepare, _clock = environment()
    handle = prepare["workspace_handle"]
    admitted = _admitted(service, {**prepare, "target_seconds": 30}, _THIRTY_SECONDS)
    proposed = _propose(service, admitted, "propose")
    entry = service._entries[handle]
    assert isinstance(entry.proposal, SegmentationProposalV2)
    ready = _ready(entry.proposal)
    # What adoption will publish: the same plan, its card ready.
    service._entries[handle] = replace(entry, proposal=ready)
    _projection, authority = _imported(service, production, handle, proposed)
    return ready, authority


def test_a_ready_film_imports_as_a_ref2va_plan_with_its_joins() -> None:
    ready, authority = _imported_ready_film()
    assert authority.proposal.fingerprint == ready.fingerprint
    declared = authority.workspace.segments
    assert [row.task_mode for row in declared] == [TaskMode.REF2VA] * 3
    assert [row.reference_ids for row in declared] == [("image_1",)] * 3
    assert [row.relation for row in declared] == [
        SegmentRelationKind.INDEPENDENT,
        SegmentRelationKind.PREDECESSOR,
        SegmentRelationKind.CUT,
    ]
    assert [row.local_prompt_fingerprint for row in authority.materialization_receipts] == [
        fingerprint_prompt_text(_layout(segment.local_prompt)) for segment in ready.segments
    ]


def test_the_record_of_a_degraded_join_names_the_cut_that_runs() -> None:
    ready, authority = _imported_ready_film()
    joined = ready.segments[1]
    record = derive_degraded_join_record(authority, joined.segment_id, "tail_expired")
    cut = degraded_cut_segment(ready, joined.segment_id)
    assert record.cut_prompt_fingerprint == fingerprint_prompt_text(_layout(cut.local_prompt))


def test_a_ready_film_is_authorized_as_ref2va() -> None:
    _ready_film, authority = _imported_ready_film()
    authorization = _authorize(authority)
    assert [row.task_mode for row in authorization.segments] == [TaskMode.REF2VA] * 3


# --- Readiness of the ready film ------------------------------------------------------------------


class _AdoptBeforeImport(list[Any]):
    """The proposal sink, which publishes the card as ready between the proposal and the import."""

    def append(self, proposed: Any) -> None:
        service = composition_root.get(composition_root.PRODUCTION_PLANNING)
        ((handle, entry),) = service._entries.items()
        assert isinstance(entry.proposal, SegmentationProposalV2)
        service._entries[handle] = replace(entry, proposal=_ready(entry.proposal))
        super().append(proposed)


def _readiness(monkeypatch: pytest.MonkeyPatch, **environment_options: Any) -> dict[str, Any]:
    """The producer's answer for a plan that is imported with its card already adopted."""

    service, _registry, selection, *_rest = _ready_environment(
        monkeypatch,
        source=_admitted_source(),
        proposal_sink=_AdoptBeforeImport(),
        **environment_options,
    )
    return _prepare(service, selection, "prepare.ready_film")


def test_a_ready_film_is_qualified(monkeypatch: pytest.MonkeyPatch) -> None:
    prepared = _readiness(monkeypatch)
    assert (prepared["status"], prepared["reason"]) == ("ready", "qualified")


@pytest.mark.parametrize(
    ("excess", "expected"),
    [(0, ("ready", "qualified")), (1, ("held", "qualification_segment_prompt_too_long"))],
)
def test_readiness_measures_the_prompt_the_child_runs(
    monkeypatch: pytest.MonkeyPatch, excess: int, expected: tuple[str, str]
) -> None:
    plain: list[Any] = []
    with monkeypatch.context() as patched:
        _ready_environment(
            patched,
            source=_admitted_source(),
            rows=_single(_prose(1_000)),
            proposal_sink=plain,
        )
    around = len(plain[0]["proposal"]["segments"][0]["local_prompt"]) - 1_000
    rows = _single(_prose(_LOWERING_BOUND - _ADDED - around + excess))
    prepared = _readiness(monkeypatch, rows=rows)
    assert (prepared["status"], prepared["reason"]) == expected
