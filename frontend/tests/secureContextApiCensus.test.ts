import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const SOURCE = join(dirname(fileURLToPath(import.meta.url)), "..", "src");

/**
 * Web Crypto members that exist only in secure contexts, each with the one module that may name
 * it. ComfyUI opened over plain HTTP at a LAN address is a supported page without them, and every
 * browser test runs on loopback, which has them: only this census sees a new direct use.
 */
const GUARDED = [
  {
    name: "randomUUID",
    pattern: /\brandomUUID\b/u,
    owner: "host/secureRandomId.ts",
  },
  {
    name: "subtle",
    pattern: /\.subtle\b/u,
    owner: "host/authoringMediaLeaseTransport.ts",
  },
];

const sources = readdirSync(SOURCE, { recursive: true, encoding: "utf8" })
  .filter((path) => /\.tsx?$/u.test(path))
  .map((path) => ({
    path: relative(SOURCE, join(SOURCE, path)).replaceAll("\\", "/"),
    text: readFileSync(join(SOURCE, path), "utf8"),
  }));

describe("secure-context-only APIs", () => {
  it.each(GUARDED)("$name is named only by $owner", ({ pattern, owner }) => {
    const named = sources.filter((file) => pattern.test(file.text));
    expect(named.map((file) => file.path)).toEqual([owner]);
  });
});
