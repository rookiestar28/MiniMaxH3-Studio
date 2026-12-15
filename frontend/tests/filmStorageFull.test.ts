import { describe, expect, it, vi } from "vitest";

import { plainReason } from "../src/components/plainReasons";
import { createManagedSequenceClient } from "../src/host/managedSequence";
import { sidebarCopy } from "../src/i18n/catalog";

const refused = (error: string) =>
  createManagedSequenceClient({
    fetchApi: vi.fn(async () => ({
      ok: false,
      status: 503,
      headers: { get: () => null },
      json: async () => ({ error }),
    })),
  }).send("start.sequence.1", "start_sequence", {
    parent_sequence_id: "managed." + "a".repeat(40),
    expected_revision: 0,
    authorization_fingerprint: `sha256:${"1".repeat(64)}`,
  });

describe("a full film store", () => {
  it("passes its own refusal code and no other store failure", async () => {
    await expect(refused("film_storage_full")).rejects.toMatchObject({
      code: "film_storage_full",
    });
    await expect(
      refused("artifact_capacity_unavailable"),
    ).rejects.toMatchObject({ code: "managed_sequence_rejected" });
  });

  it.each(["en", "zh-TW", "zh-CN"] as const)(
    "says in %s how to free the store",
    (locale) => {
      const message = sidebarCopy(locale).errorMessages.film_storage_full;
      expect(message).toContain("ComfyUI");
      expect(plainReason(locale, "sequence", "film_storage_full")).toBe(
        message,
      );
    },
  );
});
