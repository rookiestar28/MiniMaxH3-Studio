//  rule 7 (OWNER-356, which replaces the centring rule of 2026-12-08): a single button is
// right-aligned; two or more buttons share one row, at equal widths, across their container; no
// button is centred. Measured from rendered boxes at a 704 px sidebar, on the three pages, in three
// locales.
//
// Every control line is classified, and the test fails on any line it cannot classify as "edges"
// (both sides) or "end" (one control at the right). A line that shares its band with a field or text
// is "mixed" and must be named in MIXED_ROWS with its reason, so a new mixed row cannot pass
// unreviewed.
import { expect, test, type Page, type TestInfo } from "@playwright/test";
import { sidebarCopy } from "../../../src/i18n/catalog";

const SIDEBAR_WIDTH = 704;
const LOCALES = ["en", "zh-TW", "zh-CN"] as const;
type HarnessLocale = (typeof LOCALES)[number];

/**
 * Controls that are not in a row of buttons (plan 7.5 "Not buttons"; census section 4): the bar and
 * the tab strips (7.2, 7.3, gate L1 and L2), the clip editor (7.1), disclosure rows, list rows,
 * choice groups, inline links in text, heading accessories, mixed field groups, chips and the crop
 * handles.
 */
const EXCLUDED_ANCESTORS = [
  "header.h3-context-header",
  "nav.h3n",
  '[role="tablist"]',
  ".h3-nle-shell",
  ".h3-nle-stage",
  "summary",
  "li",
  '[role="list"]',
  '[role="listbox"]',
  '[role="radiogroup"]',
  "fieldset",
  "p",
  "h1, h2, h3, h4",
  ".h3p-m",
  ".h3-reference-toolbar",
  ".h3-crop-handle",
].join(", ");

/**
 * Mixed rows, each with the reason it keeps its place. Only two shapes may enter (planner ruling,
 * REPLY-1786): a field group (a label, its control, and at most one button acting on that control),
 * or running text with an inline action. Any other mixed shape is a finding, not an entry.
 */
const MIXED_ROWS: readonly { container: string; reason: string }[] = [
  {
    container: "div.h3p-r",
    reason:
      "a field group: the relationship label, its select and the one button that applies it; 7.5 governs rows of buttons",
  },
];

type RowKind = "edges" | "end" | "mixed" | "misaligned";
type MeasuredRow = {
  container: string;
  labels: string[];
  kind: RowKind;
  leftSlack: number;
  rightSlack: number;
};

async function sizeSidebar(page: Page) {
  // The width is the sidebar root's border box (plan 7.2: 704 px, content 672 px). The viewport is
  // corrected once by the measured difference, so a harness margin cannot shift the floor.
  await page.setViewportSize({ width: SIDEBAR_WIDTH, height: 1100 });
  const root = page.locator(".h3c:has(header.h3-context-header)").first();
  const measured = await root.evaluate(
    (node) => node.getBoundingClientRect().width,
  );
  if (Math.abs(measured - SIDEBAR_WIDTH) > 0.5)
    await page.setViewportSize({
      width: Math.round(2 * SIDEBAR_WIDTH - measured),
      height: 1100,
    });
  expect(
    await root.evaluate((node) => node.getBoundingClientRect().width),
  ).toBeCloseTo(SIDEBAR_WIDTH, 0);
}

async function measureRows(page: Page): Promise<MeasuredRow[]> {
  return page.evaluate((excluded) => {
    const visible = (node: Element) => {
      const box = node.getBoundingClientRect();
      const style = getComputedStyle(node);
      return box.width > 0 && box.height > 0 && style.visibility !== "hidden";
    };
    const roots = [...document.querySelectorAll<HTMLElement>(".h3c")].filter(
      (root) => root.parentElement?.closest(".h3c") === null,
    );
    const controls = roots
      .flatMap((root) => [
        ...root.querySelectorAll<HTMLElement>("button, label.h3-import-button"),
      ])
      .filter((node) => visible(node) && node.closest(excluded) === null);
    // A row's container is the nearest ancestor that lays the row out: skip the tile slot and
    // any inline or display-contents wrapper.
    const containerOf = (node: HTMLElement) => {
      let current = node.parentElement;
      while (
        current !== null &&
        (current.matches(".h3-icon-slot, label.h3-import-button") ||
          getComputedStyle(current).display === "contents" ||
          getComputedStyle(current).display.startsWith("inline"))
      )
        current = current.parentElement;
      return current;
    };
    const describe = (node: Element) =>
      `${node.tagName.toLowerCase()}.${[...node.classList].join(".")}`;
    const groups = new Map<HTMLElement, HTMLElement[]>();
    for (const control of controls) {
      const container = containerOf(control);
      if (container === null) continue;
      groups.set(container, [...(groups.get(container) ?? []), control]);
    }
    const rows: {
      container: string;
      labels: string[];
      kind: "edges" | "end" | "mixed" | "misaligned";
      leftSlack: number;
      rightSlack: number;
    }[] = [];
    for (const [container, members] of groups) {
      const style = getComputedStyle(container);
      const outer = container.getBoundingClientRect();
      const left =
        outer.left +
        parseFloat(style.borderLeftWidth) +
        parseFloat(style.paddingLeft);
      const right =
        outer.right -
        parseFloat(style.borderRightWidth) -
        parseFloat(style.paddingRight);
      // One line is the set of members whose vertical centres lie within 8 px.
      const lines: HTMLElement[][] = [];
      for (const member of [...members].sort(
        (a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top,
      )) {
        const centre = (node: Element) => {
          const box = node.getBoundingClientRect();
          return (box.top + box.bottom) / 2;
        };
        const line = lines.find(
          (value) => Math.abs(centre(value[0]!) - centre(member)) < 8,
        );
        if (line === undefined) lines.push([member]);
        else line.push(member);
      }
      for (const line of lines) {
        const boxes = line
          .map((member) => member.getBoundingClientRect())
          .sort((a, b) => a.left - b.left);
        const first = boxes[0]!;
        const last = boxes[boxes.length - 1]!;
        const top = Math.min(...boxes.map((box) => box.top));
        const bottom = Math.max(...boxes.map((box) => box.bottom));
        const overlapsBand = (box: DOMRect) =>
          box.width > 0 && box.top < bottom - 1 && box.bottom > top + 1;
        // A field or a run of text in the same band makes the line a mixed row.
        let mixed = false;
        for (const child of container.childNodes) {
          if (child instanceof HTMLElement) {
            if (
              line.some((member) => child === member || child.contains(member))
            )
              continue;
            if (visible(child) && overlapsBand(child.getBoundingClientRect()))
              mixed = true;
          } else if (
            child.nodeType === Node.TEXT_NODE &&
            child.textContent?.trim()
          ) {
            const range = document.createRange();
            range.selectNodeContents(child);
            if ([...range.getClientRects()].some(overlapsBand)) mixed = true;
          }
        }
        const leftSlack = first.left - left;
        const rightSlack = right - last.right;
        const kind = mixed
          ? "mixed"
          : Math.abs(leftSlack) <= 1 && Math.abs(rightSlack) <= 1
            ? "edges"
            : line.length === 1 && Math.abs(rightSlack) <= 1
              ? "end"
              : "misaligned";
        rows.push({
          container: describe(container),
          labels: line.map(
            (member) =>
              member.getAttribute("aria-label") ??
              member.textContent?.trim() ??
              "",
          ),
          kind,
          leftSlack: Math.round(leftSlack * 10) / 10,
          rightSlack: Math.round(rightSlack * 10) / 10,
        });
      }
    }
    return rows;
  }, EXCLUDED_ANCESTORS);
}

async function expectAligned(page: Page, testInfo: TestInfo, where: string) {
  const rows = await measureRows(page);
  await testInfo.attach(`rows ${where}`, {
    body: JSON.stringify(rows, null, 2),
    contentType: "application/json",
  });
  // Fail closed: a page that measured nothing proves nothing.
  expect(rows.length, where).toBeGreaterThan(0);
  for (const row of rows) {
    const diagnostic = `${where}: ${JSON.stringify(row)}`;
    // Soft: one run names every failing row on every page and tab, not only the first one.
    if (row.kind === "mixed") {
      expect
        .soft(
          MIXED_ROWS.some((allowed) =>
            row.container.includes(allowed.container),
          ),
          diagnostic,
        )
        .toBe(true);
      continue;
    }
    expect.soft(["edges", "end"], diagnostic).toContain(row.kind);
  }
  // The primitive itself: two or more buttons are one line of equal widths, not stacked.
  const shared = await page.evaluate(() =>
    [...document.querySelectorAll<HTMLElement>(".h3c .h3-button-row")]
      .map((row) =>
        [...row.querySelectorAll<HTMLElement>(":scope > button")]
          .map((button) => ({
            label: button.textContent?.trim() ?? "",
            box: button.getBoundingClientRect(),
          }))
          .filter(({ box }) => box.width > 0 && box.height > 0)
          .map(({ label, box }) => ({
            label,
            top: Math.round(box.top),
            width: box.width,
          })),
      )
      .filter((buttons) => buttons.length > 1),
  );
  for (const buttons of shared) {
    const diagnostic = `${where}: ${JSON.stringify(buttons)}`;
    expect
      .soft(new Set(buttons.map((button) => button.top)).size, diagnostic)
      .toBe(1);
    const widths = buttons.map((button) => button.width);
    expect
      .soft(Math.max(...widths) - Math.min(...widths), diagnostic)
      .toBeLessThanOrEqual(1);
  }
}

async function chooseHarnessLocale(page: Page, locale: HarnessLocale) {
  await page
    .locator('div[aria-label="Production harness controls"] select')
    .first()
    .selectOption(locale);
}

for (const locale of LOCALES) {
  test(`rows of buttons meet both edges or sit at the right on the three pages (${locale})`, async ({
    page,
  }, testInfo) => {
    // Nothing in this test may leave the loopback harness: the Settings step selects a provider
    // profile, and the harness answers it in-page (REPLY-1787 ruling 2).
    const offHost: string[] = [];
    let seen = 0;
    const record = (url: string) => {
      seen += 1;
      const parsed = new URL(url);
      if (
        ["http:", "https:", "ws:", "wss:"].includes(parsed.protocol) &&
        parsed.hostname !== "127.0.0.1"
      )
        offHost.push(url);
    };
    page.on("request", (request) => record(request.url()));
    page.on("websocket", (socket) => record(socket.url()));
    await page.goto("/?mode=production");
    await chooseHarnessLocale(page, locale);
    await sizeSidebar(page);
    for (const pageId of ["context", "production", "settings"] as const) {
      await page.locator(`nav.h3n button[data-page-id="${pageId}"]`).click();
      await expect(
        page.locator(`nav.h3n button[data-page-id="${pageId}"]`),
      ).toHaveAttribute("aria-current", "page");
      if (pageId === "settings") {
        // With no profile selected the Settings page draws no button at all, so there is nothing to
        // measure. A local profile needs no credential and draws the provider's own button row.
        await page
          .locator('select[data-h3-focus-key="settings-provider"]')
          .selectOption("ollama.local.qwen");
        await expect(
          page.locator('button[data-h3-focus-key="settings-provider-reload"]'),
        ).toBeVisible();
      }
      await expectAligned(page, testInfo, `${locale} ${pageId}`);
      // The Production page shows one function at a time; each tab has its own rows.
      if (pageId === "production") {
        const tabs = page.locator(".h3-director-tabs [role='tab']");
        for (let index = 0; index < (await tabs.count()); index++) {
          await tabs.nth(index).click();
          await expectAligned(
            page,
            testInfo,
            `${locale} production tab ${index}`,
          );
        }
      }
    }
    // Fail closed: a listener that saw nothing would make the check above vacuous.
    expect(seen, `${locale} requests observed`).toBeGreaterThan(0);
    expect(offHost, `${locale} requests off 127.0.0.1`).toEqual([]);
  });

  test(`rows of buttons on each Context stage meet both edges or sit at the right (${locale})`, async ({
    page,
  }, testInfo) => {
    // The assisted harness renders the Context page with a workspace, so every stage has content.
    await page.goto(`/?mode=assisted&locale=${locale}`);
    await sizeSidebar(page);
    const stages = page.locator(".h3-stage-tabs [role='tab']");
    await expect(stages).toHaveCount(5);
    for (let index = 0; index < 5; index++) {
      await stages.nth(index).click();
      await expectAligned(page, testInfo, `${locale} context stage ${index}`);
    }
  });
}

// O-2 (plan 4.6, 7.5): the crop dialog carries the sidebar's class and its two rows of text
// buttons, the actions and the discard confirmation, follow the same rule. It is measured at the
// 704 px floor in the image-crop harness, which opens it from the reference picker.
for (const locale of LOCALES) {
  test(`rows of buttons in the crop dialog meet both edges or sit at the right (${locale})`, async ({
    page,
  }, testInfo) => {
    const text = sidebarCopy(locale);
    await page.setViewportSize({ width: SIDEBAR_WIDTH, height: 1000 });
    const image = await page.evaluate(() => {
      const canvas = document.createElement("canvas");
      canvas.width = 640;
      canvas.height = 480;
      const context = canvas.getContext("2d")!;
      context.fillStyle = "#439e86";
      context.fillRect(0, 0, canvas.width, canvas.height);
      return canvas.toDataURL("image/png").split(",")[1]!;
    });
    await page.route("**/view?*", (route) =>
      route.fulfill({
        contentType: "image/png",
        body: Buffer.from(image, "base64"),
      }),
    );
    await page.goto("/?mode=image-crop");
    await page.getByLabel("Picker locale").selectOption(locale);
    await page
      .getByRole("combobox", { name: text.referenceImages, exact: true })
      .selectOption("10");
    await page
      .getByRole("button", { name: text.crop.action, exact: true })
      .click();
    const dialog = page.getByRole("dialog", { name: text.crop.title });
    await expect(
      dialog.getByRole("group", { name: text.crop.regionLabel }),
    ).toBeVisible();
    await expectAligned(page, testInfo, `${locale} crop dialog`);
    // A one-step nudge makes the crop dirty, so Cancel asks to discard it.
    await dialog
      .getByRole("button", { name: text.crop.handles.e, exact: true })
      .focus();
    await page.keyboard.press("ArrowLeft");
    await dialog
      .getByRole("button", { name: text.crop.cancel, exact: true })
      .click();
    await expect(dialog.getByRole("alert")).toContainText(text.crop.dirty);
    await expectAligned(page, testInfo, `${locale} crop discard`);
  });
}

//  S4, and S1 for the step field: the intent tab's two number fields at the 704 px floor. No
// page above draws the App Mode form, so they are measured in the connect guidance harness.
for (const locale of LOCALES) {
  test(`the clip length and step fields neither overlap nor leave the form (${locale})`, async ({
    page,
  }) => {
    await page.goto("/?mode=connect-guidance&steps=1");
    await page.getByLabel("Guidance locale").selectOption(locale);
    await sizeSidebar(page);
    await expect(
      page.locator('[data-h3-focus-key="app-generation-steps"]'),
    ).toBeVisible();
    const measured = await page
      .locator(".h3-app-mode-form")
      .evaluate((form) => {
        const box = (node: Element) => {
          const { left, right, top, bottom, width } =
            node.getBoundingClientRect();
          return { left, right, top, bottom, width };
        };
        return {
          form: box(form),
          fields: ["app-duration-seconds", "app-generation-steps"].map(
            (key) => {
              const input = form.querySelector(`[data-h3-focus-key="${key}"]`)!;
              const row = input.closest("label")!;
              return {
                row: box(row),
                input: box(input),
                overflow: row.scrollWidth - row.clientWidth,
              };
            },
          ),
        };
      });
    const diagnostic = `${locale}: ${JSON.stringify(measured)}`;
    for (const { row, input, overflow } of measured.fields) {
      // Fail closed: a field that drew no box proves nothing.
      expect(input.width, diagnostic).toBeGreaterThan(0);
      expect(overflow, diagnostic).toBeLessThanOrEqual(1);
      expect(input.right, diagnostic).toBeLessThanOrEqual(row.right + 0.5);
      expect(row.right, diagnostic).toBeLessThanOrEqual(
        measured.form.right + 0.5,
      );
      expect(input.right, diagnostic).toBeLessThanOrEqual(
        measured.form.right + 0.5,
      );
    }
    const [first, second] = measured.fields.map((field) => field.row);
    expect(
      first!.right <= second!.left + 0.5 ||
        second!.right <= first!.left + 0.5 ||
        first!.bottom <= second!.top + 0.5 ||
        second!.bottom <= first!.top + 0.5,
      diagnostic,
    ).toBe(true);
  });
}
