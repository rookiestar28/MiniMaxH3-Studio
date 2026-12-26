"""Fail-closed version gate for the Comfy Registry publication workflow."""

from __future__ import annotations

import argparse
import calendar
import importlib
import re
import subprocess
import sys
import types
from collections.abc import Mapping, Sequence
from datetime import date
from pathlib import Path
from typing import Any, NamedTuple

if sys.version_info >= (3, 11):
    import tomllib
else:  # pragma: no cover - exercised by the pinned Python 3.10 publication environment
    import tomli as tomllib

ROOT = Path(__file__).resolve().parents[1]
PYPROJECT = ROOT / "pyproject.toml"
SEMVER = re.compile(
    r"^(?P<major>0|[1-9][0-9]*)\.(?P<minor>0|[1-9][0-9]*)\.(?P<patch>0|[1-9][0-9]*)$"
)
FULL_SHA = re.compile(r"^[0-9a-f]{40}$")


# A pinned media tool build may be at most this many months old at the release date.
MEDIA_PIN_MAX_AGE_MONTHS = 18
# An explicit, dated owner exception per host class: `{"linux-x86_64": "2027-03-31"}` excuses the
# age rule for that row through the given release date and is recorded here with its reason.
MEDIA_PIN_AGE_EXCEPTIONS: dict[str, str] = {}


class MediaPinSecurityException(NamedTuple):
    """Upstream fixes that no published release build of one pinned host class holds yet."""

    fix_ids: tuple[str, ...]
    reason: str
    expires: str  # ISO date; the last release date this entry covers


# Open security fixes the owner accepted for a bounded time, per host class. It excuses only what
# it lists: the age rule keeps its own table above, and the release operator's attestation names
# this one. An empty table is the normal state.
# Read from upstream master at e14354e603 (2026-12-26): the fixes to a demuxer, decoder, encoder or
# filter the product uses whose unfixed code is in the pinned build. The four pins were built from
# one upstream commit, so they miss the same fixes.
_UNRELEASED_FIXES = (
    "3a943f7135",
    "efdf1824dd",
    "d4f1093406",
    "3d2d0fa82c",
    "73ed3b21af",  # pragma: allowlist secret
    "c3fb0a1192",  # pragma: allowlist secret
    "0caba94885",
    "3d91033988",
    "4ed0aaec95",
    "2ae0be4642",
    "e7d776b16d",
    "a2364fbe4d",  # pragma: allowlist secret
    "9897ff07bb",
    "3023eab071",
)
_UNRELEASED_REASON = (
    "upstream memory-safety fixes that the pinned build does not yet hold; "
    "no release build holds them"
)
MEDIA_PIN_SECURITY_EXCEPTIONS: dict[str, tuple[MediaPinSecurityException, ...]] = {
    host: (MediaPinSecurityException(_UNRELEASED_FIXES, _UNRELEASED_REASON, "2027-03-26"),)
    for host in ("linux-arm64", "linux-x86_64", "windows-arm64", "windows-x86_64")
}
_PIN_SHA256 = re.compile(r"^[0-9a-f]{64}$")
_PIN_DIGEST = re.compile(r"^sha256:[0-9a-f]{64}$")
_PIN_RELEASE_PAGE = re.compile(
    r"^https://github\.com/[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+/releases/tag/[A-Za-z0-9._-]+$"
)


class PublishGuardError(ValueError):
    """Raised when publication eligibility cannot be proven safely."""


def _table(value: object, field: str) -> dict[str, Any]:
    if not isinstance(value, dict):
        raise PublishGuardError(f"{field} must be a TOML table")
    return value


def parse_project_version(data: bytes, source: str) -> tuple[str, tuple[int, int, int]]:
    """Parse one strict three-part project version without importing project code."""

    try:
        document = tomllib.loads(data.decode("utf-8-sig"))
    except (UnicodeDecodeError, tomllib.TOMLDecodeError) as exc:
        raise PublishGuardError(f"cannot parse {source}: {exc}") from exc
    project = _table(document.get("project"), f"{source} [project]")
    version = project.get("version")
    if not isinstance(version, str):
        raise PublishGuardError(f"{source} project.version must be a string")
    match = SEMVER.fullmatch(version)
    if match is None:
        raise PublishGuardError(f"{source} project.version must be X.Y.Z")
    parts = tuple(int(match.group(name)) for name in ("major", "minor", "patch"))
    return version, (parts[0], parts[1], parts[2])


def read_current_version(path: Path | None = None) -> tuple[str, tuple[int, int, int]]:
    target = PYPROJECT if path is None else path
    try:
        return parse_project_version(target.read_bytes(), target.as_posix())
    except OSError as exc:
        raise PublishGuardError(f"cannot read {target.as_posix()}: {exc}") from exc


def read_previous_version_from_git(ref: str) -> tuple[str, tuple[int, int, int]] | None:
    if FULL_SHA.fullmatch(ref) is None or ref == "0" * 40:
        raise PublishGuardError("previous ref must be one non-zero full Git SHA")
    try:
        commit_probe = subprocess.run(
            ["git", "cat-file", "-e", f"{ref}^{{commit}}"],
            cwd=ROOT,
            check=False,
            capture_output=True,
            timeout=15,
        )
    except subprocess.TimeoutExpired as exc:
        raise PublishGuardError("reading the previous Git commit timed out") from exc
    if commit_probe.returncode != 0:
        raise PublishGuardError("cannot read the previous Git commit")

    try:
        manifest_probe = subprocess.run(
            ["git", "ls-tree", "-z", "--name-only", ref, "--", "pyproject.toml"],
            cwd=ROOT,
            check=False,
            capture_output=True,
            timeout=15,
        )
    except subprocess.TimeoutExpired as exc:
        raise PublishGuardError("probing the previous pyproject.toml timed out") from exc
    # IMPORTANT: a proven commit without this path is the initial-publication state; every other
    # Git lookup failure remains an error rather than silently authorizing a release.
    if manifest_probe.returncode != 0:
        raise PublishGuardError("cannot determine whether the previous pyproject.toml exists")
    if manifest_probe.stdout == b"":
        return None
    if manifest_probe.stdout != b"pyproject.toml\0":
        raise PublishGuardError("previous pyproject.toml lookup returned an unexpected path")

    try:
        result = subprocess.run(
            ["git", "show", f"{ref}:pyproject.toml"],
            cwd=ROOT,
            check=False,
            capture_output=True,
            timeout=15,
        )
    except subprocess.TimeoutExpired as exc:
        raise PublishGuardError("reading the previous pyproject.toml timed out") from exc
    if result.returncode != 0:
        raise PublishGuardError("cannot read pyproject.toml from the previous Git SHA")
    return parse_project_version(result.stdout, "previous pyproject.toml")


def read_checked_out_commit(root: Path = ROOT) -> str:
    """Resolve the exact checked-out commit without accepting a symbolic caller ref."""

    try:
        result = subprocess.run(
            ["git", "rev-parse", "--verify", "HEAD^{commit}"],
            cwd=root,
            check=False,
            capture_output=True,
            timeout=15,
        )
    except (OSError, subprocess.TimeoutExpired) as exc:
        raise PublishGuardError("cannot resolve the checked-out candidate commit") from exc
    try:
        commit = result.stdout.decode("ascii", errors="strict").strip()
    except UnicodeDecodeError as exc:
        raise PublishGuardError("checked-out candidate identity is invalid") from exc
    if result.returncode != 0 or FULL_SHA.fullmatch(commit) is None or commit == "0" * 40:
        raise PublishGuardError("cannot resolve the checked-out candidate commit")
    return commit


def validate_candidate_identity(current_ref: str, expected_candidate: str) -> str:
    """Bind event identity, explicit expectation and actual HEAD to one commit."""

    # CRITICAL: never pass either untrusted identity back to Git; only the fixed HEAD probe runs.
    if FULL_SHA.fullmatch(current_ref) is None or current_ref == "0" * 40:
        raise PublishGuardError("current ref must be one non-zero full Git SHA")
    if FULL_SHA.fullmatch(expected_candidate) is None or expected_candidate == "0" * 40:
        raise PublishGuardError("expected candidate must be one non-zero full Git SHA")
    if current_ref != expected_candidate:
        raise PublishGuardError("expected candidate does not match the event candidate")
    checked_out = read_checked_out_commit(ROOT)
    if checked_out != current_ref:
        raise PublishGuardError("checked-out HEAD does not match the event candidate")
    return checked_out


def add_months(day: date, months: int) -> date:
    """`day` plus whole calendar months, clamped to the last day of a shorter month."""

    index = day.year * 12 + (day.month - 1) + months
    year, month_index = divmod(index, 12)
    month = month_index + 1
    return date(year, month, min(day.day, calendar.monthrange(year, month)[1]))


def media_pin_age_exceeded(build_date: date, release_date: date) -> bool:
    """True when a build made on `build_date` is more than 18 months old on `release_date`."""

    return release_date > add_months(build_date, MEDIA_PIN_MAX_AGE_MONTHS)


def media_runtime_pin_currency(
    rows: Sequence[Mapping[str, object]],
    release_date: date,
    *,
    exceptions: Mapping[str, str] | None = None,
) -> list[str]:
    """Record and age failures of the pinned media tool rows; an empty list means current.

    Pure: the caller supplies the rows and the release date, so no test reads the clock. A row is
    refused when its record is incomplete or inconsistent, when its build date lies in the future
    or when its age exceeds the limit without a dated exception that still covers `release_date`.
    """

    excused = MEDIA_PIN_AGE_EXCEPTIONS if exceptions is None else exceptions
    failures: list[str] = []
    for row in rows:
        host = str(row.get("host", "?"))
        try:
            built = date.fromisoformat(str(row.get("pinned_build_date")))
        except ValueError:
            failures.append(f"{host}: pinned_build_date is not an ISO date")
            built = None
        size = row.get("archive_bytes")
        if type(size) is not int or size <= 0:
            failures.append(f"{host}: archive_bytes must be a positive integer")
        digest = str(row.get("archive_sha256"))
        if _PIN_SHA256.fullmatch(digest) is None:
            failures.append(f"{host}: archive_sha256 is not a lowercase SHA-256")
        asset_digest = str(row.get("github_asset_digest"))
        if _PIN_DIGEST.fullmatch(asset_digest) is None or asset_digest != f"sha256:{digest}":
            failures.append(f"{host}: the GitHub asset digest does not match archive_sha256")
        page = str(row.get("release_page_url"))
        if _PIN_RELEASE_PAGE.fullmatch(page) is None or not page.endswith(
            "/" + str(row.get("build_version"))
        ):
            failures.append(f"{host}: the release page does not name the pinned build")
        if built is None:
            continue
        if built > release_date:
            failures.append(f"{host}: pinned_build_date lies after the release date")
        elif media_pin_age_exceeded(built, release_date):
            limit = excused.get(host)
            try:
                covered = limit is not None and release_date <= date.fromisoformat(limit)
            except ValueError:
                covered = False
            if not covered:
                failures.append(
                    f"{host}: the pinned build is older than {MEDIA_PIN_MAX_AGE_MONTHS} months"
                )
    return failures


def media_pin_security_exception_failures(
    rows: Sequence[Mapping[str, object]],
    release_date: date,
    *,
    exceptions: Mapping[str, Sequence[MediaPinSecurityException]] | None = None,
) -> list[str]:
    """Why the dated security exceptions cannot stand for a release on `release_date`.

    Pure, like the currency check. An entry is refused when its host class is not a pinned row, when
    it names no fix or gives no reason, or when its date cannot be read or lies before the release
    date.
    """

    listed = MEDIA_PIN_SECURITY_EXCEPTIONS if exceptions is None else exceptions
    hosts = {str(row.get("host")) for row in rows}
    failures: list[str] = []
    for host, entries in sorted(listed.items()):
        if host not in hosts:
            failures.append(f"{host}: a security exception names no pinned host class")
        for entry in entries:
            if not entry.fix_ids or not all(fix.strip() for fix in entry.fix_ids):
                failures.append(f"{host}: a security exception names no fix")
            if not entry.reason.strip():
                failures.append(f"{host}: a security exception gives no reason")
            try:
                expires = date.fromisoformat(entry.expires)
            except ValueError:
                failures.append(f"{host}: a security exception has no readable date")
                continue
            if expires < release_date:
                failures.append(f"{host}: a security exception expired on {entry.expires}")
    return failures


def media_pin_security_exception_record() -> list[dict[str, object]]:
    """The listed security exceptions as plain values, for the release receipt."""

    return [
        {
            "host": host,
            "fix_ids": list(entry.fix_ids),
            "reason": entry.reason,
            "expires": entry.expires,
        }
        for host, entries in sorted(MEDIA_PIN_SECURITY_EXCEPTIONS.items())
        for entry in entries
    ]


def load_media_pin_rows(root: Path = ROOT) -> list[dict[str, object]]:
    """The pinned media tool rows of `root`, read without importing the package's adapters.

    CRITICAL: the package root imports every adapter, which the publication environment need not
    carry. The two parent packages are stood in by empty modules for this one import and every
    module added meanwhile is removed afterwards, so nothing half-imported stays behind.
    """

    package = root / "comfyui_h3_context"
    before = set(sys.modules)
    stubbed: list[str] = []
    try:
        for name, path in (
            ("comfyui_h3_context", package),
            ("comfyui_h3_context.core", package / "core"),
        ):
            if name not in sys.modules:
                stub = types.ModuleType(name)
                stub.__path__ = [str(path)]
                sys.modules[name] = stub
                stubbed.append(name)
        table = importlib.import_module("comfyui_h3_context.core.media_tool_pins").MEDIA_TOOL_PINS
        return [
            {
                "host": host.value,
                "build_version": pin.build_version,
                "pinned_build_date": pin.pinned_build_date,
                "archive_filename": pin.archive_filename,
                "archive_bytes": pin.archive_bytes,
                "archive_sha256": pin.archive_sha256,
                "github_asset_digest": pin.github_asset_digest,
                "release_page_url": pin.release_page_url,
            }
            for host, pin in sorted(table.items(), key=lambda item: item[0].value)
        ]
    finally:
        if stubbed:
            for name in set(sys.modules) - before:
                if name == "comfyui_h3_context" or name.startswith("comfyui_h3_context."):
                    sys.modules.pop(name, None)


def decide_publish(
    current: tuple[str, tuple[int, int, int]],
    previous: tuple[str, tuple[int, int, int]] | None,
) -> tuple[bool, str]:
    if previous is None:
        return True, "initial_version"
    current_text, current_parts = current
    previous_text, previous_parts = previous
    if current_parts == previous_parts:
        return False, "version_unchanged"
    if current_parts < previous_parts:
        raise PublishGuardError(
            f"project.version downgrade is not publishable: {previous_text} -> {current_text}"
        )
    return True, "version_increased"


def validate_event_expectations(
    event_name: str,
    *,
    expected_version: str | None,
    current_version: str,
    should_publish: bool,
) -> None:
    if event_name == "push":
        if expected_version is not None:
            raise PublishGuardError("push cannot accept a manual expected version")
        return
    if event_name != "workflow_dispatch":
        raise PublishGuardError("event name must be push or workflow_dispatch")
    if expected_version is None or SEMVER.fullmatch(expected_version) is None:
        raise PublishGuardError("manual expected version must be X.Y.Z")
    if expected_version != current_version:
        raise PublishGuardError("manual expected version does not match project.version")
    if not should_publish:
        raise PublishGuardError("manual dispatch cannot publish an unchanged version")


def write_outputs(
    path: Path,
    *,
    should_publish: bool,
    reason: str,
    version: str,
    candidate_commit: str,
) -> None:
    with path.open("a", encoding="utf-8", newline="\n") as stream:
        stream.write(f"should_publish={'true' if should_publish else 'false'}\n")
        stream.write(f"reason={reason}\n")
        stream.write(f"current_version={version}\n")
        stream.write(f"candidate_commit={candidate_commit}\n")


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--event-name", required=True)
    parser.add_argument("--previous-ref", required=True)
    parser.add_argument("--current-ref", required=True)
    parser.add_argument("--expected-candidate", required=True)
    parser.add_argument("--expected-version", default="")
    parser.add_argument("--github-output", type=Path, required=True)
    parser.add_argument(
        "--check-media-pin-currency",
        action="store_true",
        help="fail closed when a pinned media tool row is stale or its record is inconsistent",
    )
    parser.add_argument("--release-date", type=date.fromisoformat, default=None)
    args = parser.parse_args(argv)

    try:
        candidate_commit = validate_candidate_identity(
            args.current_ref,
            args.expected_candidate,
        )
        current = read_current_version()
        previous = read_previous_version_from_git(args.previous_ref)
        should_publish, reason = decide_publish(current, previous)
        validate_event_expectations(
            args.event_name,
            expected_version=args.expected_version or None,
            current_version=current[0],
            should_publish=should_publish,
        )
        if args.check_media_pin_currency and should_publish:
            rows = load_media_pin_rows()
            release_date = args.release_date or date.today()
            failures = media_runtime_pin_currency(rows, release_date)
            failures += media_pin_security_exception_failures(rows, release_date)
            if failures:
                raise PublishGuardError("media_runtime_pin_currency: " + "; ".join(failures))
        write_outputs(
            args.github_output,
            should_publish=should_publish,
            reason=reason,
            version=current[0],
            candidate_commit=candidate_commit,
        )
    except (OSError, PublishGuardError) as exc:
        print(f"Registry publish guard: FAIL: {exc}")
        return 1
    print(
        "Registry publish guard: PASS "
        f"(should_publish={should_publish}; reason={reason}; version={current[0]})"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
