"""A plan made without an opening video keeps every byte of its canonical wire.

The pins were taken before the opening video existed. A change in one of them means a value of an
earlier version would read back under another identity, or a new member leaked into a plan that
did not ask for it.
"""

from __future__ import annotations

from typing import Any

import pytest
from test_continuation_readiness import _authorization
from test_continuous_join_planning import AUTO, _plan, _tiles
from test_production_storyboard import _context
from test_segmentation_proposal_execution import _proposal as _mode_plan

from comfyui_h3_context.core.canonical import canonical_fingerprint
from comfyui_h3_context.core.contracts import TaskMode
from comfyui_h3_context.core.managed_sequence import EligibleSegmentExecutionV1
from comfyui_h3_context.core.production_storyboard import (
    SegmentationProposalV3,
    SegmentJoinSettingV1,
)
from comfyui_h3_context.core.sequence_execution import SequenceExecutionDescriptorV1


def _rows() -> tuple[tuple[str, Any], ...]:
    continuous = _plan(_tiles(0, 60_000), target=60, policy=AUTO)
    return (
        ("context", _context(target=60, policy=AUTO)),
        ("proposal_continuous", continuous),
        (
            "proposal_cuts",
            _plan(_tiles(0, 60_000), target=60, policy=AUTO, joins=SegmentJoinSettingV1.CUTS),
        ),
        (
            "proposal_user_references",
            SegmentationProposalV3.over(
                _mode_plan(TaskMode.REF2VA), SequenceExecutionDescriptorV1.user_references()
            ),
        ),
        (
            "proposal_text_only_pending",
            SegmentationProposalV3.over(
                continuous,
                SequenceExecutionDescriptorV1.pending_text_only("sha256:" + "a" * 64),
            ),
        ),
    )


def _execution(*, joined: bool) -> EligibleSegmentExecutionV1:
    members: dict[str, Any] = (
        {"join_policy": "continuation_v1", "pin_frames": 39, "head_trim_frames": 39}
        if joined
        else {}
    )
    return EligibleSegmentExecutionV1(
        parent_sequence_id="managed.sequence.1",
        parent_authorization_fingerprint="sha256:" + "b" * 64,
        segment_id="segment.2",
        slot_revision=3,
        attempt_epoch=1,
        materialization_receipt_fingerprint="sha256:" + "c" * 64,
        predecessor_terminal_fingerprint="sha256:" + "d" * 64,
        request_id="request.1",
        **members,
    )


_PLAN_PINS = {
    "context": "sha256:af40f98ec5a7d61828e823744cf119bf0f29d5f3161aa461a07ab3ec1f577fc8",
    "proposal_continuous": (
        "sha256:0a8d2a575c703e5554a50ad4a60d80357a90dba3a7da2f7a50f2c3c2535071fe"
    ),
    "proposal_cuts": "sha256:9c1947cbeae1e677f651b62e403404f842a0fe9263f086b8af647d857b14c8e0",
    "proposal_user_references": (
        "sha256:d6ede05927e00752c1964ab97b0322a0bf81a17bfee374720f3edcd12ac8c387"
    ),
    "proposal_text_only_pending": (
        "sha256:035b342c998f59d7ba01fa5839903278cee15c8fb589b3b8dd74e6fb4419ecf0"
    ),
}


def test_plan_values_keep_their_bytes() -> None:
    assert {name: canonical_fingerprint(value.to_wire()) for name, value in _rows()} == _PLAN_PINS


@pytest.mark.parametrize(
    ("continuation", "pin"),
    [
        (False, "sha256:34b1479675e663ca6d04683d29523b718dc3e34721b0cf4694e4712f1103b09c"),
        (True, "sha256:145a946c82cdfa51ca53b27a7a3e556fe1b82d1c84354d48b98fc71b2d188782"),
    ],
)
def test_sequence_authorization_keeps_its_bytes(continuation: bool, pin: str) -> None:
    assert _authorization(continuation=continuation).fingerprint == pin


@pytest.mark.parametrize(
    ("joined", "pin"),
    [
        (False, "sha256:f8bb7d871e88beba202e75e6c4cfa04fa7a6b4040e47183e61fa5470351714e4"),
        (True, "sha256:dbc018870c0dca1f88799f11cc13a701846b70ed63782c39b4efa471f4bfa255"),
    ],
)
def test_segment_execution_keeps_its_bytes(joined: bool, pin: str) -> None:
    assert _execution(joined=joined).fingerprint == pin
