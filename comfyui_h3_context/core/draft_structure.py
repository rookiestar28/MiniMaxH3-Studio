"""The structure check of an assisted draft: does the candidate keep the profile's headings?

A model draft is free text. Everything the assisted guarantee checks (labels, dialogue, exact
spans, required and forbidden content) is a property of the words, and the fidelity audit reads
the document as a whole. Nothing in that path asked whether the text still has the profile's H3
headings, so a draft that lost `integrated_multimodal_description:` was offered as a valid
proposal and failed only later, at validation, with the parser's own ERROR.

This module asks the one question the parser already answers, with the profile and task mode the
plan carries. It returns closed identifiers and canonical heading names only, never a word of the
text. The three decision sites of `run_assisted_draft` use it, so it is a pure function.
"""

from __future__ import annotations

from .context_reporting import ContextPlan
from .contracts import ValidationSeverity
from .errors import ProfileRegistryError, PromptParseError
from .parsing import parse_prompt
from .profiles import default_profile_registry

# The parser raises, rather than reports, for a text it cannot read at all: empty, oversize, a
# control or surrogate character, an unregistered profile or an unsupported mode. Downstream
# validation could not parse such a text either, so it is a finding of its own and never an
# exception that escapes this module.
UNPARSEABLE = "parse.unparseable"

# The four parser codes of severity ERROR, plus the one above. `parse.unparsed_span` is a WARNING
# and is deliberately not here: text outside the headings is recorded by the parser, and it does
# not block a draft that keeps every heading.
STRUCTURE_FINDING_CODES = frozenset(
    {
        "parse.missing_field",
        "parse.duplicate_field",
        "parse.field_order",
        "parse.empty_field",
        UNPARSEABLE,
    }
)

_BLOCKING = frozenset({ValidationSeverity.ERROR, ValidationSeverity.FATAL})


def structure_findings(plan: ContextPlan, text: str) -> tuple[str, ...]:
    """One closed code per blocking parser diagnostic of `text`; empty when the structure is sound.

    GUARD: `run_assisted_draft` calls this on the first candidate AND on the repaired text, and it
    adds the count to the `remaining_findings` of both refusal paths. A path that skips it puts
    the defect back without any other test failing, because every test of the other path stays
    green.
    """

    try:
        parsed = parse_prompt(text, plan.request.profile, plan.request.task_mode)
    except PromptParseError:
        return (UNPARSEABLE,)
    return tuple(item.code for item in parsed.diagnostics if item.severity in _BLOCKING)


def missing_headings(plan: ContextPlan, text: str) -> tuple[str, ...]:
    """The profile's canonical heading names that `text` does not carry, in the profile's order.

    The names come from the profile's `render_order`, never from the candidate, so they are safe
    to hand back to a model. An unreadable text names nothing: its headings may all be present.
    """

    try:
        parsed = parse_prompt(text, plan.request.profile, plan.request.task_mode)
        expected = default_profile_registry().get(plan.request.profile).render_order
    except (PromptParseError, ProfileRegistryError):
        return ()
    present = {field.name for field in parsed.fields}
    return tuple(name for name in expected if name not in present)
