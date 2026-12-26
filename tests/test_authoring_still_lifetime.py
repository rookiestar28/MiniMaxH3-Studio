"""A still reference's copy lives as long as the workspace that holds it."""

from __future__ import annotations

import threading
from types import SimpleNamespace
from typing import Any

import pytest
from test_m25_authoring_initialization import action, initialize, insert_image_clip
from test_sidebar_workspace_adapter import _authority

from comfyui_h3_context.adapters import authoring_source_binding as binding
from comfyui_h3_context.adapters.authoring_generated_source import (
    CompositeAuthoringSourceBindingReceipt,
)
from comfyui_h3_context.adapters.authoring_image_source import ImageSourcePool
from comfyui_h3_context.adapters.comfyui_authoring_workspace import AuthoringWorkspaceRegistry
from comfyui_h3_context.adapters.comfyui_sidebar_workspace import (
    SidebarAuthoringSeed,
    SidebarAuthoringSource,
    SidebarAuthoringWorkspaceClaim,
    SidebarWorkspaceRegistry,
)
from comfyui_h3_context.context_request_nodes import H3ReferenceRegistryNode
from comfyui_h3_context.core import SidebarWorkspaceProjection
from comfyui_h3_context.core.canonical import canonical_fingerprint
from comfyui_h3_context.core.contracts import MediaKind, TaskMode


def still_workspace(
    monkeypatch: pytest.MonkeyPatch, now: list[float], *, pictures: int = 1, **pool_limits: int
) -> tuple[
    AuthoringWorkspaceRegistry,
    dict[str, Any],
    binding.AuthoringSourceBindingReceipt,
    ImageSourcePool,
]:
    torch = pytest.importorskip("torch")
    pool = ImageSourcePool(clock=lambda: now[0], **pool_limits)
    store = binding.ProcessLocalAuthoringSourceBindingStore(
        factory=binding.RuntimeComfySourceFactory(image_pool=pool), clock=lambda: now[0]
    )
    monkeypatch.setattr(binding, "_PROCESS_BINDINGS", store)
    images = [torch.full((1, 2, 2, 3), float(index)) for index in range(pictures)]
    registry = H3ReferenceRegistryNode().build_registry(
        images=images[0] if pictures == 1 else images
    )[0]
    receipt = store.claim(registry)
    assert receipt is not None
    seed = SidebarAuthoringSeed(
        source_id="report-still",
        task_mode=TaskMode.I2VA if pictures == 1 else TaskMode.REF2VA,
        registry_fingerprint=canonical_fingerprint({"registry": "still"}),
        sources=tuple(
            SidebarAuthoringSource(
                asset_id=f"image_{number}",
                kind=MediaKind.IMAGE,
                duration_milliseconds=None,
                paired_video_id=None,
                connection_order=number,
                identity_fingerprint=canonical_fingerprint({"asset": f"image_{number}"}),
            )
            for number in range(1, pictures + 1)
        ),
    )
    workspace = AuthoringWorkspaceRegistry(
        workspace_claim=lambda _: SidebarAuthoringWorkspaceClaim(seed, receipt),
        clock=lambda: now[0],
    )
    created = workspace.dispatch(
        action("create", "create_authoring_workspace", context_workspace_handle="context-still")
    )
    assert created.body is not None
    return workspace, created.body, receipt, pool


def pixels(receipt: binding.AuthoringSourceBindingReceipt) -> bytes:
    """What a tile, the monitor and the export read."""

    source: Any = binding.claim_transferred_authoring_source(receipt, "image_1")
    data: bytes = source.read_bytes()
    return data


def use(workspace: AuthoringWorkspaceRegistry, projection: dict[str, Any], request: str) -> None:
    result = workspace.dispatch(
        action(request, "read_projection", workspace_handle=projection["workspace_handle"])
    )
    assert result.status == 200


def test_a_still_in_use_is_still_there_for_preview_after_its_first_lifetime(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    now = [1.0]
    workspace, projection, receipt, _pool = still_workspace(monkeypatch, now)
    assert workspace.dispatch(initialize(projection)).status == 200
    before = pixels(receipt)
    now[0] = 800.0
    use(workspace, projection, "read-800")
    now[0] = 902.0
    assert pixels(receipt) == before


def test_a_still_in_use_can_still_be_exported_after_its_first_lifetime(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    now = [1.0]
    workspace, projection, _receipt, _pool = still_workspace(monkeypatch, now)
    initialized = workspace.dispatch(initialize(projection))
    assert initialized.body is not None
    body: dict[str, Any] = initialized.body
    handle = projection["workspace_handle"]
    insert_image_clip(workspace, body["authoring"], request_id="put", clip_id="still")
    now[0] = 800.0
    use(workspace, projection, "read-800")
    now[0] = 902.0
    workspace.prepare_render_plan(handle).confirm_currentness()


def test_an_unused_workspace_still_gives_the_bytes_back(monkeypatch: pytest.MonkeyPatch) -> None:
    now = [1.0]
    workspace, projection, receipt, pool = still_workspace(monkeypatch, now)
    assert workspace.dispatch(initialize(projection)).status == 200
    assert pool.live_bytes == 48
    now[0] = 902.0
    assert pool.live_bytes == 0
    with pytest.raises(binding.AuthoringSourceBindingError, match="source_stale"):
        pixels(receipt)
    # A later use does not bring an expired copy back.
    receipt.renew()
    assert pool.live_bytes == 0


def test_renewal_adds_no_bytes_and_the_pool_limit_holds(monkeypatch: pytest.MonkeyPatch) -> None:
    torch = pytest.importorskip("torch")
    now = [1.0]
    workspace, projection, _receipt, pool = still_workspace(monkeypatch, now, max_bytes=160)
    now[0] = 800.0
    use(workspace, projection, "read-800")
    now[0] = 902.0
    assert pool.live_bytes == 48
    with pytest.raises(binding.AuthoringSourceBindingError, match="image_capacity"):
        pool.capture(torch.zeros((1, 2, 2, 3)))
    handle = projection["workspace_handle"]
    released = workspace.dispatch(action("bye", "release_workspace", workspace_handle=handle))
    assert released.status == 204
    assert pool.live_bytes == 0


def test_a_still_behind_a_transition_or_an_import_is_renewed_too(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """The editor then holds the composite receipt, not the Context's."""

    now = [1.0]
    workspace, projection, receipt, pool = still_workspace(monkeypatch, now)
    generated: Any = SimpleNamespace(release=lambda: None)
    composite = CompositeAuthoringSourceBindingReceipt(receipt, {"generated_1": generated})
    composite.activate()
    workspace._entries[projection["workspace_handle"]].source_binding = composite
    now[0] = 800.0
    use(workspace, projection, "read-800")
    now[0] = 902.0
    assert pool.live_bytes == 48


def test_a_request_does_not_wait_for_the_lock_an_export_holds(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    now = [1.0]
    workspace, projection, receipt, _pool = still_workspace(monkeypatch, now)
    held, done = threading.Event(), threading.Event()

    def export() -> None:
        # What `acquire_render_job_sources` holds while it asks for the workspace's lock.
        with receipt._lifecycle_lock:
            held.set()
            done.wait(30)

    holder = threading.Thread(target=export, daemon=True)
    holder.start()
    assert held.wait(5)
    request = threading.Thread(target=use, args=(workspace, projection, "read-held"), daemon=True)
    request.start()
    request.join(5)
    waiting = request.is_alive()
    done.set()
    holder.join(5)
    request.join(5)
    assert not waiting


def test_a_renewal_after_release_revives_nothing(monkeypatch: pytest.MonkeyPatch) -> None:
    now = [1.0]
    _workspace, _projection, receipt, pool = still_workspace(monkeypatch, now)
    receipt.release()
    receipt.renew()
    assert pool.live_bytes == 0


def test_a_picture_that_was_never_placed_does_not_stop_the_export(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A render confirms every source of the history, placed or not."""

    now = [1.0]
    workspace, projection, _receipt, pool = still_workspace(monkeypatch, now, pictures=2)
    initialized = workspace.dispatch(initialize(projection))
    assert initialized.body is not None
    body: dict[str, Any] = initialized.body
    handle = projection["workspace_handle"]
    # `image_1` goes on the timeline; `image_2` stays in the asset bin.
    insert_image_clip(workspace, body["authoring"], request_id="put", clip_id="still")
    now[0] = 800.0
    use(workspace, projection, "read-800")
    now[0] = 902.0
    assert pool.live_bytes == 96
    workspace.prepare_render_plan(handle).confirm_currentness()


def test_a_renewal_does_not_revive_a_copy_whose_time_ran_out(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    now = [1.0]
    _workspace, _projection, receipt, pool = still_workspace(monkeypatch, now)
    now[0] = 902.0
    # Nothing has looked at the pool since, so the expired copy is still in it.
    receipt.renew()
    assert pool.live_bytes == 0


def still_sidebar(
    monkeypatch: pytest.MonkeyPatch, now: list[float]
) -> tuple[SidebarWorkspaceRegistry, SidebarWorkspaceProjection, ImageSourcePool]:
    """A sidebar workspace that still holds the Context's picture, as before Start authoring."""

    torch = pytest.importorskip("torch")
    pool = ImageSourcePool(clock=lambda: now[0])
    store = binding.ProcessLocalAuthoringSourceBindingStore(
        factory=binding.RuntimeComfySourceFactory(image_pool=pool), clock=lambda: now[0]
    )
    monkeypatch.setattr(binding, "_PROCESS_BINDINGS", store)
    registry = H3ReferenceRegistryNode().build_registry(images=torch.zeros((1, 2, 2, 3)))[0]
    receipt = store.claim(registry)
    assert receipt is not None
    report, wiring, correlation = _authority()
    sidebar = SidebarWorkspaceRegistry(clock=lambda: now[0], source_binding_claim=lambda _: receipt)
    return sidebar, sidebar.publish(report, wiring, correlation), pool


def test_reading_a_sidebar_workspace_renews_its_still(monkeypatch: pytest.MonkeyPatch) -> None:
    now = [1.0]
    sidebar, published, pool = still_sidebar(monkeypatch, now)
    now[0] = 800.0
    sidebar.get(published.workspace_id)
    now[0] = 902.0
    assert pool.live_bytes == 48


def test_an_action_on_a_sidebar_workspace_renews_its_still(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    now = [1.0]
    sidebar, published, pool = still_sidebar(monkeypatch, now)
    now[0] = 800.0
    sidebar.dispatch(
        {
            "schema": "h3.context.sidebar.action.v2",
            "workspace_id": published.workspace_id,
            "expected_revision": published.report_revision,
            "expected_report_fingerprint": published.report_fingerprint,
            "action": "export",
            "payload": {},
        }
    )
    now[0] = 902.0
    assert pool.live_bytes == 48


def test_the_hand_over_to_the_editor_renews_the_still(monkeypatch: pytest.MonkeyPatch) -> None:
    now = [1.0]
    sidebar, published, pool = still_sidebar(monkeypatch, now)
    now[0] = 800.0
    claim = sidebar.claim_authoring_workspace(published.workspace_id)
    assert claim.source_binding is not None
    now[0] = 902.0
    assert pool.live_bytes == 48


def test_an_unused_sidebar_workspace_still_gives_the_bytes_back(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    now = [1.0]
    _sidebar, _published, pool = still_sidebar(monkeypatch, now)
    assert pool.live_bytes == 48
    now[0] = 902.0
    assert pool.live_bytes == 0
