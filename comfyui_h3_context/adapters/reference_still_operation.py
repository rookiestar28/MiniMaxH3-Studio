"""One still run of a text-only plan: begun, then completed by its saved picture, or cancelled.

The run belongs to the planning entry that holds the plan. Each begin names a new operation, whose
output folder no other run shares, so beginning again makes the earlier run's picture unusable. Only
a completed run changes the plan; every other outcome leaves its card pending, and a sequence with a
pending card is never authorized.
"""

from __future__ import annotations

import secrets
import sys
from dataclasses import dataclass, field, replace
from pathlib import Path
from typing import Final

from ..core.production_accumulation import ProductionWorkbenchError
from ..core.production_storyboard import SegmentationProposalV2, SegmentationProposalV3
from ..core.reference_still import (
    STILL_FROZEN_SETTINGS,
    ReferenceStillError,
    ReferenceStillRecipeV1,
    adopt_reference_still,
    derive_reference_still_text,
)
from ..core.sequence_execution import CardStateV1
from .reference_still_store import (
    ReferenceStillCardFileV1,
    ReferenceStillStore,
    reference_still_output_prefix,
)

_OUTPUT_REFUSALS: Final = frozenset(
    {
        "reference_still_output_foreign",
        "reference_still_output_unsafe",
        "reference_still_output_invalid",
    }
)


@dataclass(frozen=True, slots=True)
class ReferenceStillStateV1:
    """What is kept beside a text-only plan: its recipe, the open run, and the adopted file."""

    recipe: ReferenceStillRecipeV1
    operation_id: str | None = None
    card_file: ReferenceStillCardFileV1 | None = None
    # IMPORTANT: the user's own line for the still, or None for today's shot-text rule. It stays out
    # of ``repr``, like the still text that holds it, so a log line can name this state without a
    # word of it. Every re-derivation of the still's text reads it from here, never from a request.
    subject_text: str | None = field(default=None, repr=False)


def _pending(
    proposal: SegmentationProposalV2 | None, state: ReferenceStillStateV1 | None
) -> tuple[SegmentationProposalV3, ReferenceStillStateV1]:
    if (
        not isinstance(proposal, SegmentationProposalV3)
        or state is None
        or proposal.execution.card is None
        or proposal.execution.card.state is not CardStateV1.PENDING
    ):
        raise ProductionWorkbenchError("planning_reference_still_not_pending", 409)
    return proposal, state


def _open_run(
    proposal: SegmentationProposalV2 | None,
    state: ReferenceStillStateV1 | None,
    operation_id: str,
) -> tuple[SegmentationProposalV3, ReferenceStillStateV1]:
    # A superseded, cancelled or already adopted run is not the open one, whatever it left on disk.
    if state is None or state.operation_id != operation_id:
        raise ProductionWorkbenchError("planning_reference_still_stale", 409)
    return _pending(proposal, state)


def begin_reference_still(
    proposal: SegmentationProposalV2 | None, state: ReferenceStillStateV1 | None
) -> ReferenceStillStateV1:
    """A new run of the pending card's still, superseding any open one."""

    _, state = _pending(proposal, state)
    return replace(state, operation_id=f"still_{secrets.token_hex(16)}")


def cancel_reference_still(
    proposal: SegmentationProposalV2 | None,
    state: ReferenceStillStateV1 | None,
    operation_id: str,
) -> ReferenceStillStateV1:
    _, state = _open_run(proposal, state, operation_id)
    return replace(state, operation_id=None)


def complete_reference_still(
    proposal: SegmentationProposalV2 | None,
    state: ReferenceStillStateV1 | None,
    *,
    operation_id: str,
    filename: str,
    subfolder: str,
    store: ReferenceStillStore,
) -> tuple[SegmentationProposalV3, ReferenceStillStateV1]:
    """The plan's next revision, its card ready, from the output the browser reports."""

    proposal, state = _open_run(proposal, state, operation_id)
    try:
        card_file = store.take(
            operation_id=operation_id,
            filename=filename,
            subfolder=subfolder,
            still=derive_reference_still_text(proposal, state.subject_text),
            recipe=state.recipe,
        )
        adopted = adopt_reference_still(
            proposal, state.recipe, card_file.receipt, state.subject_text
        )
    except ReferenceStillError as error:
        if error.code in _OUTPUT_REFUSALS:
            raise ProductionWorkbenchError("planning_reference_still_refused", 422) from None
        if error.code == "reference_still_card_unavailable":
            raise ProductionWorkbenchError("planning_reference_still_unavailable", 503) from None
        raise ProductionWorkbenchError("planning_reference_still_stale", 409) from None
    return adopted, replace(state, operation_id=None, card_file=card_file)


def reference_still_members(
    proposal: SegmentationProposalV2 | None, state: ReferenceStillStateV1 | None
) -> dict[str, object]:
    """What a proposal's projection adds about its still: the open run, or the adopted file."""

    if not isinstance(proposal, SegmentationProposalV3) or state is None:
        return {}
    if state.card_file is not None:
        return {
            "card_file": {
                "locator": state.card_file.locator,
                "image_digest": state.card_file.receipt.image_digest,
            }
        }
    if state.operation_id is None:
        return {}
    return {
        "still_run": {
            "operation_id": state.operation_id,
            "output_prefix": reference_still_output_prefix(state.operation_id),
            "text": derive_reference_still_text(proposal, state.subject_text).text,
            "noise_seed": state.recipe.noise_seed,
            "steps": state.recipe.steps,
            "fast_generation": state.recipe.fast_generation,
            **STILL_FROZEN_SETTINGS,
        }
    }


def _host_folder(getter: str) -> Path:
    factory = getattr(sys.modules.get("folder_paths"), getter, None)
    value = factory() if callable(factory) else None
    if type(value) is not str or not value:
        raise ReferenceStillError("reference_still_card_unavailable")
    return Path(value)


def build_host_reference_still_store() -> ReferenceStillStore:
    """The store over the running host's own output and input folders, read at each use."""

    return ReferenceStillStore(
        output_root_factory=lambda: _host_folder("get_output_directory"),
        input_root_factory=lambda: _host_folder("get_input_directory"),
    )


__all__ = [
    "ReferenceStillStateV1",
    "begin_reference_still",
    "build_host_reference_still_store",
    "cancel_reference_still",
    "complete_reference_still",
    "reference_still_members",
]
