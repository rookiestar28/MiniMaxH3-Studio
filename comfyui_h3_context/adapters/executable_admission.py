"""Exact Windows executable admission shared by media use and media runtime discovery.

The primitive opens one existing executable without write/delete sharing, hashes the pinned bytes
and re-checks the file identity. It never executes anything. `QualifiedAVMediaAdapter` wraps it
for every spawn, and the media runtime discovery worker uses it to admit a candidate pair, so the
two cannot drift into different notions of which file is the qualified tool.

INTEGRITY: the executed bytes must match the pinned SHA-256 build used for render qualification
and output determinism. This protects check-to-use integrity during benign concurrent changes:
package-manager or installer updates to PATH/environment copies, antivirus quarantine/restore,
sync, interrupted extraction and runtime-manager replacement, including path/link aliasing.
It does not isolate an attacker running as the same user with write access to this extension or
ComfyUI, or defend against administrator or kernel compromise. The Windows handle denies write
and delete sharing while allowing read/execute; it is not an exclusive lock. Admission rejects
multiple hard links and reparse points, and rechecks volume serial, file index, size and nanosecond
mtime through the file identity reported by Python's Windows stat implementation.

POSIX media files: `windows_open_read_pin` also serves non-Windows hosts for the staged media
files an authoring probe reads (not for executables, which `posix_exec_pin` pins). POSIX has no
share-mode denial, so there the pin detects a replacement or an in-place change through the
callers' identity re-checks (device, inode, size, nanosecond mtime) and the link count, but it
does not exclude a writer. The staged copies live in the adapter's private directory (mode 0700,
owned by the process user), and the threat model above already excludes a same-user attacker.
"""

from __future__ import annotations

import errno
import hashlib
import os
import stat
import threading
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from pathlib import Path

from ..core.safe_paths import UnsafePathError, _native_io_path, validate_regular_file
from .segment_artifact_store import (
    ArtifactStoreError,
    _identity,
    _is_link_or_reparse,
    _validated_directories,
)

MAX_EXECUTABLE_BYTES = 512 * 1024 * 1024
_READ_CHUNK_BYTES = 1024 * 1024

FileIdentity = tuple[int, int, int, int]


class ExecutableAdmissionError(RuntimeError):
    """Content-free admission failure with one closed code."""

    def __init__(self, code: str) -> None:
        self.code = code
        super().__init__(code)


def _posix_open_read_pin(path: Path) -> int:
    """Open one regular media file read-only for a POSIX integrity pin and return its descriptor.

    The caller has already validated the directories and the leaf and re-checks the file
    identity before, during and after its read. This function refuses anything that is not one
    regular file with a single link, closes the descriptor on every refusal, and never returns a
    descriptor it has not checked.
    """

    # INTEGRITY: this pin detects a replacement or an in-place change, but it cannot exclude a
    # writer, because POSIX has no share-mode denial. Do not "strengthen" it with an advisory
    # lock (`flock`, `lockf`): advisory locks bind only cooperating processes and would suggest an
    # exclusion that does not exist. Keep the three refusals below instead:
    # - `O_NOFOLLOW`: without it a leaf swapped for a symlink is read through to another file.
    # - `O_NONBLOCK`: without it opening a FIFO that replaced the leaf blocks the worker forever;
    #   the regular-file check below then refuses it. It has no effect on a regular file.
    # - `st_nlink == 1`: a second hard link lets another path rewrite the bytes being read.
    flags = (
        os.O_RDONLY
        | getattr(os, "O_NOFOLLOW")  # noqa: B009
        | getattr(os, "O_CLOEXEC")  # noqa: B009
        | getattr(os, "O_NONBLOCK")  # noqa: B009
    )
    from .posix_exec_pin import PosixPinError

    try:
        descriptor = os.open(path, flags)
    except OSError as exc:
        # Translate only ELOOP (a symlink leaf), as `posix_exec_pin` does; any other open
        # failure keeps its errno for the caller.
        if exc.errno == errno.ELOOP:
            raise PosixPinError("not_regular") from exc
        raise
    try:
        opened = os.fstat(descriptor)
        if not stat.S_ISREG(opened.st_mode):
            raise PosixPinError("not_regular")
        if opened.st_nlink != 1:
            raise PosixPinError("multiple_links")
    except BaseException:
        os.close(descriptor)
        raise
    return descriptor


def windows_open_read_pin(path: Path) -> int:
    """Open an existing regular file for an integrity pin: Windows without write/delete sharing.

    CRITICAL: the name is historical and the function is cross-platform. On POSIX it returns a
    read-only descriptor that detects but does not exclude writers (`_posix_open_read_pin`). Do
    not rename it or split the callers: a file whose bytes are part of the renderer qualification
    evidence imports this name, so a rename would invalidate that evidence. Do not route an
    executable here on POSIX: `pin_exact_executable` returns through `posix_exec_pin` before it
    reaches this function there.
    """

    if os.name == "posix":
        return _posix_open_read_pin(path)
    if os.name != "nt":
        raise OSError("Windows pin unavailable")
    import ctypes
    import msvcrt

    # CRITICAL: Linux Python stubs omit Windows-only ctypes/msvcrt symbols; this branch is
    # reached only for the explicitly gated Windows pin path.
    win_dll = getattr(ctypes, "WinDLL")  # noqa: B009
    get_last_error = getattr(ctypes, "get_last_error")  # noqa: B009
    open_osfhandle = getattr(msvcrt, "open_osfhandle")  # noqa: B009
    kernel32 = win_dll("kernel32", use_last_error=True)
    create_file = kernel32.CreateFileW
    create_file.argtypes = (
        ctypes.c_wchar_p,
        ctypes.c_uint32,
        ctypes.c_uint32,
        ctypes.c_void_p,
        ctypes.c_uint32,
        ctypes.c_uint32,
        ctypes.c_void_p,
    )
    create_file.restype = ctypes.c_void_p
    # INTEGRITY: keep write/delete sharing denied through spawn/use; allowing either permits
    # concurrent replacement after hashing. Read/execute sharing remains allowed, not exclusive.
    # CRITICAL: this pin opens staged media at the store's depth as well as executables;
    # CreateFileW refuses a plain 260-character path when long paths are off (REPLY-1757's
    # failure family). Hand it the syscall operand; the caller keeps the ordinary spelling.
    handle = create_file(
        str(_native_io_path(path)),
        0x80000000,
        0x00000001,
        None,
        3,
        0x00000080 | 0x00200000,
        None,
    )
    if handle == ctypes.c_void_p(-1).value or handle is None:
        raise OSError(get_last_error(), "CreateFileW read pin failed")
    try:
        return int(
            open_osfhandle(
                int(handle),
                os.O_RDONLY | getattr(os, "O_BINARY", 0),
            )
        )
    except OSError:
        kernel32.CloseHandle(ctypes.c_void_p(handle))
        raise


_SCOPE = threading.local()


@contextmanager
def executable_pin_scope() -> Iterator[None]:
    """Verify each executable once for the media operation the calling thread runs in this block.

    Inside a scope the first pin of a file hashes it and keeps that descriptor; later pins of the
    same file and digest re-check the held descriptor's identity instead of hashing again. The
    descriptor is the proof: it was opened without write or delete sharing, so the hashed bytes
    cannot change while it is held. Every descriptor is closed when the outermost scope exits.

    CRITICAL: a scope must not outlive one media operation, and must sit inside the media runtime
    lease. A descriptor held between operations blocks the replacement of the runtime's own files,
    which the runtime manager performs before it detaches the old binding.
    """

    if os.name == "posix":
        from .posix_exec_pin import posix_pin_scope

        with posix_pin_scope():
            yield
        return
    if getattr(_SCOPE, "pins", None) is not None:
        yield
        return
    pins: dict[tuple[str, str], tuple[int, FileIdentity]] = {}
    _SCOPE.pins = pins
    try:
        yield
    finally:
        _SCOPE.pins = None
        for descriptor, _ in pins.values():
            try:
                os.close(descriptor)
            except OSError:
                pass


@contextmanager
def pin_exact_executable(
    path: Path,
    expected_sha256: str,
    *,
    charge: Callable[[int], None] | None = None,
    passthrough: tuple[type[BaseException], ...] = (),
) -> Iterator[FileIdentity]:
    """Pin and hash one exact Windows executable across process spawn/use.

    Hold the qualified bytes against benign concurrent replacement and path aliasing for this
    operation. This provides integrity within the trusted host, not same-user attacker isolation;
    see the module threat model. Recheck the admitted path and held descriptor's file identity.

    `charge` receives the size of every chunk before it is hashed and may raise an
    `ExecutableAdmissionError` to stop a caller whose total byte or time budget is exhausted.
    `passthrough` names exception types that propagate unchanged from the pinned block, which is
    how the adapter keeps its own closed errors from being re-coded as a capability change.
    """

    if os.name == "posix":
        from .posix_exec_pin import PosixPinError, active_pin

        # CRITICAL: this active same-thread pin must reach descriptor exec at the runner; hashing
        # here then spawning the pathname would permit a substituted executable after admission.
        try:
            with active_pin(path, expected_sha256, charge=charge) as pin:
                yield pin.identity
        except ExecutableAdmissionError:
            raise
        except BaseException as exc:
            if passthrough and isinstance(exc, passthrough):
                raise
            if isinstance(exc, (PosixPinError, OSError, RuntimeError)):
                raise ExecutableAdmissionError("adapter_capability_changed") from exc
            raise
        return
    if os.name != "nt":
        raise ExecutableAdmissionError("adapter_unavailable")
    pins: dict[tuple[str, str], tuple[int, FileIdentity]] | None = getattr(_SCOPE, "pins", None)
    key = (os.path.normcase(str(path)), expected_sha256.casefold())
    held = None if pins is None else pins.get(key)
    descriptor: int | None = None
    owned = True
    try:
        with _validated_directories(path.parent):
            admitted = validate_regular_file(path, maximum_bytes=MAX_EXECUTABLE_BYTES)
            before = admitted.lstat()
            if before.st_nlink != 1 or _is_link_or_reparse(admitted, before):
                raise ExecutableAdmissionError("adapter_capability_changed")
            if held is not None:
                # Verified earlier in this scope. The held descriptor still denies writers, so
                # only the identity of the path and of the descriptor is checked again.
                descriptor, identity = held
                owned = False
                if _identity(before) != identity or _identity(os.fstat(descriptor)) != identity:
                    raise ExecutableAdmissionError("adapter_capability_changed")
            else:
                descriptor = windows_open_read_pin(admitted)
                opened = os.fstat(descriptor)
                if (
                    not stat.S_ISREG(opened.st_mode)
                    or opened.st_nlink != 1
                    or _identity(opened) != _identity(before)
                ):
                    raise ExecutableAdmissionError("adapter_capability_changed")
                digest = hashlib.sha256()
                total = 0
                while True:
                    chunk = os.read(descriptor, _READ_CHUNK_BYTES)
                    if not chunk:
                        break
                    total += len(chunk)
                    if total > MAX_EXECUTABLE_BYTES:
                        raise ExecutableAdmissionError("adapter_capability_changed")
                    if charge is not None:
                        charge(len(chunk))
                    digest.update(chunk)
                after = admitted.lstat()
                if (
                    after.st_nlink != 1
                    or _is_link_or_reparse(admitted, after)
                    or _identity(after) != _identity(opened)
                    or digest.hexdigest().casefold() != expected_sha256.casefold()
                ):
                    raise ExecutableAdmissionError("adapter_capability_changed")
                identity = _identity(opened)
                if pins is not None:
                    pins[key] = (descriptor, identity)
                    owned = False
            yield identity
            final = admitted.lstat()
            if (
                final.st_nlink != 1
                or _is_link_or_reparse(admitted, final)
                or _identity(final) != identity
                or _identity(os.fstat(descriptor)) != identity
            ):
                raise ExecutableAdmissionError("adapter_capability_changed")
    except ExecutableAdmissionError:
        raise
    except BaseException as exc:
        # IMPORTANT: a caller's own closed error must leave the pin exactly as it entered. The
        # adapter's error type is itself a RuntimeError, so without this check the generic
        # translation below would turn every in-use media failure into a capability change.
        if passthrough and isinstance(exc, passthrough):
            raise
        if isinstance(exc, (ArtifactStoreError, UnsafePathError, OSError, RuntimeError)):
            raise ExecutableAdmissionError("adapter_capability_changed") from exc
        raise
    finally:
        if descriptor is not None and owned:
            os.close(descriptor)


__all__ = [
    "MAX_EXECUTABLE_BYTES",
    "ExecutableAdmissionError",
    "FileIdentity",
    "executable_pin_scope",
    "pin_exact_executable",
    "windows_open_read_pin",
]
