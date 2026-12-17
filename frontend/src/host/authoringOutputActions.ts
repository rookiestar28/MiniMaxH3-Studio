import {
  OUTPUT_CAPABILITY,
  decodeOutputCapability,
  decodeOutputCreate,
  decodeOutputError,
  decodeOutputStatus,
  outputHandle,
  outputWorkspace,
  parseOutputJson,
  type OutputBinding,
  type OutputCapability,
  type OutputCreate,
  type OutputErrorCode,
  type OutputStatus,
} from "../contracts/authoringOutputCodec";

export type OutputFetch = (
  path: string,
  init: RequestInit,
) => Promise<Response>;
export class OutputClientError extends Error {
  constructor(
    readonly code:
      | OutputErrorCode
      | "invalid_output_contract"
      | "aborted"
      | "transport_failure",
    readonly status = 0,
  ) {
    super(code);
  }
}
export function requireOutputCapability(value: unknown): OutputCapability {
  const capability = decodeOutputCapability(value);
  if (!capability.supported) throw new OutputClientError("runtime_unavailable");
  return capability;
}
export function outputMediaPath(
  handle: string,
  workspace: string,
  kind: "preview" | "download",
): string {
  if (kind !== "preview" && kind !== "download")
    throw new OutputClientError("invalid_output_contract");
  return `${OUTPUT_CAPABILITY.output_path}/${outputHandle(handle, "output")}/${kind}?workspace_handle=${outputWorkspace(workspace)}`;
}
export async function cancelOutputBody(response?: Response): Promise<void> {
  try {
    await response?.body?.cancel();
  } catch {
    /* Preserve the closed transport disposition. */
  }
}
export function outputResponseLength(
  response: Response,
  max: number,
  media: boolean,
): number {
  const header = response.headers.get("content-length");
  const type = response.headers.get("content-type");
  if (
    response.redirected ||
    header === null ||
    !/^[1-9][0-9]{0,9}(?![\s\S])/.test(header) ||
    Number(header) > max ||
    response.headers.get("cache-control") !== "private, no-store" ||
    response.headers.get("x-content-type-options") !== "nosniff" ||
    response.headers.get("referrer-policy") !== "no-referrer" ||
    [
      "location",
      "content-range",
      "content-encoding",
      "transfer-encoding",
      "etag",
      "last-modified",
    ].some((name) => response.headers.has(name)) ||
    (media
      ? type !== "video/mp4"
      : !["application/json", "application/json; charset=utf-8"].includes(
          type ?? "",
        ))
  ) {
    throw new OutputClientError("invalid_output_contract");
  }
  return Number(header);
}
export async function readOutputBytes(
  response: Response,
  length: number,
  signal: AbortSignal,
): Promise<Uint8Array<ArrayBuffer>> {
  if (!response.body) throw new OutputClientError("invalid_output_contract");
  const reader = response.body.getReader({ mode: "byob" });
  const abort = () => {
    void reader.cancel().catch(() => undefined);
  };
  signal.addEventListener("abort", abort, { once: true });
  try {
    // IMPORTANT: BYOB bounds each accepted network chunk; blob()/arrayBuffer() would
    // allocate an unbounded dishonest response before a declared-length check could run.
    const packed = new Uint8Array(length);
    let offset = 0,
      backing = new ArrayBuffer(65536);
    for (;;) {
      if (signal.aborted) throw new OutputClientError("aborted");
      const supplied = backing;
      // CRITICAL: a stream that fails while it is read is a transport failure, not a reply that
      // broke the contract. Reporting it as the contract code stopped the status poll for good.
      const result = await reader.read(new Uint8Array(supplied)).catch(() => {
        throw new OutputClientError(
          signal.aborted ? "aborted" : "transport_failure",
        );
      });
      if (signal.aborted) throw new OutputClientError("aborted");
      if (supplied.byteLength !== 0)
        throw new OutputClientError("invalid_output_contract");
      const view = result.value;
      if (view) {
        if (
          view.byteLength > 65536 ||
          view.buffer.byteLength > 65536 ||
          offset + view.byteLength > length ||
          (!result.done && view.byteLength === 0)
        )
          throw new OutputClientError("invalid_output_contract");
        packed.set(view, offset);
        offset += view.byteLength;
        backing = view.buffer as ArrayBuffer;
      } else if (!result.done)
        throw new OutputClientError("invalid_output_contract");
      if (result.done) {
        if (offset !== length)
          throw new OutputClientError("invalid_output_contract");
        break;
      }
    }
    return packed;
  } finally {
    signal.removeEventListener("abort", abort);
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}
export async function withOutputResponse<T>(
  fetchOutput: OutputFetch,
  path: string,
  init: RequestInit,
  signal: AbortSignal,
  consume: (response: Response, signal: AbortSignal) => Promise<T>,
  budgetMs?: number,
): Promise<T> {
  const controller = new AbortController();
  const abort = () => controller.abort();
  signal.addEventListener("abort", abort, { once: true });
  if (signal.aborted) controller.abort();
  // IMPORTANT: a caller with its own budget gets the network-failure code when it expires, the
  // same result the host seam's budget gives it. A shorter fixed timer here would cut the
  // request before that budget, and report it as the user's own abort.
  let expired = false;
  const timer = setTimeout(() => {
    expired = budgetMs !== undefined;
    abort();
  }, budgetMs ?? 120000);
  const abortCode = () => (expired ? "invalid_output_contract" : "aborted");
  let response: Response | undefined;
  let rejectAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_resolve, reject) => {
    rejectAbort = () => reject(new OutputClientError(abortCode()));
    controller.signal.addEventListener("abort", rejectAbort, { once: true });
  });
  try {
    if (controller.signal.aborted) throw new OutputClientError(abortCode());
    const operation = (async () => {
      response = await fetchOutput(path, {
        ...init,
        signal: controller.signal,
        credentials: "same-origin",
        cache: "no-store",
        redirect: "error",
        referrerPolicy: "no-referrer",
      });
      if (controller.signal.aborted) {
        await cancelOutputBody(response);
        throw new OutputClientError(abortCode());
      }
      return consume(response, controller.signal);
    })();
    return await Promise.race([operation, aborted]);
  } catch (error) {
    if (error instanceof OutputClientError) throw error;
    // CRITICAL: only a rejected fetch, which never produced a reply, is a transport failure. A
    // reply that arrived and then failed to decode keeps the contract code, which stops the poll.
    // A caller with its own budget (the preview download) keeps the contract code for a rejected
    // fetch too: its own budget expiry reports that code, and the host fetch policy test pins the
    // two as equal, because the host's budget rejects the fetch the same way.
    throw new OutputClientError(
      controller.signal.aborted
        ? abortCode()
        : response === undefined && budgetMs === undefined
          ? "transport_failure"
          : "invalid_output_contract",
    );
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", abort);
    if (rejectAbort)
      controller.signal.removeEventListener("abort", rejectAbort);
    controller.abort();
    await cancelOutputBody(response);
  }
}
export async function readOutputJson(
  response: Response,
  signal: AbortSignal,
): Promise<unknown> {
  const length = outputResponseLength(response, 8192, false);
  const bytes = await readOutputBytes(response, length, signal);
  return parseOutputJson(
    new TextDecoder("utf-8", { fatal: true }).decode(bytes),
  );
}
export async function rejectOutputError(
  response: Response,
  signal: AbortSignal,
): Promise<never> {
  const error = decodeOutputError(
    await readOutputJson(response, signal),
    response.status,
  );
  throw new OutputClientError(error.code, response.status);
}
// CRITICAL: a refusal that carries no typed error (a proxy 502, a bodiless 503, a body that does
// not decode) says nothing about the output job, so the status poll may retry it. A typed refusal
// keeps its own code. The preview download calls `rejectOutputError` directly and is unchanged.
async function rejectUnreadableOutputError(
  response: Response,
  signal: AbortSignal,
): Promise<never> {
  try {
    return await rejectOutputError(response, signal);
  } catch (error) {
    if (
      signal.aborted ||
      (error instanceof OutputClientError &&
        error.code !== "invalid_output_contract")
    )
      throw error;
    throw new OutputClientError("transport_failure", response.status);
  }
}
export function createOutputClient(fetchOutput: OutputFetch) {
  const send = async (
    path: string,
    init: RequestInit,
    binding: OutputBinding,
    capability: unknown,
    signal: AbortSignal,
    job?: string,
  ): Promise<OutputStatus> => {
    requireOutputCapability(capability);
    return withOutputResponse(
      fetchOutput,
      path,
      init,
      signal,
      async (response, ownedSignal) => {
        if (response.status !== 200)
          return rejectUnreadableOutputError(response, ownedSignal);
        const status = decodeOutputStatus(
          await readOutputJson(response, ownedSignal),
        );
        if (
          status.workspace_handle !== binding.workspace_handle ||
          status.workspace_revision !== binding.workspace_revision ||
          status.timeline_revision !== binding.timeline_revision ||
          status.snapshot_fingerprint !== binding.snapshot_fingerprint ||
          (job !== undefined && status.job_handle !== job)
        )
          throw new OutputClientError("invalid_output_contract");
        return status;
      },
    );
  };
  return Object.freeze({
    async create(
      value: OutputCreate,
      capability: unknown,
      signal: AbortSignal,
    ) {
      const request = decodeOutputCreate(value);
      return send(
        OUTPUT_CAPABILITY.job_path,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(request),
        },
        request,
        capability,
        signal,
      );
    },
    async status(
      job: string,
      binding: OutputBinding,
      capability: unknown,
      signal: AbortSignal,
    ) {
      return send(
        `${OUTPUT_CAPABILITY.job_path}/${outputHandle(job, "job")}?workspace_handle=${outputWorkspace(binding.workspace_handle)}`,
        { method: "GET" },
        binding,
        capability,
        signal,
        job,
      );
    },
    async cancel(
      job: string,
      binding: OutputBinding,
      capability: unknown,
      signal: AbortSignal,
    ) {
      return send(
        `${OUTPUT_CAPABILITY.job_path}/${outputHandle(job, "job")}/cancel`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            schema: "h3.authoring.output_cancel.v1",
            workspace_handle: outputWorkspace(binding.workspace_handle),
          }),
        },
        binding,
        capability,
        signal,
        job,
      );
    },
  });
}
export type OutputClient = ReturnType<typeof createOutputClient>;
