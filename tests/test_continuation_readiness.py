"""Continuation readiness: the value, the V3 qualification, the semantic host probe and its limits.

The probe is exercised against host doubles, one per missing capability, so each closed reason is
produced by exactly the fact it names. A separate scan proves the probe compares no version,
digest, signature or parameter list, and that no product path uses the two digest-gated helpers.
"""

from __future__ import annotations

import ast
import types
from collections.abc import Callable, Sequence
from dataclasses import replace
from hashlib import sha256
from pathlib import Path
from typing import Any

import pytest

torch = pytest.importorskip("torch")

from comfyui_h3_context.adapters import comfyui_continuation_probe as probe  # noqa: E402
from comfyui_h3_context.core.contracts import TaskMode  # noqa: E402
from comfyui_h3_context.core.guide_conformance import GuideReadiness  # noqa: E402
from comfyui_h3_context.core.managed_sequence import (  # noqa: E402
    GenerationAccelerationV1,
    GroupAccelerationV1,
    ManagedModeQualificationV1,
    ManagedModeQualificationV2,
    ManagedModeQualificationV3,
    ManagedSequenceAuthorizationV1,
    ManagedSequenceError,
    ManagedSequenceSegmentAuthorizationV1,
    authorize_managed_sequence,
    is_producer_qualification,
    start_managed_sequence,
)
from comfyui_h3_context.core.sequence_continuation import (  # noqa: E402
    CONTINUATION_READINESS_SCHEMA,
    CONTINUATION_UNAVAILABLE_REASONS,
    JOIN_CONTINUATION_V1,
    PIN_FRAMES,
    ContinuationReadiness,
    SequenceContinuationError,
)

PACKAGE = Path(__file__).resolve().parents[1] / "comfyui_h3_context"


def _fp(label: str) -> str:
    return f"sha256:{sha256(label.encode('ascii')).hexdigest()}"


# --- The readiness value -------------------------------------------------------------------------


def test_an_available_readiness_carries_no_reason() -> None:
    ready = ContinuationReadiness(True)

    assert ready.available is True and ready.reason is None
    assert ready.to_wire() == {
        "schema": CONTINUATION_READINESS_SCHEMA,
        "available": True,
        "reason": None,
    }


@pytest.mark.parametrize("reason", CONTINUATION_UNAVAILABLE_REASONS)
def test_an_unavailable_readiness_carries_exactly_one_closed_reason(reason: str) -> None:
    held = ContinuationReadiness.unavailable(reason)

    assert held.available is False and held.reason == reason
    assert held.to_wire()["reason"] == reason


@pytest.mark.parametrize(
    "arguments",
    [
        {"available": True, "reason": "guide_node"},
        {"available": False, "reason": None},
        {"available": False, "reason": "version_too_old"},
        {"available": False, "reason": "sha256:" + "a" * 64},
        {"available": 1, "reason": None},
        {"available": True, "schema": "h3.context.continuation_readiness.v2"},
    ],
)
def test_a_malformed_readiness_is_refused(arguments: dict[str, Any]) -> None:
    with pytest.raises(SequenceContinuationError) as caught:
        ContinuationReadiness(**arguments)
    assert caught.value.code == "continuation_readiness"


def test_the_reason_vocabulary_names_capabilities_and_never_a_version() -> None:
    assert CONTINUATION_UNAVAILABLE_REASONS == (
        "host_modules",
        "template_endpoints",
        "grid_constants",
        "guide_node",
        "guide_schema",
        "layout_behaviour",
    )
    forbidden = ("version", "revision", "digest", "hash", "signature")
    assert not any(
        word in reason for reason in CONTINUATION_UNAVAILABLE_REASONS for word in forbidden
    )


# --- The V3 qualification ------------------------------------------------------------------------


def _authorization(*, continuation: bool) -> ManagedSequenceAuthorizationV1:
    modes = (TaskMode.T2VA, TaskMode.T2VA)

    def segment(index: int) -> ManagedSequenceSegmentAuthorizationV1:
        joined = continuation and index == 1
        join_members: dict[str, Any] = (
            {"join_policy": JOIN_CONTINUATION_V1, "pin_frames": 39, "head_trim_frames": 39}
            if joined
            else {}
        )
        return ManagedSequenceSegmentAuthorizationV1(
            segment_id=f"segment.{index + 1}",
            ordinal=index + 1,
            task_mode=modes[index],
            duration_milliseconds=5_000,
            frame_count=122,
            manifest_fingerprint=_fp(f"manifest.{index + 1}"),
            materialization_receipt_fingerprint=_fp(f"materialization.{index + 1}"),
            local_prompt_fingerprint=_fp(f"prompt.{index + 1}"),
            intent_graph_fingerprint=_fp(f"intent.{index + 1}"),
            profile_fingerprint=_fp(f"profile.{index + 1}"),
            capability_fingerprint=_fp("capability.current"),
            predecessor_segment_id=None if index == 0 else f"segment.{index}",
            predecessor_cut_receipt_fingerprint=None if index == 0 else _fp(f"join.{index}"),
            **join_members,
        )

    return ManagedSequenceAuthorizationV1(
        sequence_id="managed.sequence.1",
        workspace_id="production.workspace.1",
        workspace_revision=7,
        workspace_fingerprint=_fp("workspace.current"),
        production_plan_fingerprint=_fp("production.plan"),
        proposal_fingerprint=_fp("proposal.approved"),
        generation_plan_fingerprint=_fp("generation.plan"),
        compiler_fingerprint=_fp("compiler.current"),
        host_capability_fingerprint=_fp("capability.current"),
        generation_acceleration=GenerationAccelerationV1(
            image_to_video=GroupAccelerationV1("lightning", 6)
        ),
        segments=tuple(segment(index) for index in range(2)),
        max_concurrency=1,
        explicit_intent="generate_approved_sequence",
    )


def _v2(authority: ManagedSequenceAuthorizationV1) -> ManagedModeQualificationV2:
    baseline = ManagedModeQualificationV1(
        host_capability_fingerprint=authority.host_capability_fingerprint,
        compiler_fingerprint=authority.compiler_fingerprint,
        qualified_global_modes=tuple(TaskMode),
        qualified_materialization_receipts=tuple(
            row.materialization_receipt_fingerprint for row in authority.segments
        ),
        observed_at=100.0,
        expires_at=140.0,
    )
    return ManagedModeQualificationV2(
        baseline,
        authority.production_plan_fingerprint,
        tuple(_fp(f"composition.{index}") for index in range(len(authority.segments))),
        tuple(GuideReadiness.READY for _ in authority.segments),
        _fp("host.profile"),
        _fp("asset.resolution"),
    )


def _v3(
    authority: ManagedSequenceAuthorizationV1, readiness: ContinuationReadiness
) -> ManagedModeQualificationV3:
    return ManagedModeQualificationV3(_v2(authority), readiness)


def test_a_continuous_join_authorization_carries_the_join_members_and_a_cut_does_not() -> None:
    cut = _authorization(continuation=False)
    joined = _authorization(continuation=True)

    assert [row.join_policy for row in cut.segments] == ["cut", "cut"]
    assert [row.join_policy for row in joined.segments] == ["cut", JOIN_CONTINUATION_V1]
    assert joined.segments[1].pin_frames == joined.segments[1].head_trim_frames == PIN_FRAMES


def test_v3_wraps_v2_unchanged_and_reads_every_v2_member_through_it() -> None:
    authority = _authorization(continuation=False)
    base = _v2(authority)
    wrapped = ManagedModeQualificationV3(base, ContinuationReadiness(True))

    assert wrapped.base is base
    for member in (
        "baseline",
        "production_plan_fingerprint",
        "composition_fingerprints",
        "guide_readiness",
        "host_profile_fingerprint",
        "asset_resolution_fingerprint",
        "observed_at",
        "expires_at",
    ):
        assert getattr(wrapped, member) == getattr(base, member)


def test_the_v3_wire_is_flat_v2_plus_one_member_and_its_own_schema() -> None:
    authority = _authorization(continuation=False)
    base = _v2(authority)
    wrapped = ManagedModeQualificationV3(base, ContinuationReadiness.unavailable("guide_node"))
    wire = wrapped.to_wire()

    assert wire["schema"] == "h3.context.managed_mode_qualification.v3"
    assert wire["continuation"] == {
        "schema": CONTINUATION_READINESS_SCHEMA,
        "available": False,
        "reason": "guide_node",
    }
    assert {key: value for key, value in wire.items() if key not in ("schema", "continuation")} == {
        key: value for key, value in base.to_wire().items() if key != "schema"
    }
    assert wrapped.fingerprint != base.fingerprint


def test_the_v2_wire_and_fingerprint_are_untouched() -> None:
    """V2 keeps its bytes: the new version adds a type and changes none of the old one."""

    base = _v2(_authorization(continuation=False))

    assert base.to_wire()["schema"] == "h3.context.managed_mode_qualification.v2"
    assert "continuation" not in base.to_wire()


def test_the_fingerprint_follows_the_readiness() -> None:
    authority = _authorization(continuation=False)
    prints = {
        _v3(authority, ContinuationReadiness(True)).fingerprint,
        *(
            _v3(authority, ContinuationReadiness.unavailable(r)).fingerprint
            for r in CONTINUATION_UNAVAILABLE_REASONS
        ),
    }
    assert len(prints) == 1 + len(CONTINUATION_UNAVAILABLE_REASONS)


@pytest.mark.parametrize(
    "arguments",
    [
        {"base": None},
        {"continuation": None},
        {"continuation": {"available": True}},
        {"schema": "h3.context.managed_mode_qualification.v2"},
    ],
)
def test_a_malformed_v3_is_refused(arguments: dict[str, Any]) -> None:
    authority = _authorization(continuation=False)
    values: dict[str, Any] = {"base": _v2(authority), "continuation": ContinuationReadiness(True)}
    values.update(arguments)
    with pytest.raises(ManagedSequenceError, match="qualification_schema"):
        ManagedModeQualificationV3(**values)


def test_a_cut_only_authorization_is_never_refused_because_continuation_is_unavailable() -> None:
    authority = _authorization(continuation=False)
    for reason in CONTINUATION_UNAVAILABLE_REASONS:
        _v3(authority, ContinuationReadiness.unavailable(reason)).covers(authority, now=110.0)
    _v3(authority, ContinuationReadiness(True)).covers(authority, now=110.0)


def test_a_continuous_join_is_refused_when_continuation_is_unavailable_and_covered_otherwise() -> (
    None
):
    authority = _authorization(continuation=True)

    _v3(authority, ContinuationReadiness(True)).covers(authority, now=110.0)
    for reason in CONTINUATION_UNAVAILABLE_REASONS:
        with pytest.raises(ManagedSequenceError, match="qualification_continuation_unavailable"):
            _v3(authority, ContinuationReadiness.unavailable(reason)).covers(authority, now=110.0)


def test_v3_keeps_every_v2_refusal_and_checks_them_first() -> None:
    authority = _authorization(continuation=True)
    qualification = _v3(authority, ContinuationReadiness.unavailable("guide_node"))

    with pytest.raises(ManagedSequenceError, match="qualification_expired"):
        qualification.covers(authority, now=140.0)
    drifted = replace(authority, production_plan_fingerprint=_fp("another.plan"))
    with pytest.raises(ManagedSequenceError, match="authorization_drift"):
        qualification.covers(drifted, now=110.0)


def test_the_exact_type_guard_accepts_only_v2_and_v3() -> None:
    authority = _authorization(continuation=False)
    v2 = _v2(authority)

    assert is_producer_qualification(v2)
    assert is_producer_qualification(ManagedModeQualificationV3(v2, ContinuationReadiness(True)))
    assert not is_producer_qualification(v2.baseline)
    assert not is_producer_qualification(None)

    class Spoof(ManagedModeQualificationV2):  # a subclass is never a producer qualification
        pass

    # A ``slots`` dataclass is subclassable, so only the exact-type test can refuse the subclass.
    spoof = object.__new__(Spoof)
    assert isinstance(spoof, ManagedModeQualificationV2)
    assert not is_producer_qualification(spoof)


# --- Starting a sequence ------------------------------------------------------------------------


def _authorized(authority: ManagedSequenceAuthorizationV1) -> Any:
    return authorize_managed_sequence(authority, now=110.0)


def test_a_continuous_join_starts_under_a_v3_qualification_that_reports_continuation() -> None:
    authority = _authorization(continuation=True)
    started = start_managed_sequence(
        _authorized(authority), _v3(authority, ContinuationReadiness(True)), now=111.0
    )

    assert started.qualification_fingerprint is not None


@pytest.mark.parametrize("reason", CONTINUATION_UNAVAILABLE_REASONS)
def test_a_continuous_join_does_not_start_when_continuation_is_unavailable(reason: str) -> None:
    authority = _authorization(continuation=True)
    with pytest.raises(ManagedSequenceError, match="qualification_continuation_unavailable"):
        start_managed_sequence(
            _authorized(authority),
            _v3(authority, ContinuationReadiness.unavailable(reason)),
            now=111.0,
        )


def test_a_continuous_join_does_not_start_under_a_qualification_that_never_observed_it() -> None:
    """V1 and V2 carry no continuation fact, so neither may cover a join."""

    authority = _authorization(continuation=True)
    v2 = _v2(authority)
    for qualification in (v2, v2.baseline):
        with pytest.raises(ManagedSequenceError, match="qualification_continuation_unavailable"):
            start_managed_sequence(_authorized(authority), qualification, now=111.0)


def test_a_cut_only_sequence_starts_under_every_qualification_version() -> None:
    authority = _authorization(continuation=False)
    v2 = _v2(authority)
    qualifications = (
        v2.baseline,
        v2,
        _v3(authority, ContinuationReadiness(True)),
        _v3(authority, ContinuationReadiness.unavailable("guide_node")),
    )
    for qualification in qualifications:
        started = start_managed_sequence(_authorized(authority), qualification, now=111.0)
        assert started.qualification_fingerprint == qualification.fingerprint


# --- The semantic probe against host doubles -----------------------------------------------------

SPANS = (1, 4, 4, 4, 4)
RESCALE = 5.0 / 3.0
GUIDE_INPUT_NAMES = ("positive", "vae", "audio_vae", "latent", "image", "audio", "frame_idx")


def _layout_model(
    *,
    ref_shifts_cursor: bool = True,
    keyframe_offset: float = 0.0,
    audio_segment: bool = True,
    spans: tuple[int, ...] = SPANS,
    rescale: float = RESCALE,
    raises: bool = False,
) -> types.SimpleNamespace:
    """A stand-in for the host's model module that reproduces its documented placement rules."""

    class PackedLayout:
        def __init__(
            self,
            text_len: int,
            latent_t: int,
            h: int,
            w: int,
            audio_t: int,
            keyframes: Any = None,
            refs: Any = None,
        ) -> None:
            if raises:
                raise RuntimeError("layout failed")
            rows = (h // 2) * (w // 2)
            cursor = float(text_len) + (len(refs or ()) if ref_shifts_cursor else 0)
            times: list[float] = [float(i) for i in range(text_len)]
            segments = []
            offset = text_len
            for entry in keyframes or ():
                start = cursor + RESCALE * entry["resolved_frame_index"] + keyframe_offset
                if entry.get("latent") is not None:
                    tokens = entry["latent"].shape[2]
                    for token in range(tokens):
                        times += [start + RESCALE * sum(SPANS[k % 5] for k in range(token))] * rows
                    segments.append((offset, offset + tokens * rows, "cond"))
                    offset += tokens * rows
                if entry.get("audio_latent") is not None:
                    steps = entry["audio_latent"].shape[-1]
                    times += [start + j for j in range(steps)] * 2
                    kind = "cond_audio" if audio_segment else "other"
                    segments.append((offset, offset + steps * 2, kind))
                    offset += steps * 2
            self.position_ids = torch.tensor(times, dtype=torch.float64).reshape(-1, 1)
            self.segments = segments

    return types.SimpleNamespace(
        FRAME_PER_TOKEN=spans, FRAME_RESCALE=rescale, PackedLayout=PackedLayout
    )


def _guide_class(names: Sequence[str] = GUIDE_INPUT_NAMES, *, optional: Sequence[str] = ()) -> Any:
    class Guide:
        @classmethod
        def INPUT_TYPES(cls) -> dict[str, dict[str, object]]:  # noqa: N802 - the host's name
            return {
                "required": {name: ("X",) for name in names if name not in optional},
                "optional": {name: ("X",) for name in names if name in optional},
            }

    return Guide


def _seam(
    *,
    model: Any = None,
    torch_module: Callable[[], Any] | None = None,
    guide: Any = ...,
    templates: Callable[[str, Sequence[str]], frozenset[str] | None] | None = None,
    clock: Callable[[], float] | None = None,
    model_error: Exception | None = None,
) -> probe.ContinuationProbeSeam:
    def model_module() -> Any:
        if model_error is not None:
            raise model_error
        return _layout_model() if model is None else model

    return probe.ContinuationProbeSeam(
        torch_module=torch_module or (lambda: torch),
        model_module=model_module,
        node_class=lambda name: (
            (_guide_class() if guide is ... else guide) if name == probe.GUIDE_NODE else None
        ),
        template_node_types=templates or (lambda name, types_: frozenset(types_)),
        clock=clock or (lambda: 0.0),
    )


def test_a_host_that_behaves_as_the_route_needs_is_available() -> None:
    result = probe.observe_continuation_readiness(_seam())
    assert result == ContinuationReadiness(True)


def test_every_missing_capability_names_exactly_its_own_reason() -> None:
    def missing_endpoint(name: str, wanted: Sequence[str]) -> frozenset[str]:
        return frozenset(wanted) - {"CreateVideo"}

    cases: list[tuple[str, probe.ContinuationProbeSeam]] = [
        ("host_modules", _seam(model_error=ImportError("no model"))),
        (
            "host_modules",
            _seam(torch_module=lambda: (_ for _ in ()).throw(ImportError("no torch"))),
        ),
        ("template_endpoints", _seam(templates=lambda name, wanted: None)),
        ("template_endpoints", _seam(templates=missing_endpoint)),
        ("grid_constants", _seam(model=_layout_model(spans=(1, 4, 4, 4, 5)))),
        ("grid_constants", _seam(model=_layout_model(rescale=1.5))),
        ("guide_node", _seam(guide=None)),
        ("guide_schema", _seam(guide=_guide_class(GUIDE_INPUT_NAMES[:-1]))),
        ("layout_behaviour", _seam(model=_layout_model(ref_shifts_cursor=False))),
        ("layout_behaviour", _seam(model=_layout_model(keyframe_offset=1.0))),
        ("layout_behaviour", _seam(model=_layout_model(audio_segment=False))),
        ("layout_behaviour", _seam(model=_layout_model(raises=True))),
    ]
    for expected, seam in cases:
        assert probe.observe_continuation_readiness(seam) == ContinuationReadiness.unavailable(
            expected
        ), expected


@pytest.mark.parametrize("missing", GUIDE_INPUT_NAMES)
def test_each_of_the_seven_guide_inputs_is_required(missing: str) -> None:
    names = tuple(name for name in GUIDE_INPUT_NAMES if name != missing)
    result = probe.observe_continuation_readiness(_seam(guide=_guide_class(names)))
    assert result == ContinuationReadiness.unavailable("guide_schema")


def test_the_guide_schema_is_a_membership_test_never_an_exact_list() -> None:
    """Extra inputs, a different order and optional placement all keep the host available."""

    extra = (*reversed(GUIDE_INPUT_NAMES), "brand_new_widget", "another")
    for guide in (
        _guide_class(extra),
        _guide_class(extra, optional=("vae", "audio_vae", "image", "audio")),
        _guide_class(GUIDE_INPUT_NAMES, optional=GUIDE_INPUT_NAMES[4:]),
    ):
        assert probe.observe_continuation_readiness(_seam(guide=guide)).available is True


def test_a_guide_whose_input_declaration_is_unreadable_is_a_schema_failure() -> None:
    class Broken:
        @classmethod
        def INPUT_TYPES(cls) -> object:  # noqa: N802
            return ["not", "a", "mapping"]

    class Raising:
        @classmethod
        def INPUT_TYPES(cls) -> object:  # noqa: N802
            raise RuntimeError("boom")

    for guide in (Broken, Raising):
        result = probe.observe_continuation_readiness(_seam(guide=guide))
        assert result == ContinuationReadiness.unavailable("guide_schema")


def test_a_template_missing_only_one_of_the_two_is_a_template_failure() -> None:
    def only_first(name: str, wanted: Sequence[str]) -> frozenset[str] | None:
        return frozenset(wanted) if name == probe.CONTINUATION_TEMPLATES[0] else frozenset()

    assert probe.observe_continuation_readiness(_seam(templates=only_first)) == (
        ContinuationReadiness.unavailable("template_endpoints")
    )


def test_the_float_rescale_is_compared_with_a_tolerance_and_not_by_identity() -> None:
    near = _layout_model(rescale=5.0 / 3.0 + 1e-12)
    assert probe.observe_continuation_readiness(_seam(model=near)).available is True


def test_a_layout_run_over_its_one_second_budget_is_not_ready() -> None:
    ticks = iter([0.0, 5.0, 5.0, 5.0, 5.0])
    result = probe.observe_continuation_readiness(_seam(clock=lambda: next(ticks)))
    assert result == ContinuationReadiness.unavailable("layout_behaviour")


def test_the_first_failing_fact_stops_the_probe_so_later_facts_are_never_run() -> None:
    calls: list[str] = []

    def counting_model() -> Any:
        calls.append("model")
        return _layout_model(spans=(9, 9, 9, 9, 9))

    def recording_node_class(name: str) -> Any:
        calls.append(f"guide:{name}")
        return _guide_class()

    seam = probe.ContinuationProbeSeam(
        torch_module=lambda: torch,
        model_module=counting_model,
        node_class=recording_node_class,
        template_node_types=lambda name, wanted: frozenset(wanted),
        clock=lambda: 0.0,
    )

    assert probe.observe_continuation_readiness(seam) == ContinuationReadiness.unavailable(
        "grid_constants"
    )
    assert not any(call.startswith("guide:") for call in calls)


def test_the_default_seam_on_a_machine_with_no_host_is_unavailable_and_never_raises() -> None:
    result = probe.observe_continuation_readiness()
    assert result.available is False and result.reason in CONTINUATION_UNAVAILABLE_REASONS


# --- The probe cache -----------------------------------------------------------------------------


def test_the_probe_runs_once_per_ttl_and_again_after_it() -> None:
    now = [100.0]
    runs: list[int] = []

    def templates(name: str, wanted: Sequence[str]) -> frozenset[str]:
        runs.append(1)
        return frozenset(wanted)

    cached = probe.ContinuationProbe(
        _seam(templates=templates), clock=lambda: now[0], ttl_seconds=60.0
    )

    first = cached.observe()
    now[0] = 159.9
    assert cached.observe() is first
    assert len(runs) == len(probe.CONTINUATION_TEMPLATES)
    now[0] = 160.0
    cached.observe()
    assert len(runs) == 2 * len(probe.CONTINUATION_TEMPLATES)


def test_a_clock_that_runs_backwards_never_serves_a_stale_result() -> None:
    now = [100.0]
    runs: list[int] = []

    def templates(name: str, wanted: Sequence[str]) -> frozenset[str]:
        runs.append(1)
        return frozenset(wanted)

    cached = probe.ContinuationProbe(_seam(templates=templates), clock=lambda: now[0])
    cached.observe()
    now[0] = 50.0
    cached.observe()
    assert len(runs) == 2 * len(probe.CONTINUATION_TEMPLATES)


# --- No pin, no digest, no signature -------------------------------------------------------------

#: Every product module this item adds or changes on the continuation path.
CONTINUATION_PRODUCT_MODULES = (
    "core/sequence_continuation.py",
    "adapters/sequence_continuation_store.py",
    "adapters/sequence_continuation_registry.py",
    "adapters/comfyui_sequence_continuation.py",
    "adapters/comfyui_continuation_probe.py",
    "adapters/managed_mode_qualification.py",
    "sequence_continuation_nodes.py",
)
FORBIDDEN_DIGEST_GATED_NAMES = ("build_temporal_profile", "_assert_qualified_host_node_source")


def _referenced_names(path: Path) -> set[str]:
    """Every identifier a module imports or uses, from its syntax tree (docstrings excluded)."""

    names: set[str] = set()
    for node in ast.walk(ast.parse(path.read_text(encoding="utf-8"))):
        if isinstance(node, ast.Name):
            names.add(node.id)
        elif isinstance(node, ast.Attribute):
            names.add(node.attr)
        elif isinstance(node, (ast.Import, ast.ImportFrom)):
            for alias in node.names:
                names.add(alias.name.split(".")[-1])
                if alias.asname:
                    names.add(alias.asname)
            if isinstance(node, ast.ImportFrom) and node.module:
                names.update(node.module.split("."))
    return names


@pytest.mark.parametrize("relative", CONTINUATION_PRODUCT_MODULES)
def test_no_continuation_product_module_uses_a_digest_gated_helper(relative: str) -> None:
    names = _referenced_names(PACKAGE / relative)
    assert not names & set(FORBIDDEN_DIGEST_GATED_NAMES)
    assert "comfyui_continuity" not in names


def test_the_digest_gated_helper_stays_in_its_own_adapter_and_nothing_imports_that_adapter() -> (
    None
):
    users = sorted(
        path.relative_to(PACKAGE).as_posix()
        for path in PACKAGE.rglob("*.py")
        if "_assert_qualified_host_node_source" in _referenced_names(path)
    )
    importers = sorted(
        path.relative_to(PACKAGE).as_posix()
        for path in PACKAGE.rglob("*.py")
        if "comfyui_continuity" in _referenced_names(path) and path.name != "comfyui_continuity.py"
    )

    assert users == ["adapters/comfyui_continuity.py"]
    assert importers == []


def test_the_probe_module_compares_no_version_digest_signature_or_parameter_list() -> None:
    path = PACKAGE / "adapters" / "comfyui_continuation_probe.py"
    names = _referenced_names(path)

    for forbidden in (
        "inspect",
        "signature",
        "getfullargspec",
        "Signature",
        "hashlib",
        "sha256",
        "hexdigest",
        "metadata",
        "version",
        "__version__",
        "get_version",
        "co_varnames",
        "__code__",
        "__annotations__",
    ):
        assert forbidden not in names, forbidden
    # The one place the schema is read is a set containment, never an equality of two lists.
    source = path.read_text(encoding="utf-8")
    assert "GUIDE_INPUTS <= names" in source
    assert "== GUIDE_INPUTS" not in source and "names ==" not in source


def test_the_probe_reaches_the_host_only_through_the_reviewed_seam() -> None:
    names = _referenced_names(PACKAGE / "adapters" / "comfyui_continuation_probe.py")
    assert "import_module" not in names and "__import__" not in names
    assert "modules" not in names  # no sys.modules lookup of its own: the seam does the reading
    assert {"comfyui_sequence_continuation", "comfyui_generation_profile"} <= names


# --- Through the real readiness path -------------------------------------------------------------


def _prepare(monkeypatch: pytest.MonkeyPatch, readiness: ContinuationReadiness) -> tuple[Any, ...]:
    """Prepare managed readiness through the real planning service with an injected probe."""

    from test_m26_03_planning_service import action
    from test_m26_04_qualification_producer import _root_ready_environment

    service, registry, selection, clock, _host, sidebar = _root_ready_environment(monkeypatch)
    monkeypatch.setattr(registry._producer, "_continuation_probe", lambda: readiness)
    ready = service.dispatch(action("prepare_managed_readiness", selection, "prepare.a4")).to_wire()
    return service, registry, selection, clock, sidebar, ready


@pytest.mark.parametrize(
    "readiness",
    [ContinuationReadiness(True), ContinuationReadiness.unavailable("layout_behaviour")],
)
def test_a_prepared_readiness_publishes_the_observed_continuation_fact_in_a_v3_wire(
    monkeypatch: pytest.MonkeyPatch, readiness: ContinuationReadiness
) -> None:
    _service, registry, _selection, _clock, _sidebar, ready = _prepare(monkeypatch, readiness)

    # Unavailable continuation never holds readiness: cut-only sequences keep working.
    assert (ready["status"], ready["reason"]) == ("ready", "qualified")
    qualification = ready["qualification"]
    assert qualification["schema"] == "h3.context.managed_mode_qualification.v3"
    assert qualification["continuation"] == readiness.to_wire()
    assert type(registry._current) is ManagedModeQualificationV3
    assert registry._current.fingerprint == ready["qualification_fingerprint"]


def test_a_claim_inside_the_ttl_reuses_the_recorded_fact_and_never_flaps(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _service, registry, _selection, _clock, _sidebar, ready = _prepare(
        monkeypatch, ContinuationReadiness(True)
    )
    # The host changes after issuance. The qualification already issued must still be claimable,
    # because readiness is one observation bounded by the TTL and not a live feed.
    monkeypatch.setattr(
        registry._producer,
        "_continuation_probe",
        lambda: ContinuationReadiness.unavailable("guide_node"),
    )

    claimed = registry.claim(ready["qualification_fingerprint"])

    assert claimed is not None
    assert claimed.continuation == ContinuationReadiness(True)
