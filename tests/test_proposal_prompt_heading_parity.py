"""The sidebar splits a rendered prompt on the same field names the backend writes."""

import re
from pathlib import Path

from comfyui_h3_context.core.production_semantics import _CANONICAL_HEADINGS

MODULE = (
    Path(__file__).resolve().parents[1]
    / "frontend"
    / "src"
    / "components"
    / "nle"
    / "proposalPrompt.ts"
)


def test_the_frontend_heading_list_equals_the_canonical_headings() -> None:
    source = MODULE.read_text(encoding="utf-8")
    declared = re.search(
        r"export const CANONICAL_PROMPT_HEADINGS = \[(?P<items>[^\]]*)\] as const;", source
    )

    assert declared is not None
    assert tuple(re.findall(r'"([a-z0-9_]+)"', declared["items"])) == _CANONICAL_HEADINGS
