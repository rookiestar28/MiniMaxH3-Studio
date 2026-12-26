"""The shared POSIX absolute-path recognizer: its case table, properties and backend sites."""

from __future__ import annotations

import json
from pathlib import Path

import pytest
from hypothesis import given
from hypothesis import strategies as st

from comfyui_h3_context.core import audit_override, preview, product_shell, ui_projection
from comfyui_h3_context.core.posix_paths import contains_posix_path

ROOT = Path(__file__).resolve().parents[1]
# The frontend test reads the same file, so a case added here is exercised on both sides.
CASES = json.loads((ROOT / "tests" / "fixtures" / "posix_path_cases.json").read_text("utf-8"))
ROOT_NAMES = ("home", "mnt", "tmp", "var", "Users", "private", "workspace", "root", "opt", "srv")
# Each backend site that builds its own expression around the shared one.
SITE_PATTERNS = {
    "audit_override": audit_override._UNSAFE_PATTERN,
    "preview": preview._REDACTION_PATTERN,
    "product_shell": product_shell._SENSITIVE,
    "ui_projection": ui_projection._REDACTION,
}

WORDS = st.text(alphabet="abcdefghijklmnopqrstuvwxyz ", max_size=24)
NAMES = st.from_regex(r"[a-z0-9_]{1,12}", fullmatch=True)


@pytest.mark.parametrize("text", CASES["positive"])
def test_a_posix_path_is_found(text: str) -> None:
    assert contains_posix_path(text)


@pytest.mark.parametrize("text", CASES["negative"])
def test_prompt_grammar_urls_relative_paths_and_routes_are_left_alone(text: str) -> None:
    assert not contains_posix_path(text)


@pytest.mark.parametrize("site", sorted(SITE_PATTERNS))
def test_each_backend_site_finds_every_positive_case(site: str) -> None:
    assert [text for text in CASES["positive"] if SITE_PATTERNS[site].search(text) is None] == []


@given(WORDS, WORDS)
def test_dialogue_tags_never_start_a_path(before: str, spoken: str) -> None:
    assert not contains_posix_path(f"{before}<d>{spoken}</d>")


@given(st.integers(0, 10_000), st.integers(0, 10_000), WORDS)
def test_ratios_and_rates_never_start_a_path(first: int, second: int, before: str) -> None:
    assert not contains_posix_path(f"{before} {first}/{second}")


TIME_PARTS = st.lists(st.integers(0, 59), min_size=2, max_size=3).map(
    lambda parts: ":".join(f"{part:02d}" for part in parts)
)


@given(TIME_PARTS, TIME_PARTS)
def test_time_codes_never_start_a_path(start: str, end: str) -> None:
    assert not contains_posix_path(f"{start}/{end}")


@given(NAMES, st.sampled_from(ROOT_NAMES), NAMES)
def test_urls_never_start_a_path(host: str, root: str, name: str) -> None:
    assert not contains_posix_path(f"https://{host}.example/{root}/{name}.png")


@given(st.sampled_from(("", " ", "x ", "path=", '"', "(", ":")), st.sampled_from(ROOT_NAMES), NAMES)
def test_a_root_named_path_is_found_wherever_it_starts(before: str, root: str, name: str) -> None:
    assert contains_posix_path(f"{before}/{root}/{name}")
