//  gate L1: the four Production action group headings at the 704 px sidebar floor, in three
// locales. The headings are measured from rendered boxes, not from the stylesheet: they share one
// x, none is clipped, none wraps, and the heading column is the width the token resolves to.
import { expect, test, type Page, type TestInfo } from "@playwright/test";

const SIDEBAR_WIDTH = 704;

const CASES = [
  {
    locale: "en",
    headings: ["Inspect", "Compose from Context", "Relationship", "Remove"],
    columnRem: 7.5,
  },
  {
    locale: "zh-TW",
    headings: ["檢視", "從 Context 編排", "關係", "移除"],
    columnRem: 6,
  },
  {
    locale: "zh-CN",
    headings: ["查看", "从 Context 编排", "关系", "移除"],
    columnRem: 6,
  },
] as const;

async function sizeSidebar(page: Page) {
  // The width is the sidebar root's border box (704 px). The viewport is corrected once by the
  // measured difference, so a harness margin cannot shift the floor.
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

/** Open the Production tab whose segment list carries the action groups. */
async function openSegmentActions(page: Page) {
  await page.locator('nav.h3n button[data-page-id="production"]').click();
  const tabs = page.locator(".h3-director-tabs [role='tab']");
  const count = await tabs.count();
  for (let index = 0; index < count; index++) {
    if ((await page.locator(".h3p-gh").count()) > 0) return;
    await tabs.nth(index).click();
  }
  await expect(page.locator(".h3p-gh").first()).toBeVisible();
}

type Measured = {
  text: string;
  left: number;
  width: number;
  clientWidth: number;
  scrollWidth: number;
  lines: number;
  column: number;
  groupWidth: number;
  groupOverflow: number;
};

async function measureHeadings(page: Page): Promise<Measured[]> {
  return page.evaluate(() =>
    [...document.querySelectorAll<HTMLElement>(".h3p-gh")].map((heading) => {
      const box = heading.getBoundingClientRect();
      const range = document.createRange();
      range.selectNodeContents(heading);
      const wrapper = heading.parentElement!;
      const group = wrapper.querySelector<HTMLElement>('[role="group"]')!;
      const column = Number.parseFloat(
        getComputedStyle(wrapper).gridTemplateColumns.split(" ")[0]!,
      );
      return {
        text: heading.textContent ?? "",
        left: box.left,
        width: box.width,
        clientWidth: heading.clientWidth,
        scrollWidth: heading.scrollWidth,
        // One client rect per line box of the text.
        lines: new Set(
          [...range.getClientRects()].map((rect) => Math.round(rect.top)),
        ).size,
        column,
        groupWidth: group.getBoundingClientRect().width,
        groupOverflow: group.scrollWidth - group.clientWidth,
      };
    }),
  );
}

for (const { locale, headings, columnRem } of CASES) {
  test(`the four action group headings align and fit at 704 px (${locale})`, async ({
    page,
  }, testInfo: TestInfo) => {
    await page.goto("/?mode=production");
    await page
      .locator('div[aria-label="Production harness controls"] select')
      .first()
      .selectOption(locale);
    await sizeSidebar(page);
    await openSegmentActions(page);

    // One segment is selected on load, so the relationship row, and its heading, are present.
    const measured = await measureHeadings(page);
    await testInfo.attach(`headings-${locale}.json`, {
      body: JSON.stringify(measured, null, 2),
      contentType: "application/json",
    });
    expect(measured.map((row) => row.text)).toEqual([...headings]);

    const rootFontSize = await page.evaluate(() =>
      Number.parseFloat(getComputedStyle(document.documentElement).fontSize),
    );
    for (const row of measured) {
      // One x for all four, within a pixel.
      expect(row.left, `${locale} ${row.text} left`).toBeCloseTo(
        measured[0]!.left,
        0,
      );
      // The heading column is the token's value, not a width the content chose.
      expect(row.column, `${locale} ${row.text} column`).toBeCloseTo(
        columnRem * rootFontSize,
        0,
      );
      // None clipped. Plan 1.2 lets a longer heading wrap rather than overflow and forbids a wrap
      // only in zh. In the browser's own font the one English heading that exceeds the 7.5rem column
      // is "Compose from Context", which takes two lines; every other heading, in every locale, takes
      // one. The bound is exact so that a second wrapped heading, or any wrap in zh, fails.
      expect(
        row.scrollWidth,
        `${locale} ${row.text} clipped: ${JSON.stringify(row)}`,
      ).toBeLessThanOrEqual(row.clientWidth + 1);
      const mayWrap = locale === "en" && row.text === "Compose from Context";
      expect(
        row.lines,
        `${locale} ${row.text} wrapped: ${JSON.stringify(row)}`,
      ).toBeLessThanOrEqual(mayWrap ? 2 : 1);
      // The group beside it keeps the rest of the row, with nothing spilling out of it.
      expect(
        row.groupOverflow,
        `${locale} ${row.text} group overflow`,
      ).toBeLessThanOrEqual(1);
      expect(
        row.groupWidth,
        `${locale} ${row.text} group width`,
      ).toBeGreaterThan(200);
    }
  });
}

test("the relationship heading goes with its group when the selection is not one segment", async ({
  page,
}) => {
  await page.goto("/?mode=production");
  await sizeSidebar(page);
  await openSegmentActions(page);
  await expect(page.locator(".h3p-gh")).toHaveCount(4);
  await page.getByRole("button", { name: "Show fault states" }).click();
  await page.getByRole("checkbox", { name: "Segment 2", exact: true }).click();
  await expect(page.locator(".h3p-r")).toHaveCount(0);
  await expect(page.locator(".h3p-gh")).toHaveCount(3);
  await expect(
    page.locator(".h3p-gh", { hasText: "Relationship" }),
  ).toHaveCount(0);
});
