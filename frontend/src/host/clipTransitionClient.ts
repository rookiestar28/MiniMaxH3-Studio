// One request of the generated transition's route. A refusal is an answer; only a reply that says
// nothing about the request throws.
import {
  CLIP_TRANSITION_ROUTE,
  clipTransitionRequestBody,
  decodeClipTransitionAnswer,
  type ClipTransitionRequest,
  type ClipTransitionWireAnswer,
} from "../contracts/clipTransitionCodec";

export type ClipTransitionFetch = (
  path: string,
  init: RequestInit,
) => Promise<{ status: number; json(): Promise<unknown> }>;

export type ClipTransitionSend = (
  editorHandle: string,
  request: ClipTransitionRequest,
  signal?: AbortSignal,
) => Promise<ClipTransitionWireAnswer>;

export function createClipTransitionSend(
  fetchApi: ClipTransitionFetch,
): ClipTransitionSend {
  return async (editorHandle, request, signal) => {
    let status: number;
    let body: unknown;
    try {
      const response = await fetchApi(CLIP_TRANSITION_ROUTE, {
        method: "POST",
        credentials: "same-origin",
        headers: { "content-type": "application/json" },
        body: clipTransitionRequestBody(editorHandle, request),
        signal,
      });
      status = response.status;
      body = await response.json();
    } catch {
      // No reply was decoded: the server may or may not have acted.
      throw new Error("clip_transition_transport");
    }
    let answer: ClipTransitionWireAnswer;
    try {
      answer = decodeClipTransitionAnswer(body);
    } catch {
      // A proxy's page says nothing about the request, so it may be asked again. An unreadable
      // answer of the route itself would read the same way forever.
      if (status !== 200) throw new Error("clip_transition_transport");
      return { outcome: "refused", code: "internal_invariant" };
    }
    if ((status === 200) === (answer.outcome === "refused"))
      return { outcome: "refused", code: "internal_invariant" };
    return answer;
  };
}
