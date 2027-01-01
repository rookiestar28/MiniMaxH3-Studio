/**
 * The text-surface rules, as the plan's gates A1, A2 and A8 state them: four aliases and one block
 * of classes built only from the shipped tokens (no colour literal, no item code in a name), every
 * pair the new plates introduce measured in both themes, and the legacy field rule reduced to what
 * it still has to do.
 *
 * The plates are drawn on opaque surface tokens, so each pair is measured opaque; the plan also
 * asks for each at the panel alpha over black and over white (the method of
 * `sidebarVisualSystem.test.ts`), which bounds the pair where a plate sits on a translucent panel.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const css = readFileSync(join(process.cwd(), "src/styles/tokens.css"), "utf8");
const declarations = css.replace(/\/\*[\s\S]*?\*\//g, "");

const LIGHT_SELECTOR = '.h3c[data-theme="light"]';
const darkBlock = declarations.slice(0, declarations.indexOf(LIGHT_SELECTOR));
const lightBlock = declarations.slice(
  declarations.indexOf(LIGHT_SELECTOR),
  declarations.indexOf(".h3n {"),
);

// CRITICAL: an anchor must be text the public projection keeps. The projection rewrites item codes out of
// comments, so the opening comment of this block names its plan item in parentheses in the source tree and
// does not in the public tree. An anchor that quoted that item code found nothing in the public tree: `block`
// became "" and the public CI failed five tests that the source tree passed. Quote no item code, document
// name or owner note in an anchor, and keep every anchor unique so that a second comment that begins the
// same way cannot take its place.
const BLOCK_START = "/* The text-surface rules";
const BLOCK_END = ".h3c .h3-icon-group {";

/** The text between two anchors; an anchor that is missing, or occurs twice, is an error that names it. */
function between(sheet: string, start: string, end: string): string {
  for (const anchor of [start, end]) {
    const found = sheet.split(anchor).length - 1;
    if (found !== 1)
      throw new Error(
        `tokens.css holds ${found} copies of the anchor ${JSON.stringify(anchor)}; the text-surface block needs exactly one`,
      );
  }
  const from = sheet.indexOf(start);
  const to = sheet.indexOf(end);
  if (to <= from)
    throw new Error(
      `the anchor ${JSON.stringify(end)} comes before ${JSON.stringify(start)} in tokens.css`,
    );
  return sheet.slice(from, to);
}

const block = between(css, BLOCK_START, BLOCK_END);

function literal(source: string, name: string): string | undefined {
  return source.match(new RegExp(`${name}:\\s*(#[0-9a-fA-F]{6})\\s*;`))?.[1];
}

function token(source: string, name: string): string {
  const value = literal(source, name) ?? literal(darkBlock, name);
  if (value === undefined) throw new Error(`no literal for ${name}`);
  return value;
}

const linear = (channel: number) =>
  channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;

const channels = (hex: string) =>
  [1, 3, 5].map(
    (index) => Number.parseInt(hex.slice(index, index + 2), 16) / 255,
  );

function luminanceOf(rgb: readonly number[]): number {
  const [r, g, b] = rgb.map(linear);
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}

function contrastOf(a: readonly number[], b: readonly number[]): number {
  const [x, y] = [luminanceOf(a), luminanceOf(b)];
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}

/** `color-mix(in srgb, tone share, base)`: the share of the tone, interpolated in gamma space. */
function mix(tone: string, share: number, base: string): number[] {
  const [t, b] = [channels(tone), channels(base)];
  return t.map((channel, index) => share * channel + (1 - share) * b[index]!);
}

const PALETTES = [
  ["dark", darkBlock],
  ["light", lightBlock],
] as const;

const TEXT_FLOOR = 4.5;
const MARK_FLOOR = 3;

describe("the text-surface block (gate A1)", () => {
  it("declares its four aliases once, each reading a shipped token", () => {
    const aliases: Record<string, string> = {
      "--h3-readout-fill": "var(--h3-surface-2)",
      "--h3-readout-edge": "var(--h3-line-subtle)",
      // Set per tone: the notice rule reads the tone of its own `data-tone`.
      "--h3-notice-tint":
        "color-mix(in srgb, var(--h3-notice-tone) 12%, var(--h3-surface-1))",
      "--h3-text-measure": "62ch",
    };
    const squeezed = (value: string) => value.replace(/\s+/g, "");
    for (const [name, value] of Object.entries(aliases)) {
      const found = [
        ...declarations.matchAll(new RegExp(`${name}:\\s*([^;]+);`, "g")),
      ];
      expect(found, name).toHaveLength(1);
      expect(squeezed(found[0]![1]!), name).toBe(squeezed(value));
    }
  });

  it("is built from tokens only: no colour literal, no item code in a name", () => {
    const body = block.replace(/\/\*[\s\S]*?\*\//g, "");
    // Fails closed: a locator that found nothing must not pass the checks below.
    expect(block.length).toBeGreaterThan(0);
    expect(body.length).toBeGreaterThan(1000);
    expect(body).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
    expect(body).not.toMatch(/\brgba?\(|\bhsla?\(/);
    expect(body).not.toMatch(/\.h3[a-z-]*m\d{2}-\d{2}/i);
    expect(body).not.toMatch(/!important/);
  });

  it("styles every class the primitives render", () => {
    for (const name of [
      "h3-text",
      "h3-text-heading",
      "h3-hint",
      "h3-text-section",
      "h3-field-group",
      "h3-field-row",
      "h3-readout",
      "h3-readout-label",
      "h3-readout-value",
      "h3-readout-line",
      "h3-clamp",
      "h3-disclosure",
      "h3-notice",
      "h3-notice-mark",
      "h3-notice-body",
      "h3-join-mark",
      "h3-seg-list",
      "h3-seg-card",
      "h3-seg-title",
      "h3-seg-join",
    ])
      expect(block, name).toMatch(new RegExp(`\\.${name}(?![\\w-])`));
  });

  it("draws every plate with a border and no shadow", () => {
    // Forced colors and reduced transparency keep a border; a shadow could not replace it.
    for (const match of block.matchAll(/box-shadow:\s*([^;]+);/g))
      expect(match[1]!.trim()).toBe("none");
    for (const name of [
      "h3-field-group",
      "h3-readout",
      "h3-notice",
      "h3-seg-card",
    ])
      expect(block, name).toMatch(
        new RegExp(`\\.h3c \\.${name} \\{[^}]*border: 1px solid`),
      );
  });

  it("keeps a visible edge when forced colors remove the shadows", () => {
    expect(block).toMatch(
      /@media \(forced-colors: active\)\s*\{[^}]*\.h3-notice[^}]*\.h3-seg-card[^}]*border-color:\s*CanvasText/,
    );
    // The nested plate keeps its (transparent) border so forced colors can still draw it.
    expect(block).toMatch(
      /\.h3-seg-card \.h3-readout\s*\{\s*border-color:\s*transparent/,
    );
  });

  it("gives the join button a 44 px hit box around its 32 px face", () => {
    // The layout itself is measured in the browser; this holds the rule the measurement relies on.
    expect(block).toMatch(
      /\.h3c \.h3-seg-join button \{\s*position: relative;/,
    );
    expect(block).toMatch(
      /\.h3c \.h3-seg-join button::after \{\s*position: absolute;\s*inset: -7px -1px;\s*content: "";/,
    );
  });

  it("never animates the clamp or its toggle", () => {
    // Prose may say so; only declarations count.
    const body = block.replace(/\/\*[\s\S]*?\*\//g, "");
    expect(body).not.toMatch(/transition|animation|@keyframes/);
  });
});

const NOTICE_TONES = ["ok", "info", "warn", "danger"] as const;

const noticeShare = () =>
  Number.parseFloat(
    /--h3-notice-tint:\s*color-mix\(\s*in srgb,\s*var\(--h3-notice-tone\)\s*([0-9.]+)%/.exec(
      declarations,
    )![1]!,
  ) / 100;

/** The lower ratio over a black and a white backdrop; 1 when the ink falls between the two. */
function worstComposite(ink: number[], plate: number[], alpha: number): number {
  const inked = luminanceOf(ink);
  const [low, high] = [0, 1].map((backdrop) =>
    luminanceOf(
      plate.map((channel) => alpha * channel + (1 - alpha) * backdrop),
    ),
  );
  if (low! <= inked && inked <= high!) return 1;
  const ratio = (other: number) =>
    (Math.max(inked, other) + 0.05) / (Math.min(inked, other) + 0.05);
  return Math.min(ratio(low!), ratio(high!));
}

describe("the pairs the new plates introduce (gate A2)", () => {
  it.each(PALETTES)(
    "every pair holds at the panel alpha over black and white (%s)",
    (_name, source) => {
      const alpha =
        Number.parseFloat(/--h3-panel-alpha:\s*([0-9.]+)%/.exec(source)![1]!) /
        100;
      expect(alpha).toBeLessThan(1);
      const at = (ink: string, plate: number[]) =>
        worstComposite(channels(token(source, ink)), plate, alpha);
      const surface = (level: number) =>
        channels(token(source, `--h3-surface-${level}`));
      for (const [ink, level] of [
        ["--h3-text-primary", 2],
        ["--h3-text-body", 2],
        ["--h3-text-dim", 2],
        ["--h3-text-dim", 1],
        ["--h3-text-body", 1],
        ["--h3-accent-ink", 1],
        ["--h3-accent-ink", 2],
        ["--h3-hint-ink", 1],
        ["--h3-hint-ink", 2],
        ["--h3-danger-ink", 1],
        ["--h3-text-primary", 3],
      ] as const)
        expect(
          at(ink, surface(level)),
          `${ink} on surface ${level}`,
        ).toBeGreaterThanOrEqual(TEXT_FLOOR);
      for (const tone of NOTICE_TONES) {
        const colour = token(source, `--h3-tone-${tone}`);
        const plate = mix(
          colour,
          noticeShare(),
          token(source, "--h3-surface-1"),
        );
        expect(
          at("--h3-text-body", plate),
          `body on the ${tone} plate`,
        ).toBeGreaterThanOrEqual(TEXT_FLOOR);
        expect(
          at("--h3-text-primary", plate),
          `heading on the ${tone} plate`,
        ).toBeGreaterThanOrEqual(TEXT_FLOOR);
        expect(
          worstComposite(channels(colour), plate, alpha),
          `the ${tone} mark`,
        ).toBeGreaterThanOrEqual(MARK_FLOOR);
      }
    },
  );

  it.each(PALETTES)(
    "text on the display plate and the card clears 4.5:1 (%s)",
    (_name, source) => {
      const plate = channels(token(source, "--h3-surface-2"));
      const card = channels(token(source, "--h3-surface-1"));
      const well = channels(token(source, "--h3-surface-3"));
      for (const foreground of [
        "--h3-text-primary",
        "--h3-text-body",
        "--h3-text-dim",
        "--h3-accent-ink",
        "--h3-hint-ink",
      ]) {
        const ink = channels(token(source, foreground));
        expect(
          contrastOf(ink, plate),
          `${foreground} on the display plate`,
        ).toBeGreaterThanOrEqual(TEXT_FLOOR);
        expect(
          contrastOf(ink, card),
          `${foreground} on the card`,
        ).toBeGreaterThanOrEqual(TEXT_FLOOR);
      }
      expect(
        contrastOf(channels(token(source, "--h3-text-primary")), well),
      ).toBeGreaterThanOrEqual(TEXT_FLOOR);
      expect(
        contrastOf(channels(token(source, "--h3-danger-ink")), card),
      ).toBeGreaterThanOrEqual(TEXT_FLOOR);
    },
  );

  it.each(PALETTES)(
    "a notice reads 4.5:1 and its mark 3:1 on every tone (%s)",
    (_name, source) => {
      const tint = noticeShare();
      const card = token(source, "--h3-surface-1");
      for (const tone of NOTICE_TONES) {
        const toneColour = token(source, `--h3-tone-${tone}`);
        const plate = mix(toneColour, tint, card);
        const body = channels(token(source, "--h3-text-body"));
        expect(
          contrastOf(body, plate),
          `body text on the ${tone} plate`,
        ).toBeGreaterThanOrEqual(TEXT_FLOOR);
        const heading = channels(token(source, "--h3-text-primary"));
        expect(
          contrastOf(heading, plate),
          `heading on the ${tone} plate`,
        ).toBeGreaterThanOrEqual(TEXT_FLOOR);
        expect(
          contrastOf(channels(toneColour), plate),
          `the ${tone} mark`,
        ).toBeGreaterThanOrEqual(MARK_FLOOR);
      }
    },
  );

  it("measures the figures the plan records for the display plate", () => {
    expect(
      contrastOf(
        channels(token(darkBlock, "--h3-text-dim")),
        channels(token(darkBlock, "--h3-surface-2")),
      ),
    ).toBeCloseTo(5.64, 1);
    expect(
      contrastOf(
        channels(token(lightBlock, "--h3-text-dim")),
        channels(token(lightBlock, "--h3-surface-2")),
      ),
    ).toBeCloseTo(6.45, 1);
  });
});

describe("the field rule after the legacy block was split (gate A8)", () => {
  it("leaves the shared block with size only, and the checkbox and radio their old face", () => {
    const shared = /\.h3c input,\s*\.h3c textarea\s*\{([^}]*)\}/.exec(
      declarations,
    );
    expect(shared).not.toBeNull();
    const body = shared![1]!;
    for (const property of ["width", "min-width", "padding"])
      expect(body, property).toMatch(new RegExp(`${property}:`));
    for (const property of ["border", "background", "color", "font"])
      expect(body, property).not.toMatch(
        new RegExp(`(^|[;\\s])${property}[a-z-]*:`),
      );
    const face =
      /\.h3c input:where\(\[type="checkbox"\], \[type="radio"\]\)\s*\{([^}]*)\}/.exec(
        declarations,
      );
    expect(face, "the checkbox and radio keep their face").not.toBeNull();
    expect(face![1]).toContain("var(--h3-control)");
  });

  it("keeps the well rule that draws every other field, and the textarea floor", () => {
    expect(declarations).toMatch(
      /\.h3c :is\(input:not\(\[type="checkbox"\]\):not\(\[type="radio"\]\), textarea\)\s*\{[^}]*var\(--h3-well\)/,
    );
    expect(declarations).toMatch(/\.h3c textarea\s*\{[^}]*min-height:\s*10rem/);
  });
});

describe("the rest of the sidebar", () => {
  // The retirement test below reads a closed list of selectors, so it passed with a side-ruled
  // notice that nobody had listed. This one reads every side border in the sheet. Each of the
  // entries is the rail of a card or of a row, never the frame of a message.
  it("gives a side border to no rule but these rails", () => {
    const railed = [...declarations.matchAll(/([^{}]+)\{([^{}]*)\}/g)]
      .filter(([, , body]) =>
        /border-(left|inline-start)[a-z-]*\s*:/.test(body!),
      )
      .map(([, selector]) => selector!.trim().replace(/\s+/g, " "));
    expect(railed).toEqual([
      ".h3-app-stage-card",
      ".h3p-pr > li",
      '.h3p-pr > li[data-proposal-state="unavailable"], .h3p-pr > li[data-proposal-state="stale"]',
      ".h3p-s > li",
      ".h3p-s > li[data-selected]",
      ".h3p-s > li[data-edit-target]",
    ]);
  });

  it("leaves no side-rule callout and no orphaned rule behind", () => {
    for (const selector of [
      ".h3-context-error",
      ".h3-proposal",
      ".h3-app-mode-source-blocker",
      ".h3-app-mode-connect-guidance",
      ".h3-app-mode-status",
      ".h3-context-capability",
      ".h3-context-workspace-notice",
      ".h3s-pv-rejection",
      ".h3s-pv-diagnostic",
    ])
      expect(declarations, selector).not.toMatch(
        new RegExp(`\\${selector}(?![\\w-])`),
      );
    expect(declarations).not.toMatch(
      /\.h3-(?:audit-list|diagnostics) li\s*[,{][^}]*border-left/,
    );
  });

  // Their own rules are retired, so a use without a tier class silently takes the colour and weight
  // of whatever holds it (a form label's 500 body text, on the soundtrack refusal).
  it.each([
    [
      "h3-hint",
      /h3-(?:reference-guidance|reference-counter|transaction-guidance)/,
    ],
    ["h3-hint", /h3-(?:app-mode-connect-guidance|context-capability)/],
    ["h3-text", /h3-app-mode-existing/],
  ])("gives every use of a retired text class its %s tier", (tier, retired) => {
    const uses = [
      "CanvasSourceGuidance",
      "H3Sidebar",
      "ReferenceSourcePicker",
      "TransactionTransparencyPanel",
    ].flatMap((name) =>
      Array.from(
        readFileSync(
          join(process.cwd(), `src/components/${name}.tsx`),
          "utf8",
        ).matchAll(/className="([^"]*)"/g),
        (match) => match[1]!,
      ).filter((classes) => retired.test(classes)),
    );
    expect(uses.length).toBeGreaterThan(0);
    for (const classes of uses) expect(classes.split(" ")).toContain(tier);
  });

  // A plate on a level-2 backdrop takes level 3: its own level-2 fill would be no step at all.
  it("lifts a display box off the level-2 backdrops it sits on", () => {
    expect(declarations.replace(/\s+/g, " ")).toContain(
      ".h3c :is(.h3-app-mode-form, .h3sp, .h3-nle-media-tools) .h3-readout, " +
        ".h3c .h3p-l > section:is(:nth-child(3), :nth-child(4)) .h3p-kv > div " +
        "{ background: var(--h3-surface-3); }",
    );
  });

  it.each(PALETTES)(
    "keeps that plate a step off each level-2 card, and readable (%s)",
    (_name, source) => {
      const workspace = readFileSync(
        join(process.cwd(), "src/components/nle/nleWorkspace.css"),
        "utf8",
      );
      const sheets = `${declarations}\n${workspace.replace(/\/\*[\s\S]*?\*\//g, "")}`;
      // The opaque surface token a fill comes down to, following `var()` through the aliases.
      const surfaceUnder = (selector: string): string => {
        let value = [...sheets.matchAll(/([^{}]+)\{([^{}]*)\}/g)]
          .filter((rule) => rule[1]!.replace(/\s+/g, " ").trim() === selector)
          .map((rule) => /(?<![-\w])background:\s*([^;]+);/.exec(rule[2]!)?.[1])
          .filter((fill) => fill !== undefined)
          .at(-1);
        for (;;) {
          const name = /var\((--[\w-]+)/.exec(value ?? "")?.[1];
          if (name === undefined)
            throw new Error(`no surface under ${selector}`);
          if (/^--h3-surface-\d$/.test(name)) return name;
          value = new RegExp(`(?<![-\\w])${name}:\\s*([^;]+);`).exec(
            sheets,
          )?.[1];
        }
      };
      const plate = channels(
        token(
          source,
          surfaceUnder(
            ".h3c :is(.h3-app-mode-form, .h3sp, .h3-nle-media-tools) .h3-readout, " +
              ".h3c .h3p-l > section:is(:nth-child(3), :nth-child(4)) .h3p-kv > div",
          ),
        ),
      );
      // The cards a display box sits on whose own fill is level 2, the plate's default level.
      for (const card of [
        ".h3-app-mode-form",
        ".h3sp",
        ".h3-nle-media-tools",
      ]) {
        const backdrop = channels(token(source, surfaceUnder(card)));
        expect(contrastOf(plate, backdrop), card).toBeGreaterThanOrEqual(1.05);
      }
      const alpha =
        Number.parseFloat(/--h3-panel-alpha:\s*([0-9.]+)%/.exec(source)![1]!) /
        100;
      for (const ink of [
        "--h3-text-primary",
        "--h3-text-body",
        "--h3-text-dim",
      ])
        expect(
          worstComposite(channels(token(source, ink)), plate, alpha),
          `${ink} on the lifted plate`,
        ).toBeGreaterThanOrEqual(TEXT_FLOOR);
    },
  );

  // every Production card is level 1, so the run plate at level 3 is a step off all of them.
  it("fills every Production card at level 1", () => {
    expect(declarations.replace(/\s+/g, " ")).toMatch(
      /\.h3c \.h3p-card, \.h3c \.h3p > section\[data-h3-nle-planning-status\], \.h3c \.h3p-l > section \{[^}]*background: var\(--h3-panel-1\);/,
    );
    expect(declarations).not.toMatch(/\.h3p-l > section:nth-child/);
  });

  it("draws a description that is a hint in the dim step", () => {
    expect(declarations).toMatch(
      /\.h3ds\s*\{\s*color:\s*var\(--h3-text-dim\);/,
    );
  });

  // The Settings plate is the canvas at the panel alpha, not a card, so a hint there is its own
  // pair. The pairs on the card, the notice plates and the display plate are measured above.
  it.each(PALETTES)(
    "a hint reads 4.5:1 on the Settings base plate (%s)",
    (_name, source) => {
      const alpha =
        Number.parseFloat(/--h3-panel-alpha:\s*([0-9.]+)%/.exec(source)![1]!) /
        100;
      expect(
        worstComposite(
          channels(token(source, "--h3-text-dim")),
          channels(token(source, "--h3-canvas")),
          alpha,
        ),
      ).toBeGreaterThanOrEqual(TEXT_FLOOR);
    },
  );
});
