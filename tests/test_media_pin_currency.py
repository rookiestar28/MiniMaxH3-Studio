"""The publication-path check of the pinned media tool builds (age, record, reachability).

Every case passes its dates and its release records in; nothing here reads the clock or the
network.
"""

from __future__ import annotations

import subprocess
import sys
from datetime import date
from pathlib import Path
from typing import Any

import pytest

from scripts import registry_publish_guard as guard
from scripts import registry_release_controller as controller
from scripts.registry_publish_guard import (
    MEDIA_PIN_MAX_AGE_MONTHS,
    MediaPinSecurityException,
    add_months,
    load_media_pin_rows,
    media_pin_age_exceeded,
    media_pin_security_exception_failures,
    media_runtime_pin_currency,
)

ROOT = Path(__file__).resolve().parents[1]
RELEASE_DAY = date(2026, 12, 4)
DIGEST = (
    "ad18ecdedfca6d51c28cf12f2c96287ce1150686578b75bff2efcd06ff34bb30"  # pragma: allowlist secret
)


def row(**changes: object) -> dict[str, object]:
    base: dict[str, object] = {
        "host": "windows-x86_64",
        "build_version": "2026-02-26-git-6695528af6",
        "pinned_build_date": "2026-02-26",
        "archive_filename": "ffmpeg-2026-02-26-git-6695528af6-full_build.zip",
        "archive_bytes": 246_558_061,
        "archive_sha256": DIGEST,
        "github_asset_digest": f"sha256:{DIGEST}",
        "release_page_url": (
            "https://github.com/GyanD/codexffmpeg/releases/tag/2026-02-26-git-6695528af6"
        ),
    }
    base.update(changes)
    return base


def test_the_age_limit_is_eighteen_months() -> None:
    assert MEDIA_PIN_MAX_AGE_MONTHS == 18


@pytest.mark.parametrize(
    ("start", "months", "expected"),
    (
        (date(2026, 2, 26), 18, date(2027, 8, 26)),
        (date(2025, 8, 31), 6, date(2026, 2, 28)),
        (date(2023, 8, 31), 6, date(2024, 2, 29)),
        (date(2026, 11, 30), 3, date(2027, 2, 28)),
        (date(2026, 12, 15), 1, date(2027, 1, 15)),
    ),
)
def test_add_months_clamps_to_the_month_end(start: date, months: int, expected: date) -> None:
    assert add_months(start, months) == expected


@pytest.mark.parametrize(
    ("release", "exceeded"),
    (
        (date(2027, 8, 25), False),
        (date(2027, 8, 26), False),
        (date(2027, 8, 27), True),
        (date(2026, 12, 4), False),
    ),
)
def test_age_boundary_is_the_eighteenth_month_day(release: date, exceeded: bool) -> None:
    assert media_pin_age_exceeded(date(2026, 2, 26), release) is exceeded


def test_a_current_complete_row_passes() -> None:
    assert media_runtime_pin_currency([row()], RELEASE_DAY) == []


def test_an_over_age_row_fails_and_names_its_host() -> None:
    failures = media_runtime_pin_currency([row()], date(2027, 8, 27))
    assert len(failures) == 1 and failures[0].startswith("windows-x86_64:")
    assert "older than 18 months" in failures[0]


def test_a_dated_exception_covers_only_until_its_date() -> None:
    exceptions = {"windows-x86_64": "2027-09-30"}
    assert media_runtime_pin_currency([row()], date(2027, 9, 30), exceptions=exceptions) == []
    assert media_runtime_pin_currency([row()], date(2027, 10, 1), exceptions=exceptions) != []
    assert media_runtime_pin_currency([row()], date(2027, 9, 1), exceptions={"x": "2099-01-01"})


def test_a_malformed_exception_date_never_excuses() -> None:
    failures = media_runtime_pin_currency(
        [row()], date(2027, 9, 1), exceptions={"windows-x86_64": "someday"}
    )
    assert failures


@pytest.mark.parametrize(
    "changes",
    (
        {"github_asset_digest": "sha256:" + "0" * 64},
        {"archive_sha256": DIGEST.upper(), "github_asset_digest": f"sha256:{DIGEST.upper()}"},
        {"archive_sha256": "short", "github_asset_digest": "sha256:short"},
        {"archive_bytes": 0},
        {"archive_bytes": "246558061"},
        {"pinned_build_date": "2026-13-40"},
        {"pinned_build_date": "2027-01-01"},
        {"release_page_url": "https://example.test/releases/tag/2026-02-26-git-6695528af6"},
        {"release_page_url": "https://github.com/GyanD/codexffmpeg/releases/tag/other"},
    ),
)
def test_an_inconsistent_record_fails(changes: dict[str, object]) -> None:
    assert media_runtime_pin_currency([row(**changes)], RELEASE_DAY)


def test_every_row_is_judged_and_one_bad_row_does_not_hide_another() -> None:
    rows = [row(host="linux-x86_64", archive_bytes=0), row()]
    failures = media_runtime_pin_currency(rows, RELEASE_DAY)
    assert [item.split(":")[0] for item in failures] == ["linux-x86_64"]


def test_the_shipped_pin_table_is_current_at_the_pinned_release_day() -> None:
    rows = load_media_pin_rows(ROOT)
    assert rows and {item["host"] for item in rows} >= {"windows-x86_64"}
    assert media_runtime_pin_currency(rows, RELEASE_DAY) == []


def test_loader_reads_the_table_without_importing_the_adapters() -> None:
    code = (
        "import sys; sys.path.insert(0, sys.argv[1]);"
        "from scripts.registry_publish_guard import load_media_pin_rows;"
        "rows = load_media_pin_rows(__import__('pathlib').Path(sys.argv[1]));"
        "assert rows;"
        "leaked = [n for n in sys.modules if n.startswith('comfyui_h3_context')];"
        "assert leaked == [], leaked"
    )
    result = subprocess.run(  # noqa: S603 - fixed argv, isolated interpreter
        [sys.executable, "-I", "-c", code, str(ROOT)],
        capture_output=True,
        text=True,
        check=False,
        timeout=60,
    )
    assert result.returncode == 0, result.stderr


def _record(**changes: object) -> dict[str, object]:
    asset: dict[str, object] = {
        "name": "ffmpeg-2026-02-26-git-6695528af6-full_build.zip",
        "size": 246_558_061,
        "digest": f"sha256:{DIGEST}",
    }
    asset.update(changes)
    return {"assets": [{"name": "other.txt", "size": 1, "digest": "sha256:x"}, asset]}


def test_reachability_passes_on_the_recorded_asset_and_asks_the_tag_endpoint() -> None:
    asked: list[str] = []

    def fetch(url: str) -> dict[str, object]:
        asked.append(url)
        return _record()

    assert controller.media_pin_reachability_failures([row()], fetch) == []
    assert asked == [
        "https://api.github.com/repos/GyanD/codexffmpeg/releases/tags/2026-02-26-git-6695528af6"
    ]


@pytest.mark.parametrize(
    ("record", "needle"),
    (
        ({"assets": []}, "no longer published"),
        ({"assets": "none"}, "no longer published"),
        (_record(size=1), "size differs"),
        (_record(digest="sha256:" + "1" * 64), "digest differs"),
        (_record(digest=None), "digest differs"),
    ),
)
def test_reachability_fails_on_a_lost_or_changed_asset(
    record: dict[str, object], needle: str
) -> None:
    failures = controller.media_pin_reachability_failures([row()], lambda _url: record)
    assert len(failures) == 1 and needle in failures[0]


@pytest.mark.parametrize("error", (OSError("offline"), ValueError("bad json")))
def test_reachability_fails_closed_when_the_release_host_is_unreachable(error: Exception) -> None:
    def fetch(_url: str) -> dict[str, object]:
        raise error

    failures = controller.media_pin_reachability_failures([row()], fetch)
    assert len(failures) == 1 and "unreachable" in failures[0]


def test_reachability_refuses_a_page_that_is_not_a_github_release_tag() -> None:
    failures = controller.media_pin_reachability_failures(
        [row(release_page_url="https://example.test/a")], lambda _url: _record()
    )
    assert len(failures) == 1 and "not a GitHub release tag" in failures[0]


def test_the_fetcher_refuses_a_foreign_host() -> None:
    with pytest.raises(controller.ReleaseControllerError):
        controller.fetch_github_release_record("https://example.test/repos/x")


def test_the_controller_needs_the_operator_attestation() -> None:
    with pytest.raises(SystemExit) as exit_info:
        controller.main(
            [
                "--tooling-sha",
                "a" * 40,
                "--source",
                "b" * 40,
                "--public-parent",
                "c" * 40,
                "--expected-version",
                "1.0.0",
                "--environment",
                "env",
                "--output",
                "out",
            ]
        )
    assert exit_info.value.code == 2


# The dated security exceptions. Every date below is fixed or passed in.

LAST_DAY = date(2027, 3, 26)


def entry(**changes: Any) -> MediaPinSecurityException:
    base = MediaPinSecurityException(("d4f1093406",), "no release build holds it", "2027-03-26")
    return base._replace(**changes)


def test_an_empty_security_exception_table_passes() -> None:
    assert media_pin_security_exception_failures([row()], RELEASE_DAY, exceptions={}) == []


def test_a_security_exception_covers_until_its_date_and_not_after() -> None:
    listed = {"windows-x86_64": (entry(),)}
    assert media_pin_security_exception_failures([row()], LAST_DAY, exceptions=listed) == []
    failures = media_pin_security_exception_failures([row()], date(2027, 3, 27), exceptions=listed)
    assert failures == ["windows-x86_64: a security exception expired on 2027-03-26"]


@pytest.mark.parametrize(
    ("changes", "needle"),
    (
        ({"fix_ids": ()}, "names no fix"),
        ({"fix_ids": ("d4f1093406", " ")}, "names no fix"),
        ({"reason": "  "}, "gives no reason"),
        ({"expires": "someday"}, "no readable date"),
        ({"expires": ""}, "no readable date"),
    ),
)
def test_an_incomplete_security_exception_is_refused(
    changes: dict[str, object], needle: str
) -> None:
    listed = {"windows-x86_64": (entry(**changes),)}
    failures = media_pin_security_exception_failures([row()], RELEASE_DAY, exceptions=listed)
    assert len(failures) == 1 and needle in failures[0]


def test_a_security_exception_for_an_unknown_host_class_is_refused() -> None:
    listed = {"windows-x86": (entry(),)}
    failures = media_pin_security_exception_failures([row()], RELEASE_DAY, exceptions=listed)
    assert failures == ["windows-x86: a security exception names no pinned host class"]


def test_a_security_exception_never_excuses_the_age_rule(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(guard, "MEDIA_PIN_SECURITY_EXCEPTIONS", {"windows-x86_64": (entry(),)})
    assert media_runtime_pin_currency([row()], date(2027, 8, 27))


def test_the_shipped_security_exceptions_are_complete_and_end_by_the_bound() -> None:
    rows = load_media_pin_rows(ROOT)
    assert media_pin_security_exception_failures(rows, date(2026, 12, 26)) == []
    for entries in guard.MEDIA_PIN_SECURITY_EXCEPTIONS.values():
        assert all(date.fromisoformat(item.expires) <= LAST_DAY for item in entries)


def test_the_shipped_table_lists_each_pinned_host_class_once() -> None:
    hosts = {item["host"] for item in load_media_pin_rows(ROOT)}
    listed = guard.MEDIA_PIN_SECURITY_EXCEPTIONS
    assert set(listed) == hosts
    assert {host: len(entries) for host, entries in listed.items()} == dict.fromkeys(hosts, 1)
    # The four pins come from one upstream commit, so one list serves them all.
    lists = {entries[0].fix_ids for entries in listed.values()}
    assert len(lists) == 1
    fixes = lists.pop()
    assert len(fixes) == len(set(fixes)) == 14


def test_the_receipt_record_holds_the_listed_values(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(guard, "MEDIA_PIN_SECURITY_EXCEPTIONS", {"windows-x86_64": (entry(),)})
    assert guard.media_pin_security_exception_record() == [
        {
            "host": "windows-x86_64",
            "fix_ids": ["d4f1093406"],
            "reason": "no release build holds it",
            "expires": "2027-03-26",
        }
    ]


def _controller_argv(attestation: str) -> list[str]:
    return [
        "--tooling-sha",
        "a" * 40,
        "--source",
        "b" * 40,
        "--public-parent",
        "c" * 40,
        "--expected-version",
        "1.0.0",
        "--environment",
        "env",
        "--output",
        "out",
        attestation,
    ]


def test_the_retired_attestation_is_not_accepted() -> None:
    with pytest.raises(SystemExit) as exit_info:
        controller.main(_controller_argv("--attest-media-pin-triggers-closed"))
    assert exit_info.value.code == 2


def test_the_controller_refuses_an_expired_exception_before_preparation(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    reached: list[str] = []
    expired = {"windows-x86_64": (entry(expires="2000-01-01"),)}
    monkeypatch.setattr(guard, "MEDIA_PIN_SECURITY_EXCEPTIONS", expired)

    def reach(_rows: object) -> list[str]:
        reached.append("fetch")
        return []

    def make(**_kwargs: object) -> dict[str, object]:
        reached.append("prepare")
        return {}

    monkeypatch.setattr(controller, "media_pin_reachability_failures", reach)
    monkeypatch.setattr(controller, "prepare", make)
    argv = _controller_argv("--attest-media-pin-triggers-closed-or-excepted")
    assert controller.main(argv) == 1
    assert reached == []
    assert "expired on 2000-01-01" in capsys.readouterr().out


def test_the_publication_guard_refuses_an_expired_exception(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str], tmp_path: Path
) -> None:
    expired = {"windows-x86_64": (entry(),)}
    monkeypatch.setattr(guard, "MEDIA_PIN_SECURITY_EXCEPTIONS", expired)
    monkeypatch.setattr(guard, "validate_candidate_identity", lambda current, expected: current)
    monkeypatch.setattr(guard, "read_current_version", lambda: ("1.0.1", (1, 0, 1)))
    monkeypatch.setattr(guard, "read_previous_version_from_git", lambda ref: ("1.0.0", (1, 0, 0)))
    output = tmp_path / "outputs"
    argv = [
        "--event-name",
        "push",
        "--previous-ref",
        "a" * 40,
        "--current-ref",
        "b" * 40,
        "--expected-candidate",
        "b" * 40,
        "--github-output",
        str(output),
        "--check-media-pin-currency",
        "--release-date",
        "2027-03-27",
    ]
    assert guard.main(argv) == 1
    assert not output.exists()
    assert "expired on 2027-03-26" in capsys.readouterr().out
