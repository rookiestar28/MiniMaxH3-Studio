/**
 * the blocks of a segment's rendered prompt, for display. The prompt is backend-owned
 * canonical text, `field: body` blocks separated by a blank line (`render_prompt_sections` in
 * `core/rendering.py`); nothing here changes what is stored or sent.
 */

// IMPORTANT: this mirrors `_CANONICAL_HEADINGS` in `core/production_semantics.py`, in order;
// `tests/test_proposal_prompt_heading_parity.py` fails when either side changes alone. A field
// missing here is not split off: its raw name and body show as part of the block above it.
export const CANONICAL_PROMPT_HEADINGS = [
  "subject_definitions",
  "summary",
  "retention_analysis",
  "integrated_multimodal_description",
  "detailed_description",
  "overall_soundscape",
  "non_diegetic_music",
] as const;

export type CanonicalPromptHeading = (typeof CANONICAL_PROMPT_HEADINGS)[number];

export type ProposalPromptBlock = Readonly<{
  /** `null` for the paragraph before the first field, such as a frame-mode alignment sentence. */
  field: CanonicalPromptHeading | null;
  body: string;
  /** The soundscape asks for a completely silent video. */
  silent: boolean;
}>;

// IMPORTANT: only these exact bodies mean that nothing was said, and only they are left out. For
// the soundscape `N/A` is not one of them: there it is the user's request for a silent video, and
// "nothing said" is `Not specified.` (`core/rendering.py`). Hiding `N/A` would hide that request.
const SAYS_NOTHING: Partial<Record<CanonicalPromptHeading, string>> = {
  subject_definitions: "No reusable subject was declared.",
  overall_soundscape: "Not specified.",
  non_diegetic_music: "N/A",
};

// A field begins only at the start of the text or after a blank line, so a body keeps its own line
// breaks and any field name that it quotes.
const FIELD_START = new RegExp(
  `(?:^|\\n\\n)(${CANONICAL_PROMPT_HEADINGS.join("|")}): `,
  "g",
);

/** The prompt's blocks, or `null` when it has no known field and is to be shown as it is. */
export function proposalPromptBlocks(
  prompt: string,
): readonly ProposalPromptBlock[] | null {
  const starts = [...prompt.matchAll(FIELD_START)];
  const first = starts[0];
  if (first === undefined) return null;
  const blocks: ProposalPromptBlock[] = [];
  const lead = prompt.slice(0, first.index);
  if (lead.length > 0) blocks.push({ field: null, body: lead, silent: false });
  starts.forEach((start, position) => {
    const field = start[1] as CanonicalPromptHeading;
    const body = prompt.slice(
      start.index + start[0].length,
      starts[position + 1]?.index,
    );
    if (SAYS_NOTHING[field] === body) return;
    blocks.push({
      field,
      body,
      silent: field === "overall_soundscape" && body === "N/A",
    });
  });
  return blocks;
}
