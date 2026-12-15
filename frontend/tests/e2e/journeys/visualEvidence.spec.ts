import { expect, test } from "../fixtures/h3Page";
import {
  observeHarnessBoot,
  reportHarnessBootFacts,
} from "../helpers/harnessBoot";

/**
 *  AC-12 and AC-17 — the evidence lane for the visual system.
 *
 * Everything here is measured in a real layout engine, because that is the only
 * place these claims can be true or false: a static rule can say a control is
 * 26px, but only a rendered box can say whether it overflowed the column at
 * 480px in Traditional Chinese.
 */

test.beforeEach(async ({ page }) => {
  //  part C: this harness page has no boot sentinel, so a module that fails to load shows
  // only as a button that never appears and a 60 s timeout (the Hosted Windows failure of the
  // controls test). Observe the page from the first request, and print what failed to load when a
  // test fails; no wait, timeout or assertion of any test changes.
  observeHarnessBoot(page);
  await page.goto("/?mode=production");
});

test.afterEach(async ({ page }, testInfo) => {
  if (testInfo.status !== testInfo.expectedStatus) reportHarnessBootFacts(page);
});

const LOCALES = ["en", "zh-TW", "zh-CN"] as const;
/** The product floor and the declared narrow breakpoint. */
const WIDTHS = [704, 480] as const;

async function setSidebarWidth(
  page: import("@playwright/test").Page,
  width: number,
): Promise<void> {
  await page.setViewportSize({ width: width + 360, height: 1000 });
  await page
    .locator("#production-sidebar-container")
    .evaluate((node, value) => {
      (node as HTMLElement).style.width = `${value}px`;
      (node as HTMLElement).style.maxWidth = "none";
    }, width);
  await expect(page.locator("#production-sidebar-container")).toHaveCSS(
    "width",
    `${width}px`,
  );
}

/** The page tab and the field are themselves localised, so both are matched
 *  across the closed locale set rather than by whichever name happens to be
 *  showing when the switch is made. */
const SETTINGS_TAB = /^(?:Settings|設定|设置)$/;
const LANGUAGE_FIELD = /^(?:Language|語言|语言)$/;
const PRODUCTION_TAB = /^(?:Production|導演台|导演台)$/;

async function setLocale(
  page: import("@playwright/test").Page,
  locale: string,
): Promise<void> {
  await page.getByRole("button", { name: SETTINGS_TAB }).click();
  await page.getByLabel(LANGUAGE_FIELD).selectOption(locale);
  // The write is asynchronous: the panel re-declares its language only once the
  // host has acknowledged it. Returning before that let a one-shot
  // `evaluate()` measure the previous locale's computed styles, which is
  // exactly the race the CJK variant test hit once the harness write acquired a
  // real delay. `lang` is the right thing to wait on rather than an arbitrary
  // pause, because it is the same signal the CJK variant itself keys on.
  await expect(page.locator("section.h3c")).toHaveAttribute("lang", locale);
}

test("the status band and the segment row hold in three locales at both widths", async ({
  page,
}) => {
  // AC--17. Chinese renders the same content in noticeably fewer glyphs,
  // so both failure directions are checked: overflow in `en`, and a band or row
  // that has collapsed to nothing in `zh-*`.
  for (const locale of LOCALES) {
    await setLocale(page, locale);
    await page.getByRole("button", { name: PRODUCTION_TAB }).click();
    for (const width of WIDTHS) {
      await setSidebarWidth(page, width);
      const shell = page.locator(".h3c");
      const overflow = await shell.evaluate(
        (node) => node.scrollWidth - node.clientWidth,
      );
      expect(overflow, `${locale} @ ${width}`).toBeLessThanOrEqual(0);

      const band = page.locator(".h3p-i");
      const bandBox = await band.boundingBox();
      expect(bandBox, `${locale} @ ${width} band`).not.toBeNull();
      // Under-fill is a regression too: a band that has lost its content reads
      // as a broken header rather than as a quiet one.
      expect(bandBox!.width, `${locale} @ ${width} band width`).toBeGreaterThan(
        width * 0.6,
      );
      expect(
        bandBox!.height,
        `${locale} @ ${width} band height`,
      ).toBeGreaterThan(16);

      const row = page.locator(".h3p-s > li").first();
      const rowBox = await row.boundingBox();
      expect(rowBox, `${locale} @ ${width} row`).not.toBeNull();
      expect(
        rowBox!.width,
        `${locale} @ ${width} row width`,
      ).toBeLessThanOrEqual(width);

      const footer = page.locator(".h3p-f");
      await expect(footer, `${locale} @ ${width} footer`).toBeVisible();
    }
  }
  await setLocale(page, "en");
});

test("the CJK type variant activates and raises the floor it declares", async ({
  page,
}) => {
  // AC--16. A variant nothing activates is a rule with no effect, so the
  // measurement is of rendered computed styles, not of the stylesheet.
  await page.getByRole("button", { name: PRODUCTION_TAB }).click();
  await setSidebarWidth(page, 704);
  const label = page.locator(".h3p-k").first();
  const latin = await label.evaluate((node) => {
    const style = getComputedStyle(node);
    return {
      size: Number.parseFloat(style.fontSize),
      transform: style.textTransform,
      tracking: style.letterSpacing,
    };
  });
  // The UI foundations retire the 9.5 px all-capitals label (C5): Latin labels are
  // sentence case at the 12 px floor, untracked, like the Han variant below.
  expect(latin.transform).toBe("none");
  expect(["normal", "0px"]).toContain(latin.tracking);

  await setLocale(page, "zh-TW");
  await page.getByRole("button", { name: PRODUCTION_TAB }).click();
  await setSidebarWidth(page, 704);
  const cjk = await page
    .locator(".h3p-k")
    .first()
    .evaluate((node) => {
      const style = getComputedStyle(node);
      return {
        size: Number.parseFloat(style.fontSize),
        transform: style.textTransform,
        tracking: style.letterSpacing,
      };
    });
  // `uppercase` is a no-op on Han glyphs and tracking reads as broken spacing,
  // so the Han variant drops both; it never sits below the Latin size.
  expect(cjk.transform).toBe("none");
  expect(["normal", "0px"]).toContain(cjk.tracking);
  expect(latin.size).toBe(12);
  expect(cjk.size).toBe(12);
  expect(cjk.size).toBeGreaterThanOrEqual(latin.size);
  expect(cjk.size).toBeGreaterThanOrEqual(11.5);
  await setLocale(page, "en");
});

test("controls clear the target size, depress, and stand down for the platform", async ({
  page,
}) => {
  // AC--07 and AC--12.
  await page.getByRole("button", { name: PRODUCTION_TAB }).click();
  await setSidebarWidth(page, 704);
  const boxes = await page.locator(".h3p button:visible").evaluateAll((nodes) =>
    nodes.map((node) => {
      const box = node.getBoundingClientRect();
      return {
        name: (node.textContent ?? "").trim().slice(0, 24),
        min: Math.min(box.width, box.height),
      };
    }),
  );
  expect(boxes.length).toBeGreaterThan(4);
  for (const box of boxes)
    expect(box.min, `${box.name} target size`).toBeGreaterThanOrEqual(24);

  // Under reduced motion nothing on a control animates. `:active` styles cannot
  // be read back from `getComputedStyle`, so the rule that removes the
  // depression is asserted statically in tests/m21_03VisualSystem.test.ts and
  // what is measured here is the part a browser can answer: the media query is
  // honoured and no transition survives it.
  await page.emulateMedia({ reducedMotion: "reduce" });
  const motion = await page
    .locator(".h3p button")
    .first()
    .evaluate((node) => ({
      honoured: window.matchMedia("(prefers-reduced-motion: reduce)").matches,
      transition: getComputedStyle(node).transitionDuration,
    }));
  expect(motion.honoured).toBe(true);
  expect(
    motion.transition.split(",").every((value) => value.trim() === "0s"),
  ).toBe(true);
  await page.emulateMedia({ reducedMotion: null });

  // Forced colours: the spine keeps a visible shape and the prompt overlay
  // stands down so the field paints its own text again.
  await page.emulateMedia({ forcedColors: "active" });
  await expect(page.locator(".h3p-sp > i").first()).toBeVisible();
  await page.emulateMedia({ forcedColors: null });
});

test("shared controls expose state-correct cursor semantics", async ({
  page,
}) => {
  const root = page.locator("section.h3c");
  const contextTab = page.getByRole("button", { name: "Context", exact: true });
  await expect(contextTab).toHaveAttribute("aria-current", "page");
  const selectedBackground = await contextTab.evaluate(
    (node) => getComputedStyle(node).backgroundColor,
  );
  await expect(contextTab).toHaveCSS("cursor", "pointer");
  await contextTab.hover();
  await expect(contextTab).toHaveCSS("cursor", "pointer");
  expect(
    await contextTab.evaluate((node) => getComputedStyle(node).backgroundColor),
  ).toBe(selectedBackground);

  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await expect(page.getByLabel("Language", { exact: true })).toHaveCSS(
    "cursor",
    "pointer",
  );

  // The ordinary harness has no stable product state with a disabled select.
  // These closed fixtures exercise the shipped cascade without pretending to
  // be component evidence; NoticeSurface behavior remains unit-tested.
  await root.evaluate((node) => {
    const fixture = document.createElement("div");
    fixture.id = "cursor-contract-fixture";
    fixture.innerHTML = `
      <button id="cursor-enabled" type="button" aria-selected="true">Enabled</button>
      <select id="cursor-enabled-select" aria-label="Enabled fixture select"><option>One</option></select>
      <button id="cursor-disabled" type="button" disabled>Disabled</button>
      <select id="cursor-disabled-select" aria-label="Disabled fixture select" disabled><option>One</option></select>
      <button id="cursor-plain" type="button" data-h3-plain>Plain</button>
      <span id="cursor-noninteractive">Text</span>
    `;
    fixture
      .querySelector("#cursor-plain")
      ?.addEventListener("click", (event) => {
        (event.currentTarget as HTMLElement).dataset.clicked = "true";
      });
    node.append(fixture);
  });

  for (const selector of ["#cursor-enabled", "#cursor-enabled-select"])
    await expect(page.locator(selector)).toHaveCSS("cursor", "pointer");

  for (const selector of ["#cursor-disabled", "#cursor-disabled-select"]) {
    await expect(page.locator(selector)).toBeDisabled();
    await expect(page.locator(selector)).toHaveCSS("cursor", "not-allowed");
  }

  const plain = page.locator("#cursor-plain");
  expect(
    await plain.evaluate((node) => getComputedStyle(node).cursor),
  ).not.toBe("pointer");
  await plain.click();
  await expect(plain).toHaveAttribute("data-clicked", "true");
  expect(
    await page
      .locator("#cursor-noninteractive")
      .evaluate((node) => getComputedStyle(node).cursor),
  ).not.toBe("pointer");
});

test("the sequence track selects, and the keyboard reaches every stage of it", async ({
  page,
}) => {
  // AC--01 and AC--12: navigation is real, and it is reachable
  // without a pointer.
  await page.getByRole("button", { name: PRODUCTION_TAB }).click();
  await setSidebarWidth(page, 704);
  const tile = page
    .getByRole("button", { name: "Select segment 2", exact: true })
    .first();
  await tile.focus();
  await expect(tile).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.locator(".h3p-s > li[data-edit-target]")).toHaveCount(1);
  await expect(
    page.locator(".h3p-s > li[data-edit-target] .h3p-ss"),
  ).toHaveCount(1);
  // Exactly one row is expanded, whatever the window shows.
  await expect(page.locator(".h3p-s > li .h3p-ss")).toHaveCount(1);
});

test("the backing plate is translucent while panels and controls keep their authority", async ({
  page,
}) => {
  await page.getByRole("button", { name: PRODUCTION_TAB }).click();
  await setSidebarWidth(page, 704);

  const alpha = async (selector: string): Promise<number> =>
    page
      .locator(selector)
      .first()
      .evaluate((node) => {
        const canvas = document.createElement("canvas");
        canvas.width = 1;
        canvas.height = 1;
        const context = canvas.getContext("2d");
        if (context === null) throw new Error("2D canvas unavailable");
        context.clearRect(0, 0, 1, 1);
        context.fillStyle = getComputedStyle(node).backgroundColor;
        context.fillRect(0, 0, 1, 1);
        return context.getImageData(0, 0, 1, 1).data[3]! / 255;
      });

  const root = page.locator("section.h3c");
  for (const theme of ["dark", "light"] as const) {
    await root.evaluate((node, value) => {
      if (value === "light") node.setAttribute("data-theme", "light");
      else node.removeAttribute("data-theme");
    }, theme);

    expect(await alpha("section.h3c"), `${theme} plate`).toBeCloseTo(0.28, 2);
    expect(await alpha(".h3p-l > section"), `${theme} panel`).toBeLessThan(1);
    expect(await alpha(".h3p button"), `${theme} control`).toBe(1);
    await expect(page.locator(".h3p button").first()).toBeEnabled();
  }

  await root.evaluate((node) => node.classList.add("h3-reduced-transparency"));
  expect(await alpha("section.h3c"), "reduced-transparency plate").toBe(1);
  expect(await alpha(".h3p-l > section"), "reduced-transparency panel").toBe(1);
});

/**
 *  L5 (plan 7.2, 7.3): the existing overflow check, extended to the new bar and keys. At the
 * product floor and the narrow breakpoint, in three locales, no box in the bar or in a strip of
 * keys is wider than its own box allows, and no part of a key's text leaves the key. A span is
 * inline, so its clip is read from its rectangle against the content box of the key that holds it.
 */
async function clippedText(
  page: import("@playwright/test").Page,
  boxes: string,
  parts: string,
): Promise<string[]> {
  return page.evaluate(
    ([boxSelector, partSelector]) => {
      const offenders: string[] = [];
      const name = (node: Element) =>
        `${node.tagName.toLowerCase()}.${[...node.classList].join(".")} "${(
          node.textContent ?? ""
        ).trim()}"`;
      for (const box of document.querySelectorAll<HTMLElement>(boxSelector)) {
        if (box.getClientRects().length === 0) continue;
        if (box.scrollWidth > box.clientWidth + 1)
          offenders.push(
            `${name(box)} scroll ${box.scrollWidth} > client ${box.clientWidth}`,
          );
        const style = getComputedStyle(box);
        const outer = box.getBoundingClientRect();
        const left =
          outer.left +
          parseFloat(style.borderLeftWidth) +
          parseFloat(style.paddingLeft);
        const right =
          outer.right -
          parseFloat(style.borderRightWidth) -
          parseFloat(style.paddingRight);
        for (const part of box.querySelectorAll<HTMLElement>(partSelector)) {
          for (const rect of part.getClientRects()) {
            if (rect.width === 0) continue;
            if (rect.left < left - 0.5 || rect.right > right + 0.5)
              offenders.push(
                `${name(part)} [${rect.left.toFixed(1)}, ${rect.right.toFixed(1)}] outside [${left.toFixed(1)}, ${right.toFixed(1)}]`,
              );
          }
        }
      }
      return offenders;
    },
    [boxes, parts] as const,
  );
}

test("the bar and its page keys hold in three locales at both widths", async ({
  page,
}) => {
  for (const locale of LOCALES) {
    await setLocale(page, locale);
    for (const width of WIDTHS) {
      await setSidebarWidth(page, width);
      for (const pageTab of [PRODUCTION_TAB, SETTINGS_TAB]) {
        await page.getByRole("button", { name: pageTab }).click();
        const where = `${locale} @ ${width} ${pageTab.source}`;
        const header = page.locator("header.h3-context-header");
        expect(
          await header.evaluate((node) => node.scrollWidth - node.clientWidth),
          `${where} bar`,
        ).toBeLessThanOrEqual(0);
        expect(
          await clippedText(
            page,
            "header.h3-context-header, nav.h3n, .h3-context-heading, .h3-context-metadata",
            "nav.h3n button, .h3-context-heading h2, .h3-context-metadata > *",
          ),
          `${where} bar`,
        ).toEqual([]);
        expect(
          await clippedText(page, "nav.h3n button", "nav.h3n button"),
          `${where} page keys`,
        ).toEqual([]);
        expect(
          await clippedText(
            page,
            ".h3-director-tabs, .h3-director-tabs button",
            ".h3-director-tabs button",
          ),
          `${where} function tabs`,
        ).toEqual([]);
      }
      // L5, by the planner's ruling (REPLY-1755): the App Mode stage tabs on the Context page. A name
      // breaks only at its slash, so no part leaves its tab, and the five tabs share one height that
      // keeps the 44 px floor.
      await page.locator('nav.h3n button[data-page-id="context"]').click();
      const where = `${locale} @ ${width} Context`;
      await expect(page.locator(".h3-app-mode-tabs button")).toHaveCount(5);
      expect(
        await clippedText(
          page,
          ".h3-app-mode-tabs, .h3-app-mode-tabs button",
          ".h3-app-mode-tabs .h3-stage-tab-part",
        ),
        `${where} App Mode tabs`,
      ).toEqual([]);
      const heights = await page
        .locator(".h3-app-mode-tabs button")
        .evaluateAll((tabs) =>
          tabs.map((tab) => tab.getBoundingClientRect().height),
        );
      expect(
        Math.max(...heights) - Math.min(...heights),
        `${where} App Mode tab heights ${heights.join(", ")}`,
      ).toBeLessThanOrEqual(0.5);
      expect(
        Math.min(...heights),
        `${where} App Mode tab floor`,
      ).toBeGreaterThanOrEqual(44);
    }
  }
  await setLocale(page, "en");
});

// L5, by the planner's ruling (REPLY-1770 ruling 3): the settings rows under the fixed control
// column (`minmax(0, 1fr) minmax(10rem, 16rem)`). At the product floor and at 480 px, in three
// locales, no row scrolls, no label or switch label is clipped, and every part of a row stays inside
// the row's content box; a label wraps in its flexible column instead.
test("the settings rows hold in three locales at both widths", async ({
  page,
}) => {
  for (const locale of LOCALES) {
    await setLocale(page, locale);
    for (const width of WIDTHS) {
      await setSidebarWidth(page, width);
      const where = `${locale} @ ${width} Settings`;
      const rows = await page
        .locator(".h3s-r")
        .evaluateAll(
          (nodes) =>
            nodes.filter((node) => node.getClientRects().length > 0).length,
        );
      // This harness's Settings page draws two rows, language and the provider profile; the floor
      // keeps the check from passing on an empty page.
      expect(rows, `${where} rows`).toBeGreaterThanOrEqual(2);
      expect(
        await page
          .locator(".h3c")
          .evaluate((node) => node.scrollWidth - node.clientWidth),
        `${where} shell`,
      ).toBeLessThanOrEqual(0);
      expect(
        await clippedText(
          page,
          ".h3s-r, .h3s-r > label, .h3s-r > .h3s-recovery-toggle",
          ".h3s-r > *",
        ),
        `${where} rows`,
      ).toEqual([]);
    }
  }
  await setLocale(page, "en");
});

test("the stage keys hold in three locales at both widths", async ({
  page,
}) => {
  for (const locale of LOCALES) {
    await page.goto(`/?mode=assisted&locale=${locale}`);
    for (const width of WIDTHS) {
      // The assisted harness lays the sidebar across the viewport; the viewport is corrected once by
      // the measured difference, so a harness margin cannot shift the width.
      await page.setViewportSize({ width, height: 1000 });
      const root = page.locator(".h3c:has(header.h3-context-header)").first();
      const measured = await root.evaluate(
        (node) => node.getBoundingClientRect().width,
      );
      if (Math.abs(measured - width) > 0.5)
        await page.setViewportSize({
          width: Math.round(2 * width - measured),
          height: 1000,
        });
      expect(
        await root.evaluate((node) => node.getBoundingClientRect().width),
      ).toBeCloseTo(width, 0);
      const where = `${locale} @ ${width}`;
      await expect(page.locator(".h3-stage-tab")).toHaveCount(5);
      expect(
        await clippedText(
          page,
          ".h3-stage-tabs, .h3-stage-tab",
          ".h3-stage-badge, .h3-stage-tab > span, .h3-stage-tab-part, .h3-stage-tab small",
        ),
        `${where} stage keys`,
      ).toEqual([]);
      expect(
        await clippedText(
          page,
          "header.h3-context-header, nav.h3n button",
          "nav.h3n button",
        ),
        `${where} bar`,
      ).toEqual([]);
      // REPLY-1755: this harness registers Context alone, and the track holds that one key only,
      // with no empty columns beside it (its 3 px padding on each side, 1 px of rounding).
      const track = await page.locator("nav.h3n").evaluate((node) => ({
        track: node.getBoundingClientRect().width,
        keys: [...node.querySelectorAll("button")].map(
          (key) => key.getBoundingClientRect().width,
        ),
      }));
      expect(track.keys, `${where} one key`).toHaveLength(1);
      expect(
        track.track,
        `${where} one-key track ${JSON.stringify(track)}`,
      ).toBeLessThanOrEqual(track.keys[0]! + 6 + 1);
    }
  }
});
