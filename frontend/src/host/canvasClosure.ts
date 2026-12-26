/**
 * The sampler's upstream closure of a canvas, and the class of every node in it.
 *
 * A longer video rebuilds each segment from the served template, so a node the user added to the
 * generation path is either carried (a model patch), replaced by the product, or refused by name.
 * This module only reads: it walks the closure and sorts each node into exactly one class. The only
 * widget values it reads are a guide's frame index, to tell the product's own guides from the
 * user's, and a LoRA loader's file name, to tell the template's own loader; the report it gives
 * holds node classes and links, nothing the user typed.
 */
import {
  findAnchors,
  graphOf,
  inputsOf,
  MAX_DEPTH,
  resolve,
  samplersOf,
  locateCanvasAnchors,
  readSlot,
  slotOf,
  type Graph,
  type Place,
} from "./canvasParameters";
import { H3_NODE_TYPES } from "./graphSerialization";
import { IMAGE_CROP_NODE_TYPE } from "./imageCropCapability";
import {
  CONTINUATION_PIN_GUIDE_NODE_TYPE,
  CONTINUATION_TAIL_NODE_TYPE,
} from "./sequenceContinuationMaterialization";
import {
  FAMILY_ANCHOR,
  type Json,
  type ModeFamily,
} from "./templateGraphTopology";

export type ClosureEdge = Readonly<{
  from: Json;
  to: Json;
  /** The consumer's input the link enters by. */
  input: string;
  /** The producer's output type, for example "MODEL". */
  outType: string;
}>;

export type Closure = Readonly<{
  graph: Graph;
  members: ReadonlyMap<Json, Place>;
  edges: readonly ClosureEdge[];
  bypassed: readonly Json[];
  anchor: Place;
}>;

/**
 * What a node is to a longer video.
 *
 * - `skeleton`: the served template's own node, matched by class and wiring, never by id.
 * - `reader`: a node the canvas reader already understands (a value holder or a size producer).
 * - `pack`: this product's own node, or a node it wired into a queued segment, which the segment
 *   splice rebuilds anyway.
 * - `replaced`: a node, muted or not, whose every path ends at an input the splice replaces (the
 *   prompt text, the media).
 * - `patch`: a model patch of the allowlist, on the model path.
 * - `unsupported`: anything else, which refuses the video.
 * - `muted`: any other muted node, which refuses the video (a muted node leaves its consumer without
 *   an input).
 */
export type NodeClass =
  | "skeleton"
  | "reader"
  | "pack"
  | "replaced"
  | "patch"
  | "unsupported"
  | "muted";

const outputsOf = (node: Json): Json[] =>
  Array.isArray(node.outputs)
    ? (node.outputs as unknown[]).filter(isObject)
    : [];
const isObject = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The node classes a patch may have. CRITICAL: adding a type here makes it travel on every segment. */
export const PATCH_TYPES: ReadonlySet<string> = new Set([
  "LoraLoaderModelOnly",
  "MiniMaxH3SigmaShift",
]);

const PACK_TYPES: ReadonlySet<string> = new Set(
  Object.values(H3_NODE_TYPES).filter((type) =>
    type.startsWith("comfyui_h3_context."),
  ),
);
const PROMPT_INPUTS: ReadonlySet<string> = new Set(["prompt"]);
const REROUTE_TYPE = "Reroute";
/** The media sockets of the pack's own reference registry, which the splice rebuilds for every segment. */
const isRegistryMediaInput = (name: string): boolean =>
  /^(first_frame|last_frame|images|videos|paired_audios|audios)(\.|$)/.test(
    name,
  );
const isMediaInput = (name: string): boolean =>
  /^(first_frame|last_frame|ref_images|ref_videos|ref_video_audios|ref_audios)(\.|$)/.test(
    name,
  );

/**
 * The sampler's upstream closure: everything that feeds the sampler's inputs, through subgraph
 * boundaries, down to the depth limit the reader already uses. `null` when the canvas has no anchor.
 */
export function closureOf(workflow: Json, target: ModeFamily): Closure | null {
  const graph = graphOf(workflow);
  const anchors = findAnchors(graph);
  const wanted = anchors.filter(
    (candidate) => candidate.node.type === FAMILY_ANCHOR[target],
  );
  const anchor = (wanted.length > 0 ? wanted : anchors)[0];
  if (anchor === undefined) return null;
  const members = new Map<Json, Place>();
  const edges: ClosureEdge[] = [];
  const bypassed = new Set<Json>();
  const queue: Place[] = [];
  const add = (place: Place) => {
    if (members.has(place.node)) return;
    members.set(place.node, place);
    // A muted node is a member and is refused by its class; nothing behind it is read.
    if (place.node.mode !== 2) queue.push(place);
  };
  const walk = (
    consumer: Place,
    via: Place,
    name: string,
    label: string,
    depth: number,
  ) => {
    const found = resolve(graph, via, name);
    if (found.kind !== "source" || depth > MAX_DEPTH) return;
    const source = found.place;
    if (source.node.type === REROUTE_TYPE && source.node.mode !== 2) {
      // A Reroute is a wire drawn as a node: one input, one output, no function of its own. It is
      // neither a member nor an edge, so the consumer keeps its own input name and nothing is lost.
      // CRITICAL: exactly this type. A look-alike that does something would be dropped unnamed.
      const wire = inputsOf(source.node).find((input) => input.link != null);
      if (wire !== undefined)
        walk(consumer, source, String(wire.name), label, depth + 1);
      return;
    }
    if (source.node.mode === 4) {
      // CRITICAL: a bypassed node passes its input of the same type through, as it does for a single
      // generation, so it is absent here: neither carried nor classified. A muted node is not
      // absent: ComfyUI drops it from the prompt and its consumer then lacks an input.
      bypassed.add(source.node);
      const type = outputsOf(source.node)[found.slot]?.type;
      const pass = inputsOf(source.node).find(
        (input) => input.type === type && input.link != null,
      );
      if (pass !== undefined)
        walk(consumer, source, String(pass.name), label, depth + 1);
      return;
    }
    // The producer's declared type; a graph that omits it gives the consumer input's type instead.
    const declared =
      outputsOf(source.node)[found.slot]?.type ??
      inputsOf(via.node).find((input) => input.name === name)?.type;
    edges.push({
      from: source.node,
      to: consumer.node,
      input: label,
      outType: String(declared ?? ""),
    });
    add(source);
  };
  for (const sampler of samplersOf(graph, anchor).known) add(sampler);
  add(anchor);
  while (queue.length > 0) {
    const place = queue.shift()!;
    for (const input of inputsOf(place.node)) {
      if (input.link === undefined || input.link === null) continue;
      walk(place, place, String(input.name), String(input.name), 0);
    }
  }
  return { graph, members, edges, bypassed: [...bypassed], anchor };
}

const signature = (closure: Closure, node: Json): string => {
  const rows = closure.edges
    .filter((edge) => edge.to === node)
    .map((edge) => `${edge.input}<-${String(edge.from.type)}`)
    .sort();
  return `${String(node.type)}(${rows.join(",")})`;
};

/** What a node feeds: the class of each consumer and the input it enters by. */
const feeds = (closure: Closure, node: Json): string =>
  closure.edges
    .filter((edge) => edge.from === node)
    .map((edge) => `${String(edge.to.type)}.${edge.input}`)
    .sort()
    .join(",");

/** The file a LoRA loader names, its own value or the one promoted onto a subgraph instance. */
function loraFile(closure: Closure, place: Place): string | undefined {
  const found = slotOf(closure.graph, place, "lora_name");
  const value = "slot" in found ? readSlot(found.slot) : undefined;
  return typeof value === "string" ? value : undefined;
}

/** The frame a guide sits at, or `undefined` where a link decides it. */
function guideFrame(node: Json): unknown {
  if (
    inputsOf(node).some(
      (input) => input.name === "frame_idx" && input.link != null,
    )
  )
    return undefined;
  const named = node.widgets_values_named;
  if (isObject(named) && Object.hasOwn(named, "frame_idx"))
    return named.frame_idx;
  return Array.isArray(node.widgets_values)
    ? node.widgets_values[0]
    : undefined;
}

/** A closing guide sits on the last frame of a segment of 4 to 15 whole seconds at 24 fps. */
const isClosingFrame = (frame: unknown): boolean => {
  const seconds = typeof frame === "number" ? (frame + 1) / 24 : 0;
  return Number.isInteger(seconds) && seconds >= 4 && seconds <= 15;
};

/**
 * The nodes a queued segment holds that the served template does not, each told by class AND wiring:
 * the pin guide of a joined slot with the Tail and the audio VAE only that guide brings into the
 * closure, and the closing guide of a frame slot with the loader (and crop) that feeds it. A longer video leaves such a
 * segment on the canvas, and the next one is read from it.
 *
 * CRITICAL: never widen this to "any node on a graph the product queued". A guide the user adds to
 * that canvas would then be dropped from every segment without a word, so it must stay refused.
 */
function ownSegmentNodes(canvas: Closure): ReadonlySet<Json> {
  const own = new Set<Json>();
  const source = (place: Place, name: string) => {
    const found = resolve(canvas.graph, place, name);
    return found.kind === "source" ? found : undefined;
  };
  const anchor = canvas.anchor;
  const fromAnchor = (place: Place, input: string, output: string) => {
    const found = source(place, input);
    return (
      found !== undefined &&
      found.place.node === anchor.node &&
      outputsOf(anchor.node)[found.slot]?.name === output
    );
  };
  for (const [node, place] of canvas.members) {
    if (node.type !== CONTINUATION_PIN_GUIDE_NODE_TYPE || node.mode === 2)
      continue;
    if (!fromAnchor(place, "positive", "positive")) continue;
    const image = source(place, "image");
    if (image === undefined) continue;
    const frame = guideFrame(node);
    if (
      image.place.node.type === CONTINUATION_TAIL_NODE_TYPE &&
      image.slot === 0 &&
      frame === 0
    ) {
      own.add(node);
      // The Tail is a node of the pack that the shared type table does not list. It is the
      // product's here, feeding this guide alone; a Tail that anything else reads stays refused.
      const tail = image.place.node;
      if (canvas.edges.every((edge) => edge.from !== tail || edge.to === node))
        own.add(tail);
      const vae = source(place, "audio_vae");
      // The served frame templates give the audio VAE to the decoder alone, so the guide is what
      // brings it into the closure. Where the anchor takes it too, it is the template's own node.
      if (
        vae !== undefined &&
        vae.place.node.type === "VAELoader" &&
        canvas.edges.every(
          (edge) => edge.from !== vae.place.node || edge.to === node,
        ) &&
        vae.place.scope.nodes.some(
          (decoder) =>
            decoder.type === "VAEDecodeAudio" &&
            source({ ...vae.place, node: decoder }, "vae")?.place.node ===
              vae.place.node,
        )
      )
        own.add(vae.place.node);
      continue;
    }
    // The closing frame moves off the anchor onto the guide, while the same picture stays on the
    // pack's registry as `last_frame`. That pair is what the splice makes and a user's guide lacks.
    if (
      fromAnchor(place, "latent", "LATENT") &&
      source(anchor, "last_frame") === undefined &&
      isClosingFrame(frame) &&
      canvas.edges.some(
        (edge) =>
          edge.from === image.place.node &&
          edge.input === "last_frame" &&
          PACK_TYPES.has(String(edge.to.type)),
      )
    ) {
      own.add(node);
      own.add(image.place.node);
      if (image.place.node.type === IMAGE_CROP_NODE_TYPE) {
        const loader = source(image.place, "image");
        if (loader !== undefined) own.add(loader.place.node);
      }
    }
  }
  return own;
}

/**
 * The loader, with its native crop if any, that does nothing but size the film: a later segment of a
 * video that starts on a frame has no frame of its own, so the splice loads that picture for its size.
 *
 * CRITICAL: only the caller knows that the graph is such a segment. On a user's own canvas the same
 * wiring sizes the film and must stay refused, or their size is lost without a word.
 */
function sizeDonorNodes(canvas: Closure): ReadonlySet<Json> {
  const none = new Set<Json>();
  const source = (node: Json, input: string): Json | undefined =>
    canvas.edges.find((edge) => edge.to === node && edge.input === input)?.from;
  const onlyInto = (node: Json | undefined, consumer: Json): node is Json =>
    node !== undefined &&
    canvas.edges.every((edge) => edge.from !== node || edge.to === consumer);
  const size = source(canvas.anchor.node, "width");
  if (
    size?.type !== "GetImageSize" ||
    source(canvas.anchor.node, "height") !== size
  )
    return none;
  const scale = source(size, "image");
  if (scale?.type !== "ImageScaleToTotalPixels") return none;
  const image = source(scale, "image");
  if (!onlyInto(image, scale)) return none;
  if (image.type === "LoadImage") return new Set([image]);
  if (image.type !== IMAGE_CROP_NODE_TYPE) return none;
  const loader = source(image, "image");
  return onlyInto(loader, image) && loader.type === "LoadImage"
    ? new Set([image, loader])
    : none;
}

/**
 * The canvas nodes the canvas reader already understands for `target`: the nodes that hold a carried
 * value and the producers that give the size. They are part of the skeleton as that reader sees it.
 */
export function nodesTheReaderUnderstands(
  workflow: Json,
  target: ModeFamily,
): Set<Json> {
  const found = new Set<Json>();
  const graph = graphOf(workflow);
  for (const anchor of locateCanvasAnchors(workflow, target)) {
    for (const slots of Object.values(anchor.slots))
      for (const slot of slots ?? []) found.add(slot.node);
    for (const row of anchor.explicit) found.add(row.slot.node);
    for (const row of anchor.frames) found.add(row.node);
  }
  const anchors = findAnchors(graph).filter(
    (candidate) => candidate.node.type === FAMILY_ANCHOR[target],
  );
  for (const anchor of anchors)
    for (const name of ["width", "height"]) {
      const size = resolve(graph, anchor, name);
      if (
        size.kind !== "source" ||
        !["ResolutionSelector", "GetImageSize"].includes(
          String(size.place.node.type),
        )
      )
        continue;
      found.add(size.place.node);
      // The frame binding's scale node, which holds the carried scale values.
      const image = resolve(graph, size.place, "image");
      if (image.kind === "source") found.add(image.place.node);
    }
  return found;
}

/** The model-typed edges that enter `node`'s consumers, for the walks below. */
export const modelEdgesFrom = (closure: Closure, node: Json): ClosureEdge[] =>
  closure.edges.filter(
    (edge) => edge.from === node && edge.outType === "MODEL",
  );

/**
 * Sort every member of `canvas` into exactly one class, against the closure the same reader finds in
 * the served `template` of the same family. `seat` is the Lightning matcher's own loader.
 *
 * The matching spends a per-type quota, so a canvas with a second node of a skeleton type has that
 * second node classified on its own merits, never absorbed into the skeleton. A node of a patch
 * class spends that quota only in the template node's own place (see the guard below).
 */
export function classifyClosure(
  canvas: Closure,
  template: Closure,
  recognized: ReadonlySet<Json>,
  seat: Json | undefined,
  frameChild = false,
): Map<Json, NodeClass> {
  const quota = new Map<string, number>();
  const wiring = new Map<string, number>();
  for (const node of template.members.keys()) {
    const type = String(node.type);
    quota.set(type, (quota.get(type) ?? 0) + 1);
    const sig = signature(template, node);
    wiring.set(sig, (wiring.get(sig) ?? 0) + 1);
  }
  // CRITICAL: the placement's own duration primitive. The product places a root `PrimitiveFloat` that
  // feeds the Context request's `duration_seconds` (and, in the frame families, the template's promoted
  // duration), so the placed canvas holds one more `PrimitiveFloat` than the served template does. It
  // is this product's node like the rest of the pack: it takes no template quota. Counting it against
  // the quota made the template's own node the surplus, and every placed longer video was refused with
  // no user node on the canvas at all.
  const placed = new Set<Json>();
  for (const edge of canvas.edges)
    if (
      edge.input === "duration_seconds" &&
      PACK_TYPES.has(String(edge.to.type)) &&
      String(edge.from.type) === "PrimitiveFloat"
    )
      placed.add(edge.from);
  // Like the primitive, the nodes the splice wired into a queued segment take no template quota.
  for (const node of ownSegmentNodes(canvas)) placed.add(node);
  // The product bypasses the template's loader without rewriting its file. So a bypassed loader
  // that still names that file is the template's own, and a LoRA on the same branch is not.
  const templateFiles = new Set(
    [...template.members]
      .filter(([node]) => node.type === "LoraLoaderModelOnly")
      .map(([, place]) => loraFile(template, place)),
  );
  const namesTheTemplateFile = (place: Place): boolean => {
    const file = loraFile(canvas, place);
    return file !== undefined && templateFiles.has(file);
  };
  /** Whether the way back from `input` of `from` crosses that bypassed loader, through wires only. */
  const crossesIt = (from: Place, input: string): boolean => {
    let place = from;
    let name = input;
    for (let depth = 0; depth <= MAX_DEPTH; depth += 1) {
      const found = resolve(canvas.graph, place, name);
      if (found.kind !== "source") return false;
      const source = found.place.node;
      if (source.mode === 4) {
        if (
          source.type === "LoraLoaderModelOnly" &&
          namesTheTemplateFile(found.place)
        )
          return true;
      } else if (source.type !== REROUTE_TYPE) return false;
      const wire = inputsOf(source).find(
        (row) =>
          row.link != null &&
          (row.type === "MODEL" || source.type === REROUTE_TYPE),
      );
      if (wire === undefined) return false;
      place = found.place;
      name = String(wire.name);
    }
    return false;
  };
  const onTheBypassedLoader = (node: Json): boolean => {
    const place = canvas.members.get(node)!;
    // A loader of the template's own file stays the template's, wherever a bypassed copy lies.
    if (namesTheTemplateFile(place)) return false;
    return (
      crossesIt(place, "model") ||
      canvas.edges.some(
        (edge) =>
          edge.from === node &&
          crossesIt(canvas.members.get(edge.to)!, edge.input),
      )
    );
  };
  // The matcher asks only what feeds the switch's `on_true`. A node that feeds both of its inputs
  // acts with fast generation on and off, so it is an added node, whatever the matcher names.
  const feedsBothInputs = (node: Json): boolean =>
    canvas.edges.some(
      (edge) =>
        edge.from === node &&
        edge.input === "on_false" &&
        canvas.edges.some(
          (other) =>
            other.from === node &&
            other.to === edge.to &&
            other.input === "on_true",
        ),
    );
  const skeleton = new Set<Json>();
  if (
    seat !== undefined &&
    canvas.members.has(seat) &&
    !feedsBothInputs(seat) &&
    !onTheBypassedLoader(seat)
  ) {
    skeleton.add(seat);
    quota.set(
      "LoraLoaderModelOnly",
      Math.max(0, (quota.get("LoraLoaderModelOnly") ?? 0) - 1),
    );
  }
  // CRITICAL: a node of a patch class takes the place of a template node only by feeding what that
  // node feeds (for the Lightning loader: the model switch's `on_true` and nothing else), never by
  // the class quota alone and never by its own inputs. A canvas can lack that loader: the product
  // bypasses it on every run of a system without the fast-generation file, and a user can remove
  // it. Either of those rules would then give its place to a LoRA the user added, and every
  // segment would be made without it, with no message. Do not fold patch classes back into the two
  // passes below. The loader that `seat` names is the one exception, unless it also feeds the
  // switch's other input. A LoRA whose way to `on_true`, or back to the model loader, crosses the
  // bypassed loader takes no place either: it acts on one branch only, so it is refused by name.
  const patchPlaces = new Set(
    [...template.members.keys()]
      .filter((node) => PATCH_TYPES.has(String(node.type)))
      .map((node) => `${String(node.type)}>${feeds(template, node)}`),
  );
  for (const node of canvas.members.keys()) {
    const type = String(node.type);
    if (node.mode === 2 || skeleton.has(node)) continue;
    if (!patchPlaces.has(`${type}>${feeds(canvas, node)}`)) continue;
    if (onTheBypassedLoader(node)) continue;
    if ((quota.get(type) ?? 0) > 0) {
      quota.set(type, quota.get(type)! - 1);
      skeleton.add(node);
    }
  }
  // Pass 1: a canvas node whose class and wiring equal a template node's takes that node's place.
  for (const node of canvas.members.keys()) {
    const type = String(node.type);
    if (PATCH_TYPES.has(type) || placed.has(node)) continue;
    if (recognized.has(node) && (quota.get(type) ?? 0) > 0) {
      quota.set(type, quota.get(type)! - 1);
      continue;
    }
    if (node.mode === 2 || PACK_TYPES.has(type) || recognized.has(node))
      continue;
    const sig = signature(canvas, node);
    if ((wiring.get(sig) ?? 0) > 0 && (quota.get(type) ?? 0) > 0) {
      wiring.set(sig, wiring.get(sig)! - 1);
      quota.set(type, quota.get(type)! - 1);
      skeleton.add(node);
    }
  }
  // Pass 2: the rest take what class quota is left.
  for (const node of canvas.members.keys()) {
    const type = String(node.type);
    if (
      skeleton.has(node) ||
      placed.has(node) ||
      node.mode === 2 ||
      PACK_TYPES.has(type) ||
      PATCH_TYPES.has(type) ||
      recognized.has(node)
    )
      continue;
    if ((quota.get(type) ?? 0) > 0) {
      quota.set(type, quota.get(type)! - 1);
      skeleton.add(node);
    }
  }
  // The nodes on a MODEL path: those that feed a guider's or a scheduler's `model` through MODEL edges.
  const onModelPath = new Set<Json>();
  const stack: Json[] = [...canvas.members.keys()].filter((node) => {
    const type = String(node.type);
    return /Guider$/.test(type) || type === "BasicScheduler";
  });
  while (stack.length > 0) {
    const current = stack.pop()!;
    for (const edge of canvas.edges)
      if (
        edge.to === current &&
        edge.outType === "MODEL" &&
        !onModelPath.has(edge.from)
      ) {
        onModelPath.add(edge.from);
        stack.push(edge.from);
      }
  }
  // The scale node that sizes the film from a frame's picture, as the reader understands it. The
  // splice rebuilds that branch from the prepared picture.
  const sizeScales = new Set<Json>(
    canvas.edges
      .filter(
        (edge) =>
          edge.input === "image" &&
          edge.to.type === "GetImageSize" &&
          recognized.has(edge.to) &&
          recognized.has(edge.from),
      )
      .map((edge) => edge.from),
  );
  const intoSizeBranch = (edge: ClosureEdge) =>
    edge.input === "image" && sizeScales.has(edge.to);
  // A surplus node whose every path ends at an input the splice replaces is replaced, not refused. A
  // node that also feeds any other input of the closure stays unsupported.
  const replacedBy = (
    inputs: (name: string) => boolean,
    alsoSizes: (edge: ClosureEdge) => boolean = () => false,
  ): Set<Json> => {
    const replaced = new Set<Json>();
    let changed = true;
    while (changed) {
      changed = false;
      for (const node of canvas.members.keys()) {
        if (replaced.has(node) || skeleton.has(node)) continue;
        const out = canvas.edges.filter((edge) => edge.from === node);
        // A frame's picture may size the film as well (a user's crop feeds both). A picture that
        // only sizes it is not a replaced input: its size would be lost without a word.
        if (
          out.some((edge) => !alsoSizes(edge)) &&
          out.every(
            (edge) =>
              alsoSizes(edge) ||
              (edge.to === canvas.anchor.node && inputs(edge.input)) ||
              // The placement also feeds each media node to the pack's own registry, which the splice
              // rebuilds for every segment: that edge is as replaced as the one into the anchor.
              (PACK_TYPES.has(String(edge.to.type)) &&
                (inputs(edge.input) || isRegistryMediaInput(edge.input))) ||
              replaced.has(edge.to),
          )
        ) {
          replaced.add(node);
          changed = true;
        }
      }
    }
    return replaced;
  };
  const promptOnly = replacedBy((name) => PROMPT_INPUTS.has(name));
  const mediaOnly = replacedBy(isMediaInput, intoSizeBranch);
  const sizeDonor = frameChild ? sizeDonorNodes(canvas) : new Set<Json>();
  const classes = new Map<Json, NodeClass>();
  for (const node of canvas.members.keys()) {
    const type = String(node.type);
    let label: NodeClass;
    // A muted node that feeds only replaced inputs costs nothing: the splice brings its own media
    // and prompt, and the canvas runs without that one. Anywhere else its consumer lacks an input.
    if (node.mode === 2 && PACK_TYPES.has(type)) label = "pack";
    else if (node.mode === 2)
      label =
        promptOnly.has(node) || mediaOnly.has(node) ? "replaced" : "muted";
    else if (PACK_TYPES.has(type) || placed.has(node)) label = "pack";
    else if (recognized.has(node)) label = "reader";
    else if (skeleton.has(node)) label = "skeleton";
    else if (PATCH_TYPES.has(type) && onModelPath.has(node)) label = "patch";
    else if (promptOnly.has(node) || mediaOnly.has(node) || sizeDonor.has(node))
      label = "replaced";
    else label = "unsupported";
    classes.set(node, label);
  }
  return classes;
}
