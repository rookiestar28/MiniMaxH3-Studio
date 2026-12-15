"""The closed inner code and the stage of a production assembly failure.

The outward code of a failed assembly stays `assembly_execution_failed`. This module gives the
failure a second, closed code, so a support reader can tell which layer failed and, for three
adapter classes, which of their own codes. It reads only the exception's class and, for those
classes, its `.code`; it never copies a message, a path, a file name, a prompt or any other text
out of an exception.

The inner code is one of:

- a family, always present: `store`, `media`, `transport`, `import`, `artifact_store`,
  `reconstruction`, `assembly_invariant`, `artifact_receipt`, or `unclassified`;
- `<family>:<code>` for the families `store`, `media` and `transport` only, and only when `<code>`
  is in the frozen allowlist below. Any other code degrades to the family alone.
"""

from __future__ import annotations

from ..core.av_reconstruction import AVReconstructionError
from ..core.m26_assembly import M26AssemblyError
from ..core.production_import import ProductionImportError
from ..core.production_workbench import ASSEMBLY_FAILURE_FAMILIES
from ..core.segment_artifacts import SegmentArtifactError
from .av_reconstruction_media import AVMediaAdapterError
from .av_reconstruction_store import AVStoreError
from .av_reconstruction_transport import AVTransportError
from .segment_artifact_store import ArtifactStoreError

#: The stages of the assembly body, in order, plus the service site. The wrapper names the stage it
#: was in.
ASSEMBLY_STAGES: tuple[str, ...] = (
    "authorize",
    "inputs",
    "plan",
    "approve",
    "reconstruct",
    "seam_report",
    "receipt",
    "service",
)

ASSEMBLY_FAMILIES = ASSEMBLY_FAILURE_FAMILIES

# IMPORTANT: these are literals copied from the raise sites of the three classes, never computed
# from an exception. A code that is not here degrades to its family, which is safe; a code added
# here must be one a developer wrote at a raise site. Do not build this set at run time from
# exceptions, messages or paths: the inner code is shown to support readers and written to the host
# log, and it must stay content-free. A new raise-site code makes
# `tests/test_m26_assembly_failure.py::test_every_raise_site_code_is_allowlisted_or_reviewed` fail
# until it is added here. Thirteen raise sites build their code at run time (a field name, a
# forwarded `.code`, a map value, one f-string); the test lists them, and `timed_out` and
# `termination_failed` come from the media adapter's status map.

_STORE_CODES: frozenset[str] = frozenset(
    {
        "byte_quota_exceeded",
        "cancelled",
        "cleanup_failed",
        "commit_type",
        "execution_claim_inactive",
        "foreign_store_root",
        "identity_conflict",
        "inspection_status",
        "invalid_store_state",
        "media_output_invalid",
        "member_count_limit",
        "member_quota_exceeded",
        "member_too_large",
        "output_allocation",
        "output_allocation_failed",
        "output_lease_identity_mismatch",
        "output_lease_root_mismatch",
        "output_lease_type",
        "output_leases",
        "policy_recovery_below_inventory",
        "policy_total_below_member",
        "preview_cancellation",
        "preview_copy_unavailable",
        "preview_deadline",
        "publication_failed",
        "read_limit",
        "receipt_codec_configuration",
        "receipt_invalid",
        "receipt_type",
        "reconstruction_not_complete",
        "recovery_scan_limit",
        "retirement_invalid",
        "store_clock",
        "store_codec_mismatch",
        "store_configuration",
        "store_disabled",
        "store_entry_unavailable",
        "store_inventory_invalid",
        "store_policy_mismatch",
        "store_state_write_failed",
        "transaction_begin_failed",
        "transaction_expired",
        "transaction_expiry",
        "transaction_fingerprint_mismatch",
        "transaction_fingerprint_uninitialized",
        "transaction_identity_mismatch",
        "transaction_in_progress",
        "transaction_invalid",
        "transaction_quota_exceeded",
        "transaction_ttl_exceeded",
        "transaction_type",
        "unsafe_recovery_entry",
        "unsafe_store_entry",
        "unsafe_store_root",
        "unsupported_store_schema",
        "unsupported_transaction_schema",
        "write_concurrency_limit",
    }
)

_MEDIA_CODES: frozenset[str] = frozenset(
    {
        "adapter_unavailable",
        "approval_stale",
        "cancellation_failed",
        "cancelled",
        "cleanup_failed",
        "inspection_invalid",
        "inspection_stale",
        "inspection_unavailable",
        "m26_crop_policy_invalid",
        "m26_derived_lease_invalid",
        "m26_source_contribution_invalid",
        "media_output_invalid",
        "media_process_failed",
        "operation_unsupported",
        "preview_busy",
        "preview_copy_unavailable",
        "preview_deadline",
        "preview_source_too_long",
        "preview_source_unavailable",
        "preview_source_unsupported",
        "resource_limit",
        "seam_admission:seam_binding_mismatch",
        "seam_duration_not_exact",
        "seam_graph_invalid",
        "source_unavailable",
        "termination_failed",
        "timed_out",
    }
)

_TRANSPORT_CODES: frozenset[str] = frozenset(
    {
        "transport_cancelled",
        "transport_configuration",
        "transport_identity_mismatch",
        "transport_unavailable",
    }
)

_ALLOWED: dict[str, frozenset[str]] = {
    "store": _STORE_CODES,
    "media": _MEDIA_CODES,
    "transport": _TRANSPORT_CODES,
}

_FAMILIES: tuple[tuple[type[BaseException], str], ...] = (
    (AVStoreError, "store"),
    (AVMediaAdapterError, "media"),
    (AVTransportError, "transport"),
    (ProductionImportError, "import"),
    (ArtifactStoreError, "artifact_store"),
    (AVReconstructionError, "reconstruction"),
    (M26AssemblyError, "assembly_invariant"),
    (SegmentArtifactError, "artifact_receipt"),
)


def classify_assembly_failure(error: BaseException) -> str:
    """Return the closed inner code of one failure.

    A family, or `<family>:<code>` when the exception is one of the three code-carrying adapter
    classes and its code is allowlisted.
    """

    for error_type, family in _FAMILIES:
        if isinstance(error, error_type):
            allowed = _ALLOWED.get(family)
            code = getattr(error, "code", None)
            if allowed is not None and type(code) is str and code in allowed:
                return f"{family}:{code}"
            return family
    return "unclassified"


__all__ = ["ASSEMBLY_FAMILIES", "ASSEMBLY_STAGES", "classify_assembly_failure"]
