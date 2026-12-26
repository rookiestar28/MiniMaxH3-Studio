// What a description of a clip may be. The server refuses the same texts, so the button is off
// exactly when `begin` would refuse.

export const CLIP_TRANSITION_TEXT_MIN = 3;
export const CLIP_TRANSITION_TEXT_MAX = 120;

// Controls, line and paragraph separators, unpaired surrogates, and the model's own markup.
const REFUSED = /[\p{Cc}\p{Zl}\p{Zp}\p{Cs}<>]/u;

/** The text as it is sent, or `null` when it may not be sent. */
export function clipTransitionDescription(value: string): string | null {
  // IMPORTANT: trim with `String.prototype.trim` and count code points. The server's rule is stated
  // in those terms; `length` counts an emoji twice and would refuse a text the server takes.
  const text = value.trim();
  const length = [...text].length;
  return length >= CLIP_TRANSITION_TEXT_MIN &&
    length <= CLIP_TRANSITION_TEXT_MAX &&
    !REFUSED.test(text)
    ? text
    : null;
}
