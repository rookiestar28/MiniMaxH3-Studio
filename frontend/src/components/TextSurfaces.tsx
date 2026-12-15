// The shared pieces of the text-surface rules: a notice, a clamped text with its disclosure toggle,
// and the two small join marks. They carry no product copy: every label arrives from the caller's
// own copy table, so the sidebar and the clip editor read the same pieces in the same words.
//
// The rules they serve (the decision table of the text-surface plan): no box means it explains, a
// recessed well means you type, a raised face means you choose or press, and an inset plate means
// you read. A notice is the one tinted plate, for what the person must act on or know.

import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ComponentPropsWithoutRef,
  type ReactNode,
} from "react";

export type NoticeTone = "ok" | "info" | "warn" | "danger";

// IMPORTANT: the shape of each mark differs by tone, not only its colour, because the colour is
// never the only cue (WCAG 1.4.1). The glyphs sit in a 16 px box at the same 1.5 px stroke as the
// 400-weight text beside them.
function NoticeMark({ tone }: { tone: NoticeTone }) {
  return (
    <svg
      className="h3-notice-mark"
      viewBox="0 0 16 16"
      width="16"
      height="16"
      aria-hidden="true"
      focusable="false"
    >
      {tone === "warn" ? (
        <path d="M8 2.2 14.2 13H1.8L8 2.2Z" />
      ) : (
        <circle cx="8" cy="8" r="6.25" />
      )}
      {tone === "ok" ? (
        <path d="m5.2 8.2 2 2 3.6-4" />
      ) : tone === "info" ? (
        <path d="M8 7.2v3.6M8 4.9v.01" />
      ) : (
        <path d="M8 6v3.2M8 11.3v.01" />
      )}
    </svg>
  );
}

/** A tinted plate for what the person must act on or know. Extra attributes reach the plate. */
export function Notice({
  tone,
  className,
  children,
  ...rest
}: {
  tone: NoticeTone;
  children: ReactNode;
} & ComponentPropsWithoutRef<"div">) {
  return (
    <div
      {...rest}
      className={
        className === undefined ? "h3-notice" : `h3-notice ${className}`
      }
      data-tone={tone}
    >
      <NoticeMark tone={tone} />
      <div className="h3-notice-body">{children}</div>
    </div>
  );
}

/** The mark of a join: two links of a chain for a continuation, a pair of cut lines for a cut. */
export function JoinMark({ kind }: { kind: "joined" | "cut" }) {
  return (
    <svg
      className="h3-join-mark"
      viewBox="0 0 16 16"
      width="16"
      height="16"
      aria-hidden="true"
      focusable="false"
      data-kind={kind}
    >
      {kind === "joined" ? (
        <path d="M6.5 9.5 9.5 6.5M7 4.6l.9-.9a2.6 2.6 0 0 1 3.7 3.7l-.9.9M9 11.4l-.9.9A2.6 2.6 0 0 1 4.4 8.6l.9-.9" />
      ) : (
        <path d="M2 5.5h4.2M9.8 5.5H14M2 10.5h4.2M9.8 10.5H14" />
      )}
    </svg>
  );
}

function Chevron({ up }: { up: boolean }) {
  return (
    <svg
      className="h3-disclosure-chevron"
      viewBox="0 0 16 16"
      width="16"
      height="16"
      aria-hidden="true"
      focusable="false"
    >
      <path d={up ? "M4 10l4-4 4 4" : "M4 6l4 4 4-4"} />
    </svg>
  );
}

/**
 * A text-style disclosure button. The label says what opening shows; the chevron turns up when it
 * is open; the state is also on the element for assistive technology. It never animates: the
 * answer to a press arrives with the press (the text-surface plan, 5.4).
 */
export function DisclosureToggle({
  expanded,
  controls,
  showLabel,
  hideLabel,
  onToggle,
}: {
  expanded: boolean;
  controls: string;
  showLabel: string;
  hideLabel: string;
  onToggle: () => void;
}) {
  return (
    <button
      type="button"
      className="h3-disclosure"
      data-h3-plain=""
      aria-expanded={expanded}
      aria-controls={controls}
      onClick={onToggle}
    >
      <span>{expanded ? hideLabel : showLabel}</span>
      <Chevron up={expanded} />
    </button>
  );
}

// Used only when the browser reports no layout (a test renderer, a hidden ancestor): a text that
// long is taken to run past four lines, so the person is offered the full text rather than denied it.
const UNMEASURED_CLAMP_CHARACTERS = 240;

/**
 * A value that shows four lines and opens in full. The whole text is always in the document, so
 * find-in-page and the accessibility tree read all of it; only its height is limited. The toggle
 * appears only when the text really runs past four lines, and stays while it is open.
 */
export function ClampedText({
  text,
  showLabel,
  hideLabel,
}: {
  text: string;
  showLabel: string;
  hideLabel: string;
}) {
  const id = useId();
  const node = useRef<HTMLElement>(null);
  const [open, setOpen] = useState(false);
  const [overflows, setOverflows] = useState(false);
  const measure = useCallback(() => {
    const element = node.current;
    if (element === null || open) return;
    setOverflows(
      element.clientHeight > 0
        ? element.scrollHeight > element.clientHeight + 1
        : text.length > UNMEASURED_CLAMP_CHARACTERS,
    );
  }, [open, text]);
  useLayoutEffect(measure, [measure]);
  useEffect(() => {
    const element = node.current;
    if (element === null || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [measure]);
  return (
    <>
      <small
        ref={node}
        id={id}
        className="h3-clamp"
        data-h3-clamp={open ? "open" : "closed"}
      >
        {text}
      </small>
      {overflows || open ? (
        <DisclosureToggle
          expanded={open}
          controls={id}
          showLabel={showLabel}
          hideLabel={hideLabel}
          onToggle={() => setOpen((value) => !value)}
        />
      ) : null}
    </>
  );
}
