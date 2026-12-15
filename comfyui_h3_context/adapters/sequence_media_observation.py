"""Content-free role-keyed observations for private retained sequence sources."""

from __future__ import annotations

from collections.abc import Callable
from dataclasses import dataclass
from typing import cast

from ..core.contracts import AssetRole, MediaKind
from .comfyui_input_geometry import (
    GeometryPreflightError,
    InputGeometryReceipt,
    InputVideoIdentityReceipt,
)
from .sequence_media_bindings import (
    SequenceMediaBindingError,
    SequenceMediaBindingSetV1,
    SequenceMediaBindingSetV2,
    _closed,
    _identifier,
)

SEQUENCE_PREPARED_GRAPH_OBSERVATION_SCHEMA = "h3.context.prepared_graph_observation.v5"
# IMPORTANT: v5 stays the frame alternative (flat first/last-frame image rows) and v6 is the
# visual Ref2VA alternative (flat kind-bearing rows). The schema id is the only dispatch: a row
# shape never picks its own reader, so neither alternative can borrow the other's rows.
SEQUENCE_VISUAL_PREPARED_GRAPH_OBSERVATION_SCHEMA = "h3.context.prepared_graph_observation.v6"
#: A tuple, not a set, so an unhashable hostile ``schema`` member compares false instead of raising.
SEQUENCE_OBSERVATION_SCHEMAS = (
    SEQUENCE_PREPARED_GRAPH_OBSERVATION_SCHEMA,
    SEQUENCE_VISUAL_PREPARED_GRAPH_OBSERVATION_SCHEMA,
)


@dataclass(frozen=True, slots=True)
class SequenceMediaSourceIdentityV1:
    asset_id: str
    role: AssetRole
    source_identity: InputGeometryReceipt

    def __post_init__(self) -> None:
        _identifier(self.asset_id)
        if (
            self.role not in {AssetRole.FIRST_FRAME, AssetRole.LAST_FRAME}
            or type(self.source_identity) is not InputGeometryReceipt
        ):
            raise SequenceMediaBindingError("sequence_media_binding_invalid")

    @classmethod
    def from_wire(cls, value: object) -> SequenceMediaSourceIdentityV1:
        # IMPORTANT: flat rows preserve the existing depth-5 control-message bound. Private
        # crop/locator state belongs only to Start and prepared execution responses.
        wire = _closed(value, {"asset_id", "role", "receipt_handle", "source_fingerprint"})
        try:
            return cls(
                cast(str, wire["asset_id"]),
                AssetRole(wire["role"]),
                InputGeometryReceipt.from_wire(
                    {
                        "schema": "h3.context.input_geometry.receipt.v2",
                        "receipt_handle": wire["receipt_handle"],
                        "source_fingerprint": wire["source_fingerprint"],
                    }
                ),
            )
        except (ValueError, TypeError) as exc:
            raise SequenceMediaBindingError("sequence_media_binding_invalid") from exc

    def to_wire(self) -> dict[str, object]:
        return {
            "asset_id": self.asset_id,
            "role": self.role.value,
            "receipt_handle": self.source_identity.receipt_handle,
            "source_fingerprint": self.source_identity.source_fingerprint,
        }


def decode_sequence_media_identities(value: object) -> tuple[SequenceMediaSourceIdentityV1, ...]:
    if type(value) is not list or len(value) > 3:
        raise SequenceMediaBindingError("sequence_media_binding_invalid")
    rows = tuple(SequenceMediaSourceIdentityV1.from_wire(row) for row in value)
    if len({row.asset_id for row in rows}) != len(rows):
        raise SequenceMediaBindingError("sequence_media_binding_invalid")
    return rows


def decode_sequence_observation_identities(
    schema: object, value: object
) -> tuple[SequenceMediaSourceIdentityV1 | SequenceMediaSourceIdentityV2, ...]:
    """Decode the flat observation rows with the reader their own schema names."""
    if schema == SEQUENCE_PREPARED_GRAPH_OBSERVATION_SCHEMA:
        return decode_sequence_media_identities(value)
    if schema == SEQUENCE_VISUAL_PREPARED_GRAPH_OBSERVATION_SCHEMA:
        return decode_sequence_visual_identities(value)
    raise SequenceMediaBindingError("sequence_media_binding_invalid")


def validate_sequence_media_observation(
    expected: SequenceMediaBindingSetV1 | None,
    rows: tuple[SequenceMediaSourceIdentityV1, ...],
    binding_fingerprint: str | None,
) -> None:
    if (
        type(rows) is not tuple
        or any(type(row) is not SequenceMediaSourceIdentityV1 for row in rows)
        or len(rows) > 3
        or len({row.asset_id for row in rows}) != len(rows)
    ):
        raise SequenceMediaBindingError("sequence_media_changed", 409)
    entries = () if expected is None else expected.entries
    if binding_fingerprint != (None if expected is None else expected.fingerprint) or len(
        entries
    ) != len(rows):
        raise SequenceMediaBindingError("sequence_media_changed", 409)
    by_id = {row.asset_id: row for row in rows}
    # CRITICAL: validate the complete set before consuming any one-shot receipt. A wrong file
    # or role must not leave a partially claimed child or borrow another asset's identity.
    if any(
        row.asset_id not in by_id
        or by_id[row.asset_id].role is not row.role
        or by_id[row.asset_id].source_identity.source_fingerprint
        != row.source_identity.source_fingerprint
        for row in entries
    ):
        raise SequenceMediaBindingError("sequence_media_changed", 409)


def claim_sequence_media_sources(
    expected: SequenceMediaBindingSetV1 | None,
    rows: tuple[SequenceMediaSourceIdentityV1, ...],
    binding_fingerprint: str | None,
    claimant: Callable[..., InputGeometryReceipt],
) -> tuple[InputGeometryReceipt, ...]:
    validate_sequence_media_observation(expected, rows, binding_fingerprint)
    by_id = {row.asset_id: row.source_identity for row in rows}
    claimed = []
    try:
        for row in () if expected is None else expected.entries:
            receipt = by_id[row.asset_id]
            result = claimant(receipt.to_wire(), locator=row.locator)
            if type(result) is not InputGeometryReceipt or result != receipt:
                raise SequenceMediaBindingError("sequence_media_changed", 409)
            claimed.append(result)
    except GeometryPreflightError as exc:
        cause = exc.__cause__
        missing = exc.code in {"input_unavailable", "geometry_receipt_stale"} or (
            isinstance(cause, GeometryPreflightError) and cause.code == "input_unavailable"
        )
        raise SequenceMediaBindingError(
            "sequence_media_unavailable" if missing else "sequence_media_changed", 409
        ) from exc
    return tuple(claimed)


@dataclass(frozen=True, slots=True, repr=False)
class SequenceMediaSourceIdentityV2:
    asset_id: str
    role: AssetRole
    kind: MediaKind
    source_identity: InputGeometryReceipt | InputVideoIdentityReceipt

    def __post_init__(self) -> None:
        _identifier(self.asset_id)
        if type(self.role) is not AssetRole or not (
            self.kind is MediaKind.IMAGE
            and type(self.source_identity) is InputGeometryReceipt
            or self.kind is MediaKind.VIDEO
            and type(self.source_identity) is InputVideoIdentityReceipt
            and self.role
            not in {AssetRole.FIRST_FRAME, AssetRole.LAST_FRAME, AssetRole.AUDIO_SOURCE}
        ):
            raise SequenceMediaBindingError("sequence_media_binding_invalid")

    @classmethod
    def from_wire(cls, value: object) -> SequenceMediaSourceIdentityV2:
        # IMPORTANT: keep the kind-bearing row flat inside the existing depth-5 control
        # envelope; retained locator/component facts never belong in observations.
        wire = _closed(value, {"asset_id", "role", "kind", "receipt_handle", "source_fingerprint"})
        try:
            kind = MediaKind(wire["kind"])
            receipt: InputGeometryReceipt | InputVideoIdentityReceipt
            common = {
                "receipt_handle": wire["receipt_handle"],
                "source_fingerprint": wire["source_fingerprint"],
            }
            if kind is MediaKind.IMAGE:
                receipt = InputGeometryReceipt.from_wire(
                    {"schema": "h3.context.input_geometry.receipt.v2", **common}
                )
            elif kind is MediaKind.VIDEO:
                receipt = InputVideoIdentityReceipt.from_wire(
                    {"schema": "h3.context.input_geometry.receipt.v3", "kind": "video", **common}
                )
            else:
                raise SequenceMediaBindingError("sequence_media_binding_invalid")
            return cls(cast(str, wire["asset_id"]), AssetRole(wire["role"]), kind, receipt)
        except SequenceMediaBindingError:
            raise
        except (TypeError, ValueError) as exc:
            raise SequenceMediaBindingError("sequence_media_binding_invalid") from exc

    def to_wire(self) -> dict[str, object]:
        return {
            "asset_id": self.asset_id,
            "role": self.role.value,
            "kind": self.kind.value,
            "receipt_handle": self.source_identity.receipt_handle,
            "source_fingerprint": self.source_identity.source_fingerprint,
        }


def decode_sequence_visual_identities(value: object) -> tuple[SequenceMediaSourceIdentityV2, ...]:
    if type(value) is not list or len(value) > 3:
        raise SequenceMediaBindingError("sequence_media_binding_invalid")
    rows = tuple(SequenceMediaSourceIdentityV2.from_wire(row) for row in value)
    if len({row.asset_id for row in rows}) != len(rows):
        raise SequenceMediaBindingError("sequence_media_binding_invalid")
    return rows


def validate_sequence_visual_observation(
    expected: SequenceMediaBindingSetV2 | None,
    rows: tuple[SequenceMediaSourceIdentityV2, ...],
    binding_fingerprint: str | None,
) -> None:
    if (
        expected is not None
        and type(expected) is not SequenceMediaBindingSetV2
        or type(rows) is not tuple
        or len(rows) > 3
        or any(type(row) is not SequenceMediaSourceIdentityV2 for row in rows)
        or len({row.asset_id for row in rows}) != len(rows)
    ):
        raise SequenceMediaBindingError("sequence_media_changed", 409)
    entries = () if expected is None else expected.entries
    if binding_fingerprint != (None if expected is None else expected.fingerprint) or len(
        entries
    ) != len(rows):
        raise SequenceMediaBindingError("sequence_media_changed", 409)
    # CRITICAL: compare the entire ordered asset/role/kind/file set before either one-shot
    # claimant runs; a later mismatch must not consume an earlier source's receipt.
    if any(
        retained.asset_id != observed.asset_id
        or retained.role is not observed.role
        or retained.kind is not observed.kind
        or retained.source_identity.source_fingerprint
        != observed.source_identity.source_fingerprint
        for retained, observed in zip(entries, rows, strict=True)
    ):
        raise SequenceMediaBindingError("sequence_media_changed", 409)


def claim_sequence_visual_sources(
    expected: SequenceMediaBindingSetV2 | None,
    rows: tuple[SequenceMediaSourceIdentityV2, ...],
    binding_fingerprint: str | None,
    *,
    image_claimant: Callable[..., InputGeometryReceipt],
    video_claimant: Callable[..., InputVideoIdentityReceipt],
) -> tuple[InputGeometryReceipt | InputVideoIdentityReceipt, ...]:
    validate_sequence_visual_observation(expected, rows, binding_fingerprint)
    claimed: list[InputGeometryReceipt | InputVideoIdentityReceipt] = []
    try:
        for retained, observed in zip(
            () if expected is None else expected.entries, rows, strict=True
        ):
            receipt = observed.source_identity
            if retained.kind is MediaKind.IMAGE:
                result: InputGeometryReceipt | InputVideoIdentityReceipt = image_claimant(
                    receipt.to_wire(), locator=retained.locator
                )
            else:
                result = video_claimant(receipt.to_wire(), locator=retained.locator)
            if type(result) is not type(receipt) or result != receipt:
                raise SequenceMediaBindingError("sequence_media_changed", 409)
            claimed.append(result)
    except GeometryPreflightError as exc:
        cause = exc.__cause__
        missing = exc.code in {"input_unavailable", "geometry_receipt_stale"} or (
            isinstance(cause, GeometryPreflightError) and cause.code == "input_unavailable"
        )
        raise SequenceMediaBindingError(
            "sequence_media_unavailable" if missing else "sequence_media_changed", 409
        ) from exc
    return tuple(claimed)
