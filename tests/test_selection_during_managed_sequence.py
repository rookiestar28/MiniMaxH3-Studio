"""A selection change or a manual edit never strands a managed sequence or its assembly.

Every manual workspace revision drops the automatic plan. While a managed parent is live, that
stopped its remaining children at the next prepare or bind; between success and assembly, it lost
Assemble. Production therefore withholds ``set_selection`` and the five manual edits while a
managed parent is live, and withholds ``set_selection`` while the plan's assembly is still to run
or running. A direct request gets a 409 with the current projection and changes nothing.

The managed runs use the product's own composition without the browser and the host: the real
Production registry with a plan imported through the planning service, the real managed-sequence
service with the composition's materializer, and the real sequence coordinator. Stand-ins are the
repository's usual ones: clocks, the artifact inspector, media and tail bytes, the graph
observation, and the media runtime (``_assembly_runtime``).
"""

from __future__ import annotations

import itertools
import threading
from collections.abc import Callable
from contextlib import nullcontext
from pathlib import Path
from typing import Any

import pytest
from test_degraded_continuation_join import (
    TAIL_SECONDS,
    TINY_CHANNELS,
    TINY_HEIGHT,
    TINY_WIDTH,
    _Clock,
    _Coordinator,
    _join_qualification,
    _plan,
    _segment_id,
)
from test_managed_sequence_service import _child_correlation, _fp
from test_planning_service import environment
from test_production_import import (
    _assemble_action,
    _assembly_cancel_or_retry_action,
    _assembly_read,
    _assembly_runtime,
    _assembly_store_backed_publication,
    _assembly_subject,
)
from test_sequence_coordinator import _action, _observation, _required_response

import comfyui_h3_context.adapters.comfyui_production_workspace as production_workspace_module
import comfyui_h3_context.core.production_workbench as workbench_module
from comfyui_h3_context.adapters.comfyui_production_workspace import (
    PRODUCTION_ACTION_SCHEMA,
    ProductionDispatchResult,
    ProductionWorkbenchError,
    ProductionWorkspaceRegistry,
)
from comfyui_h3_context.adapters.comfyui_sequence_coordinator import (
    RELEASE_REQUEST_V2_SCHEMA,
    ObservedVideoArtifact,
    SequenceCoordinatorRegistry,
    _managed_expected_frames,
)
from comfyui_h3_context.adapters.m26_production_assembly import M26ProductionAssemblyError
from comfyui_h3_context.adapters.managed_sequence_service import (
    AuthorizeManagedSequenceRequestV1,
    BindManagedSequenceChildRequestV1,
    ManagedPreparedGraphObservationV1,
    ManagedSequenceMutationAuthorityV1,
    ManagedSequenceService,
    PrepareManagedSequenceChildRequestV1,
    RecordManagedSequenceArtifactRequestV1,
    RecordManagedSequenceRunningRequestV1,
    RecordManagedSequenceSubmissionRequestV1,
    RecordManagedSequenceTerminalRequestV1,
    StartManagedSequenceRequestV1,
    build_managed_sequence_service,
)
from comfyui_h3_context.adapters.segment_artifact_store import PrivateSegmentArtifactStore
from comfyui_h3_context.adapters.sequence_continuation_registry import (
    SequenceContinuationRegistry,
)
from comfyui_h3_context.adapters.sequence_continuation_store import (
    PrivateContinuationFrameStore,
)
from comfyui_h3_context.core.managed_sequence import GenerationAccelerationV1, GroupAccelerationV1
from comfyui_h3_context.core.production_duration import SegmentationPolicyV1
from comfyui_h3_context.core.production_workbench import (
    ProductionWorkbenchProjection,
    ProductionWorkbenchProjectionError,
    build_production_workbench_projection,
)
from comfyui_h3_context.core.segment_workspace import derive_segment_manifests
from comfyui_h3_context.core.sequence_continuation import (
    PCM_BYTES_PER_SAMPLE,
    PIN_FRAMES,
    PIN_SAMPLES,
    TAIL_FRAME_CHANNELS,
)

# Read, not imported, so the module still collects on a tree without the guard (the RED run).
MANUAL_EDIT_ACTIONS: frozenset[str] = getattr(workbench_module, "MANUAL_EDIT_ACTIONS", frozenset())
EDITS = (
    "add_segment_from_context",
    "replace_segment_from_context",
    "delete_segment",
    "reorder_segments",
    "set_segment_relation",
)


@pytest.fixture(autouse=True)
def _no_preview_route(monkeypatch: pytest.MonkeyPatch) -> None:
    # As the coordinator tests do: an offline process registers no preview route.
    monkeypatch.setattr(
        "comfyui_h3_context.adapters.comfyui_media_preview.ensure_media_preview_route_registered",
        lambda: False,
    )


def _read(production: ProductionWorkspaceRegistry, handle: str) -> ProductionWorkbenchProjection:
    projection = production.dispatch(
        {
            "schema": PRODUCTION_ACTION_SCHEMA,
            "request_id": "selection.read",
            "action": "read_projection",
            "payload": {"workspace_handle": handle},
        }
    ).projection
    assert isinstance(projection, ProductionWorkbenchProjection)
    return projection


def _select(
    production: ProductionWorkspaceRegistry,
    projection: ProductionWorkbenchProjection,
    segment_id: str,
    request_id: str = "selection.click",
) -> ProductionDispatchResult:
    return production.dispatch(
        {
            "schema": PRODUCTION_ACTION_SCHEMA,
            "request_id": request_id,
            "action": "set_selection",
            "payload": {
                "workspace_handle": projection.workspace_handle,
                "expected_workspace_revision": projection.workspace_revision,
                "expected_workspace_fingerprint": projection.workspace_fingerprint,
                "segment_ids": [segment_id],
            },
        }
    )


class _ManagedRun:
    """One managed sequence through the real service, registry and coordinator."""

    def __init__(self, root: Path, *, joined: bool = True, start: bool = True) -> None:
        self.joined = joined
        self.production, self.handle, self.authority = _plan(joined=joined)
        self.before_authorize = _read(self.production, self.handle)
        self.ids = [_segment_id(self.authority, ordinal) for ordinal in (1, 2, 3)]
        self.manifests = {
            row.segment_id: row for row in derive_segment_manifests(self.authority.workspace)
        }
        self.output = root / "output"
        self.output.mkdir(parents=True)
        self.coordinator = SequenceCoordinatorRegistry(
            production_registry=self.production,
            output_root_factory=lambda: self.output,
            private_root_factory=lambda: root / "private",
            artifact_inspector=lambda _payload, **expected: ObservedVideoArtifact(
                "mp4", (expected["expected_frames"], 512, 512, 3)
            ),
            clock=lambda: 100.0,
            clock_ms=lambda: 100_000,
        )
        self.clock = _Clock()
        tokens = itertools.count(1)
        self.continuation = SequenceContinuationRegistry(
            clock=self.clock,
            token_factory=lambda: "sch_" + format(next(tokens), "022d"),
            store=PrivateContinuationFrameStore(clock=self.clock, ttl_seconds=TAIL_SECONDS),
        )
        composed = build_managed_sequence_service(
            production_registry=self.production,
            coordinator=_Coordinator(),
            continuation=self.continuation,
        )
        self.runtime_calls = 0

        def runtime_provider(store: Any) -> Any:
            self.runtime_calls += 1
            runtime, _bridge = _assembly_runtime(root / "media", store)
            return runtime

        self.production._assembly_runtime_provider = runtime_provider
        self.production._assembly_submitter = lambda _callback: None
        self.claims: dict[str, Any] = {}

        def bind(request: Any) -> Any:
            claim = self.coordinator.bind_managed_sequence_child(request)
            self.claims[request.execution.segment_id] = claim
            return claim

        counter = itertools.count(1)
        self.service = ManagedSequenceService(
            production_registry=self.production,
            materialize_segment=composed._materialize_segment,
            bind_child=bind,
            reserve_start_resources=self.coordinator.reserve_managed_sequence_resources,
            publish_completion=self.coordinator.publish_completed_managed_sequence,
            token_factory=lambda: f"{next(counter):040x}",
            clock=self.clock,
            epoch_clock_ms=lambda: 1_000_000,
            qualification_guard=lambda _qualification: nullcontext(),
            continuation=self.continuation,
        )
        # The composition bound the composed service's probe; the parent that runs here is this
        # service, so the test points Production at it, as the product's single composition does.
        probe = getattr(self.service, "workspace_holds_live_parent", None)
        if probe is not None:
            self.production._managed_parent_probe = probe
        self.authorized = self.service.authorize(
            AuthorizeManagedSequenceRequestV1(
                request_id="selection.authorize",
                workspace_handle=self.handle,
                expected_workspace_revision=self.authority.workspace.revision,
                expected_workspace_fingerprint=self.authority.workspace.fingerprint,
                expected_plan_fingerprint=self.authority.fingerprint,
                generation_plan_fingerprint=_fp("generation.plan"),
                compiler_fingerprint=_fp("compiler.current"),
                host_capability_fingerprint=self.authority.materialization_receipts[
                    0
                ].capability_fingerprint,
                generation_acceleration=GenerationAccelerationV1(
                    image_to_video=GroupAccelerationV1("lightning", 6)
                ),
                explicit_intent="generate_approved_sequence",
            )
        )
        self.revision = self.authorized.revision
        self.terminal: str | None = None
        self.owned = _fp("owned.before.sequence")
        self.prepared: Any = None
        if start:
            self.start()

    def start(self, request_id: str = "selection.start") -> None:
        assert self.service._entry is not None
        authorization = self.service._entry.sequence.authorization
        started = self.service.start(
            StartManagedSequenceRequestV1(
                request_id=request_id,
                parent_sequence_id=self.authorized.parent_sequence_id,
                expected_revision=self.revision,
                authorization_fingerprint=self.authorized.authorization_fingerprint,
            ),
            qualification=_join_qualification(authorization),
        )
        self.revision = started.revision

    def mutation(self, request_id: str) -> ManagedSequenceMutationAuthorityV1:
        return ManagedSequenceMutationAuthorityV1(
            request_id=request_id,
            parent_sequence_id=self.authorized.parent_sequence_id,
            expected_revision=self.revision,
            authorization_fingerprint=self.authorized.authorization_fingerprint,
        )

    def parent_state(self) -> str:
        projection = self.service.read_projection(
            self.authorized.parent_sequence_id, self.authorized.read_authority_fingerprint
        ).projection
        assert projection is not None
        return str(projection.state.value)

    def read(self) -> ProductionWorkbenchProjection:
        return _read(self.production, self.handle)

    # The prefix of every child request id and file. A second parent sets its own, because the
    # coordinator's replay ledger outlives a parent.
    tag = "selection"

    def prepare(self, ordinal: int) -> None:
        if ordinal > 1 and self.joined:
            # The predecessor's tail, as the host's capture commits it.
            self.continuation.store.commit(
                sequence_id=self.authorized.parent_sequence_id,
                ordinal=ordinal - 1,
                frames=bytes(PIN_FRAMES * TINY_HEIGHT * TINY_WIDTH * TAIL_FRAME_CHANNELS),
                pcm=bytes(TINY_CHANNELS * PIN_SAMPLES * PCM_BYTES_PER_SAMPLE),
                width=TINY_WIDTH,
                height=TINY_HEIGHT,
                channels=TINY_CHANNELS,
            )
        prepared = self.service.prepare_child(
            PrepareManagedSequenceChildRequestV1(
                request_id=f"{self.tag}.prepare.{ordinal}",
                parent_sequence_id=self.authorized.parent_sequence_id,
                expected_revision=self.revision,
                authorization_fingerprint=self.authorized.authorization_fingerprint,
                segment_id=self.ids[ordinal - 1],
                predecessor_terminal_fingerprint=self.terminal,
            )
        )
        self.revision = prepared.revision
        self.prepared = prepared

    def bind(self, ordinal: int, *, frame_drift: int = 0) -> str:
        segment_id = self.ids[ordinal - 1]
        execution = self.prepared.execution
        observation = ManagedPreparedGraphObservationV1.from_wire(
            {
                **_observation(),
                "expected_frames": _managed_expected_frames(
                    self.authority, execution, self.manifests[segment_id]
                )
                + frame_drift,
                "graph_fingerprint": _fp(f"{self.tag}.graph.{ordinal}"),
                "compiled_prompt_fingerprint": _fp(f"{self.tag}.prompt.{ordinal}"),
                "owned_projection_fingerprint": _fp(f"{self.tag}.owned.{ordinal}"),
            }
        )
        bound = self.service.bind_child(
            BindManagedSequenceChildRequestV1(
                request_id=f"{self.tag}.bind.{ordinal}",
                parent_sequence_id=self.authorized.parent_sequence_id,
                expected_revision=self.revision,
                authorization_fingerprint=self.authorized.authorization_fingerprint,
                segment_id=segment_id,
                eligible_execution_fingerprint=execution.fingerprint,
                materialization_receipt_fingerprint=execution.materialization_receipt_fingerprint,
                graph_fingerprint=observation.graph_fingerprint,
                compiled_prompt_fingerprint=observation.compiled_prompt_fingerprint,
                owned_projection_fingerprint=_fp(f"{self.tag}.owned.{ordinal}"),
                previous_owned_projection_fingerprint=self.owned,
                active_workflow_fingerprint=_fp("workflow.current"),
                correlation=_child_correlation(),
                observation=observation,
            )
        )
        self.revision = bound.revision
        return str(bound.state.value)

    def finish(self, ordinal: int) -> None:
        """The bound child's host lifecycle, on the coordinator and on the parent."""

        segment_id = self.ids[ordinal - 1]
        claim = self.claims[segment_id]
        child = _required_response(
            self.coordinator.dispatch(
                _action(
                    f"{self.tag}.read.{ordinal}",
                    "read_sequence",
                    {"run_handle": claim.child_run_handle},
                )
            )
        )
        command = child.sequence.eligible_commands[0]
        prompt_id = f"prompt.{self.tag}.{ordinal}"
        submitted = _required_response(
            self.coordinator.dispatch(
                _action(
                    f"{self.tag}.child.submit.{ordinal}",
                    "record_submission",
                    {
                        "run_handle": child.run_handle,
                        "expected_state_fingerprint": child.sequence.state.fingerprint,
                        "job_id": command.job_id,
                        "transaction_id": command.transaction_id,
                        "graph_fingerprint": command.job.graph_fingerprint,
                        "compiled_prompt_fingerprint": command.job.compiled_prompt_fingerprint,
                        "queue_prompt_id": prompt_id,
                    },
                )
            )
        )
        parent = self.service.record_submission(
            RecordManagedSequenceSubmissionRequestV1(
                authority=self.mutation(f"{self.tag}.submit.{ordinal}"),
                segment_id=segment_id,
                child_run_handle=claim.child_run_handle,
                child_state_fingerprint=submitted.sequence.state.fingerprint,
                queue_prompt_id=prompt_id,
                timeout_ms=60_000,
                active_workflow_fingerprint=_fp("workflow.current"),
                previous_owned_projection_fingerprint=self.owned,
                written_owned_projection_fingerprint=_fp(f"{self.tag}.owned.{ordinal}"),
            )
        )
        self.revision = parent.revision
        self.owned = _fp(f"{self.tag}.owned.{ordinal}")
        parent = self.service.record_running(
            RecordManagedSequenceRunningRequestV1(
                authority=self.mutation(f"{self.tag}.running.{ordinal}"),
                segment_id=segment_id,
                queue_prompt_id=prompt_id,
                child_state_fingerprint=submitted.sequence.state.fingerprint,
            )
        )
        self.revision = parent.revision
        media = self.output / f"{self.tag}-child-{ordinal}.mp4"
        media.write_bytes(f"synthetic-encoded-{self.tag}-child-{ordinal}".encode())
        captured = _required_response(
            self.coordinator.dispatch(
                _action(
                    f"{self.tag}.child.capture.{ordinal}",
                    "record_artifact",
                    {
                        "run_handle": child.run_handle,
                        "expected_state_fingerprint": submitted.sequence.state.fingerprint,
                        "queue_prompt_id": prompt_id,
                        "output_node_id": "node.save.video",
                        "locator": {"filename": media.name, "subfolder": "", "type": "output"},
                    },
                )
            )
        )
        completed = _required_response(
            self.coordinator.dispatch(
                _action(
                    f"{self.tag}.child.terminal.{ordinal}",
                    "record_terminal",
                    {
                        "run_handle": child.run_handle,
                        "expected_state_fingerprint": captured.sequence.state.fingerprint,
                        "queue_prompt_id": prompt_id,
                        "kind": "success",
                    },
                )
            )
        )
        terminal_fingerprint = completed.terminal_fingerprint
        assert terminal_fingerprint is not None
        self.coordinator.dispatch(
            _action(
                f"{self.tag}.child.release.{ordinal}",
                "release_sequence",
                {
                    "schema": RELEASE_REQUEST_V2_SCHEMA,
                    "run_handle": child.run_handle,
                    "intent": "cleanup_terminal",
                    "expected_state_fingerprint": completed.sequence.state.fingerprint,
                    "observed_terminal_fingerprint": terminal_fingerprint,
                },
            )
        )
        resource = self.coordinator._managed_start_resources[self.authorized.parent_sequence_id]
        receipt = resource.completed_children[segment_id].receipt
        parent = self.service.record_artifact(
            RecordManagedSequenceArtifactRequestV1(
                authority=self.mutation(f"{self.tag}.artifact.{ordinal}"),
                segment_id=segment_id,
                queue_prompt_id=prompt_id,
                artifact_receipt_fingerprint=receipt.fingerprint,
                artifact_bytes=receipt.byte_length,
            )
        )
        self.revision = parent.revision
        parent = self.service.record_terminal(
            RecordManagedSequenceTerminalRequestV1(
                authority=self.mutation(f"{self.tag}.terminal.{ordinal}"),
                segment_id=segment_id,
                queue_prompt_id=prompt_id,
                kind="success",
                terminal_fingerprint=terminal_fingerprint,
            )
        )
        self.revision = parent.revision
        self.terminal = terminal_fingerprint

    def child(self, ordinal: int) -> None:
        self.prepare(ordinal)
        assert self.bind(ordinal) == "active"
        self.finish(ordinal)

    def run_from(self, ordinal: int) -> None:
        for next_ordinal in range(ordinal, 4):
            self.child(next_ordinal)


def _refused_while_live(
    run: _ManagedRun,
    result: ProductionDispatchResult,
    before: ProductionWorkbenchProjection,
    *,
    code: str = "workspace_sequence_live",
    resume_at: int,
) -> None:
    """The guard's refusal, or, before the guard existed, the stranded run it prevents."""

    if result.status != 409:
        # The defect this guard removes: the revision is admitted and the next prepare is refused.
        try:
            run.prepare(resume_at)
        except Exception as error:  # the RED evidence names the refusal
            pytest.fail(
                f"admitted {result.status} mid-run; the run then stopped at prepare {resume_at}: "
                f"{getattr(error, 'code', type(error).__name__)}"
            )
        pytest.fail(f"admitted {result.status} mid-run; prepare {resume_at} still succeeded")
    assert result.code == code
    after = result.projection
    assert isinstance(after, ProductionWorkbenchProjection)
    assert after.workspace_revision == before.workspace_revision
    assert after.workspace_fingerprint == before.workspace_fingerprint
    entry = run.production._entries[run.handle]
    assert entry.automatic_plan is not None
    assert entry.workspace is run.authority.workspace


# G2: the control run, and the selection that waits for the assembly.
def test_control_run_completes_and_selection_waits_for_assembly(tmp_path: Path) -> None:
    run = _ManagedRun(tmp_path)
    assert "set_selection" in run.before_authorize.allowed_actions
    run.run_from(1)
    assert run.parent_state() == "succeeded"
    assert sorted(run.claims) == sorted(run.ids)

    succeeded = run.read()
    entry = run.production._entries[run.handle]
    assert entry.automatic_plan is not None
    assert "assemble_sequence" in succeeded.allowed_actions
    # No parent is live any more, so the manual edits are offered again.
    assert {"add_segment_from_context", "set_segment_relation"} <= set(succeeded.allowed_actions)

    refused = _select(run.production, succeeded, run.ids[2])
    if refused.status != 409:
        pytest.fail(
            f"admitted {refused.status} after success; Assemble then offered: "
            f"{'assemble_sequence' in run.read().allowed_actions}"
        )
    assert refused.code == "assembly_pending"
    assert "set_selection" not in succeeded.allowed_actions
    assert isinstance(refused.projection, ProductionWorkbenchProjection)
    assert refused.projection.workspace_revision == succeeded.workspace_revision
    runtime = entry.assembly_runtime
    assert entry.automatic_plan is not None and runtime is not None
    assert "assemble_sequence" in run.read().allowed_actions


# G3: each point at which a click stranded the run.
@pytest.mark.parametrize(
    "point", ["after_bind_1", "after_complete_1", "between_prepare_and_bind_2"]
)
def test_selection_is_withheld_at_each_click_point_and_the_run_completes(
    tmp_path: Path, point: str
) -> None:
    run = _ManagedRun(tmp_path)
    run.prepare(1)
    assert run.bind(1) == "active"

    def click(resume_at: int) -> None:
        before = run.read()
        _refused_while_live(
            run, _select(run.production, before, run.ids[2]), before, resume_at=resume_at
        )
        assert "set_selection" not in before.allowed_actions

    if point == "after_bind_1":
        click(2)
    run.finish(1)
    if point == "after_complete_1":
        click(2)
    run.prepare(2)
    if point == "between_prepare_and_bind_2":
        before = run.read()
        result = _select(run.production, before, run.ids[2])
        if result.status != 409:
            state = run.bind(2)
            pytest.fail(f"admitted {result.status} mid-run; bind 2 left the parent {state}")
        _refused_while_live(run, result, before, resume_at=2)
        assert "set_selection" not in before.allowed_actions
    assert run.bind(2) == "active"
    run.finish(2)
    run.child(3)
    assert run.parent_state() == "succeeded"
    assert sorted(run.claims) == sorted(run.ids)


# G4: an authorized parent, not yet started, already depends on the plan.
def test_authorized_parent_withholds_selection(tmp_path: Path) -> None:
    run = _ManagedRun(tmp_path, start=False)
    before = run.read()
    result = _select(run.production, before, run.ids[2])
    if result.status != 409:
        pytest.fail(f"admitted {result.status} while the parent was authorized")
    _refused_while_live(run, result, before, resume_at=1)
    assert "set_selection" not in before.allowed_actions
    run.start()
    run.run_from(1)
    assert run.parent_state() == "succeeded"


# G6: a paused parent still needs the plan; cancel and cleanup free the selection.
def test_paused_failure_withholds_selection_until_cancel_cleans_up(tmp_path: Path) -> None:
    run = _ManagedRun(tmp_path)
    run.child(1)
    run.prepare(2)
    # An observation whose frame count the coordinator refuses pauses the parent as failed.
    assert run.bind(2, frame_drift=1) == "paused_failure"
    before = run.read()
    result = _select(run.production, before, run.ids[2])
    if result.status != 409:
        pytest.fail(f"admitted {result.status} while the parent was paused")
    assert result.code == "workspace_sequence_live"
    assert "set_selection" not in before.allowed_actions

    cancelled = run.service.cancel(run.mutation("selection.cancel"))
    run.revision = cancelled.revision
    assert cancelled.state.value == "cancelled"
    entry = run.service._entry
    assert entry is not None
    assert ManagedSequenceService._can_retire(entry)
    freed = run.read()
    assert "set_selection" in freed.allowed_actions
    assert _select(run.production, freed, run.ids[2]).status == 200


# G12a-e: each manual edit is withheld while the parent is live, then offered again.
def _edit_payload(
    edit: str, run: _ManagedRun, projection: ProductionWorkbenchProjection
) -> dict[str, object]:
    first, second, third = run.ids
    payload: dict[str, object] = {
        "workspace_handle": run.handle,
        "expected_workspace_revision": projection.workspace_revision,
        "expected_workspace_fingerprint": projection.workspace_fingerprint,
    }
    if edit == "add_segment_from_context":
        payload.update(
            context_workspace_handle=_context_handle(run),
            relation="independent",
            predecessor_segment_id=None,
        )
    elif edit == "replace_segment_from_context":
        payload.update(segment_id=third, context_workspace_handle=_context_handle(run))
    elif edit == "delete_segment":
        payload.update(segment_id=third)
    elif edit == "reorder_segments":
        # The cut plan's segments name no predecessor, so this order is valid in any state.
        payload.update(segment_ids=[third, first, second])
    elif edit == "set_segment_relation":
        payload.update(segment_id=third, relation="cut", predecessor_segment_id=None)
    return payload


def _context_handle(run: _ManagedRun) -> str:
    handle = getattr(run.production, "_test_context_handle", None)
    assert isinstance(handle, str)
    return handle


@pytest.fixture
def _context_capture(monkeypatch: pytest.MonkeyPatch) -> None:
    """Keep the Context source the planning environment published; add and replace name it."""

    import test_degraded_continuation_join as degraded

    def capturing(*args: Any, **kwargs: Any) -> Any:
        result = environment(*args, **kwargs)
        production = result[2]
        context_handle = result[3].workspace_id
        monkeypatch.setattr(production, "_test_context_handle", context_handle, raising=False)
        return result

    monkeypatch.setattr(degraded, "environment", capturing)


@pytest.mark.usefixtures("_context_capture")
@pytest.mark.parametrize("edit", EDITS)
def test_manual_edit_is_withheld_while_live_and_offered_after(tmp_path: Path, edit: str) -> None:
    # The reorder gate (G12d) needs a plan with a valid reorder; the cut plan has one.
    run = _ManagedRun(tmp_path, joined=(edit != "reorder_segments"))
    run.child(1)
    before = run.read()
    result = run.production.dispatch(
        {
            "schema": PRODUCTION_ACTION_SCHEMA,
            "request_id": f"selection.edit.{edit}",
            "action": edit,
            "payload": _edit_payload(edit, run, before),
        }
    )
    _refused_while_live(run, result, before, resume_at=2)
    assert edit not in before.allowed_actions
    run.run_from(2)
    assert run.parent_state() == "succeeded"
    assert edit in run.read().allowed_actions


# G7: every way out of the window between success and assembly.
@pytest.fixture
def ready_assembly(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> tuple[ProductionWorkspaceRegistry, ProductionWorkbenchProjection, list[Callable[[], None]]]:
    registry, ready, callbacks, _receipts = _assembly_store_backed_publication(
        tmp_path, monkeypatch
    )
    return registry, ready, callbacks


def _first_segment(projection: ProductionWorkbenchProjection) -> str:
    return projection.segments[0].segment_id


def test_window_refuses_selection_and_keeps_assemble(
    ready_assembly: tuple[ProductionWorkspaceRegistry, ProductionWorkbenchProjection, Any],
) -> None:
    registry, ready, _callbacks = ready_assembly
    assert "assemble_sequence" in ready.allowed_actions
    assert "set_selection" not in ready.allowed_actions
    entry = registry._entries[ready.workspace_handle]
    plan, runtime = entry.automatic_plan, entry.assembly_runtime
    refused = _select(registry, ready, _first_segment(ready))
    assert (refused.status, refused.code) == (409, "assembly_pending")
    assert isinstance(refused.projection, ProductionWorkbenchProjection)
    assert refused.projection.workspace_revision == ready.workspace_revision
    assert entry.automatic_plan is plan and entry.assembly_runtime is runtime
    assert "assemble_sequence" in _assembly_read(registry, ready).allowed_actions


def test_window_ends_when_assembly_succeeds(
    ready_assembly: tuple[ProductionWorkspaceRegistry, ProductionWorkbenchProjection, Any],
) -> None:
    registry, ready, callbacks = ready_assembly
    planned = registry.dispatch(_assemble_action(ready, "selection.assemble")).projection
    assert isinstance(planned, ProductionWorkbenchProjection)
    assert "set_selection" not in planned.allowed_actions
    running = _select(registry, planned, _first_segment(planned), "selection.while.assembling")
    assert (running.status, running.code) == (409, "assembly_pending")
    callbacks.pop()()
    succeeded = _assembly_read(registry, ready)
    assert succeeded.assembly.state == "succeeded"
    assert "set_selection" in succeeded.allowed_actions
    selected = _select(registry, succeeded, _first_segment(succeeded), "selection.after.assembly")
    assert selected.status == 200
    after = selected.projection
    assert isinstance(after, ProductionWorkbenchProjection)
    assert after.assembly.state == "succeeded"
    assert after.assembly.assembly_job_id == succeeded.assembly.assembly_job_id


@pytest.mark.parametrize("ending", ["cancelled", "failed"])
def test_window_ends_when_assembly_is_cancelled_or_fails(
    ready_assembly: tuple[ProductionWorkspaceRegistry, ProductionWorkbenchProjection, Any],
    monkeypatch: pytest.MonkeyPatch,
    ending: str,
) -> None:
    registry, ready, callbacks = ready_assembly
    planned = registry.dispatch(_assemble_action(ready, "selection.assemble")).projection
    assert isinstance(planned, ProductionWorkbenchProjection)
    if ending == "cancelled":
        # The way out for a user who does not want the film: start Assemble, then cancel it.
        cancelling = registry.dispatch(
            _assembly_cancel_or_retry_action(
                planned, "selection.cancel.assembly", "cancel_assembly"
            )
        ).projection
        assert isinstance(cancelling, ProductionWorkbenchProjection)
        assert cancelling.assembly.state == "cancelling"
        assert "set_selection" not in cancelling.allowed_actions
    else:

        def fail_execution(**_kwargs: object) -> Any:
            raise M26ProductionAssemblyError("synthetic_execution_failure")

        monkeypatch.setattr(
            production_workspace_module, "execute_m26_production_assembly", fail_execution
        )
    callbacks.pop()()
    failed = _assembly_read(registry, ready)
    assert failed.assembly.state == "failed"
    assert "set_selection" in failed.allowed_actions
    assert (
        _select(registry, failed, _first_segment(failed), "selection.after.failure").status == 200
    )


def test_no_media_runtime_never_withholds_selection(tmp_path: Path) -> None:
    _context, _proposal, registry, imported, _authority, sequence, receipts = _assembly_subject(
        SegmentationPolicyV1.FIXED_15
    )
    ready = registry.replace_generation_authority(
        imported.workspace_handle,
        expected_workspace_revision=imported.workspace_revision,
        expected_workspace_fingerprint=imported.workspace_fingerprint,
        expected_sequence_state_fingerprint=None,
        generation_sequence=sequence,
        artifact_receipts=receipts,
        artifact_store=PrivateSegmentArtifactStore(tmp_path / "artifacts", clock_ms=lambda: 2_000),
    )
    assert ready.assembly.capability_fingerprint is None
    assert "set_selection" in ready.allowed_actions
    assert _select(registry, ready, _first_segment(ready)).status == 200


def test_an_edit_after_success_ends_the_window(
    ready_assembly: tuple[ProductionWorkspaceRegistry, ProductionWorkbenchProjection, Any],
) -> None:
    registry, ready, _callbacks = ready_assembly
    assert "delete_segment" in ready.allowed_actions
    deleted = registry.dispatch(
        {
            "schema": PRODUCTION_ACTION_SCHEMA,
            "request_id": "selection.delete.after.success",
            "action": "delete_segment",
            "payload": {
                "workspace_handle": ready.workspace_handle,
                "expected_workspace_revision": ready.workspace_revision,
                "expected_workspace_fingerprint": ready.workspace_fingerprint,
                "segment_id": ready.segments[-1].segment_id,
            },
        }
    ).projection
    assert isinstance(deleted, ProductionWorkbenchProjection)
    assert "set_selection" in deleted.allowed_actions
    assert "assemble_sequence" not in deleted.allowed_actions


def test_release_is_still_admitted_in_the_window(
    ready_assembly: tuple[ProductionWorkspaceRegistry, ProductionWorkbenchProjection, Any],
) -> None:
    registry, ready, _callbacks = ready_assembly
    released = registry.dispatch(
        {
            "schema": PRODUCTION_ACTION_SCHEMA,
            "request_id": "selection.release.in.window",
            "action": "release_workspace",
            "payload": {
                "workspace_handle": ready.workspace_handle,
                "expected_workspace_revision": ready.workspace_revision,
                "expected_workspace_fingerprint": ready.workspace_fingerprint,
            },
        }
    )
    assert released.status == 204


def test_a_refused_selection_builds_no_second_runtime(
    ready_assembly: tuple[ProductionWorkspaceRegistry, ProductionWorkbenchProjection, Any],
) -> None:
    registry, ready, _callbacks = ready_assembly
    entry = registry._entries[ready.workspace_handle]
    runtime = entry.assembly_runtime
    assert runtime is not None
    calls: list[object] = []
    provider = registry._assembly_runtime_provider
    assert provider is not None

    def counting(store: Any) -> Any:
        calls.append(store)
        return provider(store)

    registry._assembly_runtime_provider = counting
    refused = _select(registry, ready, _first_segment(ready))
    assert refused.status == 409
    _assembly_read(registry, ready)
    assert calls == []
    assert entry.assembly_runtime is runtime


# G5: the core builder withholds exactly the named actions, and only when asked.
def test_builder_withholds_exactly_the_named_actions() -> None:
    production, handle, _authority = _plan()
    workspace = production._entries[handle].workspace
    default = build_production_workbench_projection(workspace, workspace_handle=handle)
    without_selection = build_production_workbench_projection(
        workspace, workspace_handle=handle, selection_available=False
    )
    without_edits = build_production_workbench_projection(
        workspace, workspace_handle=handle, edits_available=False
    )
    assert set(default.allowed_actions) - set(without_selection.allowed_actions) == {
        "set_selection"
    }
    # Release goes with the manual edits: between two children it strands the run like any edit.
    assert set(default.allowed_actions) - set(without_edits.allowed_actions) == {
        *MANUAL_EDIT_ACTIONS,
        "release_workspace",
    }
    assert MANUAL_EDIT_ACTIONS == frozenset(EDITS)
    with pytest.raises(ProductionWorkbenchProjectionError, match="invalid_allowed_actions"):
        build_production_workbench_projection(
            workspace,
            workspace_handle=handle,
            selection_available=1,  # type: ignore[arg-type]
        )


# G8: the composition binds the parent's probe into Production, once.
def test_composition_binds_the_parent_probe_once() -> None:
    production, handle, _authority = _plan()
    service = build_managed_sequence_service(
        production_registry=production, coordinator=_Coordinator()
    )
    assert production._managed_parent_probe == service.workspace_holds_live_parent
    assert production._managed_parent_live(handle) is False
    with pytest.raises(ProductionWorkbenchError, match="managed_parent_probe_bound"):
        build_managed_sequence_service(production_registry=production, coordinator=_Coordinator())
    fresh, _fresh_handle, _fresh_authority = _plan()
    with pytest.raises(ProductionWorkbenchError, match="managed_parent_probe_invalid"):
        fresh.bind_managed_parent_probe(None)  # type: ignore[arg-type]


# G9: the probe takes no service lock, so a waiting prepare cannot deadlock with it.
def test_live_probe_answers_while_the_service_lock_is_held(tmp_path: Path) -> None:
    run = _ManagedRun(tmp_path)
    answers: list[bool] = []
    with run.service._lock:
        reader = threading.Thread(
            target=lambda: answers.append(run.service.workspace_holds_live_parent(run.handle)),
            daemon=True,
        )
        reader.start()
        reader.join(timeout=2.0)
        # Read inside the lock: a probe that waited for it would finish only after release.
        finished_under_lock = not reader.is_alive()
        answered_under_lock = list(answers)
    assert finished_under_lock
    assert answered_under_lock == [True]


# G13: between two children no child is live, so only the parent keeps its workspace.
def _release(run: _ManagedRun, request_id: str) -> ProductionDispatchResult:
    projection = run.read()
    return run.production.dispatch(
        {
            "schema": PRODUCTION_ACTION_SCHEMA,
            "request_id": request_id,
            "action": "release_workspace",
            "payload": {
                "workspace_handle": run.handle,
                "expected_workspace_revision": projection.workspace_revision,
                "expected_workspace_fingerprint": projection.workspace_fingerprint,
            },
        }
    )


def test_release_is_withheld_between_children_and_the_run_completes(tmp_path: Path) -> None:
    run = _ManagedRun(tmp_path)
    run.child(1)
    before = run.read()
    result = _release(run, "selection.release.between")
    _refused_while_live(run, result, before, resume_at=2)
    assert "release_workspace" not in before.allowed_actions
    run.run_from(2)
    assert run.parent_state() == "succeeded"
    assert "release_workspace" in run.read().allowed_actions


def test_release_of_a_paused_parent_waits_for_cancel(tmp_path: Path) -> None:
    run = _ManagedRun(tmp_path)
    run.child(1)
    run.prepare(2)
    assert run.bind(2, frame_drift=1) == "paused_failure"
    assert _release(run, "selection.release.paused").code == "workspace_sequence_live"
    cancelled = run.service.cancel(run.mutation("selection.cancel"))
    run.revision = cancelled.revision
    assert _release(run, "selection.release.cancelled").status == 204


def test_a_live_parent_keeps_its_workspace_past_the_idle_expiry(tmp_path: Path) -> None:
    run = _ManagedRun(tmp_path)
    run.child(1)
    idle = run.production._clock() + run.production._ttl_seconds + 1.0
    run.production._clock = lambda: idle
    assert run.read().workspace_handle == run.handle
    run.run_from(2)
    assert run.parent_state() == "succeeded"
