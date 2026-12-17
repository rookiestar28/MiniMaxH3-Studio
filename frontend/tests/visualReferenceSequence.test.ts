import { stdout } from "node:process";
import { describe, expect, it } from "vitest";

import {
  canonicalStringFingerprint,
  sha256Text,
} from "../src/contracts/canonicalFingerprint";
import {
  MANAGED_SEQUENCE_RESULT_SCHEMA,
  MANAGED_SEQUENCE_RESULT_V2_SCHEMA,
  ManagedSequenceClientError,
  decodeManagedSequenceMutationResult,
} from "../src/host/managedSequenceClient";
import {
  MANAGED_PREPARED_CONTEXT_V2_SCHEMA,
  decodeProductionManagedPreparedContext,
} from "../src/host/productionManagedChildResolver";
import {
  LOWERING_V2_SCHEMA,
  VISUAL_BINDING_SET_SCHEMA,
  VISUAL_SETS,
  fp,
  sequenceResultWire,
  visualEntry,
  visualLowering,
  visualPreparedContextWire,
  visualReference,
  type VisualKind,
} from "./support/visualReferenceFixtures";

type Wire = Record<string, unknown>;
const setName = (kinds: readonly VisualKind[]) => kinds.join("+");
const refusal = (run: () => unknown): unknown => {
  try {
    run();
  } catch (error) {
    return error;
  }
  return undefined;
};
const size = (value: unknown) =>
  new TextEncoder().encode(JSON.stringify(value)).byteLength;

describe("visual Ref2VA prepared context V2", () => {
  it.each(VISUAL_SETS.map((kinds) => [setName(kinds), kinds] as const))(
    "decodes the whole ordered %s set with its full-reference profile",
    (_name, kinds) => {
      const decoded = decodeProductionManagedPreparedContext(
        visualPreparedContextWire(kinds),
      );
      expect(decoded.schema).toBe(MANAGED_PREPARED_CONTEXT_V2_SCHEMA);
      expect(decoded).toMatchObject({
        task_mode: "ref2va",
        sequence_task_mode: "ref2va",
        geometry_donor_asset_id: null,
        profile: { name: "h3_full_reference", version: "1.0" },
      });
      expect(decoded.ordered_references.map((row) => row.asset_id)).toEqual(
        kinds.map((kind) => `${kind}_1`),
      );
      const bindings = (
        decoded as unknown as {
          media_bindings: {
            schema: string;
            entries: { asset_id: string; kind: string }[];
          };
        }
      ).media_bindings;
      expect(bindings.schema).toBe(VISUAL_BINDING_SET_SCHEMA);
      expect(bindings.entries.map((row) => [row.asset_id, row.kind])).toEqual(
        kinds.map((kind) => [`${kind}_1`, kind]),
      );
      // The wire recipe is snake_case; the decoded recipe uses the App Mode contract's spelling.
      expect(decoded.canonical_lowering).toEqual({
        schema: LOWERING_V2_SCHEMA,
        taskMode: "ref2va",
        bindingRoles: kinds.map(() => "reference"),
        bindingAssets: kinds.map((kind) => ({
          assetId: `${kind}_1`,
          role: "reference",
          kind,
        })),
        baseReportFingerprint: fp("7"),
        baseReportRevision: 0,
        overrideRevision: 1,
        reason: "Materialize approved Production segment prompt",
      });
      expect(Object.isFrozen(decoded)).toBe(true);
    },
  );

  const other = (kinds: readonly VisualKind[]): VisualKind[] =>
    kinds.length === 1 ? [kinds[0] === "image" ? "video" : "image"] : ["image"];
  const mutations: [
    string,
    (wire: Wire, kinds: readonly VisualKind[]) => Wire | null,
  ][] = [
    ["an extra field", (wire) => ({ ...wire, foreign: true })],
    [
      "a frame binding set",
      (wire, kinds) => ({
        ...wire,
        media_bindings: {
          schema: "h3.context.sequence_media_binding_set.v1",
          entries: kinds.map(visualEntry),
        },
      }),
    ],
    ["no binding set", (wire) => ({ ...wire, media_bindings: null })],
    [
      "a frame sequence mode",
      (wire) => ({ ...wire, sequence_task_mode: "fl2va" }),
    ],
    [
      "an i2va sequence mode",
      (wire) => ({ ...wire, sequence_task_mode: "i2va" }),
    ],
    [
      "an unknown sequence mode",
      (wire) => ({ ...wire, sequence_task_mode: "ref3va" }),
    ],
    [
      "the base profile",
      (wire) => {
        const profile = { name: "h3_base", version: "1.0" };
        return {
          ...wire,
          profile,
          profile_fingerprint: sha256Text(JSON.stringify(profile)),
        };
      },
    ],
    [
      "a geometry donor",
      (wire) => ({ ...wire, geometry_donor_asset_id: "image_1" }),
    ],
    ["no recipe", (wire) => ({ ...wire, canonical_lowering: null })],
    [
      "a version 1 recipe",
      (wire) => ({
        ...wire,
        canonical_lowering: {
          schema: "h3.context.production_canonical_lowering.v1",
          base_report_fingerprint: fp("7"),
          base_report_revision: 0,
          override_revision: 1,
          reason: "Materialize approved Production segment prompt",
        },
      }),
    ],
    [
      "a frame recipe",
      (wire) => {
        const recipe = visualLowering([], {
          task_mode: "fl2va",
          binding_roles: ["first_frame", "last_frame"],
        }) as Wire;
        delete recipe.binding_assets;
        return { ...wire, canonical_lowering: recipe };
      },
    ],
    [
      "a recipe without rows",
      (wire, kinds) => {
        const recipe = visualLowering(kinds) as Wire;
        delete recipe.binding_assets;
        return { ...wire, canonical_lowering: recipe };
      },
    ],
    [
      "a recipe naming another set",
      (wire, kinds) => ({
        ...wire,
        canonical_lowering: visualLowering(other(kinds)),
      }),
    ],
    [
      "a recipe with an extra row",
      (wire, kinds) => ({
        ...wire,
        canonical_lowering: visualLowering(kinds, {
          binding_roles: [...kinds, "image"].map(() => "reference"),
          binding_assets: [
            ...kinds.map((kind) => ({
              asset_id: `${kind}_1`,
              role: "reference",
              kind,
            })),
            { asset_id: "image_1", role: "reference", kind: "image" },
          ],
        }),
      }),
    ],
    [
      "a recipe with another role",
      (wire, kinds) => ({
        ...wire,
        canonical_lowering: visualLowering(kinds, {
          binding_roles: kinds.map(() => "subject_reference"),
        }),
      }),
    ],
    [
      "a recipe with a swapped kind",
      (wire, kinds) => ({
        ...wire,
        canonical_lowering: visualLowering(kinds, {
          binding_assets: kinds.map((kind) => ({
            asset_id: `${kind}_1`,
            role: "reference",
            kind: kind === "image" ? "video" : "image",
          })),
        }),
      }),
    ],
    [
      "a reference with another role",
      (wire, kinds) => ({
        ...wire,
        ordered_references: kinds.map((kind, index) =>
          visualReference(
            kind,
            index + 1,
            index === 0 ? "subject_reference" : "reference",
          ),
        ),
      }),
    ],
    [
      "a second image",
      (wire, kinds) => ({
        ...wire,
        ordered_references: [
          ...kinds.map((kind, index) => visualReference(kind, index + 1)),
          {
            ...visualReference("image", kinds.length + 1),
            asset_id: "image_2",
          },
        ],
      }),
    ],
    [
      "an audio reference",
      (wire, kinds) => ({
        ...wire,
        ordered_references: [
          ...kinds.map((kind, index) => visualReference(kind, index + 1)),
          {
            asset_id: "audio_1",
            kind: "audio",
            role: "audio_source",
            connection_order: kinds.length + 1,
            metadata: null,
            paired_video_id: null,
          },
        ],
      }),
    ],
    [
      "a video before the image",
      (wire, kinds) =>
        kinds.length === 2
          ? {
              ...wire,
              ordered_references: [
                visualReference("video", 1),
                visualReference("image", 2),
              ],
            }
          : null,
    ],
    [
      "a short binding set",
      (wire, kinds) =>
        kinds.length === 2
          ? {
              ...wire,
              media_bindings: {
                schema: VISUAL_BINDING_SET_SCHEMA,
                entries: [visualEntry(kinds[0]!)],
              },
            }
          : null,
    ],
    [
      "a reordered binding set",
      (wire, kinds) =>
        kinds.length === 2
          ? {
              ...wire,
              media_bindings: {
                schema: VISUAL_BINDING_SET_SCHEMA,
                entries: [...kinds].reverse().map(visualEntry),
              },
            }
          : null,
    ],
    [
      "a binding entry with another role",
      (wire, kinds) => ({
        ...wire,
        media_bindings: {
          schema: VISUAL_BINDING_SET_SCHEMA,
          entries: kinds.map((kind, index) => ({
            ...visualEntry(kind),
            role: index === 0 ? "subject_reference" : "reference",
          })),
        },
      }),
    ],
    [
      "a binding entry of another set",
      (wire, kinds) => ({
        ...wire,
        media_bindings: {
          schema: VISUAL_BINDING_SET_SCHEMA,
          entries: other(kinds).map(visualEntry),
        },
      }),
    ],
    [
      "a foreign binding asset",
      (wire, kinds) => ({
        ...wire,
        media_bindings: {
          schema: VISUAL_BINDING_SET_SCHEMA,
          entries: kinds.map((kind, index) => ({
            ...visualEntry(kind),
            asset_id: index === 0 ? "image_2" : `${kind}_1`,
          })),
        },
      }),
    ],
  ];

  it.each(VISUAL_SETS.map((kinds) => [setName(kinds), kinds] as const))(
    "refuses every altered %s context with the closed invalid-response error",
    (_name, kinds) => {
      let checked = 0;
      for (const [name, mutate] of mutations) {
        const wire = mutate(visualPreparedContextWire(kinds), kinds);
        if (wire === null) continue;
        checked += 1;
        const error = refusal(() =>
          decodeProductionManagedPreparedContext(wire),
        );
        expect(error, name).toBeInstanceOf(ManagedSequenceClientError);
        expect(error, name).toMatchObject({
          code: "invalid_response",
          status: 500,
        });
      }
      expect(checked).toBeGreaterThanOrEqual(mutations.length - 4);
    },
  );

  const frameContext = (bindings: unknown): Wire => {
    const profile = { name: "h3_base", version: "1.0" };
    const roles = ["first_frame", "last_frame"];
    return {
      ...visualPreparedContextWire(["image"]),
      task_mode: "fl2va",
      sequence_task_mode: "fl2va",
      // A frame sequence takes its size from its first frame.
      geometry_donor_asset_id: "first_frame_1",
      profile,
      profile_fingerprint: sha256Text(JSON.stringify(profile)),
      ordered_references: roles.map((role, index) => ({
        ...visualReference("image", index + 1, role),
        asset_id: `${role}_1`,
      })),
      canonical_lowering: null,
      media_bindings: bindings,
    };
  };
  const frameBindings = () => ({
    schema: "h3.context.sequence_media_binding_set.v1",
    entries: ["first_frame", "last_frame"].map((role) => ({
      ...visualEntry("image"),
      asset_id: `${role}_1`,
      role,
    })),
  });

  it("keeps a frame context on the frame binding set and never admits the visual one", () => {
    expect(
      decodeProductionManagedPreparedContext(frameContext(frameBindings())),
    ).toMatchObject({ task_mode: "fl2va", sequence_task_mode: "fl2va" });
    const visualSet = {
      schema: VISUAL_BINDING_SET_SCHEMA,
      entries: ["first_frame", "last_frame"].map((role) => ({
        ...visualEntry("image"),
        asset_id: `${role}_1`,
        role,
      })),
    };
    expect(
      refusal(() =>
        decodeProductionManagedPreparedContext(frameContext(visualSet)),
      ),
    ).toMatchObject({ code: "invalid_response", status: 500 });
  });

  it("stays inside the unchanged private prepared response cap at its largest", () => {
    const prompt = "🌟".repeat(4096);
    const long = (name: string) => name.padEnd(128, "n");
    const kinds: VisualKind[] = ["image", "video"];
    const crop = long("crop");
    const image = {
      ...visualEntry("image"),
      loader_node_id: long("imageLoader"),
      locator: "🌟".repeat(512),
      source_identity: {
        schema: "h3.context.input_geometry.receipt.v2",
        receipt_handle: "ig_" + "r".repeat(96),
        source_fingerprint: fp("a"),
      },
      registry_endpoint: {
        node_id: long("registry"),
        input_name: "images.image0",
        source_node_id: crop,
        source_slot: 0,
      },
      transform: {
        node_id: crop,
        class_type: "ImageCropV2",
        region: { x: 16352, y: 16352, width: 32, height: 32 },
      },
    };
    const video = {
      ...visualEntry("video"),
      loader_node_id: long("videoLoader"),
      locator: "🌟".repeat(512),
      source_identity: {
        schema: "h3.context.input_geometry.receipt.v3",
        kind: "video",
        receipt_handle: "ig_" + "v".repeat(96),
        source_fingerprint: fp("b"),
      },
      video_components: {
        node_id: long("components"),
        class_type: "GetVideoComponents",
        source_node_id: long("videoLoader"),
        source_slot: 0,
      },
      registry_endpoint: {
        node_id: long("registryVideo"),
        input_name: "videos.video0",
        source_node_id: long("videoLoader"),
        source_slot: 0,
      },
    };
    const wire = visualPreparedContextWire(kinds, {
      parent_sequence_id: "p".repeat(128),
      segment_id: "s".repeat(128),
      context_report_id: "r".repeat(128),
      context_workspace_handle: "ws_" + "w".repeat(96),
      canonical_prompt: prompt,
      canonical_prompt_fingerprint: canonicalStringFingerprint(prompt),
      media_bindings: {
        schema: VISUAL_BINDING_SET_SCHEMA,
        entries: [image, video],
      },
    });
    expect(decodeProductionManagedPreparedContext(wire).canonical_prompt).toBe(
      prompt,
    );
    expect([image, video].every((row) => size(row) <= 4096)).toBe(true);
    expect(size(wire)).toBeLessThanOrEqual(32768);
    stdout.write(
      JSON.stringify({
        maximum_visual_entry_bytes: [image, video].map(size),
        maximum_visual_prepared_bytes: size(wire),
      }) + "\n",
    );
  });
});

describe("typed result for a visual Ref2VA parent", () => {
  it("admits ref2va in the typed v2 result and keeps every other mode", () => {
    const decoded = decodeManagedSequenceMutationResult(
      sequenceResultWire(),
      "ref2va",
    );
    expect(decoded).toMatchObject({
      schema: MANAGED_SEQUENCE_RESULT_V2_SCHEMA,
      sequenceTaskMode: "ref2va",
      failureCode: null,
      state: "authorized",
    });
    expect(
      decodeManagedSequenceMutationResult(
        sequenceResultWire({ sequence_task_mode: "fl2va" }),
        "fl2va",
      ).sequenceTaskMode,
    ).toBe("fl2va");
    expect(
      decodeManagedSequenceMutationResult(sequenceResultWire()),
    ).toMatchObject({ sequenceTaskMode: "ref2va" });
  });

  it.each(["t2va", "i2va", "l2va", "fl2va"] as const)(
    "refuses a ref2va result when %s was expected",
    (mode) => {
      expect(
        refusal(() =>
          decodeManagedSequenceMutationResult(sequenceResultWire(), mode),
        ),
      ).toMatchObject({ code: "invalid_response", status: 500 });
    },
  );

  it("refuses a result of another mode, an unknown mode and the old shape for a ref2va parent", () => {
    for (const mode of ["fl2va", "i2va", "l2va"])
      expect(
        refusal(() =>
          decodeManagedSequenceMutationResult(
            sequenceResultWire({ sequence_task_mode: mode }),
            "ref2va",
          ),
        ),
        mode,
      ).toMatchObject({ code: "invalid_response" });
    expect(
      refusal(() =>
        decodeManagedSequenceMutationResult(
          sequenceResultWire({ sequence_task_mode: "audio2va" }),
        ),
      ),
    ).toMatchObject({ code: "invalid_response" });
    const legacy = sequenceResultWire({
      schema: MANAGED_SEQUENCE_RESULT_SCHEMA,
    });
    delete legacy.sequence_task_mode;
    delete legacy.failure_code;
    expect(
      refusal(() => decodeManagedSequenceMutationResult(legacy, "ref2va")),
    ).toMatchObject({ code: "invalid_response" });
    expect(decodeManagedSequenceMutationResult(legacy, "t2va").schema).toBe(
      MANAGED_SEQUENCE_RESULT_SCHEMA,
    );
  });

  it("types a source failure of a visual parent and keeps its closed vocabulary", () => {
    for (const code of [
      "sequence_media_changed",
      "sequence_media_unavailable",
    ]) {
      const decoded = decodeManagedSequenceMutationResult(
        sequenceResultWire({ state: "paused_failure", failure_code: code }),
        "ref2va",
      );
      expect(decoded).toMatchObject({
        sequenceTaskMode: "ref2va",
        failureCode: code,
        state: "paused_failure",
        childAuthority: null,
      });
    }
    for (const wire of [
      sequenceResultWire({
        state: "active",
        failure_code: "sequence_media_changed",
      }),
      sequenceResultWire({
        state: "paused_failure",
        failure_code: "child_binding_failed",
      }),
    ])
      expect(
        refusal(() => decodeManagedSequenceMutationResult(wire, "ref2va")),
      ).toMatchObject({ code: "invalid_response", status: 500 });
  });
});
