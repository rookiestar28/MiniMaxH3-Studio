"""The qualified host records: each is one coherent host identity, and none is ever mixed.

The continuity seam is qualified against closed records.  A record holds the MiniMax node source,
the two video sources and the decoder of one host.  These tests pin that every record qualifies,
that no value of one record is accepted beside another record's values, that unknown sources keep
their refusal reasons, and that the original 0.32.0 record is unchanged.  The compatibility matrix
carries one profile row per record without turning a ComfyUI version into a gate.
"""

from __future__ import annotations

import hashlib
import json
from dataclasses import fields, replace
from pathlib import Path
from types import SimpleNamespace

import pytest

from comfyui_h3_context.adapters import comfyui_continuity as continuity_adapter
from comfyui_h3_context.core import (
    QUALIFIED_COMFYUI_HOST_REVISION,
    QUALIFIED_COMFYUI_HOST_VERSION,
    QUALIFIED_DECODER_NAME,
    QUALIFIED_DECODER_VERSION,
    QUALIFIED_HOST_RECORDS,
    QUALIFIED_MINIMAX_H3_NODE_SOURCE_SHA256,
    QUALIFIED_VIDEO_NODE_SOURCE_SHA256,
    QUALIFIED_VIDEO_TYPES_SOURCE_SHA256,
    ArchitectureFamily,
    CompatibilityObservation,
    CompatibilityStatus,
    CompatibilityVersion,
    ContinuityAdmissionError,
    ContinuityBindingError,
    ContinuityCapability,
    PlatformFamily,
    QualifiedHostRecord,
    assess_compatibility,
    default_compatibility_matrix,
    qualified_host_record_for,
)

ROOT = Path(__file__).resolve().parents[1]
# The five values a host is qualified by, in the order ``qualified_host_record_for`` takes them.
IDENTITY_FIELDS = (
    "minimax_h3_node_source_sha256",
    "video_node_source_sha256",
    "video_types_source_sha256",
    "decoder_name",
    "decoder_version",
)
# The four of them that ``ContinuityCapability`` carries; the MiniMax node source is checked by the
# adapter, which has no capability.
CAPABILITY_FIELDS = (
    "video_node_source_sha256",
    "video_types_source_sha256",
    "decoder_name",
    "decoder_version",
)
# The decoder library carries the same name in every record, so a record has no other record's
# decoder name to be paired with; an unknown name is covered by the unknown-value test instead.
SWAPPABLE_FIELDS = tuple(name for name in IDENTITY_FIELDS if name != "decoder_name")
UNKNOWN_SHA256 = "ab" * 32


def _observed(record: QualifiedHostRecord) -> dict[str, str]:
    return {name: getattr(record, name) for name in IDENTITY_FIELDS}


def _capability(record: QualifiedHostRecord, **override: str) -> ContinuityCapability:
    values = {
        "host_version": record.host_version,
        "host_revision": record.host_revision,
        **{name: getattr(record, name) for name in CAPABILITY_FIELDS},
        **override,
    }
    return ContinuityCapability(**values)


def _swapped_value(record_index: int, field: str) -> str:
    """The value of ``field`` in the OTHER record, so the swap pairs two real hosts' values."""

    other = QUALIFIED_HOST_RECORDS[1 - record_index]
    return str(getattr(other, field))


RECORD_IDS = [record.host_version for record in QUALIFIED_HOST_RECORDS]


def test_records_are_closed_and_the_original_record_is_unchanged() -> None:
    assert [record.host_version for record in QUALIFIED_HOST_RECORDS] == ["0.32.0", "0.46.0"]
    original = QUALIFIED_HOST_RECORDS[0]
    # The original record is the one the single constants always described.
    assert original == QualifiedHostRecord(
        host_version=QUALIFIED_COMFYUI_HOST_VERSION,
        host_revision=QUALIFIED_COMFYUI_HOST_REVISION,
        minimax_h3_node_source_sha256=QUALIFIED_MINIMAX_H3_NODE_SOURCE_SHA256,
        video_node_source_sha256=QUALIFIED_VIDEO_NODE_SOURCE_SHA256,
        video_types_source_sha256=QUALIFIED_VIDEO_TYPES_SOURCE_SHA256,
        decoder_name=QUALIFIED_DECODER_NAME,
        decoder_version=QUALIFIED_DECODER_VERSION,
    )
    # The literals themselves are pinned, so a careless edit of a constant cannot move the record.
    assert original.host_revision == (
        # pragma: allowlist nextline secret
        "b323a345bbbfb2f3a95b5b73b68eb7919a26515e"
    )
    assert original.minimax_h3_node_source_sha256 == (
        # pragma: allowlist nextline secret
        "f767df4074b908efb345f5a87c2fd263ba82c12e65bcca932846207cc213e064"
    )
    assert original.video_node_source_sha256 == (
        # pragma: allowlist nextline secret
        "727653159de9a6e9d5b37b1101d3ece5df7dce8fc6a5a3a1f27e260afcfa6c14"
    )
    assert original.video_types_source_sha256 == (
        # pragma: allowlist nextline secret
        "f838d6d3e113c5f885e44fd056c32caa7d9549736663fe669f2b96c39422386b"
    )
    assert (original.decoder_name, original.decoder_version) == ("pyav", "16.1.0")


def test_no_two_records_share_a_source_or_a_host() -> None:
    for name in (
        "host_version",
        "host_revision",
        "minimax_h3_node_source_sha256",
        "video_node_source_sha256",
        "video_types_source_sha256",
    ):
        values = [getattr(record, name) for record in QUALIFIED_HOST_RECORDS]
        assert len(set(values)) == len(values), name
    # The decoder name is the one identity value the records share; the swap test relies on it.
    assert {record.decoder_name for record in QUALIFIED_HOST_RECORDS} == {"pyav"}
    assert set(SWAPPABLE_FIELDS) == set(IDENTITY_FIELDS) - {"decoder_name"}


def test_a_record_rejects_a_malformed_value() -> None:
    record = QUALIFIED_HOST_RECORDS[1]
    for name, bad in (
        ("host_revision", "not-a-revision"),
        ("minimax_h3_node_source_sha256", "abc"),
        ("video_node_source_sha256", "G" * 64),
        ("video_types_source_sha256", ""),
        ("decoder_name", "py av"),
        ("decoder_version", "18.1 .0"),
        ("host_version", ""),
    ):
        with pytest.raises(Exception, match=r"sha1|sha256|bounded_identifier|version"):
            replace(record, **{name: bad})


@pytest.mark.parametrize("index", range(len(QUALIFIED_HOST_RECORDS)), ids=RECORD_IDS)
def test_each_record_qualifies(index: int) -> None:
    record = QUALIFIED_HOST_RECORDS[index]
    assert qualified_host_record_for(**_observed(record)) is record
    _capability(record).assert_qualified()
    assert (
        record.minimax_h3_node_source_sha256 in continuity_adapter._qualified_node_source_hashes()
    )


@pytest.mark.parametrize("index", range(len(QUALIFIED_HOST_RECORDS)), ids=RECORD_IDS)
@pytest.mark.parametrize("field", SWAPPABLE_FIELDS)
def test_one_value_from_another_record_is_refused(index: int, field: str) -> None:
    record = QUALIFIED_HOST_RECORDS[index]
    swapped = _swapped_value(index, field)
    assert swapped != getattr(record, field), "the field must differ between the records"
    observed = {**_observed(record), field: swapped}
    # Every other value belongs to this record, so only per-record membership can refuse it.
    assert qualified_host_record_for(**observed) is None
    if field in CAPABILITY_FIELDS:
        with pytest.raises(ContinuityAdmissionError, match="capability_drift"):
            _capability(record, **{field: swapped}).assert_qualified()


@pytest.mark.parametrize("field", IDENTITY_FIELDS)
def test_an_unknown_value_is_refused(field: str) -> None:
    record = QUALIFIED_HOST_RECORDS[-1]
    unknown = "9.99.9" if field == "decoder_version" else UNKNOWN_SHA256
    if field == "decoder_name":
        unknown = "otherav"
    assert qualified_host_record_for(**{**_observed(record), field: unknown}) is None
    if field in CAPABILITY_FIELDS:
        with pytest.raises(ContinuityAdmissionError, match="capability_drift"):
            _capability(record, **{field: unknown}).assert_qualified()


def test_host_version_and_revision_are_recorded_but_never_compared() -> None:
    # A ComfyUI version is not a gate: a host that matches a record by its sources and decoder is
    # qualified whatever version string or revision it reports.
    for record in QUALIFIED_HOST_RECORDS:
        _capability(record, host_version="9.9.9", host_revision="0" * 40).assert_qualified()


def test_the_node_source_check_accepts_exactly_the_records_node_sources(tmp_path: Path) -> None:
    accepted = continuity_adapter._qualified_node_source_hashes()
    assert accepted == {record.minimax_h3_node_source_sha256 for record in QUALIFIED_HOST_RECORDS}
    unknown = tmp_path / "nodes_minimax_h3.py"
    unknown.write_bytes(b"a source that no host record names")
    assert hashlib.sha256(unknown.read_bytes()).hexdigest() not in accepted
    with pytest.raises(ContinuityBindingError, match="host_successor_source_drift"):
        continuity_adapter._assert_qualified_host_node_source(
            SimpleNamespace(__file__=str(unknown))
        )
    with pytest.raises(ContinuityBindingError, match="host_successor_source_unavailable"):
        continuity_adapter._assert_qualified_host_node_source(
            SimpleNamespace(__file__=str(tmp_path / "missing.py"))
        )
    with pytest.raises(ContinuityBindingError, match="host_successor_source_unavailable"):
        continuity_adapter._assert_qualified_host_node_source(SimpleNamespace(__file__=None))


@pytest.mark.parametrize("index", range(len(QUALIFIED_HOST_RECORDS)), ids=RECORD_IDS)
def test_a_source_with_a_records_hash_passes_the_node_source_check(
    index: int, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    source = tmp_path / "nodes_minimax_h3.py"
    source.write_bytes(b"a source standing in for this record's node source")
    observed = hashlib.sha256(source.read_bytes()).hexdigest()
    stand_in = replace(QUALIFIED_HOST_RECORDS[index], minimax_h3_node_source_sha256=observed)
    # The records are replaced, so the adapter's own constant (record 0's) cannot be what admits it.
    monkeypatch.setattr(
        continuity_adapter, "QUALIFIED_MINIMAX_H3_NODE_SOURCE_SHA256", UNKNOWN_SHA256
    )
    monkeypatch.setattr(continuity_adapter, "QUALIFIED_HOST_RECORDS", (stand_in,))
    continuity_adapter._assert_qualified_host_node_source(SimpleNamespace(__file__=str(source)))
    monkeypatch.setattr(continuity_adapter, "QUALIFIED_HOST_RECORDS", ())
    with pytest.raises(ContinuityBindingError, match="host_successor_source_drift"):
        continuity_adapter._assert_qualified_host_node_source(SimpleNamespace(__file__=str(source)))


# ---------------------------------------------------------------------------------------------
# The compatibility matrix: one profile row per record, never a version gate.
# ---------------------------------------------------------------------------------------------


def _observation(record: QualifiedHostRecord, **override: object) -> CompatibilityObservation:
    dependencies = {
        "0.32.0": (("comfy-aimdo", (0, 4, 11)), ("comfy-kitchen", (0, 2, 26))),
        "0.46.0": (("comfy-aimdo", (0, 6, 0)), ("comfy-kitchen", (0, 2, 42))),
    }[record.host_version]
    values: dict[str, object] = {
        "profile_id": f"comfyui-reference-{record.host_version}",
        "platform": PlatformFamily.WINDOWS,
        "architecture": ArchitectureFamily.X86_64,
        "python_version": CompatibilityVersion(3, 13, 9),
        "host_version": CompatibilityVersion.from_wire(record.host_version),
        "host_revision": record.host_revision,
        "dependencies": (
            *((name, CompatibilityVersion(*parts)) for name, parts in dependencies),
            ("torch", CompatibilityVersion(2, 9, 1)),
            ("transformers", CompatibilityVersion(4, 57, 6)),
        ),
        "native_node_ids": ("MiniMaxH3ImageToVideo", "MiniMaxH3ReferenceToVideo"),
        "optional_imports": (),
        "foreign_registration_collisions": (),
    }
    values.update(override)
    return CompatibilityObservation(**values)  # type: ignore[arg-type]


@pytest.mark.parametrize("index", range(len(QUALIFIED_HOST_RECORDS)), ids=RECORD_IDS)
def test_the_matrix_carries_a_profile_for_each_record(index: int) -> None:
    record = QUALIFIED_HOST_RECORDS[index]
    matrix = default_compatibility_matrix()
    profile = matrix.profile(f"comfyui-reference-{record.host_version}")
    assert profile is not None
    # The profile and the continuity record describe the same host.
    assert profile.host_version == CompatibilityVersion.from_wire(record.host_version)
    assert profile.host_revision == record.host_revision
    assessment = assess_compatibility(matrix, _observation(record))
    assert assessment.status is CompatibilityStatus.SUPPORTED
    assert assessment.diagnostics == ()


def test_the_current_profile_pins_what_the_served_host_requires() -> None:
    profile = default_compatibility_matrix().profile("comfyui-reference-0.46.0")
    assert profile is not None
    exact = {
        constraint.name: str(constraint.exact)
        for constraint in profile.dependencies
        if constraint.exact is not None
    }
    assert exact == {"comfy-aimdo": "0.6.0", "comfy-kitchen": "0.2.42"}
    assert profile.required_native_node_ids == (
        "MiniMaxH3ImageToVideo",
        "MiniMaxH3ReferenceToVideo",
    )


@pytest.mark.parametrize("index", range(len(QUALIFIED_HOST_RECORDS)), ids=RECORD_IDS)
def test_a_different_host_version_is_not_refused_by_a_profile(index: int) -> None:
    # Standing rule: a version never gates.  A host that reports another version and revision but
    # has the capabilities the profile names is assessed on those capabilities only.
    record = QUALIFIED_HOST_RECORDS[index]
    observation = _observation(
        record, host_version=CompatibilityVersion(0, 99, 0), host_revision="0" * 40
    )
    assessment = assess_compatibility(default_compatibility_matrix(), observation)
    assert assessment.status is CompatibilityStatus.SUPPORTED
    assert assessment.diagnostics == ()


def test_both_matrix_copies_list_the_same_profiles_as_the_python_matrix() -> None:
    wire = default_compatibility_matrix().to_wire()
    for relative in (
        "compatibility/compatibility_matrix_v1.json",
        "governance/contracts/compatibility_matrix_v1.json",
    ):
        published = json.loads((ROOT / relative).read_text(encoding="utf-8"))
        ids = [profile["profile_id"] for profile in published["profiles"]]
        assert ids[-2:] == ["comfyui-reference-0.32.0", "comfyui-reference-0.46.0"], relative
        assert published == wire, relative


def test_every_identity_field_of_a_record_is_exercised() -> None:
    # A new field on the record must be added to the swap tests above, or this fails.
    assert {field.name for field in fields(QualifiedHostRecord)} == {
        "host_version",
        "host_revision",
        *IDENTITY_FIELDS,
    }
