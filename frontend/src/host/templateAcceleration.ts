// Locate and set the template's own Lightning switch, and decide from one request whether a template
// gets it, falls back to the standard path, or is refused (`resolveFastGeneration`). Pure graph
// reading and writing; this module never reads or writes a live ComfyUI host and never reads the
// stored setting: the caller hands it a request. It also holds the pure derivation of the status
// line (`fastGenerationStatusLine`), which likewise takes the setting's value and the host's LoRA
// status as arguments.

import {
  turboLoraResolves,
  type GenerationTurboLoraStatus,
} from "../contracts/generationProfileCodec";
import {
  GENERATION_STEPS_DEFAULT,
  GENERATION_STEPS_MAX,
  GENERATION_STEPS_MIN,
  type GenerationStepSettings,
} from "./generationSteps";
import {
  TemplateSpliceError,
  isRecord,
  subgraphDefinitions,
  widgetOrder,
  type Json,
  type ModeFamily,
} from "./templateGraphTopology";
import { writeWidgetValue } from "./widgetValueWrite";

/**
 * Where one value is written.
 *
 * `via: "node"` is the node's own widget. `via: "promoted"` is the widget the subgraph instance
 * exposes for a subgraph input that drives the inner node, and `nodeId` is then the instance.
 */
export type LightningWriteTarget = Readonly<{
  via: "node" | "promoted";
  nodeId: number | string;
  index: number;
}>;

export type LightningSwitchLocation = Readonly<{
  scope: "top_level" | "subgraph";
  /** The Boolean that feeds the model switch and the steps switch. */
  boolean: LightningWriteTarget;
  /** The step value the fast branch feeds the scheduler. */
  steps: LightningWriteTarget;
}>;

/** `countUnwritten` marks a switch that was set while the template offered no place for the count. */
export type FastGenerationApplication = Readonly<{
  applied: boolean;
  countUnwritten?: true;
}>;

/**
 * What a run asks for.
 *
 * `setting` is the user's live choice on a single clip, with the count of each path: the accelerated
 * count of the run's model group and the normal-mode count. It degrades to the standard path, never
 * blocks. `authorized` is the value a managed sequence fixed when it was authorized; a child that
 * was authorized as lightning is refused instead of degraded, because its parent's value is part of
 * what was authorized.
 */
export type FastGenerationRequest = Readonly<
  | {
      source: "setting";
      enabled: boolean;
      lightningSteps: number;
      normalSteps: number;
    }
  | { source: "authorized"; mode: "lightning"; steps: number }
  | { source: "authorized"; mode: "standard"; steps: number }
>;

/** Why a run on the setting did not get fast generation. Closed, and carries no path or file name. */
export type FastGenerationNotice =
  "fast_generation_lora_missing" | "fast_generation_unavailable";

/** What a run got. */
export type FastGenerationOutcome = Readonly<
  | { mode: "lightning"; steps: number }
  | { mode: "standard"; notice?: FastGenerationNotice }
>;

export type FastGenerationResolution = Readonly<
  | { kind: "outcome"; outcome: FastGenerationOutcome }
  | { kind: "refused"; reason: "no_structure" | "turbo_unresolved" }
>;

type Edge = Readonly<{
  id: unknown;
  originId: string;
  originSlot: number;
  targetId: string;
  targetSlot: number;
}>;

export type Scope = Readonly<{
  kind: "top_level" | "subgraph";
  definition?: Json;
  nodes: readonly Json[];
  byId: ReadonlyMap<string, Json>;
  edges: readonly Edge[];
  linkById: ReadonlyMap<string, Edge>;
}>;

/** A resolved write target: the node whose array is written, the position, and the mirror key. */
export type Target = Readonly<{
  via: "node" | "promoted";
  node: Json;
  index: number;
  key: string;
}>;

/** The id ComfyUI gives a subgraph definition's input node, the origin of a link from a subgraph input. */
const SUBGRAPH_INPUT_NODE_ID = "-10";

function edgeOf(raw: unknown): Edge | undefined {
  // A top-level link is a six-element tuple; a subgraph definition's link is an object.
  if (Array.isArray(raw)) {
    if (
      raw.length < 5 ||
      !Number.isSafeInteger(raw[2]) ||
      !Number.isSafeInteger(raw[4])
    )
      return undefined;
    return {
      id: raw[0],
      originId: String(raw[1]),
      originSlot: raw[2] as number,
      targetId: String(raw[3]),
      targetSlot: raw[4] as number,
    };
  }
  if (
    isRecord(raw) &&
    Number.isSafeInteger(raw.origin_slot) &&
    Number.isSafeInteger(raw.target_slot)
  )
    return {
      id: raw.id,
      originId: String(raw.origin_id),
      originSlot: raw.origin_slot as number,
      targetId: String(raw.target_id),
      targetSlot: raw.target_slot as number,
    };
  return undefined;
}

function makeScope(
  kind: Scope["kind"],
  nodes: unknown,
  links: unknown,
  definition?: Json,
): Scope {
  const nodeList = Array.isArray(nodes) ? nodes.filter(isRecord) : [];
  const edges = (Array.isArray(links) ? links : [])
    .map(edgeOf)
    .filter((edge): edge is Edge => edge !== undefined);
  return {
    kind,
    ...(definition === undefined ? {} : { definition }),
    nodes: nodeList,
    byId: new Map(nodeList.map((node) => [String(node.id), node] as const)),
    edges,
    linkById: new Map(edges.map((edge) => [String(edge.id), edge] as const)),
  };
}

/** The top-level graph first, then every subgraph definition. */
export function scopesOf(workflow: Json): Scope[] {
  return [
    makeScope("top_level", workflow.nodes, workflow.links),
    ...subgraphDefinitions(workflow).map((definition) =>
      makeScope("subgraph", definition.nodes, definition.links, definition),
    ),
  ];
}

function inputAt(node: Json, slot: number): Json | undefined {
  const inputs = node.inputs;
  return Array.isArray(inputs) && isRecord(inputs[slot])
    ? inputs[slot]
    : undefined;
}

function inputNamed(node: Json, name: string): Json | undefined {
  return Array.isArray(node.inputs)
    ? node.inputs.filter(isRecord).find((input) => input.name === name)
    : undefined;
}

/** The node that feeds this input, when the input is linked to a node of the same scope. */
function sourceNode(
  scope: Scope,
  node: Json,
  inputName: string,
): Json | undefined {
  const link = inputNamed(node, inputName)?.link;
  if (link === undefined || link === null) return undefined;
  const edge = scope.linkById.get(String(link));
  return edge === undefined ? undefined : scope.byId.get(edge.originId);
}

/** Whether an output of `from` lands on an input that `accept` approves, by node type and input name. */
export function feeds(
  scope: Scope,
  from: Json,
  accept: (target: Json, inputName: string) => boolean,
): boolean {
  const id = String(from.id);
  return scope.edges.some((edge) => {
    if (edge.originId !== id) return false;
    const target = scope.byId.get(edge.targetId);
    const name =
      target === undefined ? undefined : inputAt(target, edge.targetSlot)?.name;
    return (
      target !== undefined && typeof name === "string" && accept(target, name)
    );
  });
}

type Match = Readonly<{
  scope: Scope;
  booleanNode: Json;
  fastInt: Json;
  loraNode: Json;
  stepsSwitch: Json;
}>;

/**
 * Every Boolean in the scope that is wired as the template's Lightning switch.
 *
 * CRITICAL: the structure is recognised by node type and input name only. A node id is a property
 * of one template file, so an id-based lookup passes on the file it was written against and fails
 * silently on the next template revision.
 */
function matchesIn(scope: Scope): Match[] {
  const matches: Match[] = [];
  for (const booleanNode of scope.nodes) {
    if (booleanNode.type !== "PrimitiveBoolean") continue;
    const switches = scope.nodes.filter(
      (candidate) =>
        candidate.type === "ComfySwitchNode" &&
        scope.edges.some(
          (edge) =>
            edge.originId === String(booleanNode.id) &&
            edge.targetId === String(candidate.id) &&
            inputAt(candidate, edge.targetSlot)?.name === "switch",
        ),
    );
    if (switches.length !== 2) continue;
    let modelSwitches = 0;
    let stepsSwitches = 0;
    let fastInt: Json | undefined;
    let loraNode: Json | undefined;
    let stepsSwitch: Json | undefined;
    for (const candidate of switches) {
      const onTrue = sourceNode(scope, candidate, "on_true");
      if (
        onTrue?.type === "LoraLoaderModelOnly" &&
        feeds(
          scope,
          candidate,
          (target, name) =>
            /Guider$/.test(String(target.type)) && name === "model",
        )
      ) {
        modelSwitches++;
        loraNode = onTrue;
      } else if (
        onTrue?.type === "PrimitiveInt" &&
        feeds(
          scope,
          candidate,
          (target, name) =>
            target.type === "BasicScheduler" && name === "steps",
        )
      ) {
        stepsSwitches++;
        fastInt = onTrue;
        stepsSwitch = candidate;
      }
    }
    if (
      modelSwitches === 1 &&
      stepsSwitches === 1 &&
      fastInt !== undefined &&
      loraNode !== undefined &&
      stepsSwitch !== undefined
    )
      matches.push({ scope, booleanNode, fastInt, loraNode, stepsSwitch });
  }
  return matches;
}

/** The name-indexed mirror, when the node has one, must carry the key; writing one array alone would leave it stale. */
function mirrorCarries(node: Json, key: string): boolean {
  if (!Object.hasOwn(node, "widgets_values_named")) return true;
  const named = node.widgets_values_named;
  return isRecord(named) && Object.hasOwn(named, key);
}

/**
 * The widget that holds the node's `widgetName`, which must be the node's first widget (`value` on
 * a primitive, the file name on a model loader).
 *
 * CRITICAL: when that input is linked from a subgraph input, the link overrides the inner node's
 * own widget, so writing that widget changes nothing the run reads. The writable copy is then the
 * instance's promoted widget, found by the subgraph input's position in `widgetOrder`. A link from
 * anywhere else, an instance that is absent or not unique, or a position the instance has no value
 * for, is not a target.
 */
export function widgetTargetFor(
  scope: Scope,
  topLevelNodes: readonly Json[],
  node: Json,
  widgetName: string,
): Target | undefined {
  const link = inputNamed(node, widgetName)?.link;
  if (link === undefined || link === null) {
    const values = node.widgets_values;
    if (!Array.isArray(values) || values.length === 0) return undefined;
    return mirrorCarries(node, widgetName)
      ? { via: "node", node, index: 0, key: widgetName }
      : undefined;
  }
  const definition = scope.definition;
  const edge = scope.linkById.get(String(link));
  if (definition === undefined || edge === undefined) return undefined;
  const boundary =
    isRecord(definition.inputNode) && definition.inputNode.id !== undefined
      ? String(definition.inputNode.id)
      : SUBGRAPH_INPUT_NODE_ID;
  if (edge.originId !== boundary) return undefined;
  // The origin slot of a link from the boundary node is the subgraph input's position.
  const listed: unknown = Array.isArray(definition.inputs)
    ? definition.inputs[edge.originSlot]
    : undefined;
  const name = isRecord(listed) ? listed.name : undefined;
  if (typeof name !== "string" || name.length === 0) return undefined;
  const index = widgetOrder(definition).indexOf(name);
  const instances = topLevelNodes.filter(
    (candidate) => String(candidate.type) === String(definition.id),
  );
  if (index < 0 || instances.length !== 1) return undefined;
  const instance = instances[0]!;
  const values = instance.widgets_values;
  if (!Array.isArray(values) || index >= values.length) return undefined;
  return mirrorCarries(instance, name)
    ? { via: "promoted", node: instance, index, key: name }
    : undefined;
}

/**
 * Whether the definition has exactly one node of its type in the whole workflow, at top level.
 *
 * CRITICAL: an inner node is shared by every instance of its definition, so writing it changes each
 * of them. With a second or a nested instance, a write meant for this run's generation also changes
 * another one.
 */
function instancedOnce(scopes: readonly Scope[], definition: Json): boolean {
  const type = String(definition.id);
  return scopes.every(
    (scope, position) =>
      scope.nodes.filter((node) => String(node.type) === type).length ===
      (position === 0 ? 1 : 0),
  );
}

/** `normal` is the value on the false side of the steps switch, absent when it cannot be written. */
function resolve(workflow: Json):
  | Readonly<{
      scope: Scope["kind"];
      boolean: Target;
      steps: Target;
      normal?: Target;
    }>
  | undefined {
  const scopes = scopesOf(workflow);
  const found = scopes.flatMap(matchesIn);
  // Several matches are as unusable as none: there is no way to tell which one the run reads.
  if (found.length !== 1) return undefined;
  const match = found[0]!;
  const topLevelNodes = scopes[0]!.nodes;
  const boolean = widgetTargetFor(
    match.scope,
    topLevelNodes,
    match.booleanNode,
    "value",
  );
  const steps = widgetTargetFor(
    match.scope,
    topLevelNodes,
    match.fastInt,
    "value",
  );
  if (boolean === undefined || steps === undefined) return undefined;
  const full = sourceNode(match.scope, match.stepsSwitch, "on_false");
  const normal =
    full?.type === "PrimitiveInt"
      ? widgetTargetFor(match.scope, topLevelNodes, full, "value")
      : undefined;
  const { definition } = match.scope;
  if (
    definition !== undefined &&
    [boolean, steps, normal].some((target) => target?.via === "node") &&
    !instancedOnce(scopes, definition)
  )
    return undefined;
  return {
    scope: match.scope.kind,
    boolean,
    steps,
    ...(normal === undefined ? {} : { normal }),
  };
}

/**
 * The graph's one Lightning switch structure, seen from the LoRA loader it selects, or `undefined`
 * when there is not exactly one. For a chosen file on a user's canvas, where the switch is theirs:
 * it is read here and never written. A switch value that cannot be read counts as off.
 */
export function lightningLoraSeat(workflow: Json) {
  const scopes = scopesOf(workflow);
  const found = scopes.flatMap(matchesIn);
  if (found.length !== 1) return undefined;
  const { scope, booleanNode, fastInt, loraNode } = found[0]!;
  const topLevelNodes = scopes[0]!.nodes;
  const boolean = widgetTargetFor(scope, topLevelNodes, booleanNode, "value");
  return {
    scope,
    topLevelNodes,
    loraNode,
    switchOn:
      boolean !== undefined &&
      (boolean.node.widgets_values as unknown[])[boolean.index] === true,
    steps: widgetTargetFor(scope, topLevelNodes, fastInt, "value"),
  };
}

/**
 * A copy of the workflow with the switch's LoRA loader bypassed, or the input itself when there is
 * not exactly one switch structure. For a template the product builds, when the LoRA file the loader
 * would name did not resolve.
 */
export function bypassLightningLora(workflow: Json): Json {
  const copy = structuredClone(workflow);
  const seat = lightningLoraSeat(copy);
  if (seat === undefined) return workflow;
  seat.loraNode.mode = 4;
  return copy;
}

const describeTarget = (target: Target): LightningWriteTarget => ({
  via: target.via,
  nodeId: target.node.id as number | string,
  index: target.index,
});

/**
 * Find the template's Lightning switch, or answer `undefined` ("no structure") when there is not
 * exactly one, or when either value has nowhere to be written. Reads the graph; never changes it.
 */
export function locateLightningSwitch(
  workflow: Json,
): LightningSwitchLocation | undefined {
  const found = resolve(workflow);
  if (found === undefined) return undefined;
  return {
    scope: found.scope,
    boolean: describeTarget(found.boolean),
    steps: describeTarget(found.steps),
  };
}

function write(target: Target, value: boolean | number): void {
  // `mirrorCarries` proved at locate time that a node with a named map carries `target.key`, so the
  // shared writer changes the same two copies this function always did: one copied index, and the
  // one named value. The array the template was loaded with is never changed in place.
  writeWidgetValue(target.node, target.index, target.key, value);
}

/**
 * Set fast generation on the template's own switch.
 *
 * Writes the Boolean and, when a count is given, the count of that path: the Lightning value when
 * enabled, the normal-mode value when not. Nothing else: never the scheduler, the switches, the LoRA
 * loader or its strength. Without a count the values stay as the template has them. When there is no
 * structure nothing is written and `applied` is false, so the caller can fall back to the standard
 * path.
 */
export function applyFastGeneration(
  workflow: Json,
  options: Readonly<{ enabled: boolean; steps?: number | undefined }>,
): FastGenerationApplication {
  if (
    options.steps !== undefined &&
    !(
      Number.isInteger(options.steps) &&
      options.steps >= GENERATION_STEPS_MIN &&
      options.steps <= GENERATION_STEPS_MAX
    )
  )
    throw new TemplateSpliceError(
      "invalid_fast_generation_request",
      `fast generation steps must be an integer from ${GENERATION_STEPS_MIN} to ${GENERATION_STEPS_MAX}`,
    );
  const found = resolve(workflow);
  if (found === undefined) return { applied: false };
  write(found.boolean, options.enabled);
  if (options.steps === undefined) return { applied: true };
  const target = options.enabled ? found.steps : found.normal;
  if (target === undefined) return { applied: true, countUnwritten: true };
  write(target, options.steps);
  return { applied: true };
}

/**
 * Decide, and write, what one request gets from this template.
 *
 * `turboResolved` is whether the family's turbo LoRA file resolved against the host for this run;
 * an unknown host counts as not resolved. Standard needs neither the file nor the structure: it
 * sets the Boolean to false and writes the normal-mode count where the template has a place.
 *
 * With lightning wanted, a missing structure is named before a missing file, because installing the
 * file cannot enable the switch on a template that has none. A setting run without the file takes
 * the standard path; a refusal writes nothing.
 *
 * IMPORTANT: a count that could not be written is always reported. The run then has the template's
 * count, and a silent standard outcome would tell the user that their own count ran.
 */
export function resolveFastGeneration(
  workflow: Json,
  request: FastGenerationRequest,
  turboResolved: boolean,
): FastGenerationResolution {
  const standard = (
    count: number | undefined,
    notice?: FastGenerationNotice,
  ): FastGenerationResolution => {
    const written = applyFastGeneration(workflow, {
      enabled: false,
      steps: count,
    });
    const reason =
      count !== undefined && (!written.applied || written.countUnwritten)
        ? "fast_generation_unavailable"
        : notice;
    return {
      kind: "outcome",
      outcome:
        reason === undefined
          ? { mode: "standard" }
          : { mode: "standard", notice: reason },
    };
  };
  if (request.source === "authorized" && request.mode === "standard")
    return standard(request.steps);
  if (request.source === "setting" && !request.enabled)
    return standard(request.normalSteps);
  const authorized = request.source === "authorized";
  if (locateLightningSwitch(workflow) === undefined)
    return authorized
      ? { kind: "refused", reason: "no_structure" }
      : {
          kind: "outcome",
          outcome: { mode: "standard", notice: "fast_generation_unavailable" },
        };
  if (!turboResolved)
    return request.source === "authorized"
      ? { kind: "refused", reason: "turbo_unresolved" }
      : standard(request.normalSteps, "fast_generation_lora_missing");
  const steps =
    request.source === "setting" ? request.lightningSteps : request.steps;
  applyFastGeneration(workflow, { enabled: true, steps });
  return {
    kind: "outcome",
    outcome: { mode: "lightning", steps },
  };
}

/**
 * The request a single clip of this model group makes from the stored settings; with no settings
 * adapter to read, the defaults.
 */
export function requestFromSetting(
  stored: GenerationStepSettings | undefined,
  family: ModeFamily,
): FastGenerationRequest {
  const settings = stored ?? GENERATION_STEPS_DEFAULT;
  return {
    source: "setting",
    enabled: settings.fastGeneration,
    lightningSteps: settings.lightningSteps[family],
    normalSteps: settings.normalSteps,
  };
}

/**
 * The request a replay of an earlier run should carry.
 *
 * A request that came from the setting is read again, because a retry is a new run and the user may
 * have changed the setting since the first click. Any other request is returned as it is: a managed
 * child's request was authorized by its parent and must survive a replay unchanged, and a run that
 * made no request is never given one here.
 */
export function refreshedFastGenerationRequest(
  request: FastGenerationRequest | undefined,
  readSetting: () => FastGenerationRequest,
): FastGenerationRequest | undefined {
  return request?.source === "setting" ? readSetting() : request;
}

/** One model group's authorized decision: Lightning at N steps, or the standard path at N steps. */
export type GroupAcceleration = Readonly<{
  mode: "lightning" | "standard";
  steps: number;
}>;

/**
 * The value a managed sequence fixes when it is authorized, one entry for each model group its
 * children run.
 *
 * CRITICAL: it is decided once, at Start, and rides in the authorization and each child's
 * prepared context. Children read their group's entry and never the live settings, so a setting
 * changed mid-run cannot make the segments of one group differ in steps or in the model path. It is
 * a closed object with no file, path or weight name, and a fallback is the closed member `standard`.
 */
export type ManagedGenerationAcceleration = Readonly<
  Partial<Record<ModeFamily, GroupAcceleration>>
>;

/** The model groups, in the one order the record is written in. */
export const MODEL_GROUPS: readonly ModeFamily[] = Object.freeze([
  "image_to_video",
  "reference_to_video",
]);

function parseGroupAcceleration(value: unknown): GroupAcceleration | undefined {
  if (!isRecord(value) || Object.keys(value).sort().join(",") !== "mode,steps")
    return undefined;
  const { mode, steps } = value;
  if (
    (mode !== "lightning" && mode !== "standard") ||
    typeof steps !== "number" ||
    !Number.isInteger(steps) ||
    steps < GENERATION_STEPS_MIN ||
    steps > GENERATION_STEPS_MAX
  )
    return undefined;
  return Object.freeze({ mode, steps });
}

/**
 * Decode the closed wire or intent object, or `undefined` for any other shape. Nothing is coerced:
 * a string step count, a fractional one, an out-of-range one, an extra key or an unknown group is
 * refused whole, because this value decides what every child of a parent is queued with.
 *
 * IMPORTANT: the result is rebuilt in `MODEL_GROUPS` order. The child check compares serialized
 * records, so two equal values must serialize the same whatever order they arrived in.
 */
export function parseManagedGenerationAcceleration(
  value: unknown,
): ManagedGenerationAcceleration | undefined {
  if (!isRecord(value)) return undefined;
  const keys = Object.keys(value);
  if (
    keys.length === 0 ||
    keys.some((key) => !MODEL_GROUPS.includes(key as ModeFamily))
  )
    return undefined;
  const result: Partial<Record<ModeFamily, GroupAcceleration>> = {};
  for (const group of MODEL_GROUPS) {
    if (!keys.includes(group)) continue;
    const entry = parseGroupAcceleration(value[group]);
    if (entry === undefined) return undefined;
    result[group] = entry;
  }
  return Object.freeze(result);
}

/** The request a child runs with: its group's authorized entry, never the live settings. */
export function authorizedRequestOf(
  entry: GroupAcceleration,
): FastGenerationRequest {
  return { source: "authorized", mode: entry.mode, steps: entry.steps };
}

/** What Start knows about one task mode the plan uses. */
export type ManagedFamilyAvailability = Readonly<{
  /** The host's Lightning LoRA status for the mode; `undefined` when no profile was read. */
  turbo: GenerationTurboLoraStatus | undefined;
  /** Whether the mode's template has the Lightning switch structure. */
  hasSwitch: boolean;
}>;

export type ManagedGenerationDecision = Readonly<{
  acceleration: ManagedGenerationAcceleration;
  /** Why a group is not on fast generation although the setting is on; absent groups need none. */
  notices: Readonly<Partial<Record<ModeFamily, FastGenerationNotice>>>;
}>;

/**
 * Start's decision for a whole managed sequence, one group at a time.
 *
 * `groups` names every group the plan's children run, each with what the host says about its task
 * modes (nothing is asked while fast generation is off). A group is Lightning, at its accelerated
 * count, only when the setting is on, every one of its modes can supply the Lightning LoRA and every
 * one of their templates has the switch. Anything less is `standard` at the normal-mode count: a
 * missing piece of fast generation never blocks Start, and never moves the other group. An unknown
 * LoRA status counts as available, as it does on the status line; a Lightning child whose slot then
 * does not resolve is refused at its own compile (`fast_generation_child_mismatch`).
 */
export function decideManagedGenerationAcceleration(
  settings: GenerationStepSettings,
  groups: Readonly<
    Partial<Record<ModeFamily, readonly ManagedFamilyAvailability[]>>
  >,
): ManagedGenerationDecision {
  const acceleration: Partial<Record<ModeFamily, GroupAcceleration>> = {};
  const notices: Partial<Record<ModeFamily, FastGenerationNotice>> = {};
  for (const group of MODEL_GROUPS) {
    const modes = groups[group];
    if (modes === undefined) continue;
    let notice: FastGenerationNotice | undefined;
    if (settings.fastGeneration) {
      // The switch is judged before the LoRA: a group without it runs at the template's own count,
      // so it must not be reported as running the normal-mode count for want of a file.
      if (modes.length === 0 || modes.some((mode) => !mode.hasSwitch))
        notice = "fast_generation_unavailable";
      else if (
        modes.some(
          (mode) =>
            mode.turbo !== undefined &&
            !turboLoraResolves({ turboLora: mode.turbo }),
        )
      )
        notice = "fast_generation_lora_missing";
    }
    if (notice !== undefined) notices[group] = notice;
    acceleration[group] = Object.freeze(
      settings.fastGeneration && notice === undefined
        ? { mode: "lightning", steps: settings.lightningSteps[group] }
        : { mode: "standard", steps: settings.normalSteps },
    );
  }
  return Object.freeze({
    acceleration: Object.freeze(acceleration),
    notices: Object.freeze(notices),
  });
}

/**
 * What the status line says before a run, from the stored settings and the host's Lightning LoRA
 * status for the selected mode. `steps` is the count that path asks for: the model group's
 * accelerated count when `on`, else the normal-mode count. `unavailable` carries the one notice that
 * can be known before a run; the other, a template without the switch, is known only to a run.
 */
export type FastGenerationStatusLine = Readonly<
  | { kind: "on"; steps: number }
  | { kind: "off"; steps: number }
  | {
      kind: "unavailable";
      steps: number;
      notice: "fast_generation_lora_missing";
    }
>;

/**
 * The line for the next run.
 *
 * CRITICAL: `turbo` is `undefined` when the host's profile has not been read, and that is
 * not a verdict. Reading it as "absent" would put a warning in front of a user whose host has the
 * LoRA, and would do so exactly when the profile read failed, so the line stays on and the run
 * itself reports what it got. A line is never a gate: Execute and Start are enabled whatever it
 * says.
 */
export function fastGenerationStatusLine(
  settings: GenerationStepSettings,
  family: ModeFamily,
  turbo: GenerationTurboLoraStatus | undefined,
): FastGenerationStatusLine {
  const steps = settings.normalSteps;
  if (!settings.fastGeneration) return { kind: "off", steps };
  if (turbo !== undefined && !turboLoraResolves({ turboLora: turbo }))
    return {
      kind: "unavailable",
      steps,
      notice: "fast_generation_lora_missing",
    };
  return { kind: "on", steps: settings.lightningSteps[family] };
}

/**
 * The notice to show beside the line.
 *
 * Once a run has reported, its own outcome is the truth about what the run got, including the
 * notice only a run can know, so it replaces the one the line would have predicted. Before any run
 * the line's own notice, if it has one, is shown.
 */
export function fastGenerationNoticeToShow(
  line: FastGenerationStatusLine,
  run: FastGenerationOutcome | undefined,
): FastGenerationNotice | null {
  if (run !== undefined)
    return run.mode === "standard" ? (run.notice ?? null) : null;
  return line.kind === "unavailable" ? line.notice : null;
}
