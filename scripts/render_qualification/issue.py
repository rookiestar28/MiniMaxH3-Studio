"""Issue the version 3 contract from complete runs, one evidence directory per subject.

A subject for any host class but Windows x64 is issued only with a passing comparison of this
same apparatus against the packaged Windows contract. The document is written to `--out`; it is
not installed into the product.
"""

from __future__ import annotations

import argparse
import json
import re
import sys
from collections.abc import Mapping, Sequence
from pathlib import Path
from typing import Any, Final

_TREE = Path(__file__).resolve().parents[2]
if str(_TREE) not in sys.path:
    sys.path.insert(0, str(_TREE))

from comfyui_h3_context.adapters import (  # noqa: E402
    authoring_renderer_qualification as qualification,
)
from comfyui_h3_context.core.canonical import canonical_fingerprint  # noqa: E402
from comfyui_h3_context.core.media_host_class import HostClass  # noqa: E402
from scripts.render_qualification.common import (  # noqa: E402
    ROOT,
    apparatus_sha256,
    read_json,
    redact,
    require,
    safe_path,
)
from scripts.render_qualification.compare import COMPARISON_SCHEMA  # noqa: E402
from scripts.render_qualification.evidence import read_report  # noqa: E402

ISSUED_SCHEMA: Final = "h3.authoring.native_renderer_qualification.v3"
_SUBJECTS: Final = ("source", "public")
# The options of the two first host classes are named by their system; any other class is named by
# its whole value. CRITICAL: a new member of `HostClass` must need no edit in this package. The
# apparatus digest covers every file of it, so an edit would refuse all the runs already made.
_SHORT_NAMES: Final = {"windows-x86_64": "windows", "linux-x86_64": "linux"}
_DRIVE_PATH: Final = re.compile(r"(?<![A-Za-z0-9])[A-Za-z]:[\\/]")


def evidence_slots() -> tuple[tuple[str, HostClass, str], ...]:
    """One evidence option for every host class and subject, as (name, host class, subject)."""
    return tuple(
        (f"{_SHORT_NAMES.get(host.value, host.value.replace('-', '_'))}_{subject}", host, subject)
        for host in HostClass
        for subject in _SUBJECTS
    )


def require_comparison(receipt: Any) -> None:
    require(
        isinstance(receipt, dict)
        and receipt.get("schema") == COMPARISON_SCHEMA
        and receipt.get("status") == "PASS"
        and receipt.get("mismatches") == []
        and receipt.get("hostClass") == HostClass.WINDOWS_X86_64.value
        and receipt.get("apparatusSha256") == apparatus_sha256()
        and receipt.get("acceptedFingerprint") == qualification._ACCEPTED_EVIDENCE,
        "profile_requires_passing_windows_comparison",
    )


def build_document(profiles: Mapping[str, Mapping[str, Any]], *, comparison: Any) -> dict[str, Any]:
    """The contract for the given host classes, each admissible for this tree."""
    require(profiles and set(profiles) <= {host.value for host in HostClass}, "unknown_profile")
    if set(profiles) - {HostClass.WINDOWS_X86_64.value}:
        require_comparison(comparison)
    document = {
        "schema": ISSUED_SCHEMA,
        "profiles": {host: {"subjects": dict(subjects)} for host, subjects in profiles.items()},
    }
    for host in profiles:
        # The loader's own selection: every subject whole, and exactly one of them this tree's.
        try:
            qualification._select_profile_identity(document, HostClass(host))
        except ValueError:
            raise RuntimeError("profile_subjects_not_admissible") from None
    return document


def encode_document(document: Mapping[str, Any]) -> bytes:
    """The bytes to package: no larger than the loader reads, and naming no host path."""
    encoded = (json.dumps(document, sort_keys=True, separators=(",", ":")) + "\n").encode("utf-8")
    require(len(encoded) <= qualification._CONTRACT_BYTES, "document_exceeds_loader_bound")
    private = ((ROOT, "<repository>"), (Path.home(), "<user-home>"))
    require(
        redact(encoded, private) == encoded and not _DRIVE_PATH.search(encoded.decode("utf-8")),
        "issued_document_carries_a_host_path",
    )
    return encoded


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter
    )
    slots = evidence_slots()
    for name, _, _ in slots:
        parser.add_argument(
            "--" + name.replace("_", "-"), type=Path, help="evidence directory of a complete run"
        )
    parser.add_argument("--comparison-receipt", type=Path)
    parser.add_argument("--out", type=Path, required=True, help="a new file inside this tree")
    arguments = parser.parse_args(argv)
    out = arguments.out.absolute()
    safe_path(out)
    profiles: dict[str, dict[str, Any]] = {}
    for name, host, subject in slots:
        directory: Path | None = getattr(arguments, name)
        if directory is None:
            continue
        evidence = directory.absolute()
        safe_path(evidence)
        profiles.setdefault(host.value, {})[subject] = read_report(evidence, host)
    receipt = arguments.comparison_receipt
    document = build_document(profiles, comparison=read_json(receipt) if receipt else None)
    encoded = encode_document(document)
    with out.open("xb") as stream:
        stream.write(encoded)
    print(
        json.dumps(
            {
                "qualification_fingerprint": canonical_fingerprint(document),
                "profiles": {host: sorted(subjects) for host, subjects in profiles.items()},
                "bytes": len(encoded),
                "packaged_admission": "NOT_YET_TESTED",
            }
        )
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
