import {
  sidebarStagesAuthority,
  type SidebarStagesDraft,
} from "../components/SidebarStages";
import type { GenerationSequenceProjection } from "../contracts/generationSequenceCodec";
import type { ShellState } from "../state/shellState";
import type { SidebarWorkspaceState } from "../state/sidebarWorkspace";
import type { ManagedCanvasIdentity } from "./shellSession";

/**
 * What a tab keeps while another is shown: the Context view that holds an edit not yet applied.
 * Memory only. A plain Map, not a WeakMap, because the leave prompt has to count the hidden ones.
 */
export type KeptEdit = Readonly<{
  state: ShellState;
  workspaceState: SidebarWorkspaceState;
  workspaceDraft: SidebarStagesDraft;
  acceptedManagedIdentity: ManagedCanvasIdentity | undefined;
  acceptedGenerationSequence: GenerationSequenceProjection | undefined;
  /** The structure of the graph the view was left on; "" when it could not be read. */
  structure: string;
}>;

/** The view put back on a tab, held against graph events while its graph is the same. */
export type RestoredView = Readonly<{
  projection: unknown;
  structure: string;
}>;

/** Whether the shown reviewed prompt differs from the one of its report: nothing else holds it. */
export function hasUnappliedPrompt(
  workspaceState: SidebarWorkspaceState,
  draft: SidebarStagesDraft | undefined,
): boolean {
  const projection =
    workspaceState.status === "awaiting"
      ? undefined
      : workspaceState.projection;
  if (projection === undefined || draft === undefined) return false;
  return (
    draft.authority === sidebarStagesAuthority(projection) &&
    draft.promptText !== projection.prompt_text
  );
}

// CRITICAL: the structure read fails closed to "" (and may be absent). An empty value on either
// side is a changed graph, never an equal one, or an unreadable graph would take back a stale view.
export function sameStructure(
  kept: string,
  shown: string | undefined,
): boolean {
  return kept !== "" && kept === shown;
}

/** A closed tab takes its kept edit with it, as it takes its kept canvas. */
export function forgetClosedEdits(
  kept: Map<object, KeptEdit>,
  openWorkflows: unknown,
): void {
  if (!Array.isArray(openWorkflows)) return;
  for (const workflow of [...kept.keys()])
    if (!openWorkflows.includes(workflow)) kept.delete(workflow);
}
