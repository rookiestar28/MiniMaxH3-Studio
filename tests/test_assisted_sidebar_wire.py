"""what the Assisted sidebar action answers, handed to the browser codec.

Each side had written its own schema ids, so the sidebar refused every answer the server sent
while both sides' tests passed. The shared fixture
`frontend/tests/fixtures/assisted_sidebar_wire_cases.json` is this module's own output from the real
dispatch, and `frontend/tests/assistedSidebarWire.test.ts` decodes every case with the product
codec. Run this file as a script to rewrite the fixture after a deliberate wire change.
"""

from __future__ import annotations

import asyncio
import json
import sys
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parents[1]
# Run as a script, the checkout's own package must answer, never an installed copy.
sys.path.insert(0, str(ROOT))

from test_comfyui_assisted_draft import (  # noqa: E402
    _EVIDENCE,
    _QUALIFIED,
    SESSION_ID,
    Exchange,
    _report,
    _state,
)

from comfyui_h3_context.adapters.comfyui_provider_settings import (  # noqa: E402
    ProviderSettingsSessionRegistry,
)
from comfyui_h3_context.adapters.comfyui_sidebar_workspace import (  # noqa: E402
    SIDEBAR_ACTION_SCHEMA,
    SidebarWorkspaceRegistry,
    dispatch_assisted_sidebar_action,
)
from comfyui_h3_context.core import (  # noqa: E402
    ExecutionCorrelation,
    build_native_h3_wiring,
)
from comfyui_h3_context.core.prompt_model_provider import (  # noqa: E402
    ModelMetadata,
    QualifiedIdentityObservation,
    compute_endpoint_fingerprint,
)
from comfyui_h3_context.core.prompt_model_session import (  # noqa: E402
    DiscoveryCandidate,
    DiscoveryRejection,
)
from comfyui_h3_context.core.provider_settings import (  # noqa: E402
    ProviderSettingsIntent,
    ProviderSettingsState,
    ReadinessObservation,
)

FIXTURE = ROOT / "frontend" / "tests" / "fixtures" / "assisted_sidebar_wire_cases.json"

# Values that differ from run to run. Each replacement keeps the shape the codec checks; no schema
# id is ever rewritten.
_VOLATILE: dict[str, object] = {
    "proposal_id": "assist_" + "0" * 32,
    "action_id": "action_" + "0" * 32,
    "workspace_id": "workspace_fixture",
    "duration_ms": 0,
}


def _small_context_state() -> ProviderSettingsState:
    """The shipped state, with a model that declares it takes very little input."""

    state = _state()
    profile = _QUALIFIED
    candidate = DiscoveryCandidate(
        profile.model_id, DiscoveryRejection.ADMITTED, ModelMetadata(max_input_tokens=256)
    )
    state.record_candidates((candidate,))
    assert state.apply(ProviderSettingsIntent.SELECT_MODEL, {"model_id": profile.model_id}).accepted
    state.recheck(
        lambda _profile, _credential: ReadinessObservation(
            reachable=True,
            candidates=(candidate,),
            identity=QualifiedIdentityObservation(
                profile_id=profile.profile_id,
                model_id=profile.model_id,
                model_digest=_EVIDENCE.model_digest,
                qualification_sha256=_EVIDENCE.show_identity_sha256,
                endpoint_sha256=compute_endpoint_fingerprint(profile.endpoint),
                observed_at=1.0,
            ),
        )
    )
    return state


def _answer(exchange: Exchange, state_factory: Any = _state) -> dict[str, Any]:
    report = _report()
    providers = ProviderSettingsSessionRegistry(state_factory=state_factory)
    workspaces = SidebarWorkspaceRegistry(max_entries=2, ttl_seconds=60)
    workspace = workspaces.publish(
        report, build_native_h3_wiring(report), ExecutionCorrelation("prompt-route", "51")
    )
    action = {
        "schema": SIDEBAR_ACTION_SCHEMA,
        "workspace_id": workspace.workspace_id,
        "expected_revision": workspace.report_revision,
        "expected_report_fingerprint": workspace.report_fingerprint,
        "action": "optimize_prompt",
        "payload": {},
    }
    result = asyncio.run(
        dispatch_assisted_sidebar_action(
            action,
            SESSION_ID,
            workspace_registry=workspaces,
            provider_registry=providers,
            exchange_factory=lambda _settings: exchange,
        )
    )
    assert isinstance(result, dict)
    return result


def _stable(value: Any) -> Any:
    if isinstance(value, dict):
        return {
            key: _VOLATILE[key] if key in _VOLATILE else _stable(item)
            for key, item in value.items()
        }
    if isinstance(value, list | tuple):
        return [_stable(item) for item in value]
    return value


def wire_cases() -> dict[str, Any]:
    clean = _report().prompt_document.text
    cases = {
        "proposal": _answer(Exchange(clean)),
        "context_exceeded": _answer(Exchange(), _small_context_state),
        "repair_adopted": _answer(Exchange(clean + " contact sheet", clean)),
    }
    # Round trip through JSON: the browser reads the serialized form, not Python objects.
    sent: dict[str, Any] = _stable(json.loads(json.dumps(cases)))
    return sent


def test_wire_cases_are_the_servers_own_output() -> None:
    built = wire_cases()

    assert built["proposal"]["state"] == "proposal"
    assert built["proposal"]["execution"]["outcome"]["outcome_id"] == "prompt_model.ok"
    refused = built["context_exceeded"]
    assert refused["state"] == "failed" and refused["proposal"] is None
    assert refused["execution"]["outcome"]["outcome_id"] == "prompt_model.context_exceeded"
    parameters = refused["execution"]["outcome"]["parameters"]
    assert parameters["required_tokens"] > parameters["ceiling_tokens"] == 256
    adoption = built["repair_adopted"]["execution"]["draft"]["adoption"]
    assert adoption["adopted"] is True and adoption["failed_condition"] is None
    assert json.loads(FIXTURE.read_text(encoding="utf-8")) == built


if __name__ == "__main__":
    FIXTURE.write_text(
        json.dumps(wire_cases(), indent=2, ensure_ascii=False, sort_keys=True) + "\n",
        encoding="utf-8",
        newline="\n",
    )
    print(FIXTURE.name)
