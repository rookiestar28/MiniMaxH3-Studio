/** Fresh-receipt observation of one owned visual Ref2VA child: hermetic, no host, no network. */
import { describe, expect, it, vi } from "vitest";
import type { AppModeCompiledPrompt } from "../src/host/appModeContract";
import { H3_NODE_TYPES } from "../src/host/graphAdapter";
import {
  INPUT_GEOMETRY_RECEIPT_SCHEMA,
  INPUT_GEOMETRY_REQUEST_SCHEMA,
  INPUT_VIDEO_IDENTITY_RECEIPT_SCHEMA,
  INPUT_VIDEO_IDENTITY_REQUEST_SCHEMA,
  InputGeometryClientError,
  type InputGeometryReceipt,
  type InputGeometryRequest,
  type InputVideoIdentityReceipt,
  type InputVideoIdentityRequest,
} from "../src/host/inputGeometry";
import {
  observePreparedSequenceMedia,
  observePreparedVisualSequenceMedia,
} from "../src/host/preparedSequenceObservation";
import {
  SEQUENCE_VISUAL_BINDING_SET_SCHEMA,
  decodeVisualSequenceMediaBindingSet,
  visualSequenceMediaBindingFingerprint,
} from "../src/host/sequenceMediaBindings";
import { visualSequenceMediaBlueprint } from "../src/host/visualSequenceMediaCapture";
import {
  completeVisualChild,
  type CompletedVisualChild,
} from "./support/visualReferenceChildFixture";
import { fp, VISUAL_SETS } from "./support/visualReferenceFixtures";

const IMAGE_HANDLE = "ig_" + "f".repeat(40);
const VIDEO_HANDLE = "ig_" + "g".repeat(40);
type Mutable = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

function observers(
  image?: (request: InputGeometryRequest) => Promise<InputGeometryReceipt>,
  video?: (
    request: InputVideoIdentityRequest,
  ) => Promise<InputVideoIdentityReceipt>,
  order: string[] = [],
) {
  return {
    order,
    image: vi.fn(
      image ??
        (async (
          _request: InputGeometryRequest,
        ): Promise<InputGeometryReceipt> => {
          order.push("image");
          return {
            schema: INPUT_GEOMETRY_RECEIPT_SCHEMA,
            receipt_handle: IMAGE_HANDLE,
            source_fingerprint: fp("1"),
          };
        }),
    ),
    video: vi.fn(
      video ??
        (async (
          _request: InputVideoIdentityRequest,
        ): Promise<InputVideoIdentityReceipt> => {
          order.push("video");
          return {
            schema: INPUT_VIDEO_IDENTITY_RECEIPT_SCHEMA,
            kind: "video",
            receipt_handle: VIDEO_HANDLE,
            source_fingerprint: fp("2"),
          };
        }),
    ),
  };
}

function observe(
  child: CompletedVisualChild,
  observer = observers(),
  options: {
    graph?: unknown;
    compiled?: AppModeCompiledPrompt;
    ids?: CompletedVisualChild["result"]["mediaNodeIds"];
    prepared?: CompletedVisualChild["prepared"];
    readGraph?: () => unknown;
    anchorNodeId?: number;
  } = {},
) {
  const graph = options.graph ?? child.result.workflow;
  return observePreparedVisualSequenceMedia(
    graph,
    options.compiled ?? child.compiled,
    options.ids ?? child.result.mediaNodeIds,
    child.inputs,
    options.prepared ?? child.prepared,
    observer,
    {
      anchorNodeId: options.anchorNodeId ?? child.result.anchorNodeId,
      readGraph: options.readGraph ?? (() => graph),
    },
  );
}

async function refusal(promise: Promise<unknown>) {
  const raised = await promise.then(
    () => undefined,
    (error: unknown) => error as { code?: string; category?: string },
  );
  expect(raised, "the observation must refuse").toBeDefined();
  return raised!.code ?? raised!.category;
}

const CASES = VISUAL_SETS.flatMap((kinds) =>
  [false, true]
    .filter((cropped) => cropped === false || kinds.includes("image"))
    .map((cropped) => ({ kinds, cropped })),
);
const label = (row: { kinds: readonly string[]; cropped: boolean }) =>
  `${row.kinds.join("+")}${row.cropped ? " cropped" : ""}`;

describe("visual Ref2VA child: fresh receipt observation", () => {
  it.each(CASES.map((row) => [label(row), row] as const))(
    "reports one fresh receipt per retained row, in order, for %s",
    async (_name, { kinds, cropped }) => {
      const child = completeVisualChild(kinds, cropped);
      const observer = observers();
      const result = await observe(child, observer);
      expect(result.source_identities).toEqual(
        child.prepared.bindings.entries.map((row) => ({
          asset_id: row.asset_id,
          role: row.role,
          kind: row.kind,
          receipt_handle: row.kind === "video" ? VIDEO_HANDLE : IMAGE_HANDLE,
          source_fingerprint: row.source_identity.source_fingerprint,
        })),
      );
      expect(result.media_binding_fingerprint).toBe(
        visualSequenceMediaBindingFingerprint(child.prepared.bindings),
      );
      const images = child.rows.filter((row) => row.kind === "image");
      const videos = child.rows.filter((row) => row.kind === "video");
      expect(observer.image.mock.calls.map((call) => call[0])).toEqual(
        images.map((row) => ({
          schema: INPUT_GEOMETRY_REQUEST_SCHEMA,
          locator: row.locator,
        })),
      );
      expect(observer.video.mock.calls.map((call) => call[0])).toEqual(
        videos.map((row) => ({
          schema: INPUT_VIDEO_IDENTITY_REQUEST_SCHEMA,
          kind: "video",
          locator: row.locator,
        })),
      );
      expect(Object.isFrozen(result)).toBe(true);
      expect(Object.isFrozen(result.source_identities)).toBe(true);
      // The observation is a content-free wire: it never carries a locator or a crop.
      expect(JSON.stringify(result)).not.toMatch(/synthetic\/|crop|locator/);
    },
  );

  it("requests the receipts in the retained row order", async () => {
    const child = completeVisualChild(["image", "video"]);
    const order: string[] = [];
    await observe(child, observers(undefined, undefined, order));
    expect(order).toEqual(["image", "video"]);
  });

  it("refuses a frame observation of a visual retained set before any receipt", async () => {
    const child = completeVisualChild(["image", "video"]);
    const image = vi.fn();
    expect(
      await refusal(
        observePreparedSequenceMedia(
          child.result.workflow,
          child.compiled,
          child.result.mediaNodeIds,
          child.inputs,
          child.prepared,
          image,
        ),
      ),
    ).toBe("sequence_media_changed");
    expect(image).not.toHaveBeenCalled();
  });
});

describe("visual Ref2VA child: refusals before any receipt is requested", () => {
  type Defect = {
    name: string;
    kinds: readonly ("image" | "video")[];
    cropped?: boolean;
    apply: (child: CompletedVisualChild) => {
      graph?: unknown;
      compiled?: AppModeCompiledPrompt;
      ids?: CompletedVisualChild["result"]["mediaNodeIds"];
      prepared?: CompletedVisualChild["prepared"];
      anchorNodeId?: number;
    };
  };
  const cloneGraph = (child: CompletedVisualChild) =>
    structuredClone(child.result.workflow) as Mutable;
  const cloneCompiled = (child: CompletedVisualChild) =>
    structuredClone(child.compiled) as AppModeCompiledPrompt & {
      output: Mutable;
    };
  const compiledOf = (
    compiled: AppModeCompiledPrompt & { output: Mutable },
    type: string,
  ) =>
    Object.entries(compiled.output).filter(
      ([, node]) => node.class_type === type,
    );
  const DEFECTS: readonly Defect[] = [
    {
      name: "a compiled image locator that drifted from the visible loader",
      kinds: ["image"],
      apply: (child) => {
        const compiled = cloneCompiled(child);
        compiledOf(compiled, "LoadImage")[0]![1].inputs.image =
          "synthetic/other.png";
        return { compiled };
      },
    },
    {
      name: "a visible image locator that drifted from the compiled loader",
      kinds: ["image"],
      apply: (child) => {
        const graph = cloneGraph(child);
        graph.nodes.find(
          (node: Mutable) => node.type === "LoadImage",
        ).widgets_values[0] = "synthetic/other.png";
        return { graph };
      },
    },
    {
      name: "a compiled video locator that drifted from the visible loader",
      kinds: ["video"],
      apply: (child) => {
        const compiled = cloneCompiled(child);
        compiledOf(compiled, "LoadVideo")[0]![1].inputs.file =
          "synthetic/other.native";
        return { compiled };
      },
    },
    {
      name: "a crop region that drifted from the retained one",
      kinds: ["image"],
      cropped: true,
      apply: (child) => {
        const compiled = cloneCompiled(child);
        compiledOf(compiled, "ImageCropV2")[0]![1].inputs.crop_region.x += 1;
        const graph = cloneGraph(child);
        graph.nodes.find(
          (node: Mutable) => node.type === "ImageCropV2",
        ).widgets_values[0].x += 1;
        return { compiled, graph };
      },
    },
    {
      name: "a crop that the retained set does not carry",
      kinds: ["image"],
      cropped: true,
      apply: (child) => ({
        prepared: completeVisualChild(["image"], false).prepared,
        ids: child.result.mediaNodeIds,
      }),
    },
    {
      name: "a retained locator that differs from the visible loader",
      kinds: ["image", "video"],
      apply: (child) => ({
        prepared: {
          ...child.prepared,
          bindings: decodeVisualSequenceMediaBindingSet({
            schema: SEQUENCE_VISUAL_BINDING_SET_SCHEMA,
            entries: child.rows.map((row, index) =>
              index === 0 ? { ...row, locator: "synthetic/other.png" } : row,
            ),
          }),
        },
      }),
    },
    {
      name: "an owned loader id that is not the declared one",
      kinds: ["image", "video"],
      apply: (child) => ({
        ids: {
          ...child.result.mediaNodeIds,
          referenceVideos: [
            ...(child.result.mediaNodeIds.referenceVideos ?? []),
          ].map((id) => id + 500),
        },
      }),
    },
    {
      name: "a connected reference soundtrack",
      kinds: ["video"],
      apply: (child) => {
        const graph = cloneGraph(child);
        const components = graph.nodes.find(
          (node: Mutable) => node.type === "GetVideoComponents",
        );
        const sink = graph.nodes.find(
          (node: Mutable) =>
            node.type === "MiniMaxH3ReferenceToVideo" ||
            node.type === "PreviewAny",
        );
        const link = graph.links.length + 1000;
        graph.links.push([link, components.id, 1, sink.id, 0, "AUDIO"]);
        sink.inputs.push({
          name: "ref_audios.ref_audio_0",
          type: "AUDIO",
          link,
        });
        const compiled = cloneCompiled(child);
        compiledOf(compiled, "MiniMaxH3ReferenceToVideo")[0]![1].inputs[
          "ref_audios.ref_audio_0"
        ] = [String(components.id), 1];
        return { graph, compiled };
      },
    },
    {
      name: "a second reference anchor",
      kinds: ["image"],
      apply: (child) => {
        const compiled = cloneCompiled(child);
        compiled.output["9999"] = structuredClone(
          compiledOf(compiled, "MiniMaxH3ReferenceToVideo")[0]![1],
        );
        return { compiled };
      },
    },
    {
      name: "an anchor id unrelated to the compiled anchor",
      kinds: ["image"],
      apply: (child) => ({ anchorNodeId: child.result.anchorNodeId + 4000 }),
    },
  ];

  it.each(DEFECTS.map((row) => [row.name, row] as const))(
    "refuses %s",
    async (_name, defect) => {
      const child = completeVisualChild(defect.kinds, defect.cropped ?? false);
      const observer = observers();
      const code = await refusal(observe(child, observer, defect.apply(child)));
      expect(code).toBe("sequence_media_changed");
      expect(observer.image).not.toHaveBeenCalled();
      expect(observer.video).not.toHaveBeenCalled();
    },
  );
});

describe("visual Ref2VA child: renewed receipts and a moving graph", () => {
  it.each([
    ["image", ["image"], "image"],
    ["video", ["video"], "video"],
    ["image+video", ["image", "video"], "video"],
  ] as const)(
    "refuses a changed %s source fingerprint",
    async (_name, kinds, drifted) => {
      const child = completeVisualChild(kinds);
      const observer = observers(
        drifted === "image"
          ? async () => ({
              schema: INPUT_GEOMETRY_RECEIPT_SCHEMA,
              receipt_handle: IMAGE_HANDLE,
              source_fingerprint: fp("9"),
            })
          : undefined,
        drifted === "video"
          ? async () => ({
              schema: INPUT_VIDEO_IDENTITY_RECEIPT_SCHEMA,
              kind: "video" as const,
              receipt_handle: VIDEO_HANDLE,
              source_fingerprint: fp("9"),
            })
          : undefined,
      );
      expect(await refusal(observe(child, observer))).toBe(
        "sequence_media_changed",
      );
    },
  );

  it.each([
    ["input_changed", "sequence_media_changed"],
    ["seam_unavailable", "sequence_media_unavailable"],
    ["payload_rejected", "sequence_media_unavailable"],
  ] as const)(
    "maps the observer failure %s to %s",
    async (category, expected) => {
      const child = completeVisualChild(["image", "video"]);
      const failing = async (): Promise<never> => {
        throw new InputGeometryClientError(category);
      };
      expect(
        await refusal(observe(child, observers(undefined, failing as never))),
      ).toBe(expected);
    },
  );

  it("refuses a visible graph that moves while the receipts are observed", async () => {
    const child = completeVisualChild(["image", "video"]);
    const moved = structuredClone(child.result.workflow) as Mutable;
    moved.nodes.find(
      (node: Mutable) => node.type === "LoadVideo",
    ).widgets_values[0] = "synthetic/other.native";
    const observer = observers();
    // The graph handed in is the pre-observation read; the callback is the later one.
    expect(
      await refusal(observe(child, observer, { readGraph: () => moved })),
    ).toBe("sequence_media_changed");
    expect(observer.video).toHaveBeenCalledTimes(1);
  });

  it("requires the visible anchor fence before any receipt", async () => {
    const child = completeVisualChild(["image"]);
    const observer = observers();
    const graph = structuredClone(child.result.workflow) as Mutable;
    graph.nodes = graph.nodes.filter(
      (node: Mutable) => node.type !== "MiniMaxH3ReferenceToVideo",
    );
    expect(await refusal(observe(child, observer, { graph }))).toBe(
      "sequence_media_changed",
    );
    expect(observer.image).not.toHaveBeenCalled();
  });
});

describe("visual blueprint with a subgraph-instance anchor", () => {
  // The shipped templates may carry the native anchor inside a subgraph: the visible root then
  // holds an instance under its own id while the compiled prompt names the inner node `id:inner`.
  function aliased(child: CompletedVisualChild) {
    const graph = structuredClone(child.result.workflow) as Mutable;
    const compiled = structuredClone(child.compiled) as Mutable;
    const id = child.result.anchorNodeId;
    graph.nodes.find((node: Mutable) => node.id === id).type =
      "00000000-0000-4000-8000-0000000000aa";
    const inner = `${id}:5`;
    const rename = (value: unknown): unknown => {
      if (
        Array.isArray(value) &&
        value.length === 2 &&
        String(value[0]) === String(id) &&
        typeof value[1] === "number"
      )
        return [inner, value[1]];
      if (Array.isArray(value)) return value.map(rename);
      if (value !== null && typeof value === "object")
        return Object.fromEntries(
          Object.entries(value).map(([key, row]) => [
            key === String(id) ? inner : key,
            rename(row),
          ]),
        );
      return value;
    };
    const registry = registryId(child);
    return {
      graph,
      compiled: {
        ...compiled,
        output: rename(compiled.output),
      } as AppModeCompiledPrompt & { output: Mutable },
      inner,
      visibleId: String(id),
      registry,
    };
  }
  const assets = (child: CompletedVisualChild) =>
    child.prepared.bindings.entries;
  const registryId = (child: CompletedVisualChild) =>
    Object.entries(child.compiled.output).find(
      ([, node]) =>
        (node as Mutable).class_type === H3_NODE_TYPES.referenceRegistry,
    )![0];

  it.each(CASES.map((row) => [label(row), row] as const))(
    "reads the same sources through the instance for %s",
    (_name, { kinds, cropped }) => {
      const child = completeVisualChild(kinds, cropped);
      const flat = visualSequenceMediaBlueprint(
        child.result.workflow,
        child.compiled,
        registryId(child),
        String(child.result.anchorNodeId),
        assets(child),
      );
      const alias = aliased(child);
      const sources = visualSequenceMediaBlueprint(
        alias.graph,
        alias.compiled,
        alias.registry,
        alias.inner,
        assets(child),
        alias.visibleId,
      );
      expect(sources).toEqual(flat);
    },
  );

  it("still refuses the aliased anchor without its visible id", () => {
    const child = completeVisualChild(["image"]);
    const alias = aliased(child);
    expect(() =>
      visualSequenceMediaBlueprint(
        alias.graph,
        alias.compiled,
        alias.registry,
        alias.inner,
        assets(child),
      ),
    ).toThrow(/sequence_media/);
  });

  it("refuses an instance that does not exist in the visible root", () => {
    const child = completeVisualChild(["image"]);
    const alias = aliased(child);
    expect(() =>
      visualSequenceMediaBlueprint(
        alias.graph,
        alias.compiled,
        alias.registry,
        alias.inner,
        assets(child),
        "424242",
      ),
    ).toThrow(/sequence_media/);
  });

  it("refuses an instance whose promoted input lost its link", () => {
    const child = completeVisualChild(["image"]);
    const alias = aliased(child);
    const instance = alias.graph.nodes.find(
      (node: Mutable) => String(node.id) === alias.visibleId,
    );
    instance.inputs.find((port: Mutable) =>
      String(port.name).startsWith("ref_images."),
    ).link = null;
    expect(() =>
      visualSequenceMediaBlueprint(
        alias.graph,
        alias.compiled,
        alias.registry,
        alias.inner,
        assets(child),
        alias.visibleId,
      ),
    ).toThrow(/sequence_media/);
  });

  it("refuses a compiled inner node of another class", () => {
    const child = completeVisualChild(["image"]);
    const alias = aliased(child);
    alias.compiled.output[alias.inner].class_type = "SomethingElse";
    expect(() =>
      visualSequenceMediaBlueprint(
        alias.graph,
        alias.compiled,
        alias.registry,
        alias.inner,
        assets(child),
        alias.visibleId,
      ),
    ).toThrow(/sequence_media/);
  });
});
