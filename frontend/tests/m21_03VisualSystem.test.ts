/**
 * the visual system, audited rather than eyeballed.
 *
 * The plan's section 3 values are a specification to implement, not a result.
 * Every colour pair is re-verified here against the surfaces it actually sits
 * on, in both palettes, and the CJK ramp is audited at its own sizes rather than
 * inheriting the Latin audit.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const css = readFileSync(join(process.cwd(), "src/styles/tokens.css"), "utf8");
/** Prose must never satisfy a guard: comments quote values they removed. */
const declarations = css.replace(/\/\*[\s\S]*?\*\//g, "");

const LIGHT_SELECTOR = '.h3c[data-theme="light"]';
const darkBlock = declarations.slice(0, declarations.indexOf(LIGHT_SELECTOR));
const lightBlock = declarations.slice(
  declarations.indexOf(LIGHT_SELECTOR),
  declarations.indexOf(".h3n {"),
);

function literal(block: string, name: string): string | undefined {
  return block.match(new RegExp(`${name}:\\s*(#[0-9a-fA-F]{6})\\s*;`))?.[1];
}

/** A token's literal in one palette, falling back to the dark declaration. */
function token(block: string, name: string): string {
  const value = literal(block, name) ?? literal(darkBlock, name);
  if (value === undefined) throw new Error(`no literal for ${name}`);
  return value;
}

const linear = (channel: number) =>
  channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;

function luminance(hex: string): number {
  return channelLuminance(
    [1, 3, 5].map((index) =>
      linear(Number.parseInt(hex.slice(index, index + 2), 16) / 255),
    ),
  );
}

function channelLuminance([r, g, b]: readonly number[]): number {
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}

function contrast(a: string, b: string): number {
  const [x, y] = [luminance(a), luminance(b)];
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}

function percentToken(block: string, name: string): number {
  const match =
    block.match(new RegExp(`${name}:\\s*([0-9]+(?:\\.[0-9]+)?)%\\s*;`)) ??
    darkBlock.match(new RegExp(`${name}:\\s*([0-9]+(?:\\.[0-9]+)?)%\\s*;`));
  if (match?.[1] === undefined) throw new Error(`no percentage for ${name}`);
  return Number.parseFloat(match[1]) / 100;
}

/** Exact sRGB alpha compositing over the black/white backdrop extrema. */
function worstCompositeContrast(
  foreground: string,
  surface: string,
  alpha: number,
): number {
  const foregroundLuminance = luminance(foreground);
  const surfaceChannels = [1, 3, 5].map(
    (index) => Number.parseInt(surface.slice(index, index + 2), 16) / 255,
  );
  const [low, high] = [0, 1].map((backdrop) =>
    channelLuminance(
      surfaceChannels.map((channel) =>
        linear(alpha * channel + (1 - alpha) * backdrop),
      ),
    ),
  );
  if (low <= foregroundLuminance && foregroundLuminance <= high) return 1;
  return Math.min(
    (Math.max(foregroundLuminance, low) + 0.05) /
      (Math.min(foregroundLuminance, low) + 0.05),
    (Math.max(foregroundLuminance, high) + 0.05) /
      (Math.min(foregroundLuminance, high) + 0.05),
  );
}

const PALETTES = [
  ["dark", darkBlock],
  ["light", lightBlock],
] as const;

/** The surfaces a foreground token can land on. */
const SURFACES = [
  "--h3-canvas",
  "--h3-surface-1",
  "--h3-surface-2",
  "--h3-surface-3",
  "--h3-well",
] as const;

/** Every foreground the section 3.3/3.4 ramp declares. */
const FOREGROUNDS = [
  "--h3-text-primary",
  "--h3-text-body",
  "--h3-text-muted",
  "--h3-text-dim",
  // accent text and focus rings read the accent ink, never the fill, so the ink is the
  // foreground that lands on these surfaces. The disabled step is not listed: WCAG 1.4.3 exempts
  // inactive components, and the face audit below records its figure instead.
  "--h3-accent-ink",
  "--h3-tone-ok",
  "--h3-tone-info",
  "--h3-tone-warn",
  "--h3-tone-danger",
  "--h3-tone-idle",
  "--h3-page-outline-context",
  "--h3-page-outline-settings",
  // The Production identity is `var(--h3-signal-orange)`, so the literal behind
  // it is what the audit has to read.
  "--h3-signal-orange",
  "--h3-edit-target",
  "--h3-stage-intent",
  "--h3-stage-media",
  "--h3-stage-understand",
  "--h3-stage-audit",
  "--h3-stage-execute",
  "--dg",
] as const;

/** every stop of the danger faces (rest, hover, pressed), master plan 261208 section 5.5. */
const DANGER_FACE_STOPS = [
  "--h3-danger-face-top",
  "--h3-danger-face-bottom",
  "--h3-danger-face-hover-top",
  "--h3-danger-face-hover-bottom",
  "--h3-danger-face-pressed-top",
  "--h3-danger-face-pressed-bottom",
] as const;

describe("M21-03 colour", () => {
  it("declares both palettes as literals the audit can read", () => {
    expect(darkBlock.length).toBeGreaterThan(0);
    expect(lightBlock.length).toBeGreaterThan(0);
    for (const [name, block] of PALETTES)
      for (const surface of SURFACES)
        expect(literal(block, surface), `${name} ${surface}`).toBeDefined();
  });

  it.each(PALETTES)(
    "keeps every declared foreground above AA on every surface (%s)",
    (name, block) => {
      for (const foreground of FOREGROUNDS) {
        const value = token(block, foreground);
        for (const surface of SURFACES) {
          const background = token(block, surface);
          expect(
            contrast(value, background),
            `${name}: ${foreground} ${value} on ${surface} ${background}`,
          ).toBeGreaterThanOrEqual(4.5);
        }
      }
    },
  );

  it.each(PALETTES)("widens the neutral ladder (%s)", (name, block) => {
    // The shipped dark ladder spanned a narrow band of near-neutral black, which
    // is why every boundary had to be drawn. A ladder whose steps are too close
    // cannot carry structure, so the separation is asserted, not assumed.
    const steps = [
      token(block, "--h3-canvas"),
      token(block, "--h3-surface-1"),
      token(block, "--h3-surface-2"),
    ].map(luminance);
    for (let index = 1; index < steps.length; index += 1)
      expect(
        Math.abs(steps[index]! - steps[index - 1]!),
        `${name} step ${index}`,
      ).toBeGreaterThan(0.004);
    // A well is recessed below the canvas in dark and raised above it in light,
    // but it is never the same value as the surface it sits in.
    expect(luminance(token(block, "--h3-well"))).not.toBe(
      luminance(token(block, "--h3-canvas")),
    );
  });

  it("reserves saturated colour for state and leaves headings unhued", () => {
    // AC--04.
    expect(declarations).toMatch(
      /--h3-text-title-accent:\s*var\(--h3-text-primary\)/,
    );
    expect(declarations).not.toContain("--h3-grid-line");
    expect(declarations).not.toMatch(
      /background-image:\s*\n?\s*linear-gradient\([^)]*grid/,
    );
    expect(declarations).not.toMatch(/background-size:\s*24px 24px/);
  });

  it("gives each page exactly one identity hue, and danger its own", () => {
    for (const page of ["context", "production", "settings"])
      expect(declarations).toContain(`--h3-page-outline-${page}`);
    // The identity and the fault signal are different values: a failed control
    // must not read as "this is the Production page".
    expect(token(darkBlock, "--h3-tone-danger")).not.toBe(
      token(darkBlock, "--h3-signal-orange"),
    );
  });
});

describe("M21-12 backing plate translucency", () => {
  const PANEL_SURFACES = [
    //  (C12): the Settings page's base plate is the canvas at the panel alpha.
    "--h3-canvas",
    "--h3-surface-1",
    "--h3-surface-2",
    "--h3-surface-3",
  ] as const;
  const PANEL_TEXT = [
    "--h3-text-primary",
    "--h3-text-body",
    "--h3-text-muted",
    "--h3-text-dim",
  ] as const;

  it.each(PALETTES)(
    "keeps the extension plate at 28% alpha (%s)",
    (name, block) => {
      expect(percentToken(block, "--h3-plate-alpha"), name).toBe(0.28);
      expect(declarations).toMatch(
        /background-color:\s*color-mix\(\s*in srgb,\s*var\(--h3-surface\) var\(--h3-plate-alpha\),\s*transparent\s*\)/s,
      );
    },
  );

  it.each(PALETTES)(
    "audits each text-panel pair against black and white backdrop extremes (%s)",
    (name, block) => {
      const alpha = percentToken(block, "--h3-panel-alpha");
      expect(alpha, `${name} panel alpha remains translucent`).toBeLessThan(1);
      for (const surface of PANEL_SURFACES)
        for (const foreground of PANEL_TEXT)
          expect(
            worstCompositeContrast(
              token(block, foreground),
              token(block, surface),
              alpha,
            ),
            `${name}: ${foreground} on translucent ${surface}`,
          ).toBeGreaterThanOrEqual(4.5);
    },
  );

  it("routes structural panels through named translucent fills", () => {
    for (const level of [1, 2, 3])
      expect(declarations).toMatch(
        new RegExp(
          `--h3-panel-${level}:\\s*color-mix\\(\\s*in srgb,\\s*var\\(--h3-surface-${level}\\) var\\(--h3-panel-alpha\\),\\s*transparent\\s*\\)`,
          "s",
        ),
      );
    //  C9 (plan 4.7, 8.2): the title bar is the glass layer, not a panel; the describe
    // block " the glass layer" audits its pairs.
    expect(declarations).toMatch(
      /\.h3-context-header\s*\{[^}]*background:\s*var\(--h3-glass-fill\)/s,
    );
    expect(declarations).toMatch(
      /\.h3p-l > section\s*\{[^}]*background:\s*var\(--h3-panel-1\)/s,
    );
    expect(declarations).toMatch(
      /\.h3p-s > li\s*\{[^}]*background:\s*var\(--h3-panel-2\)/s,
    );
    //  (boards 02 to 08, changed assertion): every page plate is the base plate
    // `--h3-panel-0`, the canvas at the panel alpha, so the section cards (`--h3-surface-1`) show.
    //  (C12) had moved only the Settings plate there.
    expect(declarations).toMatch(
      /\.h3-context-body,\s*\.h3p,\s*\.h3a\s*\{[^}]*background:\s*var\(--h3-panel-0\)/s,
    );
    expect(declarations).toMatch(
      /--h3-panel-0:\s*color-mix\(\s*in srgb,\s*var\(--h3-canvas\) var\(--h3-panel-alpha\),\s*transparent\s*\)/s,
    );
    expect(declarations).toMatch(
      /\.h3s-p\s*\{[^}]*background:\s*var\(--h3-panel-0\)/s,
    );
  });

  it("keeps controls and fields on opaque materials", () => {
    expect(declarations).toMatch(
      /\.h3c :is\(button, select\):not\(\[data-h3-plain\]\)\s*\{[^}]*background-color:\s*var\(--h3-face-bottom\)/s,
    );
    // The solid under the face must itself be opaque, or the browser lane composites through it.
    for (const [name, block] of PALETTES)
      expect(token(block, "--h3-face-bottom"), `${name} face solid`).toMatch(
        /^#[0-9a-f]{6}$/i,
      );
    expect(declarations).toMatch(
      /\.h3c :is\(input:not\(\[type="checkbox"\]\):not\(\[type="radio"\]\), textarea\)\s*\{[^}]*background:\s*var\(--h3-well\)/s,
    );
  });

  it("turns both alpha authorities opaque for reduced transparency", () => {
    expect(declarations).toMatch(
      /prefers-reduced-transparency:\s*reduce[\s\S]*--h3-plate-alpha:\s*100%[\s\S]*--h3-panel-alpha:\s*100%/,
    );
    expect(declarations).toMatch(
      /\.h3c\.h3-reduced-transparency\s*\{[^}]*--h3-plate-alpha:\s*100%[^}]*--h3-panel-alpha:\s*100%/s,
    );
  });
});

describe("M21-16 the glass layer holds the bar's text and state dot", () => {
  // Plan 8.3: the fill is composited without the blur over a black and a white backdrop, the
  // method of the panel audit above. Text on the bar is primary or secondary; tertiary never.
  const GLASS_TEXT = [
    "--h3-text-primary",
    "--h3-text-body",
    "--h3-text-muted",
  ] as const;
  // The state dot when ready, working and on error (`.h3-context-state-dot` and its two
  // `[data-shell-status]` rules).
  const GLASS_MARKS = [
    "--h3-stage-execute",
    "--h3-stage-understand",
    "--dg",
  ] as const;

  it.each(PALETTES)(
    "audits the bar's text at 4.5:1 and its dot at 3:1 over black and white (%s)",
    (name, block) => {
      const alpha = percentToken(block, "--h3-glass-alpha");
      expect(alpha, `${name} glass remains translucent`).toBeLessThan(1);
      const fill = token(block, "--h3-glass-base");
      for (const foreground of GLASS_TEXT)
        expect(
          worstCompositeContrast(token(block, foreground), fill, alpha),
          `${name}: ${foreground} on the glass`,
        ).toBeGreaterThanOrEqual(4.5);
      for (const mark of GLASS_MARKS)
        expect(
          worstCompositeContrast(token(block, mark), fill, alpha),
          `${name}: the ${mark} dot on the glass`,
        ).toBeGreaterThanOrEqual(3);
    },
  );

  it("draws the bar's title and dot in the audited tokens", () => {
    for (const [name, block] of PALETTES)
      expect(block, name).toMatch(
        /--h3-text-title-accent:\s*var\(--h3-text-primary\)/,
      );
    expect(declarations).toMatch(
      /\.h3-context-state-dot\s*\{[^}]*background:\s*var\(--h3-stage-execute\)/s,
    );
    expect(declarations).toMatch(
      /\[data-shell-status="working"\] \.h3-context-state-dot\s*\{[^}]*background:\s*var\(--h3-stage-understand\)/s,
    );
    expect(declarations).toMatch(
      /\[data-shell-status="error"\] \.h3-context-state-dot\s*\{[^}]*background:\s*var\(--dg\)/s,
    );
  });

  it("routes the glass through one fill, one filter, one edge and one shadow", () => {
    expect(declarations).toMatch(
      /--h3-glass-fill:\s*color-mix\(\s*in srgb,\s*var\(--h3-glass-base\) var\(--h3-glass-alpha\),\s*transparent\s*\)/s,
    );
    expect(declarations).toMatch(
      /--h3-glass-filter:\s*blur\(24px\) saturate\(180%\)\s*;/,
    );
    const bar = declarations.match(/\.h3-context-header\s*\{([^}]*)\}/)?.[1];
    expect(bar).toMatch(/-webkit-backdrop-filter:\s*var\(--h3-glass-filter\)/);
    expect(bar).toMatch(
      /(?<!-webkit-)backdrop-filter:\s*var\(--h3-glass-filter\)/,
    );
    expect(bar).toMatch(
      /box-shadow:\s*var\(--h3-glass-edge\),\s*var\(--h3-glass-shadow\)/,
    );
    for (const [name, block] of PALETTES) {
      expect(block, `${name} edge`).toMatch(/--h3-glass-edge:/);
      expect(block, `${name} shadow`).toMatch(/--h3-glass-shadow:/);
    }
  });

  it("turns the glass opaque and unfiltered for reduced transparency", () => {
    expect(declarations).toMatch(
      /prefers-reduced-transparency:\s*reduce\)\s*\{\s*\.h3c\s*\{[^}]*--h3-glass-alpha:\s*100%[^}]*--h3-glass-filter:\s*none/,
    );
    expect(declarations).toMatch(
      /\.h3c\.h3-reduced-transparency\s*\{[^}]*--h3-glass-alpha:\s*100%[^}]*--h3-glass-filter:\s*none/s,
    );
    // The light block outranks the media rule's `.h3c`; it must leave both values alone.
    expect(lightBlock).not.toMatch(/--h3-glass-(alpha|filter):/);
  });
});

describe("M21-03 type", () => {
  it("declares the four sizes plus the quiet section label", () => {
    for (const name of [
      "--h3-t-title",
      "--h3-t-body",
      "--h3-t-val",
      "--h3-t-meta",
      "--h3-t-sec",
    ])
      expect(declarations).toContain(`${name}:`);
    //  C5 (board 01, 「取消 9.5 px 全大寫小標」): the Latin label drops its transform and
    // tracking, as the Han block already had. Read from the Latin block, where the Han block's own
    // `0` and `none` cannot satisfy it.
    expect(darkBlock).toMatch(/--h3-t-sec-track:\s*0\s*;/);
    expect(darkBlock).toMatch(/--h3-t-sec-transform:\s*none\s*;/);
  });

  it("ranks a value above its label and drops an unknown value one step", () => {
    // The rule that does the most work in section 3.4.
    expect(declarations).toMatch(
      /\.h3-val\s*\{[^}]*color:\s*var\(--h3-text-primary\)/s,
    );
    expect(declarations).toMatch(
      /\.h3-sec\s*\{[^}]*color:\s*var\(--h3-text-muted\)/s,
    );
    expect(declarations).toMatch(
      /\[data-known="false"\][^{]*\{[^}]*color:\s*var\(--h3-text-dim\)/s,
    );
    for (const [name, block] of PALETTES) {
      const value = luminance(token(block, "--h3-text-primary"));
      const label = luminance(token(block, "--h3-text-muted"));
      const unknown = luminance(token(block, "--h3-text-dim"));
      const canvas = luminance(token(block, "--h3-canvas"));
      // "Higher step" means further from the surface, which inverts with the
      // palette; comparing distance rather than raw luminance says it once.
      expect(
        Math.abs(value - canvas),
        `${name} value outranks label`,
      ).toBeGreaterThan(Math.abs(label - canvas));
      expect(
        Math.abs(unknown - canvas),
        `${name} unknown recedes below label`,
      ).toBeLessThanOrEqual(Math.abs(label - canvas));
    }
  });
});

describe("M21-03 CJK variant", () => {
  const variant = declarations.slice(declarations.indexOf(":lang(zh)"));
  const block = variant.slice(0, variant.indexOf("}"));

  it("is declared for the locales the product actually ships", () => {
    expect(declarations).toContain(".h3c:lang(zh)");
    expect(declarations).toContain(".h3c :lang(zh)");
    // A variant nothing can activate is a control with no executed effect. The
    // panel root carries `lang`, which is what makes `:lang(zh)` reachable and
    // what a screen reader reads to choose a voice.
    const shell = readFileSync(
      join(process.cwd(), "src/components/H3Sidebar.tsx"),
      "utf8",
    );
    expect(shell).toMatch(/className="h3c"[\s\S]{0,400}?lang=\{locale\}/);
  });

  it("drops the transform and the tracking that do nothing to Han glyphs", () => {
    // AC--16. `uppercase` is a no-op on Han, so the size cue would vanish
    // with nothing replacing it, and .11em tracking reads as broken spacing.
    expect(block).toMatch(/--h3-t-sec-track:\s*0\s*;/);
    expect(block).toMatch(/--h3-t-sec-transform:\s*none/);
  });

  it("raises every size floor and loosens the line height", () => {
    const sizes = (source: string, name: string) => {
      const value = source.match(new RegExp(`${name}:\\s*([^;]+);`))?.[1] ?? "";
      const match = value.match(/(\d+(?:\.\d+)?)px\/(\d+(?:\.\d+)?)/);
      expect(
        match,
        `${name} in ${source === block ? "cjk" : "latin"}`,
      ).not.toBeNull();
      return { size: Number(match![1]), height: Number(match![2]) };
    };
    for (const name of [
      "--h3-t-title",
      "--h3-t-body",
      "--h3-t-val",
      "--h3-t-meta",
      "--h3-t-sec",
    ]) {
      const latin = sizes(darkBlock, name);
      const cjk = sizes(block, name);
      expect(cjk.size, `${name} size floor`).toBeGreaterThanOrEqual(latin.size);
      expect(cjk.height, `${name} line height`).toBeGreaterThan(latin.height);
      // A declared floor, not a hopeful reuse: Han glyphs below 11.5px are not
      // comfortably legible where 9.5px Latin capitals are.
      expect(cjk.size, `${name} CJK minimum`).toBeGreaterThanOrEqual(11.5);
    }
  });

  it("audits its contrast at the CJK sizes rather than inheriting the Latin pass", () => {
    // Every CJK size is >= 11.5px, which is below the 18.66px WCAG large-text
    // threshold, so the 4.5 ratio applies to all of them -- the same audit the
    // Latin ramp took, re-affirmed here at the sizes Han text really renders at.
    for (const [name, palette] of PALETTES)
      for (const foreground of [
        "--h3-text-primary",
        "--h3-text-muted",
        "--h3-text-dim",
      ])
        expect(
          contrast(token(palette, foreground), token(palette, "--h3-canvas")),
          `${name} ${foreground} at CJK sizes`,
        ).toBeGreaterThanOrEqual(4.5);
  });
});

describe("M21-03 control material", () => {
  it("keeps exactly three button roles and never fills a destructive one", () => {
    expect(declarations).toMatch(/button\[data-variant="primary"\]/);
    expect(declarations).toMatch(/button\[data-variant="danger"\]/);
    expect(declarations).not.toContain('data-variant="quiet"');
    const danger = declarations.match(
      /\.h3c button\[data-variant="danger"\]:not\(\[data-h3-plain\]\)\s*\{([^}]*)\}/,
    )?.[1];
    expect(danger).toBeDefined();
    expect(danger).not.toMatch(/background:\s*var\(--h3-tone-danger\)/);
    //  C4: the tone measures 3.70 on the danger face top, so the button's text is its own ink,
    // held at 4.5:1 on every stop of every danger face. The tone stays for chips and status.
    expect(danger).toMatch(/(?<![-\w])color:\s*var\(--h3-danger-ink\)/);
    for (const [name, block] of PALETTES)
      for (const stop of DANGER_FACE_STOPS)
        expect(
          contrast(token(block, "--h3-danger-ink"), token(block, stop)),
          `${name}: --h3-danger-ink on ${stop}`,
        ).toBeGreaterThanOrEqual(4.5);
  });

  it("clears the WCAG 2.2 target size and depresses on :active", () => {
    // AC--07. 24px is the 2.5.8 minimum; the default sits above it.
    expect(declarations).toMatch(/--h3-control-height:\s*32px/);
    expect(declarations).toMatch(/--h3-control-height-sm:\s*28px/);
    expect(declarations).toMatch(
      /:active:not\(:disabled\)\s*\{[^}]*transform:\s*translateY\(1px\)/s,
    );
    //  C3: pressing reads its own shadow; fields keep the well shadow (asserted below).
    expect(declarations).toMatch(
      /:active:not\(:disabled\)\s*\{[^}]*box-shadow:\s*var\(--h3-press-shadow\)/s,
    );
  });

  it("lights every raised face from one source above and recesses every field", () => {
    const raised = declarations.match(
      /\.h3c :is\(button, select\):not\(\[data-h3-plain\]\)\s*\{([^}]*)\}/,
    )?.[1];
    expect(raised).toBeDefined();
    expect(raised).toContain("linear-gradient(");
    //  C2: the edge is the ring and the lower inset line of --h3-lift-shadow, so the border
    // is transparent: drawn once, and still a border for forced colours, which drop box-shadow.
    expect(raised).toMatch(/(?<![-\w])border:\s*1px solid transparent/);
    expect(raised).toMatch(/inset 0 1px 0 var\(--h3-lift-top\)/);
    expect(raised).toContain("var(--h3-lift-shadow)");

    const field = declarations.match(
      /\.h3c :is\(input:not\(\[type="checkbox"\]\):not\(\[type="radio"\]\), textarea\)\s*\{([^}]*)\}/,
    )?.[1];
    expect(field).toBeDefined();
    expect(field).toMatch(/background:\s*var\(--h3-well\)/);
    expect(field).toMatch(/box-shadow:\s*var\(--h3-well-shadow\)/);
    expect(field).toContain("background-image: none");
  });

  it("stops the depression under prefers-reduced-motion", () => {
    expect(declarations).toMatch(
      /@media \(prefers-reduced-motion: reduce\)\s*\{[^}]*:active:not\(:disabled\)\s*\{\s*transform:\s*none;/s,
    );
  });
});

/**
 * selection and hover become visible, and stay auditable.
 *
 * The user asked for saturated selected fills, hover feedback on unselected
 * controls, and one rounded-rectangle shape for every control. Two things make
 * that more than a styling patch. The fills reuse hues the controls already own,
 * so every one of them is a text-on-colour pair the audit has to recompute
 * rather than assume; and the shared control material is declared *after* the
 * nav and tab rules and ties or beats them, so the previous selected states were
 * partially dead in the shipped sheet. These rows pin both.
 */

/** The shared hover rule, matched by shape: the formatter wraps its selector. */
const HOVER_RULE =
  /\.h3c\s+:is\(button, select\):not\(\[data-h3-plain\]\)[^{]*?:hover:not\(:disabled\)\s*\{/;

/**
 * Every hue a control can be selected in. Fills reuse them; no hue is new.
 *  C6 (owner approval of the boards): the page keys and the stage tabs are
 * selected by a neutral face and an accent-ink ring, so the three page hues left
 * this list; the stage hues still fill the App Mode tabs and the selected badge.
 */
const SELECTED_FILLS = [
  "--h3-stage-intent",
  "--h3-stage-media",
  "--h3-stage-understand",
  "--h3-stage-audit",
  "--h3-stage-execute",
] as const;

describe("M21-06 selected fills are audited, not assumed", () => {
  it.each(PALETTES)(
    "reads its selected ink for the palette that defines it (%s)",
    (_name, block) => {
      expect(token(block, "--h3-signal-ink")).toMatch(/^#[0-9a-f]{6}$/i);
    },
  );

  it.each(PALETTES)(
    "clears 4.5:1 for the ink on every selected fill (%s)",
    (_name, block) => {
      const ink = token(block, "--h3-signal-ink");
      for (const hue of SELECTED_FILLS) {
        expect({
          hue,
          ratio: Number(contrast(ink, token(block, hue)).toFixed(2)),
        }).toEqual({ hue, ratio: expect.any(Number) });
        expect(contrast(ink, token(block, hue))).toBeGreaterThanOrEqual(4.5);
      }
    },
  );

  it.each(PALETTES)(
    "clears 3:1 for a selected fill against the control face it replaces (%s)",
    (_name, block) => {
      // WCAG 2.2 SC 1.4.11: the fill is the thing that says "selected", so it is
      // a non-text component state and must be distinguishable from the resting
      // control beside it.
      const control = token(block, "--h3-control");
      for (const hue of SELECTED_FILLS)
        expect(contrast(token(block, hue), control)).toBeGreaterThanOrEqual(3);
    },
  );
});

/**
 *  C6 (plan 7.3, R-4, D11): a selected page key or stage key is the
 * selected key face with a 1.5 px accent-ink ring, never a hue fill. The ring
 * carries the state, because the face alone measures 1.40 against a resting key
 * in dark (1.04 in light) at the worst gradient stops.
 */
const RING = "inset 0 0 0 1.5px var(--h3-accent-ink)";
const KEY_SELECTED = [
  '.h3c .h3n button[aria-current="page"]',
  '.h3c .h3-stage-tab[aria-selected="true"]',
] as const;
const HUE_FILL =
  /var\(--(?:sel|po|h3-stage-[a-z]+|h3-page-outline-[a-z]+|h3-signal-orange)\b/;

/** Every rule body whose selector list names one of the given selectors. */
function ruleBodies(selectors: readonly string[]): string[] {
  const bodies: string[] = [];
  for (const match of declarations.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const list = match[1]!.split(",").map((part) => part.trim());
    if (list.some((part) => selectors.some((s) => part.startsWith(s))))
      bodies.push(match[2]!);
  }
  return bodies;
}

function worstStop(block: string, ink: string, family: string): number {
  return Math.min(
    contrast(ink, token(block, `${family}-top`)),
    contrast(ink, token(block, `${family}-bottom`)),
  );
}

describe("M21-15 C6 a selected key is a face and a ring, not a hue", () => {
  it("fills no page key and no stage tab with a hue", () => {
    const bodies = ruleBodies(KEY_SELECTED);
    // Fail closed: no rule at all would pass every check below vacuously.
    expect(bodies.length).toBeGreaterThan(0);
    for (const body of bodies) {
      const fills = body
        .split(";")
        .filter((line) => /^\s*(?:background|border-color)/.test(line));
      for (const fill of fills) expect(fill).not.toMatch(HUE_FILL);
    }
  });

  it("draws the ring on the selected key at rest and while it is pressed", () => {
    const bodies = ruleBodies(KEY_SELECTED).join("\n");
    expect(bodies).toContain(RING);
    expect(bodies).toMatch(
      /--h3-press-shadow:\s*inset 0 0 0 1\.5px var\(--h3-accent-ink\)/,
    );
  });

  //  (board 03): the App Mode tabs are stage keys, so their selected state is the
  // selected key's, with the badge filled in the stage hue; no rule of their own remains.
  it("leaves the App Mode tabs no selected state of their own", () => {
    expect(declarations).not.toContain(
      '.h3-app-mode-tabs button[aria-selected="true"]',
    );
    expect(declarations).toMatch(
      /\.h3-stage-tab\[aria-selected="true"\] > \.h3-stage-badge \{[^}]*background:\s*var\(--sa\)/,
    );
  });

  it.each(PALETTES)(
    "clears 3:1 for the ring against the track, the selected face and the pressed face (%s)",
    (_name, block) => {
      const ring = token(block, "--h3-accent-ink");
      expect(
        contrast(ring, token(block, "--h3-key-track")),
      ).toBeGreaterThanOrEqual(3);
      expect(
        worstStop(block, ring, "--h3-key-selected"),
      ).toBeGreaterThanOrEqual(3);
      expect(
        worstStop(block, ring, "--h3-key-face-pressed"),
      ).toBeGreaterThanOrEqual(3);
    },
  );
});

describe("M21-06 the state rules win the cascade they used to lose", () => {
  const material = declarations.indexOf(
    ".h3c :is(button, select):not([data-h3-plain]) {",
  );
  const selected = declarations.indexOf(
    '.h3c .h3n button[aria-current="page"],',
  );
  const hover = declarations.search(HOVER_RULE);

  it("declares the shared material and both state rules exactly once", () => {
    // Fail closed: an index of -1 would make every ordering check below pass
    // vacuously, which is the silence this suite exists to break.
    expect(material).toBeGreaterThan(-1);
    expect(selected).toBeGreaterThan(-1);
    expect(hover).toBeGreaterThan(-1);
  });

  it("declares selection and hover after the material that overrides them", () => {
    expect(selected).toBeGreaterThan(material);
    expect(hover).toBeGreaterThan(material);
  });

  it("leaves no earlier selected-state rule to be silently overridden", () => {
    // The old rules are re-homed, not duplicated: a second declaration before
    // the material is dead code that reads as if it were live.
    expect(declarations.slice(0, material)).not.toContain(
      '.h3n button[aria-current="page"] {',
    );
    expect(declarations.slice(0, material)).not.toContain(
      '.h3-stage-tab[aria-selected="true"] {',
    );
    expect(declarations.slice(0, material)).not.toContain(
      '.h3-app-mode-tabs button[aria-selected="true"] {',
    );
  });
});

describe("M21-06 shape and state layer", () => {
  it("declares one state-layer strength and reuses it", () => {
    expect(declarations).toMatch(/--h3-state-hover:\s*10%;/);
    expect(
      declarations.match(/var\(--h3-state-hover\)/g)?.length ?? 0,
    ).toBeGreaterThanOrEqual(2);
  });

  it("gives every interactive control the one control radius", () => {
    // The pill is what says "not a control", so it must survive on the badge
    // and disappear from the link that is one.
    const github = declarations.slice(
      declarations.indexOf(".h3-context-github {"),
    );
    expect(github.slice(0, github.indexOf("}"))).not.toContain("999px");
    expect(github.slice(0, github.indexOf("}"))).toContain(
      "border-radius: var(--h3-radius-control);",
    );
    expect(declarations).toMatch(
      /\.h3-app-stage-state \{[^}]*border-radius: 999px;/,
    );
  });

  it("moves a border with every hover tint so the state survives forced colours", () => {
    const block = declarations.slice(hoverRuleStart(), hoverRuleEnd());
    //  C1 (board approval): hover lights the face from the hover face tokens; the border
    // still steps by the role hue at the state-layer strength, so forced colours keep the state.
    expect(block).toMatch(
      /background-image:\s*linear-gradient\(\s*180deg,\s*var\(--h3-face-hover-top\),\s*var\(--h3-face-hover-bottom\)\s*\)/,
    );
    expect(block).toMatch(
      /border-color:\s*color-mix\(\s*in srgb,\s*var\(--sel, var\(--h3-accent\)\) var\(--h3-state-hover\),/,
    );
  });

  it("keeps hover visible when forced colours discard the tint", () => {
    // Located by its selector, never as the sheet's last forced-colors block: later modules append
    // forced-colors blocks of their own ( did), and a positional lookup then reads theirs.
    const hover = declarations.indexOf(
      ".h3c :is(button, select):not([data-h3-plain]):hover:not(:disabled),",
    );
    expect(hover).toBeGreaterThan(0);
    const media = declarations.lastIndexOf(
      "@media (forced-colors: active)",
      hover,
    );
    expect(declarations.slice(media, hover).trim()).toBe(
      "@media (forced-colors: active) {",
    );
    expect(
      declarations.slice(hover, declarations.indexOf("}", hover)),
    ).toContain("border-color: Highlight;");
  });
});

function hoverRuleStart(): number {
  return declarations.search(HOVER_RULE);
}
function hoverRuleEnd(): number {
  return declarations.indexOf("}", hoverRuleStart());
}

describe("M21-06 hover never repaints a control the user already chose", () => {
  it("excludes the selected states in the selector rather than by specificity", () => {
    // Found in the browser lane, not by reading. `:hover:not(:disabled)` scores
    // the shared rule (0,4,1), which beats the (0,3,1) selected rule. A click
    // leaves the pointer on the control it just selected, so a selected tab was
    // repainted as a 10% tint at the moment it became selected -- and the
    // literal audit could not see it, because both colours were already legal.
    const selector = declarations.slice(
      hoverRuleStart(),
      declarations.indexOf("{", hoverRuleStart()),
    );
    // The formatter wraps a long selector, so both exclusions are matched by
    // shape rather than as literal substrings.
    expect(selector).toMatch(/:not\(\s*\[aria-current="page"\]\s*\)/);
    expect(selector).toMatch(/:not\(\s*\[aria-selected="true"\]\s*\)/);
  });
});

describe("shared-control cursor semantics", () => {
  it("qualifies the common material by native enabled and disabled state", () => {
    const enabled = declarations.match(
      /\.h3c :is\(button, select\):not\(\[data-h3-plain\]\):not\(:disabled\)\s*\{([^}]*)\}/,
    )?.[1];
    const disabled = declarations.match(
      /\.h3c :is\(button, select\):not\(\[data-h3-plain\]\):disabled\s*\{([^}]*)\}/,
    )?.[1];

    expect(enabled).toBeDefined();
    expect(enabled).toMatch(/cursor:\s*pointer/);
    expect(disabled).toBeDefined();
    expect(disabled).toMatch(/cursor:\s*not-allowed/);
  });

  it("keeps the plain opt-out and non-interactive descendants outside the rule", () => {
    const cursorSelectors = [
      ...declarations.matchAll(/([^{}]+)\{[^{}]*cursor:/g),
    ].map(([, selector]) => selector.trim());
    const shared = cursorSelectors.filter((selector) =>
      selector.includes(":is(button, select)"),
    );

    expect(shared).toHaveLength(2);
    for (const selector of shared) {
      expect(selector).toContain(":not([data-h3-plain])");
      expect(selector).not.toMatch(/(?:^|[,\s])(?:div|span|\*)\b/);
    }
  });
});

/**
 * the UI foundations (master plan 261208, sections 5.2 to 5.5; gates G1 to G3).
 *
 * The owner approved the redesign boards on 2026-12-08 and the plan's differences from them by name
 * (OWNER-264). The rows below hold every value the plan sets, so a foundation cannot drift without
 * failing here, and they measure every pair a raised face carries. A face is opaque, so its pairs
 * are measured opaque; the surfaces keep the panel-alpha audit above.
 */

/** A declaration's value in one block, with whitespace and leading-zero spelling normalised. */
function declared(block: string, name: string): string | undefined {
  const value = block.match(
    new RegExp(`(?<![-\\w])${name}:\\s*([^;{}]+);`),
  )?.[1];
  return value === undefined ? undefined : normalise(value);
}
function normalise(value: string): string {
  return value
    .replace(/\s+/g, "")
    .replace(/(?<![\d.])\.(\d)/g, "0.$1")
    .toLowerCase();
}
/** The value in force in one palette: the light block's own, or the dark one it inherits. */
function inForce(block: string, name: string): string | undefined {
  return declared(block, name) ?? declared(darkBlock, name);
}

const HAN_SELECTOR = ".h3c:lang(zh)";
const hanBlock = (() => {
  const start = declarations.indexOf(HAN_SELECTOR);
  return declarations.slice(start, declarations.indexOf("}", start));
})();

/** [token, dark, light]: sections 5.2, 5.4 and 5.5, in the plan's own spelling. */
const FOUNDATION_VALUES = [
  // 5.2, the palette.
  ["--h3-well", "#101114", "#ffffff"],
  ["--h3-canvas", "#17181b", "#f5f5f7"],
  ["--h3-surface-1", "#1f2024", "#ffffff"],
  ["--h3-surface-2", "#25262a", "#f5f5f7"],
  ["--h3-surface-3", "#2b2c31", "#e6e7ec"],
  ["--h3-control", "#2a2b30", "#ececf0"],
  ["--h3-text-primary", "#f5f5f7", "#1d1d1f"],
  ["--h3-text-body", "#c3c6cf", "#4a4d55"],
  ["--h3-text-muted", "#c3c6cf", "#4a4d55"],
  ["--h3-text-dim", "#9a9ea9", "#555962"],
  ["--h3-text-disabled", "#6f737d", "#a0a3ab"],
  ["--h3-accent", "#2468e8", "#2468e8"],
  ["--h3-accent-text", "#ffffff", "#ffffff"],
  ["--h3-accent-ink", "#6ea8ff", "#1a56c4"],
  ["--h3-accent-ink-raised", "#8dbcff", "#1a56c4"],
  ["--h3-danger-ink", "#ffa39e", "#b3211f"],
  ["--h3-signal-ink", "#0d0f13", "#ffffff"],
  // 5.4, size and shape.
  ["--h3-control-height", "32px", "32px"],
  ["--h3-control-height-sm", "28px", "28px"],
  ["--h3-radius-control", "7px", "7px"],
  ["--h3-radius-panel", "12px", "12px"],
  ["--h3-radius-tile", "9px", "9px"],
  // 5.5, the raised material.
  ["--h3-face-top", "#3c3e45", "#ffffff"],
  ["--h3-face-bottom", "#2c2d32", "#eceef2"],
  ["--h3-face-hover-top", "#474950", "#ffffff"],
  ["--h3-face-hover-bottom", "#35373d", "#e4e6eb"],
  ["--h3-face-pressed-top", "#25262a", "#e1e3e9"],
  ["--h3-face-pressed-bottom", "#2c2d32", "#eceef2"],
  ["--h3-face-disabled", "#232428", "#ececf0"],
  // 5.5.1, the select variant (OWNER-265): every value derived, softer than the button's.
  ["--h3-select-face-top", "#34363c", "#fbfbfc"],
  ["--h3-select-face-bottom", "#2c2d32", "#f1f2f5"],
  ["--h3-select-face-hover-top", "#3d3f46", "#ffffff"],
  ["--h3-select-face-hover-bottom", "#34363c", "#e9ebef"],
  ["--h3-select-face-pressed-top", "#28292d", "#e7e9ee"],
  ["--h3-select-face-pressed-bottom", "#2c2d32", "#eef0f3"],
  ["--h3-select-lift-top", "rgba(255,255,255,.08)", "rgba(255,255,255,.6)"],
  [
    "--h3-select-shadow",
    "inset 0 -1px 0 rgba(0,0,0,.14), 0 0 0 1px rgba(0,0,0,.5), 0 1px 2px rgba(0,0,0,.2)",
    "0 0 0 1px rgba(0,0,0,.14), 0 1px 2px rgba(0,0,0,.08)",
  ],
  [
    "--h3-select-press-shadow",
    "inset 0 1px 2px rgba(0,0,0,.35), 0 0 0 1px rgba(0,0,0,.5)",
    "inset 0 1px 2px rgba(0,0,0,.1), 0 0 0 1px rgba(0,0,0,.14)",
  ],
  ["--h3-lift-top", "rgba(255,255,255,.16)", "#ffffff"],
  [
    "--h3-lift-shadow",
    "inset 0 -1px 0 rgba(0,0,0,.28), 0 0 0 1px rgba(0,0,0,.5), 0 2px 4px rgba(0,0,0,.4)",
    "0 0 0 1px rgba(0,0,0,.14), 0 1px 2px rgba(0,0,0,.16), 0 2px 4px rgba(0,0,0,.06)",
  ],
  [
    "--h3-press-shadow",
    "inset 0 2px 4px rgba(0,0,0,.55), 0 0 0 1px rgba(0,0,0,.5)",
    "inset 0 1px 3px rgba(0,0,0,.18), 0 0 0 1px rgba(0,0,0,.14)",
  ],
  [
    "--h3-disabled-shadow",
    "0 0 0 1px rgba(0,0,0,.35)",
    "0 0 0 1px rgba(0,0,0,.06)",
  ],
  [
    "--h3-well-shadow",
    "inset 0 0 0 1px rgba(255,255,255,.1)",
    "inset 0 0 0 1px rgba(0,0,0,.16)",
  ],
  [
    "--h3-overlay-shadow",
    "0 1px 2px rgba(0,0,0,.45)",
    "0 1px 2px rgba(11,15,20,.14)",
  ],
  ["--h3-primary-face-top", "#2c6ceb", "#2c6ceb"],
  ["--h3-primary-face-bottom", "#1b52c9", "#1b52c9"],
  ["--h3-primary-face-hover-top", "#2f6fed", "#2f6fed"],
  ["--h3-primary-face-hover-bottom", "#1f58d0", "#1f58d0"],
  ["--h3-primary-face-pressed-top", "#1848b5", "#1848b5"],
  ["--h3-primary-face-pressed-bottom", "#1d55cc", "#1d55cc"],
  ["--h3-primary-lift-top", "rgba(255,255,255,.3)", "rgba(255,255,255,.35)"],
  ["--h3-primary-ring", "#133f9e", "#164ab8"],
  [
    "--h3-primary-shadow",
    "inset 0 -1px 0 rgba(0,0,0,.25), 0 0 0 1px var(--h3-primary-ring), 0 2px 5px rgba(16,60,160,.45)",
    "0 0 0 1px var(--h3-primary-ring), 0 2px 4px rgba(27,82,201,.35)",
  ],
  ["--h3-danger-face-top", "#5c2f31", "#fff6f5"],
  ["--h3-danger-face-bottom", "#45262a", "#fbe3e1"],
  ["--h3-danger-face-hover-top", "#6a3538", "#ffffff"],
  ["--h3-danger-face-hover-bottom", "#4f2b2f", "#f8d8d5"],
  ["--h3-danger-face-pressed-top", "#3b2023", "#f6d2cf"],
  ["--h3-danger-face-pressed-bottom", "#45262a", "#fbe3e1"],
  ["--h3-danger-lift-top", "rgba(255,160,150,.2)", "#ffffff"],
  [
    "--h3-danger-shadow",
    "var(--h3-lift-shadow)",
    "0 0 0 1px rgba(179,33,31,.28), 0 1px 2px rgba(120,20,20,.16)",
  ],
  ["--h3-tile-face-top", "#393b42", "#ffffff"],
  ["--h3-tile-face-bottom", "#2a2b30", "#eceef2"],
  ["--h3-key-track", "#0c0d0f", "#d9dbe1"],
  [
    "--h3-key-track-shadow",
    "inset 0 1px 3px rgba(0,0,0,.7), 0 1px 0 rgba(255,255,255,.06)",
    "inset 0 1px 2px rgba(0,0,0,.2), 0 1px 0 #fff",
  ],
  ["--h3-key-face-top", "#26272b", "#eceef2"],
  ["--h3-key-face-bottom", "#1e1f22", "#e1e3e9"],
  [
    "--h3-key-face-shadow",
    "inset 0 1px 0 rgba(255,255,255,.07), 0 0 0 1px rgba(0,0,0,.4)",
    "inset 0 1px 0 rgba(255,255,255,.8), 0 0 0 1px rgba(0,0,0,.08)",
  ],
  ["--h3-key-face-hover-top", "#303136", "#f5f6f8"],
  ["--h3-key-face-hover-bottom", "#26272b", "#eceef2"],
  ["--h3-key-face-pressed-top", "#1a1b1e", "#e1e3e9"],
  ["--h3-key-face-pressed-bottom", "#1e1f22", "#eceef2"],
  ["--h3-key-selected-top", "#52545d", "#ffffff"],
  ["--h3-key-selected-bottom", "#3c3e45", "#f1f2f5"],
  [
    "--h3-key-selected-shadow",
    "inset 0 1px 0 rgba(255,255,255,.22), 0 0 0 1px rgba(0,0,0,.5), 0 2px 4px rgba(0,0,0,.5)",
    "inset 0 1px 0 #fff, 0 0 0 1px rgba(0,0,0,.14), 0 2px 4px rgba(0,0,0,.18)",
  ],
  ["--h3-switch-on-track-top", "#1b52c9", "#1b52c9"],
  ["--h3-switch-on-track-bottom", "#2c6ceb", "#2c6ceb"],
  ["--h3-switch-on-knob-top", "#ffffff", "#ffffff"],
  ["--h3-switch-on-knob-bottom", "#d9dce3", "#e6e8ed"],
  ["--h3-switch-off-track", "#131417", "#d9dbe1"],
  ["--h3-switch-off-knob-top", "#d4d7de", "#ffffff"],
  ["--h3-switch-off-knob-bottom", "#a9adb8", "#e6e8ed"],
] as const;

/** [token, Latin, Han]: section 5.3. */
const TYPE_VALUES = [
  [
    "--h3-t-title",
    "600 14px/1.43 var(--h3-font)",
    "600 14px/1.57 var(--h3-font)",
  ],
  [
    "--h3-t-body",
    "400 13px/1.38 var(--h3-font)",
    "400 13px/1.54 var(--h3-font)",
  ],
  ["--h3-t-val", "500 12px/1.33 var(--h3-font)", "500 12px/1.5 var(--h3-font)"],
  [
    "--h3-t-meta",
    "400 11px/1.27 var(--h3-font)",
    "400 12px/1.5 var(--h3-font)",
  ],
  ["--h3-t-sec", "500 12px/1.33 var(--h3-font)", "500 12px/1.5 var(--h3-font)"],
  [
    "--h3-t-page",
    "600 17px/1.29 var(--h3-font)",
    "600 17px/1.41 var(--h3-font)",
  ],
  [
    "--h3-t-chip",
    "500 11px/1.27 var(--h3-font)",
    "500 12px/1.33 var(--h3-font)",
  ],
] as const;

describe("UI foundations hold the plan's values", () => {
  it.each(PALETTES)(
    "declares every palette, size and face value (%s)",
    (name, block) => {
      for (const [tokenName, dark, light] of FOUNDATION_VALUES)
        expect(inForce(block, tokenName), `${name} ${tokenName}`).toBe(
          normalise(name === "dark" ? dark : light),
        );
    },
  );

  it("declares the type scale in Latin and in Han", () => {
    for (const [tokenName, latin, han] of TYPE_VALUES) {
      expect(declared(darkBlock, tokenName), `latin ${tokenName}`).toBe(
        normalise(latin),
      );
      expect(declared(hanBlock, tokenName), `han ${tokenName}`).toBe(
        normalise(han),
      );
    }
  });

  it("keeps the audit's three type rules for the two new roles", () => {
    // The CJK audit above checks the five original roles; the page title and the chip join it.
    const parse = (value: string | undefined) => {
      const match = value?.match(/(\d+(?:\.\d+)?)px\/(\d+(?:\.\d+)?)/) ?? null;
      expect(match, value ?? "undeclared").not.toBeNull();
      return { size: Number(match![1]), height: Number(match![2]) };
    };
    for (const tokenName of ["--h3-t-page", "--h3-t-chip"]) {
      const latin = parse(declared(darkBlock, tokenName));
      const han = parse(declared(hanBlock, tokenName));
      expect(han.size, `${tokenName} size floor`).toBeGreaterThanOrEqual(
        latin.size,
      );
      expect(han.height, `${tokenName} line height`).toBeGreaterThan(
        latin.height,
      );
      expect(han.size, `${tokenName} CJK minimum`).toBeGreaterThanOrEqual(11.5);
    }
  });

  /** The raw value of a token in force in one palette, with its layers split at top-level commas. */
  function layers(block: string, name: string): string[] {
    const pattern = new RegExp(`(?<![-\\w])${name}:\\s*([^;{}]+);`);
    const raw = (block.match(pattern) ?? darkBlock.match(pattern))?.[1];
    expect(raw, name).toBeDefined();
    const parts: string[] = [];
    let depth = 0;
    let current = "";
    for (const character of raw!) {
      if (character === "(") depth += 1;
      if (character === ")") depth -= 1;
      if (character === "," && depth === 0) {
        parts.push(current.trim());
        current = "";
      } else current += character;
    }
    parts.push(current.trim());
    return parts.map((part) => part.replace(/\s+/g, " "));
  }
  /** A colour's alpha: an `rgba()` fourth channel, or 1 for a hex colour. */
  const alpha = (layer: string) => {
    const rgba = layer.match(/rgba\(([^)]*)\)/);
    return rgba === null ? 1 : Number(rgba[1]!.split(",")[3]);
  };
  const isRing = (layer: string) => /^0 0 0 1px\b/.test(layer);
  const largestDrop = (block: string, name: string) =>
    Math.max(
      ...layers(block, name)
        .filter((layer) => !layer.startsWith("inset") && !isRing(layer))
        .map(alpha),
    );
  const insetAlpha = (block: string, name: string) =>
    alpha(layers(block, name).find((layer) => layer.startsWith("inset"))!);
  const step = (block: string, top: string, bottom: string) =>
    Math.abs(luminance(token(block, top)) - luminance(token(block, bottom)));

  it.each(PALETTES)(
    "draws a select with less depth than a button (OWNER-265, %s)",
    (name, block) => {
      for (const state of ["", "-hover", "-pressed"]) {
        const button = step(
          block,
          `--h3-face${state}-top`,
          `--h3-face${state}-bottom`,
        );
        const select = step(
          block,
          `--h3-select-face${state}-top`,
          `--h3-select-face${state}-bottom`,
        );
        expect(select, `${name} face${state} luminance step`).toBeLessThan(
          button,
        );
      }
      expect(
        alpha(layers(block, "--h3-select-lift-top")[0]!),
        `${name} lift top-highlight alpha`,
      ).toBeLessThan(alpha(layers(block, "--h3-lift-top")[0]!));
      expect(
        largestDrop(block, "--h3-select-shadow"),
        `${name} largest drop-shadow alpha`,
      ).toBeLessThan(largestDrop(block, "--h3-lift-shadow"));
      expect(
        insetAlpha(block, "--h3-select-press-shadow"),
        `${name} press-shadow inset alpha`,
      ).toBeLessThan(insetAlpha(block, "--h3-press-shadow"));
      // The ring is the control's edge: a select is as clearly bounded as a button.
      expect(
        layers(block, "--h3-select-shadow").filter(isRing).map(alpha),
      ).toEqual(layers(block, "--h3-lift-shadow").filter(isRing).map(alpha));
    },
  );

  it("gives single-line fields the control height", () => {
    const field = declarations.match(
      /\.h3c input:not\(\[type="checkbox"\]\):not\(\[type="radio"\]\)\s*\{([^}]*)\}/,
    )?.[1];
    expect(field).toMatch(/min-block-size:\s*var\(--h3-control-height\)/);
  });

  //  F6, a regression of 3bbbe680f: the well rule's `:is` lifts `textarea` to, so
  // a floor there beat the 10rem floors of `.h3c textarea` and `.h3-app-mode-form textarea` and the
  // idea box fell to 54 px (duration.spec.ts). The shared floor stays on single-line inputs only.
  it("leaves multi-line fields their own height floor", () => {
    const well = declarations.match(
      /\.h3c :is\(input:not\(\[type="checkbox"\]\):not\(\[type="radio"\]\), textarea\)\s*\{([^}]*)\}/,
    )?.[1];
    expect(well).toBeDefined();
    expect(well).not.toMatch(/min-(block-size|height)\s*:/);
    for (const rule of [
      /\.h3c textarea\s*\{([^}]*)\}/g,
      /\.h3-app-mode-form textarea\s*\{([^}]*)\}/g,
    ]) {
      const floors = [...declarations.matchAll(rule)]
        .map((m) => m[1])
        .filter((b) => /min-height/.test(b));
      expect(floors.length, String(rule)).toBeGreaterThanOrEqual(1);
      for (const body of floors) expect(body).toMatch(/min-height:\s*10rem/);
    }
    // No other rule may put a block-size floor on a textarea through a higher-specificity list.
    const lists = [
      ...declarations.matchAll(/([^{}]*textarea[^{}]*)\{([^}]*)\}/g),
    ].filter(
      ([, selector]) => /:is\(/.test(selector) && /:not\(/.test(selector),
    );
    for (const [selector, body] of lists) {
      expect(body, selector.trim()).not.toMatch(/min-(block-size|height)\s*:/);
    }
  });
});

const NEUTRAL_FACE_STOPS = [
  "--h3-face-top",
  "--h3-face-bottom",
  "--h3-face-hover-top",
  "--h3-face-hover-bottom",
  "--h3-face-pressed-top",
  "--h3-face-pressed-bottom",
] as const;
const PRIMARY_FACE_STOPS = [
  "--h3-primary-face-top",
  "--h3-primary-face-bottom",
  "--h3-primary-face-hover-top",
  "--h3-primary-face-hover-bottom",
  "--h3-primary-face-pressed-top",
  "--h3-primary-face-pressed-bottom",
] as const;
const KEY_FACE_STOPS = [
  "--h3-key-face-top",
  "--h3-key-face-bottom",
  "--h3-key-face-hover-top",
  "--h3-key-face-hover-bottom",
  "--h3-key-face-pressed-top",
  "--h3-key-face-pressed-bottom",
] as const;
const SELECT_FACE_STOPS = [
  "--h3-select-face-top",
  "--h3-select-face-bottom",
  "--h3-select-face-hover-top",
  "--h3-select-face-hover-bottom",
  "--h3-select-face-pressed-top",
  "--h3-select-face-pressed-bottom",
] as const;
const KEY_PRESSED_STOPS = [
  "--h3-key-face-pressed-top",
  "--h3-key-face-pressed-bottom",
] as const;
const STAGE_HUES = [
  "--h3-stage-intent",
  "--h3-stage-media",
  "--h3-stage-understand",
  "--h3-stage-audit",
  "--h3-stage-execute",
] as const;

/** [foreground, every face stop it sits on, floor, what it is]: the pairs table of section 5.5. */
const FACE_PAIRS: readonly (readonly [
  string,
  readonly string[],
  number,
  string,
])[] = [
  ["--h3-text-primary", NEUTRAL_FACE_STOPS, 4.5, "primary text on a control"],
  ["--h3-text-body", NEUTRAL_FACE_STOPS, 4.5, "secondary text on a control"],
  ["--h3-text-muted", NEUTRAL_FACE_STOPS, 4.5, "secondary text on a control"],
  [
    "--h3-accent-ink-raised",
    NEUTRAL_FACE_STOPS.slice(0, 4),
    4.5,
    "accent ink inside a raised control, at rest and on hover",
  ],
  ["--h3-accent-text", PRIMARY_FACE_STOPS, 4.5, "text on a primary button"],
  ["--h3-danger-ink", DANGER_FACE_STOPS, 4.5, "text on a danger button"],
  ["--h3-text-primary", SELECT_FACE_STOPS, 4.5, "text on a select"],
  [
    "--h3-text-primary",
    SELECT_FACE_STOPS,
    3,
    "a select's chevron, drawn in its colour",
  ],
  ...STAGE_HUES.map(
    (hue) =>
      [hue, KEY_FACE_STOPS, 4.5, "an unselected stage badge's number"] as const,
  ),
  [
    "--h3-text-body",
    KEY_FACE_STOPS,
    4.5,
    "an unselected key's name and sub-label",
  ],
  [
    "--h3-text-muted",
    KEY_FACE_STOPS,
    4.5,
    "an unselected key's name and sub-label",
  ],
  [
    "--h3-text-primary",
    ["--h3-key-selected-top", "--h3-key-selected-bottom", ...KEY_PRESSED_STOPS],
    4.5,
    "text on the selected key, at rest and held",
  ],
  [
    "--h3-accent-ink",
    KEY_PRESSED_STOPS,
    3,
    "the selected key's ring while it is held",
  ],
];

describe("UI foundations: every pair a raised face carries", () => {
  it.each(PALETTES)(
    "clears its floor on every stop, opaque (%s)",
    (name, block) => {
      for (const [foreground, stops, floor, what] of FACE_PAIRS)
        for (const stop of stops) {
          const text = token(block, foreground);
          const face = token(block, stop);
          expect(
            contrast(text, face),
            `${name}: ${what}: ${foreground} ${text} on ${stop} ${face}`,
          ).toBeGreaterThanOrEqual(floor);
        }
    },
  );

  it.each(PALETTES)(
    "records the disabled text on the disabled face (%s)",
    (_name, block) => {
      // Recorded, not asserted (plan 4.4): WCAG 1.4.3 exempts inactive components.
      const ratio = Number(
        contrast(
          token(block, "--h3-text-disabled"),
          token(block, "--h3-face-disabled"),
        ).toFixed(2),
      );
      expect({ pair: "disabled", ratio }).toEqual({
        pair: "disabled",
        ratio: expect.any(Number),
      });
    },
  );
});

const workspaceDeclarations = readFileSync(
  join(process.cwd(), "src/components/nle/nleWorkspace.css"),
  "utf8",
).replace(/\/\*[\s\S]*?\*\//g, "");

describe("UI foundations: the type floor", () => {
  /** Every declared text size: `font-size`, a `font` shorthand, or a type-role token. */
  function textSizes(source: string) {
    return [
      ...source.matchAll(
        /(?<![-\w])(font-size|font|--h3-t-[a-z]+)\s*:\s*([^;{}]+)/g,
      ),
    ].map(([, property, value]) => ({
      declaration: `${property}: ${value!.replace(/\s+/g, " ").trim()}`,
      property: property!,
      length: value!.match(/(\d*\.?\d+)(px|rem)\b/),
      value: value!.trim(),
    }));
  }

  it.each([
    ["tokens.css", declarations],
    ["nleWorkspace.css", workspaceDeclarations],
  ] as const)("sets no text under 11 px in %s", (_file, source) => {
    const sizes = textSizes(source);
    expect(sizes.length, "the scan found the sheet's sizes").toBeGreaterThan(
      10,
    );
    // A size the scan cannot read would pass silently, so every font-size is a readable length.
    expect(
      sizes
        .filter((size) => size.property === "font-size" && size.length === null)
        .filter((size) => !/^(?:inherit|var\(--)/.test(size.value))
        .map((size) => size.declaration),
    ).toEqual([]);
    expect(
      sizes
        .filter((size) => size.length !== null)
        .filter(
          (size) =>
            Number(size.length![1]) * (size.length![2] === "rem" ? 16 : 1) < 11,
        )
        .map((size) => size.declaration),
    ).toEqual([]);
  });
});

/** The rule at `index`, and the at-rule preludes that enclose it. */
function enclosingAtRules(index: number): string[] {
  const stack: string[] = [];
  let preludeStart = 0;
  for (let at = 0; at < index; at += 1) {
    const char = declarations[at];
    if (char === "{") {
      stack.push(declarations.slice(preludeStart, at).trim());
      preludeStart = at + 1;
    } else if (char === "}") {
      stack.pop();
      preludeStart = at + 1;
    } else if (char === ";") preludeStart = at + 1;
  }
  return stack.filter((prelude) => prelude.startsWith("@"));
}

/** The body of the first rule whose selector is exactly `selector`. */
function ruleBody(selector: string): string | undefined {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return declarations.match(
    new RegExp(`(?:^|[}\\s])${escaped}\\s*\\{([^}]*)\\}`),
  )?.[1];
}

describe("UI foundations: four states from the shared rules", () => {
  it("draws the face from the face tokens", () => {
    const raised = declarations.match(
      /\.h3c :is\(button, select\):not\(\[data-h3-plain\]\)\s*\{([^}]*)\}/,
    )?.[1];
    expect(raised).toMatch(
      /background-image:\s*linear-gradient\(\s*180deg,\s*var\(--h3-face-top\),\s*var\(--h3-face-bottom\)\s*\)/,
    );
  });

  it("lets a held control show its pressed face under a hovering pointer (QUESTION-I509)", () => {
    // A mouse press is also a hover, and the hover rule outranks `:active`, so the hover rule
    // must exclude a held control or the pressed face never shows with a mouse.
    const selector = declarations.slice(
      hoverRuleStart(),
      declarations.indexOf("{", hoverRuleStart()),
    );
    expect(selector).toMatch(/:not\(\s*:active\s*\)/);
  });

  it("puts hover behind a pointer that can hover", () => {
    expect(enclosingAtRules(hoverRuleStart())).toContain(
      "@media (hover: hover)",
    );
    const link = declarations.indexOf(".h3c .h3-context-github:hover {");
    expect(link).toBeGreaterThan(-1);
    expect(enclosingAtRules(link)).toContain("@media (hover: hover)");
  });

  it("presses from the pressed face tokens", () => {
    const pressed = declarations.match(
      /\.h3c :is\(button, select\):not\(\[data-h3-plain\]\):active:not\(:disabled\)\s*\{([^}]*)\}/,
    )?.[1];
    expect(pressed).toMatch(
      /background-image:\s*linear-gradient\(\s*180deg,\s*var\(--h3-face-pressed-top\),\s*var\(--h3-face-pressed-bottom\)\s*\)/,
    );
  });

  it("disables with the disabled face, text and shadow, after every variant", () => {
    const selector = ".h3c :is(button, select):not([data-h3-plain]):disabled";
    const body = ruleBody(selector);
    expect(body).toMatch(/background:\s*var\(--h3-face-disabled\)/);
    expect(body).toMatch(/(?<![-\w])color:\s*var\(--h3-text-disabled\)/);
    expect(body).toMatch(/box-shadow:\s*var\(--h3-disabled-shadow\)/);
    // It ties the variants in specificity, so it has to come after them to win.
    const disabled = declarations.indexOf(`${selector} {`);
    for (const variant of [
      '.h3c button[data-variant="primary"]:not([data-h3-plain]) {',
      '.h3c button[data-variant="danger"]:not([data-h3-plain]) {',
    ])
      expect(disabled, variant).toBeGreaterThan(declarations.indexOf(variant));
  });

  it("draws a disabled icon tile in the boards' grey at full opacity", () => {
    //  (board 03 `.b:disabled`, REPLY-2176): an unavailable action's glyph is grey, not a
    // dimmed hue. The tile's rule ties the shared disabled block and comes later in the sheet.
    const selector = ".h3c button.h3-icon-button:disabled";
    const body = ruleBody(selector);
    expect(body, selector).toBeDefined();
    expect(body).toMatch(/(?<![-\w])color:\s*var\(--h3-text-disabled\)/);
    expect(body).toMatch(/opacity:\s*1\b/);
    const own = declarations.indexOf(`${selector} {`);
    expect(own).toBeGreaterThan(
      declarations.indexOf(
        ".h3c :is(button, select):not([data-h3-plain]):disabled {",
      ),
    );
    // Forced colours: the same selector, later, so the system colour still wins there.
    const forced = declarations.indexOf(`${selector} {`, own + 1);
    expect(forced, "the forced-colours rule").toBeGreaterThan(own);
    expect(enclosingAtRules(forced)).toContain(
      "@media (forced-colors: active)",
    );
    expect(
      declarations.slice(forced, declarations.indexOf("}", forced)),
    ).toMatch(/(?<![-\w])color:\s*GrayText/);
  });

  it("draws a select through its own variant of the face tokens (OWNER-265)", () => {
    const selector = ".h3c select:not([data-h3-plain])";
    const body = ruleBody(selector);
    expect(body, selector).toBeDefined();
    const redeclared = [
      ...body!.matchAll(/(--h3-[a-z-]+):\s*var\((--h3-[a-z-]+)\)/g),
    ].map(([, name, source]) => [name, source]);
    expect(redeclared).toEqual([
      ["--h3-face-top", "--h3-select-face-top"],
      ["--h3-face-bottom", "--h3-select-face-bottom"],
      ["--h3-face-hover-top", "--h3-select-face-hover-top"],
      ["--h3-face-hover-bottom", "--h3-select-face-hover-bottom"],
      ["--h3-face-pressed-top", "--h3-select-face-pressed-top"],
      ["--h3-face-pressed-bottom", "--h3-select-face-pressed-bottom"],
      ["--h3-lift-top", "--h3-select-lift-top"],
      ["--h3-lift-shadow", "--h3-select-shadow"],
      ["--h3-press-shadow", "--h3-select-press-shadow"],
    ]);
    // The native chevron is drawn in `color`, so the variant fixes it for every select.
    expect(body).toMatch(/(?<![-\w])color:\s*var\(--h3-text-primary\)/);
    expect(body).not.toMatch(
      /(?<![-\w])(?:background(?:-color|-image)?|border)\s*:/,
    );
    // It sits with the variants, before the disabled block (plan 5.5.1). The block outranks
    // it, (0,3,1) against (0,2,1), so a disabled select takes the disabled face and text.
    expect(
      declarations.indexOf(
        ".h3c :is(button, select):not([data-h3-plain]):disabled {",
      ),
    ).toBeGreaterThan(declarations.indexOf(`${selector} {`));
  });

  it("lets each variant re-declare the face tokens and set no background of its own", () => {
    for (const selector of [
      '.h3c button[data-variant="primary"]:not([data-h3-plain])',
      '.h3c button[data-variant="danger"]:not([data-h3-plain])',
      ".h3c .h3-icon-button",
      ".h3p-t > li > button",
    ]) {
      const body = ruleBody(selector);
      expect(body, selector).toBeDefined();
      expect(body, selector).toMatch(
        /--h3-face-top:\s*var\(--h3-[a-z-]+-top\)/,
      );
      expect(body, selector).toMatch(
        /--h3-face-bottom:\s*var\(--h3-[a-z-]+-bottom\)/,
      );
      expect(body, selector).not.toMatch(
        /(?<![-\w])background(?:-color|-image)?\s*:/,
      );
    }
    // The primary, danger and icon-tile edges are the ring of their shadow (plan 5.5), so they draw
    // no border of their own over the shared transparent one.
    for (const selector of [
      '.h3c button[data-variant="primary"]:not([data-h3-plain])',
      '.h3c button[data-variant="danger"]:not([data-h3-plain])',
      ".h3c .h3-icon-button",
    ])
      expect(ruleBody(selector), selector).not.toMatch(
        /(?<![-\w])border(?:-color)?\s*:/,
      );
  });
});

describe("UI foundations: the accent by role", () => {
  it.each([
    ["tokens.css", declarations],
    ["nleWorkspace.css", workspaceDeclarations],
  ] as const)(
    "draws text and focus rings in the ink, never the fill, in %s",
    (_file, source) => {
      // The fill measures 2.84 on the control: under 3:1 for a ring and under 4.5:1 for text.
      expect(
        [
          ...source.matchAll(
            /(?<![-\w])(?:color|outline(?:-color)?)\s*:[^;{}]*var\(--h3-(?:nle-)?accent\)[^;{}]*/g,
          ),
        ].map(([match]) => match.replace(/\s+/g, " ")),
      ).toEqual([]);
    },
  );

  it("draws the accent borders in the ink", () => {
    expect(ruleBody(".h3-reference-chip:hover:not(:disabled)")).toMatch(
      /border-color:\s*var\(--h3-accent-ink\)/,
    );
    // The proposal sentence is a status line: body text, and no rule of its own at its side.
    expect(ruleBody(".h3-proposal")).toBeUndefined();
    expect(ruleBody(".h3c .h3-text")).toMatch(/color:\s*var\(--h3-text-body\)/);
    expect(ruleBody(".h3c .h3-context-github:hover")).toMatch(
      /border-color:\s*color-mix\(\s*in srgb,\s*var\(--h3-accent-ink\)/,
    );
  });

  it("gives the editor's dialog and popover their own elevation", () => {
    // A reference may carry a fallback (`var(--h3-lift-shadow, …)`), so match the name, not `)`.
    expect(workspaceDeclarations).not.toMatch(/var\(--h3-lift-shadow\s*[,)]/);
    expect(
      workspaceDeclarations.match(/var\(--h3-overlay-shadow\s*[,)]/g)?.length ??
        0,
    ).toBe(2);
  });
});

describe("UI foundations: a tone chip's tint over its surface", () => {
  it.each(PALETTES)(
    "holds the blocker chip at 4.5 on its banner (QUESTION-I516, %s)",
    (name, block) => {
      // A tone chip draws its text over a tint of itself, so its contrast depends on the surface
      // under the tint, which the foreground-by-surface audit does not composite.
      const surface = ruleBody(".h3p-bb")?.match(
        /(?<![-\w])background:\s*var\((--h3-[a-z0-9-]+)\)/,
      )?.[1];
      expect(surface, "the banner's background token").toBeDefined();
      const chip = ruleBody('.h3p-c[data-tone="danger"]');
      expect(chip).toMatch(/(?<![-\w])color:\s*var\(--h3-tone-danger\)/);
      const tint = chip?.match(
        /background:\s*color-mix\(\s*in srgb,\s*var\(--h3-tone-danger\)\s*([0-9.]+)%,\s*transparent\s*\)/,
      )?.[1];
      expect(tint, "the danger chip's tint").toBeDefined();
      const alpha = Number.parseFloat(tint!) / 100;
      const tone = token(block, "--h3-tone-danger");
      const under = token(block, surface!);
      const channels = (hex: string) =>
        [1, 3, 5].map(
          (index) => Number.parseInt(hex.slice(index, index + 2), 16) / 255,
        );
      const [toneChannels, underChannels] = [channels(tone), channels(under)];
      const tinted = channelLuminance(
        toneChannels.map((channel, index) =>
          linear(alpha * channel + (1 - alpha) * underChannels[index]!),
        ),
      );
      const text = luminance(tone);
      const ratio =
        (Math.max(text, tinted) + 0.05) / (Math.min(text, tinted) + 0.05);
      expect(
        ratio,
        `${name}: ${tone} over ${tint}% on ${surface} ${under}`,
      ).toBeGreaterThanOrEqual(4.5);
    },
  );
});

describe("M21-17 S4: every switch scope draws the switch, and out-ranks the fixed-size rules", () => {
  const SCOPES = [
    ".h3s-r",
    ".h3s-recovery-toggle",
    ".h3-project-recovery-toggle",
    ".h3-nle-form label",
    // The editor's text-style switches: a label that is a direct child of a property body.
    ".h3-nle-property-body > label",
  ];
  /** Selectors that style a switch, whitespace-normalised (Prettier breaks the long one). */
  const switchSelectors = [...declarations.matchAll(/([^{}]+)\{/g)]
    .map((match) =>
      match[1]!
        .replace(/\s+/g, " ")
        .replace(/\( /g, "(")
        .replace(/ \)/g, ")")
        .trim(),
    )
    .filter((selector) => selector.includes('[role="switch"]'));

  it("lists the same scopes in every switch rule and in its forced-colors twin", () => {
    // 6 rules (track, knob, checked track, checked knob, disabled, focus) + 2 forced-colors rules.
    expect(switchSelectors).toHaveLength(8);
    for (const selector of switchSelectors) {
      expect(selector.startsWith(`.h3c :is(${SCOPES.join(", ")}) input[`)).toBe(
        true,
      );
    }
  });

  it("keeps the scope list's specificity above the four fixed-size rules", () => {
    // `:is()` takes its most specific argument: `.h3-nle-form label` is (0,1,1), so the whole
    // selector is (0,4,2). The rivals are (0,3,1), (0,2,1), (0,2,2) and (0,3,2).
    const rivals = [
      '.h3c .h3s-recovery-toggle input[type="checkbox"] {',
      ".h3c .h3-project-recovery-toggle input {",
    ];
    for (const rival of rivals) expect(declarations).toContain(rival);
    const nle = readFileSync(
      join(process.cwd(), "src/components/nle/nleWorkspace.css"),
      "utf8",
    );
    expect(nle).toContain('.h3-nle-form label > input[type="checkbox"] {');
    // The fourth rival is the one the editor's text-style switches meet: it sets a minimum
    // height, a border, a background and a radius on every input of a property body.
    expect(nle).toContain(
      ".h3c .h3-nle-dialog .h3-nle-property-body > label > input,",
    );
    expect(SCOPES).toContain(".h3-nle-form label");
    expect(SCOPES).toContain(".h3-nle-property-body > label");
  });

  it("resets what the property-body input rule sets, on the switch track", () => {
    // The track rule must clear `min-height` (the rival's 30 px floor would keep the track 30 px
    // tall) and the border (the rival's 1 px line would shift the knob). Neither is set by the
    // other switch scopes, so both resets are harmless there.
    const track = declarations.slice(
      declarations.indexOf("appearance: none;"),
      declarations.indexOf("}", declarations.indexOf("appearance: none;")),
    );
    expect(track).toContain("min-height: 0;");
    expect(track).toContain("border: 0;");
  });
});
