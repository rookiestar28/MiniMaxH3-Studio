"""Injected PID reuse cannot turn an unrelated parent's children into owned descendants."""

from __future__ import annotations

import os
from pathlib import Path

import pytest

import comfyui_h3_context.adapters.posix_job_supervisor as supervisor


@pytest.mark.parametrize("phase", ["before_snapshot", "after_child_admission"])
def test_parent_start_identity_must_surround_descendant_admission(
    phase: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    parent, child = 4242, 9001
    original = supervisor._OwnedProcess(parent, 100, 700)
    owned = {(parent, 100): original}
    calls = 0
    admitted: list[int] = []
    closed: list[int] = []

    def identity(pid: int) -> tuple[int, int]:
        nonlocal calls
        if pid == parent:
            calls += 1
            return os.getpid(), 100 if phase == "after_child_admission" and calls == 1 else 200
        return 0, 300

    def tasks(path: Path) -> object:
        return iter([path / str(parent)] if path.as_posix() == f"/proc/{parent}/task" else [])

    def admit(pid: int, expected_parent: int) -> supervisor._OwnedProcess:
        assert (pid, expected_parent) == (child, parent)
        admitted.append(pid)
        return supervisor._OwnedProcess(child, 300, 701)

    monkeypatch.setattr(supervisor._OwnedProcess, "alive", lambda self: True)
    monkeypatch.setattr(supervisor, "_identity", identity)
    monkeypatch.setattr(supervisor, "_admit_child", admit)
    monkeypatch.setattr(Path, "iterdir", tasks)
    monkeypatch.setattr(Path, "read_text", lambda self, **kwargs: str(child))
    monkeypatch.setattr(os, "close", closed.append)
    supervisor._discover(owned)
    assert owned == {(parent, 100): original}, "reused parent PID admitted a foreign descendant"
    assert admitted == ([] if phase == "before_snapshot" else [child])
    assert closed == ([] if phase == "before_snapshot" else [701])
