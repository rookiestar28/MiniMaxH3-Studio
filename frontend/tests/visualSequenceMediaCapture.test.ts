import { describe, expect, it, vi } from "vitest";
import { H3_NODE_TYPES } from "../src/host/graphAdapter";
import { InputGeometryClientError } from "../src/host/inputGeometry";
import {
  spliceContextPipeline,
  type Json,
} from "../src/host/templateMaterialization";
import { syntheticTemplate } from "./support/templateFixture";

import * as capture from "../src/host/visualSequenceMediaCapture";
type Asset = { asset_id: string; role: string; kind: string };
type Node = {
  id: string;
  type: string;
  inputs: { name: string; type: string; link: number | null }[];
  widgets_values: unknown[];
};
type CompiledNode = { class_type: string; inputs: Record<string, unknown> };
const image = { asset_id: "opaque-image-91", role: "reference", kind: "image" };
const video = { asset_id: "opaque-video-07", role: "reference", kind: "video" };
const region = { x: 2, y: 4, width: 64, height: 96 };
function graphs(assets: Asset[] = [image, video], cropped = false) {
  const nodes: Node[] = [];
  const links: unknown[][] = [];
  const output: Record<string, CompiledNode> = {};
  const add = (id: string, type: string, widgets_values: unknown[] = []) => {
    const node = { id, type, inputs: [], widgets_values };
    nodes.push(node);
    output[id] = { class_type: type, inputs: {} };
    return node;
  };
  add("registry", H3_NODE_TYPES.referenceRegistry);
  add("native", "MiniMaxH3ReferenceToVideo");
  const connect = (
    source: string,
    slot: number,
    target: string,
    name: string,
    type: string,
  ) => {
    const node = nodes.find((row) => row.id === target)!;
    const link = links.length + 1;
    links.push([link, source, slot, target, node.inputs.length, type]);
    node.inputs.push({ name, type, link });
    output[target]!.inputs[name] = [source, slot];
  };
  let images = 0,
    ordinary = 0,
    videos = 0;
  assets.forEach((asset, index) => {
    const loader = "loader" + index;
    add(loader, asset.kind === "video" ? "LoadVideo" : "LoadImage", [
      "synthetic/private-" + index + ".native",
    ]);
    output[loader]!.inputs[asset.kind === "video" ? "file" : "image"] =
      "synthetic/private-" + index + ".native";
    if (asset.kind === "video") {
      const components = "components" + index;
      add(components, "GetVideoComponents");
      connect(loader, 0, "registry", "videos.video" + videos, "VIDEO");
      connect(loader, 0, components, "video", "VIDEO");
      connect(
        components,
        0,
        "native",
        "ref_videos.ref_video_" + videos++,
        "IMAGE",
      );
    } else {
      let endpoint = loader;
      if (cropped) {
        endpoint = "crop" + index;
        add(endpoint, "ImageCropV2", [structuredClone(region)]);
        output[endpoint]!.inputs.crop_region = structuredClone(region);
        connect(loader, 0, endpoint, "image", "IMAGE");
      }
      const input = ["first_frame", "last_frame"].includes(asset.role)
        ? asset.role
        : "images.image" + ordinary++;
      connect(endpoint, 0, "registry", input, "IMAGE");
      connect(
        endpoint,
        0,
        "native",
        "ref_images.ref_image_" + images++,
        "IMAGE",
      );
    }
  });
  return {
    visible: { nodes, links },
    compiled: { output, workflow: {} },
    connect,
    assets,
  };
}
type Graphs = ReturnType<typeof graphs>;
const seen = (g: Graphs, id: string) =>
  g.visible.nodes.find((row) => row.id === id)!;
const compiled = (g: Graphs, id: string) => g.compiled.output[id]!.inputs;
function observers(handle = "a") {
  return {
    image: vi.fn(async () => ({
      schema: "h3.context.input_geometry.receipt.v2" as const,
      receipt_handle: "ig_" + handle.repeat(40),
      source_fingerprint: "sha256:" + "b".repeat(64),
    })),
    video: vi.fn(async () => ({
      schema: "h3.context.input_geometry.receipt.v3" as const,
      kind: "video" as const,
      receipt_handle: "ig_" + handle.repeat(40),
      source_fingerprint: "sha256:" + "c".repeat(64),
    })),
  };
}
const take = (g: Graphs, observe = observers()) =>
  capture.captureVisualSequenceMediaBindings(
    g.visible,
    g.compiled,
    "registry",
    "native",
    g.assets,
    observe,
  );

describe("independent visual sequence capture", () => {
  it.each([false, true])(
    "captures exact ordered same-role image and video with crop=%s",
    async (cropped) => {
      const g = graphs([video, image], cropped);
      const observe = observers();
      const result = await take(g, observe);
      expect(result.schema).toBe("h3.context.sequence_media_binding_set.v2");
      expect(
        result.entries.map((row) => [row.asset_id, row.role, row.kind]),
      ).toEqual([
        [video.asset_id, "reference", "video"],
        [image.asset_id, "reference", "image"],
      ]);
      expect(result.entries[0]!.registry_endpoint).toEqual({
        node_id: "registry",
        input_name: "videos.video0",
        source_node_id: "loader0",
        source_slot: 0,
      });
      expect(
        result.entries[0]!.kind === "video" &&
          result.entries[0]!.video_components.node_id,
      ).toBe("components0");
      expect(result.entries[1]!.transform?.region ?? null).toEqual(
        cropped ? region : null,
      );
      expect(observe.video).toHaveBeenCalledExactlyOnceWith({
        schema: "h3.context.input_geometry.request.v3",
        kind: "video",
        locator: "synthetic/private-0.native",
      });
      expect(observe.image).toHaveBeenCalledExactlyOnceWith({
        schema: "h3.context.input_geometry.request.v2",
        locator: "synthetic/private-1.native",
      });
    },
  );
  it("captures the three-source parent union in declared order without inferring sockets from IDs", async () => {
    const assets = [
      { ...image, asset_id: "last-opaque", role: "last_frame" },
      video,
      { ...image, asset_id: "first-opaque", role: "first_frame" },
    ];
    const result = await take(graphs(assets));
    expect(result.entries.map((row) => row.asset_id)).toEqual(
      assets.map((row) => row.asset_id),
    );
    expect(
      result.entries.map((row) => row.registry_endpoint.input_name),
    ).toEqual(["last_frame", "videos.video0", "first_frame"]);
  });
  it("uses the actual project materializer's visual-only Registry and native branches", async () => {
    const result = spliceContextPipeline(
      syntheticTemplate("video_minimax_h3_r2v"),
      {
        taskMode: "ref2va",
        userIntent: "A sphere crosses a quiet room.",
        durationSeconds: 10,
        media: {
          referenceImages: [
            {
              type: "LoadImage",
              widgetValues: ["synthetic/source.png", "image"],
            },
          ],
          referenceVideos: [
            { type: "LoadVideo", widgetValues: ["synthetic/source.native"] },
          ],
          referenceVideoSoundtrack: "excluded",
        },
      },
    );
    const nodes = result.workflow.nodes as Json[];
    const links = result.workflow.links as unknown[][];
    const output = Object.fromEntries(
      nodes.map((node) => {
        const inputs: Record<string, unknown> = {};
        for (const port of (node.inputs ?? []) as Json[]) {
          const edge = links.find((edge) => edge[0] === port.link);
          if (edge) inputs[String(port.name)] = [String(edge[1]), edge[2]];
        }
        if (node.type === "LoadImage")
          inputs.image = (node.widgets_values as unknown[])[0];
        if (node.type === "LoadVideo")
          inputs.file = (node.widgets_values as unknown[])[0];
        return [String(node.id), { class_type: String(node.type), inputs }];
      }),
    );
    const registry = nodes.find(
      (node) => node.type === H3_NODE_TYPES.referenceRegistry,
    )!;
    const observe = observers();
    const captured = await capture.captureVisualSequenceMediaBindings(
      result.workflow,
      { output, workflow: {} },
      String(registry.id),
      String(result.anchorNodeId),
      [image, video],
      observe,
    );
    expect(captured.entries.map((row) => row.loader_node_id)).toEqual([
      String(result.mediaNodeIds.referenceImages[0]),
      String(result.mediaNodeIds.referenceVideos[0]),
    ]);
    expect(observe.image).toHaveBeenCalledExactlyOnceWith({
      schema: "h3.context.input_geometry.request.v2",
      locator: "synthetic/source.png",
    });
    expect(observe.video).toHaveBeenCalledExactlyOnceWith({
      schema: "h3.context.input_geometry.request.v3",
      kind: "video",
      locator: "synthetic/source.native",
    });
  });

  const mutations: [string, (g: Graphs) => void][] = [
    [
      "compiled Registry VIDEO source",
      (g) => {
        compiled(g, "registry")["videos.video0"] = ["components1", 0];
      },
    ],
    [
      "visible Registry VIDEO source",
      (g) => {
        g.visible.links.find(
          (row) => row[3] === "registry" && row[5] === "VIDEO",
        )![1] = "components1";
      },
    ],
    [
      "Registry VIDEO slot",
      (g) => {
        compiled(g, "registry")["videos.video0"] = ["loader1", 1];
      },
    ],
    [
      "Registry VIDEO edge type",
      (g) => {
        g.visible.links.find(
          (row) => row[3] === "registry" && row[5] === "VIDEO",
        )![5] = "IMAGE";
      },
    ],
    [
      "Registry port type",
      (g) => {
        seen(g, "registry").inputs[1]!.type = "IMAGE";
      },
    ],
    [
      "compiled components source",
      (g) => {
        compiled(g, "components1").video = ["loader0", 0];
      },
    ],
    [
      "visible components source",
      (g) => {
        g.visible.links.find((row) => row[3] === "components1")![1] = "loader0";
      },
    ],
    [
      "components source slot",
      (g) => {
        compiled(g, "components1").video = ["loader1", 1];
      },
    ],
    [
      "components class",
      (g) => {
        g.compiled.output.components1!.class_type = "Other";
      },
    ],
    [
      "native compiled components",
      (g) => {
        compiled(g, "native")["ref_videos.ref_video_0"] = ["loader1", 0];
      },
    ],
    [
      "native visible components",
      (g) => {
        g.visible.links.find(
          (row) => row[3] === "native" && row[1] === "components1",
        )![1] = "loader1";
      },
    ],
    [
      "native soundtrack output",
      (g) => {
        compiled(g, "native")["ref_videos.ref_video_0"] = ["components1", 1];
      },
    ],
    [
      "native video socket",
      (g) => {
        seen(g, "native").inputs[1]!.name = "ref_videos.ref_video_1";
      },
    ],
    [
      "native class",
      (g) => {
        seen(g, "native").type = "MiniMaxH3TextToVideo";
      },
    ],
    [
      "compiled image substitution",
      (g) => {
        compiled(g, "native")["ref_images.ref_image_0"] = ["loader1", 0];
      },
    ],
    [
      "visible duplicate port",
      (g) => {
        seen(g, "registry").inputs.push({ ...seen(g, "registry").inputs[1]! });
      },
    ],
    [
      "duplicate link ID",
      (g) => {
        g.visible.links.push([...g.visible.links[0]!]);
      },
    ],
    [
      "wrong link target slot",
      (g) => {
        g.visible.links[0]![4] = 99;
      },
    ],
    [
      "duplicate visible node ID",
      (g) => {
        g.visible.nodes.push(structuredClone(seen(g, "loader1")));
      },
    ],
    [
      "visible loader class",
      (g) => {
        seen(g, "loader1").type = "LoadAudio";
      },
    ],
    [
      "compiled loader class",
      (g) => {
        g.compiled.output.loader1!.class_type = "LoadAudio";
      },
    ],
    [
      "compiled locator",
      (g) => {
        compiled(g, "loader1").file = "synthetic/template.native";
      },
    ],
    [
      "compiled-only locator",
      (g) => {
        seen(g, "loader1").widgets_values = [];
      },
    ],
    [
      "unsafe locator",
      (g) => {
        seen(g, "loader1").widgets_values[0] = "../foreign.native";
        compiled(g, "loader1").file = "../foreign.native";
      },
    ],
    [
      "asset kind",
      (g) => {
        g.assets[1]!.kind = "audio";
      },
    ],
    [
      "audio role",
      (g) => {
        g.assets[1]!.role = "audio_source";
      },
    ],
    [
      "video frame role",
      (g) => {
        g.assets[1]!.role = "first_frame";
      },
    ],
    [
      "duplicate asset ID",
      (g) => {
        g.assets[1]!.asset_id = g.assets[0]!.asset_id;
      },
    ],
    [
      "invalid asset ID",
      (g) => {
        g.assets[1]!.asset_id = "bad/id";
      },
    ],
    [
      "extra Registry reference",
      (g) => {
        g.connect("loader0", 0, "registry", "images.image1", "IMAGE");
      },
    ],
    [
      "compiled extra native reference",
      (g) => {
        compiled(g, "native")["ref_videos.ref_video_1"] = ["components1", 0];
      },
    ],
    [
      "mixed grouped spelling",
      (g) => {
        compiled(g, "registry").videos = [["loader1", 0]];
      },
    ],
    [
      "grouped-only spelling",
      (g) => {
        delete compiled(g, "registry")["videos.video0"];
        compiled(g, "registry").videos = [["loader1", 0]];
      },
    ],
    [
      "visible soundtrack",
      (g) => {
        g.visible.links.push([99, "components1", 1, "unrelated", 0, "AUDIO"]);
      },
    ],
    [
      "compiled soundtrack",
      (g) => {
        g.compiled.output.unrelated = {
          class_type: "Unrelated",
          inputs: { sound: ["components1", 1] },
        };
      },
    ],
    [
      "Registry audio",
      (g) => {
        compiled(g, "registry")["audios.audio0"] = ["loader0", 0];
      },
    ],
    [
      "native paired audio",
      (g) => {
        compiled(g, "native")["ref_video_audios.ref_video_audio_0"] = [
          "components1",
          1,
        ];
      },
    ],
  ];
  it.each(mutations)(
    "refuses %s before observing any source",
    async (_name, mutate) => {
      const g = graphs(structuredClone([image, video]));
      mutate(g);
      const observe = observers();
      await expect(take(g, observe)).rejects.toThrow(
        /sequence_media_(changed|unavailable)/,
      );
      expect(observe.image).not.toHaveBeenCalled();
      expect(observe.video).not.toHaveBeenCalled();
    },
  );
  it.each(["registry", "native", "loader1", "components1"])(
    "refuses missing %s before observation",
    async (id) => {
      const g = graphs();
      g.visible.nodes = g.visible.nodes.filter((row) => row.id !== id);
      const observe = observers();
      await expect(take(g, observe)).rejects.toThrow(
        "sequence_media_unavailable",
      );
      expect(observe.image).not.toHaveBeenCalled();
      expect(observe.video).not.toHaveBeenCalled();
    },
  );
  it.each([{ assets: [] }, { assets: [image, image, image, video] }])(
    "refuses empty or over-cap asset union $assets",
    async ({ assets }) => {
      const g = graphs(assets);
      const observe = observers();
      await expect(take(g, observe)).rejects.toThrow("sequence_media_changed");
      expect(observe.image).not.toHaveBeenCalled();
      expect(observe.video).not.toHaveBeenCalled();
    },
  );
  it.each(["compiled crop", "visible crop", "native crop bypass"])(
    "refuses %s before observations",
    async (mutation) => {
      const g = graphs([image, video], true);
      if (mutation === "compiled crop")
        compiled(g, "crop0").crop_region = { ...region, width: 65 };
      if (mutation === "visible crop")
        seen(g, "crop0").widgets_values = [{ ...region, x: 3 }];
      if (mutation === "native crop bypass")
        compiled(g, "native")["ref_images.ref_image_0"] = ["loader0", 0];
      const observe = observers();
      await expect(take(g, observe)).rejects.toThrow("sequence_media_changed");
      expect(observe.image).not.toHaveBeenCalled();
      expect(observe.video).not.toHaveBeenCalled();
    },
  );
  it("ignores unrelated template loaders and graph metadata", async () => {
    const g = graphs();
    g.visible.nodes.unshift({
      id: "template",
      type: "LoadVideo",
      inputs: [],
      widgets_values: ["synthetic/sample.native"],
    });
    g.compiled.output.template = {
      class_type: "LoadVideo",
      inputs: { file: "synthetic/sample.native" },
    };
    const result = await take(g);
    expect(result.entries.map((row) => row.loader_node_id)).toEqual([
      "loader0",
      "loader1",
    ]);
  });
  it.each(["input_changed", "input_unavailable"] as const)(
    "maps %s without exposing private observer errors",
    async (category) => {
      const g = graphs([video]);
      const observe = observers();
      observe.video.mockRejectedValueOnce(
        new InputGeometryClientError(category),
      );
      await expect(take(g, observe)).rejects.toThrow(
        category === "input_changed"
          ? "sequence_media_changed"
          : "sequence_media_unavailable",
      );
    },
  );
  it("renews receipts while retaining exact source identity and order", async () => {
    const g = graphs();
    const retained = await take(g);
    const renewed = await capture.reobserveVisualSequenceMediaBindings(
      retained,
      g.visible,
      g.compiled,
      "native",
      observers("z"),
    );
    expect(
      renewed.entries.map((row) => row.source_identity.receipt_handle),
    ).toEqual(["ig_" + "z".repeat(40), "ig_" + "z".repeat(40)]);
    expect(renewed.entries.map((row) => row.asset_id)).toEqual(
      retained.entries.map((row) => row.asset_id),
    );
  });
  it("refuses a renewed source fingerprint change", async () => {
    const g = graphs([video]);
    const retained = await take(g);
    const observe = observers("z");
    observe.video.mockResolvedValueOnce({
      schema: "h3.context.input_geometry.receipt.v3",
      kind: "video",
      receipt_handle: "ig_" + "z".repeat(40),
      source_fingerprint: "sha256:" + "d".repeat(64),
    });
    await expect(
      capture.reobserveVisualSequenceMediaBindings(
        retained,
        g.visible,
        g.compiled,
        "native",
        observe,
      ),
    ).rejects.toThrow("sequence_media_changed");
  });
});
