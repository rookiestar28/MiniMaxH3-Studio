"""The loopback exchange's long call: waits for a local model by liveness and cancel, not by time.

Every test runs against a real loopback socket with a scripted stub, and scales the module's
constants down (poll 0.02 s, probe interval 0.05 s, probe bound 0.05 s, three misses) so that no
test waits for seconds. The constants are read at call time, which lets them be patched here.
"""

from __future__ import annotations

import json
import threading
import time
import unittest
from collections.abc import Callable, Iterator
from contextlib import AbstractContextManager, contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from unittest import mock

from comfyui_h3_context.adapters import prompt_model_transport as transport
from comfyui_h3_context.adapters.prompt_model_transport import (
    LoopbackJsonExchange,
    PromptModelTransportError,
)
from comfyui_h3_context.core.prompt_model_provider import (
    PromptModelFamily,
    PromptModelOutcomeId,
    admit_egress_destination,
)

PROBE_THREAD = "prompt-model-liveness-probe"
CONTENT = {"model": "m", "messages": [{"role": "user", "content": "x"}], "keep_alive": 30}
UNLOAD = {"model": "m", "messages": [], "keep_alive": 0}
UNLOADED = {"model": "m", "done": True, "done_reason": "unload", "message": {}}
ANSWER = {"model": "m", "done": True, "message": {"content": "ok"}, "done_reason": "stop"}


class Stub:
    def __init__(self) -> None:
        self.release = threading.Event()
        self.tags = "answer"
        self.chat = "hang"
        self.chat_delay = 0.0
        self.requests: list[tuple[str, str]] = []
        self.lock = threading.Lock()

    def count(self, path: str) -> int:
        with self.lock:
            return sum(1 for _, seen in self.requests if seen == path)


def _handler(stub: Stub) -> type[BaseHTTPRequestHandler]:
    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args: object) -> None:
            return

        def _send(self, payload: object) -> None:
            body = json.dumps(payload).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def do_GET(self) -> None:  # noqa: N802 - BaseHTTPRequestHandler naming
            with stub.lock:
                stub.requests.append(("GET", self.path))
            if self.path == "/api/tags" and stub.tags == "answer":
                self._send({"models": []})
            elif self.path == "/api/tags":
                stub.release.wait(timeout=10)
            else:
                self.send_error(404)

        def do_POST(self) -> None:  # noqa: N802 - BaseHTTPRequestHandler naming
            length = int(self.headers.get("Content-Length", "0"))
            body = json.loads(self.rfile.read(length) or b"{}")
            with stub.lock:
                stub.requests.append(("POST", self.path))
            if body.get("messages") == [] and body.get("keep_alive") == 0:
                self._send(UNLOADED)
            elif stub.chat == "answer":
                time.sleep(stub.chat_delay)
                self._send(ANSWER)
            else:
                stub.release.wait(timeout=10)

    return Handler


@contextmanager
def serving(stub: Stub) -> Iterator[int]:
    server = ThreadingHTTPServer(("127.0.0.1", 0), _handler(stub))
    server.daemon_threads = True
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield int(server.server_address[1])
    finally:
        stub.release.set()
        server.shutdown()
        server.server_close()
        thread.join(timeout=5)


def _exchange(port: int, **kwargs: object) -> LoopbackJsonExchange:
    destination = admit_egress_destination(PromptModelFamily.OLLAMA, f"http://127.0.0.1:{port}")
    return LoopbackJsonExchange(destination, timeout_seconds=30.0, **kwargs)  # type: ignore[arg-type]


def _scaled() -> AbstractContextManager[object]:
    return mock.patch.multiple(
        transport,
        LONG_CALL_POLL_SECONDS=0.02,
        LIVENESS_PROBE_INTERVAL_SECONDS=0.05,
        LIVENESS_PROBE_TIMEOUT_SECONDS=0.05,
        LIVENESS_PROBE_MISSES=3,
    )


def _probe_threads() -> list[threading.Thread]:
    return [thread for thread in threading.enumerate() if thread.name == PROBE_THREAD]


def _in_thread(call: Callable[[], object]) -> tuple[threading.Thread, list[object]]:
    outcome: list[object] = []

    def run() -> None:
        try:
            outcome.append(call())
        except BaseException as exc:  # noqa: BLE001 - the test reads whatever ended the call
            outcome.append(exc)

    thread = threading.Thread(target=run, daemon=True)
    thread.start()
    return thread, outcome


class LongCallTests(unittest.TestCase):
    def test_a_cancel_during_the_call_ends_it_within_the_poll_and_closes_the_connection(
        self,
    ) -> None:
        stub = Stub()
        cancelled = threading.Event()
        with serving(stub) as port, _scaled():
            exchange = _exchange(port, cancelled=cancelled.is_set, long_wait=True)
            thread, outcome = _in_thread(lambda: exchange.request("POST", "/api/chat", CONTENT))
            time.sleep(0.3)
            self.assertEqual(outcome, [], "the call must still be waiting: nothing ended it")
            started = time.monotonic()
            cancelled.set()
            thread.join(timeout=5)
            elapsed = time.monotonic() - started
        self.assertFalse(thread.is_alive())
        self.assertLess(elapsed, 0.5)
        error = outcome[0]
        assert isinstance(error, PromptModelTransportError)
        self.assertIs(error.outcome_id, PromptModelOutcomeId.CANCELLED)
        self.assertEqual(_probe_threads(), [], "the probe thread must be gone after a cancel")

    def test_an_unload_after_a_cancel_still_reaches_the_server(self) -> None:
        stub = Stub()
        with serving(stub) as port, _scaled():
            exchange = _exchange(port, cancelled=lambda: True, long_wait=True)
            # A named duration keeps the request in the ordinary mode, which never consults the
            # cancellation callable, so the unload of a cancelled action still goes out.
            answer = exchange.request("POST", "/api/chat", UNLOAD, timeout_seconds=2.0)
            self.assertEqual(answer["done_reason"], "unload")
            self.assertEqual(stub.count("/api/chat"), 1)

    def test_a_server_that_answers_the_probe_but_never_the_call_is_not_called_dead(self) -> None:
        stub = Stub()
        cancelled = threading.Event()
        with serving(stub) as port, _scaled():
            exchange = _exchange(port, cancelled=cancelled.is_set, long_wait=True)
            thread, outcome = _in_thread(lambda: exchange.request("POST", "/api/chat", CONTENT))
            # Ten times the time three misses would need.
            time.sleep(1.5)
            self.assertEqual(outcome, [], "a slow but alive server must never fail on time")
            self.assertGreater(stub.count("/api/tags"), 6, "the probe must have kept asking")
            cancelled.set()
            thread.join(timeout=5)
        error = outcome[0]
        assert isinstance(error, PromptModelTransportError)
        self.assertIs(error.outcome_id, PromptModelOutcomeId.CANCELLED)
        self.assertEqual(_probe_threads(), [])

    def test_a_server_that_stops_answering_ends_the_call_after_the_missed_probes(self) -> None:
        stub = Stub()
        stub.tags = "hang"
        with serving(stub) as port, _scaled():
            exchange = _exchange(port, cancelled=lambda: False, long_wait=True)
            started = time.monotonic()
            with self.assertRaises(PromptModelTransportError) as caught:
                exchange.request("POST", "/api/chat", CONTENT)
            elapsed = time.monotonic() - started
        self.assertIs(caught.exception.outcome_id, PromptModelOutcomeId.TIMEOUT)
        self.assertLess(elapsed, 3.0)
        self.assertGreaterEqual(stub.count("/api/tags"), 3)
        self.assertEqual(_probe_threads(), [], "the probe thread must be gone after a failure")

    def test_a_cancel_is_not_delayed_by_a_probe_that_is_blocked_on_a_hung_server(self) -> None:
        stub = Stub()
        stub.tags = "hang"
        cancelled = threading.Event()
        with (
            serving(stub) as port,
            mock.patch.multiple(
                transport,
                LONG_CALL_POLL_SECONDS=0.02,
                LIVENESS_PROBE_INTERVAL_SECONDS=0.05,
                # A probe bound far longer than the cancel budget: run inside the wait loop it would
                # hold the cancel for this long. On its own thread it must not.
                LIVENESS_PROBE_TIMEOUT_SECONDS=2.0,
                LIVENESS_PROBE_MISSES=3,
            ),
        ):
            exchange = _exchange(port, cancelled=cancelled.is_set, long_wait=True)
            thread, outcome = _in_thread(lambda: exchange.request("POST", "/api/chat", CONTENT))
            time.sleep(0.4)
            started = time.monotonic()
            cancelled.set()
            thread.join(timeout=1.5)
            elapsed = time.monotonic() - started
            self.assertFalse(thread.is_alive())
        error = outcome[0]
        assert isinstance(error, PromptModelTransportError)
        self.assertIs(error.outcome_id, PromptModelOutcomeId.CANCELLED)
        self.assertLess(elapsed, 0.5)

    def test_an_answer_that_arrives_late_is_returned(self) -> None:
        stub = Stub()
        stub.chat = "answer"
        stub.chat_delay = 0.4
        with serving(stub) as port, _scaled():
            exchange = _exchange(port, cancelled=lambda: False, long_wait=True)
            answer = exchange.request("POST", "/api/chat", CONTENT)
        self.assertEqual(answer["message"], {"content": "ok"})
        self.assertEqual(_probe_threads(), [], "the probe thread must be gone after success")


class OrdinaryModeTests(unittest.TestCase):
    def test_without_long_wait_the_call_keeps_its_ceiling(self) -> None:
        stub = Stub()
        with serving(stub) as port:
            exchange = _exchange(port)
            exchange._timeout_seconds = (
                0.3  # the constructor ceiling, as `_default_exchange` sets it
            )
            started = time.monotonic()
            with self.assertRaises(PromptModelTransportError) as caught:
                exchange.request("POST", "/api/chat", CONTENT)
            elapsed = time.monotonic() - started
        self.assertIs(caught.exception.outcome_id, PromptModelOutcomeId.TIMEOUT)
        self.assertLess(elapsed, 2.0)
        self.assertEqual(stub.count("/api/tags"), 0, "no probe may run in the ordinary mode")

    def test_a_call_that_names_a_duration_keeps_that_duration_on_a_long_wait_exchange(self) -> None:
        stub = Stub()
        with serving(stub) as port, _scaled():
            exchange = _exchange(port, cancelled=lambda: False, long_wait=True)
            started = time.monotonic()
            with self.assertRaises(PromptModelTransportError) as caught:
                exchange.request("POST", "/api/chat", CONTENT, timeout_seconds=0.3)
            elapsed = time.monotonic() - started
        self.assertIs(caught.exception.outcome_id, PromptModelOutcomeId.TIMEOUT)
        self.assertLess(elapsed, 2.0)
        self.assertEqual(stub.count("/api/tags"), 0)

    def test_only_the_ollama_family_can_be_given_a_long_wait(self) -> None:
        destination = admit_egress_destination(
            PromptModelFamily.LOOPBACK_SERVER, "http://127.0.0.1:1/v1"
        )
        with self.assertRaises(PromptModelTransportError) as caught:
            LoopbackJsonExchange(destination, long_wait=True)
        self.assertIs(caught.exception.outcome_id, PromptModelOutcomeId.CAPABILITY_MISMATCH)

    def test_the_cancellation_argument_must_be_callable(self) -> None:
        destination = admit_egress_destination(PromptModelFamily.OLLAMA, "http://127.0.0.1:1")
        with self.assertRaises(PromptModelTransportError):
            LoopbackJsonExchange(destination, cancelled="yes")  # type: ignore[arg-type]
        with self.assertRaises(PromptModelTransportError):
            LoopbackJsonExchange(destination, long_wait=1)  # type: ignore[arg-type]


if __name__ == "__main__":
    unittest.main()
