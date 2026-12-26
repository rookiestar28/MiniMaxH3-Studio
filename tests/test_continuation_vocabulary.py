"""The ``continuation_v1`` vocabulary on the backend contracts ( section 3.1, gate A1).

Every contract that a continuous join extends is a new schema version, and the cut version keeps its
exact wire. Each test below pins one half of that: the continuation form carries its added members
under its own schema, and the cut form still carries exactly the members it always had.
"""

from __future__ import annotations

from dataclasses import replace
from hashlib import sha256
from types import SimpleNamespace
from typing import Any

import pytest
from test_production_storyboard import _admit_rows, _context, _rows

from comfyui_h3_context.adapters.comfyui_sequence_coordinator import (
    SequenceCoordinatorError,
    _managed_expected_frames,
)
from comfyui_h3_context.core.canonical import canonical_fingerprint
from comfyui_h3_context.core.continuity_handoff import ContinuityMode
from comfyui_h3_context.core.contracts import TaskMode
from comfyui_h3_context.core.managed_sequence import (
    ELIGIBLE_SEGMENT_EXECUTION_CONTINUATION_SCHEMA,
    ELIGIBLE_SEGMENT_EXECUTION_SCHEMA,
    MANAGED_SEQUENCE_SEGMENT_AUTHORIZATION_CONTINUATION_SCHEMA,
    MANAGED_SEQUENCE_SEGMENT_AUTHORIZATION_SCHEMA,
    EligibleSegmentExecutionV1,
    GenerationAccelerationV1,
    GroupAccelerationV1,
    ManagedSequenceAuthorizationV1,
    ManagedSequenceError,
    ManagedSequenceSegmentAuthorizationV1,
)
from comfyui_h3_context.core.production_import import (
    PRODUCTION_CONTINUATION_BOUNDARY_RECEIPT_SCHEMA,
    PRODUCTION_CUT_BOUNDARY_RECEIPT_SCHEMA,
    ProductionContinuationBoundaryReceiptV1,
    ProductionCutBoundaryReceiptV1,
    ProductionImportError,
)
from comfyui_h3_context.core.production_storyboard import (
    PROPOSAL_SEGMENT_CONTINUATION_SCHEMA,
    PROPOSAL_SEGMENT_SCHEMA,
    ProposalSegmentV1,
    SegmentationProposalV2,
    _render_local_prompt,
    build_segmentation_proposal,
)
from comfyui_h3_context.core.sequence_continuation import (
    CONTINUATION_ROUTE,
    JOIN_CONTINUATION_V1,
    JOIN_CUT,
    PIN_FRAMES,
    trim_contract_fingerprint,
)


def _fp(label: str) -> str:
    return f"sha256:{sha256(label.encode('ascii')).hexdigest()}"


JOIN_MEMBERS = ("join_policy", "route", "pin_frames", "head_trim_frames")

# --- The frozen cut wire of each contract --------------------------------------------------------

CUT_SEGMENT_AUTHORIZATION_KEYS = {
    "schema",
    "segment_id",
    "ordinal",
    "task_mode",
    "duration_milliseconds",
    "frame_count",
    "manifest_fingerprint",
    "materialization_receipt_fingerprint",
    "local_prompt_fingerprint",
    "intent_graph_fingerprint",
    "profile_fingerprint",
    "capability_fingerprint",
    "predecessor_segment_id",
    "predecessor_cut_receipt_fingerprint",
}
CUT_EXECUTION_KEYS = {
    "schema",
    "parent_sequence_id",
    "parent_authorization_fingerprint",
    "segment_id",
    "slot_revision",
    "attempt_epoch",
    "materialization_receipt_fingerprint",
    "predecessor_terminal_fingerprint",
    "request_id",
    "job_count",
}
CUT_RECEIPT_KEYS = {
    "schema",
    "predecessor_segment_id",
    "successor_segment_id",
    "boundary_milliseconds",
    "join_policy",
    "predecessor_artifact_required",
}


# --- Managed sequence: segment authorization -----------------------------------------------------


def _segment(index: int, *, joined: bool = False, **overrides: Any) -> Any:
    values: dict[str, Any] = {
        "segment_id": f"segment.{index}",
        "ordinal": index,
        "task_mode": TaskMode.T2VA,
        "duration_milliseconds": 5_000,
        "frame_count": 124,
        "manifest_fingerprint": _fp(f"manifest.{index}"),
        "materialization_receipt_fingerprint": _fp(f"materialization.{index}"),
        "local_prompt_fingerprint": _fp(f"prompt.{index}"),
        "intent_graph_fingerprint": _fp(f"intent.{index}"),
        "profile_fingerprint": _fp(f"profile.{index}"),
        "capability_fingerprint": _fp("capability"),
        "predecessor_segment_id": None if index == 1 else f"segment.{index - 1}",
        "predecessor_cut_receipt_fingerprint": None if index == 1 else _fp(f"boundary.{index}"),
    }
    if joined:
        values.update(join_policy=JOIN_CONTINUATION_V1, pin_frames=PIN_FRAMES)
        values.update(head_trim_frames=PIN_FRAMES)
    values.update(overrides)
    return ManagedSequenceSegmentAuthorizationV1(**values)


def test_a_cut_segment_authorization_keeps_the_frozen_v1_wire() -> None:
    cut = _segment(2)
    wire = cut.to_wire()

    assert cut.schema == MANAGED_SEQUENCE_SEGMENT_AUTHORIZATION_SCHEMA
    assert set(wire) == CUT_SEGMENT_AUTHORIZATION_KEYS
    assert not set(JOIN_MEMBERS) & set(wire)
    assert cut.fingerprint == canonical_fingerprint(wire)
    assert (cut.join_policy, cut.pin_frames, cut.head_trim_frames) == (JOIN_CUT, 0, 0)


def test_a_continuation_segment_is_the_next_schema_with_four_more_members() -> None:
    joined = _segment(2, joined=True)
    wire = joined.to_wire()

    assert joined.schema == MANAGED_SEQUENCE_SEGMENT_AUTHORIZATION_CONTINUATION_SCHEMA
    assert wire["schema"] == MANAGED_SEQUENCE_SEGMENT_AUTHORIZATION_CONTINUATION_SCHEMA
    assert set(wire) == CUT_SEGMENT_AUTHORIZATION_KEYS | set(JOIN_MEMBERS)
    assert wire["route"] == CONTINUATION_ROUTE
    assert (wire["pin_frames"], wire["head_trim_frames"]) == (PIN_FRAMES, PIN_FRAMES)
    assert joined.fingerprint != _segment(2).fingerprint


def test_the_default_schema_of_a_join_moves_to_the_continuation_schema() -> None:
    """A caller that leaves the schema alone still gets the right version, never a v1 join."""

    explicit = _segment(2, joined=True, schema=MANAGED_SEQUENCE_SEGMENT_AUTHORIZATION_SCHEMA)
    assert explicit.schema == MANAGED_SEQUENCE_SEGMENT_AUTHORIZATION_CONTINUATION_SCHEMA
    assert explicit.fingerprint == _segment(2, joined=True).fingerprint


@pytest.mark.parametrize(
    ("seconds", "generated", "kept"),
    [(5, 175, 136), (7, 209, 170), (13, 362, 323)],
)
def test_a_join_expects_the_generated_frames_less_the_trim(
    seconds: int, generated: int, kept: int
) -> None:
    joined = _segment(2, joined=True, duration_milliseconds=seconds * 1000)

    assert (joined.generated_frames, joined.expected_frames) == (generated, kept)


def test_a_segment_with_no_predecessor_expects_exactly_its_receipts_frames() -> None:
    first = _segment(1, frame_count=158, duration_milliseconds=6_000)

    assert (first.generated_frames, first.expected_frames) == (158, 158)


def test_the_documented_chain_of_six_five_and_seven_seconds() -> None:
    chain = (
        _segment(1, frame_count=158, duration_milliseconds=6_000),
        _segment(2, joined=True, duration_milliseconds=5_000),
        _segment(3, joined=True, duration_milliseconds=7_000),
    )

    assert [row.generated_frames for row in chain] == [158, 175, 209]
    assert [row.expected_frames for row in chain] == [158, 136, 170]


@pytest.mark.parametrize(
    "overrides",
    [
        {"pin_frames": 38},
        {"head_trim_frames": 0},
        {"head_trim_frames": 40},
        {"duration_milliseconds": 14_000},
        {"duration_milliseconds": 3_000},
        {"duration_milliseconds": 5_500},
        {"schema": "h3.context.managed_sequence_segment_authorization.v3"},
    ],
)
def test_a_malformed_join_is_refused(overrides: dict[str, Any]) -> None:
    with pytest.raises(
        ManagedSequenceError, match="segment_(continuation|duration|authorization_schema)"
    ):
        _segment(2, joined=True, **overrides)


def test_a_joined_row_names_a_predecessor_exactly_after_the_first_segment() -> None:
    # Segment 1 may continue a video the user already has, so it names no predecessor; whether
    # there is such a video is the authorization's rule (tests/test_opening_video_contracts.py).
    assert _segment(1, joined=True).predecessor_segment_id is None
    with pytest.raises(ManagedSequenceError, match="segment_continuation"):
        _segment(
            1,
            joined=True,
            predecessor_segment_id="segment.0",
            predecessor_cut_receipt_fingerprint=_fp("boundary.1"),
        )
    with pytest.raises(ManagedSequenceError, match="segment_continuation"):
        _segment(
            2, joined=True, predecessor_segment_id=None, predecessor_cut_receipt_fingerprint=None
        )
    for member in ("pin_frames", "head_trim_frames"):
        changes: dict[str, Any] = {member: PIN_FRAMES}
        with pytest.raises(ManagedSequenceError, match="segment_authorization_schema"):
            _segment(1, **changes)


@pytest.mark.parametrize(
    "overrides",
    [
        {"pin_frames": PIN_FRAMES},
        {"head_trim_frames": PIN_FRAMES},
        {"join_policy": "fast"},
        {"schema": MANAGED_SEQUENCE_SEGMENT_AUTHORIZATION_CONTINUATION_SCHEMA},
    ],
)
def test_a_cut_segment_cannot_carry_a_join_member(overrides: dict[str, Any]) -> None:
    with pytest.raises(ManagedSequenceError, match="segment_authorization_schema"):
        _segment(2, **overrides)


def _authority(*segments: Any) -> ManagedSequenceAuthorizationV1:
    return ManagedSequenceAuthorizationV1(
        sequence_id="managed.sequence.1",
        workspace_id="production.workspace.1",
        workspace_revision=7,
        workspace_fingerprint=_fp("workspace"),
        production_plan_fingerprint=_fp("plan"),
        proposal_fingerprint=_fp("proposal"),
        generation_plan_fingerprint=_fp("generation"),
        compiler_fingerprint=_fp("compiler"),
        host_capability_fingerprint=_fp("capability"),
        generation_acceleration=GenerationAccelerationV1(
            image_to_video=GroupAccelerationV1("lightning", 6)
        ),
        segments=segments,
        max_concurrency=1,
        explicit_intent="generate_approved_sequence",
    )


def test_an_authorization_may_mix_a_cut_first_segment_with_joined_successors() -> None:
    mixed = _authority(
        _segment(1, frame_count=158, duration_milliseconds=6_000),
        _segment(2, joined=True, duration_milliseconds=5_000),
        _segment(3, joined=True, duration_milliseconds=7_000),
    )
    schemas = [row["schema"] for row in mixed.to_wire()["segments"]]  # type: ignore[attr-defined]

    assert schemas == [
        MANAGED_SEQUENCE_SEGMENT_AUTHORIZATION_SCHEMA,
        MANAGED_SEQUENCE_SEGMENT_AUTHORIZATION_CONTINUATION_SCHEMA,
        MANAGED_SEQUENCE_SEGMENT_AUTHORIZATION_CONTINUATION_SCHEMA,
    ]


def test_an_all_cut_authorization_keeps_the_v1_segment_schema_in_every_row() -> None:
    cut = _authority(_segment(1), _segment(2), _segment(3))
    wire = cut.to_wire()

    assert {row["schema"] for row in wire["segments"]} == {  # type: ignore[attr-defined]
        MANAGED_SEQUENCE_SEGMENT_AUTHORIZATION_SCHEMA
    }
    assert cut.fingerprint == canonical_fingerprint(wire)


def test_a_predecessor_of_a_join_must_show_whole_seconds() -> None:
    """The tail a successor consumes is ``24 * S - 39`` frames of whole shown seconds."""

    with pytest.raises(ManagedSequenceError, match="segment_continuation"):
        _authority(
            _segment(1, duration_milliseconds=5_500),
            _segment(2, joined=True),
        )
    # The same predecessor is fine in front of a cut.
    _authority(_segment(1, duration_milliseconds=5_500), _segment(2))


def test_a_join_changes_the_authorization_fingerprint() -> None:
    assert (
        _authority(_segment(1), _segment(2, joined=True)).fingerprint
        != _authority(_segment(1), _segment(2)).fingerprint
    )


# --- Managed sequence: eligible execution --------------------------------------------------------


def _execution(*, joined: bool = False, **overrides: Any) -> EligibleSegmentExecutionV1:
    values: dict[str, Any] = {
        "parent_sequence_id": "managed.sequence.1",
        "parent_authorization_fingerprint": _fp("authorization"),
        "segment_id": "segment.2",
        "slot_revision": 4,
        "attempt_epoch": 1,
        "materialization_receipt_fingerprint": _fp("materialization"),
        "predecessor_terminal_fingerprint": _fp("terminal") if joined else None,
        "request_id": "prepare.segment.2",
    }
    if joined:
        values.update(join_policy=JOIN_CONTINUATION_V1, pin_frames=PIN_FRAMES)
        values.update(head_trim_frames=PIN_FRAMES)
    values.update(overrides)
    return EligibleSegmentExecutionV1(**values)


def test_a_cut_execution_keeps_the_frozen_v1_wire() -> None:
    cut = _execution()
    wire = cut.to_wire()

    assert cut.schema == ELIGIBLE_SEGMENT_EXECUTION_SCHEMA
    assert set(wire) == CUT_EXECUTION_KEYS
    assert cut.fingerprint == canonical_fingerprint(wire)


def test_a_continuation_execution_is_the_next_schema_with_four_more_members() -> None:
    joined = _execution(joined=True)
    wire = joined.to_wire()

    assert joined.schema == ELIGIBLE_SEGMENT_EXECUTION_CONTINUATION_SCHEMA
    assert set(wire) == CUT_EXECUTION_KEYS | set(JOIN_MEMBERS)
    assert wire["route"] == CONTINUATION_ROUTE
    # The execution names the join and the pin, never the handles that carry them.
    assert not any("handle" in key for key in wire)
    assert (
        joined.fingerprint
        != _execution(predecessor_terminal_fingerprint=_fp("terminal")).fingerprint
    )


def test_a_different_join_never_reuses_another_joins_execution_identity() -> None:
    cut = _execution(predecessor_terminal_fingerprint=_fp("terminal"))
    joined = _execution(joined=True)

    assert cut.fingerprint != joined.fingerprint


@pytest.mark.parametrize(
    "overrides",
    [
        {"pin_frames": 38},
        {"head_trim_frames": 0},
        {"predecessor_terminal_fingerprint": None},
        {"job_count": 2},
        {"schema": "h3.context.eligible_segment_execution.v3"},
    ],
)
def test_a_malformed_continuation_execution_is_refused(overrides: dict[str, Any]) -> None:
    with pytest.raises(ManagedSequenceError, match="eligible_execution_schema"):
        _execution(joined=True, **overrides)


@pytest.mark.parametrize(
    "overrides",
    [
        {"pin_frames": PIN_FRAMES},
        {"head_trim_frames": PIN_FRAMES},
        {"join_policy": "fast"},
        {"schema": ELIGIBLE_SEGMENT_EXECUTION_CONTINUATION_SCHEMA},
    ],
)
def test_a_cut_execution_cannot_carry_a_join_member(overrides: dict[str, Any]) -> None:
    with pytest.raises(ManagedSequenceError, match="eligible_execution_schema"):
        _execution(**overrides)


# --- Production import: boundary receipts --------------------------------------------------------


def _cut_receipt(**overrides: Any) -> ProductionCutBoundaryReceiptV1:
    return ProductionCutBoundaryReceiptV1(
        **{
            "predecessor_segment_id": "segment_a",
            "successor_segment_id": "segment_b",
            "boundary_milliseconds": 5_000,
            **overrides,
        }
    )


def _join_receipt(**overrides: Any) -> ProductionContinuationBoundaryReceiptV1:
    return ProductionContinuationBoundaryReceiptV1(
        **{
            "predecessor_segment_id": "segment_a",
            "successor_segment_id": "segment_b",
            "boundary_milliseconds": 5_000,
            "trim_receipt_fingerprint": trim_contract_fingerprint(),
            **overrides,
        }
    )


def test_a_cut_receipt_keeps_its_six_member_wire_and_its_fingerprint() -> None:
    cut = _cut_receipt()
    literal = {
        "schema": PRODUCTION_CUT_BOUNDARY_RECEIPT_SCHEMA,
        "predecessor_segment_id": "segment_a",
        "successor_segment_id": "segment_b",
        "boundary_milliseconds": 5_000,
        "join_policy": "cut",
        "predecessor_artifact_required": False,
    }

    assert cut.to_wire() == literal
    assert set(literal) == CUT_RECEIPT_KEYS
    assert cut.fingerprint == canonical_fingerprint(literal)
    assert ProductionCutBoundaryReceiptV1.from_wire(literal) == cut


def test_a_continuation_receipt_is_a_sibling_that_needs_the_predecessor() -> None:
    joined = _join_receipt()
    wire = joined.to_wire()

    assert wire["schema"] == PRODUCTION_CONTINUATION_BOUNDARY_RECEIPT_SCHEMA
    assert set(wire) == CUT_RECEIPT_KEYS | {"route", "trim_receipt_fingerprint"}
    assert wire["join_policy"] == JOIN_CONTINUATION_V1
    assert wire["predecessor_artifact_required"] is True
    assert wire["route"] == CONTINUATION_ROUTE
    assert wire["trim_receipt_fingerprint"] == trim_contract_fingerprint()
    assert ProductionContinuationBoundaryReceiptV1.from_wire(wire) == joined
    assert joined.fingerprint != _cut_receipt().fingerprint


@pytest.mark.parametrize(
    "overrides",
    [
        {"predecessor_artifact_required": False},
        {"join_policy": "cut"},
        {"route": "r_x"},
        {"trim_receipt_fingerprint": _fp("another.trim")},
        {"trim_receipt_fingerprint": "not-a-fingerprint"},
        {"successor_segment_id": "segment_a"},
        {"boundary_milliseconds": 3_999},
        {"boundary_milliseconds": 56_001},
        {"schema": "h3.context.production_continuation_boundary_receipt.v2"},
    ],
)
def test_a_malformed_continuation_receipt_is_refused(overrides: dict[str, Any]) -> None:
    with pytest.raises(ProductionImportError):
        _join_receipt(**overrides)


@pytest.mark.parametrize(
    "overrides",
    [
        {"join_policy": JOIN_CONTINUATION_V1},
        {"predecessor_artifact_required": True},
        {"schema": PRODUCTION_CONTINUATION_BOUNDARY_RECEIPT_SCHEMA},
    ],
)
def test_a_cut_receipt_cannot_become_a_join(overrides: dict[str, Any]) -> None:
    with pytest.raises(ProductionImportError):
        _cut_receipt(**overrides)


def test_a_receipt_is_never_decoded_as_the_other_kind() -> None:
    with pytest.raises(ProductionImportError, match="production_cut_receipt_wire"):
        ProductionCutBoundaryReceiptV1.from_wire(_join_receipt().to_wire())
    with pytest.raises(ProductionImportError, match="production_continuation_receipt_wire"):
        ProductionContinuationBoundaryReceiptV1.from_wire(_cut_receipt().to_wire())


# --- Continuity mode ----------------------------------------------------------------------------


def test_the_continuation_mode_is_added_and_the_native_handoff_stays() -> None:
    assert ContinuityMode("continuation_v1") is ContinuityMode.CONTINUATION_V1
    assert ContinuityMode.NATIVE_FRAME_HANDOFF.value == "native_frame_handoff"
    assert {mode.value for mode in ContinuityMode} == {
        "cut",
        "restart",
        "native_frame_handoff",
        "continuation_v1",
    }


# --- The proposal segment ------------------------------------------------------------------------


def _proposal_segments() -> tuple[ProposalSegmentV1, ...]:
    context = _context()
    admission = _admit_rows(context, _rows((15, 15, 15, 15)))
    proposal = build_segmentation_proposal(context, admission)  # type: ignore[arg-type]
    assert isinstance(proposal, SegmentationProposalV2)
    return proposal.segments


def _joined(segment: ProposalSegmentV1, **overrides: Any) -> ProposalSegmentV1:
    values: dict[str, Any] = {
        "join_policy": JOIN_CONTINUATION_V1,
        "pin_frames": PIN_FRAMES,
        "head_trim_frames": PIN_FRAMES,
    }
    values.update(overrides)
    return replace(segment, **values)


def test_a_cut_proposal_segment_keeps_its_schema_and_its_wire_members() -> None:
    segment = _proposal_segments()[1]
    wire = segment.to_wire()

    assert wire["schema"] == PROPOSAL_SEGMENT_SCHEMA
    assert "pin_frames" not in wire and "head_trim_frames" not in wire
    assert wire["join_policy"] == JOIN_CUT and wire["predecessor_artifact_ids"] == []


def test_the_metadata_line_of_a_cut_prompt_is_the_literal_it_always_was() -> None:
    # The semantic-authority path renders its own prompt, so the legacy renderer is called directly.
    # A cut prompt keeps its bytes; a continuation prompt differs from it in that one line only.
    context = _context()
    segment = _proposal_segments()[1]
    shots = _rows((15, 15, 15, 15))[1:2]

    cut, cut_mappings = _render_local_prompt(context, segment.duration, shots)
    joined, joined_mappings = _render_local_prompt(
        context, segment.duration, shots, JOIN_CONTINUATION_V1
    )

    assert "\njoin_policy: cut\n" in cut
    assert joined == cut.replace("join_policy: cut", "join_policy: continuation_v1")
    assert joined_mappings == cut_mappings


def test_a_continuation_proposal_segment_is_the_next_schema_and_round_trips() -> None:
    first, second, *_ = _proposal_segments()
    joined = _joined(second, predecessor_artifact_ids=("artifact_a", "artifact_b"))
    wire = joined.to_wire()

    assert wire["schema"] == PROPOSAL_SEGMENT_CONTINUATION_SCHEMA
    assert (wire["pin_frames"], wire["head_trim_frames"]) == (PIN_FRAMES, PIN_FRAMES)
    assert wire["predecessor_segment_id"] == first.segment_id
    assert ProposalSegmentV1.from_wire(wire) == joined


def test_a_continuation_segment_reuses_the_existing_predecessor_members() -> None:
    _, second, *_ = _proposal_segments()
    joined = _joined(second)

    assert joined.predecessor_segment_id == second.predecessor_segment_id
    assert joined.predecessor_artifact_ids == ()
    assert ProposalSegmentV1.from_wire(joined.to_wire()) == joined


@pytest.mark.parametrize(
    "overrides",
    [
        {"pin_frames": 38},
        {"head_trim_frames": 0},
        {"join_policy": "fast"},
        {"predecessor_artifact_ids": ("a", "b", "c")},
    ],
)
def test_a_malformed_continuation_proposal_segment_is_refused(overrides: dict[str, Any]) -> None:
    _, second, *_ = _proposal_segments()
    with pytest.raises(ValueError, match="proposal_segment_join_policy|proposal_segment_artifact"):
        _joined(second, **overrides)


def test_a_joined_proposal_segment_names_a_predecessor_exactly_after_the_first() -> None:
    # The same split as the managed row: the proposal holds the rule about the user's video.
    first, second, *_ = _proposal_segments()
    assert _joined(first).predecessor_segment_id is None
    with pytest.raises(ValueError, match="proposal_segment_join_policy"):
        _joined(first, predecessor_segment_id="segment_zero")
    with pytest.raises(ValueError, match="proposal_segment_join_policy"):
        _joined(second, predecessor_segment_id=None)
    for member in ("pin_frames", "head_trim_frames"):
        changes: dict[str, Any] = {member: PIN_FRAMES}
        with pytest.raises(ValueError, match="proposal_segment_join_policy"):
            replace(first, **changes)


@pytest.mark.parametrize(
    "overrides",
    [
        {"pin_frames": PIN_FRAMES},
        {"head_trim_frames": PIN_FRAMES},
        {"predecessor_artifact_ids": ("artifact_a",)},
    ],
)
def test_a_cut_proposal_segment_cannot_carry_a_join_member(overrides: dict[str, Any]) -> None:
    _, second, *_ = _proposal_segments()
    with pytest.raises(ValueError, match="proposal_segment_join_policy"):
        replace(second, **overrides)


def test_a_proposal_segment_is_never_decoded_as_the_other_version() -> None:
    _, second, *_ = _proposal_segments()
    joined_wire = _joined(second).to_wire()

    # A continuation document named as a cut: it carries members the cut reader does not know.
    with pytest.raises(ValueError):
        ProposalSegmentV1.from_wire({**joined_wire, "schema": PROPOSAL_SEGMENT_SCHEMA})
    # A cut policy under the continuation schema.
    with pytest.raises(ValueError, match="proposal_segment_join_policy"):
        ProposalSegmentV1.from_wire({**joined_wire, "join_policy": JOIN_CUT})
    # A version this reader does not know.
    with pytest.raises(ValueError):
        ProposalSegmentV1.from_wire(
            {**joined_wire, "schema": "h3.context.segmentation_proposal_segment.v3"}
        )
    # A cut document that names a continuation policy.
    with pytest.raises(ValueError, match="proposal_segment_join_policy"):
        ProposalSegmentV1.from_wire({**second.to_wire(), "join_policy": JOIN_CONTINUATION_V1})


# --- The coordinator's expected frame count ------------------------------------------------------


def _plan(*policies: str) -> Any:
    segments = tuple(
        SimpleNamespace(
            segment_id=f"segment.{index}",
            join_policy=policy,
            pin_frames=PIN_FRAMES if policy == JOIN_CONTINUATION_V1 else 0,
            head_trim_frames=PIN_FRAMES if policy == JOIN_CONTINUATION_V1 else 0,
        )
        for index, policy in enumerate(policies, start=1)
    )
    return SimpleNamespace(proposal=SimpleNamespace(segments=segments))


def _manifest(ordinal: int, seconds: int, cut_frames: int) -> Any:
    return SimpleNamespace(
        ordinal=ordinal,
        segment_id=f"segment.{ordinal}",
        duration=SimpleNamespace(duration_milliseconds=seconds * 1000, frame_count=cut_frames),
    )


def _ran(policy: str) -> Any:
    joined = policy == JOIN_CONTINUATION_V1
    return SimpleNamespace(
        join_policy=policy,
        pin_frames=PIN_FRAMES if joined else 0,
        head_trim_frames=PIN_FRAMES if joined else 0,
    )


def test_a_cut_child_holds_exactly_its_manifests_frames() -> None:
    plan = _plan(JOIN_CUT, JOIN_CUT)

    assert _managed_expected_frames(plan, _ran(JOIN_CUT), _manifest(2, 6, 158)) == 158


@pytest.mark.parametrize(("seconds", "kept"), [(4, 141 - 39), (5, 136), (7, 170), (13, 323)])
def test_a_joined_child_holds_the_generated_frames_less_the_trim(seconds: int, kept: int) -> None:
    plan = _plan(JOIN_CUT, JOIN_CONTINUATION_V1)

    assert (
        _managed_expected_frames(plan, _ran(JOIN_CONTINUATION_V1), _manifest(2, seconds, 1)) == kept
    )


def test_the_joined_rule_ignores_the_cut_length_in_the_manifest() -> None:
    plan = _plan(JOIN_CUT, JOIN_CONTINUATION_V1)
    joined = _ran(JOIN_CONTINUATION_V1)

    assert _managed_expected_frames(plan, joined, _manifest(2, 5, 124)) == _managed_expected_frames(
        plan, joined, _manifest(2, 5, 999)
    )


def test_an_execution_that_names_another_join_than_the_plan_is_refused_never_reconciled() -> None:
    with pytest.raises(SequenceCoordinatorError) as caught:
        _managed_expected_frames(
            _plan(JOIN_CUT, JOIN_CUT), _ran(JOIN_CONTINUATION_V1), _manifest(2, 5, 124)
        )
    assert caught.value.code == "observation_join_mismatch"
    with pytest.raises(SequenceCoordinatorError) as caught:
        _managed_expected_frames(
            _plan(JOIN_CUT, JOIN_CONTINUATION_V1), _ran(JOIN_CUT), _manifest(2, 5, 124)
        )
    assert caught.value.code == "observation_join_mismatch"


@pytest.mark.parametrize(
    "execution",
    [
        SimpleNamespace(join_policy=JOIN_CONTINUATION_V1, pin_frames=38, head_trim_frames=39),
        SimpleNamespace(join_policy=JOIN_CONTINUATION_V1, pin_frames=39, head_trim_frames=0),
    ],
)
def test_a_join_with_another_pin_or_trim_than_the_fixed_one_is_refused(execution: Any) -> None:
    with pytest.raises(SequenceCoordinatorError) as caught:
        _managed_expected_frames(
            _plan(JOIN_CUT, JOIN_CONTINUATION_V1), execution, _manifest(2, 5, 124)
        )
    assert caught.value.code == "observation_duration_mismatch"


@pytest.mark.parametrize("seconds", [3, 14])
def test_a_join_outside_the_pinned_range_is_refused(seconds: int) -> None:
    with pytest.raises(SequenceCoordinatorError) as caught:
        _managed_expected_frames(
            _plan(JOIN_CUT, JOIN_CONTINUATION_V1),
            _ran(JOIN_CONTINUATION_V1),
            _manifest(2, seconds, 124),
        )
    assert caught.value.code == "observation_duration_mismatch"


def test_a_manifest_that_is_not_the_plans_segment_is_refused() -> None:
    wrong = _manifest(2, 5, 124)
    wrong.segment_id = "segment.9"

    with pytest.raises(SequenceCoordinatorError) as caught:
        _managed_expected_frames(_plan(JOIN_CUT, JOIN_CONTINUATION_V1), _ran(JOIN_CUT), wrong)
    assert caught.value.code == "child_original_order"
