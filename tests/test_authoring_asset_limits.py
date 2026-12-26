"""The editor's per-asset timing-row bound and its pool: the backend constants against the shared
fixture, the qualified limits they are derived from, the retained and Production ceilings that must
not move with them, and the arithmetic that keeps a maximal snapshot inside its byte budget."""

from __future__ import annotations

import ast
import copy
import json
from pathlib import Path
from typing import Any, cast

import pytest
from test_m25_composition_contract import fixture_snapshot, resign

from comfyui_h3_context.core import authoring_media, composition_contract, retained_assets
from comfyui_h3_context.core.av_reconstruction import qualified_av_limits
from comfyui_h3_context.core.composition_contract import (
    CompositionContractError,
    decode_public_snapshot,
)

ROOT = Path(__file__).resolve().parents[1]
FIXTURE = ROOT / "tests" / "fixtures" / "authoring_asset_limits.json"
PACKAGE = ROOT / "comfyui_h3_context"


def limits() -> dict[str, int]:
    return cast(dict[str, int], json.loads(FIXTURE.read_text(encoding="utf-8")))


def test_the_backend_constants_equal_the_shared_fixture() -> None:
    document = limits()
    assert composition_contract.MAX_LANDMARKS_PER_ASSET == document["max_landmarks_per_asset"]
    assert composition_contract.MAX_LANDMARKS == document["max_landmarks"]
    assert authoring_media.MAX_SOURCE_FRAMES == document["lease_source_end_frame_max"]
    assert authoring_media.MAX_SOURCE_FRAMES - 1 == document["lease_source_start_frame_max"]
    assert retained_assets.MAX_RETAINED_FRAMES == document["retained_frame_ceiling"]
    qualified = qualified_av_limits()
    assert (
        qualified.max_duration_ms_per_segment == document["qualified_max_duration_ms_per_segment"]
    )
    assert qualified.max_input_fps == document["qualified_max_input_fps"]


def test_the_asset_bound_is_the_qualified_duration_times_the_qualified_rate() -> None:
    qualified = qualified_av_limits()
    assert composition_contract.MAX_LANDMARKS_PER_ASSET == (
        qualified.max_duration_ms_per_segment // 1000 * qualified.max_input_fps
    )
    # The pool is three videos at the bound: the most a composition holds.
    assert composition_contract.MAX_LANDMARKS == 3 * composition_contract.MAX_LANDMARKS_PER_ASSET


def test_retained_assets_and_production_keep_their_own_ceiling() -> None:
    document = limits()
    assert retained_assets.MAX_RETAINED_FRAMES == 512
    assert retained_assets.MAX_RETAINED_FRAMES < composition_contract.MAX_LANDMARKS_PER_ASSET
    # Production's sites each read their own literal 512 and never the editor's bound.
    expected = {
        "core/production_workbench.py": 1,
        "core/generation_sequence.py": 1,
        "adapters/managed_sequence_service.py": 2,
        "adapters/comfyui_sequence_coordinator.py": 2,
    }
    for name, count in expected.items():
        tree = ast.parse((PACKAGE / name).read_text(encoding="utf-8"))
        literals = [
            node
            for node in ast.walk(tree)
            if isinstance(node, ast.Constant) and node.value == document["production_frame_ceiling"]
        ]
        # The count covers the frame-ceiling comparisons only; other 512s are byte or text caps.
        assert len(literals) >= count, name
        imported = {
            alias.name
            for node in ast.walk(tree)
            if isinstance(node, ast.ImportFrom)
            for alias in node.names
        }
        assert "MAX_LANDMARKS_PER_ASSET" not in imported, name
        assert "MAX_LANDMARKS" not in imported, name


def _third_video(wire: dict[str, Any]) -> dict[str, Any]:
    third = copy.deepcopy(wire["assets"][1])
    third["asset_id"] = "vid-third"
    return cast(dict[str, Any], third)


def _grow(asset: dict[str, Any], rows: int) -> None:
    ticks = 512
    asset["source_frame_count"] = rows
    asset["landmarks"] = [
        {"frame_index": index, "pts": index * ticks, "dts": index * ticks, "duration_ticks": ticks}
        for index in range(rows)
    ]


def _full_pool() -> dict[str, Any]:
    wire = fixture_snapshot()
    wire["assets"].insert(2, _third_video(wire))
    for asset in wire["assets"][:3]:
        _grow(asset, composition_contract.MAX_LANDMARKS_PER_ASSET)
    return wire


def test_three_videos_at_the_bound_are_accepted_and_one_more_row_is_not() -> None:
    wire = _full_pool()
    snapshot = decode_public_snapshot(resign(wire))
    assert (
        sum(len(asset.landmarks) for asset in snapshot.assets) == composition_contract.MAX_LANDMARKS
    )

    per_asset = _full_pool()
    _grow(per_asset["assets"][0], composition_contract.MAX_LANDMARKS_PER_ASSET + 1)
    with pytest.raises(CompositionContractError) as caught:
        decode_public_snapshot(resign(per_asset))
    assert caught.value.code == "resource_limit"

    pool = _full_pool()
    fourth = _third_video(pool)
    fourth["asset_id"] = "vid-fourth"
    _grow(fourth, 1)
    pool["assets"].insert(3, fourth)
    with pytest.raises(CompositionContractError) as pool_caught:
        decode_public_snapshot(resign(pool))
    assert pool_caught.value.code == "resource_limit"


def _bytes(value: object) -> int:
    return len(json.dumps(value, sort_keys=True, separators=(",", ":")).encode("utf-8"))


def test_a_maximal_snapshot_keeps_a_margin_under_the_canonical_byte_budget() -> None:
    budget = 1_000_000
    wire = _full_pool()
    # Worst case timing rows: thirteen-digit ticks make every row as wide as the wire allows.
    for asset in wire["assets"][:3]:
        for landmark in asset["landmarks"]:
            index = landmark["frame_index"]
            landmark["pts"] = landmark["dts"] = (index + 1) * 10**12
            landmark["duration_ticks"] = 10**12
    base = _bytes(wire)
    # A full snapshot also holds 128 clips, 8 tracks and 128 blockers: add their measured widths
    # (the fixture holds four of each clip and track; a blocker is bounded at 512 bytes).
    clip = max(_bytes(row) for row in wire["clips"])
    track = max(_bytes(row) for row in wire["tracks"])
    total = base + 128 * clip + 8 * track + 128 * 512
    assert total <= budget * 0.80, total
