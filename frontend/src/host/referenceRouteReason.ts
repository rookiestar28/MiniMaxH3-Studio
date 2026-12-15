// Why a text-only film does not run on the reference route, from what the browser observed.
// The reasons are read in one fixed order and the first one met is the one the user is told. It
// mirrors the backend's `decide_reference_route`; a pinned table of every combination of facts
// is read by both ends, so the two cannot drift apart.

export type ReferenceRouteReason =
  | "continuation_unavailable"
  | "still_node_missing"
  | "still_assets_missing"
  | "r2v_template_missing"
  | "ref2va_model_missing"
  | "ref2va_lora_missing"
  | "reference_prompt_too_long";

export type ReferenceRouteFacts = Readonly<{
  continuationAvailable: boolean;
  stillNodePresent: boolean;
  stillModelResolved: boolean;
  stillLoraResolved: boolean;
  r2vTemplatePresent: boolean;
  ref2vaModelResolved: boolean;
  ref2vaLoraResolved: boolean;
  // The backend measures this at the proposal; the browser has no way to know it before.
  referencePromptsFit: boolean;
  fastGeneration: boolean;
}>;

/** The first unmet reason, or `null` when the route can be taken. */
export function referenceRouteReason(
  facts: ReferenceRouteFacts,
): ReferenceRouteReason | null {
  // A LoRA is needed only with fast generation on; the standard path has no LoRA node.
  const stillAssets =
    facts.stillModelResolved &&
    (facts.stillLoraResolved || !facts.fastGeneration);
  const unmet: readonly (readonly [ReferenceRouteReason, boolean])[] = [
    ["continuation_unavailable", !facts.continuationAvailable],
    ["still_node_missing", !facts.stillNodePresent],
    ["still_assets_missing", !stillAssets],
    ["r2v_template_missing", !facts.r2vTemplatePresent],
    ["ref2va_model_missing", !facts.ref2vaModelResolved],
    ["ref2va_lora_missing", facts.fastGeneration && !facts.ref2vaLoraResolved],
    ["reference_prompt_too_long", !facts.referencePromptsFit],
  ];
  return unmet.find(([, met]) => met)?.[0] ?? null;
}
