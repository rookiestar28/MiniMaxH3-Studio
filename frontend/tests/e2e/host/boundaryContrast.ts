// Contrast judgement of the supplied-host layout matrix (planner ruling REPLY-2197). The page reports
// computed style strings; everything that decides runs here, so an offline test can prove it fails.

/** Controls drawn by a raised face and a shadow ring: their transparent border is not their edge. */
export const RAISED_CONTROL_SELECTORS = [
  ".h3c :is(button, select):not([data-h3-plain])",
] as const;

/**
 * Transparent edges that are a drawn face, not a judged control: the face sits on the ::before of a
 * `data-h3-plain` button's box (the D6 technique), which the judged samples never include.
 */
export const DRAWN_FACE_SELECTORS = [
  ".h3c .h3-nle-open > .h3-nle-launcher > button::before",
] as const;

/** Cards lifted off the base plate by one theme shadow instead of a border (, boards 02 to 04). */
export const LIFTED_CARD_SELECTORS = [
  ".h3c .h3-status-card",
  ".h3c .h3sp, .h3c .h3-context-actions",
  ".h3-app-mode-form",
] as const;

export type EdgeSample = Readonly<{
  borderColor: string;
  borderWidth: number;
  borderStyle: string;
  backgroundColor: string;
  /** Background colours of the ancestors, the parent first. */
  surface: string[];
}>;

export type SectionSample = EdgeSample &
  Readonly<{ name: string; lifted: boolean }>;

export type ControlSample = EdgeSample &
  Readonly<{
    name: string;
    raised: boolean;
    disabled: boolean;
    backgroundImage: string;
    textColor: string;
    /** A drop-down draws its chevron in `backgroundImage`. */
    chevron: boolean;
    /** The colour of an icon child, or null when the control has none. */
    markColor: string | null;
    /** The outline while the control holds keyboard focus. */
    outlineColor: string;
    outlineStyle: string;
    outlineWidth: number;
  }>;

export type BoundarySamples = Readonly<{
  section: SectionSample | null;
  controls: ControlSample[];
}>;

export type BoundaryRatio = Readonly<{
  name: string;
  kind: "section" | "boundary" | "text" | "mark" | "focus";
  ratio: number | null;
  /** The least ratio required, or null when the value is only recorded. */
  gate: number | null;
}>;

export type BoundaryJudgement = Readonly<{
  ratios: readonly BoundaryRatio[];
  failures: readonly string[];
}>;

type Rgba = readonly [number, number, number, number];

export function parseColor(value: string): Rgba {
  const numbers = value.match(/-?(?:\d+\.?\d*|\.\d+)(?:e-?\d+)?/g)?.map(Number);
  const unit = value.startsWith("color(srgb") ? 1 : 255;
  if (
    !(value.startsWith("color(srgb") || value.startsWith("rgb")) ||
    numbers === undefined ||
    numbers.length < 3
  )
    throw new Error(`computed colour is unavailable: ${value.slice(0, 40)}`);
  return [
    numbers[0] / unit,
    numbers[1] / unit,
    numbers[2] / unit,
    numbers[3] ?? 1,
  ];
}

// IMPORTANT: never drop alpha. A transparent border read without it is black, and black on a dark
// face is a plausible-looking ratio for an edge that is not drawn.
function over(top: Rgba, bottom: Rgba): Rgba {
  const channel = (index: 0 | 1 | 2) =>
    top[index] * top[3] + bottom[index] * (1 - top[3]);
  return [channel(0), channel(1), channel(2), 1];
}

/** What a viewer sees behind an element; the canvas under everything is white. */
function surfaceOf(layers: readonly string[]): Rgba {
  return layers.reduceRight<Rgba>(
    (below, layer) => over(parseColor(layer), below),
    [1, 1, 1, 1],
  );
}

function luminance(color: Rgba): number {
  const [red, green, blue] = [color[0], color[1], color[2]].map((channel) =>
    channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4,
  );
  return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
}

export function contrast(left: Rgba, right: Rgba): number {
  const [high, low] = [luminance(left), luminance(right)].sort((a, b) => b - a);
  return (high + 0.05) / (low + 0.05);
}

const drawsBorder = (sample: EdgeSample): boolean =>
  sample.borderWidth > 0 &&
  !["none", "hidden"].includes(sample.borderStyle) &&
  parseColor(sample.borderColor)[3] > 0;

/** Every face the control's text and marks can sit on: each gradient stop, else its colour. */
function faces(sample: ControlSample, behind: Rgba): readonly Rgba[] {
  const own = over(parseColor(sample.backgroundColor), behind);
  const stops =
    sample.backgroundImage
      .replace(/url\((?:"(?:[^"\\]|\\.)*"|[^)]*)\)/g, "")
      .match(/rgba?\([^)]*\)|color\(srgb[^)]*\)/g) ?? [];
  return stops.length === 0
    ? [own]
    : stops.map((stop) => over(parseColor(stop), own));
}

const worst = (color: string, against: readonly Rgba[]): number =>
  Math.min(
    ...against.map((face) => contrast(over(parseColor(color), face), face)),
  );

export function chevronColor(backgroundImage: string): string | null {
  const hex = /stroke=\\?['"]?(?:%23|#)([0-9a-fA-F]{6})/.exec(
    backgroundImage,
  )?.[1];
  if (hex === undefined) return null;
  const channel = (at: number) => Number.parseInt(hex.slice(at, at + 2), 16);
  return `rgb(${channel(0)}, ${channel(2)}, ${channel(4)})`;
}

export function judgeBoundaries(samples: BoundarySamples): BoundaryJudgement {
  const ratios: BoundaryRatio[] = [];
  const failures: string[] = [];
  const note = (
    name: string,
    kind: BoundaryRatio["kind"],
    ratio: number | null,
    gate: number | null,
  ) => {
    ratios.push({ name, kind, ratio, gate });
    if (gate !== null && (ratio === null || ratio < gate))
      failures.push(
        `${name} ${kind} ${ratio?.toFixed(2) ?? "absent"} < ${gate}`,
      );
  };

  const { section, controls } = samples;
  if (section === null) failures.push("the App Mode section is absent");
  else {
    const behind = surfaceOf(section.surface);
    const own = over(parseColor(section.backgroundColor), behind);
    note(
      section.name,
      "section",
      contrast(over(parseColor(section.borderColor), own), behind),
      section.lifted ? null : 3,
    );
  }
  if (!controls.some((control) => control.raised))
    failures.push("no raised control was measured");
  for (const control of controls) {
    const behind = surfaceOf(control.surface);
    const own = over(parseColor(control.backgroundColor), behind);
    const boundary = contrast(over(parseColor(control.borderColor), own), own);
    if (!control.raised) {
      note(control.name, "boundary", boundary, drawsBorder(control) ? 3 : null);
      continue;
    }
    note(control.name, "boundary", boundary, null);
    const against = faces(control, behind);
    // An inactive control is exempt (WCAG 1.4.3, 1.4.11); its ratio is still recorded.
    const live = !control.disabled;
    note(
      control.name,
      "text",
      worst(control.textColor, against),
      live ? 4.5 : null,
    );
    const mark = control.chevron
      ? chevronColor(control.backgroundImage)
      : control.markColor;
    if (control.chevron || mark !== null)
      note(
        control.name,
        "mark",
        mark === null ? null : worst(mark, against),
        live ? 3 : null,
      );
    if (live)
      note(
        control.name,
        "focus",
        control.outlineStyle === "none" || control.outlineWidth <= 0
          ? null
          : worst(control.outlineColor, [behind]),
        3,
      );
  }
  return { ratios, failures };
}

/** The selectors of the style rules whose declarations match, in sheet order. */
export function ruleSelectors(css: string, declaration: RegExp): string[] {
  const found: string[] = [];
  const bare = css.replace(/\/\*[\s\S]*?\*\//g, "");
  for (const match of bare.matchAll(/([^{}]+)\{([^{}]*)\}/g))
    if (declaration.test(match[2]))
      found.push(match[1].trim().replace(/\s+/g, " "));
  return found;
}

export const liftedCardRules = (css: string): string[] =>
  ruleSelectors(css, /box-shadow:\s*var\(--h3-card-shadow\)\s*(?:;|$)/);

export const raisedControlRules = (css: string): string[] =>
  ruleSelectors(
    css,
    /(?:^|;)\s*border:\s*1px solid transparent\s*(?:;|$)/,
  ).filter((selector) =>
    /(?<![-\w.#[])(?:button|select)(?![-\w])/.test(selector),
  );
