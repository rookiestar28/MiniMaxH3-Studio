"""One server process must keep admitting managed films, up to the longest plan the product allows.

Real registries, coordinator and managed service; only the host and codec inspection are doubles.
"""

from __future__ import annotations

from dataclasses import replace
from pathlib import Path
from typing import Any

import pytest
import test_managed_generation_publication_bridge as bridge_module
from test_m23_15_sequence_coordinator import _action, _managed_start_resource_request
from test_m26_03_context_materializer import _proposal
from test_managed_generation_publication_bridge import _PublicationBridge
from test_production_import import _request

from comfyui_h3_context.adapters.comfyui_production_workspace import ProductionWorkspaceRegistry
from comfyui_h3_context.adapters.comfyui_sequence_coordinator import ObservedVideoArtifact
from comfyui_h3_context.adapters.managed_sequence_service import ManagedPreparedGraphObservationV1
from comfyui_h3_context.core.sequence_continuation import (
    JOIN_CONTINUATION_V1,
    lattice_generation_frames,
)


class _Process:
    """Films made one after another by one server: every registry and the service are shared."""

    def __init__(self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
        self.tmp_path = tmp_path
        self.monkeypatch = monkeypatch
        self.tag = "film0"
        self.parts: tuple[int, ...] = ()
        self.frames = 0
        self.output: Path | None = None
        self.films = 0
        self.registry_type = ProductionWorkspaceRegistry
        self._share("SidebarWorkspaceRegistry", max_entries=64, ttl_seconds=600)
        self._share("ProductionWorkspaceRegistry")
        self._share("SequenceCoordinatorRegistry")
        self._share("build_managed_sequence_service")
        self._tag_requests()
        self._double_the_host()

    def _share(self, name: str, **overrides: Any) -> None:
        real = getattr(bridge_module, name)
        made: list[Any] = []

        def shared(*args: Any, **values: Any) -> Any:
            if not made:
                made.append(real(*args, **{**values, **overrides}))
            return made[0]

        self.monkeypatch.setattr(bridge_module, name, shared)

    def _tag_requests(self) -> None:
        """The bridge names its requests by child index; a second film must not replay the first."""

        for name in (
            "AuthorizeManagedSequenceRequestV1",
            "StartManagedSequenceRequestV1",
            "PrepareManagedSequenceChildRequestV1",
            "BindManagedSequenceChildRequestV1",
        ):
            real_request = getattr(bridge_module, name)
            self.monkeypatch.setattr(
                bridge_module,
                name,
                lambda _real=real_request, **values: _real(
                    **{**values, "request_id": f"{self.tag}.{values['request_id']}"}
                ),
            )
        real_action = _action
        self.monkeypatch.setattr(
            bridge_module,
            "_action",
            lambda request_id, action, payload: real_action(
                f"{self.tag}.{request_id}", action, payload
            ),
        )
        real_import = _request
        self.monkeypatch.setattr(
            bridge_module,
            "_request",
            lambda *args: replace(real_import(*args), request_id=f"{self.tag}.import"),
        )
        registry_type = self.registry_type
        production_dispatch = registry_type.dispatch
        self.monkeypatch.setattr(
            registry_type,
            "dispatch",
            lambda registry, action: production_dispatch(
                registry,
                {**action, "request_id": f"{self.tag}.{action['request_id']}"}
                if str(action.get("request_id", "")).startswith("bridge.")
                else action,
            ),
        )
        real_mutation = _PublicationBridge.mutation
        self.monkeypatch.setattr(
            _PublicationBridge,
            "mutation",
            lambda film, request_id: real_mutation(film, f"{self.tag}.{request_id}"),
        )

    def _double_the_host(self) -> None:
        real_proposal = _proposal
        self.monkeypatch.setattr(
            bridge_module,
            "_proposal",
            lambda source, **_values: real_proposal(source, parts=self.parts),
        )
        real_observation = ManagedPreparedGraphObservationV1
        self.monkeypatch.setattr(
            bridge_module,
            "ManagedPreparedGraphObservationV1",
            type(
                "Observation",
                (),
                {
                    "from_wire": staticmethod(
                        lambda wire: real_observation.from_wire(
                            {**wire, "expected_frames": self.frames}
                        )
                    )
                },
            ),
        )
        real_artifact = ObservedVideoArtifact
        self.monkeypatch.setattr(
            bridge_module,
            "ObservedVideoArtifact",
            lambda kind, _shape: real_artifact(kind, (self.frames, 512, 512, 3)),
        )

    def film(self, parts: tuple[int, ...]) -> _PublicationBridge:
        self.tag = f"film{self.films}"
        self.films += 1
        self.parts = parts or (15, 15)
        self.frames = 362
        folder = self.tmp_path / self.tag
        folder.mkdir()
        film = _PublicationBridge(folder, self.monkeypatch)
        # The shared coordinator keeps the first film's output root.
        self.output = self.output or film.output
        film.output = self.output
        for index in range(len(parts)):
            manifest = film.manifests[index]
            segment = film.original.proposal.segments[index]
            seconds = manifest.duration.duration_milliseconds // 1000
            self.frames = (
                lattice_generation_frames(seconds, pinned=True) - segment.head_trim_frames
                if segment.join_policy == JOIN_CONTINUATION_V1
                else manifest.duration.frame_count
            )
            film.complete_child(index)
        return film


def test_films_made_one_after_another_do_not_use_up_the_coordinator(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    process = _Process(tmp_path, monkeypatch)
    for _ in range(3):
        assert process.film((15, 15)).parent.state.value == "succeeded"
    long_film = process.film((10,) * 6)
    assert long_film.parent.state.value == "succeeded"
    # Only the parent that has not been replaced may still hold a reservation.
    assert len(long_film.coordinator._managed_start_resources) == 1


@pytest.mark.parametrize("parts", [(6,) * 10, (4,) * 15], ids=["ten", "fifteen"])
def test_the_longest_plans_finish_in_a_new_process(
    parts: tuple[int, ...], tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # No earlier film here: above eight segments the artifact store reserves its whole quota, so a
    # stored artifact refuses such a plan for a reason this module does not cover.
    assert _Process(tmp_path, monkeypatch).film(parts).parent.state.value == "succeeded"


def _record_releases(film: _PublicationBridge, monkeypatch: pytest.MonkeyPatch) -> list[Any]:
    """Every release action the film sends, with the response it got."""

    sent: list[Any] = []
    real_dispatch = film.coordinator.dispatch

    def dispatch(action: Any) -> Any:
        result = real_dispatch(action)
        if action["action"] == "release_sequence":
            sent.append((action, result.response))
        return result

    monkeypatch.setattr(film.coordinator, "dispatch", dispatch)
    return sent


def _admit_another(film: _PublicationBridge, name: str) -> None:
    """The coordinator half of a later film's Start."""

    request = _managed_start_resource_request(2)
    film.coordinator.reserve_managed_sequence_resources(
        replace(request, parent_sequence_id=f"sequence.later.{name}")
    )


def test_a_later_admission_leaves_a_film_that_still_has_its_last_call(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    film = _Process(tmp_path, monkeypatch).film(())
    releases = _record_releases(film, monkeypatch)
    film.complete_child(0)
    film.complete_child(1, publish_terminal=False)

    _admit_another(film, "early")
    film.parent = film.service.record_terminal(film.last_terminal)

    assert film.parent.state.value == "succeeded"
    action, response = releases[-1]
    assert film.coordinator.dispatch(action).response == response


def test_a_retired_films_release_can_still_be_replayed_after_the_next_admission(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    process = _Process(tmp_path, monkeypatch)
    film = process.film(())
    releases = _record_releases(film, monkeypatch)
    film.complete_child(0)
    film.complete_child(1)

    _admit_another(film, "next")

    assert len(film.coordinator._managed_start_resources) == 1
    for action, response in tuple(releases):
        assert film.coordinator.dispatch(action).response == response


def test_admitting_a_parent_keeps_one_that_still_holds_its_resources(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    film = _Process(tmp_path, monkeypatch).film(())
    film.complete_child(0)

    _admit_another(film, "beside")

    assert len(film.coordinator._managed_start_resources) == 2
    film.complete_child(1)
    assert film.parent.state.value == "succeeded"
