"""Media tool discovery and admission on a POSIX host (the `linux-x86_64` host class).

These rows run the real admission code against real directories, so they run only where the
operating system is POSIX. The resolver-level rows stand a synthetic Linux pin row in for the
pinned pair, because the product's own Linux row names a build these hermetic files cannot be.
"""

from __future__ import annotations

import dataclasses
import hashlib
import os
from collections.abc import Iterator
from pathlib import Path

import pytest
from host_class_fixture import answering_host_class

from comfyui_h3_context.adapters.media_runtime_discovery_worker import (
    FFMPEG_NAME,
    FFPROBE_NAME,
    DiscoveryMode,
    DiscoveryOutcome,
    DiscoveryProtocolError,
    DiscoveryRequest,
    admit_request,
    lexical_local_directory,
    locator_identity,
)
from comfyui_h3_context.adapters.media_runtime_resolution import (
    MediaRuntimeConfigError,
    MediaRuntimeResolver,
    MediaRuntimeSelection,
    ResolutionReason,
    ResolutionState,
    RuntimeInputs,
    SourceKind,
    normalize_legacy_environment,
)
from comfyui_h3_context.core import media_tool_pins
from comfyui_h3_context.core.media_host_class import HostClass

pytestmark = pytest.mark.skipif(os.name != "posix", reason="POSIX executable admission")

FFMPEG_BYTES = b"hermetic ffmpeg fixture"
FFPROBE_BYTES = b"hermetic ffprobe fixture"
FFMPEG_SHA = hashlib.sha256(FFMPEG_BYTES).hexdigest()
FFPROBE_SHA = hashlib.sha256(FFPROBE_BYTES).hexdigest()


def make_pair(
    directory: Path, *, ffmpeg: bytes = FFMPEG_BYTES, ffprobe: bytes = FFPROBE_BYTES
) -> Path:
    directory.mkdir(parents=True, exist_ok=True)
    for name, payload in ((FFMPEG_NAME, ffmpeg), (FFPROBE_NAME, ffprobe)):
        path = directory / name
        path.write_bytes(payload)
        path.chmod(0o755)
    return directory


def request(*candidates: Path, mode: DiscoveryMode = DiscoveryMode.AUTO) -> DiscoveryRequest:
    return DiscoveryRequest(
        mode=mode,
        candidates=tuple(str(item) for item in candidates),
        ffmpeg_sha256=FFMPEG_SHA,
        ffprobe_sha256=FFPROBE_SHA,
        budget_ms=20_000,
    )


@pytest.fixture(autouse=True)
def _executable_mount(tmp_path: Path) -> None:
    # typeshed hides both names on Windows, where this file is skipped before the fixture runs.
    flags = getattr(os, "statvfs")(tmp_path).f_flag  # noqa: B009
    if flags & getattr(os, "ST_NOEXEC"):  # noqa: B009
        pytest.skip("the temporary directory is on a no-exec mount")


# -- the locator grammar ---------------------------------------------------------------------


def test_the_basenames_carry_no_extension_on_posix() -> None:
    assert (FFMPEG_NAME, FFPROBE_NAME) == ("ffmpeg", "ffprobe")


@pytest.mark.parametrize(
    "value",
    (
        "relative/dir",
        "",
        ".",
        "//network/share",
        "/a/../b",
        "/a\x00b",
        "/a\nb",
        "C:\\tools",
        "\\\\host\\share",
        "/" + "x" * 300,
        None,
        b"/bytes",
    ),
)
def test_non_plain_locators_are_refused(value: object) -> None:
    assert lexical_local_directory(value) is None


def test_plain_locators_normalize_and_compare_exactly() -> None:
    first = lexical_local_directory("/opt//tools/./bin/")
    assert first is not None and str(first) == "/opt/tools/bin"
    upper = lexical_local_directory("/opt/Tools/bin")
    assert upper is not None and locator_identity(first) != locator_identity(upper)


def test_a_request_with_a_windows_locator_is_a_protocol_error() -> None:
    with pytest.raises(DiscoveryProtocolError):
        DiscoveryRequest(
            mode=DiscoveryMode.AUTO,
            candidates=("C:\\tools",),
            ffmpeg_sha256=FFMPEG_SHA,
            ffprobe_sha256=FFPROBE_SHA,
            budget_ms=1000,
        )


# -- admission -------------------------------------------------------------------------------


def test_an_exact_pair_is_admitted_from_the_first_directory_that_holds_it(tmp_path: Path) -> None:
    empty = tmp_path / "empty"
    empty.mkdir()
    pair = make_pair(tmp_path / "tools")

    response = admit_request(request(empty, pair))

    assert response.outcome is DiscoveryOutcome.ADMITTED
    assert response.index == 1
    assert response.ffmpeg_identity is not None and response.ffprobe_identity is not None


def test_an_explicit_directory_admits_only_that_directory(tmp_path: Path) -> None:
    pair = make_pair(tmp_path / "tools")
    response = admit_request(request(pair, mode=DiscoveryMode.EXPLICIT))
    assert response.outcome is DiscoveryOutcome.ADMITTED and response.index == 0


@pytest.mark.parametrize(
    "variant",
    ("wrong-ffmpeg", "wrong-ffprobe", "only-ffmpeg", "only-ffprobe", "empty-file", "windows-names"),
)
def test_a_wrong_or_partial_pair_is_refused_and_never_runs(tmp_path: Path, variant: str) -> None:
    directory = tmp_path / "tools"
    if variant == "wrong-ffmpeg":
        make_pair(directory, ffmpeg=b"another build")
    elif variant == "wrong-ffprobe":
        make_pair(directory, ffprobe=b"another build")
    elif variant == "only-ffmpeg":
        make_pair(directory)
        (directory / FFPROBE_NAME).unlink()
    elif variant == "only-ffprobe":
        make_pair(directory)
        (directory / FFMPEG_NAME).unlink()
    elif variant == "empty-file":
        make_pair(directory, ffprobe=b"")
    else:
        # A Windows-named pair of the right bytes is not the POSIX pair.
        directory.mkdir()
        for name, payload in (("ffmpeg.exe", FFMPEG_BYTES), ("ffprobe.exe", FFPROBE_BYTES)):
            (directory / name).write_bytes(payload)
            (directory / name).chmod(0o755)

    auto = admit_request(request(directory))
    explicit = admit_request(request(directory, mode=DiscoveryMode.EXPLICIT))

    assert auto.outcome is DiscoveryOutcome.EXHAUSTED
    assert explicit.outcome is DiscoveryOutcome.UNSUPPORTED_PAIR


def test_a_symlinked_or_hardlinked_member_is_refused(tmp_path: Path) -> None:
    real = make_pair(tmp_path / "real")
    linked = tmp_path / "linked"
    linked.mkdir()
    (linked / FFMPEG_NAME).symlink_to(real / FFMPEG_NAME)
    (linked / FFPROBE_NAME).symlink_to(real / FFPROBE_NAME)
    hard = tmp_path / "hard"
    hard.mkdir()
    os.link(real / FFMPEG_NAME, hard / FFMPEG_NAME)
    os.link(real / FFPROBE_NAME, hard / FFPROBE_NAME)

    for directory in (linked, hard):
        assert (
            admit_request(request(directory, mode=DiscoveryMode.EXPLICIT)).outcome
            is DiscoveryOutcome.UNSUPPORTED_PAIR
        )


def test_a_symlinked_directory_is_refused_as_an_unsafe_path(tmp_path: Path) -> None:
    real = make_pair(tmp_path / "real")
    alias = tmp_path / "alias"
    alias.symlink_to(real, target_is_directory=True)

    response = admit_request(request(alias, mode=DiscoveryMode.EXPLICIT))

    assert response.outcome is DiscoveryOutcome.UNSAFE_PATH


def test_a_pair_that_changes_after_admission_is_not_admitted_again(tmp_path: Path) -> None:
    pair = make_pair(tmp_path / "tools")
    assert admit_request(request(pair)).outcome is DiscoveryOutcome.ADMITTED
    (pair / FFPROBE_NAME).write_bytes(b"swapped")
    (pair / FFPROBE_NAME).chmod(0o755)
    assert admit_request(request(pair)).outcome is DiscoveryOutcome.EXHAUSTED


def test_a_scratch_path_through_a_link_is_unsafe(tmp_path: Path) -> None:
    pair = make_pair(tmp_path / "tools")
    real = tmp_path / "real-scratch"
    real.mkdir()
    alias = tmp_path / "alias-scratch"
    alias.symlink_to(real, target_is_directory=True)
    unsafe = DiscoveryRequest(
        mode=DiscoveryMode.AUTO,
        candidates=(str(pair),),
        ffmpeg_sha256=FFMPEG_SHA,
        ffprobe_sha256=FFPROBE_SHA,
        budget_ms=20_000,
        scratch=str(alias / "scratch"),
    )
    safe = dataclasses.replace(unsafe, scratch=str(real / "scratch"))

    assert admit_request(unsafe).outcome is DiscoveryOutcome.SCRATCH_UNSAFE
    assert admit_request(safe).outcome is DiscoveryOutcome.ADMITTED


# -- resolver --------------------------------------------------------------------------------


@pytest.fixture
def linux_pin(monkeypatch: pytest.MonkeyPatch) -> Iterator[str]:
    """A synthetic `linux-x86_64` row, answered as the running host class.

    The resolver reads the pin row of the host class the process is running on. On a machine whose
    class is not `linux-x86_64` (a Linux aarch64 host has no class at all) that read falls back to
    the Windows row, so a test that compares the resolved profile with this row fails there for a
    reason that has nothing to do with the behaviour under test.
    """

    windows = media_tool_pins.MEDIA_TOOL_PINS[HostClass.WINDOWS_X86_64]
    row = dataclasses.replace(
        windows,
        host=HostClass.LINUX_X86_64,
        profile_component="btbn-test-linux",
        ffmpeg_name="ffmpeg",
        ffprobe_name="ffprobe",
    )
    monkeypatch.setitem(media_tool_pins.MEDIA_TOOL_PINS, HostClass.LINUX_X86_64, row)
    # CRITICAL: the synthetic row alone is not enough. Both the row and the answer must hold for the
    # whole test, or `result.profile == linux_pin` reads the Windows row on any host that is not
    # Linux x86-64 and the rows below go red there. Never relax that comparison and never skip on
    # another architecture; answer the class here instead.
    with answering_host_class(HostClass.LINUX_X86_64):
        yield row.profile_component


class Roots:
    def __init__(self, root: Path, served: tuple[Path, ...]) -> None:
        self.root = root
        self.served = served

    def private_root(self) -> Path:
        return self.root

    def served_roots(self) -> tuple[Path, ...]:
        return self.served


class InlineWorker:
    def run(self, request_: DiscoveryRequest, *, timeout_seconds: float) -> object:
        assert timeout_seconds > 0
        return admit_request(request_)

    def cancel(self) -> None:
        return None


def build(
    tmp_path: Path,
    *,
    path: str | None = None,
    prefix: Path | None = None,
    legacy: dict[str, str] | None = None,
    machine: str = "x86_64",
    bits: int = 64,
) -> tuple[MediaRuntimeResolver, Roots]:
    roots = Roots(
        tmp_path / "user" / "__h3_context",
        (tmp_path / "comfy" / "input", tmp_path / "comfy" / "output"),
    )
    runtime_inputs = RuntimeInputs(
        platform="linux",
        machine=machine,
        pointer_bits=bits,
        python_prefix=str(prefix) if prefix is not None else "/h3-absent-prefix",
        path=path,
        legacy=tuple(sorted((legacy or {}).items())),
    )
    service = MediaRuntimeResolver(
        host_roots=roots,
        worker=InlineWorker(),  # type: ignore[arg-type]
        package_parent=tmp_path / "package",
        inputs_provider=lambda: runtime_inputs,
        ffmpeg_sha256=FFMPEG_SHA,
        ffprobe_sha256=FFPROBE_SHA,
    )
    return service, roots


def test_the_pair_is_found_on_path_with_a_colon_separator(tmp_path: Path, linux_pin: str) -> None:
    pair = make_pair(tmp_path / "path-tools")
    service, _ = build(tmp_path, path=f"/h3-absent-one:{pair}:/h3-absent-two")

    result = service.resolve()

    assert result.state is ResolutionState.LOCATED
    assert result.source_kind is SourceKind.SYSTEM_PATH
    assert result.ffmpeg_path == pair / "ffmpeg"
    assert result.profile == linux_pin


def test_the_pair_is_found_in_the_python_prefix_bin_directory(
    tmp_path: Path, linux_pin: str
) -> None:
    prefix = tmp_path / "prefix"
    make_pair(prefix / "bin")
    service, _ = build(tmp_path, prefix=prefix)

    result = service.resolve()

    assert result.state is ResolutionState.LOCATED
    assert result.source_kind is SourceKind.PYTHON_PREFIX


def test_a_local_selection_is_authoritative_and_restore_auto_clears_it(
    tmp_path: Path, linux_pin: str
) -> None:
    local = make_pair(tmp_path / "local")
    path_tools = make_pair(tmp_path / "path-tools")
    service, _ = build(tmp_path, path=str(path_tools))
    service.write_config(
        expected_revision=0, selection=MediaRuntimeSelection.LOCAL, directory=str(local)
    )

    chosen = service.resolve()
    assert chosen.source_kind is SourceKind.LOCAL_SELECTION
    assert chosen.ffmpeg_path == local / "ffmpeg"

    (local / FFPROBE_NAME).write_bytes(b"replaced after selection")
    (local / FFPROBE_NAME).chmod(0o755)
    refused = service.resolve(rescan=True)
    assert refused.state is ResolutionState.INVALID_CONFIG
    assert refused.reason is ResolutionReason.LOCAL_SELECTION_UNSUPPORTED_PAIR

    service.write_config(expected_revision=1, selection=MediaRuntimeSelection.AUTO)
    restored = service.resolve(rescan=True)
    assert restored.state is ResolutionState.LOCATED
    assert restored.source_kind is SourceKind.SYSTEM_PATH


def test_a_relative_or_windows_selection_is_refused_before_any_probe(
    tmp_path: Path, linux_pin: str
) -> None:
    service, _ = build(tmp_path)
    for bad in ("relative/dir", "C:\\tools", "/a/../b"):
        with pytest.raises(MediaRuntimeConfigError, match="selection_invalid_path"):
            service.write_config(
                expected_revision=0, selection=MediaRuntimeSelection.LOCAL, directory=bad
            )


def test_the_legacy_override_applies_through_the_posix_grammar(
    tmp_path: Path, linux_pin: str
) -> None:
    pair = make_pair(tmp_path / "authorized")
    legacy = {
        "H3_CONTEXT_AUTHORIZED_FFMPEG_PATH": str(pair / "ffmpeg"),
        "H3_CONTEXT_AUTHORIZED_FFPROBE_PATH": str(pair / "ffprobe"),
    }
    assert normalize_legacy_environment(legacy).directory is not None
    service, _ = build(tmp_path, legacy=legacy)

    result = service.resolve()

    assert result.state is ResolutionState.LOCATED
    assert result.source_kind is SourceKind.EXPLICIT_OVERRIDE


@pytest.mark.parametrize(
    ("machine", "bits"), (("riscv64", 64), ("ppc64le", 64), ("i686", 32), ("x86_64", 32))
)
def test_other_linux_shapes_never_probe(
    tmp_path: Path, linux_pin: str, machine: str, bits: int
) -> None:
    pair = make_pair(tmp_path / "path-tools")
    service, _ = build(tmp_path, path=str(pair), machine=machine, bits=bits)

    result = service.resolve()

    assert result.state is ResolutionState.UNAVAILABLE
    assert result.reason is ResolutionReason.UNSUPPORTED_PLATFORM


@pytest.mark.parametrize("machine", ("aarch64", "arm64"))
def test_linux_arm64_shapes_probe_and_admit_the_path_pair(
    tmp_path: Path, linux_pin: str, machine: str
) -> None:
    pair = make_pair(tmp_path / "path-tools")
    service, _ = build(tmp_path, path=str(pair), machine=machine)

    result = service.resolve()

    assert result.state is ResolutionState.LOCATED
    assert result.reason is ResolutionReason.PAIR_ADMITTED
    assert result.source_kind is SourceKind.SYSTEM_PATH


def test_no_resolution_or_representation_carries_a_locator(tmp_path: Path, linux_pin: str) -> None:
    pair = make_pair(tmp_path / "secret-location")
    service, _ = build(tmp_path, path=str(pair))

    result = service.resolve()

    for text in (repr(result), repr(service)):
        assert "secret-location" not in text
