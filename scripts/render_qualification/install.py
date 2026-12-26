"""Install an issued version 3 contract: the contract file and the one reviewed digest literal.

The loader's switch to version 3 is a reviewed code change; this step writes data only. It leaves a
receipt beside the run's evidence, which the two packaged phases require.
"""

from __future__ import annotations

import argparse
import json
import re
import subprocess
import sys
from collections.abc import Callable, Sequence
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
    read_json,
    require,
    safe_path,
    sha256_file,
    write_json,
)
from scripts.render_qualification.platform_session import running_class  # noqa: E402

INSTALLATION_SCHEMA: Final = "h3.authoring.renderer_qualification_installation.v1"
RECEIPT: Final = "candidate-installation.json"
LOADER: Final = "comfyui_h3_context/adapters/authoring_renderer_qualification.py"
CONTRACT: Final = "comfyui_h3_context/contracts/authoring_renderer_qualification_v3.json"
# The one assignment this step rewrites, in either of its two spellings.
_LITERAL: Final = re.compile(
    r"^_ACCEPTED_EVIDENCE: Final\[str \| None\] = "
    r'(?:None|\(\s*"sha256:[0-9a-f]{64}"\s*\))(?=\r?$)',
    re.MULTILINE,
)
_IDENTIFY: Final = (
    "from comfyui_h3_context.adapters import authoring_renderer_qualification as loader\n"
    "print(loader.load_renderer_qualification().qualification_fingerprint)\n"
)


def installed_files(evidence: Path) -> dict[str, str]:
    """The two files an installation against this evidence's freeze wrote, with their digests."""
    receipt = evidence / RECEIPT
    if not receipt.is_file():
        return {}
    body = read_json(receipt)
    require(
        body.get("schema") == INSTALLATION_SCHEMA
        and body.get("frozenInputsSha256") == sha256_file(evidence / "frozen-inputs.json")
        and set(body.get("files", ())) == {LOADER, CONTRACT},
        "installation_not_valid",
    )
    return {name: row["installedSha256"] for name, row in body["files"].items()}


def _admissible(document_path: Path, host: HostClass) -> tuple[Any, str]:
    """The document and the identity the loader would give ``host``; each profile is this tree's."""
    try:
        document = qualification._read_contract(document_path)
        identities = {
            name: qualification._select_profile_identity(document, HostClass(name))
            for name in document["profiles"]
        }
        return document, identities[host.value].qualification_fingerprint
    except (OSError, KeyError, TypeError, ValueError):
        raise RuntimeError("document_not_admissible_for_this_tree") from None


def install(
    document_path: Path, evidence: Path, *, root: Path, identify: Callable[[], str]
) -> dict[str, Any]:
    """Write the two files under ``root`` and the receipt; ``identify`` asks the new loader."""
    require(qualification._EVIDENCE.name == Path(CONTRACT).name, "loader_not_wired_to_version_3")
    require(not (evidence / RECEIPT).exists(), "already_installed")
    frozen_path = evidence / "frozen-inputs.json"
    frozen = {row["path"]: row["sha256"] for row in read_json(frozen_path)["subject_catalogue"]}
    loader, contract = root / LOADER, root / CONTRACT
    # CRITICAL: the two files must be as frozen. Otherwise the receipt would carry an unreviewed
    # loader edit into the packaged phases under the installed digest.
    require(frozen.get(LOADER) == sha256_file(loader), "loader_changed_since_freeze")
    before = sha256_file(contract) if contract.is_file() else None
    require(before == frozen.get(CONTRACT), "contract_changed_since_freeze")
    document, expected = _admissible(document_path, running_class())
    source = loader.read_bytes().decode("utf-8")
    require(len(_LITERAL.findall(source)) == 1, "accepted_digest_literal_not_found_once")
    newline = "\r\n" if "\r\n" in source else "\n"
    literal = newline.join(
        (
            "_ACCEPTED_EVIDENCE: Final[str | None] = (",
            f'    "{canonical_fingerprint(document)}"',
            ")",
        )
    )
    contract.write_bytes(document_path.read_bytes())
    loader.write_bytes(_LITERAL.sub(lambda _match: literal, source).encode("utf-8"))
    require(identify() == expected, "installed_loader_identity_differs")
    receipt = {
        "schema": INSTALLATION_SCHEMA,
        "frozenInputsSha256": sha256_file(frozen_path),
        "documentFingerprint": canonical_fingerprint(document),
        "files": {
            name: {"frozenSha256": frozen.get(name), "installedSha256": sha256_file(root / name)}
            for name in (LOADER, CONTRACT)
        },
    }
    write_json(evidence / RECEIPT, receipt)
    return receipt


def _identify_in_a_fresh_interpreter() -> str:
    result = subprocess.run(
        [sys.executable, "-B", "-c", _IDENTIFY],
        cwd=ROOT,
        stdin=subprocess.DEVNULL,
        capture_output=True,
        text=True,
        timeout=120,
    )
    require(result.returncode == 0, "installed_loader_refuses")
    return result.stdout.strip()


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter
    )
    parser.add_argument("--document", type=Path, required=True, help="the file `issue.py` wrote")
    parser.add_argument("--evidence", type=Path, required=True, help="the run on this host")
    arguments = parser.parse_args(argv)
    evidence = arguments.evidence.absolute()
    safe_path(evidence)
    receipt = install(
        arguments.document.absolute(),
        evidence,
        root=ROOT,
        identify=_identify_in_a_fresh_interpreter,
    )
    print(
        json.dumps(
            {
                "status": "INSTALLED_PENDING_PACKAGED_PHASES",
                "documentFingerprint": receipt["documentFingerprint"],
            }
        )
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
