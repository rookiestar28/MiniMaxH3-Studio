"""The model patches a user put on the canvas, carried beside the canvas values.

Two shared fixtures hold the cases for both ends of the wire. The browser reads the same files, so
neither side can change what it accepts or refuses alone:

* ``canvas_model_patch_names_v1.json``: host list names, accepted and refused;
* ``canvas_parameters_v2.json``: records, refused records, and the byte budget of the list.
"""

from __future__ import annotations

import json
from dataclasses import replace
from pathlib import Path
from typing import Any

import pytest
import test_m26_03_prepared_context as prepared_fixture
import test_m26_04_managed_sequence_service as service_fixture
from test_canvas_parameters import (
    MEMBER,
    _authorize_action,
    _prepared_wire,
    _standard_body,
)
from test_m26_04_managed_sequence_route import _authorization

from comfyui_h3_context.adapters.managed_sequence_service import ManagedSequenceServiceError
from comfyui_h3_context.core.canonical import binary64_token, canonical_bytes
from comfyui_h3_context.core.canvas_model_patches import (
    CANVAS_MODEL_PATCHES_BUDGET_BYTES,
    MAX_CANVAS_MODEL_PATCHES,
    CanvasModelPatchError,
    LoraPatchV1,
    SigmaShiftPatchV1,
    check_model_patches,
    is_carriable_patch_name,
    model_patches_from_wire,
    model_patches_to_wire,
)
from comfyui_h3_context.core.managed_sequence import (
    CANVAS_PARAMETERS_SCHEMA,
    CANVAS_PARAMETERS_V2_SCHEMA,
    CanvasParametersV1,
    ManagedSequenceError,
)

_FIXTURES = Path(__file__).parent / "fixtures"
_NAMES: dict[str, Any] = json.loads(
    (_FIXTURES / "canvas_model_patch_names_v1.json").read_text(encoding="utf-8")
)
_V2: dict[str, Any] = json.loads(
    (_FIXTURES / "canvas_parameters_v2.json").read_text(encoding="utf-8")
)


def _expand(value: object) -> str:
    """A fixture name is a string, or ``head + unit * count + tail`` for the long ones."""

    if isinstance(value, str):
        return value
    assert isinstance(value, dict)
    return str(value["head"]) + str(value["unit"]) * int(value["count"]) + str(value["tail"])


def _utf16_units(text: str) -> int:
    return len(text.encode("utf-16-le", "surrogatepass")) // 2


def _expanded_rows(rows: list[dict[str, Any]]) -> list[dict[str, Any]]:
    return [{**row, "lora_name": _expand(row["lora_name"])} for row in rows]


def maximum_budget_patches() -> tuple[LoraPatchV1, ...]:
    """The list of exactly the budget's bytes, for the envelope tests that pin the worst case."""

    rows = _expanded_rows(_V2["budget"]["accepted"]["model_patches"])
    return tuple(LoraPatchV1.from_wire(row) for row in rows)


def _lora_wire(name: str) -> dict[str, object]:
    return {"kind": "lora", "lora_name": name, "strength_model": binary64_token(1.0)}


# ------------------------------------------------------------------------------------- names


@pytest.mark.parametrize("case", _NAMES["accepted"], ids=lambda case: case["label"])
def test_an_accepted_name_is_carried_unchanged(case: dict[str, Any]) -> None:
    name = _expand(case["name"])

    assert is_carriable_patch_name(name)
    assert LoraPatchV1(lora_name=name, strength_model=1.0).lora_name == name
    assert LoraPatchV1.from_wire(_lora_wire(name)).lora_name == name


@pytest.mark.parametrize("case", _NAMES["refused"], ids=lambda case: case["label"])
def test_a_refused_name_is_refused_by_the_name_rule_and_the_record(case: dict[str, Any]) -> None:
    name = _expand(case["name"])

    assert not is_carriable_patch_name(name)
    with pytest.raises(CanvasModelPatchError):
        LoraPatchV1(lora_name=name, strength_model=1.0)
    with pytest.raises(CanvasModelPatchError):
        LoraPatchV1.from_wire(_lora_wire(name))


def test_the_name_length_is_counted_in_utf16_units_like_the_browser() -> None:
    longest = next(case for case in _NAMES["accepted"] if "longest" in case["label"])
    astral = next(case for case in _NAMES["accepted"] if "astral" in case["label"])
    too_long = next(case for case in _NAMES["refused"] if "4,097" in case["label"])
    astral_too_long = next(case for case in _NAMES["refused"] if "4,098" in case["label"])

    assert [_utf16_units(_expand(case["name"])) for case in (longest, astral)] == [4096, 4096]
    assert _utf16_units(_expand(too_long["name"])) == 4097
    assert _utf16_units(_expand(astral_too_long["name"])) == 4098
    # `len()` counts the 2,049 astral characters as 2,049, which is why the rule cannot use it.
    assert len(_expand(astral_too_long["name"])) == 2049


@pytest.mark.parametrize("value", [None, 7, b"style.safetensors", ["style.safetensors"]])
def test_a_name_that_is_not_text_is_refused(value: object) -> None:
    assert not is_carriable_patch_name(value)


def test_a_str_subclass_is_not_a_name() -> None:
    class Name(str):
        __slots__ = ()

    assert not is_carriable_patch_name(Name("style.safetensors"))


# ---------------------------------------------------------------------------------- records


@pytest.mark.parametrize("label", sorted(_V2["records"]))
def test_every_fixture_record_round_trips_as_v2(label: str) -> None:
    wire = _V2["records"][label]
    record = CanvasParametersV1.from_wire(wire)

    assert wire["schema"] == CANVAS_PARAMETERS_V2_SCHEMA
    assert record.to_wire() == wire
    assert 1 <= len(record.model_patches) <= MAX_CANVAS_MODEL_PATCHES
    assert 0 <= record.scheduler_patches <= len(record.model_patches)
    assert len(wire["model_patches"]) == len(record.model_patches)
    assert wire["scheduler_patches"] == record.scheduler_patches


def test_a_record_carries_its_patches_in_order_with_their_values() -> None:
    record = CanvasParametersV1.from_wire(_V2["records"]["lora_then_shift_with_values"])

    assert record.model_patches == (
        LoraPatchV1(lora_name="video\\style.safetensors", strength_model=-1.25),
        SigmaShiftPatchV1(shift_video=0.5, shift_audio=100.0),
    )
    assert record.scheduler_patches == 2
    assert (record.sampler_name, record.scheduler, record.denoise) == ("euler", "beta", 0.8)
    assert (record.width, record.height) == (960, 544)


def test_the_scheduler_count_takes_zero_and_the_list_length() -> None:
    none = CanvasParametersV1.from_wire(_V2["records"]["the_scheduler_passes_none"])
    every = CanvasParametersV1.from_wire(_V2["records"]["lora_then_shift_with_values"])

    assert (none.scheduler_patches, len(none.model_patches)) == (0, 2)
    assert (every.scheduler_patches, len(every.model_patches)) == (2, 2)


def test_a_record_without_patches_is_still_v1_byte_for_byte() -> None:
    plain = CanvasParametersV1(sampler_name="euler", width=960, height=544)

    assert plain.to_wire() == {
        "schema": CANVAS_PARAMETERS_SCHEMA,
        "sampler_name": "euler",
        "width": 960,
        "height": 544,
    }
    assert CanvasParametersV1.from_wire(plain.to_wire()) == plain
    assert plain.model_patches == () and plain.scheduler_patches == 0


def test_a_record_of_patches_alone_is_not_an_empty_record() -> None:
    record = CanvasParametersV1(
        model_patches=(LoraPatchV1(lora_name="style.safetensors", strength_model=0.75),)
    )

    assert record.to_wire()["schema"] == CANVAS_PARAMETERS_V2_SCHEMA
    assert CanvasParametersV1.from_wire(record.to_wire()) == record


@pytest.mark.parametrize("case", _V2["refused_records"], ids=lambda case: case["label"])
def test_a_refused_record_is_refused_whole(case: dict[str, Any]) -> None:
    with pytest.raises(ManagedSequenceError, match="canvas_parameters"):
        CanvasParametersV1.from_wire(case["wire"])


def test_a_record_built_in_code_obeys_the_same_closed_set() -> None:
    row = LoraPatchV1(lora_name="style.safetensors", strength_model=1.0)

    for bad in (
        {"model_patches": (), "scheduler_patches": 1},
        {"model_patches": (row,), "scheduler_patches": 2},
        {"model_patches": (row,), "scheduler_patches": -1},
        {"model_patches": (row,), "scheduler_patches": True},
        {"model_patches": (row,) * (MAX_CANVAS_MODEL_PATCHES + 1)},
        {"model_patches": [row]},
        {"model_patches": ("style.safetensors",)},
    ):
        with pytest.raises(ManagedSequenceError, match="canvas_parameters"):
            CanvasParametersV1(**bad)


def test_a_row_refuses_a_value_outside_its_bounds_or_of_the_wrong_type() -> None:
    for strength in (100.0001, -100.0001, float("nan"), float("inf"), 1, True, "1"):
        with pytest.raises(CanvasModelPatchError):
            LoraPatchV1(lora_name="style.safetensors", strength_model=strength)  # type: ignore[arg-type]
    for shift in (0.0, 0.0099, 100.5, float("nan"), 2, False):
        with pytest.raises(CanvasModelPatchError):
            SigmaShiftPatchV1(shift_video=shift, shift_audio=1.0)
    for edge in (-100.0, 0.0, 100.0):
        LoraPatchV1(lora_name="style.safetensors", strength_model=edge)
    for edge in (0.01, 100.0):
        SigmaShiftPatchV1(shift_video=edge, shift_audio=edge)


def test_a_refusal_never_carries_a_name_or_a_value() -> None:
    hidden = "private-folder\\style-file.safetensors"
    bad = {"model_patches": [{**_lora_wire(hidden), "strength_model": "oops"}]}

    with pytest.raises(ManagedSequenceError) as raised:
        CanvasParametersV1.from_wire(
            {
                "schema": CANVAS_PARAMETERS_V2_SCHEMA,
                "scheduler_patches": 0,
                **bad,
            }
        )

    assert hidden not in repr(raised.value) and hidden not in str(raised.value)
    with pytest.raises(CanvasModelPatchError) as direct:
        model_patches_from_wire(bad["model_patches"])
    assert hidden not in repr(direct.value) and hidden not in str(direct.value)
    assert str(direct.value) == "model_patches"


# ------------------------------------------------------------------------------------ budget


def test_the_budget_is_the_canonical_utf8_size_of_the_whole_list() -> None:
    assert CANVAS_MODEL_PATCHES_BUDGET_BYTES == 5000
    accepted = _V2["budget"]["accepted"]
    refused = _V2["budget"]["refused"]

    for case, limit_ok in ((accepted, True), (refused, False)):
        rows = _expanded_rows(case["model_patches"])
        size = len(canonical_bytes(rows))
        assert size == case["bytes"]
        assert (size <= CANVAS_MODEL_PATCHES_BUDGET_BYTES) is limit_ok
        # No single name is the cause: every name fits the 4,096-unit bound.
        assert all(_utf16_units(row["lora_name"]) <= 4096 for row in rows)


def test_a_list_of_exactly_the_budget_is_accepted_and_one_byte_more_is_refused() -> None:
    accepted = _V2["budget"]["accepted"]
    refused = _V2["budget"]["refused"]
    wire_ok = {
        "schema": CANVAS_PARAMETERS_V2_SCHEMA,
        "model_patches": _expanded_rows(accepted["model_patches"]),
        "scheduler_patches": accepted["scheduler_patches"],
    }
    wire_bad = {**wire_ok, "model_patches": _expanded_rows(refused["model_patches"])}

    record = CanvasParametersV1.from_wire(wire_ok)
    assert record.to_wire() == wire_ok
    assert len(canonical_bytes(model_patches_to_wire(record.model_patches))) == 5000
    with pytest.raises(ManagedSequenceError, match="canvas_parameters"):
        CanvasParametersV1.from_wire(wire_bad)
    with pytest.raises(CanvasModelPatchError):
        check_model_patches(model_patches_from_wire(wire_bad["model_patches"]), 0)


def test_a_single_longest_name_is_accepted_alone() -> None:
    longest = next(case for case in _NAMES["accepted"] if "longest" in case["label"])
    record = CanvasParametersV1(
        model_patches=(LoraPatchV1(lora_name=_expand(longest["name"]), strength_model=1.0),)
    )

    assert len(canonical_bytes(model_patches_to_wire(record.model_patches))) > 4096
    assert CanvasParametersV1.from_wire(record.to_wire()) == record


def test_the_longest_astral_name_is_refused_by_the_budget_not_the_name_rule() -> None:
    # 2,048 four-byte characters are a valid name, but the list's bytes are over the budget.
    astral = next(case for case in _NAMES["accepted"] if "astral" in case["label"])
    name = _expand(astral["name"])

    assert is_carriable_patch_name(name)
    with pytest.raises(ManagedSequenceError, match="canvas_parameters"):
        CanvasParametersV1(model_patches=(LoraPatchV1(lora_name=name, strength_model=1.0),))


# ------------------------------------------------------------- the authorization and its echo


def test_authorize_takes_a_v2_member_and_the_fingerprint_follows_the_patches() -> None:
    wire = _V2["records"]["lora_then_shift_with_values"]
    record = CanvasParametersV1.from_wire(wire)

    chosen = _authorize_action({**_standard_body(), MEMBER: wire}, "authorize.patched").request  # type: ignore[attr-defined]

    assert chosen.canvas_parameters == record
    assert chosen.to_wire()[MEMBER] == wire


# A raw JSON number never reaches the record: the action body's own shape check refuses every float
# first, as it does for any other member. The record's refusal of it is covered above.
_REFUSED_BY_THE_BODY_SHAPE = frozenset({"a strength that is a raw number"})


@pytest.mark.parametrize(
    "case",
    [case for case in _V2["refused_records"] if case["label"] not in _REFUSED_BY_THE_BODY_SHAPE],
    ids=lambda case: case["label"],
)
def test_authorize_refuses_a_malformed_v2_member_with_the_closed_code(
    case: dict[str, Any],
) -> None:
    with pytest.raises(ManagedSequenceServiceError) as raised:
        _authorize_action({**_standard_body(), MEMBER: case["wire"]}, "authorize.bad")

    assert (raised.value.code, raised.value.status) == ("canvas_parameters", 422)


def test_authorize_refuses_a_raw_number_in_a_row_at_the_body_shape() -> None:
    case = next(
        case for case in _V2["refused_records"] if case["label"] in _REFUSED_BY_THE_BODY_SHAPE
    )

    with pytest.raises(ValueError, match="managed sequence scalar"):
        _authorize_action({**_standard_body(), MEMBER: case["wire"]}, "authorize.raw")


def test_a_patch_changes_the_authorization_fingerprint_and_no_patch_does_not() -> None:
    plain = _authorization("sequence.1")
    base = CanvasParametersV1(sampler_name="euler")
    patched = replace(
        base,
        model_patches=(LoraPatchV1(lora_name="style.safetensors", strength_model=1.0),),
    )
    other = replace(
        patched,
        model_patches=(LoraPatchV1(lora_name="style.safetensors", strength_model=1.5),),
    )
    moved = replace(patched, scheduler_patches=1)

    fingerprints = {
        replace(plain, canvas_parameters=record).fingerprint
        for record in (base, patched, other, moved)
    }

    assert len(fingerprints) == 4
    assert replace(plain, canvas_parameters=base).to_wire() == {
        **plain.to_wire(),
        MEMBER: base.to_wire(),
    }


def test_a_child_reads_the_patches_its_parent_was_authorized_with(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    record = CanvasParametersV1.from_wire(_V2["records"]["four_host_shaped_names"])
    request = service_fixture._authorize_request
    authorization = service_fixture._authorization
    monkeypatch.setattr(
        prepared_fixture,
        "_authorize_request",
        lambda: replace(request(), canvas_parameters=record),
    )
    monkeypatch.setattr(
        prepared_fixture,
        "_authorization",
        lambda *args, **kwargs: replace(authorization(*args, **kwargs), canvas_parameters=record),
    )

    assert _prepared_wire()[MEMBER] == _V2["records"]["four_host_shaped_names"]
