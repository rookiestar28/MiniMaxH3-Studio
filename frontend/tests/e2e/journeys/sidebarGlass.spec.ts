//  (plan 8.5, A2 to A5): the floating glass title bar, measured from rendered boxes and
// computed styles in a bounded scroller that mirrors the host's panel. A CSS-string assertion
// cannot show that the bar sticks, that content passes under it, or that focus clears it.
//
// Every test first requires the panel to scroll by at least 200 px, so nothing passes on a page
// with nothing under the bar. The captures are evidence for the comparison with board 08; they
// assert nothing.
import { expect, test, type Page } from "@playwright/test";

const PANEL = "#h3-header-panel";
const ROOT = ".h3c[data-shell-status]";
const BAR = ".h3-context-header";
// The glass layer of plan 8.1: the bar and the sidebar's own floating surfaces.
const GLASS = `${BAR}, ${ROOT} :is(.h3-icon-tip, .h3-reference-combobox [role="listbox"])`;
const PANEL_WIDTH = 704;
// the Context page is shorter in the board layout, so the panel is too, to keep at least
// 200 px of content under the bar. then took the hint text to the meta type step, whose
// non-CJK line is 13.97 px where the hint's was 16.8 px, so the English page lost about 3 px and
// the 420 px panel left 198. The 200 px floor stays; the panel is 20 px shorter to hold it.
const SCROLLER = 400;
const BAR_TOP = 8;
// The one-row bar (--h3-bar-height) and the 16 px the focus rule adds.
const SCROLL_MARGIN = 48 + 16;

const CASES = [
  { locale: "zh-TW", theme: "dark" },
  { locale: "en", theme: "dark" },
  { locale: "zh-TW", theme: "light" },
  { locale: "en", theme: "light" },
] as const;

test.use({ viewport: { width: 760, height: 640 }, deviceScaleFactor: 1 });

type Box = { top: number; bottom: number; left: number; right: number };

async function open(page: Page, locale: string, theme: string) {
  await page.goto(
    `/sidebarHeader.html?panel=${PANEL_WIDTH}&scroller=${SCROLLER}&locale=${locale}` +
      (theme === "light" ? "&theme=light" : ""),
  );
  await page.locator(BAR).waitFor();
  const room = await page.evaluate((panel) => {
    const element = document.querySelector<HTMLElement>(panel)!;
    return element.scrollHeight - element.clientHeight;
  }, PANEL);
  expect(
    room,
    "the panel must scroll, or the bar floats over nothing",
  ).toBeGreaterThanOrEqual(200);
}

async function scrollTo(page: Page, top: number) {
  return page.evaluate(
    ([panel, value]) => {
      const element = document.querySelector<HTMLElement>(panel as string)!;
      element.scrollTop = value as number;
      return element.scrollTop;
    },
    [PANEL, top] as const,
  );
}

async function boxes(page: Page) {
  return page.evaluate(
    ([panel, bar]) => {
      const box = (element: Element): Box => {
        const r = element.getBoundingClientRect();
        return { top: r.top, bottom: r.bottom, left: r.left, right: r.right };
      };
      return {
        panel: box(document.querySelector(panel)!),
        bar: box(document.querySelector(bar)!),
      };
    },
    [PANEL, BAR] as const,
  );
}

for (const { locale, theme } of CASES) {
  test.describe(`${locale} ${theme}`, () => {
    test("A2: content scrolls under a sticky bar that blurs it", async ({
      page,
    }, testInfo) => {
      await open(page, locale, theme);
      // Written to the output directory as well: an in-memory attachment reaches only a report,
      // and the board 08 comparison needs the file.
      const restPath = testInfo.outputPath(`rest-${locale}-${theme}.png`);
      await page.locator(PANEL).screenshot({ path: restPath });
      await testInfo.attach(`rest-${locale}-${theme}.png`, {
        path: restPath,
        contentType: "image/png",
      });
      await scrollTo(page, 300);
      const state = await page.evaluate(
        ([root, bar]) => {
          const header = document.querySelector<HTMLElement>(bar)!;
          const style = getComputedStyle(header);
          const r = header.getBoundingClientRect();
          // Content of the root, outside the bar, whose box overlaps the bar's box.
          const under = [...document.querySelectorAll(`${root} *`)].filter(
            (element) => {
              if (header.contains(element)) return false;
              const b = element.getBoundingClientRect();
              return (
                b.height > 0 && b.top < r.bottom - 1 && b.bottom > r.top + 1
              );
            },
          ).length;
          return {
            position: style.position,
            backdropFilter: style.backdropFilter,
            under,
          };
        },
        [ROOT, BAR] as const,
      );
      expect(state.position).toBe("sticky");
      expect(state.backdropFilter).toContain("blur(24px)");
      expect(state.backdropFilter).toContain("saturate(1.8)");
      expect(
        state.under,
        "content must pass under the scrolled bar",
      ).toBeGreaterThan(0);
      // Written to the output directory as well: an in-memory attachment reaches only a report,
      // and the board 08 comparison needs the file.
      const scrolledPath = testInfo.outputPath(
        `scrolled-${locale}-${theme}.png`,
      );
      await page.locator(PANEL).screenshot({ path: scrolledPath });
      await testInfo.attach(`scrolled-${locale}-${theme}.png`, {
        path: scrolledPath,
        contentType: "image/png",
      });
    });

    test("A3: reduced transparency and forced colours make the glass solid", async ({
      page,
    }) => {
      await open(page, locale, theme);
      const read = () =>
        page.evaluate(
          ([root, bar]) => {
            const alpha = (value: string) => {
              const parts = value.match(/[\d.]+/g)?.map(Number) ?? [];
              return value.startsWith("rgba") ? (parts[3] ?? 1) : 1;
            };
            const tip = document.querySelector<HTMLElement>(
              `${root} .h3-icon-tip`,
            );
            tip?.removeAttribute("hidden");
            const probe = document.createElement("div");
            probe.style.background = "Canvas";
            document.body.append(probe);
            const canvas = getComputedStyle(probe).backgroundColor;
            probe.remove();
            const surfaces = [
              document.querySelector<HTMLElement>(bar)!,
              ...(tip ? [tip] : []),
            ];
            return surfaces.map((element) => {
              const style = getComputedStyle(element);
              return {
                name: element === surfaces[0] ? "bar" : "tip",
                alpha: alpha(style.backgroundColor),
                background: style.backgroundColor,
                backdropFilter: style.backdropFilter,
                borderStyle: style.borderTopStyle,
                borderWidth: parseFloat(style.borderTopWidth),
                canvas,
              };
            });
          },
          [ROOT, BAR] as const,
        );

      const cdp = await page.context().newCDPSession(page);
      await cdp.send("Emulation.setEmulatedMedia", {
        features: [{ name: "prefers-reduced-transparency", value: "reduce" }],
      });
      expect(
        await page.evaluate(
          () => matchMedia("(prefers-reduced-transparency: reduce)").matches,
        ),
        "the reduced-transparency emulation took effect",
      ).toBe(true);
      for (const surface of await read()) {
        expect(surface.alpha, `media: ${JSON.stringify(surface)}`).toBe(1);
        expect(
          surface.backdropFilter,
          `media: ${JSON.stringify(surface)}`,
        ).toBe("none");
      }
      await cdp.send("Emulation.setEmulatedMedia", { features: [] });

      await page.evaluate((root) => {
        document.querySelector(root)!.classList.add("h3-reduced-transparency");
      }, ROOT);
      for (const surface of await read()) {
        expect(surface.alpha, `class: ${JSON.stringify(surface)}`).toBe(1);
        expect(
          surface.backdropFilter,
          `class: ${JSON.stringify(surface)}`,
        ).toBe("none");
      }
      await page.evaluate((root) => {
        document
          .querySelector(root)!
          .classList.remove("h3-reduced-transparency");
      }, ROOT);

      await page.emulateMedia({ forcedColors: "active" });
      for (const surface of await read()) {
        const diagnostic = `forced: ${JSON.stringify(surface)}`;
        expect(surface.backdropFilter, diagnostic).toBe("none");
        expect(surface.borderStyle, diagnostic).toBe("solid");
        expect(surface.borderWidth, diagnostic).toBeGreaterThanOrEqual(1);
        expect(surface.background, diagnostic).toBe(surface.canvas);
      }
    });

    test("A4: no glass surface sits inside another", async ({ page }) => {
      await open(page, locale, theme);
      // Show the first hover description, so a computed filter is read on it as well.
      const tips = await page.evaluate((root) => {
        const tip = document.querySelector<HTMLElement>(`${root} .h3-icon-tip`);
        tip?.removeAttribute("hidden");
        return document.querySelectorAll(`${root} .h3-icon-tip`).length;
      }, ROOT);
      for (const top of [0, 300]) {
        await scrollTo(page, top);
        const nested = await page.evaluate(
          ([root, glass]) => {
            const filtered = (element: Element) =>
              getComputedStyle(element).backdropFilter !== "none";
            const all = [...document.querySelectorAll(`${root}, ${root} *`)];
            // Structural: an element of the glass layer, shown or not, with a glass ancestor.
            const structural = [...document.querySelectorAll(glass)].filter(
              (element) => element.parentElement?.closest(glass) !== null,
            );
            // Rendered: a filtered element with a filtered ancestor.
            const rendered = all.filter((element) => {
              if (!filtered(element)) return false;
              for (let up = element.parentElement; up; up = up.parentElement) {
                if (filtered(up)) return true;
              }
              return false;
            });
            return {
              structural: structural.map((element) => element.className),
              rendered: rendered.map((element) => element.className),
              filtered: all.filter(filtered).length,
            };
          },
          [ROOT, GLASS] as const,
        );
        expect(
          nested.structural,
          JSON.stringify({ top, tips, nested }),
        ).toEqual([]);
        expect(nested.rendered, JSON.stringify({ top, tips, nested })).toEqual(
          [],
        );
        expect(nested.filtered).toBeGreaterThanOrEqual(1);
      }
    });

    test("A5: the bar stays put and focus clears it", async ({ page }) => {
      await open(page, locale, theme);
      const rest = await boxes(page);
      const below = await page.evaluate((bar) => {
        const next = document.querySelector(bar)!.nextElementSibling;
        return next === null ? null : next.getBoundingClientRect().top;
      }, BAR);
      expect(below, "content follows the bar").not.toBeNull();
      expect(
        below!,
        "nothing is hidden at the top of a page at rest",
      ).toBeGreaterThanOrEqual(rest.bar.bottom - 1);
      for (const top of [200, 400]) {
        await scrollTo(page, top);
        const now = await boxes(page);
        expect(
          Math.abs(now.bar.top - (now.panel.top + BAR_TOP)),
          `scrolled ${top}`,
        ).toBeLessThanOrEqual(1);
      }

      // Put a focusable element of the content under the bar, focus the element before it in tab
      // order without scrolling (it may sit in the bar), and move to it with Tab. The browser
      // scrolls it into view with its scroll margin. Run 1 required an element 300 px deep with a
      // successor for Shift+Tab; the hermetic sidebar's first page has one enabled focusable
      // element in its content (the selected stage key, about 100 px down; the other keys are
      // roving and its fields disabled), so no such pair existed. Any content element the panel
      // can scroll under the bar serves the gate.
      const target = await page.evaluate(
        ([root, bar, panel]) => {
          const header = document.querySelector(bar)!;
          const scroller = document.querySelector<HTMLElement>(panel)!;
          const order = [
            ...document.querySelectorAll<HTMLElement>(
              `${root} :is(a[href], button, input, select, textarea, summary, [tabindex]):not([disabled]):not([tabindex="-1"])`,
            ),
          ].filter((element) => element.getClientRects().length > 0);
          const maxScroll = scroller.scrollHeight - scroller.clientHeight;
          for (let index = 1; index < order.length; index += 1) {
            const element = order[index]!;
            if (header.contains(element)) continue;
            const offset =
              element.getBoundingClientRect().top -
              scroller.getBoundingClientRect().top +
              scroller.scrollTop;
            if (offset - 40 < 0 || offset - 40 > maxScroll) continue;
            scroller.scrollTop = offset - 40;
            element.dataset.h3GlassTarget = "1";
            order[index - 1]!.focus({ preventScroll: true });
            return true;
          }
          return false;
        },
        [ROOT, BAR, PANEL] as const,
      );
      expect(
        target,
        "a content element the panel can scroll under the bar",
      ).toBe(true);
      const before = await page.evaluate(() => {
        const element = document.querySelector("[data-h3-glass-target]")!;
        return element.getBoundingClientRect().top;
      });
      const barNow = await boxes(page);
      // REPLY to run 1: the target must start under the bar, inside the scrollport, or "clear of
      // the bar" after Tab could pass without the browser having scrolled anything.
      expect(before, "the target starts under the bar").toBeLessThan(
        barNow.bar.bottom,
      );
      expect(
        before,
        "the target starts inside the scrollport, not above it",
      ).toBeGreaterThanOrEqual(barNow.panel.top);
      await page.keyboard.press("Tab");
      const after = await page.evaluate(() => {
        const element = document.querySelector<HTMLElement>(
          "[data-h3-glass-target]",
        )!;
        return {
          focused: document.activeElement === element,
          top: element.getBoundingClientRect().top,
          margin: getComputedStyle(element).scrollMarginTop,
        };
      });
      const settled = await boxes(page);
      const diagnostic = JSON.stringify({ after, settled });
      expect(after.focused, diagnostic).toBe(true);
      expect(after.margin, diagnostic).toBe(`${SCROLL_MARGIN}px`);
      expect(after.top, diagnostic).toBeGreaterThanOrEqual(settled.bar.bottom);
      expect(
        Math.abs(after.top - (settled.panel.top + SCROLL_MARGIN)),
        diagnostic,
      ).toBeLessThanOrEqual(1);
    });
  });
}
