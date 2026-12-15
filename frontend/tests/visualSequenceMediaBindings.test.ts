import { describe, expect, it } from "vitest";
import * as binding from "../src/host/sequenceMediaBindings";
import {
  spliceContextPipeline,
  type Json,
} from "../src/host/templateMaterialization";
import { syntheticTemplate } from "./support/templateFixture";

function image() {
  return {
    asset_id: "image1",
    role: "reference",
    kind: "image",
    loader_class: "LoadImage",
    loader_node_id: "imageLoader",
    locator: "synthetic/private-image.png",
    source_identity: {
      schema: "h3.context.input_geometry.receipt.v2",
      receipt_handle: "ig_" + "i".repeat(40),
      source_fingerprint: "sha256:" + "a".repeat(64),
    },
    registry_endpoint: {
      node_id: "registry",
      input_name: "images.image0",
      source_node_id: "imageLoader",
      source_slot: 0,
    },
    transform: null,
  };
}

function video() {
  return {
    asset_id: "video1",
    role: "reference",
    kind: "video",
    loader_class: "LoadVideo",
    loader_node_id: "videoLoader",
    locator: "synthetic/private-video.native",
    source_identity: {
      schema: "h3.context.input_geometry.receipt.v3",
      kind: "video",
      receipt_handle: "ig_" + "v".repeat(40),
      source_fingerprint: "sha256:" + "b".repeat(64),
    },
    video_components: {
      node_id: "videoComponents",
      class_type: "GetVideoComponents",
      source_node_id: "videoLoader",
      source_slot: 0,
    },
    registry_endpoint: {
      node_id: "registry",
      input_name: "videos.video0",
      source_node_id: "videoLoader",
      source_slot: 0,
    },
    transform: null,
  };
}

const wire = () => ({
  schema: "h3.context.sequence_media_binding_set.v2",
  entries: [image(), video()],
});

describe("closed visual sequence bindings", () => {
  it("admits the real materializer's VIDEO Registry branch and IMAGE native branch", () => {
    const result = spliceContextPipeline(
      syntheticTemplate("video_minimax_h3_r2v"),
      {
        taskMode: "ref2va",
        userIntent: "A sphere crosses a quiet room.",
        durationSeconds: 10,
        media: {
          referenceVideos: [
            { type: "LoadVideo", widgetValues: ["synthetic/source.native"] },
          ],
          referenceVideoSoundtrack: "excluded",
        },
      },
    );
    const nodes = result.workflow.nodes as Json[];
    const links = result.workflow.links as unknown[][];
    const registry = nodes.find(
      (node) => node.type === "comfyui_h3_context.H3Context.ReferenceRegistry",
    )!;
    const components = nodes.find(
      (node) => node.type === "GetVideoComponents",
    )!;
    const loader = result.mediaNodeIds.referenceVideos[0]!;
    const ports = registry.inputs as Json[];
    const port = ports.findIndex((input) => input.name === "videos.video0");
    expect(port).toBeGreaterThanOrEqual(0);
    expect(links).toContainEqual([
      expect.any(Number),
      loader,
      0,
      registry.id,
      port,
      "VIDEO",
    ]);
    expect(links).toContainEqual([
      expect.any(Number),
      loader,
      0,
      components.id,
      0,
      "VIDEO",
    ]);
    const native = nodes.find((node) => node.id === result.anchorNodeId)!;
    const nativePort = (native.inputs as Json[]).findIndex(
      (input) => input.name === "ref_videos.ref_video_0",
    );
    expect(nativePort).toBeGreaterThanOrEqual(0);
    expect(links).toContainEqual([
      expect.any(Number),
      components.id,
      0,
      native.id,
      nativePort,
      "IMAGE",
    ]);
    expect(
      links.filter((edge) => edge[1] === components.id && edge[2] === 1),
    ).toEqual([]);
    const entry = video();
    entry.loader_node_id = String(loader);
    entry.video_components = {
      ...entry.video_components,
      node_id: String(components.id),
      source_node_id: String(loader),
    };
    entry.registry_endpoint = {
      ...entry.registry_endpoint,
      node_id: String(registry.id),
      source_node_id: String(loader),
    };
    const value = {
      schema: "h3.context.sequence_media_binding_set.v2",
      entries: [entry],
    };
    expect(binding.decodeVisualSequenceMediaBindingSet(value)).toEqual(value);
  });
  it.each(["kind", "source_identity", "video_components", "registry_endpoint"])(
    "refuses %s accessors before running them during validation or sizing",
    (target) => {
      const value = wire();
      const row = value.entries[1] as ReturnType<typeof video>;
      const object =
        target === "kind"
          ? row
          : row[
              target as
                "source_identity" | "video_components" | "registry_endpoint"
            ];
      const key =
        target === "kind"
          ? "kind"
          : target === "source_identity"
            ? "receipt_handle"
            : "source_slot";
      const original = Object.getOwnPropertyDescriptor(object, key)!.value;
      let calls = 0;
      Object.defineProperty(object, key, {
        enumerable: true,
        get: () => {
          calls++;
          return original;
        },
      });
      expect(() => binding.decodeVisualSequenceMediaBindingSet(value)).toThrow(
        /^sequence_media_binding_invalid$/,
      );
      expect(calls).toBe(0);
    },
  );
  it("admits image and video with duplicate reference roles while preserving the old codec", () => {
    const value = wire();
    const decoded = binding.decodeVisualSequenceMediaBindingSet(value);
    expect(decoded).toEqual(value);
    const decodedVideo = decoded.entries[1];
    expect(decodedVideo?.kind).toBe("video");
    if (decodedVideo?.kind !== "video")
      throw new Error("expected video alternative");
    expect(Object.isFrozen(decodedVideo.video_components)).toBe(true);
    const old = {
      schema: "h3.context.sequence_media_binding_set.v1",
      entries: [image()],
    };
    expect(binding.decodeSequenceMediaBindingSet(old)).toEqual(old);
    expect(() => binding.decodeSequenceMediaBindingSet(value)).toThrow(
      "sequence_media_binding_invalid",
    );
  });

  it.each([
    "kind",
    "loader",
    "receipt",
    "receipt-kind",
    "components-type",
    "components-loader",
    "components-slot",
    "components-extra",
    "registry-source",
    "registry-loader-alias",
    "registry-components-alias",
    "registry-slot",
    "crop",
    "extra",
    "duplicate",
    "first-frame-video",
  ])("rejects invalid %s without disclosing source facts", (change) => {
    const value: any = wire();
    const row = value.entries[1];
    if (change === "kind") row.kind = "audio";
    if (change === "loader") row.loader_class = "LoadImage";
    if (change === "receipt") row.source_identity = image().source_identity;
    if (change === "receipt-kind") row.source_identity.kind = "image";
    if (change === "components-type")
      row.video_components.class_type = "OtherSplitter";
    if (change === "components-loader")
      row.video_components.source_node_id = "foreignLoader";
    if (change === "components-slot") row.video_components.source_slot = 1;
    if (change === "components-extra") row.video_components.soundtrack = true;
    if (change === "registry-source")
      row.registry_endpoint.source_node_id = "videoComponents";
    if (change === "registry-loader-alias")
      row.registry_endpoint.node_id = "videoLoader";
    if (change === "registry-components-alias")
      row.registry_endpoint.node_id = "videoComponents";
    if (change === "registry-slot") row.registry_endpoint.source_slot = 1;
    if (change === "crop") row.transform = { node_id: "crop" };
    if (change === "extra") row.duration = 10;
    if (change === "duplicate") row.asset_id = value.entries[0].asset_id;
    if (change === "first-frame-video") row.role = "first_frame";
    expect(() => binding.decodeVisualSequenceMediaBindingSet(value)).toThrow(
      /^sequence_media_binding_invalid$/,
    );
  });

  it("binds source order and component lineage while allowing renewed handles", () => {
    const value = wire();
    const original = binding.visualSequenceMediaBindingFingerprint(
      binding.decodeVisualSequenceMediaBindingSet(value),
    );
    const renewed = structuredClone(value);
    for (const row of renewed.entries)
      row.source_identity.receipt_handle = "ig_" + "n".repeat(40);
    expect(
      binding.visualSequenceMediaBindingFingerprint(
        binding.decodeVisualSequenceMediaBindingSet(renewed),
      ),
    ).toBe(original);
    renewed.entries.reverse();
    expect(
      binding.visualSequenceMediaBindingFingerprint(
        binding.decodeVisualSequenceMediaBindingSet(renewed),
      ),
    ).not.toBe(original);
    const changed = wire();
    const row = changed.entries[1] as ReturnType<typeof video>;
    row.video_components.node_id = "otherComponents";
    expect(
      binding.visualSequenceMediaBindingFingerprint(
        binding.decodeVisualSequenceMediaBindingSet(changed),
      ),
    ).not.toBe(original);
  });

  it("keeps maximum UTF-8 entry bytes and exact locator codepoints", () => {
    const value = wire();
    value.entries[1]!.locator = "\u{1f31f}".repeat(512);
    expect(binding.decodeVisualSequenceMediaBindingSet(value)).toEqual(value);
    value.entries[1]!.locator = "x".repeat(4097);
    expect(() => binding.decodeVisualSequenceMediaBindingSet(value)).toThrow(
      "sequence_media_binding_size",
    );
    const first = wire();
    first.entries[1]!.locator = "synthetic/\u00e9.native";
    const second = structuredClone(first);
    second.entries[1]!.locator = "synthetic/e\u0301.native";
    expect(
      binding.visualSequenceMediaBindingFingerprint(
        binding.decodeVisualSequenceMediaBindingSet(first),
      ),
    ).not.toBe(
      binding.visualSequenceMediaBindingFingerprint(
        binding.decodeVisualSequenceMediaBindingSet(second),
      ),
    );
  });
});
