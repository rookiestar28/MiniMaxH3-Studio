import { describe, expect, it, vi } from "vitest";

import { secureRandomUuid } from "../src/host/secureRandomId";

const VERSION_FOUR =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** What a page served over plain HTTP at a LAN address has: random bytes and nothing else. */
const insecurePageCrypto = () => ({
  getRandomValues: crypto.getRandomValues.bind(crypto),
});

describe("secure random UUIDs", () => {
  it("builds distinct version 4 UUIDs from random bytes alone", () => {
    const source = insecurePageCrypto();
    const ids = Array.from({ length: 1_000 }, () => secureRandomUuid(source));
    for (const id of ids) expect(id).toMatch(VERSION_FOUR);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("sets the version and variant bits and keeps every other bit", () => {
    const filled = (value: number) =>
      secureRandomUuid({
        getRandomValues: <T extends ArrayBufferView | null>(target: T): T => {
          (target as unknown as Uint8Array).fill(value);
          return target;
        },
      });
    expect(filled(0x00)).toBe("00000000-0000-4000-8000-000000000000");
    expect(filled(0xff)).toBe("ffffffff-ffff-4fff-bfff-ffffffffffff");
  });

  it("uses the browser's own maker, as a method, when the page has it", () => {
    const own = "0f8fad5b-d9cb-469f-a165-70867728950e";
    const source = {
      randomUUID: vi.fn(function (this: unknown) {
        expect(this).toBe(source);
        return own as `${string}-${string}-${string}-${string}-${string}`;
      }),
    };
    expect(secureRandomUuid(source)).toBe(own);
    expect(source.randomUUID).toHaveBeenCalledOnce();
  });

  it("refuses when the page offers no secure random source", () => {
    expect(() => secureRandomUuid({})).toThrowError(
      "secure_random_unavailable",
    );
  });
});
