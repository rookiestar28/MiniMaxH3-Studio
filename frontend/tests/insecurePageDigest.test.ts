import { createHash } from "node:crypto";

import { afterEach, describe, expect, it, vi } from "vitest";

import { sha256Bytes } from "../src/contracts/canonicalFingerprint";
import { defaultDigest } from "../src/host/authoringMediaLeaseTransport";
import { createAuthoringSession } from "../src/host/authoringSession";

const nodeDigest = (input: Uint8Array | string) =>
  `sha256:${createHash("sha256").update(input).digest("hex")}`;
const patterned = (length: number) =>
  Uint8Array.from({ length }, (_, index) => (index * 31 + 7) & 0xff);
/** A plain-HTTP page at a LAN address: random bytes, but no native digest. */
const stubInsecurePage = () =>
  vi.stubGlobal("crypto", {
    getRandomValues: crypto.getRandomValues.bind(crypto),
  });

afterEach(() => vi.unstubAllGlobals());

describe("digests on a page without a native one", () => {
  // The lengths straddle the padding boundaries of the 64-byte block.
  it.each([0, 1, 55, 56, 63, 64, 65, 1024 * 1024])(
    "hashes %i bytes as SHA-256 does",
    (length) => {
      const bytes = patterned(length);
      expect(sha256Bytes(bytes)).toBe(nodeDigest(bytes));
    },
  );

  it("verifies a leased derivative to the same string either way", async () => {
    const bytes = patterned(4_097);
    const native = await defaultDigest(bytes);
    stubInsecurePage();
    await expect(defaultDigest(bytes)).resolves.toBe(native);
    expect(native).toBe(nodeDigest(bytes));
  });

  it("fingerprints a compiled graph to the same string as before", async () => {
    stubInsecurePage();
    // Only the digest is exercised, so the session needs none of the shell it normally reads.
    const { sha256Fingerprint } = createAuthoringSession({} as never);
    await expect(sha256Fingerprint("hello")).resolves.toBe(
      "sha256:2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824",
    );
    const text = JSON.stringify({ title: "雨中的市集", nodes: [1, 2, 3] });
    await expect(sha256Fingerprint(text)).resolves.toBe(nodeDigest(text));
  });
});
