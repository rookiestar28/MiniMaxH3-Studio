"""Complete pinned subjects are selected whole; synthetic envelopes grant no native evidence."""

from __future__ import annotations

import copy
import hashlib
import json
from pathlib import Path
from typing import Any

import pytest
from host_class_fixture import answering_host_class

from comfyui_h3_context.adapters import authoring_renderer_qualification as qualification
from comfyui_h3_context.adapters.authoring_render_service import RenderServiceError
from comfyui_h3_context.core.canonical import canonical_fingerprint
from comfyui_h3_context.core.media_host_class import HostClass
from comfyui_h3_context.core.render_planner import (
    RENDER_PRIMITIVE_IDS,
    required_unqualified_renderer_profile,
)

ROOT = Path(__file__).resolve().parents[1]
_SCHEMA = "h3.authoring.native_renderer_qualification.v3"
_EARLIER_SCHEMA = "h3.authoring.native_renderer_qualification.v2"
_PACKAGED_CONTRACT = ROOT / "comfyui_h3_context/contracts/authoring_renderer_qualification_v3.json"
_HOSTS = tuple(qualification._PROFILE_PATHS)


def _host_id(host: HostClass) -> str:
    return host.value


@pytest.mark.parametrize("host", _HOSTS, ids=_host_id)
def test_packaged_public_subject_matches_current_public_redaction(host: HostClass) -> None:
    from scripts.public_redaction import redact_blobs

    envelope = (
        json.loads(qualification._EVIDENCE.read_bytes())
        if qualification._EVIDENCE.is_file()
        else {"profiles": {}}
    )
    subjects = envelope["profiles"].get(host.value, {}).get("subjects", {})
    assert "public" in subjects, f"public subject not issued for {host.value}"
    paths = {
        "comfyui_h3_context/" + relative: relative
        for relative in qualification._PROFILE_PATHS[host]
    }
    public = redact_blobs({path: (ROOT / path).read_bytes() for path in paths})
    expected = {
        relative.replace("/", "_").replace(".", "_"): "sha256:"
        + hashlib.sha256(public[path].replace(b"\r\n", b"\n")).hexdigest()
        for path, relative in paths.items()
    }
    # CRITICAL: Source admission can stay valid while the redacted renderer is unavailable;
    # check the whole Public subject before shipping, including comment-only byte changes.
    # Each profile is read by its own files: a Linux host runs four more than a Windows one.
    assert subjects["public"]["implementation"] == expected


def _source_report() -> dict[str, Any]:
    """The shape of a complete report, taken from the packaged contract. Not evidence.

    Current admission needs the current primitive/raster set. Retained v1 stays a legacy fixture.
    """
    packaged = json.loads(_PACKAGED_CONTRACT.read_bytes())["profiles"]
    source = packaged[HostClass.WINDOWS_X86_64.value]["subjects"]["source"]
    from comfyui_h3_context.adapters.authoring_fonts import load_packaged_font_manifest

    # CRITICAL: Admission checks the real shipped font package. A historical binding breaks
    # positives and lets negative cases pass regardless of their intended mutation.
    source["font_package"] = load_packaged_font_manifest().package_fingerprint
    return dict(source)


def _envelope(host: HostClass) -> dict[str, Any]:
    source = _source_report()
    source["implementation"] = qualification.profile_implementation_fingerprints(host)
    public = copy.deepcopy(source)
    public["implementation"][next(iter(public["implementation"]))] = canonical_fingerprint(
        {"unit-only-public-input": 1}
    )
    return {
        "schema": _SCHEMA,
        "profiles": {host.value: {"subjects": {"source": source, "public": public}}},
    }


def _install(document: dict[str, Any], path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    path.write_text(
        json.dumps(document, sort_keys=True, separators=(",", ":")) + "\n", encoding="utf-8"
    )
    monkeypatch.setattr(qualification, "_EVIDENCE", path)
    monkeypatch.setattr(qualification, "_ACCEPTED_EVIDENCE", canonical_fingerprint(document))


def _running_tree(implementation: dict[str, str], monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(
        qualification, "profile_implementation_fingerprints", lambda _: implementation
    )


def test_complete_report_requires_all_wipe_raster_observations() -> None:
    # A unit-only shape extends the retained49-row legacy fixture; it is never installed.
    report = json.loads(
        (
            ROOT / "comfyui_h3_context/contracts/authoring_renderer_qualification_v1.json"
        ).read_bytes()
    )
    report["primitives"] = {
        kind: canonical_fingerprint({"unit-only-primitive": kind}) for kind in RENDER_PRIMITIVE_IDS
    }
    report["profile"] = required_unqualified_renderer_profile().profile_fingerprint
    from comfyui_h3_context.adapters.authoring_fonts import load_packaged_font_manifest

    # CRITICAL: Admission checks the real shipped font package. A historical binding breaks
    # positives and lets negative cases pass regardless of their intended mutation.
    report["font_package"] = load_packaged_font_manifest().package_fingerprint
    for direction in ("left", "right", "top", "bottom"):
        for rotated in (False, True):
            report["raster_rows"][f"unit-wipe-{direction}-{int(rotated)}"] = {
                "artifact": canonical_fingerprint({"unit-only-artifact": direction}),
                "observation": canonical_fingerprint({"unit-only-rotation": rotated}),
            }
    identity = qualification._report_identity(report, report["implementation"])
    assert identity.qualification_fingerprint == canonical_fingerprint(report)
    row = report["raster_rows"].pop("unit-wipe-left-0")
    with pytest.raises(ValueError):
        qualification._report_identity(report, report["implementation"])
    report["raster_rows"].update({"unit-wipe-left-0": row, "unit-extra": row})
    with pytest.raises(ValueError):
        qualification._report_identity(report, report["implementation"])


@pytest.mark.parametrize("host", _HOSTS, ids=_host_id)
@pytest.mark.parametrize("subject", ["source", "public"])
def test_complete_subject_identity_is_report_fingerprint_not_envelope_pin(
    subject: str, host: HostClass, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    envelope = _envelope(host)
    _install(envelope, tmp_path / "unit-envelope.json", monkeypatch)
    subjects = envelope["profiles"][host.value]["subjects"]
    report = subjects[subject]
    _running_tree(report["implementation"], monkeypatch)
    with answering_host_class(host):
        identity = qualification.load_renderer_qualification()
    assert identity.qualification_fingerprint == canonical_fingerprint(report)
    assert identity.qualification_fingerprint != qualification._ACCEPTED_EVIDENCE
    assert identity.renderer_fingerprint == report["renderer"]
    assert identity.probe_fingerprint == report["probe"]
    other = "public" if subject == "source" else "source"
    assert identity.qualification_fingerprint != canonical_fingerprint(subjects[other])


@pytest.mark.parametrize("host", _HOSTS, ids=_host_id)
@pytest.mark.parametrize(
    "change",
    [
        "unknown_subject",
        "extra_envelope_field",
        "empty",
        "duplicate_subject",
        "missing_observations",
        "extra_report_field",
        "partial_map",
        "mixed_map",
        "other_limits",
        "other_fonts",
        "unknown_source",
    ],
)
def test_invalid_complete_subject_admission_is_closed(
    change: str, host: HostClass, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    envelope = _envelope(host)
    profile = envelope["profiles"][host.value]
    subjects = profile["subjects"]
    actual = copy.deepcopy(subjects["source"]["implementation"])
    if change == "unknown_subject":
        subjects["foreign"] = subjects["public"]
    elif change == "extra_envelope_field":
        envelope["note"] = "unit-only"
    elif change == "empty":
        profile["subjects"] = {}
    elif change == "duplicate_subject":
        subjects["public"] = copy.deepcopy(subjects["source"])
    elif change == "missing_observations":
        subjects["public"].pop("title_rendering")
    elif change == "extra_report_field":
        subjects["public"]["note"] = "unit-only"
    elif change == "partial_map":
        subjects["public"]["implementation"].pop(next(iter(actual)))
    elif change == "mixed_map":
        for index, key in enumerate(actual):
            subjects["source" if index % 2 else "public"]["implementation"][key] = (
                canonical_fingerprint({"unit-drift": index})
            )
    elif change == "other_limits":
        subjects["public"]["limits"]["max_output_bytes"] += 1
    elif change == "other_fonts":
        subjects["public"]["font_package"] = canonical_fingerprint({"unit-font-drift": 1})
    elif change == "unknown_source":
        actual[next(iter(actual))] = canonical_fingerprint({"unit-unknown": 1})
    _install(envelope, tmp_path / "unit-envelope.json", monkeypatch)
    _running_tree(actual, monkeypatch)
    with answering_host_class(host):
        with pytest.raises(RenderServiceError, match="runtime_unavailable"):
            qualification.load_renderer_qualification()


def test_duplicate_json_key_cannot_hide_in_reviewed_canonical_pin(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    envelope = _envelope(HostClass.WINDOWS_X86_64)
    path = tmp_path / "duplicate-key.json"
    _install(envelope, path, monkeypatch)
    with answering_host_class(HostClass.WINDOWS_X86_64):
        # The same document without the repeated key loads, so only the repeat refuses it.
        qualification.load_renderer_qualification()
        body = path.read_text(encoding="utf-8")
        path.write_text('{"schema":"' + _SCHEMA + '",' + body[1:], encoding="utf-8")
        with pytest.raises(RenderServiceError, match="runtime_unavailable"):
            qualification.load_renderer_qualification()


def test_an_earlier_schema_contract_is_not_read(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The earlier schema names no host class, so no host may be admitted by it."""
    source = _source_report()
    source["implementation"] = qualification.renderer_implementation_fingerprints()
    _install(
        {"schema": _EARLIER_SCHEMA, "subjects": {"source": source}},
        tmp_path / "earlier.json",
        monkeypatch,
    )
    with answering_host_class(HostClass.WINDOWS_X86_64):
        with pytest.raises(RenderServiceError, match="runtime_unavailable"):
            qualification.load_renderer_qualification()


def test_a_missing_contract_has_no_fallback(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """An earlier contract beside the missing one must not stand in."""
    source = _source_report()
    source["implementation"] = qualification.renderer_implementation_fingerprints()
    document = {"schema": _EARLIER_SCHEMA, "subjects": {"source": source}}
    _install(document, tmp_path / "authoring_renderer_qualification_v2.json", monkeypatch)
    monkeypatch.setattr(qualification, "_EVIDENCE", tmp_path / "missing-version-3.json")
    with pytest.raises(RenderServiceError, match="runtime_unavailable"):
        qualification.load_renderer_qualification()


def test_source_receipt_currentness_cannot_be_relabelled_as_public_subject() -> None:
    from test_m25_authoring_render_jobs import _plan
    from test_m25_authoring_render_receipts import _facts

    from comfyui_h3_context.core.authoring_render_jobs import request_for_render_plan
    from comfyui_h3_context.core.authoring_render_receipts import (
        RenderReceiptError,
        make_render_receipt,
        verify_render_receipt,
    )

    subjects = _envelope(HostClass.WINDOWS_X86_64)["profiles"][HostClass.WINDOWS_X86_64.value]
    source = subjects["subjects"]["source"]
    public = subjects["subjects"]["public"]
    plan = _plan()
    arguments: dict[str, Any] = dict(
        request=request_for_render_plan(
            plan, idempotency_key="request-00000001", timeout_ms=30_000
        ),
        plan=plan,
        observed=_facts(plan),
        renderer_artifact_fingerprint=source["renderer"],
        probe_artifact_fingerprint=source["probe"],
        publication_currentness=plan.source_currentness_claim,
    )
    receipt = make_render_receipt(
        **arguments, qualification_fingerprint=canonical_fingerprint(source)
    )
    verify_render_receipt(
        receipt, **arguments, qualification_fingerprint=canonical_fingerprint(source)
    )
    with pytest.raises(RenderReceiptError, match="receipt_mismatch"):
        verify_render_receipt(
            receipt, **arguments, qualification_fingerprint=canonical_fingerprint(public)
        )
