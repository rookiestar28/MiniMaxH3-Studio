// The local view changes of an open overlay: resize, pane and splitter layout. Split from
// `nleWorkspaceSession.ts` to keep every lifecycle module within the line budget. Each
// changes only the view and what the sidebar retains; none issues a command.

import {
  clampOverlayBounds,
  type OverlayBounds,
  type OverlayInternalPane,
  type OverlayViewport,
} from "../runtime/nleOverlayGeometry";
import { normalizeLayout, type NleLayout } from "../runtime/nleLayoutGeometry";
import type { NleWorkspaceState } from "../state/nleWorkspaceState";
import { UNSCOPED, type SidebarRetention } from "../state/sidebarRetention";

export type NleOverlayViewCore = Readonly<{
  retention: SidebarRetention;
  state(): NleWorkspaceState;
  patch(next: Partial<NleWorkspaceState>): void;
  viewport(): OverlayViewport;
}>;

export function createNleOverlayViewActions(core: NleOverlayViewCore) {
  const { retention, state, patch, viewport } = core;

  function retainOverlay(value: {
    bounds: OverlayBounds;
    pane: OverlayInternalPane;
    layout: NleLayout;
  }) {
    retention.write("nle.overlay", UNSCOPED, value, retention.generation());
  }

  function nleResizeOverlay(requested: OverlayBounds): void {
    const surface = state().surface;
    if (surface.status !== "expanded") return;
    const bounds = clampOverlayBounds(viewport(), requested);
    if (
      bounds.width === surface.bounds.width &&
      bounds.height === surface.bounds.height
    )
      return;
    retainOverlay({ bounds, pane: surface.pane, layout: surface.layout });
    patch({ surface: Object.freeze({ ...surface, bounds }) });
  }

  function nleSelectPane(pane: OverlayInternalPane): void {
    const surface = state().surface;
    if (surface.status !== "expanded" || surface.pane === pane) return;
    retainOverlay({ bounds: surface.bounds, pane, layout: surface.layout });
    patch({ surface: Object.freeze({ ...surface, pane }) });
  }

  /** a splitter move; a local view change that issues no command. */
  function nleSetLayout(requested: NleLayout): void {
    const surface = state().surface;
    if (surface.status !== "expanded") return;
    const layout = normalizeLayout(requested);
    const current = surface.layout;
    if (
      layout.bin === current.bin &&
      layout.inspector === current.inspector &&
      layout.top === current.top
    )
      return;
    retainOverlay({ bounds: surface.bounds, pane: surface.pane, layout });
    patch({ surface: Object.freeze({ ...surface, layout }) });
  }

  return { nleResizeOverlay, nleSelectPane, nleSetLayout };
}
