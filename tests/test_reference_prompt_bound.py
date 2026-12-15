"""The reference route measures the joined render; a join that degrades runs a different one.

The route admits a film only when every segment's reference prompt fits the lowering's bound, and
it measures the joined render (``local_prompt``). A join whose predecessor tail is gone runs the
degraded cut instead (``degraded_cut_segment``), which is rendered again without the pin. This holds
the two apart: the cut's reference render is never longer than the joined one, so a film that was
admitted never overruns the bound when a join degrades.
"""

from __future__ import annotations

from test_continuous_join_planning import _propose
from test_planning_reference_route import _ready

from comfyui_h3_context.adapters.comfyui_production_workspace import ProductionWorkbenchError
from comfyui_h3_context.core.production_storyboard import degraded_cut_segment
from comfyui_h3_context.core.reference_segment_execution import (
    reference_prompt,
    reference_prompts_fit,
)
from comfyui_h3_context.core.sequence_continuation import JOIN_CONTINUATION_V1

# Every whole-second target the planner offers a long film, up to the longest one.
_TARGETS = range(8, 61)


def _joined_and_cut(seconds: int) -> list[tuple[int, int]]:
    service, handle, admitted = _ready(seconds)
    _propose(service, admitted, f"propose.{seconds}")
    proposal = service._entries[handle].proposal
    return [
        (
            len(reference_prompt(segment.local_prompt)),
            len(reference_prompt(degraded_cut_segment(proposal, segment.segment_id).local_prompt)),
        )
        for segment in proposal.segments
        if segment.join_policy == JOIN_CONTINUATION_V1
    ]


def test_a_degraded_cut_is_never_longer_than_the_joined_render_it_replaces() -> None:
    measured: list[tuple[int, int]] = []
    unplanned: list[int] = []
    for seconds in _TARGETS:
        try:
            measured.extend(_joined_and_cut(seconds))
        except ProductionWorkbenchError as error:
            # A target the planner holds for a semantic review has no proposal to measure.
            assert error.code == "planning_semantic_review_required"
            unplanned.append(seconds)
    # The sweep must reach joined segments, or it would pass on nothing.
    assert len(measured) >= 90, (len(measured), unplanned)
    assert all(cut <= joined for joined, cut in measured)


def test_the_bound_that_admits_the_joined_render_admits_its_cut() -> None:
    # At the bound itself: the longest joined render of the sweep is admitted exactly, and so is
    # every cut, which is how a film at the limit stays whole when a join degrades.
    measured = [pair for seconds in (14, 20, 30, 60) for pair in _joined_and_cut(seconds)]
    assert measured
    bound = max(joined for joined, _cut in measured)
    assert all(cut <= bound for _joined, cut in measured)
    # The bound is tight: one code point less refuses the longest joined render itself.
    assert not all(joined <= bound - 1 for joined, _cut in measured)


def test_a_film_one_code_point_over_the_bound_is_refused_whole() -> None:
    service, handle, admitted = _ready(20)
    _propose(service, admitted, "propose.once")
    proposal = service._entries[handle].proposal
    longest = max(len(reference_prompt(segment.local_prompt)) for segment in proposal.segments)
    assert reference_prompts_fit(proposal, max_prompt_length=longest)
    assert not reference_prompts_fit(proposal, max_prompt_length=longest - 1)
