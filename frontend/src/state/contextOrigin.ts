// Which run made the visible Context.
//
// A longer video runs one workflow per segment, and each segment's own Context replaces the visible
// one. After the run the page holds the last segment's prompt and length, so a plan, or a project,
// built from it would be made from one segment without saying so.

/**
 * Whether the visible Context is one a longer video's run produced. Asked when planning needs the
 * Context, not when it arrives: a run's queue answer can come after the Context it queued.
 */
export function contextMadeByRun(
  context:
    Readonly<{ correlation?: Readonly<{ prompt_id: string }> }> | undefined,
  runPromptIds: ReadonlySet<string> | undefined,
): boolean {
  const promptId = context?.correlation?.prompt_id;
  return promptId !== undefined && (runPromptIds?.has(promptId) ?? false);
}
