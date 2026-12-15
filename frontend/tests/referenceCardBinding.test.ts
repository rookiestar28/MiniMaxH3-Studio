// Generate's media for a film that runs on its reference card: the one adopted picture, bound as
// the film's only reference image. The canvas holds no loader for it, so nothing is read from the
// canvas; the receipt of the file itself is the proof.
import { describe, expect, it, vi } from "vitest";
import members from "../../tests/fixtures/reference_still_members_v1.json";
import {
  INPUT_GEOMETRY_REQUEST_SCHEMA,
  InputGeometryClientError,
} from "../src/host/inputGeometry";
import { captureReferenceCardBindings } from "../src/host/referenceCardBinding";
import { visualSequenceMediaBindingFingerprint } from "../src/host/sequenceMediaBindings";

const receipt = {
  schema: "h3.context.input_geometry.receipt.v2" as const,
  receipt_handle: "ig_" + "a".repeat(40),
  source_fingerprint: "sha256:" + "b".repeat(64),
};

describe("captureReferenceCardBindings", () => {
  it("binds the card's file as the one reference image", async () => {
    const observe = vi.fn(async () => receipt);
    const set = await captureReferenceCardBindings(members.card_file, observe);
    expect(observe).toHaveBeenCalledTimes(1);
    expect(observe).toHaveBeenCalledWith({
      schema: INPUT_GEOMETRY_REQUEST_SCHEMA,
      locator: members.card_file.locator,
    });
    expect(set.entries).toHaveLength(1);
    expect(set.entries[0]).toMatchObject({
      asset_id: "image_1",
      role: "reference",
      kind: "image",
      loader_class: "LoadImage",
      locator: members.card_file.locator,
      source_identity: receipt,
      registry_endpoint: {
        input_name: "images.image0",
        source_slot: 0,
      },
      transform: null,
    });
    // The loader and the Registry are two nodes of the child's own graph, never the canvas's.
    const [row] = set.entries;
    expect(row!.registry_endpoint.source_node_id).toBe(row!.loader_node_id);
    expect(row!.registry_endpoint.node_id).not.toBe(row!.loader_node_id);
  });

  it("is the same set for the same file, so a replay of Start cannot differ", async () => {
    const take = async () =>
      visualSequenceMediaBindingFingerprint(
        await captureReferenceCardBindings(members.card_file, async () => ({
          ...receipt,
          receipt_handle: "ig_" + "c".repeat(40),
        })),
      );
    expect(await take()).toBe(await take());
  });

  it.each([
    ["input_changed", "sequence_media_changed"],
    ["input_unavailable", "sequence_media_unavailable"],
  ])("maps a %s receipt to %s", async (category, expected) => {
    const observe = vi.fn(async () => {
      throw new InputGeometryClientError(category as never);
    });
    await expect(
      captureReferenceCardBindings(members.card_file, observe),
    ).rejects.toThrow(expected);
  });

  it.each(["photo.png", "../stills/x.png", "h3-context\\stills\\x.png", ""])(
    "refuses %j as the card's file before any receipt is spent",
    async (locator) => {
      const observe = vi.fn(async () => receipt);
      await expect(
        captureReferenceCardBindings(
          { ...members.card_file, locator },
          observe,
        ),
      ).rejects.toThrow("sequence_media_unavailable");
      expect(observe).not.toHaveBeenCalled();
    },
  );
});
