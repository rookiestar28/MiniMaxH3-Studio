"""The inner code of a production assembly failure survives the outer wrapper, content-free.

The outward code `assembly_execution_failed` stays. What these tests pin is the second, closed
code the failure carries next to it: a family, and for three adapter classes an allowlisted code,
with the failing stage. The first group runs against the wrapper itself and asserts only
attributes of the raised error, so it fails on a value on a tree that lacks the feature, never
on an import.
"""

from __future__ import annotations

from collections.abc import Callable
from pathlib import Path
from typing import cast

import pytest
from test_production_import import (
    _assembly_execute,
    _assembly_runtime,
    _assembly_subject,
    _assembly_successful_low_level_executor,
    _AssemblyClock,
)

from comfyui_h3_context.adapters.av_reconstruction_media import AVMediaAdapterError
from comfyui_h3_context.adapters.av_reconstruction_store import AVStoreError
from comfyui_h3_context.adapters.av_reconstruction_transport import AVTransportError
from comfyui_h3_context.adapters.m26_production_assembly import M26ProductionAssemblyError
from comfyui_h3_context.adapters.segment_artifact_store import PrivateSegmentArtifactStore
from comfyui_h3_context.core.av_reconstruction import AVReconstructionError
from comfyui_h3_context.core.m26_assembly import M26AssemblyError
from comfyui_h3_context.core.production_duration import SegmentationPolicyV1
from comfyui_h3_context.core.production_workbench import ProductionAssemblyProjection

PRIVATE_TEXT = "C:/Users/someone/private/prompt text.mp4"


def _raising(error: BaseException) -> Callable[..., object]:
    def executor(**_kwargs: object) -> object:
        raise error

    return executor


def _failure(tmp_path: Path, executor: Callable[..., object]) -> M26ProductionAssemblyError:
    _context, _proposal, _registry, _projection, authority, sequence, receipts = _assembly_subject(
        SegmentationPolicyV1.FIXED_15
    )
    runtime, _bridge = _assembly_runtime(
        tmp_path, PrivateSegmentArtifactStore(tmp_path / "artifacts", clock_ms=lambda: 2_000)
    )
    with pytest.raises(M26ProductionAssemblyError) as caught:
        _assembly_execute(
            runtime=runtime,
            authority=authority,
            sequence=sequence,
            receipts=receipts,
            clock=_AssemblyClock(),
            executor=executor,  # type: ignore[arg-type]
        )
    return caught.value


@pytest.mark.parametrize(
    ("error", "inner"),
    [
        (AVStoreError("transaction_begin_failed"), "store:transaction_begin_failed"),
        (AVMediaAdapterError("seam_duration_not_exact"), "media:seam_duration_not_exact"),
        (AVTransportError("transport_unavailable"), "transport:transport_unavailable"),
        # Classes whose codes are not carried: the family only.
        (AVReconstructionError("any message"), "reconstruction"),
        (M26AssemblyError("any message"), "assembly_invariant"),
        # A code outside the allowlist degrades to its family.
        (AVStoreError("a_code_no_lane_has_added"), "store"),
        (AVStoreError(PRIVATE_TEXT), "store"),
        (RuntimeError(PRIVATE_TEXT), "unclassified"),
    ],
)
def test_the_wrapper_keeps_a_closed_inner_code_and_never_the_text(
    tmp_path: Path, error: BaseException, inner: str
) -> None:
    failure = _failure(tmp_path, _raising(error))
    assert failure.code == "assembly_execution_failed"
    assert getattr(failure, "inner_code", None) == inner
    assert getattr(failure, "stage", None) == "reconstruct"
    for value in (
        failure.code,
        getattr(failure, "inner_code", None),
        getattr(failure, "stage", None),
    ):
        assert PRIVATE_TEXT not in str(value)
        assert "private" not in str(value)


def test_a_forged_low_level_result_is_an_assembly_invariant_at_a_later_stage(
    tmp_path: Path,
) -> None:
    from dataclasses import replace

    from comfyui_h3_context.core.av_reconstruction import AVOperation

    def forged(**kwargs: object) -> object:
        receipt = _assembly_successful_low_level_executor(**kwargs)
        first = replace(receipt.segment_results[0], operations=(AVOperation.INSERT_SILENCE,))
        return replace(
            receipt,
            segment_results=(first, *receipt.segment_results[1:]),
            receipt_fingerprint=None,
        )

    failure = _failure(tmp_path, forged)
    assert failure.code == "assembly_execution_failed"
    assert getattr(failure, "inner_code", None) == "assembly_invariant"
    assert getattr(failure, "stage", None) in {"seam_report", "receipt"}


# --- the service site, the projection field and the single log line
# ---------------------------------


def _fail_through_the_service(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, error: BaseException
) -> ProductionAssemblyProjection:
    from test_production_import import (
        _assemble_action,
        _assembly_read,
        _assembly_store_backed_publication,
    )

    from comfyui_h3_context.adapters import comfyui_production_workspace as subject

    registry, ready, callbacks, _receipts = _assembly_store_backed_publication(
        tmp_path, monkeypatch
    )
    registry.dispatch(_assemble_action(ready, "request.failure.detail"))

    def execute(**_kwargs: object) -> object:
        raise error

    monkeypatch.setattr(subject, "execute_m26_production_assembly", execute)
    callbacks.pop()()
    return _assembly_read(registry, ready).assembly


def test_the_service_logs_one_closed_line_and_exposes_the_inner_code(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    error = M26ProductionAssemblyError(
        "assembly_execution_failed",
        inner_code="store:transaction_begin_failed",
        stage="reconstruct",
    )
    with caplog.at_level("WARNING"):
        assembly = _fail_through_the_service(tmp_path, monkeypatch, error)
    assert assembly.state == "failed"
    assert assembly.failure_code == "assembly_execution_failed"
    assert assembly.failure_detail_code == "store:transaction_begin_failed"
    wire = assembly.to_wire()
    assert wire["failure_detail_code"] == "store:transaction_begin_failed"
    lines = [r for r in caplog.records if "production assembly failed" in r.getMessage()]
    assert len(lines) == 1
    assert lines[0].levelname == "WARNING"
    assert lines[0].exc_info is None
    assert lines[0].getMessage() == (
        "production assembly failed: code=assembly_execution_failed "
        "inner=store:transaction_begin_failed stage=reconstruct"
    )


def test_an_unwrapped_service_exception_is_classified_at_the_service_stage(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    with caplog.at_level("WARNING"):
        assembly = _fail_through_the_service(tmp_path, monkeypatch, RuntimeError(PRIVATE_TEXT))
    assert assembly.failure_code == "assembly_execution_failed"
    assert assembly.failure_detail_code == "unclassified"
    text = " ".join(r.getMessage() for r in caplog.records)
    assert "stage=service" in text
    assert "private" not in text and PRIVATE_TEXT not in text


def test_a_failure_without_an_inner_code_keeps_its_projection_and_fingerprint_shape(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    assembly = _fail_through_the_service(
        tmp_path, monkeypatch, M26ProductionAssemblyError("assembly_geometry_mismatch")
    )
    assert assembly.failure_code == "assembly_geometry_mismatch"
    assert assembly.failure_detail_code is None
    assert "failure_detail_code" not in assembly.to_wire()


def test_the_detail_code_is_valid_only_on_a_failed_projection() -> None:
    from dataclasses import replace

    from comfyui_h3_context.core.production_workbench import ProductionWorkbenchProjectionError

    base = ProductionAssemblyProjection()
    assert "failure_detail_code" not in base.to_wire()
    for bad in ("store:", "nope", "import:code", "store:a b", "store:" + "a" * 200):
        with pytest.raises(ProductionWorkbenchProjectionError):
            replace(base, state="failed", failure_detail_code=bad, projection_fingerprint=None)
    with pytest.raises(ProductionWorkbenchProjectionError):
        replace(base, state="failed", failure_detail_code=cast(str, 5), projection_fingerprint=None)
    with pytest.raises(ProductionWorkbenchProjectionError):
        replace(base, failure_detail_code="store", projection_fingerprint=None)


# --- D2: the allowlist is the set of raise-site literals, and the run-time sites are the reviewed
# ones ---


def _raise_sites() -> tuple[dict[str, set[str]], set[tuple[str, str, str]]]:
    import ast

    import comfyui_h3_context

    families = {
        "AVStoreError": "store",
        "AVMediaAdapterError": "media",
        "AVTransportError": "transport",
    }
    root = Path(comfyui_h3_context.__file__).parent
    literals: dict[str, set[str]] = {family: set() for family in families.values()}
    dynamic: set[tuple[str, str, str]] = set()
    for path in sorted(root.rglob("*.py")):
        source = path.read_text(encoding="utf-8")
        for node in ast.walk(ast.parse(source)):
            if not isinstance(node, ast.Call):
                continue
            func = node.func
            name = func.id if isinstance(func, ast.Name) else getattr(func, "attr", None)
            if name not in families:
                continue
            first = node.args[0] if node.args else None
            if isinstance(first, ast.Constant) and isinstance(first.value, str):
                literals[families[name]].add(first.value)
            else:
                text = " ".join((ast.get_source_segment(source, node) or "").split())
                dynamic.add((families[name], path.relative_to(root).as_posix(), text))
    return literals, dynamic


# Fourteen raise sites build their code at run time. Thirteen were read on 2026-12-09: a field name,
# a forwarded `.code`, a value of the media adapter's status map, or one f-string. The fourteenth,
# read on 2026-12-22, takes one of two closed reference refusals. None takes text from outside the
# package. A new run-time site fails this test until it is read and listed here.
REVIEWED_RUN_TIME_SITES = {
    ("media", "adapters/av_reconstruction_media.py", "AVMediaAdapterError(code)"),
    ("media", "adapters/av_reconstruction_media.py", "AVMediaAdapterError(exc.code)"),
    (
        "media",
        "adapters/av_reconstruction_media.py",
        'AVMediaAdapterError(f"seam_admission:{exc.args[0]}")',
    ),
    # `reference_probe_refusal_code` returns one of two closed codes,
    # `reference_codec_unsupported` or `reference_container_unsupported`, with no text from
    # outside. Only the duration probe of a reference video being captured reaches this site, never
    # an assembly.
    (
        "media",
        "adapters/av_reconstruction_media.py",
        "AVMediaAdapterError(reference_probe_refusal_code(head))",
    ),
    ("transport", "adapters/av_reconstruction_media.py", "AVTransportError(code)"),
    ("store", "adapters/av_reconstruction_store.py", "AVStoreError(exc.code)"),
    ("store", "adapters/av_reconstruction_store.py", "AVStoreError(field)"),
    ("store", "adapters/av_reconstruction_store.py", "AVStoreError(code)"),
}
# The status map of the media adapter holds two codes that no raise site spells as a literal.
MAP_VALUE_CODES = {"media": {"timed_out", "termination_failed"}}


def test_every_raise_site_code_is_allowlisted_or_reviewed() -> None:
    from comfyui_h3_context.adapters import m26_assembly_failure

    literals, dynamic = _raise_sites()
    for family, codes in literals.items():
        allowed = m26_assembly_failure._ALLOWED[family]
        assert codes <= allowed, sorted(codes - allowed)
        assert allowed - codes <= MAP_VALUE_CODES.get(family, set()), sorted(allowed - codes)
    # Fourteen call sites, eight distinct source texts.
    assert {(family, file, text) for family, file, text in dynamic} == REVIEWED_RUN_TIME_SITES


def test_every_allowlisted_code_is_a_valid_detail_on_a_failed_projection() -> None:
    """A code with a colon (`seam_admission:...`) must not make the failure path itself raise."""

    from dataclasses import replace

    from comfyui_h3_context.adapters import m26_assembly_failure

    probe = ProductionAssemblyProjection()
    for family, codes in m26_assembly_failure._ALLOWED.items():
        for code in sorted(codes):
            detail = f"{family}:{code}"
            # The detail check runs before the checks that need a full failed projection, so a valid
            # detail passes it and fails later on the unrelated "unavailable" rule, never on the
            # detail.
            try:
                replace(
                    probe, state="failed", failure_detail_code=detail, projection_fingerprint=None
                )
            except Exception as error:  # noqa: BLE001
                assert str(error) != "invalid_assembly_failure_detail", detail
