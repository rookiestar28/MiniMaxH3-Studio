"""Version 3 profile selection, on synthetic envelopes that grant no native evidence."""

from __future__ import annotations

import copy
import json
import shutil
from pathlib import Path
from typing import Any

import pytest
from test_renderer_qualification_subjects import _source_report

from comfyui_h3_context.adapters import authoring_renderer_qualification as qualification
from comfyui_h3_context.core.canonical import canonical_fingerprint
from comfyui_h3_context.core.media_host_class import HostClass

_SCHEMA = "h3.authoring.native_renderer_qualification.v3"
_HOSTS = (
    HostClass.WINDOWS_X86_64,
    HostClass.WINDOWS_ARM64,
    HostClass.LINUX_X86_64,
    HostClass.LINUX_ARM64,
)


def _profiles() -> dict[str, Any]:
    source = _source_report()
    profiles: dict[str, Any] = {}
    for host in _HOSTS:
        report = copy.deepcopy(source)
        report["implementation"] = qualification.profile_implementation_fingerprints(host)
        # Two classes of one system bind the same files, so each gets a renderer of its own:
        # without it, a subject taken from the other class would look like the right one.
        report["renderer"] = canonical_fingerprint({"unit-only-renderer": host.value})
        profiles[host.value] = {"subjects": {"source": report}}
    return {"schema": _SCHEMA, "profiles": profiles}


def test_the_linux_profile_binds_the_shared_files_and_its_own() -> None:
    windows = qualification.profile_implementation_fingerprints(HostClass.WINDOWS_X86_64)
    linux = qualification.profile_implementation_fingerprints(HostClass.LINUX_X86_64)
    assert windows == qualification.renderer_implementation_fingerprints()
    # ARM64 Windows adds no renderer file.
    assert qualification.profile_implementation_fingerprints(HostClass.WINDOWS_ARM64) == windows
    assert windows.items() <= linux.items()
    assert sorted(set(linux) - set(windows)) == [
        "adapters_posix_containment_py",
        "adapters_posix_exec_pin_py",
        "adapters_posix_job_supervisor_py",
        "adapters_posix_render_job_py",
    ]
    # Both Linux classes bind the same files, so a Linux-only edit revokes both.
    assert qualification.profile_implementation_fingerprints(HostClass.LINUX_ARM64) == linux


@pytest.mark.parametrize("host", _HOSTS)
def test_each_host_class_gets_its_own_profile(host: HostClass) -> None:
    document = _profiles()
    identity = qualification._select_profile_identity(document, host)
    report = document["profiles"][host.value]["subjects"]["source"]
    assert identity.qualification_fingerprint == canonical_fingerprint(report)


@pytest.mark.parametrize(
    "fault",
    [
        "unclassified_host",
        "profile_not_issued",
        "arm64_profile_not_issued",
        "windows_profile_not_issued",
        "windows_arm64_profile_not_issued",
        "unknown_profile",
        "no_subject",
        "extra_profile_field",
        "version_2",
    ],
)
def test_no_profile_is_chosen_for_another(fault: str) -> None:
    document = _profiles()
    host: HostClass | None = HostClass.LINUX_X86_64
    if fault == "unclassified_host":
        host = None
    elif fault == "profile_not_issued":
        del document["profiles"][HostClass.LINUX_X86_64.value]
    elif fault == "arm64_profile_not_issued":
        host = HostClass.LINUX_ARM64
        del document["profiles"][HostClass.LINUX_ARM64.value]
    elif fault == "windows_profile_not_issued":
        # The ARM64 Windows subject stays and binds the same files; x86-64 must not take it.
        host = HostClass.WINDOWS_X86_64
        del document["profiles"][HostClass.WINDOWS_X86_64.value]
    elif fault == "windows_arm64_profile_not_issued":
        host = HostClass.WINDOWS_ARM64
        del document["profiles"][HostClass.WINDOWS_ARM64.value]
    elif fault == "unknown_profile":
        document["profiles"]["linux-riscv64"] = document["profiles"][HostClass.LINUX_X86_64.value]
    elif fault == "no_subject":
        document["profiles"][HostClass.LINUX_X86_64.value]["subjects"] = {}
    elif fault == "extra_profile_field":
        document["profiles"][HostClass.LINUX_X86_64.value]["note"] = "unreviewed"
    else:
        document = {
            "schema": "h3.authoring.native_renderer_qualification.v2",
            "subjects": {"source": _source_report()},
        }
    with pytest.raises(ValueError):
        qualification._select_profile_identity(document, host)


@pytest.mark.parametrize(
    "edited,still_valid",
    [
        ("adapters/posix_containment.py", (HostClass.WINDOWS_X86_64, HostClass.WINDOWS_ARM64)),
        ("adapters/authoring_render_graph.py", ()),
    ],
)
def test_an_edit_revokes_exactly_the_profiles_that_bind_the_file(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    edited: str,
    still_valid: tuple[HostClass, ...],
) -> None:
    document = _profiles()
    package = tmp_path / "package"
    for relative in qualification._PROFILE_PATHS[HostClass.LINUX_X86_64]:
        (package / relative).parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(qualification._PACKAGE / relative, package / relative)
    monkeypatch.setattr(qualification, "_PACKAGE", package)
    for host in _HOSTS:
        qualification._select_profile_identity(document, host)
    with (package / edited).open("ab") as stream:
        stream.write(b"# edited copy\n")
    for host in _HOSTS:
        if host in still_valid:
            qualification._select_profile_identity(document, host)
        else:
            with pytest.raises(ValueError):
                qualification._select_profile_identity(document, host)


def test_a_contract_of_every_class_and_subject_is_read_whole(tmp_path: Path) -> None:
    document = _profiles()
    for profile in document["profiles"].values():
        # The other kind of subject: whole, and not this tree's.
        public = copy.deepcopy(profile["subjects"]["source"])
        public["implementation"][next(iter(public["implementation"]))] = "sha256:" + "0" * 64
        profile["subjects"]["public"] = public
    path = tmp_path / "contract.json"
    path.write_text(json.dumps(document, sort_keys=True, separators=(",", ":")), encoding="utf-8")
    assert path.stat().st_size > 65_536
    read = qualification._read_contract(path)
    for host in _HOSTS:
        report = document["profiles"][host.value]["subjects"]["source"]
        identity = qualification._select_profile_identity(read, host)
        assert identity.qualification_fingerprint == canonical_fingerprint(report)


@pytest.mark.parametrize("beyond", [0, 1])
def test_the_read_bound_alone_refuses_a_padded_contract(tmp_path: Path, beyond: int) -> None:
    body = json.dumps(_profiles()).encode("utf-8")
    path = tmp_path / "contract.json"
    path.write_bytes(body + b" " * (qualification._CONTRACT_BYTES - len(body) + beyond))
    if beyond:
        with pytest.raises(ValueError):
            qualification._read_contract(path)
    else:
        assert qualification._read_contract(path) == json.loads(body)
