"""Automatic segmentation keeps every segment at least 10 s wherever a partition allows it.

The constraint-aware automatic partition ranks partitions by the number of parts under 10 s, then
by how far those parts fall short, and only then by alignment with the storyboard's soft
boundaries, the part count, the preferred lengths and the larger-first order. Feasibility (required
cuts, forbidden intervals and the continuous-join rules) stays inside the search and is never
traded for length.

The oracle here enumerates every composition the product's own transition check admits and takes
the best under its own copy of that order, so these tests judge the objective alone. The golden
pins the fixed policies and the legacy numeric call byte for byte; it was written by the solver
before this order existed.
"""

from __future__ import annotations

import copy
import itertools
import json
import random
from dataclasses import dataclass, replace
from pathlib import Path
from typing import Any

import pytest
from test_continuous_join_planning import AUTO, CUT, JOIN, _joins, _plan, _seconds, _shot, _tiles
from test_project_document_service import ProjectDocumentServiceTests

from comfyui_h3_context.core import production_duration as duration
from comfyui_h3_context.core.production_duration import (
    MAX_PRODUCTION_DURATION_SECONDS,
    MIN_PRODUCTION_DURATION_SECONDS,
    ContinuousBoundaryRulesV1,
    DurationPlanRefusalCodeV1,
    ProductionDurationIntentV1,
    SegmentationPolicyV1,
    SegmentCutConstraintsV1,
    SegmentDurationPlanRefusalV1,
    SegmentDurationPlanV1,
    solve_segment_duration_plan,
)
from comfyui_h3_context.core.production_storyboard import CONTINUATION_QUIET_MILLISECONDS
from comfyui_h3_context.core.sequence_continuation import MAX_PINNED_SHOWN_SECONDS, PIN_FRAMES

# The oracle's own copy of the order; the product's constants are checked against it separately.
FLOOR = 10
PREFERRED = (5, 10, 12, 15)
KINDS = ("none", "rules", "cap_only")
CASES_PER_KIND = 180
GOLDEN_SEEDS = 50
FIXED_POLICIES = tuple(policy for policy in SegmentationPolicyV1 if policy is not AUTO)
GOLDEN_PATH = Path(__file__).parent / "fixtures" / "production_duration_base_partitions.json"

Result = SegmentDurationPlanV1 | SegmentDurationPlanRefusalV1


@dataclass(frozen=True)
class Case:
    seed: int
    kind: str
    intent: ProductionDurationIntentV1
    constraints: SegmentCutConstraintsV1
    rules: ContinuousBoundaryRulesV1

    @property
    def continuation(self) -> ContinuousBoundaryRulesV1 | None:
        return {"none": None, "rules": self.rules, "cap_only": self.rules.cap_only()}[self.kind]


def generated_case(seed: int) -> Case:
    """One seeded case; the continuation kind cycles with the seed so each is represented."""

    rng = random.Random(seed)  # noqa: S311 - deterministic test fixture, not a secret
    target = rng.randint(4, 40)
    inner = list(range(1, target))
    max_segments = rng.choice((rng.randint(1, 6), 15, 15))
    candidates = tuple(sorted(rng.sample(inner, min(len(inner), rng.randint(0, 4)))))
    required = tuple(
        seconds * 1000
        for seconds in sorted(rng.sample(inner, min(len(inner), rng.choice((0, 0, 1, 2)))))
    )
    forbidden: set[tuple[int, int]] = set()
    for _ in range(rng.choice((0, 0, 1, 2))):
        start = rng.randrange(0, target * 1000 - 1)
        forbidden.add((start, min(target * 1000, start + rng.randint(500, 9000))))
    cuts = set(required) | {
        seconds * 1000 for seconds in rng.sample(inner, min(len(inner), rng.randint(0, 3)))
    }
    quiet = {rng.randrange(0, target * 1000 + 1) for _ in range(rng.choice((0, 1, 2)))}
    starts = cuts | {rng.randrange(1, target * 1000) for _ in range(rng.choice((0, 1, 2)))}
    return Case(
        seed=seed,
        kind=KINDS[seed % len(KINDS)],
        intent=ProductionDurationIntentV1(
            target_seconds=target,
            max_segments=max_segments,
            candidate_boundaries_seconds=candidates,
        ),
        constraints=SegmentCutConstraintsV1(required, tuple(sorted(forbidden))),
        rules=ContinuousBoundaryRulesV1(
            cut_milliseconds=frozenset(cuts),
            max_continued_seconds=MAX_PINNED_SHOWN_SECONDS,
            quiet_event_milliseconds=tuple(sorted(quiet)),
            quiet_margin_milliseconds=CONTINUATION_QUIET_MILLISECONDS,
            shot_start_milliseconds=tuple(sorted(starts)),
            head_frames=PIN_FRAMES,
        ),
    )


def feasible_partitions(case: Case) -> list[tuple[int, ...]]:
    """Every composition into the segment domain that each transition admits, in product terms."""

    intent = case.intent
    target = intent.target_seconds
    low, high = intent.segment_min_seconds, intent.segment_max_seconds
    admits = {
        (start, end): duration._transition_respects_constraints(
            start, end, target, case.constraints, case.continuation
        )
        for start in range(target)
        for end in range(start + low, min(start + high, target) + 1)
    }
    found: list[tuple[int, ...]] = []

    def walk(elapsed: int, parts: tuple[int, ...]) -> None:
        if elapsed == target:
            found.append(parts)
            return
        if len(parts) == intent.max_segments:
            return
        for seconds in range(low, high + 1):
            following = elapsed + seconds
            if following <= target and admits[(elapsed, following)]:
                walk(following, (*parts, seconds))

    walk(0, ())
    return found


def short_count(parts: tuple[int, ...]) -> int:
    return sum(part < FLOOR for part in parts)


def objective(parts: tuple[int, ...], boundaries: frozenset[int]) -> tuple[Any, ...]:
    shortfall = sum(FLOOR - part for part in parts if part < FLOOR)
    unaligned = sum(cut not in boundaries for cut in itertools.accumulate(parts[:-1]))
    preferred = sum(part in PREFERRED for part in parts)
    return (-short_count(parts), -shortfall, -unaligned, -len(parts), preferred, parts)


def parts_of(result: Result) -> tuple[int, ...]:
    assert type(result) is SegmentDurationPlanV1, result
    return tuple(row.requested_seconds for row in result.allocations)


def solve(case: Case) -> Result:
    return solve_segment_duration_plan(
        case.intent, constraints=case.constraints, continuation=case.continuation
    )


def _seeds(kind: str) -> range:
    index = KINDS.index(kind)
    return range(index, CASES_PER_KIND * len(KINDS), len(KINDS))


# --- G1 and G1b: the oracle -----------------------------------------------------------------------


@pytest.mark.parametrize("kind", KINDS)
def test_the_solver_picks_the_oracles_partition(kind: str) -> None:
    mismatches: list[tuple[int, object, object]] = []
    plans = 0
    for seed in _seeds(kind):
        case = generated_case(seed)
        assert case.kind == kind
        feasible = feasible_partitions(case)
        result = solve(case)
        if not feasible:
            if not (
                type(result) is SegmentDurationPlanRefusalV1
                and result.code is DurationPlanRefusalCodeV1.NO_FEASIBLE_PARTITION
            ):
                mismatches.append((seed, "refusal", result))
            continue
        plans += 1
        boundaries = frozenset(case.intent.candidate_boundaries_seconds)
        best = max(feasible, key=lambda parts: objective(parts, boundaries))
        if type(result) is not SegmentDurationPlanV1 or parts_of(result) != best:
            mismatches.append((seed, best, result))
    assert mismatches == []
    assert plans >= CASES_PER_KIND // 2


@pytest.mark.parametrize("kind", KINDS)
def test_no_part_under_ten_seconds_where_a_partition_avoids_one(kind: str) -> None:
    avoidable = unavoidable = 0
    for seed in _seeds(kind):
        case = generated_case(seed)
        feasible = feasible_partitions(case)
        if not feasible:
            continue
        fewest = min(short_count(parts) for parts in feasible)
        assert short_count(parts_of(solve(case))) == fewest, seed
        if fewest:
            unavoidable += 1
        else:
            avoidable += 1
    # Both sides of the property are exercised, not only the easy one.
    assert avoidable > 0
    assert unavoidable > 0


def test_the_floor_is_the_products_named_constant() -> None:
    assert duration.PREFERRED_MINIMUM_AUTO_SEGMENT_SECONDS == FLOOR
    assert duration.PREFERRED_AUTO_SEGMENT_SECONDS == PREFERRED


# --- G2 and G3: the golden written before this order -------------------------------------------


def golden_subjects() -> dict[str, list[tuple[str, ProductionDurationIntentV1, Any, Any]]]:
    """The fixed policies (alone, with constraints, under the rules) and the legacy numeric call."""

    fixed: list[tuple[str, ProductionDurationIntentV1, Any, Any]] = []
    legacy: list[tuple[str, ProductionDurationIntentV1, Any, Any]] = []
    targets = range(MIN_PRODUCTION_DURATION_SECONDS, MAX_PRODUCTION_DURATION_SECONDS + 1)
    for policy in FIXED_POLICIES:
        for target in targets:
            intent = ProductionDurationIntentV1(target_seconds=target, policy=policy)
            fixed.append((f"{policy.value}/target-{target}/numeric", intent, None, None))
            fixed.append(
                (f"{policy.value}/target-{target}/empty", intent, SegmentCutConstraintsV1(), None)
            )
        for seed in range(GOLDEN_SEEDS):
            case = generated_case(seed)
            intent = replace(case.intent, policy=policy)
            for name, continuation in (
                ("constraints", None),
                ("rules", case.rules),
                ("cap_only", case.rules.cap_only()),
            ):
                fixed.append(
                    (f"{policy.value}/seed-{seed}/{name}", intent, case.constraints, continuation)
                )
    for target in targets:
        intent = ProductionDurationIntentV1(target_seconds=target)
        legacy.append((f"auto_storyboard/target-{target}/numeric", intent, None, None))
    for seed in range(GOLDEN_SEEDS):
        legacy.append(
            (f"auto_storyboard/seed-{seed}/numeric", generated_case(seed).intent, None, None)
        )
    return {"fixed": fixed, "legacy": legacy}


def golden_results() -> dict[str, dict[str, Any]]:
    return {
        group: {
            name: solve_segment_duration_plan(
                intent, constraints=constraints, continuation=continuation
            ).to_wire()
            for name, intent, constraints, continuation in subjects
        }
        for group, subjects in golden_subjects().items()
    }


@pytest.fixture(scope="module")
def golden() -> dict[str, Any]:
    value: dict[str, Any] = json.loads(GOLDEN_PATH.read_text(encoding="utf-8"))
    return value


@pytest.mark.parametrize("group", ["fixed", "legacy"])
def test_fixed_policies_and_the_numeric_call_keep_their_exact_bytes(
    golden: dict[str, Any], group: str
) -> None:
    current = golden_results()[group]
    assert sorted(current) == sorted(golden[group])
    changed = [
        name for name, wire in current.items() if wire != golden["wires"][golden[group][name]]
    ]
    assert changed == []


# --- G4 (a): the solver alone, constraints only -------------------------------------------------


def _solve(target: int, constraints: SegmentCutConstraintsV1, **intent: Any) -> tuple[int, ...]:
    return parts_of(
        solve_segment_duration_plan(
            ProductionDurationIntentV1(target_seconds=target, **intent), constraints=constraints
        )
    )


def test_a_sixty_second_one_shot_film_keeps_four_fifteen_second_parts() -> None:
    assert _solve(60, SegmentCutConstraintsV1()) == (15, 15, 15, 15)
    assert _solve(
        60, SegmentCutConstraintsV1(), candidate_boundaries_seconds=tuple(range(1, 60))
    ) == (15, 15, 15, 15)


def test_a_required_cut_at_28_no_longer_leaves_a_five_second_remainder() -> None:
    # The order before gave (15, 13, 15, 12, 5): the own example of the short remainder.
    assert _solve(60, SegmentCutConstraintsV1(required_cut_milliseconds=(28_000,))) == (
        15,
        13,
        12,
        10,
        10,
    )


def test_an_unavoidable_short_part_is_as_long_as_it_can_be() -> None:
    parts = _solve(60, SegmentCutConstraintsV1(required_cut_milliseconds=(20_000, 36_000)))
    assert parts == (10, 10, 10, 6, 12, 12)
    assert parts[2:4] == (10, 6)  # the 16 s span between the cuts: (10, 6), never (12, 4)


def test_a_soft_boundary_five_seconds_in_is_crossed_rather_than_kept() -> None:
    parts = _solve(30, SegmentCutConstraintsV1(), candidate_boundaries_seconds=(5,))
    assert parts == (15, 15)
    assert 5 not in parts


def test_a_line_of_dialogue_is_never_split_to_lengthen_a_part() -> None:
    interval = (20_000, 32_000)
    parts = _solve(45, SegmentCutConstraintsV1(forbidden_cut_intervals_milliseconds=(interval,)))
    # The order before gave (15, 5, 15, 10).
    assert parts == (10, 10, 15, 10)
    assert not any(interval[0] < cut < interval[1] for cut in itertools.accumulate(parts[:-1]))
    assert min(parts) >= FLOOR


# --- G4 (b): the product's planner, with the continuous-join rules ------------------------------


def test_one_long_shot_still_joins_twelve_second_segments() -> None:
    proposal = _plan(_tiles(0, 60_000), target=60, policy=AUTO)
    assert _seconds(proposal) == [12, 12, 12, 12, 12]
    assert _joins(proposal) == [CUT, JOIN, JOIN, JOIN, JOIN]


def test_two_joined_shots_no_longer_end_on_a_five_second_segment() -> None:
    # The order before gave [15, 13, 15, 12, 5]; the joins themselves do not move.
    proposal = _plan(_tiles(0, 28_000, 60_000), target=60, policy=AUTO)
    assert _seconds(proposal) == [15, 13, 12, 10, 10]
    assert _joins(proposal) == [CUT, JOIN, CUT, JOIN, JOIN]
    assert proposal.blocker_codes == ()


def test_a_shot_change_five_seconds_in_no_longer_makes_a_five_second_segment() -> None:
    # The order before gave [5, 15, 10].
    proposal = _plan(_tiles(0, 5_000, 30_000), target=30, policy=AUTO)
    assert _seconds(proposal) == [10, 10, 10]


# --- G4b: dialogue through the real builder ------------------------------------------------------


def _dialogue_rows(seed: int) -> tuple[Any, ...]:
    rng = random.Random(seed)  # noqa: S311 - deterministic test fixture, not a secret
    target = rng.randint(12, 40)
    edges = sorted({0, target * 1000, *(rng.randrange(1, target) * 1000 for _ in range(3))})
    rows = []
    for index, (start, end) in enumerate(itertools.pairwise(edges)):
        row = _shot(index + 1, start, end)
        if rng.random() < 0.4:
            line = "<d>[English] Keep this exact.</d>"
            row = replace(row, text=f"Action {index + 1}. {line}", exact_dialogue=(line,))
        rows.append(row)
    return tuple(rows)


@pytest.mark.parametrize("seed", range(40))
def test_no_automatic_cut_falls_strictly_inside_a_line_of_dialogue(seed: int) -> None:
    rows = _dialogue_rows(seed)
    target = rows[-1].end_milliseconds // 1000
    proposal = _plan(rows, target=target, policy=AUTO)
    if not hasattr(proposal, "segments"):
        return  # a refusal plans no cut at all
    cuts = [segment.global_end_milliseconds for segment in proposal.segments[:-1]]
    for row in rows:
        if row.exact_dialogue or row.visible_text or row.hard_boundary:
            assert not any(row.start_milliseconds < cut < row.end_milliseconds for cut in cuts)


# --- G5: a project the base saved reloads with its segment lengths -----------------------------


def test_a_project_saved_before_this_order_reloads_with_its_segment_lengths(
    golden: dict[str, Any],
) -> None:
    saved = golden["project_document"]
    lengths = [row["duration_milliseconds"] for row in saved["production"]["segments"]]
    assert lengths == [15_000, 13_000, 15_000, 12_000, 5_000]
    harness = ProjectDocumentServiceTests()
    service = harness.service()
    opened = service.open_document(copy.deepcopy(saved))
    result = service.snapshot_document(opened["owner"], saved["planning"], saved["title"])
    assert result["document"] == saved
