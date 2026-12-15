import { describe, expect, it, vi } from "vitest";

import * as identity from "../src/host/inputGeometry";

const request = Object.freeze({
  schema: "h3.context.input_geometry.request.v3" as const,
  kind: "video" as const,
  locator: "synthetic/private-video.native",
});
const receipt = Object.freeze({
  schema: "h3.context.input_geometry.receipt.v3" as const,
  kind: "video" as const,
  receipt_handle: "ig_" + "v".repeat(40),
  source_fingerprint: "sha256:" + "a".repeat(64),
});
const privateMarker = "synthetic-video-client-private-canary";

function response(
  value: unknown,
  options: Readonly<{ ok?: boolean; status?: number }> = {},
) {
  return {
    ok: options.ok ?? true,
    status: options.status ?? 200,
    text: vi.fn().mockResolvedValue(JSON.stringify(value)),
  };
}

describe("closed video identity client", () => {
  it("posts the exact V3 request to the existing same-origin identity route", async () => {
    const fetchApi = vi.fn().mockResolvedValue(response(receipt));
    const signal = new AbortController().signal;

    const observed = await identity
      .createInputVideoIdentityClient({ fetchApi })
      .observe(request, signal);

    expect(observed).toEqual(receipt);
    expect(Object.isFrozen(observed)).toBe(true);
    expect(fetchApi).toHaveBeenCalledOnce();
    const [route, init] = fetchApi.mock.calls[0]!;
    expect(route).toBe(identity.INPUT_GEOMETRY_ROUTE);
    expect(init).toMatchObject({
      method: "POST",
      credentials: "same-origin",
      headers: {
        accept: "application/json",
        "content-type": "application/json",
      },
      signal,
    });
    expect(JSON.parse(String(init.body))).toEqual(request);
    expect(Object.keys(observed).sort()).toEqual([
      "kind",
      "receipt_handle",
      "schema",
      "source_fingerprint",
    ]);
  });

  it.each([
    { ...request, schema: identity.INPUT_GEOMETRY_REQUEST_SCHEMA },
    { ...request, kind: "image" },
    { schema: request.schema, locator: request.locator },
    { ...request, duration: 3 },
    { ...request, width: 120 },
    { ...request, source_fingerprint: receipt.source_fingerprint },
    { ...request, locator: "../private-video.native" },
    { ...request, locator: "C:/private-video.native" },
    { ...request, locator: "folder/private-video.native:stream" },
    { ...request, locator: "folder/private-video.native." },
    { ...request, locator: "CON.native" },
  ])(
    "refuses malformed or browser-asserted identity before fetch %#",
    async (wire) => {
      const fetchApi = vi.fn();
      const client = identity.createInputVideoIdentityClient({ fetchApi });

      await expect(
        client.observe(wire as unknown as identity.InputVideoIdentityRequest),
      ).rejects.toMatchObject({
        name: "InputGeometryClientError",
        category: "invalid_request",
        message: "invalid_request",
      });
      expect(fetchApi).not.toHaveBeenCalled();
    },
  );

  it("uses the same 512-codepoint Unicode locator boundary as the backend", async () => {
    const fetchApi = vi.fn().mockResolvedValue(response(receipt));
    const client = identity.createInputVideoIdentityClient({ fetchApi });

    await expect(
      client.observe({ ...request, locator: "\u{1f31f}".repeat(512) }),
    ).resolves.toEqual(receipt);
    await expect(
      client.observe({ ...request, locator: "\u{1f31f}".repeat(513) }),
    ).rejects.toMatchObject({ category: "invalid_request" });
    expect(fetchApi).toHaveBeenCalledOnce();
  });

  it.each([
    { ...receipt, schema: identity.INPUT_GEOMETRY_RECEIPT_SCHEMA },
    { ...receipt, kind: "image" },
    {
      schema: receipt.schema,
      receipt_handle: receipt.receipt_handle,
      source_fingerprint: receipt.source_fingerprint,
    },
    { ...receipt, locator: privateMarker },
    { ...receipt, width: 120 },
    { ...receipt, duration: 3 },
    { ...receipt, receipt_handle: "ig_short" },
    { ...receipt, source_fingerprint: privateMarker },
    { ...receipt, source_fingerprint: null },
  ])(
    "rejects cross-kind, extra-fact and malformed receipts %#",
    async (wire) => {
      const fetchApi = vi.fn().mockResolvedValue(response(wire));
      const client = identity.createInputVideoIdentityClient({
        fetchApi,
      });

      const error = await client
        .observe(request)
        .catch((value: unknown) => value);

      expect(error).toMatchObject({
        name: "InputGeometryClientError",
        category: "payload_rejected",
        status: 200,
        message: "payload_rejected",
      });
      expect(String(error)).not.toContain(privateMarker);
      expect(JSON.stringify(error)).not.toContain(privateMarker);
      expect(String(error)).not.toContain(request.locator);
      expect(fetchApi).toHaveBeenCalledOnce();
    },
  );

  it.each([
    ["media_type_rejected", 415],
    ["input_too_large", 413],
    ["input_unsafe", 422],
    ["input_unavailable", 404],
    ["input_changed", 409],
    ["geometry_capacity", 429],
  ] as const)(
    "preserves only the existing safe %s category",
    async (category, status) => {
      const client = identity.createInputVideoIdentityClient({
        fetchApi: vi
          .fn()
          .mockResolvedValue(
            response(
              { schema: identity.INPUT_GEOMETRY_ERROR_SCHEMA, category },
              { ok: false, status },
            ),
          ),
      });

      await expect(client.observe(request)).rejects.toEqual(
        new identity.InputGeometryClientError(category, status),
      );
    },
  );

  it("discards unknown backend categories and raw rejection bodies", async () => {
    const fetchApi = vi.fn().mockResolvedValue(
      response(
        {
          schema: identity.INPUT_GEOMETRY_ERROR_SCHEMA,
          category: privateMarker,
          locator: request.locator,
        },
        { ok: false, status: 422 },
      ),
    );
    const client = identity.createInputVideoIdentityClient({ fetchApi });

    const error = await client
      .observe(request)
      .catch((value: unknown) => value);

    expect(error).toEqual(
      new identity.InputGeometryClientError("route_rejected", 422),
    );
    expect(String(error)).not.toContain(privateMarker);
    expect(JSON.stringify(error)).not.toContain(request.locator);
  });

  it.each(["malformed", "oversized", "read-failure"])(
    "keeps %s response failures bounded and content-free",
    async (failure) => {
      const text = vi.fn();
      if (failure === "malformed") text.mockResolvedValue(privateMarker);
      else if (failure === "oversized")
        text.mockResolvedValue(" ".repeat(4097));
      else text.mockRejectedValue(new Error(privateMarker));
      const client = identity.createInputVideoIdentityClient({
        fetchApi: vi.fn().mockResolvedValue({ ok: true, status: 200, text }),
      });

      const error = await client
        .observe(request)
        .catch((value: unknown) => value);

      expect(error).toEqual(
        new identity.InputGeometryClientError("payload_rejected", 200),
      );
      expect(String(error)).not.toContain(privateMarker);
    },
  );

  it("preserves caller cancellation and scrubs ordinary network failures", async () => {
    const controller = new AbortController();
    const aborted = new Error("synthetic cancellation");
    controller.abort();
    const cancelled = identity.createInputVideoIdentityClient({
      fetchApi: vi.fn().mockRejectedValue(aborted),
    });
    await expect(cancelled.observe(request, controller.signal)).rejects.toBe(
      aborted,
    );

    const unavailable = identity.createInputVideoIdentityClient({
      fetchApi: vi.fn().mockRejectedValue(new Error(privateMarker)),
    });
    await expect(unavailable.observe(request)).rejects.toEqual(
      new identity.InputGeometryClientError("seam_unavailable"),
    );
  });

  it("keeps the old image V2 client closed to a video receipt", async () => {
    const client = identity.createInputGeometryClient({
      fetchApi: vi.fn().mockResolvedValue(response(receipt)),
    });

    await expect(
      client.observe({
        schema: identity.INPUT_GEOMETRY_REQUEST_SCHEMA,
        locator: "synthetic/image.png",
      }),
    ).rejects.toMatchObject({ category: "payload_rejected" });
  });
});
