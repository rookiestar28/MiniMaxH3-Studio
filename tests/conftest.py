"""Shared pytest fixtures."""

from __future__ import annotations

import hashlib
import os
import shutil
import stat
import subprocess
from collections.abc import Callable
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import Literal

import pytest

Tool = Literal["echo", "true"]


def _matches(path: Path, tool: Tool) -> bool:
    fd = os.open(path, os.O_RDONLY)
    try:
        locator = str(path)
        descriptor = f"/proc/self/fd/{fd}"
        carriers = (
            (locator, locator, ()),
            (locator, "unrelated-argv0", ()),
            (descriptor, descriptor, (fd,)),
            (descriptor, locator, (fd,)),
            (descriptor, "unrelated-argv0", (fd,)),
        )
        for arguments in ((), ("first-argument", "second argument")):
            expected = (" ".join(arguments) + "\n").encode("ascii") if tool == "echo" else b""
            for executable, argv0, inherited in carriers:
                result = subprocess.run(
                    (argv0, *arguments),
                    executable=executable,
                    pass_fds=inherited,
                    stdin=subprocess.DEVNULL,
                    capture_output=True,
                    timeout=2,
                    check=False,
                )
                if (result.returncode, result.stdout, result.stderr) != (0, expected, b""):
                    return False
        return True
    finally:
        os.close(fd)


def _system_posix_tool(tmp_path: Path, tool: Tool) -> Path:
    """Locate a native regular executable, with a real probe before it can be used."""
    rejected: list[str] = []
    with TemporaryDirectory(dir=tmp_path) as directory:
        renamed = Path(directory) / "renamed-probe"
        for name in (f"gnu{tool}", tool):
            source = Path("/usr/bin") / name
            try:
                info = source.lstat()
                if (
                    not stat.S_ISREG(info.st_mode)
                    or info.st_uid != 0
                    or info.st_nlink != 1
                    or info.st_mode & 0o022
                    or not info.st_mode & 0o111
                ):
                    rejected.append(f"{source}: expected a root-owned regular executable leaf")
                    continue
                with source.open("rb") as executable:
                    if executable.read(4) != b"\x7fELF":
                        rejected.append(f"{source}: expected a native ELF executable")
                        continue
                shutil.copyfile(source, renamed)
                renamed.chmod(0o500)
                if _matches(renamed, tool):
                    return source
                rejected.append(f"{source}: behavior changed after rename or fd invocation")
            except (OSError, subprocess.TimeoutExpired) as exc:
                rejected.append(f"{source}: {exc}")
            finally:
                renamed.unlink(missing_ok=True)
    pytest.fail(f"No standalone {tool} fixture provider: {'; '.join(rejected)}")


@pytest.fixture
def posix_tool(tmp_path: Path) -> Callable[[Tool, str | None], tuple[Path, str]]:
    """Return a qualified system leaf or copy it to the requested fixture name."""

    def prepare(tool: Tool, basename: str | None) -> tuple[Path, str]:
        source = _system_posix_tool(tmp_path, tool)
        if basename is None:
            path = source
        else:
            path = tmp_path / basename
            shutil.copyfile(source, path)
            path.chmod(0o500)
        return path, hashlib.sha256(path.read_bytes()).hexdigest()

    return prepare
