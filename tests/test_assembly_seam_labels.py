"""Seam labels follow each boundary's policy.

A continuous join (``continuation_v1``) is labelled smooth when its jump ratio S1 is below the
limit; its luma step S2 is measured and recorded but takes no part in the label. A cut keeps both
limits, and every report whose boundaries are all cuts keeps the exact bytes it had before the rule
was split (the golden fixture).
"""

from __future__ import annotations

import base64
import copy
import hashlib
import json
import secrets
from dataclasses import replace
from pathlib import Path
from typing import Any, cast

import pytest
from host_class_fixture import answering_host_class
from test_media_pin_identity_change import (
    _PREVIOUS_BUILD,
    _PREVIOUS_FFMPEG_SHA256,
    _PREVIOUS_FFPROBE_SHA256,
)
from test_production_import import (
    _JOINED_PARTS,
    _JOINED_SHOTS,
    _assembly_execute,
    _assembly_measure,
    _assembly_runtime,
    _assembly_subject,
    _assembly_successful_low_level_executor,
    _AssemblyClock,
    _AssemblyOriginalSource,
    _seam,
)

from comfyui_h3_context.adapters.comfyui_production_workspace import _assembly_seam_lines
from comfyui_h3_context.adapters.m26_production_assembly import (
    SeamMeasurer,
    execute_m26_production_assembly,
)
from comfyui_h3_context.adapters.segment_artifact_store import PrivateSegmentArtifactStore
from comfyui_h3_context.core.canonical import canonical_bytes
from comfyui_h3_context.core.m26_assembly import (
    SEAM_SMOOTH_S1_MILLI_BELOW,
    SEAM_SMOOTH_S2_MICRO_AT_MOST,
    SEAM_UNMEASURED_REASONS,
    M26AssemblyError,
    ProductionSeamObservationV1,
    SeamMeasurementV1,
    build_production_seam_report,
    decode_production_seam_report,
    mint_m26_assembly_authorization,
)
from comfyui_h3_context.core.media_host_class import HostClass
from comfyui_h3_context.core.media_tool_pins import MEDIA_TOOL_PINS
from comfyui_h3_context.core.production_duration import SegmentationPolicyV1
from comfyui_h3_context.core.production_import import (
    ProductionContinuationBoundaryReceiptV1,
    ProductionCutBoundaryReceiptV1,
    derive_degraded_join_record,
    effective_boundary_receipts,
)
from comfyui_h3_context.core.sequence_continuation import JOIN_CONTINUATION_V1

GOLDEN = Path(__file__).parent / "fixtures" / "assembly_seam_report_cut_base.json"
CUT = "cut"


def _observation(
    policy: str, measurement: SeamMeasurementV1 | None, reason: str | None = None
) -> ProductionSeamObservationV1:
    return ProductionSeamObservationV1(
        boundary_index=0,
        predecessor_segment_id="segment_one",
        successor_segment_id="segment_two",
        output_frame=360,
        measurement=measurement,
        unmeasured_reason=reason,
        boundary_policy=policy,
    )


# --- G1: the rule --------------------------------------------------------------------------------


@pytest.mark.parametrize(
    ("policy", "s1_milli", "s2_micro", "label"),
    [
        # A continuous join: S1 alone decides; the A4 r5 seam 1 value is smooth.
        (JOIN_CONTINUATION_V1, 3_999, 16_912, "smooth"),
        (JOIN_CONTINUATION_V1, 4_000, 0, "visible_change"),
        (JOIN_CONTINUATION_V1, 0, 1_000_000_000, "smooth"),
        # A cut keeps both limits.
        (CUT, 3_999, 15_000, "smooth"),
        (CUT, 3_999, 15_001, "visible_change"),
        (CUT, 4_000, 0, "visible_change"),
    ],
)
def test_the_label_follows_the_boundary_policy(
    policy: str, s1_milli: int, s2_micro: int, label: str
) -> None:
    seam = _observation(policy, _seam(s1_milli, s2_micro))
    assert seam.boundary_policy == policy
    assert seam.label == label


def test_the_limits_keep_their_values() -> None:
    assert (SEAM_SMOOTH_S1_MILLI_BELOW, SEAM_SMOOTH_S2_MICRO_AT_MOST) == (4_000, 15_000)


@pytest.mark.parametrize("policy", [JOIN_CONTINUATION_V1, CUT])
@pytest.mark.parametrize("reason", SEAM_UNMEASURED_REASONS)
def test_an_unmeasured_seam_has_no_label_whatever_its_policy(policy: str, reason: str) -> None:
    seam = _observation(policy, None, reason)
    assert seam.label == "unmeasured"
    assert seam.measurement is None


# --- G1b: the closed policy set ------------------------------------------------------------------


@pytest.mark.parametrize("policy", ["restart", "", "Cut", None])
def test_a_policy_outside_the_closed_set_is_refused(policy: object) -> None:
    with pytest.raises(M26AssemblyError, match="seam_boundary_policy"):
        _observation(cast(str, policy), _seam(1_000, 2_000))


# --- The cut-only golden: one fixed subject, its ids minted from a fixed sequence -----------------


def _fixed_tokens(monkeypatch: pytest.MonkeyPatch) -> None:
    """The workspace mints ids with secrets.token_urlsafe; the golden used this same sequence."""

    counter = [0]

    def token(nbytes: int | None = None) -> str:
        counter[0] += 1
        size = 32 if nbytes is None else nbytes
        seed = hashlib.sha256(f"seam-golden-{counter[0]}".encode()).digest() * (size // 32 + 1)
        return base64.urlsafe_b64encode(seed[:size]).rstrip(b"=").decode("ascii")

    monkeypatch.setattr(secrets, "token_urlsafe", token)


def _golden() -> dict[str, Any]:
    return cast(dict[str, Any], json.loads(GOLDEN.read_text(encoding="utf-8")))


def _measurement(value: object) -> SeamMeasurementV1 | str:
    if type(value) is str:
        return value
    return SeamMeasurementV1(**cast(dict[str, int], value))


def _cut_subject_execution(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> Any:
    _fixed_tokens(monkeypatch)
    # The golden was recorded with the windows-x86_64 pair, and an assembly plan rightly names
    # the pair of the host that runs it (core/media_tool_pins.py). The golden's subject is the
    # report's bytes, not the host, so one class is answered and every host proves the same
    # bytes. A golden per host, or a skip, would leave the other hosts proving nothing.
    # IMPORTANT: an assembly plan names the pair's build and digests, so the pin row is answered
    # too: the one the golden was recorded with. A re-pin must not regenerate the golden; that the
    # old bytes still hold under the old row is the proof that only the pin moved.
    row = MEDIA_TOOL_PINS[HostClass.WINDOWS_X86_64]
    recorded_with = replace(
        row,
        distribution="gyan.dev-full_build",
        profile_component=f"gyan-full-{_PREVIOUS_BUILD}",
        build_version=_PREVIOUS_BUILD,
        ffmpeg_sha256=_PREVIOUS_FFMPEG_SHA256,
        ffprobe_sha256=_PREVIOUS_FFPROBE_SHA256,
    )
    with monkeypatch.context() as recorded, answering_host_class(HostClass.WINDOWS_X86_64):
        recorded.setitem(MEDIA_TOOL_PINS, HostClass.WINDOWS_X86_64, recorded_with)
        _c, _p, _r, _w, authority, sequence, receipts = _assembly_subject(
            SegmentationPolicyV1.FIXED_15
        )
        store = PrivateSegmentArtifactStore(tmp_path / "artifacts", clock_ms=lambda: 2_000)
        runtime, _bridge = _assembly_runtime(tmp_path, store)
        return _assembly_execute(
            runtime=runtime,
            authority=authority,
            sequence=sequence,
            receipts=receipts,
            clock=_AssemblyClock(),
            seam_measurer=_assembly_measure(_seam(1_000, 2_000)),
        )


def test_the_golden_covers_the_cut_cases_and_every_unmeasured_reason() -> None:
    golden = _golden()
    measured = [item for report in golden["reports"] for item in report["measurements"]]
    assert {item for item in measured if type(item) is str} == set(SEAM_UNMEASURED_REASONS)
    pairs = {(item["s1_milli"], item["s2_micro"]) for item in measured if type(item) is dict}
    assert {(3_999, 15_000), (3_999, 15_001), (4_000, 0)} <= pairs
    for report in golden["reports"]:
        wire = json.loads(report["wire"])
        assert {seam["boundary_policy"] for seam in wire["seams"]} == {CUT}


# --- G2: cut seams are byte-identical ------------------------------------------------------------


def test_a_cut_only_report_keeps_its_bytes_and_fingerprint(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    golden = _golden()
    execution = _cut_subject_execution(monkeypatch, tmp_path)
    assert execution.outer_plan.fingerprint == golden["outer_plan_fingerprint"]
    assert (
        execution.reconstruction_receipt.fingerprint == golden["reconstruction_receipt_fingerprint"]
    )
    for entry in golden["reports"]:
        measurements = tuple(_measurement(item) for item in entry["measurements"])
        for policies in (None, (CUT,) * len(measurements)):
            report = build_production_seam_report(
                outer_plan=execution.outer_plan,
                reconstruction_receipt=execution.reconstruction_receipt,
                measurements=measurements,
                boundary_policies=policies,
            )
            assert report.to_wire_bytes().decode("utf-8") == entry["wire"]
            assert report.fingerprint == entry["report_fingerprint"]
            assert [item.label for item in report.seams] == entry["labels"]


@pytest.mark.parametrize(
    "policies",
    [(CUT, CUT), (CUT, CUT, CUT, CUT), (CUT, "restart", CUT), [CUT, CUT, CUT], "cut"],
)
def test_the_builder_refuses_policies_of_the_wrong_shape(
    policies: object, monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    execution = _cut_subject_execution(monkeypatch, tmp_path)
    with pytest.raises(M26AssemblyError, match="seam_report_type"):
        build_production_seam_report(
            outer_plan=execution.outer_plan,
            reconstruction_receipt=execution.reconstruction_receipt,
            measurements=(_seam(1_000, 2_000),) * 3,
            boundary_policies=cast(tuple[str, ...], policies),
        )


# --- G3: old records still read ------------------------------------------------------------------


def test_every_golden_report_decodes_to_the_same_bytes_and_labels() -> None:
    for entry in _golden()["reports"]:
        report = decode_production_seam_report(entry["wire"].encode("utf-8"))
        assert report.to_wire_bytes().decode("utf-8") == entry["wire"]
        assert report.fingerprint == entry["report_fingerprint"]
        assert [item.label for item in report.seams] == entry["labels"]
        assert {item.boundary_policy for item in report.seams} == {CUT}


# --- G4 and G5: the adapter places each boundary's policy, and S2 stays in the record -------------


def _joined_execution(tmp_path: Path, *, degrade: bool = False) -> tuple[Any, Any, tuple[Any, ...]]:
    """The joined subject: boundaries cut, continuous join, cut; each seam S1 3.999, S2 0.016912.

    With ``degrade`` the join ran as its cut: the workspace hands the assembly the effective
    receipts, which hold a cut receipt there, and the authorization binds the degraded-join record.
    """

    _c, _p, _r, _w, authority, sequence, receipts = _assembly_subject(
        SegmentationPolicyV1.FIXED_10, parts=_JOINED_PARTS, shots=_JOINED_SHOTS
    )
    boundaries = authority.cut_boundary_receipts
    joins: tuple[Any, ...] = ()
    if degrade:
        joined = boundaries[1]
        assert type(joined) is ProductionContinuationBoundaryReceiptV1
        joins = (
            derive_degraded_join_record(authority, joined.successor_segment_id, "tail_expired"),
        )
        boundaries = effective_boundary_receipts(authority, joins)
    store = PrivateSegmentArtifactStore(tmp_path / "artifacts", clock_ms=lambda: 2_000)
    runtime, _bridge = _assembly_runtime(tmp_path, store)
    authorization = mint_m26_assembly_authorization(
        authorization_id="m26auth.test.seam.labels",
        automatic_plan=authority,
        generation_sequence=sequence,
        artifact_receipts=receipts,
        cut_boundary_receipts=boundaries,
        capability=runtime.capability,
        issued_at_ms=1_900,
        expires_at_ms=60_000,
        degraded_joins=joins,
    )
    execution = execute_m26_production_assembly(
        runtime=runtime,
        transaction_id="m26tx.test.seam.labels",
        authorization=authorization,
        automatic_plan=authority,
        generation_sequence=sequence,
        artifact_receipts=receipts,
        cut_boundary_receipts=boundaries,
        clock_ms=_AssemblyClock(),
        low_level_executor=_assembly_successful_low_level_executor,
        source_factory=_AssemblyOriginalSource,
        seam_measurer=cast(SeamMeasurer, _assembly_measure(_seam(3_999, 16_912))),
    )
    return execution, authority, boundaries


def test_the_adapter_labels_a_continuous_join_by_s1_and_its_cuts_by_both_limits(
    tmp_path: Path,
) -> None:
    execution, _authority, boundaries = _joined_execution(tmp_path)
    report = execution.seam_report
    assert tuple(type(item) for item in boundaries) == (
        ProductionCutBoundaryReceiptV1,
        ProductionContinuationBoundaryReceiptV1,
        ProductionCutBoundaryReceiptV1,
    )
    assert tuple(item.boundary_policy for item in report.seams) == tuple(
        item.join_policy for item in boundaries
    )
    assert tuple(item.boundary_policy for item in report.seams) == (CUT, JOIN_CONTINUATION_V1, CUT)
    assert [item.label for item in report.seams] == ["visible_change", "smooth", "visible_change"]
    assert execution.assembly_receipt.seam_report_fingerprint == report.fingerprint
    assert decode_production_seam_report(report.to_wire_bytes()) == report


def test_a_degraded_join_is_a_cut_and_takes_the_cut_label(tmp_path: Path) -> None:
    """A join that ran as its cut (a degraded join) is labelled by the cut rule."""

    execution, _authority, boundaries = _joined_execution(tmp_path, degrade=True)
    report = execution.seam_report
    assert tuple(type(item) for item in boundaries) == (ProductionCutBoundaryReceiptV1,) * 3
    assert tuple(item.boundary_policy for item in report.seams) == (CUT,) * 3
    assert [item.label for item in report.seams] == ["visible_change"] * 3
    assert execution.assembly_receipt.seam_report_fingerprint == report.fingerprint


def test_s2_stays_in_the_record_and_the_projection_at_a_continuous_join(tmp_path: Path) -> None:
    execution, _authority, _boundaries = _joined_execution(tmp_path)
    report = execution.seam_report
    wire = report.to_wire()
    joined = cast(list[dict[str, Any]], wire["seams"])[1]
    assert joined["boundary_policy"] == JOIN_CONTINUATION_V1
    assert joined["measurement"]["s2_micro"] == 16_912
    decoded = decode_production_seam_report(report.to_wire_bytes())
    assert decoded.seams[1].measurement is not None
    assert decoded.seams[1].measurement.s2_micro == 16_912
    line = _assembly_seam_lines(report)[1]
    assert (line.label, line.s2_micro) == ("smooth", 16_912)


# --- G5b: tampering is still refused -------------------------------------------------------------


def test_a_tampered_policy_or_label_is_refused(tmp_path: Path) -> None:
    execution, _authority, _boundaries = _joined_execution(tmp_path)
    wire = execution.seam_report.to_wire()

    flipped = copy.deepcopy(wire)
    cast(list[dict[str, object]], flipped["seams"])[1]["label"] = "visible_change"
    with pytest.raises(M26AssemblyError, match="seam_report_label"):
        decode_production_seam_report(canonical_bytes(flipped))

    # A cut renamed a continuous join, its label kept, where the two rules disagree.
    renamed = copy.deepcopy(wire)
    cast(list[dict[str, object]], renamed["seams"])[0]["boundary_policy"] = JOIN_CONTINUATION_V1
    with pytest.raises(M26AssemblyError, match="seam_report_label"):
        decode_production_seam_report(canonical_bytes(renamed))

    # Policy and label changed together still break the fingerprint the receipt binds.
    consistent = copy.deepcopy(wire)
    seam = cast(list[dict[str, object]], consistent["seams"])[0]
    seam["boundary_policy"] = JOIN_CONTINUATION_V1
    seam["label"] = "smooth"
    with pytest.raises(M26AssemblyError, match="seam_report_fingerprint_mismatch"):
        decode_production_seam_report(canonical_bytes(consistent))
