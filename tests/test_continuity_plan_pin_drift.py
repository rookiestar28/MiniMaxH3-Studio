"""Offline drift guard for the pinned accepted-successor plan and graph fingerprints.

`assert_accepted__successor_identity` compares a successor plan and graph with four pinned
fingerprints, but its only runtime caller is the manual supported-host smoke, and the one offline
test that reaches it (`test_unpinned__looking_fixture_is_rejected`) is negative: it passes
whatever the pins are. A tree change of 2026-08-18 therefore left the I2VA plan pin stale without
failing any test, until the host row ran on 2026-11-25.

These rows close that gap. They build the plan and the graph the way the smoke does, through the
smoke's own `_workspace_setup`, from the smoke's FIXED video bytes and a static copy of the host
node contract, and require them to equal the pins. The build needs no decoder and no host: this
file imports neither `av` nor any ComfyUI module, and it loads the smoke with a stand-in host root
only to satisfy the smoke's import-time `comfy_api/latest` check.
"""

from __future__ import annotations

import hashlib
import importlib.util
import sys
from pathlib import Path
from types import ModuleType
from typing import Any, Final

import pytest

from comfyui_h3_context.core import (
    QUALIFIED_M17_08_SUCCESSOR_JOB_ID,
    ContinuityBindingError,
    GraphAnchorRole,
    TaskMode,
    assert_accepted_m17_08_successor_identity,
)
from comfyui_h3_context.core import continuity_handoff as handoff

ROOT: Final = Path(__file__).resolve().parents[1]
SMOKE: Final = ROOT / "scripts" / "m17_10_supported_host_smoke.py"

# The fixed smoke input, held here a second time on purpose: changing the literal and the check
# beside it together must still fail this file, so a regeneration is a visible decision.
FIXED_VIDEO_LENGTH: Final = 951
FIXED_VIDEO_SHA256: Final = (
    "56afb9f4ba9765e548b62bb08d9c7fec5b87a12a7151152d6326cc62eda06ab9"  # pragma: allowlist secret
)

# The successor node contract the graph fingerprint embeds: node id and port names of
# `MiniMaxH3ImageToVideo.define_schema()`. Provenance: read with `git show` and `ast` from the
# reference clone of ComfyUI, without running it, at v0.32.0 (`comfy_extras/nodes_minimax_h3.py`,
# source sha256 f767df40...) and at 0.46.0 (source sha256 32da0ea6...); the schema AST hashes
# are equal, which is why one constant serves every qualified record. On the host row the smoke
# reads the contract live, and the graph pin proves the two agree.
HOST_NODE_ID: Final = "MiniMaxH3ImageToVideo"
HOST_INPUT_PORTS: Final = (
    "clip",
    "vae",
    "prompt",
    "width",
    "height",
    "length",
    "first_frame",
    "last_frame",
)
HOST_OUTPUT_PORTS: Final = ("positive", "latent")

MODES: Final = (
    pytest.param(
        TaskMode.I2VA,
        handoff.QUALIFIED_M17_08_I2VA_PLAN_FINGERPRINT,
        handoff.QUALIFIED_M17_08_I2VA_GRAPH_FINGERPRINT,
        id="i2va",
    ),
    pytest.param(
        TaskMode.FL2VA,
        handoff.QUALIFIED_M17_08_FL2VA_PLAN_FINGERPRINT,
        handoff.QUALIFIED_M17_08_FL2VA_GRAPH_FINGERPRINT,
        id="fl2va",
    ),
)


@pytest.fixture
def smoke(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> ModuleType:
    """The smoke script as a module, loaded against a stand-in host root.

    The smoke refuses to import without `comfy_api/latest` under the working directory and
    prepends that directory to `sys.path`; both are confined to this test.
    """

    (tmp_path / "comfy_api" / "latest").mkdir(parents=True)
    monkeypatch.chdir(tmp_path)
    monkeypatch.setattr(sys, "path", [*sys.path])
    spec = importlib.util.spec_from_file_location("m17_10_smoke_under_test", SMOKE)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def _build(
    smoke: ModuleType,
    mode: TaskMode,
    *,
    length_delta: int = 0,
    digest: str | None = None,
) -> tuple[Any, Any, Any, Any]:
    payload = smoke._fixed_video_bytes()
    built = smoke._workspace_setup(
        mode,
        digest if digest is not None else "sha256:" + hashlib.sha256(payload).hexdigest(),
        len(payload) + length_delta,
        host_node_id=HOST_NODE_ID,
        host_input_ports=HOST_INPUT_PORTS,
        host_output_ports=HOST_OUTPUT_PORTS,
    )
    plan, graph = built[3], built[4]
    job = plan.job_for_id(QUALIFIED_M17_08_SUCCESSOR_JOB_ID)
    anchor = graph.resolve_anchors((GraphAnchorRole.FIRST_FRAME,))[0]
    return plan, job, graph, anchor


def test_fixed_video_bytes_match_their_pinned_identity(smoke: ModuleType) -> None:
    payload = smoke._fixed_video_bytes()
    assert len(payload) == FIXED_VIDEO_LENGTH
    assert hashlib.sha256(payload).hexdigest() == FIXED_VIDEO_SHA256
    assert payload[4:8] == b"ftyp"  # an ISO base media (mp4) file, not an arbitrary byte string
    assert smoke._FIXED_VIDEO_LENGTH == FIXED_VIDEO_LENGTH
    assert smoke._FIXED_VIDEO_SHA256 == FIXED_VIDEO_SHA256


@pytest.mark.parametrize(
    ("damage", "reason"),
    (
        pytest.param("flip", "fixed_video_digest_mismatch", id="one-character-changed"),
        pytest.param("truncate", "fixed_video_length_mismatch", id="truncated"),
        pytest.param("garbage", "fixed_video_literal_invalid", id="not-base64"),
    ),
)
def test_a_damaged_fixed_video_literal_is_refused(
    smoke: ModuleType, monkeypatch: pytest.MonkeyPatch, damage: str, reason: str
) -> None:
    literal = smoke._FIXED_VIDEO_BASE64
    middle = len(literal) // 2
    replacement = "A" if literal[middle] != "A" else "B"
    damaged = {
        "flip": literal[:middle] + replacement + literal[middle + 1 :],
        "truncate": literal[:-4],
        "garbage": literal[:middle] + "!" + literal[middle + 1 :],
    }[damage]
    monkeypatch.setattr(smoke, "_FIXED_VIDEO_BASE64", damaged)
    with pytest.raises(RuntimeError, match=reason):
        smoke._fixed_video_bytes()


@pytest.mark.parametrize(("mode", "plan_pin", "graph_pin"), MODES)
def test_pinned_plan_and_graph_are_what_the_smoke_builds(
    smoke: ModuleType, mode: TaskMode, plan_pin: str, graph_pin: str
) -> None:
    plan, job, graph, anchor = _build(smoke, mode)
    assert graph.fingerprint == graph_pin
    assert plan.fingerprint == plan_pin
    # The positive row no other offline test has: the identity check accepts the accepted sample.
    assert_accepted_m17_08_successor_identity(plan, job, graph, anchor)


@pytest.mark.parametrize(("mode", "plan_pin", "graph_pin"), MODES)
@pytest.mark.parametrize(
    "change",
    (
        pytest.param({"length_delta": 1}, id="byte-length-plus-one"),
        pytest.param({"length_delta": -1}, id="byte-length-minus-one"),
        pytest.param({"digest": "sha256:" + "0" * 64}, id="output-digest-changed"),
    ),
)
def test_the_plan_pin_follows_the_payload_and_the_graph_pin_does_not(
    smoke: ModuleType,
    mode: TaskMode,
    plan_pin: str,
    graph_pin: str,
    change: dict[str, Any],
) -> None:
    plan, job, graph, anchor = _build(smoke, mode, **change)
    # The graph embeds only the host node contract, so the payload cannot move it ...
    assert graph.fingerprint == graph_pin
    # ... while the plan embeds the reusable receipt, so any payload identity change moves it
    # and the identity check refuses the result.
    assert plan.fingerprint != plan_pin
    with pytest.raises(ContinuityBindingError, match="accepted_m17_08_identity_mismatch"):
        assert_accepted_m17_08_successor_identity(plan, job, graph, anchor)
