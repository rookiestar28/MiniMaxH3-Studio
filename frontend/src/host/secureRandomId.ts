/**
 * Random UUIDs for every page origin.
 *
 * IMPORTANT: the browser offers its own UUID maker only in a secure context. A ComfyUI page opened
 * over plain HTTP at a LAN address has `getRandomValues` and not that maker, so calling it directly
 * throws there. Take ids from here, and never fall back to `Math.random`.
 */
type RandomSource = Partial<Pick<Crypto, "randomUUID" | "getRandomValues">>;

export function secureRandomUuid(
  cryptoObject: RandomSource | undefined = globalThis.crypto,
): string {
  // Called as a method on the object read at call time: the native maker needs its receiver.
  if (typeof cryptoObject?.randomUUID === "function")
    return cryptoObject.randomUUID();
  if (typeof cryptoObject?.getRandomValues !== "function")
    throw new Error("secure_random_unavailable");
  const bytes = cryptoObject.getRandomValues(new Uint8Array(16));
  // RFC 4122 section 4.4: the version nibble is 4 and the variant bits are 10.
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0"));
  return [
    hex.slice(0, 4),
    hex.slice(4, 6),
    hex.slice(6, 8),
    hex.slice(8, 10),
    hex.slice(10, 16),
  ]
    .map((group) => group.join(""))
    .join("-");
}
