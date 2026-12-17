import { expect, test, type Page } from "../fixtures/h3Page";
import { SUPPORTED_LOCALES, type Locale } from "../../../src/i18n/catalog";
import { routeGenericFixtureMedia } from "../helpers/genericFixtureMedia";

// Hint text takes its container's full width, stands 6px off a control it sits flush under, and
// is one step smaller in the hint ink. Only computed CSS values and laid-out widths are asserted.
// The last test takes pictures and asserts no style, so that it also runs on the earlier styles.

const THEMES = ["dark", "light"] as const;
type Theme = (typeof THEMES)[number];
const INK: Record<Theme, string> = {
  dark: "rgb(110, 168, 255)",
  light: "rgb(26, 86, 196)",
};
const PRESETS = ["empty", "sample", "audio-only", "overflow"] as const;

type Hint = Readonly<{
  cap: string;
  ink: string;
  size: string;
  leading: number;
  marginTop: string;
  tag: string;
  parent: string;
  underControl: boolean;
  width: number;
  available: number;
}>;

async function setTheme(page: Page, theme: Theme) {
  await page.evaluate(
    (value) => document.documentElement.setAttribute("data-theme", value),
    theme,
  );
}

async function openPicker(
  page: Page,
  locale: Locale,
  theme: Theme,
  preset: (typeof PRESETS)[number],
) {
  await page.goto("/?mode=reference-picker");
  await page.getByLabel("Picker locale").selectOption(locale);
  await page.getByLabel("Picker preset").selectOption(preset);
  await setTheme(page, theme);
  await expect(page.locator(".h3-reference-source-fieldset")).toBeVisible();
}

// Nothing in the bin and nothing on the timeline, so that the editor shows its empty states.
async function openEditor(page: Page, locale: Locale, theme: Theme) {
  await routeGenericFixtureMedia(page);
  await page.goto(
    `/nleWorkspace.html?shape=smoke&zeroClips=1&locale=${locale}`,
  );
  await setTheme(page, theme);
  await page.getByRole("button", { name: "Open full editor" }).click();
  await expect(page.locator(".h3-hint").first()).toBeVisible();
}

async function hints(page: Page, selector = ".h3-hint"): Promise<Hint[]> {
  return page.locator(selector).evaluateAll((nodes) =>
    nodes
      .filter((node) => node.getClientRects().length > 0)
      .map((node) => {
        const style = getComputedStyle(node);
        const parent = node.parentElement!;
        const around = getComputedStyle(parent);
        const before = node.previousElementSibling;
        return {
          cap: style.maxInlineSize,
          ink: style.color,
          size: style.fontSize,
          leading:
            Number.parseFloat(style.lineHeight) /
            Number.parseFloat(style.fontSize),
          marginTop: style.marginTop,
          tag: node.tagName,
          parent: parent.className,
          underControl: before !== null && !before.matches(".h3-hint, legend"),
          width: node.getBoundingClientRect().width,
          available:
            parent.clientWidth -
            Number.parseFloat(around.paddingLeft) -
            Number.parseFloat(around.paddingRight) -
            Number.parseFloat(style.marginLeft) -
            Number.parseFloat(style.marginRight),
        };
      }),
  );
}

function expectHintStyle(hint: Hint, locale: Locale, theme: Theme) {
  const han = locale !== "en";
  expect(hint.cap, hint.parent).toBe("none");
  expect(hint.ink, hint.parent).toBe(INK[theme]);
  expect(hint.size, hint.parent).toBe(han ? "12px" : "11px");
  expect(hint.leading, hint.parent).toBeCloseTo(han ? 1.5 : 1.27, 2);
}

test("reference source hints take the hint style, spacing and full width", async ({
  page,
}) => {
  test.setTimeout(180_000);
  await page.setViewportSize({ width: 704, height: 1100 });
  const seen = { flush: 0, soundtrack: 0, direct: 0 };
  for (const locale of SUPPORTED_LOCALES)
    for (const theme of THEMES)
      for (const preset of PRESETS) {
        await openPicker(page, locale, theme, preset);
        for (const hint of await hints(
          page,
          ".h3-reference-source-fieldset .h3-hint",
        )) {
          expectHintStyle(hint, locale, theme);
          expect(Math.abs(hint.width - hint.available)).toBeLessThanOrEqual(1);
          if (hint.tag === "SPAN") {
            seen.soundtrack += 1;
            expect(hint.marginTop).toBe("6px");
          } else if (hint.parent.includes("h3-reference-kind")) {
            seen.flush += 1;
            expect(hint.marginTop).toBe(hint.underControl ? "6px" : "0px");
          } else {
            seen.direct += 1;
            expect(hint.marginTop).toBe("0px");
          }
        }
      }
  // A preset that stops showing one of these placements must not leave it unchecked.
  expect(seen.flush).toBeGreaterThan(0);
  expect(seen.soundtrack).toBeGreaterThan(0);
  expect(seen.direct).toBeGreaterThan(0);
});

test("connect section and editor hints take the hint style", async ({
  page,
}) => {
  test.setTimeout(120_000);
  await page.setViewportSize({ width: 704, height: 900 });
  for (const locale of SUPPORTED_LOCALES)
    for (const theme of THEMES) {
      await page.goto("/?mode=connect-guidance");
      await page.getByLabel("Guidance locale").selectOption(locale);
      await setTheme(page, theme);
      const found = await hints(page, ".h3-app-mode-connect > .h3-hint");
      expect(found.length).toBeGreaterThan(0);
      for (const hint of found) {
        expectHintStyle(hint, locale, theme);
        expect(hint.marginTop).toBe(hint.underControl ? "6px" : "0px");
      }
    }
  await page.setViewportSize({ width: 1440, height: 900 });
  let projectHints = 0;
  for (const locale of SUPPORTED_LOCALES)
    for (const theme of THEMES) {
      await openEditor(page, locale, theme);
      const found = await hints(page);
      expect(found.length).toBeGreaterThan(0);
      for (const hint of found) expectHintStyle(hint, locale, theme);
      projectHints += (await hints(page, ".h3-nle-project-hint")).length;
    }
  // The inspector's own rule for this hint is stronger than the shared one.
  expect(projectHints).toBeGreaterThan(0);
});

// The pictures are split into one test per (width, locale) for the picker and connect pictures and one per locale
// for the editor pictures. Do not merge them back into one test: that single test made about 66 page loads under a
// 240 s budget and timed out on the Hosted Windows runner, where the timeout lands on whatever call is open at the
// time. Each part keeps its own, smaller budget, so that a slow runner fails one part with a clear name instead.
const PICTURE_WIDTHS = [704, 1440] as const;
const PICTURE_TIMEOUT_MS = 120_000;

for (const width of PICTURE_WIDTHS)
  for (const locale of SUPPORTED_LOCALES)
    test(`pictures of the hint placements: picker and connect, ${locale} at ${width}`, async ({
      page,
    }, testInfo) => {
      test.setTimeout(PICTURE_TIMEOUT_MS);
      const shot = (name: string) => testInfo.outputPath(`${name}.png`);
      await page.setViewportSize({ width, height: 1100 });
      for (const theme of THEMES) {
        for (const preset of PRESETS) {
          await openPicker(page, locale, theme, preset);
          await page.locator(".h3-reference-source-fieldset").screenshot({
            path: shot(`picker-${locale}-${theme}-${width}-${preset}`),
          });
        }
        await page.goto("/?mode=connect-guidance");
        await page.getByLabel("Guidance locale").selectOption(locale);
        await setTheme(page, theme);
        await page
          .locator(".h3-app-mode-connect")
          .screenshot({ path: shot(`connect-${locale}-${theme}-${width}`) });
      }
    });

for (const locale of SUPPORTED_LOCALES)
  test(`pictures of the hint placements: editor, ${locale} at 1440`, async ({
    page,
  }, testInfo) => {
    test.setTimeout(PICTURE_TIMEOUT_MS);
    const shot = (name: string) => testInfo.outputPath(`${name}.png`);
    await page.setViewportSize({ width: 1440, height: 900 });
    for (const theme of THEMES) {
      await openEditor(page, locale, theme);
      await page.screenshot({ path: shot(`editor-${locale}-${theme}-1440`) });
    }
  });
