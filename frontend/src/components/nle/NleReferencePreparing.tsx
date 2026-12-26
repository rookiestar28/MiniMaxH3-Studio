// The reference-video conversion's own state in the editor: a progress bar, the source count and
// one Cancel. It shows only what the conversion job reports (a percentage and two counts); it
// never names a file, a path or a codec.

import type { PreparingReferenceView } from "../../state/authoringViewState";
import type { Locale } from "../../i18n/catalog";
import { fill, nleCopy } from "./nleCopy";

export function NleReferencePreparing({
  locale,
  preparing,
  onCancel,
}: {
  locale: Locale;
  preparing: PreparingReferenceView;
  onCancel(): void;
}) {
  const text = nleCopy(locale).summary.preparing;
  const percent = Math.min(99, Math.floor(preparing.progressBp / 100));
  return (
    <div
      className="h3-nle-preparing"
      lang={locale}
      data-h3-nle-preparing=""
      data-h3-nle-preparing-bp={preparing.progressBp}
    >
      <p role="status" aria-live="polite">
        {preparing.cancelling
          ? text.cancelling
          : fill(text.converting, { percent })}
      </p>
      <progress
        aria-label={text.title}
        value={preparing.progressBp}
        max={10000}
      />
      {preparing.sourcesTotal > 0 ? (
        <p className="h3-hint" data-h3-nle-preparing-count="">
          {fill(text.count, {
            done: Math.min(preparing.sourcesDone + 1, preparing.sourcesTotal),
            total: preparing.sourcesTotal,
          })}
        </p>
      ) : null}
      <button
        type="button"
        data-h3-nle-action="cancel-reference-conversion"
        disabled={preparing.cancelling}
        onClick={onCancel}
      >
        {text.cancel}
      </button>
    </div>
  );
}
