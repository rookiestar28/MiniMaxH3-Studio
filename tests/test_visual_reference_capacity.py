"""Sequence capacity follows typed kind and frame ownership, never Sidebar limits."""

from __future__ import annotations

from dataclasses import replace

import pytest
from test_full_reference_frame_ownership import (
    _admit,
    _canonical_admission,
    _context,
    _proposal,
    _service_import,
)
from test_m26_08_reference_bearing_planning import MULTI, SINGLE, materialized, rows_at, source

from comfyui_h3_context.core.contracts import TaskMode
from comfyui_h3_context.core.production_duration import SegmentationPolicyV1
from comfyui_h3_context.core.production_storyboard import (
    SegmentationProposalRefusalCodeV1,
    SegmentationProposalRefusalV1,
    SegmentationProposalV2,
    build_segmentation_proposal,
)

CAPACITY = "sequence_reference_capacity_exceeded"


@pytest.mark.parametrize("canonical", (False, True), ids=("reviewed", "canonical"))
@pytest.mark.parametrize(
    "images,videos,frames,expected",
    (
        (1, 0, (), (("image_1",), ("image_1",))),
        (0, 1, (), (("video_1",), ("video_1",))),
        (1, 1, (), (("image_1", "video_1"), ("image_1", "video_1"))),
        (
            0,
            1,
            ("first_frame", "last_frame"),
            (("first_frame_1", "video_1"), ("last_frame_1", "video_1")),
        ),
    ),
    ids=("image-only", "video-only", "image-video", "outer-frames-common-video"),
)
def test_at_capacity_references_keep_complete_order_through_real_import(
    canonical: bool,
    images: int,
    videos: int,
    frames: tuple[str, ...],
    expected: tuple[tuple[str, ...], ...],
) -> None:
    origin = source(
        TaskMode.REF2VA,
        SINGLE,
        10,
        images=[object() for _ in range(images)],
        videos=[object() for _ in range(videos)],
        **{name: object() for name in frames},
    )
    context = _context(origin, 20)
    rows = rows_at((10,), 20)
    proposal = (
        build_segmentation_proposal(context, _canonical_admission(origin, context))
        if canonical
        else _proposal(context, rows)
    )

    assert isinstance(proposal, SegmentationProposalV2)
    assert proposal.blocker_codes == ()
    assert proposal.importable
    assert tuple(segment.task_mode for segment in proposal.segments) == (TaskMode.REF2VA,) * 2
    assert tuple(segment.asset_ids for segment in proposal.segments) == expected
    assert len(materialized(origin, context, proposal)) == 2
    assert _service_import(origin, 20, rows, canonical=canonical) == 2


@pytest.mark.parametrize("canonical", (False, True), ids=("reviewed", "canonical"))
@pytest.mark.parametrize("kind", ("image", "video"))
def test_two_of_either_visual_kind_block_without_dropping_or_reordering(
    kind: str, canonical: bool
) -> None:
    origin = source(TaskMode.REF2VA, SINGLE, 10, **{kind + "s": [object(), object()]})
    context = _context(origin, 20)
    proposal = (
        build_segmentation_proposal(context, _canonical_admission(origin, context))
        if canonical
        else _proposal(context, rows_at((10,), 20))
    )

    assert isinstance(proposal, SegmentationProposalV2)
    assert tuple(segment.asset_ids for segment in proposal.segments) == (
        (kind + "_1", kind + "_2"),
        (kind + "_1", kind + "_2"),
    )
    assert tuple(item.value for item in proposal.blocker_codes) == (CAPACITY,)
    assert not proposal.importable


@pytest.mark.parametrize("frame", ("first_frame", "last_frame"))
def test_one_over_capacity_owner_child_blocks_the_entire_proposal(frame: str) -> None:
    origin = source(TaskMode.REF2VA, SINGLE, 10, images=[object()], **{frame: object()})
    proposal = _proposal(_context(origin, 20), rows_at((10,), 20))
    owned = (frame + "_1", "image_1")
    expected = (owned, ("image_1",)) if frame == "first_frame" else (("image_1",), owned)

    assert tuple(segment.asset_ids for segment in proposal.segments) == expected
    assert tuple(item.value for item in proposal.blocker_codes) == (CAPACITY,)
    assert not proposal.importable


def test_single_clip_keeps_three_images_without_the_sequence_specific_cap() -> None:
    origin = source(
        TaskMode.REF2VA,
        SINGLE,
        10,
        images=[object()],
        first_frame=object(),
        last_frame=object(),
    )
    proposal = _proposal(_context(origin, 10), rows_at((), 10))

    assert proposal.blocker_codes == ()
    assert proposal.importable
    assert tuple(segment.asset_ids for segment in proposal.segments) == (
        ("first_frame_1", "last_frame_1", "image_1"),
    )


def test_missing_reference_kind_refuses_before_capacity_count() -> None:
    origin = source(TaskMode.REF2VA, SINGLE, 10, images=[object()], videos=[object()])
    complete = _context(origin, 20)
    context = replace(
        complete,
        semantic_authority=replace(
            complete.semantic_authority,
            reference_definitions=complete.semantic_authority.reference_definitions[:1],
        ),
    )
    assert context.assets == complete.assets
    admitted = _admit(context, rows_at((10,), 20))
    proposal = build_segmentation_proposal(context, admitted)

    assert isinstance(proposal, SegmentationProposalRefusalV1)
    assert proposal.code is SegmentationProposalRefusalCodeV1.SEMANTIC_PRESERVATION_UNAVAILABLE


@pytest.mark.parametrize("canonical", (False, True), ids=("reviewed", "canonical"))
def test_ref2va_product_routes_retain_complete_kind_authority(canonical: bool) -> None:
    origin = source(TaskMode.REF2VA, SINGLE, 10, images=[object()], videos=[object()])
    assert (
        _service_import(
            origin, 20, rows_at((10,), 20), canonical=canonical, verify_kind_authority=True
        )
        == 2
    )


@pytest.mark.parametrize("intent,seconds", ((SINGLE, 10), (MULTI, 15)))
def test_valid_longer_public_source_preserves_three_cuts_and_real_import(
    intent: str, seconds: int
) -> None:
    origin = source(TaskMode.REF2VA, intent, seconds, images=[object()], videos=[object()])
    policy = SegmentationPolicyV1.AUTO_STORYBOARD
    context = _context(origin, 30, policy=policy)
    rows = rows_at((10, 20), 30)
    proposal = _proposal(context, rows)

    assert tuple(segment.duration.requested_seconds for segment in proposal.segments) == (
        10,
        10,
        10,
    )
    assert (
        tuple(segment.asset_ids for segment in proposal.segments) == (("image_1", "video_1"),) * 3
    )
    assert proposal.blocker_codes == ()
    assert len(materialized(origin, context, proposal)) == 3
    assert _service_import(origin, 30, rows, policy=policy) == 3
