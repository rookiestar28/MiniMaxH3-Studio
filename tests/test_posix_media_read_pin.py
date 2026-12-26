"""The media read pin on POSIX hosts: what it refuses, what it admits, and what it cannot exclude.

The pin guards the staged media files an authoring probe reads. On POSIX it cannot deny writers,
so these tests pin the two halves of that statement: every refusal that is possible without a
share mode, and the detection of a change that is not preventable.
"""

from __future__ import annotations

import os
import threading
from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path
from types import SimpleNamespace

import pytest

import comfyui_h3_context.adapters.av_reconstruction_media as media_module
import comfyui_h3_context.adapters.executable_admission as admission
import comfyui_h3_context.adapters.posix_exec_pin as exec_pin_module
from comfyui_h3_context.adapters.posix_exec_pin import PosixPinError

pytestmark = pytest.mark.skipif(os.name != "posix", reason="POSIX media read pin")

_PAYLOAD = b"A" * 4096


def _open_descriptor_count() -> int:
    return len(os.listdir("/proc/self/fd"))


def _stage(directory: Path, name: str = "media.bin", payload: bytes = _PAYLOAD) -> Path:
    path = directory / name
    path.write_bytes(payload)
    return path


def test_a_regular_file_opens_read_only_and_is_not_inherited(tmp_path: Path) -> None:
    path = _stage(tmp_path)

    descriptor = admission.windows_open_read_pin(path)
    try:
        assert os.read(descriptor, len(_PAYLOAD) + 1) == _PAYLOAD
        assert os.get_inheritable(descriptor) is False
        with pytest.raises(OSError):
            os.write(descriptor, b"x")
    finally:
        os.close(descriptor)
    assert path.read_bytes() == _PAYLOAD


def test_a_symlink_leaf_is_refused_and_leaks_no_descriptor(tmp_path: Path) -> None:
    target = _stage(tmp_path, "target.bin")
    link = tmp_path / "link.bin"
    link.symlink_to(target)
    before = _open_descriptor_count()

    with pytest.raises(PosixPinError) as raised:
        admission.windows_open_read_pin(link)

    assert raised.value.reason == "not_regular"
    assert _open_descriptor_count() == before


def test_a_fifo_is_refused_without_blocking(tmp_path: Path) -> None:
    fifo = tmp_path / "pipe.bin"
    getattr(os, "mkfifo")(fifo)  # noqa: B009 (typeshed hides `mkfifo` on Windows)
    before = _open_descriptor_count()
    outcome: list[object] = []

    def attempt() -> None:
        try:
            outcome.append(admission.windows_open_read_pin(fifo))
        except BaseException as exc:
            outcome.append(exc)

    worker = threading.Thread(target=attempt, daemon=True)
    worker.start()
    worker.join(timeout=10)
    if worker.is_alive():
        # A blocked open ends as soon as a writer appears. Release it so the test can fail
        # without leaving a thread stuck on the pipe.
        writer = os.open(fifo, os.O_WRONLY)
        os.close(writer)
        worker.join(timeout=10)
        pytest.fail("opening a FIFO blocked instead of refusing it")

    assert len(outcome) == 1
    result = outcome[0]
    if isinstance(result, int):
        os.close(result)
        pytest.fail("a FIFO was admitted")
    assert isinstance(result, PosixPinError)
    assert result.reason == "not_regular"
    assert _open_descriptor_count() == before


def test_a_hard_linked_file_is_refused_and_leaks_no_descriptor(tmp_path: Path) -> None:
    path = _stage(tmp_path)
    os.link(path, tmp_path / "second.bin")
    before = _open_descriptor_count()

    with pytest.raises(PosixPinError) as raised:
        admission.windows_open_read_pin(path)

    assert raised.value.reason == "multiple_links"
    assert _open_descriptor_count() == before


def test_a_staged_file_is_admitted_and_fingerprinted_through_the_real_caller(
    tmp_path: Path,
) -> None:
    path = _stage(tmp_path)

    with media_module._pin_regular_media(path, len(_PAYLOAD)) as (size, fingerprint):
        assert size == len(_PAYLOAD)
        assert fingerprint.startswith("sha256:") and len(fingerprint) == len("sha256:") + 64


def test_a_file_replaced_between_the_check_and_the_open_is_refused(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    path = _stage(tmp_path)
    replacement = _stage(tmp_path, "replacement.bin", b"B" * len(_PAYLOAD))
    real_pin = admission.windows_open_read_pin

    def replace_then_open(admitted: Path) -> int:
        # The caller has already read the leaf's identity. Swapping the file now is the race
        # the identity re-check after the open exists to catch.
        os.replace(replacement, admitted)
        return real_pin(admitted)

    monkeypatch.setattr(media_module, "_windows_open_read_pin", replace_then_open)

    with pytest.raises(media_module.AVMediaAdapterError) as raised:
        with media_module._pin_regular_media(path, len(_PAYLOAD)):
            pytest.fail("a replaced file must not be admitted")

    assert raised.value.code == "media_output_invalid"


def test_a_write_during_use_is_detected_but_not_prevented(tmp_path: Path) -> None:
    # POSIX has no share-mode denial: the write below succeeds, and the pin reports it when the
    # operation ends. This is the documented difference to the Windows pin, which refuses the
    # write itself. Growing the file keeps the test independent of timestamp granularity.
    path = _stage(tmp_path)

    with pytest.raises(media_module.AVMediaAdapterError) as raised:
        with media_module._pin_regular_media(path, len(_PAYLOAD) * 2):
            path.write_bytes(_PAYLOAD + b"B" * 16)

    assert raised.value.code == "media_output_invalid"
    assert path.read_bytes() == _PAYLOAD + b"B" * 16


def test_the_executable_pin_on_posix_never_reaches_the_media_read_pin(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # `pin_exact_executable` returns through `posix_exec_pin` before the Windows pin call it
    # contains, so the media read pin is never an executable pin on a POSIX host.
    admitted: list[tuple[Path, str]] = []

    @contextmanager
    def recording_active_pin(
        path: Path, digest: str, *, charge: object = None
    ) -> Iterator[SimpleNamespace]:
        admitted.append((path, digest))
        yield SimpleNamespace(identity=(1, 2, 3, 4))

    def forbidden(_path: Path) -> int:
        raise AssertionError("the executable pin reached the media read pin")

    monkeypatch.setattr(exec_pin_module, "active_pin", recording_active_pin)
    monkeypatch.setattr(admission, "windows_open_read_pin", forbidden)
    tool = tmp_path / "tool"

    with admission.pin_exact_executable(tool, "0" * 64) as identity:
        assert identity == (1, 2, 3, 4)

    assert admitted == [(tool, "0" * 64)]
