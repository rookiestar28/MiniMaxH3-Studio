"""The local prompt model waits without a machine-speed limit and is unloaded after its action.

The fake exchange simulates durations on a fake clock, so nothing here sleeps for seconds. It models
what a real Ollama does that matters to this lifecycle: a model that is not resident costs its load
time, a request with ``keep_alive`` 0 unloads it afterwards, and an empty ``messages`` list is a
load (or, with ``keep_alive`` 0, an unload) rather than a chat.
"""

from __future__ import annotations

import json
import unittest
from collections.abc import Callable, Mapping
from types import SimpleNamespace
from unittest import mock

from test_comfyui_assisted_draft import (
    _EVIDENCE,
    MODEL_ID,
    SESSION_ID,
    WIRE_DIGEST,
    _report,
    _state,
)
from test_prompt_model_session import session_request

from comfyui_h3_context.adapters.assisted_draft_execution import (
    _default_exchange,
    build_assisted_draft_binding,
    build_assisted_instruction,
)
from comfyui_h3_context.adapters.comfyui_provider_settings import (
    ProviderSettingsSessionRegistry,
)
from comfyui_h3_context.adapters.prompt_model_residency import (
    OLLAMA_KEEP_ALIVE_SECONDS,
    OLLAMA_UNLOAD_TIMEOUT_SECONDS,
    OllamaResidency,
)
from comfyui_h3_context.adapters.prompt_model_transport import (
    ACTION_DEADLINE_SECONDS,
    MAX_TIMEOUT_SECONDS,
    LoopbackJsonExchange,
    PromptModelActionState,
    PromptModelTransportError,
    _ActionExchange,
    run_prompt_model_session,
)
from comfyui_h3_context.core import canonical_fingerprint
from comfyui_h3_context.core.assisted_draft import DraftGuarantee
from comfyui_h3_context.core.assisted_draft_orchestration import (
    AssistedDraftExecutionResult,
    run_assisted_draft_orchestration,
)
from comfyui_h3_context.core.prompt_model_dialects import RequestOptions
from comfyui_h3_context.core.prompt_model_execution_budget import options_for_metadata
from comfyui_h3_context.core.prompt_model_provider import (
    PromptModelContractError,
    PromptModelFamily,
    PromptModelOutcomeId,
    admit_egress_destination,
)

LOAD_SECONDS = 90.0
GENERATE_SECONDS = 5.0


class FakeClock:
    def __init__(self) -> None:
        self.now = 1_000.0

    def __call__(self) -> float:
        return self.now

    def advance(self, seconds: float) -> None:
        self.now += seconds


class ResidentOllama:
    """A scripted Ollama whose every answer takes simulated time and honours ``keep_alive``."""

    def __init__(
        self,
        clock: FakeClock,
        answer: str,
        *,
        load_seconds: float = LOAD_SECONDS,
        chat_error: BaseException | None = None,
        load_error: BaseException | None = None,
        unload_error: BaseException | None = None,
        tags_error: BaseException | None = None,
        on_chat: Callable[[], None] | None = None,
    ) -> None:
        self.clock = clock
        self.answer = answer
        self.load_seconds = load_seconds
        self.chat_error = chat_error
        self.load_error = load_error
        self.unload_error = unload_error
        self.tags_error = tags_error
        self.on_chat = on_chat
        self.resident = False
        self.calls: list[tuple[str, str, Mapping[str, object] | None, float | None]] = []

    def _spend(self, cost: float, limit: float | None) -> None:
        if limit is not None and cost > limit:
            self.clock.advance(limit)
            raise PromptModelTransportError(PromptModelOutcomeId.TIMEOUT, "")
        self.clock.advance(cost)

    def request(
        self,
        method: str,
        path: str,
        payload: Mapping[str, object] | None = None,
        *,
        timeout_seconds: float | None = None,
    ) -> Mapping[str, object]:
        self.calls.append((method, path, payload, timeout_seconds))
        if path == "/api/tags":
            if self.tags_error is not None:
                raise self.tags_error
            return {
                "models": [
                    {
                        "name": MODEL_ID,
                        "model": MODEL_ID,
                        "digest": WIRE_DIGEST,
                        "size": _EVIDENCE.model_size_bytes,
                        "details": {
                            "format": _EVIDENCE.model_format,
                            "family": _EVIDENCE.model_family,
                        },
                    }
                ]
            }
        assert path == "/api/chat" and payload is not None
        keep_alive = payload["keep_alive"]
        if payload["messages"] == []:
            if keep_alive == 0:
                if self.unload_error is not None:
                    raise self.unload_error
                self.resident = False
                return {"model": MODEL_ID, "done": True, "done_reason": "unload", "message": {}}
            if self.load_error is not None:
                raise self.load_error
            if not self.resident:
                self._spend(self.load_seconds, timeout_seconds)
            self.resident = True
            return {"model": MODEL_ID, "done": True, "done_reason": "load", "message": {}}
        if self.on_chat is not None:
            self.on_chat()
        if self.chat_error is not None:
            raise self.chat_error
        cost = GENERATE_SECONDS + (0.0 if self.resident else self.load_seconds)
        self._spend(cost, timeout_seconds)
        self.resident = keep_alive != 0
        return {
            "model": MODEL_ID,
            "done": True,
            "message": {
                "content": json.dumps(
                    {"schema": "h3.prompt_model.draft_json.v1", "prompt_text": self.answer}
                )
            },
        }

    def chat_calls(self) -> list[tuple[str, str, Mapping[str, object] | None, float | None]]:
        return [
            call
            for call in self.calls
            if call[1] == "/api/chat" and call[2] is not None and call[2]["messages"] != []
        ]

    def control_calls(self) -> list[tuple[str, str, Mapping[str, object] | None, float | None]]:
        return [
            call
            for call in self.calls
            if call[1] == "/api/chat" and call[2] is not None and call[2]["messages"] == []
        ]


class _ActionFixture(unittest.TestCase):
    def setUp(self) -> None:
        self.report = _report()
        self.registry = ProviderSettingsSessionRegistry(state_factory=_state)
        decision = self.registry.begin_assisted_execution(SESSION_ID)
        assert decision.lease is not None
        self.lease = decision.lease
        self.clock = FakeClock()

    def _run(self, exchange: object) -> AssistedDraftExecutionResult:
        guarantee = DraftGuarantee(allowed_labels=(), required_labels=())

        def state_with_clock(**kwargs: object) -> PromptModelActionState:
            return PromptModelActionState(clock=self.clock, **kwargs)  # type: ignore[arg-type]

        with mock.patch(
            "comfyui_h3_context.adapters.assisted_draft_execution.PromptModelActionState",
            state_with_clock,
        ):
            return run_assisted_draft_orchestration(
                profile=self.lease.snapshot.profile,
                model_choice=self.lease.snapshot.model,
                plan=self.report.plan,
                template=self.report.prompt_document,
                guarantee=guarantee,
                instruction=build_assisted_instruction(self.report, guarantee),
                evidence_fingerprint=canonical_fingerprint(self.report.evidence.to_wire()),
                provider_revision=self.lease.snapshot.provider_revision,
                session_generation=self.lease.session_generation,
                authority_epoch=self.lease.snapshot.authority_epoch,
                model_factory=lambda: build_assisted_draft_binding(
                    self.lease,
                    self.report,
                    exchange_factory=lambda _snapshot: exchange,
                ),
                cancellation=self.lease.cancelled,
            )


class LocalPromptModelWaitTests(_ActionFixture):
    def test_a_slow_load_and_generation_complete_without_a_duration_limit(self) -> None:
        # A1. On the base the content call carries the profile's 60 s limit, the simulated load
        # alone takes 90 s, and the action ends as `prompt_model.timeout`.
        ollama = ResidentOllama(self.clock, self.report.prompt_document.text)
        result = self._run(ollama)
        self.assertIs(result.outcome.outcome_id, PromptModelOutcomeId.OK, result.outcome)
        self.assertTrue(result.usable)
        # The load and the content call name no duration. The unload names its own short bound.
        for call in ollama.calls:
            if call[1] != "/api/chat":
                continue
            assert call[2] is not None
            if call[2]["messages"] == [] and call[2]["keep_alive"] == 0:
                self.assertEqual(call[3], OLLAMA_UNLOAD_TIMEOUT_SECONDS)
            else:
                self.assertIsNone(call[3], "no call may carry a machine-speed duration")
        self.assertFalse(ollama.resident, "the action must leave the model unloaded")
        assert result.receipt is not None
        self.assertEqual(result.receipt.requests, 2, "control requests are not content calls")

    def test_the_action_deadline_does_not_end_a_local_action(self) -> None:
        # A1a. A 700 s load is past the 120 s action deadline and past the 600 s line.
        ollama = ResidentOllama(self.clock, self.report.prompt_document.text, load_seconds=700.0)
        result = self._run(ollama)
        self.assertIs(result.outcome.outcome_id, PromptModelOutcomeId.OK, result.outcome)
        self.assertGreaterEqual(self.clock.now - 1_000.0, 700.0)


class ControlRequestTests(_ActionFixture):
    def test_control_request_bodies_are_exact_and_content_calls_differ_only_in_keep_alive(
        self,
    ) -> None:
        ollama = ResidentOllama(self.clock, self.report.prompt_document.text)
        self._run(ollama)
        (content,) = ollama.chat_calls()
        (load, unload) = ollama.control_calls()
        content_body = content[2]
        assert content_body is not None
        content_options = content_body["options"]
        assert isinstance(content_options, Mapping)
        self.assertEqual(content_body["keep_alive"], OLLAMA_KEEP_ALIVE_SECONDS)
        self.assertEqual(
            load[2],
            {
                "model": MODEL_ID,
                "messages": [],
                "keep_alive": OLLAMA_KEEP_ALIVE_SECONDS,
                "options": {"num_ctx": content_options["num_ctx"]},
            },
        )
        self.assertEqual(unload[2], {"model": MODEL_ID, "messages": [], "keep_alive": 0})
        for body in (load[2], unload[2]):
            assert body is not None
            self.assertFalse({"format", "think", "stream"} & set(body))

    def test_the_dialect_default_keeps_the_model_unloaded(self) -> None:
        self.assertEqual(RequestOptions().keep_alive_seconds, 0)
        self.assertEqual(RequestOptions.safe().keep_alive_seconds, 0)
        for bad in (True, -1, 3_601, 1.5, "30"):
            with self.subTest(bad=bad), self.assertRaises(PromptModelContractError):
                RequestOptions(keep_alive_seconds=bad)  # type: ignore[arg-type]

    def test_rebuilding_options_from_metadata_carries_keep_alive(self) -> None:
        # GUARD test. `options_for_metadata` builds a new RequestOptions field by field; a dropped
        # field would silently send keep_alive 0 and reload the model on every call.
        from types import SimpleNamespace

        from comfyui_h3_context.core.prompt_model_provider import ModelMetadata

        facts = ModelMetadata(capabilities=("thinking",))
        request = SimpleNamespace(
            family=PromptModelFamily.OLLAMA, model=SimpleNamespace(metadata=facts)
        )
        rebuilt = options_for_metadata(request, RequestOptions(keep_alive_seconds=30))  # type: ignore[arg-type]
        self.assertEqual(rebuilt.keep_alive_seconds, 30)
        self.assertEqual(options_for_metadata(request, RequestOptions()).keep_alive_seconds, 0)  # type: ignore[arg-type]

    def test_a_safe_preference_keeps_the_keep_alive_of_the_action(self) -> None:
        ollama = ResidentOllama(self.clock, self.report.prompt_document.text)
        self.lease.safe_dialect_preferences.add((self.lease.snapshot.profile.profile_id, MODEL_ID))
        self._run(ollama)
        (content,) = ollama.chat_calls()
        assert content[2] is not None
        self.assertEqual(content[2]["keep_alive"], OLLAMA_KEEP_ALIVE_SECONDS)
        self.assertNotIn("format", content[2], "the safe options really were in force")


class UnloadLifecycleTests(_ActionFixture):
    def _unloads(self, ollama: ResidentOllama) -> int:
        return sum(
            1
            for call in ollama.control_calls()
            if call[2] is not None and call[2]["keep_alive"] == 0
        )

    def _loads(self, ollama: ResidentOllama) -> int:
        return len(ollama.control_calls()) - self._unloads(ollama)

    def test_one_unload_after_success(self) -> None:
        ollama = ResidentOllama(self.clock, self.report.prompt_document.text)
        self._run(ollama)
        self.assertEqual((self._loads(ollama), self._unloads(ollama)), (1, 1))
        self.assertEqual(ollama.calls[-1][2], {"model": MODEL_ID, "messages": [], "keep_alive": 0})

    def test_one_unload_after_a_typed_content_failure(self) -> None:
        ollama = ResidentOllama(
            self.clock,
            "",
            chat_error=PromptModelTransportError(PromptModelOutcomeId.AUTHENTICATION, ""),
        )
        result = self._run(ollama)
        self.assertFalse(result.usable)
        self.assertIs(result.outcome.outcome_id, PromptModelOutcomeId.AUTHENTICATION)
        self.assertEqual((self._loads(ollama), self._unloads(ollama)), (1, 1))

    def test_one_unload_after_a_failed_load(self) -> None:
        ollama = ResidentOllama(
            self.clock,
            "",
            load_error=PromptModelTransportError(PromptModelOutcomeId.TIMEOUT, ""),
        )
        result = self._run(ollama)
        self.assertIs(result.outcome.outcome_id, PromptModelOutcomeId.TIMEOUT)
        self.assertEqual(ollama.chat_calls(), [], "no content call after a failed load")
        # A load that failed may still have started on the server: it is unloaded too.
        self.assertEqual((self._loads(ollama), self._unloads(ollama)), (1, 1))

    def test_one_unload_after_a_cancel_and_it_still_goes_out(self) -> None:
        ollama = ResidentOllama(
            self.clock,
            self.report.prompt_document.text,
            on_chat=lambda: self.lease._signal.set(),
        )
        result = self._run(ollama)
        self.assertTrue(self.lease.cancelled())
        self.assertIs(result.outcome.outcome_id, PromptModelOutcomeId.CANCELLED)
        self.assertEqual((self._loads(ollama), self._unloads(ollama)), (1, 1))
        self.assertFalse(ollama.resident)

    def test_nothing_is_unloaded_when_no_load_was_attempted(self) -> None:
        ollama = ResidentOllama(
            self.clock,
            "",
            tags_error=PromptModelTransportError(PromptModelOutcomeId.BACKEND_ABSENT, ""),
        )
        result = self._run(ollama)
        self.assertFalse(result.usable)
        self.assertEqual(ollama.control_calls(), [])

    def test_a_failed_unload_leaves_the_outcome_unchanged(self) -> None:
        ollama = ResidentOllama(
            self.clock,
            self.report.prompt_document.text,
            unload_error=PromptModelTransportError(PromptModelOutcomeId.TIMEOUT, ""),
        )
        result = self._run(ollama)
        self.assertTrue(result.usable)
        self.assertIs(result.outcome.outcome_id, PromptModelOutcomeId.OK)
        self.assertEqual(self._unloads(ollama), 1)

    def test_release_is_idempotent_and_conditional(self) -> None:
        sent: list[Mapping[str, object] | None] = []

        class Recorder:
            def request(
                self,
                method: str,
                path: str,
                payload: Mapping[str, object] | None = None,
                *,
                timeout_seconds: float | None = None,
            ) -> Mapping[str, object]:
                del method, path, timeout_seconds
                sent.append(payload)
                assert payload is not None
                done_reason = "unload" if payload["keep_alive"] == 0 else "load"
                return {"model": "m", "done": True, "done_reason": done_reason, "message": {}}

        residency = OllamaResidency(Recorder())
        residency.release()
        self.assertEqual(sent, [], "no load was attempted, so nothing is unloaded")
        residency.load({"model": "m", "options": {"num_ctx": 4096}})
        residency.load({"model": "m", "options": {"num_ctx": 4096}})
        residency.release()
        residency.release()
        self.assertEqual([body["keep_alive"] for body in sent if body], [30, 0])

    def test_a_wrong_load_answer_is_malformed_and_still_unloaded(self) -> None:
        class WrongReason(ResidentOllama):
            def request(self, method, path, payload=None, *, timeout_seconds=None):  # type: ignore[no-untyped-def]
                answer = super().request(method, path, payload, timeout_seconds=timeout_seconds)
                if payload and payload["messages"] == [] and payload["keep_alive"] != 0:
                    return {**answer, "done_reason": "stop"}
                return answer

        ollama = WrongReason(self.clock, "")
        result = self._run(ollama)
        self.assertIs(result.outcome.outcome_id, PromptModelOutcomeId.MALFORMED_RESPONSE)
        self.assertEqual((self._loads(ollama), self._unloads(ollama)), (1, 1))


class DefaultExchangeTests(unittest.TestCase):
    """A6: only the Ollama exchange waits by liveness; the loopback server keeps its limit."""

    @staticmethod
    def _lease(family: PromptModelFamily, endpoint: str, timeout: int) -> SimpleNamespace:
        profile = SimpleNamespace(family=family, request_timeout_seconds=timeout)
        snapshot = SimpleNamespace(
            profile=profile, destination=admit_egress_destination(family, endpoint)
        )
        return SimpleNamespace(snapshot=snapshot, cancelled=lambda: False)

    def test_the_ollama_exchange_waits_by_liveness_and_can_be_cancelled(self) -> None:
        lease = self._lease(PromptModelFamily.OLLAMA, "http://127.0.0.1:11434", 60)
        exchange = _default_exchange(lease)  # type: ignore[arg-type]
        assert isinstance(exchange, LoopbackJsonExchange)
        self.assertTrue(exchange._long_wait)
        self.assertEqual(exchange._timeout_seconds, MAX_TIMEOUT_SECONDS)
        self.assertIs(exchange._cancelled, lease.cancelled)

    def test_the_loopback_server_exchange_keeps_the_profile_limit(self) -> None:
        lease = self._lease(PromptModelFamily.LOOPBACK_SERVER, "http://127.0.0.1:8080", 45)
        exchange = _default_exchange(lease)  # type: ignore[arg-type]
        assert isinstance(exchange, LoopbackJsonExchange)
        self.assertFalse(exchange._long_wait)
        self.assertEqual(exchange._timeout_seconds, 45.0)
        self.assertIsNone(exchange._cancelled)

    def test_a_loopback_server_draft_gets_no_residency(self) -> None:
        # The residency is Ollama-only: a loopback server has no unload request to send.
        with self.assertRaises(PromptModelTransportError):
            run_prompt_model_session(
                session_request(PromptModelFamily.LOOPBACK_SERVER),
                object(),
                residency=OllamaResidency(object()),
            )


class ActionExchangeBoundTests(unittest.TestCase):
    """A1a: the 120 s deadline and the 60 s clamp stay for every family but the Ollama draft."""

    def _exchange(self, bounded: bool) -> tuple[_ActionExchange, FakeClock, list[float | None]]:
        clock = FakeClock()
        seen: list[float | None] = []

        class Inner:
            def request(self, method, path, payload=None, *, timeout_seconds=None):  # type: ignore[no-untyped-def]
                seen.append(timeout_seconds)
                return {}

        state = PromptModelActionState(clock=clock)
        return _ActionExchange(Inner(), state, None, 60.0, bounded=bounded), clock, seen

    def test_the_default_keeps_the_clamp_and_the_deadline(self) -> None:
        exchange, clock, seen = self._exchange(True)
        exchange.request("POST", "/x", {})
        self.assertEqual(seen, [60.0])
        clock.advance(ACTION_DEADLINE_SECONDS)
        with self.assertRaises(PromptModelTransportError) as caught:
            exchange.request("POST", "/x", {})
        self.assertIs(caught.exception.outcome_id, PromptModelOutcomeId.TIMEOUT)
        self.assertEqual(ACTION_DEADLINE_SECONDS, 120.0)

    def test_unbounded_passes_the_callers_value_and_ignores_the_clock(self) -> None:
        exchange, clock, seen = self._exchange(False)
        clock.advance(600.0)
        exchange.request("POST", "/x", {})
        exchange.request("POST", "/x", {}, timeout_seconds=7.0)
        self.assertEqual(seen, [None, 7.0])

    def test_unbounded_keeps_the_transmission_cap(self) -> None:
        from comfyui_h3_context.adapters.prompt_model_transport import MAX_ACTION_TRANSMISSIONS

        exchange, _, _ = self._exchange(False)
        for _ in range(MAX_ACTION_TRANSMISSIONS):
            exchange.request("POST", "/x", {})
        with self.assertRaises(PromptModelTransportError) as caught:
            exchange.request("POST", "/x", {})
        self.assertIs(caught.exception.outcome_id, PromptModelOutcomeId.REQUEST_TOO_LARGE)


if __name__ == "__main__":
    unittest.main()
