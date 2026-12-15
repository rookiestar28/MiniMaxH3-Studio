"""Ollama non-streaming chat requests and final content only."""

from __future__ import annotations

from collections.abc import Mapping
from typing import TYPE_CHECKING

from .common import DialectAnswer, RequestOptions, draft_schema, fail, final_text, response_model

if TYPE_CHECKING:
    from ..prompt_model_session import PromptModelSessionRequest


def build(request: PromptModelSessionRequest, options: RequestOptions) -> dict[str, object]:
    if request.image_payloads:
        fail("session_media_unsupported")
    payload: dict[str, object] = {
        "model": request.model_id,
        "messages": [{"role": item.role.value, "content": item.text} for item in request.messages],
        "stream": False,
        "keep_alive": options.keep_alive_seconds,
        "options": {
            "num_ctx": request.plan.context_tokens,
            "num_predict": request.plan.requested_output_tokens
            if request.model is not None
            else request.plan.reserved_output_tokens,
        },
    }
    if options.structured_output:
        payload["format"] = draft_schema()
    if options.ollama_think_on:
        payload["think"] = True
    elif options.ollama_think_off:
        payload["think"] = False
    return payload


def build_load(
    model_id: str, content_payload: Mapping[str, object], keep_alive_seconds: int
) -> dict[str, object]:
    """The request that loads the model and nothing else: no message, no schema, no sampling.

    GUARD: ``num_ctx`` is copied from the content payload this action is about to send, never
    restated. Ollama loads a model at the context its first request asks for and reloads it when a
    later request asks for another, so a load at a different context would pay the whole load a
    second time on the first content call and fix nothing.
    """

    payload: dict[str, object] = {
        "model": model_id,
        "messages": [],
        "keep_alive": keep_alive_seconds,
    }
    options = content_payload.get("options")
    if isinstance(options, Mapping) and "num_ctx" in options:
        payload["options"] = {"num_ctx": options["num_ctx"]}
    return payload


def build_unload(model_id: str) -> dict[str, object]:
    """Ollama's documented unload: an empty ``messages`` list with ``keep_alive`` 0."""

    return {"model": model_id, "messages": [], "keep_alive": 0}


def read_control(response: object, model_id: str, expected_reason: str) -> None:
    """Check a load or unload answer: done, the requested model, and the exact closing reason."""

    if not isinstance(response, Mapping):
        fail("response_shape")
    if response.get("done") is not True:
        fail("response_incomplete")
    response_model(response.get("model"), model_id)
    if response.get("done_reason") != expected_reason:
        fail("response_incomplete")
    message = response.get("message")
    if isinstance(message, Mapping) and (message.get("content") or message.get("tool_calls")):
        fail("response_shape")


def read(response: object, model_id: object = None) -> DialectAnswer:
    if not isinstance(response, Mapping):
        fail("response_shape")
    if response.get("done") is not True:
        fail("response_incomplete")
    observed = response_model(response.get("model"), model_id)
    message = response.get("message")
    if not isinstance(message, Mapping):
        fail("response_shape")
    if message.get("tool_calls"):
        fail("response_tool_call")
    if message.get("images"):
        fail("response_media")
    reason = response.get("done_reason", "stop")
    if not isinstance(reason, str) or reason not in {"stop", "length"}:
        fail("response_incomplete")
    text = final_text(message.get("content"), reason, truncated_reason="length")
    return DialectAnswer(text, observed, str(reason))
