import { describe, expect, it, vi } from "vitest";

import {
  buildBackendHostSeamObservations,
  frontendProbeReadiness,
  HostProbePolicyError,
  HostTransportUnavailableError,
  isHostTransportUnavailable,
  observeFrontendHostSeamsInPage,
  requireHostHttpAvailability,
} from "./support/hostSeamLiveProbe";

describe("shared live seam observation authority", () => {
  it("builds the six backend witnesses in canonical seam order", () => {
    const observations = buildBackendHostSeamObservations({
      objectInfo: {
        "comfyui_h3_context.one": { display_name: "One" },
        MiniMaxH3ImageToVideo: {},
        MiniMaxH3ReferenceToVideo: {},
      },
      generationProfile: {
        schema: "h3.context.generation_profile.v1",
        families: [{}],
      },
      generationProfileStatus: 200,
      extensionBundleManifestEntries: 1,
    });
    expect(observations).toHaveLength(6);
    expect(observations.map((row) => row.seam_id)).toEqual([
      "backend.comfy_api.latest",
      "backend.folder_paths.get_filename_list",
      "backend.node_class_mappings",
      "backend.node_display_name_mappings",
      "backend.prompt_server.routes",
      "backend.web_directory",
    ]);
    expect(
      observations.every(
        (row) => row.presence === "present" && row.readiness_state === "ready",
      ),
    ).toBe(true);
  });

  it("fails individual backend witnesses closed without inventing host values", () => {
    const observations = buildBackendHostSeamObservations({
      objectInfo: { "comfyui_h3_context.one": { display_name: 7 } },
      generationProfile: { schema: "wrong", families: [] },
      generationProfileStatus: 404,
      extensionBundleManifestEntries: 0,
    });
    expect(observations.map((row) => row.readiness_state)).toEqual([
      "absent",
      "absent",
      "ready",
      "absent",
      "absent",
      "absent",
    ]);
  });

  it("exposes one self-contained frontend probe function for browser evaluation", () => {
    expect(typeof observeFrontendHostSeamsInPage).toBe("function");
    const source = observeFrontendHostSeamsInPage.toString();
    expect(source).toContain("frontend.api.fetch_api");
    expect(source).toContain("frontend.litegraph.registered_node_types");
    expect(source).not.toContain("host-seam-census");
    expect(source).not.toContain("host-seam-drift");
  });

  it("requires the full bounded stability window before frontend observation", () => {
    expect(frontendProbeReadiness(7)).toBe("UNAVAILABLE");
    expect(frontendProbeReadiness(8)).toBe("READY");
    expect(() => frontendProbeReadiness(-1)).toThrow("stability sample");
  });

  it("distinguishes transport unavailability from policy violations", () => {
    expect(
      isHostTransportUnavailable(new HostTransportUnavailableError()),
    ).toBe(true);
    expect(isHostTransportUnavailable(new HostProbePolicyError())).toBe(false);
    expect(isHostTransportUnavailable(new Error("ordinary failure"))).toBe(
      false,
    );
  });

  it("classifies ordinary non-200 responses as availability, not policy", () => {
    expect(() => requireHostHttpAvailability(200)).not.toThrow();
    for (const status of [404, 500, 503])
      expect(() => requireHostHttpAvailability(status)).toThrow(
        HostTransportUnavailableError,
      );
    for (const status of [301, 302, 307, 308])
      expect(() => requireHostHttpAvailability(status)).toThrow(
        HostProbePolicyError,
      );
    expect(() => requireHostHttpAvailability(99)).toThrow(HostProbePolicyError);
  });
});

// The probe imports the host modules by URL inside the page. These doubles stand in for
// them, so the canvas keyboard capture row can be read against each canvas shape.
const hostModules = vi.hoisted(() => {
  const holder = { app: {} as Record<string, unknown> };
  // Both URLs answer with the same module object, so no probe read depends on which
  // double the loader pairs with which URL.
  const double = () => ({
    get app() {
      return holder.app;
    },
    api: {},
  });
  return { holder, double };
});
vi.mock("/scripts/app.js", () => hostModules.double());
vi.mock("/scripts/api.js", () => hostModules.double());

describe("canvas keyboard capture row of the frontend probe", () => {
  const canvasDouble = (members: Record<string, unknown>) => ({
    canvas: document.createElement("canvas"),
    _events_binded: true,
    _key_callback: () => undefined,
    state: { ghostNodeId: null as string | number | null },
    ...members,
  });
  const row = async (canvas: object) => {
    hostModules.holder.app = { canvas };
    const result = await observeFrontendHostSeamsInPage();
    return result.observations.find(
      (item) => item.seam_id === "frontend.app.canvas.keyboard_capture",
    )?.readiness_state;
  };
  const idle162 = {
    _ghostPlacementBlocked: false,
    _finishGhostPlacement: undefined,
  };

  it.each([
    ["the ghost-null shape", { _ghostKeyHandler: null }],
    ["the frontend 1.62 idle shape", idle162],
  ])("reads %s as ready", async (_name, members) => {
    expect(await row(canvasDouble(members))).toBe("ready");
  });

  it.each([
    ["no placement members", {}],
    [
      "a placement flag that is not a boolean",
      { ...idle162, _ghostPlacementBlocked: 0 },
    ],
    ["a missing finish member", { _ghostPlacementBlocked: false }],
    [
      "a placement in progress",
      { ...idle162, _finishGhostPlacement: () => undefined },
    ],
    [
      "a legacy member holding undefined",
      { ...idle162, _ghostKeyHandler: undefined },
    ],
  ])("does not read %s as ready", async (_name, members) => {
    expect(await row(canvasDouble(members))).not.toBe("ready");
  });

  it("does not read a frontend 1.62 canvas with a placement id as ready", async () => {
    const canvas = canvasDouble(idle162);
    canvas.state.ghostNodeId = "ghost-node";
    expect(await row(canvas)).not.toBe("ready");
  });
});
