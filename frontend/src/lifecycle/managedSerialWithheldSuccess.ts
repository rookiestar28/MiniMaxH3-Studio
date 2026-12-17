// A live serial child's success terminal arriving while another workflow is shown.

import { readActiveWorkflow } from "../host/canvasOwnedWrite";
import type { ExecutionTerminalEvent } from "../host/sidebarHost";
import { initialShellState } from "../state/shellState";
import type { ShellRuntime } from "./shellSession";

/**
 * Ends the App Mode transaction of a serial child that succeeded under another workflow, and
 * answers whether it did.
 *
 * CRITICAL: a child that succeeded while another workflow is shown has no projection to retain,
 * because its projection is withheld until its own workflow is back. That is not a failure. Sending
 * it through `failAppModeLifecycle` invalidates the interpreter, whose `onInvalidate` detaches the
 * serial parent: `attached` turns false at once, before the runner's successor check, so the
 * parent pauses as client absent, the `workflow_not_current` hold never forms and Resume stays
 * disabled (host session 3, R13). The run's own records already carry the artifact and the
 * terminal, so this only retires the App Mode run token, as a retained projection does.
 *
 * Do not add a blanket live-run guard to `onInvalidate` instead: an error, an interrupt, a cancel
 * and a native choice must still detach, and a success whose own workflow is shown without a
 * projection is still the failure `terminalizeAppModeExecution` reports.
 */
export function endWithheldSuccess(
  { session, deps, actions }: ShellRuntime,
  event: ExecutionTerminalEvent,
): boolean {
  const active = session.activeAppModeExecution;
  const label = actions.managedSerialCanvasLabel();
  if (
    event.kind !== "success" ||
    active === undefined ||
    active.promptId !== event.promptId ||
    label === null ||
    !actions.isCurrentAppModeRun(active.run) ||
    !actions.managedSerialSequenceSnapshot().live ||
    // The runner's own successor predicate: the label's workflow is the one shown.
    readActiveWorkflow(deps.app) === label.workflowAuthority
  )
    return false;
  const run = active.run;
  actions.clearActiveAppModeExecution(run);
  actions.clearDeferredAppModeTerminals(run);
  actions.clearDeferredAppModeProjections(run);
  actions.clearDeferredManagedArtifacts(run);
  // A late projection for this prompt must not land on a canvas that has moved on.
  session.ignoredProjectionPromptIds.add(event.promptId);
  session.pendingAppMode = undefined;
  session.graphChangedDuringRun = false;
  session.executedGraphRefresh = undefined;
  // The run is not cancelled, so the view must not say it is working or cancelled.
  if (session.state.status === "working") session.state = initialShellState;
  actions.completeAppModeLifecycle(run);
  actions.renderCurrent();
  return true;
}
