import { useEffect, useId, useRef } from "react";

export type NleReplaceQuestionText = Readonly<{
  title: string;
  body: string;
  cancel: string;
  confirm: string;
}>;

/** Asked before a longer video replaces the workflow in the tab. Cancel is the safe answer. */
export function NleReplaceQuestion({
  text,
  onAnswer,
}: {
  text: NleReplaceQuestionText;
  onAnswer(replace: boolean): void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  const titleId = useId();
  const bodyId = useId();
  const answer = useRef(onAnswer);
  answer.current = onAnswer;
  useEffect(() => {
    const element = dialog.current;
    // A native modal dialog makes the rest of the editor inert and keeps Tab inside itself.
    if (typeof element?.showModal === "function") element.showModal();
    else element?.setAttribute("open", "");
    cancel.current?.focus();
    // A view that goes away takes its question with it; an answered one ignores this.
    return () => answer.current(false);
  }, []);
  return (
    <dialog
      ref={dialog}
      className="h3-nle-question"
      role="alertdialog"
      aria-modal="true"
      aria-labelledby={titleId}
      aria-describedby={bodyId}
      data-h3-nle-question="replace_workflow"
      // A dialog the browser closes by itself has been refused too.
      onClose={() => onAnswer(false)}
      onKeyDown={(event) => {
        // IMPORTANT: keys stay with the question. An Escape that bubbled on would close the
        // editor underneath it.
        event.stopPropagation();
        if (event.key !== "Escape") return;
        event.preventDefault();
        onAnswer(false);
      }}
    >
      <h5 id={titleId}>{text.title}</h5>
      <p id={bodyId}>{text.body}</p>
      <div className="h3-nle-actions">
        <button
          ref={cancel}
          type="button"
          data-h3-nle-control="sequence.replace_cancel"
          onClick={() => onAnswer(false)}
        >
          {text.cancel}
        </button>
        <button
          type="button"
          data-h3-nle-control="sequence.replace_confirm"
          onClick={() => onAnswer(true)}
        >
          {text.confirm}
        </button>
      </div>
    </dialog>
  );
}
