// What a tab switch leaves behind: the project of the tab left and the editor in the slot, which the
// page still means to reach although neither belongs to the tab now shown.
import type { ProductionWorkbenchProjection } from "../contracts/productionWorkbenchCodec";
import { NLE_OWNER_RENEWAL_INTERVAL_MS } from "./nleOwnerRenewal";
import type { ShellRuntime } from "./shellSession";

// The server holds 16 projects and 16 editors per process and refuses the next one instead of
// evicting, so what is kept alive here must leave room for new work.
export const NLE_LEFT_TAB_LIMIT = 8;

type LeftProject = {
  projection: ProductionWorkbenchProjection;
  touchedAt: number | undefined;
};

type LeftEditor = { tabs: Set<object>; touchedAt: number | undefined };

export function createNleLeftTabRenewal(
  ctx: ShellRuntime,
  input: Readonly<{
    eligible: () => boolean;
    goneHandles: ReadonlySet<string>;
    noteGone: (error: unknown, handle: string) => void;
    lastProjectTouch: (handle: string, id: string) => number | undefined;
    lastEditorTouch: (handle: string) => number | undefined;
  }>,
) {
  const { session, deps, actions } = ctx;
  // Keyed by the workflow left; an editor by its handle, with every tab that was left holding it.
  const projects = new Map<object, LeftProject>();
  const editors = new Map<string, LeftEditor>();
  let timer: ReturnType<typeof setTimeout> | undefined;

  function shownProject(): ProductionWorkbenchProjection | undefined {
    return session.productionState.status !== "gone" &&
      "projection" in session.productionState
      ? session.productionState.projection
      : undefined;
  }

  function slotEditor(): string | undefined {
    return session.authoringState.status !== "gone" &&
      "projection" in session.authoringState
      ? session.authoringState.projection?.workspaceHandle
      : undefined;
  }

  function prune(): void {
    const open = session.readOpenWorkflows?.();
    const closed = (tab: object) => Array.isArray(open) && !open.includes(tab);
    const shown = shownProject()?.workspaceHandle;
    const slot = slotEditor();
    // IMPORTANT: a project is dropped once the shown state holds it again, never merely because
    // its tab is shown: the read that brings it back is asynchronous and may not land.
    for (const [tab, { projection }] of projects)
      if (
        closed(tab) ||
        projection.workspaceHandle === shown ||
        input.goneHandles.has(projection.workspaceHandle)
      )
        projects.delete(tab);
    // IMPORTANT: an editor stays when its tab is shown again. The slot may hold another tab's
    // editor by then, and nothing else would touch this one.
    // An editor can pass to another tab's project, so it goes only when every tab that was left
    // holding it is closed.
    for (const [handle, { tabs }] of editors) {
      for (const tab of tabs) if (closed(tab)) tabs.delete(tab);
      if (input.goneHandles.has(handle) || (tabs.size === 0 && handle !== slot))
        editors.delete(handle);
    }
  }

  function latest(
    own: number | undefined,
    shown: number | undefined,
  ): number | undefined {
    if (own === undefined) return shown;
    return shown === undefined ? own : Math.max(own, shown);
  }

  function wait(touchedAt: number | undefined, now: number): number {
    return touchedAt === undefined
      ? 0
      : Math.max(0, NLE_OWNER_RENEWAL_INTERVAL_MS - (now - touchedAt));
  }

  // The editor the shown owner renews itself is not read a second time.
  // CRITICAL: mirror the shown owner's own refusal. It renews nothing once its project is gone,
  // while the state still holds the projection; skipping the slot's editor then leaves it to nobody.
  function renewedByShownOwner(handle: string): boolean {
    const shown = shownProject();
    return (
      shown !== undefined &&
      !input.goneHandles.has(shown.workspaceHandle) &&
      handle === slotEditor()
    );
  }

  const projectTouched = ({ projection, touchedAt }: LeftProject) =>
    latest(
      touchedAt,
      input.lastProjectTouch(
        projection.workspaceHandle,
        projection.workspaceId,
      ),
    );

  const editorTouched = (handle: string, { touchedAt }: LeftEditor) =>
    latest(touchedAt, input.lastEditorTouch(handle));

  // A touch is a direct send whose reply is discarded, as for the shown owner: an intent would mark
  // the owner pending and take the abort slot of the user's own action.
  function touch(handle: string, send: () => Promise<unknown>): void {
    void send().catch((error: unknown) => {
      input.noteGone(error, handle);
      sync();
    });
  }

  function tick(): void {
    timer = undefined;
    if (input.eligible()) {
      prune();
      const now = Date.now();
      // Two tabs may hold one project; one read keeps it.
      const read = new Set<string>();
      for (const record of projects.values()) {
        const { projection } = record;
        if (wait(projectTouched(record), now) > 0) continue;
        record.touchedAt = now;
        if (read.has(projection.workspaceHandle)) continue;
        read.add(projection.workspaceHandle);
        touch(projection.workspaceHandle, async () =>
          deps.productionActions.send(
            actions.nextProductionRequestId("read_projection"),
            "read_projection",
            { projection },
          ),
        );
      }
      for (const [handle, record] of editors) {
        if (
          renewedByShownOwner(handle) ||
          wait(editorTouched(handle, record), now) > 0
        )
          continue;
        record.touchedAt = now;
        touch(handle, async () =>
          deps.authoringActions.send(
            actions.nextAuthoringRequestId(),
            "read_projection",
            { workspace_handle: handle },
            handle,
          ),
        );
      }
    }
    sync();
  }

  // The delay comes from the last touch, so syncing again never puts a touch off.
  function sync(): void {
    stop();
    prune();
    if (!input.eligible() || (projects.size === 0 && editors.size === 0))
      return;
    const now = Date.now();
    let next = NLE_OWNER_RENEWAL_INTERVAL_MS;
    for (const record of projects.values())
      next = Math.min(next, wait(projectTouched(record), now));
    for (const [handle, record] of editors)
      if (!renewedByShownOwner(handle))
        next = Math.min(next, wait(editorTouched(handle, record), now));
    timer = setTimeout(tick, next);
  }

  function stop(): void {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
  }

  /**
   * Keep what the tab being left holds. Call it before the switch resets the view.
   *
   * CRITICAL: the server releases a project and an editor 900 seconds after their last touch, and
   * the shown owner's renewal reads only the shown tab. Every project and editor the page still
   * means to reach must therefore be kept here; without it the tab left loses both, with the edits
   * not saved to a project file. Do not fold these sets into the one shown owner.
   */
  function keep(tab: object): void {
    const projection = shownProject();
    if (projection === undefined) return;
    projects.delete(tab);
    projects.set(tab, { projection, touchedAt: undefined });
    for (const oldest of projects.keys()) {
      if (projects.size <= NLE_LEFT_TAB_LIMIT) break;
      projects.delete(oldest);
    }
    const slot = slotEditor();
    if (slot === undefined) return;
    const known = editors.get(slot);
    if (known !== undefined) {
      known.tabs.add(tab);
      return;
    }
    editors.set(slot, { tabs: new Set([tab]), touchedAt: undefined });
    for (const oldest of editors.keys()) {
      if (editors.size <= NLE_LEFT_TAB_LIMIT) break;
      if (oldest !== slot) editors.delete(oldest);
    }
  }

  return { keep, sync, stop };
}
