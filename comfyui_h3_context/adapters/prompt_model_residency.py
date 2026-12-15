"""The Ollama assisted draft's model lifecycle: load once, stay resident for one action, unload.

Ollama unloads a model when ``keep_alive`` runs out, and the dialect's default is ``0``, so every
call of an action used to pay the model's whole load again. With this lifecycle the action loads the
model once, its content calls keep it resident for ``OLLAMA_KEEP_ALIVE_SECONDS``, and the draft's
release unloads it when the action ends, whatever way it ends.

The load and the unload are control requests: they carry no prompt, no schema and no sampling, and
they go straight to the draft's own exchange. They deliberately bypass the action's transmission
cap and the usage counter (neither is a content call) and, for the unload, the cancellation gate,
because an action that was cancelled is exactly the one whose model must still be unloaded.
"""

from __future__ import annotations

from collections.abc import Mapping

from ..core.prompt_model_dialects import ollama_chat
from ..core.prompt_model_provider import PromptModelContractError, PromptModelOutcomeId
from .prompt_model_transport import PromptModelTransportError

#: How long the model stays resident after a call. It bounds the residency if an unload is missed
#: (a crash, a lost connection), and is longer than the local work between two content calls.
OLLAMA_KEEP_ALIVE_SECONDS = 30
#: The unload's own bound. It is a control request that answers at once on a working server.
OLLAMA_UNLOAD_TIMEOUT_SECONDS = 10.0
_CHAT_PATH = "/api/chat"


class OllamaResidency:
    """One action's load and unload, over the draft's own exchange (not the counting one)."""

    __slots__ = ("_exchange", "_model_id", "_load_attempted", "_released", "unload_outcome")

    def __init__(self, exchange: object) -> None:
        self._exchange = exchange
        self._model_id = ""
        self._load_attempted = False
        self._released = False
        #: Content-free code of a failed unload; the action's own outcome is never changed by it.
        self.unload_outcome: PromptModelOutcomeId | None = None

    @property
    def keep_alive_seconds(self) -> int:
        return OLLAMA_KEEP_ALIVE_SECONDS

    @property
    def load_attempted(self) -> bool:
        return self._load_attempted

    def load(self, content_payload: Mapping[str, object]) -> None:
        """Load the model once, at the context the first content call is about to ask for."""

        if self._load_attempted:
            return
        model_id = content_payload.get("model")
        if not isinstance(model_id, str) or not model_id:
            raise PromptModelContractError("residency_model")
        self._model_id = model_id
        # CRITICAL: set before the request is sent. A load that fails, times out or is cancelled
        # may still have started on the server, so the release must unload it too.
        self._load_attempted = True
        # No duration: the exchange waits for the model by liveness and the user's cancel.
        response = self._exchange.request(  # type: ignore[attr-defined]
            "POST",
            _CHAT_PATH,
            ollama_chat.build_load(model_id, content_payload, OLLAMA_KEEP_ALIVE_SECONDS),
            timeout_seconds=None,
        )
        ollama_chat.read_control(response, model_id, "load")

    def release(self) -> None:
        """Unload once, and only if a load was attempted. Never raises, never changes an outcome."""

        if not self._load_attempted or self._released:
            return
        self._released = True
        try:
            response = self._exchange.request(  # type: ignore[attr-defined]
                "POST",
                _CHAT_PATH,
                ollama_chat.build_unload(self._model_id),
                # GUARD: a named duration keeps this in the exchange's ordinary mode, which never
                # consults the cancellation callable. Dropping it would make an unload after a
                # cancel raise CANCELLED at once and leave the model resident.
                timeout_seconds=OLLAMA_UNLOAD_TIMEOUT_SECONDS,
            )
            ollama_chat.read_control(response, self._model_id, "unload")
        except PromptModelTransportError as exc:
            self.unload_outcome = exc.outcome_id
        except PromptModelContractError:
            self.unload_outcome = PromptModelOutcomeId.MALFORMED_RESPONSE
        except Exception:  # noqa: BLE001 - the action is over; only a code survives
            self.unload_outcome = PromptModelOutcomeId.TRANSPORT
