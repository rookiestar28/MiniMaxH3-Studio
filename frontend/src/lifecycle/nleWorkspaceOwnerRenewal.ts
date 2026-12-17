// The editor's ownership renewal as the workspace session wires it: which owner a visible editor
// holds, and how each side of it is touched.
import { createNleAssemblyFollow } from "./nleAssemblyFollow";
import { createNleOwnerRenewal } from "./nleOwnerRenewal";
import type { ShellRuntime } from "./shellSession";

export function createNleWorkspaceOwnerRenewal(ctx: ShellRuntime) {
  const { session, deps, actions } = ctx;

  function productionProjection() {
    return "projection" in session.productionState
      ? session.productionState.projection
      : undefined;
  }

  // Handles the server answered with 404 or 410 to a renewal touch. A workspace the server has
  // released is not touched again; the owning session reports it with the user's next action.
  const goneHandles = new Set<string>();
  function noteGone(error: unknown, handle: string): void {
    const status =
      typeof error === "object" && error !== null && "status" in error
        ? (error as { status: unknown }).status
        : undefined;
    if (status === 404 || status === 410) goneHandles.add(handle);
  }

  const ownerRenewal = createNleOwnerRenewal({
    // CRITICAL: the renewal is the only keep-alive of a workspace the user leaves idle, and the
    // server releases a workspace 900 seconds after its last touch. It therefore touches every
    // workspace whose handle the page still holds, in any status that keeps the projection:
    // a refused action (conflict) or a failed one (error) does not end the workspace. Narrowing
    // this back to `ready` lets an idle page that once saw a refusal lose its project. A pending
    // intent is fine too: the touch below is a direct send that never marks the owner pending and
    // never takes the abort slot, so it cannot drop or abort the user's own action. It stops
    // for a workspace the page no longer holds (a state without a projection, which is what a
    // 404 or 410 on a user action leaves, and the `gone` status) and for one the server answered
    // 404 or 410 to a touch.
    currentOwner: () => {
      if (
        session.container === undefined ||
        document.visibilityState !== "visible" ||
        deps.pageRegistry.getSnapshot().selected !== "production"
      )
        return null;
      const production =
        session.productionState.status === "gone"
          ? undefined
          : productionProjection();
      if (
        production === undefined ||
        goneHandles.has(production.workspaceHandle)
      )
        return null;
      const editor =
        "projection" in session.authoringState &&
        session.authoringState.status !== "gone"
          ? session.authoringState.projection
          : undefined;
      return {
        productionHandle: production.workspaceHandle,
        productionId: production.workspaceId,
        editorHandle:
          editor !== undefined && !goneHandles.has(editor.workspaceHandle)
            ? editor.workspaceHandle
            : null,
      };
    },
    // CRITICAL: a renewal is a touch, not a user intent. Routing it through runProductionIntent
    // or runAuthoringIntent marks the owner pending, which silently drops the user's own clicks
    // and timeline commands for the read's duration, takes over the abort slot and closes an
    // open preview every interval. The reply is discarded; visible state has its own reads.
    renewProduction: async () => {
      const production = productionProjection();
      if (production === undefined) return;
      try {
        await deps.productionActions.send(
          actions.nextProductionRequestId("read_projection"),
          "read_projection",
          { projection: production },
        );
      } catch (error) {
        noteGone(error, production.workspaceHandle);
        throw error;
      }
    },
    renewEditor: async () => {
      const editor =
        "projection" in session.authoringState
          ? session.authoringState.projection
          : undefined;
      if (editor === undefined) return;
      try {
        await deps.authoringActions.send(
          actions.nextAuthoringRequestId(),
          "read_projection",
          { workspace_handle: editor.workspaceHandle },
          editor.workspaceHandle,
        );
      } catch (error) {
        noteGone(error, editor.workspaceHandle);
        throw error;
      }
    },
  });

  // The assembly follow rides on the renewal's own sync and stop. Those already run at every
  // Production state change, tab visibility change, page change and view release, which are
  // exactly the moments the follow's conditions change. Do not add a second set of call sites.
  const assemblyFollow = createNleAssemblyFollow({
    currentTarget: () => {
      if (
        session.container === undefined ||
        document.visibilityState !== "visible" ||
        deps.pageRegistry.getSnapshot().selected !== "production"
      )
        return null;
      const state = session.productionState;
      if (state.status !== "ready") return null;
      const { assembly, workspaceHandle, workspaceId } = state.projection;
      return assembly.state === "planned" ||
        assembly.state === "running" ||
        assembly.state === "cancelling"
        ? `${workspaceHandle}\u0000${workspaceId}`
        : null;
    },
    read: (signal) => actions.followProductionProjection(signal),
  });

  function nleSyncOwnerRenewal(reconcile = false): void {
    ownerRenewal.sync(reconcile);
    assemblyFollow.sync();
  }

  function nleStopOwnerRenewal(): void {
    ownerRenewal.stop();
    assemblyFollow.stop();
  }

  function nleNoteProductionExchange(
    projection: Readonly<{ workspaceHandle: string; workspaceId: string }>,
  ): void {
    ownerRenewal.noteProductionExchange(
      projection.workspaceHandle,
      projection.workspaceId,
    );
  }

  return {
    productionProjection,
    nleSyncOwnerRenewal,
    nleStopOwnerRenewal,
    nleNoteProductionExchange,
  };
}
