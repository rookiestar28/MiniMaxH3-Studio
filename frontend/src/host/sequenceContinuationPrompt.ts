// The compiled-prompt end of a continuous join: the admission of its exact shape (plan F3) and the
// one place its handles are written (plan F15). Pure; it never reads or writes a host.

import {
  compiledOutputNodes,
  isLink,
  type AppModeCompiledPrompt,
  type CompiledPromptRoute,
} from "./appModeContract";
import { AppModeError } from "./appModeError";
import type { PreparedContinuationFields } from "./managedPreparedContextContract";
import {
  CONTINUATION_ANCHOR_NODE_TYPES,
  CONTINUATION_FINISH_NODE_TYPE,
  CONTINUATION_PIN_GUIDE_NODE_TYPE,
  CONTINUATION_TAIL_NODE_TYPE,
  continuationShapeAdmitted,
} from "./sequenceContinuationMaterialization";

type CompiledNode = { id: string; node: Record<string, unknown> };

const inputsOf = (row: CompiledNode | undefined): Record<string, unknown> => {
  const inputs = row?.node.inputs;
  return inputs !== null && typeof inputs === "object" && !Array.isArray(inputs)
    ? (inputs as Record<string, unknown>)
    : {};
};

const readsOutput = (
  value: unknown,
  origin: CompiledNode | undefined,
  slot: number,
): boolean =>
  origin !== undefined &&
  isLink(value) &&
  String(value[0]) === origin.id &&
  value[1] === slot;

const sameLink = (left: unknown, right: unknown): boolean =>
  isLink(left) &&
  isLink(right) &&
  String(left[0]) === String(right[0]) &&
  left[1] === right[1];

/**
 * Admit exactly the graph the continuation splice builds, and nothing else.
 *
 * A run without a continuation is not judged here (`true`): every cut child, single clip and
 * frame child keeps the admission it had. With one, the run must be the prepared route of a plan
 * mode in the table, in a local shape of that mode (`continuationShapeAdmitted`), on one i2v or
 * Ref2VA anchor, and carry one Finish between the decoders and `CreateVideo`. A pinned slot also
 * carries one Tail and one pin guide at frame 0 whose image is the Tail's and which alone reads
 * the anchor's `positive`; the anchor generates the prepared `generated_frames`. Both handle
 * inputs must still be empty: a compiled prompt that already carries a value came from somewhere
 * other than this run.
 */
export function continuationPromptAdmitted(
  compiled: AppModeCompiledPrompt,
  route: CompiledPromptRoute,
  taskMode: string,
  continuation: PreparedContinuationFields | undefined,
  globalTaskMode: string = taskMode,
): boolean {
  if (continuation === undefined) return true;
  const pinned = continuation.join_policy === "continuation_v1";
  if (
    route !== "prepared" ||
    !continuationShapeAdmitted(globalTaskMode, taskMode, pinned)
  )
    return false;
  const nodes = compiledOutputNodes(compiled);
  const byId = new Map(nodes.map((row) => [row.id, row] as const));
  const ofType = (type: string) =>
    nodes.filter(({ node }) => node.class_type === type);
  const origin = (value: unknown): CompiledNode | undefined =>
    isLink(value) ? byId.get(String(value[0])) : undefined;
  const tails = ofType(CONTINUATION_TAIL_NODE_TYPE);
  const finishes = ofType(CONTINUATION_FINISH_NODE_TYPE);
  const guides = ofType(CONTINUATION_PIN_GUIDE_NODE_TYPE);
  const anchors = nodes.filter(({ node }) =>
    CONTINUATION_ANCHOR_NODE_TYPES.includes(String(node.class_type)),
  );
  const videos = ofType("CreateVideo");
  if (
    finishes.length !== 1 ||
    anchors.length !== 1 ||
    videos.length !== 1 ||
    tails.length !== (pinned ? 1 : 0) ||
    guides.length !== (pinned ? 1 : 0)
  )
    return false;
  const finish = finishes[0];
  const anchor = anchors[0];
  const video = inputsOf(videos[0]);
  const trimmed = inputsOf(finish);
  const decode = origin(trimmed.images);
  const decodeAudio = origin(trimmed.audio);
  if (
    trimmed.handle !== "" ||
    decode?.node.class_type !== "VAEDecode" ||
    decodeAudio?.node.class_type !== "VAEDecodeAudio" ||
    !readsOutput(trimmed.images, decode, 0) ||
    !readsOutput(trimmed.audio, decodeAudio, 0) ||
    !readsOutput(video.images, finish, 0) ||
    !readsOutput(video.audio, finish, 1)
  )
    return false;
  const tail = tails[0];
  const readers = (source: CompiledNode | undefined, slot: number) =>
    nodes.filter((row) =>
      Object.values(inputsOf(row)).some((value) =>
        readsOutput(value, source, slot),
      ),
    );
  // CRITICAL: the pin is known by what it is, the guide at frame 0 whose image is the Tail's,
  // never by being the only guide. A guide fed from anywhere else would put other pixels where
  // the previous segment's tail belongs, and the join would still compile.
  const pinGuide = guides.find(
    (row) =>
      tail !== undefined &&
      inputsOf(row).frame_idx === 0 &&
      readsOutput(inputsOf(row).image, tail, 0),
  );
  if (pinned && pinGuide === undefined) return false;
  const length = inputsOf(anchor).length;
  // A slot with no predecessor generates what a cut of it does: the template keeps its own length.
  if (!pinned) return isLink(length);
  const pin = inputsOf(pinGuide);
  const positiveReaders = readers(anchor, 0);
  return (
    length === continuation.generated_frames &&
    inputsOf(tail).handle === "" &&
    readsOutput(pin.positive, anchor, 0) &&
    readsOutput(pin.latent, anchor, 1) &&
    readsOutput(pin.audio, tail, 1) &&
    sameLink(pin.vae, inputsOf(anchor).vae) &&
    sameLink(pin.audio_vae, inputsOf(decodeAudio).vae) &&
    positiveReaders.length === 1 &&
    positiveReaders[0] === pinGuide &&
    readers(pinGuide, 0).length > 0
  );
}

/**
 * Write the prepared handles into the private queue envelope, and nowhere else.
 *
 * CRITICAL (plan F15): call this only on the clone handed to the host queue, after every
 * fingerprint of the run has been taken. The canvas, the saved workflow, the owned projection, the
 * prepared observation and every diagnostic see the empty handle widgets; a handle that reached
 * any of them could be saved with the workflow, copied, or logged. The backend spends a handle on
 * its first redemption, so an envelope that is retried without a new `prepare` fails closed.
 */
export function writeContinuationHandles(
  envelope: AppModeCompiledPrompt,
  continuation: PreparedContinuationFields | undefined,
): void {
  if (continuation === undefined) return;
  const nodes = compiledOutputNodes(envelope);
  const write = (type: string, handle: string | null) => {
    const rows = nodes.filter(({ node }) => node.class_type === type);
    if (rows.length !== (handle === null ? 0 : 1))
      throw new AppModeError(
        "incompatible_seam",
        "the continuation nodes could not receive their handles",
      );
    for (const row of rows) {
      const inputs = inputsOf(row);
      if (inputs.handle !== "" || row.node.inputs !== inputs)
        throw new AppModeError(
          "incompatible_seam",
          "the continuation nodes could not receive their handles",
        );
      inputs.handle = handle;
    }
  };
  write(CONTINUATION_FINISH_NODE_TYPE, continuation.capture_handle);
  write(CONTINUATION_TAIL_NODE_TYPE, continuation.consume_handle);
}
