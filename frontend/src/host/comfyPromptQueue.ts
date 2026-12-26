// Whether ComfyUI's queue holds one prompt, pending or running. The history never lists a prompt
// that was deleted from the queue, so only the queue can say that one is gone.

// Every queued item carries its graph and its workflow, so a long queue is large.
export const MAX_QUEUE_BYTES = 67_108_864;
// ComfyUI's own route.
const COMFY_QUEUE_ROUTE = "/queue";

type FetchQueue = (path: string, init: RequestInit) => Promise<Response>;

async function boundedText(response: Response): Promise<string | null> {
  const declared = Number(response.headers.get("content-length") ?? 0);
  if (declared > MAX_QUEUE_BYTES || response.body === null) return null;
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let bytes = 0;
  let text = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return text + decoder.decode();
    bytes += value.byteLength;
    if (bytes > MAX_QUEUE_BYTES) {
      await reader.cancel();
      return null;
    }
    text += decoder.decode(value, { stream: true });
  }
}

// An item is `[number, prompt_id, ...]`. A list with any other member is not one this code reads.
function identifiers(list: unknown): readonly string[] | null {
  if (!Array.isArray(list)) return null;
  const found: string[] = [];
  for (const item of list) {
    if (!Array.isArray(item) || typeof item[1] !== "string") return null;
    found.push(item[1]);
  }
  return found;
}

/**
 * IMPORTANT: `true` whenever it cannot be told. `false` ends a run as failed, so it is answered
 * only from a queue that was read whole and understood. A prompt wrongly taken to be held is still
 * ended by the life of its try.
 */
export async function promptIsQueued(
  fetchApi: FetchQueue,
  promptId: string,
  signal: AbortSignal,
): Promise<boolean> {
  try {
    const response = await fetchApi(COMFY_QUEUE_ROUTE, {
      method: "GET",
      credentials: "same-origin",
      headers: { accept: "application/json" },
      signal,
    });
    if (!response.ok) return true;
    const text = await boundedText(response);
    if (text === null) return true;
    const value = JSON.parse(text) as Record<string, unknown> | null;
    const running = identifiers(value?.queue_running);
    const pending = identifiers(value?.queue_pending);
    if (running === null || pending === null) return true;
    return running.includes(promptId) || pending.includes(promptId);
  } catch {
    return true;
  }
}
