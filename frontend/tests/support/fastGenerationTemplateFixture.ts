// Hermetic templates for fast generation. Any harness can run the real App Mode route on a template
// that supports fast generation, or on one that lacks a piece of it, without a host and without a
// weight: the Lightning switch is wired to the direct turbo loader the asset resolver already finds,
// so the resolver sees exactly one loader of that type and the locator finds exactly one structure.
import type { ModeFamily } from "../../src/host/templateGraphTopology";
import { familySpecs } from "./officialAssetInventoryFixture";

type Json = Record<string, any>;

/** The ids the structure takes; templates of the hermetic corpus stay far below them. */
export const LIGHTNING_NODE_IDS = {
  boolean: 5002,
  modelSwitch: 5003,
  guider: 5004,
  fullInt: 5005,
  fastInt: 5006,
  stepsSwitch: 5007,
  scheduler: 5008,
} as const;

/** The first id a direct loader takes, in the manifest's slot order. */
const LOADER_BASE_ID = 200;

const TURBO_SLOT: Readonly<Record<ModeFamily, string>> = Object.freeze({
  image_to_video: "image_turbo_lora",
  reference_to_video: "reference_turbo_lora",
});

/** The id of the direct loader a family's turbo slot resolves to once `withDirectLoaders` ran. */
export function turboLoaderId(family: ModeFamily): number {
  const index = familySpecs(family).findIndex(
    (spec) => spec.slot === TURBO_SLOT[family],
  );
  if (index < 0) throw new Error("fixture manifest drift");
  return LOADER_BASE_ID + index;
}

/**
 * One direct loader per slot of the family, the shape the asset resolver recognizes. `only` keeps the
 * slots it names: a template that already carries its own loaders (the sequence templates have a CLIP
 * and a VAE loader) must not get a second one of those types, which the splice would then meet.
 */
export function withDirectLoaders(
  template: Json,
  family: ModeFamily,
  options: { only?: readonly string[] } = {},
): Json {
  const nodes = template.nodes as Json[];
  for (const [index, spec] of familySpecs(family).entries()) {
    if (options.only !== undefined && !options.only.includes(spec.slot))
      continue;
    nodes.push({
      id: LOADER_BASE_ID + index,
      type: spec.loaderType,
      inputs: [{ name: spec.widgetName, type: "COMBO" }],
      widgets_values: [spec.templateDefault],
      widgets_values_named: { [spec.widgetName]: spec.templateDefault },
    });
  }
  template.last_node_id = Math.max(Number(template.last_node_id), 5100);
  return template;
}

/** Only the family's turbo LoRA loader, for a template that already has every other loader it needs. */
export function withTurboLoader(template: Json, family: ModeFamily): Json {
  return withDirectLoaders(template, family, { only: [TURBO_SLOT[family]] });
}

/**
 * The template's own Lightning switch: a Boolean that, when true, takes the turbo LoRA onto the
 * guider's model path and the fast step count into the scheduler. The template ships it off; the
 * route writes the Boolean and the fast step value and nothing else.
 */
export function withLightningStructure(
  template: Json,
  family: ModeFamily,
  options: { enabled?: boolean } = {},
): Json {
  const ids = LIGHTNING_NODE_IDS;
  const nodes = template.nodes as Json[];
  const lora = nodes.find((node) => node.id === turboLoaderId(family));
  if (lora === undefined)
    throw new Error(
      "the turbo loader is missing; add the direct loaders first",
    );
  lora.inputs = [
    ...(lora.inputs as Json[]),
    { name: "model", type: "MODEL", link: null },
  ];
  lora.outputs = [{ name: "MODEL", type: "MODEL", links: [5001] }];
  const switchInputs = (type: string, a: number, b: number, c: number) => [
    { name: "on_false", type, link: a },
    { name: "on_true", type, link: b },
    { name: "switch", type: "BOOLEAN", link: c },
  ];
  nodes.push(
    {
      id: ids.boolean,
      type: "PrimitiveBoolean",
      inputs: [],
      outputs: [{ name: "BOOLEAN", type: "BOOLEAN", links: [5002, 5006] }],
      widgets_values: [options.enabled === true],
      widgets_values_named: { value: options.enabled === true },
    },
    {
      id: ids.modelSwitch,
      type: "ComfySwitchNode",
      inputs: switchInputs("MODEL", 0, 5001, 5002),
      outputs: [{ name: "output", type: "MODEL", links: [5003] }],
      widgets_values: [false],
    },
    {
      id: ids.guider,
      type: "BasicGuider",
      inputs: [
        { name: "model", type: "MODEL", link: 5003 },
        { name: "conditioning", type: "CONDITIONING", link: null },
      ],
      outputs: [{ name: "GUIDER", type: "GUIDER", links: [] }],
    },
    {
      id: ids.fullInt,
      type: "PrimitiveInt",
      inputs: [],
      outputs: [{ name: "INT", type: "INT", links: [5004] }],
      widgets_values: [20, "fixed"],
      widgets_values_named: { value: 20, fixed: "fixed" },
    },
    {
      id: ids.fastInt,
      type: "PrimitiveInt",
      inputs: [],
      outputs: [{ name: "INT", type: "INT", links: [5005] }],
      widgets_values: [4, "fixed"],
      widgets_values_named: { value: 4, fixed: "fixed" },
    },
    {
      id: ids.stepsSwitch,
      type: "ComfySwitchNode",
      inputs: switchInputs("INT", 5004, 5005, 5006),
      outputs: [{ name: "output", type: "INT", links: [5007] }],
      widgets_values: [false],
    },
    {
      id: ids.scheduler,
      type: "BasicScheduler",
      inputs: [
        { name: "steps", type: "INT", widget: { name: "steps" }, link: 5007 },
      ],
      outputs: [{ name: "SIGMAS", type: "SIGMAS", links: [] }],
      widgets_values: ["simple", 20, 1],
    },
  );
  (template.links as unknown[]).push(
    [5001, lora.id, 0, ids.modelSwitch, 1, "MODEL"],
    [5002, ids.boolean, 0, ids.modelSwitch, 2, "BOOLEAN"],
    [5003, ids.modelSwitch, 0, ids.guider, 0, "MODEL"],
    [5004, ids.fullInt, 0, ids.stepsSwitch, 0, "INT"],
    [5005, ids.fastInt, 0, ids.stepsSwitch, 1, "INT"],
    [5006, ids.boolean, 0, ids.stepsSwitch, 2, "BOOLEAN"],
    [5007, ids.stepsSwitch, 0, ids.scheduler, 0, "INT"],
  );
  template.last_node_id = Math.max(Number(template.last_node_id), 5100);
  template.last_link_id = Math.max(Number(template.last_link_id), 5100);
  return template;
}
