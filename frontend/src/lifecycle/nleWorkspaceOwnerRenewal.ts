// The editor's ownership renewal as the workspace session wires it: which owner a visible editor
// holds, and how each side of it is touched.
import { createNleOwnerRenewal } from "./nleOwnerRenewal";
import type { ShellRuntime } from "./shellSession";

export function createNleWorkspaceOwnerRenewal(ctx: ShellRuntime) {
  const { session, deps, actions } = ctx;

  function productionProjection() {
    return "projection" in session.productionState
      ? session.productionState.projection
      : undefined;
  }

  const ownerRenewal = createNleOwnerRenewal({
    currentOwner: () => {
      if (
        session.container === undefined ||
        document.visibilityState !== "visible" ||
        deps.pageRegistry.getSnapshot().selected !== "production"
      )
        return null;
      if (session.productionState.status !== "ready") return null;
      const production = productionProjection();
      if (production === undefined) return null;
      const editor =
        session.authoringState.status === "ready" &&
        "projection" in session.authoringState
          ? session.authoringState.projection
          : undefined;
      return {
        productionHandle: production.workspaceHandle,
        productionId: production.workspaceId,
        editorHandle: editor?.workspaceHandle ?? null,
      };
    },
    // CRITICAL: a renewal is a touch, not a user intent. Routing it through runProductionIntent
    // or runAuthoringIntent marks the owner pending, which silently drops the user's own clicks
    // and timeline commands for the read's duration, takes over the abort slot and closes an
    // open preview every interval. The reply is discarded; visible state has its own reads.
    renewProduction: async () => {
      const production = productionProjection();
      if (production === undefined) return;
      await deps.productionActions.send(
        actions.nextProductionRequestId("read_projection"),
        "read_projection",
        { projection: production },
      );
    },
    renewEditor: async () => {
      const editor =
        "projection" in session.authoringState
          ? session.authoringState.projection
          : undefined;
      if (editor === undefined) return;
      await deps.authoringActions.send(
        actions.nextAuthoringRequestId(),
        "read_projection",
        { workspace_handle: editor.workspaceHandle },
        editor.workspaceHandle,
      );
    },
  });

  function nleSyncOwnerRenewal(reconcile = false): void {
    ownerRenewal.sync(reconcile);
  }

  function nleStopOwnerRenewal(): void {
    ownerRenewal.stop();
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
