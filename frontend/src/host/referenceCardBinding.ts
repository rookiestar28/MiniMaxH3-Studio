// Generate's media for a film that runs on its reference card. The card is a file the product
// itself adopted, so there is no loader or Registry on the user's canvas to read: the one binding
// is made from the file's own receipt, and the backend proves that the file is the card.
import { isSafeInputLocator } from "./inputGeometry";
import {
  decodeVisualSequenceMediaBindingSet,
  SEQUENCE_VISUAL_BINDING_SET_SCHEMA,
  SequenceMediaBindingError,
  type VisualSequenceMediaBindingSet,
} from "./sequenceMediaBindings";
import type { SequenceMediaObserver } from "./sequenceMediaCapture";
import { observeVisualSequenceMediaBlueprints } from "./visualSequenceMediaCapture";

// Names inside the child's own graph. They select the one bound row and mean nothing on the canvas.
export const REFERENCE_CARD_LOADER_NODE_ID = "referenceCardLoader";
export const REFERENCE_CARD_REGISTRY_NODE_ID = "referenceCardRegistry";
const CARD_FOLDER = "h3-context/stills/";

/** The set of one binding for the adopted card file, with a fresh one-shot receipt. */
export async function captureReferenceCardBindings(
  card: Readonly<{ locator: string }>,
  observe: SequenceMediaObserver,
): Promise<VisualSequenceMediaBindingSet> {
  // IMPORTANT: refuse a locator that is not the card's own folder before a receipt is spent;
  // receipts are one-shot, and a user's file must never stand in for the card.
  if (
    !isSafeInputLocator(card.locator) ||
    !card.locator.startsWith(CARD_FOLDER)
  )
    throw new SequenceMediaBindingError("sequence_media_unavailable");
  const entries = await observeVisualSequenceMediaBlueprints(
    [
      {
        asset_id: "image_1",
        role: "reference",
        kind: "image",
        loader_class: "LoadImage",
        loader_node_id: REFERENCE_CARD_LOADER_NODE_ID,
        locator: card.locator,
        registry_endpoint: {
          node_id: REFERENCE_CARD_REGISTRY_NODE_ID,
          input_name: "images.image0",
          source_node_id: REFERENCE_CARD_LOADER_NODE_ID,
          source_slot: 0,
        },
        transform: null,
      },
    ],
    {
      image: observe,
      // No video is ever part of a card: refuse before it could be observed.
      video: () =>
        Promise.reject(
          new SequenceMediaBindingError("sequence_media_unavailable"),
        ),
    },
  );
  return decodeVisualSequenceMediaBindingSet({
    schema: SEQUENCE_VISUAL_BINDING_SET_SCHEMA,
    entries,
  });
}
