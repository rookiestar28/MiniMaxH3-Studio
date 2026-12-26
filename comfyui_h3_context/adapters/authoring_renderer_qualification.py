"""Read only the package's exact reviewed native-render qualification evidence.

This module does not qualify a renderer by inspecting its executable. The pinned evidence is
issued after actual corpus execution and independent observations; no client-supplied certificate
or runtime-generated self-assertion can replace it. Missing or changed evidence stays unavailable.
"""

from __future__ import annotations

import hashlib
import json
import re
from dataclasses import asdict
from pathlib import Path
from typing import Any, Final

from ..core.authoring_render_jobs import RenderJobLimits
from ..core.canonical import canonical_fingerprint
from ..core.composition_contract import NLE_OPERATION_IDS
from ..core.media_host_class import HostClass, running_host_class
from ..core.render_planner import (
    RENDER_PRIMITIVE_IDS,
    RENDERER_QUALIFICATION_ROW_IDS,
    required_unqualified_renderer_profile,
)
from .authoring_fonts import AuthoringFontError, load_packaged_font_manifest
from .authoring_render_service import RenderExecutionIdentity, RenderServiceError

# Exact executed corpus evidence; item acceptance still requires the native gate and review.
# CRITICAL: reissue each changed Source/Public subject by executing its actual corpus;
# Source admission alone cannot qualify the redacted renderer's implementation bytes.
_ACCEPTED_EVIDENCE: Final[str | None] = (
    "sha256:e3749493f7c5448c1b02f8324f9c4d903b72b9dccb7e26e95cc2c06aab235f4e"
)
_PACKAGE = Path(__file__).resolve().parents[1]
_EVIDENCE = _PACKAGE / "contracts" / "authoring_renderer_qualification_v3.json"
_IMPLEMENTATION_PATHS: Final = (
    "core/canonical.py",
    "core/composition_contract.py",
    "core/timeline_authoring.py",
    # CRITICAL: V2 content extent becomes the real output duration here;
    # keep it in the native subject.
    "core/nle_authoring_contract.py",
    "core/safe_paths.py",
    "core/render_planner.py",
    "core/authoring_render_jobs.py",
    "core/authoring_render_receipts.py",
    # CRITICAL: each audio run's gain and fades enter the graph's FFmpeg program from here; a
    # change to this arithmetic must revoke the qualification as a change to the graph does.
    "core/clip_audio.py",
    "adapters/authoring_native_renderer.py",
    "adapters/authoring_render_executor.py",
    "adapters/authoring_render_graph.py",
    "adapters/authoring_render_process.py",
    "adapters/authoring_render_probe.py",
    "adapters/authoring_render_service.py",
    "adapters/authoring_render_store.py",
    "adapters/authoring_render_leases.py",
    "adapters/authoring_render_source.py",
    "adapters/authoring_source_binding.py",
    # CRITICAL: generated-source currentness and borrower lifetime affect actual render reads;
    # omitting this origin would keep qualification valid after its authority checks change.
    "adapters/authoring_generated_source.py",
    # CRITICAL: retained facts, currentness and borrower lifetime govern actual render reads;
    # leaving this authority unbound would admit changed sources under the old qualification.
    "adapters/retained_asset_use.py",
    "adapters/authoring_video_facts.py",
    "adapters/authoring_image_source.py",
    "adapters/authoring_fonts.py",
    "adapters/av_reconstruction_media.py",
    # The shared artifact store delegates directory creation through this platform boundary.
    "adapters/posix_storage_ops.py",
    "adapters/segment_artifact_store.py",
)
# The renderer code that runs only on Linux. It is bound by the Linux profile and by no other.
_LINUX_IMPLEMENTATION_PATHS: Final = (
    "adapters/posix_render_job.py",
    "adapters/posix_containment.py",
    "adapters/posix_exec_pin.py",
    "adapters/posix_job_supervisor.py",
)
# CRITICAL: a profile is the shared list plus its own operating system's files. So a shared edit
# revokes every profile, and a Linux-only edit leaves the Windows profile valid. A Linux branch
# written into a shared file breaks the second half.
_PROFILE_PATHS: Final = {
    HostClass.WINDOWS_X86_64: _IMPLEMENTATION_PATHS,
    # The same files as the x86-64 Windows class: ARM64 adds no renderer file, so only the
    # contract's key keeps one class off the other's subject. A class without an issued profile
    # stays refused; this row issues nothing.
    HostClass.WINDOWS_ARM64: _IMPLEMENTATION_PATHS,
    HostClass.LINUX_X86_64: (*_IMPLEMENTATION_PATHS, *_LINUX_IMPLEMENTATION_PATHS),
    # The same files as the x86-64 Linux class: a Linux-only edit revokes both. A class without an
    # issued profile in the contract stays refused; this row issues nothing.
    HostClass.LINUX_ARM64: (*_IMPLEMENTATION_PATHS, *_LINUX_IMPLEMENTATION_PATHS),
}
_PROFILE_SCHEMA: Final = "h3.authoring.native_renderer_qualification.v3"
# What the packaged contract may hold: four host classes with a `source` and a `public` subject
# each, so eight subjects of at most 65,536 bytes (the share the assembler enforces).
_CONTRACT_BYTES: Final = 524_288


def _fingerprints(paths: tuple[str, ...]) -> dict[str, str]:
    result: dict[str, str] = {}
    try:
        for relative in paths:
            with (_PACKAGE / relative).open("rb") as stream:
                body = stream.read(2 * 1024 * 1024 + 1)
            if len(body) > 2 * 1024 * 1024:
                raise RenderServiceError("runtime_unavailable")
            module_id = relative.replace("/", "_").replace(".", "_")
            result[module_id] = "sha256:" + hashlib.sha256(body.replace(b"\r\n", b"\n")).hexdigest()
    except OSError:
        raise RenderServiceError("runtime_unavailable") from None
    return result


def renderer_implementation_fingerprints() -> dict[str, str]:
    """Exact owned implementation subject, independent of checkout newline convention."""
    return _fingerprints(_IMPLEMENTATION_PATHS)


def profile_implementation_fingerprints(host: HostClass) -> dict[str, str]:
    """The subject one platform profile binds: the shared files and that platform's own."""
    paths = _PROFILE_PATHS.get(host)
    # A class without a row is refused in this module's closed way, not with a `KeyError` out of
    # the table that no caller handles.
    if paths is None:
        raise RenderServiceError("runtime_unavailable")
    return _fingerprints(paths)


_COMPLETE_REPORT_FIELDS: Final = frozenset(
    {
        "schema",
        "renderer",
        "probe",
        "profile",
        "font_package",
        "implementation",
        "limits",
        "commands",
        "primitives",
        "qualification_rows",
        "runtime",
        "runtime_boundary",
        "source_rows",
        "raster_rows",
        "native_service_rows",
        "title_rendering",
        "native_service_mode",
        "generated_source_rows",
        "tabbed_text_layout",
    }
)
_DIGEST = re.compile(r"sha256:[0-9a-f]{64}")


def _pairs(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
    result: dict[str, Any] = {}
    for key, value in pairs:
        if key in result:
            raise ValueError
        result[key] = value
    return result


def _report_identity(report: Any, implementation: dict[str, str]) -> RenderExecutionIdentity:
    if type(report) is not dict or set(report) != _COMPLETE_REPORT_FIELDS:
        raise ValueError
    maps = {
        "runtime": 2,
        "runtime_boundary": 4,
        "source_rows": 11,
        # Keep all49 prior cases plus four wipes at zero/quarter-turn rotation;
        # accepting the old count would omit the new primitive's spatial evidence.
        "raster_rows": 57,
        "title_rendering": 7,
    }
    if any(type(report[key]) is not dict or len(report[key]) != size for key, size in maps.items()):
        raise ValueError
    if (
        type(report["native_service_rows"]) is not list
        or len(report["native_service_rows"]) != 8
        or type(report["generated_source_rows"]) is not list
        or len(report["generated_source_rows"]) != 1
        or any(
            type(report[key]) is not str for key in ("native_service_mode", "tabbed_text_layout")
        )
        or type(report["implementation"]) is not dict
        or set(report["implementation"]) != set(implementation)
        or any(
            type(value) is not str or _DIGEST.fullmatch(value) is None
            for value in report["implementation"].values()
        )
        or any(
            type(report[key]) is not dict
            for key in ("commands", "primitives", "qualification_rows")
        )
    ):
        raise ValueError
    if (
        report["schema"] != "h3.authoring.native_renderer_qualification.v1"
        or report["limits"] != asdict(RenderJobLimits())
        or report["profile"] != required_unqualified_renderer_profile().profile_fingerprint
        or report["font_package"] != load_packaged_font_manifest().package_fingerprint
        or set(report["commands"]) != set(NLE_OPERATION_IDS)
        or set(report["primitives"]) != set(RENDER_PRIMITIVE_IDS)
        or set(report["qualification_rows"]) != set(RENDERER_QUALIFICATION_ROW_IDS)
    ):
        raise ValueError
    return RenderExecutionIdentity(
        renderer_fingerprint=report["renderer"],
        probe_fingerprint=report["probe"],
        qualification_fingerprint=canonical_fingerprint(report),
        profile_fingerprint=report["profile"],
    )


def _matching_subject(subjects: Any, implementation: dict[str, str]) -> RenderExecutionIdentity:
    if (
        type(subjects) is not dict
        or not 1 <= len(subjects) <= 2
        or not set(subjects) <= {"source", "public"}
    ):
        raise ValueError
    matches: list[RenderExecutionIdentity] = []
    for report in subjects.values():
        identity = _report_identity(report, implementation)
        if report["implementation"] == implementation:
            matches.append(identity)
    # CRITICAL: match one whole executed subject; unioning individual file hashes would qualify
    # a mixed implementation that neither native corpus ever measured. Ambiguity also refuses.
    if len(matches) != 1:
        raise ValueError
    return matches[0]


def _select_profile_identity(document: Any, host: HostClass | None) -> RenderExecutionIdentity:
    """Version 3: the running host class's profile, then the one subject that matches it whole.

    A host outside the closed set, or one whose profile was never issued, gets no identity and
    no other platform's.
    """
    if (
        type(document) is not dict
        or set(document) != {"schema", "profiles"}
        or document["schema"] != _PROFILE_SCHEMA
    ):
        raise ValueError
    profiles = document["profiles"]
    if type(profiles) is not dict or not set(profiles) <= {key.value for key in _PROFILE_PATHS}:
        raise ValueError
    if host is None:
        raise ValueError
    profile = profiles.get(host.value)
    if type(profile) is not dict or set(profile) != {"subjects"}:
        raise ValueError
    return _matching_subject(profile["subjects"], profile_implementation_fingerprints(host))


def _read_contract(path: Path) -> Any:
    """One bounded read of a contract document; a repeated key or a longer file is refused."""
    with path.open("rb") as stream:
        body = stream.read(_CONTRACT_BYTES + 1)
    if len(body) > _CONTRACT_BYTES:
        raise ValueError
    return json.loads(body, object_pairs_hook=_pairs)


def load_renderer_qualification() -> RenderExecutionIdentity:
    """Return identity only for exact packaged evidence and the still-matching implementation."""
    accepted_evidence = _ACCEPTED_EVIDENCE
    if accepted_evidence is None:
        raise RenderServiceError("runtime_unavailable")
    try:
        document = _read_contract(_EVIDENCE)
        # CRITICAL: check the reviewed evidence digest before trusting any report field.
        # A freshly re-signed, incomplete or forged report must not grant runtime capability.
        if canonical_fingerprint(document) != accepted_evidence:
            raise ValueError
        # CRITICAL: only the profile contract is read. A fallback to an earlier schema would admit
        # a host on evidence that names no host class.
        return _select_profile_identity(document, running_host_class())
    # CRITICAL: font authority refusals must revoke capability through this closed boundary;
    # allowing the typed runtime exception to escape exposes a different failure to callers.
    except (OSError, ValueError, TypeError, KeyError, RecursionError, AuthoringFontError):
        raise RenderServiceError("runtime_unavailable") from None
