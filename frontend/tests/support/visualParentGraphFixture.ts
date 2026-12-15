// A synthetic imported-Context canvas for the visual Ref2VA Start capture: the Product Shell
// report edge, the Validator, the Plan and the Registry on both the visible and the compiled
// graph, plus the native reference anchor and one loader per requested kind. The anchor can
// sit in the root or inside a subgraph instance (one visible node under its own id, with the
// compiled inner node named `<instance>:<inner>`).
import { vi } from "vitest";
import { H3_NODE_TYPES } from "../../src/host/graphAdapter";

export type ParentKind = "image" | "video";
export type ParentAsset = {
  asset_id: string;
  role: "reference";
  kind: ParentKind;
};
type VisibleNode = {
  id: string;
  type: string;
  inputs: { name: string; type: string; link: number | null }[];
  widgets_values: unknown[];
};
type CompiledNode = { class_type: string; inputs: Record<string, unknown> };

const ANCHOR = "MiniMaxH3ReferenceToVideo";

export function parentAssets(kinds: readonly ParentKind[]): ParentAsset[] {
  return kinds.map((kind) => ({
    asset_id: kind === "image" ? "image_1" : "video_1",
    role: "reference" as const,
    kind,
  }));
}

export function visualParentGraphs(
  kinds: readonly ParentKind[] = ["image", "video"],
  options: { nested?: boolean } = {},
) {
  const nodes: VisibleNode[] = [];
  const links: unknown[][] = [];
  const output: Record<string, CompiledNode> = {};
  const add = (
    id: string,
    type: string,
    widgets_values: unknown[] = [],
    compiledId: string = id,
  ) => {
    const node: VisibleNode = { id, type, inputs: [], widgets_values };
    nodes.push(node);
    if (compiledId !== "")
      output[compiledId] = { class_type: type, inputs: {} };
    return node;
  };
  const connect = (
    source: string,
    slot: number,
    target: string,
    name: string,
    type: string,
    compiledTarget: string = target,
  ) => {
    const node = nodes.find((row) => row.id === target)!;
    const link = links.length + 1;
    links.push([link, source, slot, target, node.inputs.length, type]);
    node.inputs.push({ name, type, link });
    output[compiledTarget]!.inputs[name] = [source, slot];
  };
  const shell = "shell";
  const validator = "validator";
  const plan = "plan";
  const registry = "registry";
  add(shell, H3_NODE_TYPES.productShell);
  add(validator, H3_NODE_TYPES.validator);
  add(plan, H3_NODE_TYPES.plan);
  add(registry, H3_NODE_TYPES.referenceRegistry);
  connect(validator, 1, shell, "report", "H3_REPORT");
  connect(plan, 0, validator, "plan", "H3_PLAN");
  connect(registry, 0, plan, "reference_registry", "H3_REGISTRY");
  // The report link above reads the Validator's slot 1 and the plan link its slot 0.
  const nativeCompiled = options.nested ? "instance:native" : "native";
  const nativeVisible = options.nested ? "instance" : "native";
  if (options.nested) {
    add("instance", "synthetic-subgraph-definition-id", [], "");
    output[nativeCompiled] = { class_type: ANCHOR, inputs: {} };
  } else add("native", ANCHOR);
  let images = 0;
  let videos = 0;
  kinds.forEach((kind, index) => {
    const loader = "loader" + index;
    add(loader, kind === "video" ? "LoadVideo" : "LoadImage", [
      "synthetic/private-" + index + ".native",
    ]);
    output[loader]!.inputs[kind === "video" ? "file" : "image"] =
      "synthetic/private-" + index + ".native";
    if (kind === "video") {
      const components = "components" + index;
      add(components, "GetVideoComponents");
      connect(loader, 0, registry, "videos.video" + videos, "VIDEO");
      connect(loader, 0, components, "video", "VIDEO");
      connect(
        components,
        0,
        nativeVisible,
        "ref_videos.ref_video_" + videos++,
        "IMAGE",
        nativeCompiled,
      );
    } else {
      connect(loader, 0, registry, "images.image" + images, "IMAGE");
      connect(
        loader,
        0,
        nativeVisible,
        "ref_images.ref_image_" + images++,
        "IMAGE",
        nativeCompiled,
      );
    }
  });
  const visibleGraph = { nodes, links };
  const compiled = { output, workflow: {} };
  return {
    visible: visibleGraph,
    compiled,
    shell,
    registry,
    native: nativeCompiled,
    assets: parentAssets(kinds),
    seen: (id: string) => nodes.find((row) => row.id === id)!,
    compile: (id: string) => output[id]!,
  };
}

export function imageReceipt(handle = "a") {
  return {
    schema: "h3.context.input_geometry.receipt.v2" as const,
    receipt_handle: "ig_" + handle.repeat(40),
    source_fingerprint: "sha256:" + "b".repeat(64),
  };
}

export function videoReceipt(handle = "a") {
  return {
    schema: "h3.context.input_geometry.receipt.v3" as const,
    kind: "video" as const,
    receipt_handle: "ig_" + handle.repeat(40),
    source_fingerprint: "sha256:" + "c".repeat(64),
  };
}

export function parentObservers() {
  return {
    image: vi.fn(async () => imageReceipt()),
    video: vi.fn(async () => videoReceipt()),
  };
}
