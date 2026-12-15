import { useId, useState } from "react";

import type { Locale } from "../../i18n/catalog";
import { ClampedText, DisclosureToggle } from "../TextSurfaces";
import { fill, nleCopy } from "./nleCopy";
import { proposalPromptBlocks } from "./proposalPrompt";

/**
 * a segment's prompt in the proposed-plan list, as labelled blocks. Display only.
 *
 * The blocks sit on one inset plate, label above value, each value clamped to four lines with its
 * own toggle. When the segment's prompt is exactly the previous segment's, `samePrevious` names
 * that segment: the plate then says so in one line and opens on request, so the same text is not
 * shown twice. The text stays in the document, hidden until it is opened. Nothing here changes what
 * is stored or sent.
 */
export function NleProposalPrompt({
  locale,
  prompt,
  samePrevious,
}: {
  locale: Locale;
  prompt: string;
  samePrevious?: number;
}) {
  const text = nleCopy(locale).sequence;
  const bodyId = useId();
  const [open, setOpen] = useState(false);
  const blocks = proposalPromptBlocks(prompt);
  const body =
    blocks === null ? (
      <ClampedText
        text={prompt}
        showLabel={text.showFullScene}
        hideLabel={text.showLessScene}
      />
    ) : (
      blocks.map((block, position) => (
        <div key={position} data-h3-nle-prompt-block={block.field ?? "lead"}>
          {block.field === null ? null : (
            <strong>{text.promptFields[block.field]}</strong>
          )}
          <ClampedText
            text={block.silent ? text.promptSilent : block.body}
            showLabel={text.showFullScene}
            hideLabel={text.showLessScene}
          />
        </div>
      ))
    );
  if (samePrevious === undefined)
    return (
      <div className="h3-readout" data-h3-nle-prompt="">
        {body}
      </div>
    );
  return (
    <div
      className="h3-readout"
      data-h3-nle-prompt-same={samePrevious}
      data-h3-nle-prompt=""
    >
      <div className="h3-readout-line">
        <small>{fill(text.sameScene, { previous: samePrevious })}</small>
        <DisclosureToggle
          expanded={open}
          controls={bodyId}
          showLabel={text.showFullScene}
          hideLabel={text.showLessScene}
          onToggle={() => setOpen((value) => !value)}
        />
      </div>
      {/* IMPORTANT: the scene is always rendered and only hidden. The plate must carry its full
          text in the document while collapsed; rendering it only when open would drop it. */}
      <div id={bodyId} hidden={!open}>
        {body}
      </div>
    </div>
  );
}
