// What stands between a finished segment and the next one's launch, with the workflow label the
// parent's children are bound with. Browser-local: the backend is neither asked nor told.

export type ManagedSerialHoldReason = "workflow_not_current";

type BoundCanvas = Readonly<{
  parentSequenceId: string;
  workflowAuthority: object;
  activeWorkflowFingerprint: string;
}>;

export function createSuccessorGate(
  // `null` asks about the workflow where Generate was pressed, while no child is bound yet.
  isWorkflowCurrent?: (workflowAuthority: object | null) => boolean,
) {
  let bound: BoundCanvas | null = null;
  let held: ManagedSerialHoldReason | null = null;
  let revocations = 0;

  // IMPORTANT (B-M2522-RESUME-01): the backend fences resume and retry with the opaque workflow
  // label the parent's children were bound with, never a hash of the canvas now. Only a child
  // bound by this runner establishes it; it is process-local and the reattach pointer carries
  // none, so a runner created after a reload has no label and resume stays unavailable.
  const label = (parentSequenceId: string | undefined) =>
    bound !== null && bound.parentSequenceId === parentSequenceId
      ? Object.freeze({
          workflowAuthority: bound.workflowAuthority,
          activeWorkflowFingerprint: bound.activeWorkflowFingerprint,
        })
      : null;

  return Object.freeze({
    label,
    bind(canvas: BoundCanvas): void {
      bound = Object.freeze({ ...canvas });
    },
    holdReason: () => held,
    // CRITICAL: a hold keeps the parent active and attached. Turning it into detach_client and
    // resume_sequence spends the sequence's one retry, because Resume takes a recovery row.
    // CRITICAL: a sequence writes only into the workflow where Generate was pressed, so the
    // first child is held too. With no child bound there is no label, and the question goes out as
    // `null`: the owner of the callback answers from its Generate-time capture. That capture stays
    // outside `label()`, which must read null until a child binds. The tempting changes this forbids:
    // skipping the check while the label is null (the first child then takes whichever tab is active
    // when it resolves), and storing the Generate-time workflow as the label (the backend would be
    // shown a fingerprint it never recorded).
    holds(parentSequenceId: string): boolean {
      const run = label(parentSequenceId);
      held =
        isWorkflowCurrent?.(run?.workflowAuthority ?? null) === false
          ? "workflow_not_current"
          : null;
      return held !== null;
    },
    clearHold(): void {
      held = null;
    },
    // Cancel and disposal only. A leave must not call this: the launch it interrupts finishes.
    revoke(): void {
      revocations += 1;
      held = null;
    },
    /** Taken before a child is prepared; false once that launch may no longer queue. */
    launchAuthority(): () => boolean {
      const issued = revocations;
      return () => issued === revocations;
    },
  });
}
