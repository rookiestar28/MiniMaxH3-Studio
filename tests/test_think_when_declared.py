"""The local prompt assistant thinks when the model declares it (, 2026-12-12).

The assisted draft asks a local Ollama model to think only when the model's own readiness metadata
lists `thinking`; every other model keeps the request it got before. Only the final content is read,
and the reasoning text never reaches a record.
"""

from __future__ import annotations

import json
import unittest
from collections.abc import Mapping
from dataclasses import replace

from historical_prompt_model_fixtures import load_historical_catalog
from test_chosen_model_budget import request as remote_request
from test_comfyui_assisted_draft import (
    _EVIDENCE,
    MODEL_ID,
    SESSION_ID,
    _report,
)
from test_draft_structure import _without_first_heading
from test_local_prompt_model_wait import FakeClock, ResidentOllama, _ActionFixture

from comfyui_h3_context.adapters.comfyui_provider_settings import (
    ProviderSettingsSessionRegistry,
)
from comfyui_h3_context.core.prompt_model_budget import (
    ContextProfileLadder,
    ContextProfileStep,
    PromptModelWorkload,
    plan_prompt_model_request,
)
from comfyui_h3_context.core.prompt_model_dialects import RequestOptions, ollama_chat
from comfyui_h3_context.core.prompt_model_execution_budget import (
    chosen_model_budget,
    options_for_metadata,
)
from comfyui_h3_context.core.prompt_model_provider import (
    ModelChoice,
    ModelMetadata,
    PromptModelContractError,
    PromptModelQualificationState,
    QualifiedIdentityObservation,
    admit_egress_destination,
    compute_endpoint_fingerprint,
    read_ollama_choice_metadata,
)
from comfyui_h3_context.core.prompt_model_session import (
    DiscoveryCandidate,
    DiscoveryRejection,
    PromptModelMessage,
    PromptModelRole,
    PromptModelSessionRequest,
    build_request_payload,
)
from comfyui_h3_context.core.provider_settings import (
    ProviderSettingsIntent,
    ProviderSettingsState,
    ReadinessObservation,
)

THINKING = ModelMetadata(capabilities=("thinking",))
#: A recognisable string, so a leak of the reasoning text anywhere is found by a plain search.
REASONING = "REASONING-SENTINEL-the-model-thought-about-a-kite"


def _ollama_request(facts: ModelMetadata | None) -> PromptModelSessionRequest:
    profile = load_historical_catalog().profiles[0]
    decision = plan_prompt_model_request(
        capabilities=profile.capabilities,
        ladder=ContextProfileLadder((ContextProfileStep(32768, 1),)),
        workload=PromptModelWorkload(40, 0, 2, 0, 40, 2048),
        requested_step=0,
        available_memory_bytes=1,
    )
    assert decision.plan is not None
    return PromptModelSessionRequest(
        profile=profile,
        destination=admit_egress_destination(profile.family, profile.endpoint),
        plan=decision.plan,
        messages=(
            PromptModelMessage(PromptModelRole.SYSTEM, "Synthetic instruction."),
            PromptModelMessage(PromptModelRole.USER, "Synthetic content."),
        ),
        model=ModelChoice(profile.profile_id, MODEL_ID, "sha256:" + "a" * 64, 1.0, facts),
        base_output_tokens=2048,
    )


def _payload(request: PromptModelSessionRequest, options: RequestOptions) -> dict[str, object]:
    """The body the transport sends: options resolved against the metadata, then the budget."""

    decision = chosen_model_budget(request, options_for_metadata(request, options))
    assert decision.plan is not None
    return build_request_payload(replace(request, plan=decision.plan), options)


def _num_predict(payload: Mapping[str, object]) -> int:
    options = payload["options"]
    assert isinstance(options, Mapping)
    value = options["num_predict"]
    assert type(value) is int
    return value


class ThinkGateTests(unittest.TestCase):
    def test_a_model_that_lists_thinking_is_asked_to_think(self) -> None:
        # A1/A2. On the base the assisted draft's options give `think: false` for this model.
        payload = _payload(_ollama_request(THINKING), RequestOptions(ollama_think_on=True))
        self.assertIs(payload["think"], True)
        self.assertIn("format", payload, "the structured output stays on with thinking")

    def test_the_default_for_every_other_caller_is_unchanged(self) -> None:
        payload = _payload(_ollama_request(THINKING), RequestOptions())
        self.assertIs(payload["think"], False)

    def test_a_model_without_the_capability_gets_the_request_it_got_before(self) -> None:
        for label, facts in (
            ("no capabilities", ModelMetadata()),
            ("other capabilities", ModelMetadata(capabilities=("completion", "tools"))),
        ):
            with self.subTest(facts=label):
                request = _ollama_request(facts)
                self.assertEqual(
                    _payload(request, RequestOptions(ollama_think_on=True)),
                    _payload(request, RequestOptions()),
                )
                self.assertNotIn("think", _payload(request, RequestOptions(ollama_think_on=True)))

    def test_the_existing_reasoning_rules_stay_authoritative(self) -> None:
        for label, facts in (
            ("mandatory", ModelMetadata(capabilities=("thinking",), reasoning_mandatory=True)),
            (
                "control not supported",
                ModelMetadata(capabilities=("thinking",), reasoning_control_supported=False),
            ),
        ):
            with self.subTest(facts=label):
                request = _ollama_request(facts)
                self.assertEqual(
                    _payload(request, RequestOptions(ollama_think_on=True)),
                    _payload(request, RequestOptions()),
                )
                self.assertNotIn("think", _payload(request, RequestOptions(ollama_think_on=True)))

    def test_no_metadata_is_no_evidence(self) -> None:
        # A request without a model choice has no facts: `think: true` is never sent on its own.
        request = _ollama_request(None)
        self.assertEqual(
            _payload(request, RequestOptions(ollama_think_on=True)),
            _payload(request, RequestOptions()),
        )
        self.assertIsNot(_payload(request, RequestOptions(ollama_think_on=True)).get("think"), True)

    def test_the_name_of_the_model_decides_nothing(self) -> None:
        request = _ollama_request(ModelMetadata())
        renamed = replace(request, model=replace(request.model, model_id="qwen3.8:27b-q4_K_M"))  # type: ignore[type-var]
        self.assertNotIn("think", _payload(renamed, RequestOptions(ollama_think_on=True)))

    def test_another_family_ignores_the_request(self) -> None:
        remote = remote_request(THINKING)
        self.assertEqual(
            build_request_payload(remote, RequestOptions(ollama_think_on=True)),
            build_request_payload(remote, RequestOptions()),
        )

    def test_the_flag_is_a_checked_boolean_and_safe_leaves_it_off(self) -> None:
        for bad in (1, "yes", None):
            with self.subTest(bad=bad), self.assertRaises(PromptModelContractError):
                RequestOptions(ollama_think_on=bad)  # type: ignore[arg-type]
        self.assertIs(RequestOptions().ollama_think_on, False)
        self.assertIs(RequestOptions.safe().ollama_think_on, False)

    def test_rebuilding_options_carries_the_flag_and_the_keep_alive(self) -> None:
        # GUARD test: `options_for_metadata` builds a new RequestOptions field by field.
        request = _ollama_request(THINKING)
        rebuilt = options_for_metadata(
            request, RequestOptions(ollama_think_on=True, keep_alive_seconds=30)
        )
        self.assertIs(rebuilt.ollama_think_on, True)
        self.assertIs(rebuilt.ollama_think_off, False)
        self.assertEqual(rebuilt.keep_alive_seconds, 30)

    def test_a_thinking_call_has_room_for_the_reasoning_and_the_answer(self) -> None:
        # A3. The same 2048-token answer, with and without reasoning: a thinking call asks for the
        # headroom a reasoning-mandatory model already gets, a think-off call asks for nothing more.
        off = _num_predict(_payload(_ollama_request(THINKING), RequestOptions()))
        on = _num_predict(_payload(_ollama_request(THINKING), RequestOptions(ollama_think_on=True)))
        mandatory = _num_predict(
            _payload(
                _ollama_request(
                    ModelMetadata(capabilities=("thinking",), reasoning_mandatory=True)
                ),
                RequestOptions(),
            )
        )
        self.assertEqual(off, 2048)
        self.assertGreater(on, off)
        self.assertEqual(on, mandatory)
        # GUARD: the grant is clipped by the shipped profile's own output cap (and the safety margin
        # the planner keeps under it), so it is "more than think-off, never above the cap", not a
        # fixed +6144. A test that pinned +6144 would pass only on a profile that has room for it.
        ceiling = _ollama_request(THINKING).profile.capabilities.max_output_tokens
        self.assertLessEqual(on, ceiling)

    def test_a_model_that_publishes_the_control_still_gets_the_headroom(self) -> None:
        # GUARD test. A model whose `/api/show` publishes the thinking control (`values` holds both
        # true and false) is read by the product as `reasoning_mandatory=False` and
        # `reasoning_control_supported=True`. The budget used to treat "reasoning is not mandatory"
        # as "no headroom needed", so a thinking call on exactly such a model kept the 2048-token
        # limit for its reasoning AND its answer. Found by the A6 self-test, which showed
        # `num_predict` 2048 beside `think: true`. The facts come from the product's own parser,
        # not a hand-built stand-in.
        shown = {
            "details": {"family": "qwen", "parameter_size": "35B", "quantization_level": "Q4_K_M"},
            "model_info": {"qwen.context_length": 40960},
            "capabilities": ["completion", "thinking"],
            "thinking": {"values": [True, False]},
        }
        facts = read_ollama_choice_metadata(shown, "sha256:" + "a" * 64)
        self.assertIs(facts.reasoning_mandatory, False)
        self.assertIs(facts.reasoning_control_supported, True)
        request = _ollama_request(facts)
        off = _num_predict(_payload(request, RequestOptions()))
        on_payload = _payload(request, RequestOptions(ollama_think_on=True))
        self.assertIs(on_payload["think"], True)
        self.assertGreater(_num_predict(on_payload), off)
        # And a call that is NOT asked to think keeps the budget it had.
        self.assertEqual(off, 2048)


class ReasoningTextTests(unittest.TestCase):
    def _response(self, with_reasoning: bool) -> dict[str, object]:
        message: dict[str, object] = {
            "role": "assistant",
            "content": json.dumps({"schema": "h3.prompt_model.draft_json.v1", "prompt_text": "ok"}),
        }
        if with_reasoning:
            message["thinking"] = REASONING
        return {"model": MODEL_ID, "done": True, "done_reason": "stop", "message": message}

    def test_only_the_final_content_is_read(self) -> None:
        # A4 at the dialect: the draft is the same with and without a reasoning field.
        plain = ollama_chat.read(self._response(False), MODEL_ID)
        thought = ollama_chat.read(self._response(True), MODEL_ID)
        self.assertEqual(plain, thought)
        self.assertNotIn(REASONING, repr(thought))


def _state_with(facts: ModelMetadata) -> ProviderSettingsState:
    """`test_comfyui_assisted_draft._state`, but the discovered model carries these facts."""

    profile = load_historical_catalog().profiles[0]
    assert profile.qualification_state is PromptModelQualificationState.QUALIFIED
    candidate = DiscoveryCandidate(profile.model_id, DiscoveryRejection.ADMITTED, facts)
    state = ProviderSettingsState(profiles=(profile,))
    assert state.apply(
        ProviderSettingsIntent.SELECT_PROFILE, {"profile_id": profile.profile_id}
    ).accepted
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


class ThinkingOllama(ResidentOllama):
    """A resident Ollama whose every content answer also carries a reasoning field."""

    def request(
        self,
        method: str,
        path: str,
        payload: Mapping[str, object] | None = None,
        *,
        timeout_seconds: float | None = None,
    ) -> Mapping[str, object]:
        response = super().request(method, path, payload, timeout_seconds=timeout_seconds)
        if path == "/api/chat" and payload is not None and payload["messages"] != []:
            message = response["message"]
            assert isinstance(message, Mapping)
            return {**response, "message": {**message, "thinking": REASONING}}
        return response


class _ThinkingFixture(_ActionFixture):
    facts: ModelMetadata = THINKING

    def setUp(self) -> None:
        self.report = _report()
        self.registry = ProviderSettingsSessionRegistry(
            state_factory=lambda: _state_with(self.facts)
        )
        decision = self.registry.begin_assisted_execution(SESSION_ID)
        assert decision.lease is not None
        self.lease = decision.lease
        self.clock = FakeClock()


class ThinkingActionTests(_ThinkingFixture):
    """The whole assisted action, against a resident Ollama that declares `thinking`."""

    def test_the_content_call_asks_the_model_to_think(self) -> None:
        # A1 at the action. On the base the same call carries `think: false`.
        ollama = ThinkingOllama(self.clock, self.report.prompt_document.text)
        result = self._run(ollama)
        self.assertTrue(result.usable)
        (content,) = ollama.chat_calls()
        assert content[2] is not None
        self.assertIs(content[2]["think"], True)
        self.assertIn("format", content[2], "the structured output stays on with thinking")
        self.assertFalse(ollama.resident, "the action still unloads the model")

    def test_the_reasoning_text_reaches_no_record(self) -> None:
        # A4 at the action: same draft as the answer sent, and the reasoning is nowhere.
        ollama = ThinkingOllama(self.clock, self.report.prompt_document.text)
        result = self._run(ollama)
        self.assertTrue(result.usable)
        assert result.draft is not None
        self.assertEqual(result.draft.candidate_text, self.report.prompt_document.text)
        self.assertNotIn(REASONING, repr(result))
        for call in ollama.calls:
            self.assertNotIn(REASONING, json.dumps(call[2], default=str))

    def test_the_repair_round_thinks_too_and_the_action_still_unloads_once(self) -> None:
        good = self.report.prompt_document.text
        queue = [_without_first_heading(good), good]
        ollama = ThinkingOllama(self.clock, "")
        ollama.on_chat = lambda: setattr(ollama, "answer", queue.pop(0))
        result = self._run(ollama)
        self.assertTrue(result.usable)
        calls = ollama.chat_calls()
        self.assertEqual(len(calls), 2)
        for call in calls:
            assert call[2] is not None
            self.assertIs(call[2]["think"], True)
        self.assertEqual(len([c for c in ollama.control_calls() if c[2]["keep_alive"] == 0]), 1)  # type: ignore[index]


class NoCapabilityActionTests(_ThinkingFixture):
    facts = ModelMetadata(capabilities=("completion",))

    def test_a_model_without_thinking_is_not_asked_to(self) -> None:
        ollama = ResidentOllama(self.clock, self.report.prompt_document.text)
        result = self._run(ollama)
        self.assertTrue(result.usable)
        (content,) = ollama.chat_calls()
        assert content[2] is not None
        self.assertNotIn("think", content[2])


if __name__ == "__main__":
    unittest.main()
