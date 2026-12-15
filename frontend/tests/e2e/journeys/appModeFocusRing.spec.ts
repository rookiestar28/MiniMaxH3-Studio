import { expect, test, type Page } from "../fixtures/h3Page";

// Master plan D12 (planner ruling REPLY-2201): every button of the App Mode form draws the sidebar's
// accent focus ring, at 3:1 or more against the surface around it, when the keyboard focuses it.
// Without the rule these buttons fall back to the browser's own ring.

type Ring = Readonly<{
  style: string;
  width: string;
  accent: boolean;
  ratio: number;
}>;

async function tabTo(page: Page, key: string) {
  const target = page.locator(`[data-h3-focus-key="${key}"]`);
  await expect(target).toBeEnabled();
  // Start one stop before the button, so that the last move is a real key press.
  await target.focus();
  await page.keyboard.press("Shift+Tab");
  await page.keyboard.press("Tab");
  await expect(target).toBeFocused();
}

async function ringOf(page: Page, key: string): Promise<Ring> {
  return page.locator(`[data-h3-focus-key="${key}"]`).evaluate((button) => {
    const channels = (value: string) =>
      (value.match(/[\d.]+/g) ?? []).map(Number);
    const luminance = (rgb: number[]) => {
      const [r, g, b] = rgb.slice(0, 3).map((channel) => {
        const c = channel / 255;
        return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
      }) as [number, number, number];
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    };
    const style = getComputedStyle(button);
    const probe = button.ownerDocument.createElement("span");
    probe.style.color = "var(--h3-accent-ink)";
    button.parentElement!.append(probe);
    const accentInk = getComputedStyle(probe).color;
    probe.remove();
    // The nearest painted surface around the ring; the panel's ground is the last resort.
    let node = button.parentElement;
    let surface = "";
    while (node !== null) {
      const fill = getComputedStyle(node).backgroundColor;
      const parts = channels(fill);
      if (parts.length === 3 || (parts[3] ?? 0) >= 0.5) {
        surface = fill;
        break;
      }
      node = node.parentElement;
    }
    const [a, b] = [
      luminance(channels(style.outlineColor)),
      luminance(channels(surface)),
    ].sort((x, y) => y - x) as [number, number];
    return {
      style: style.outlineStyle,
      width: style.outlineWidth,
      accent: style.outlineColor === accentInk,
      ratio: (a + 0.05) / (b + 0.05),
    };
  });
}

async function expectAccentRing(page: Page, key: string) {
  await tabTo(page, key);
  const ring = await ringOf(page, key);
  expect(ring, key).toMatchObject({
    style: "solid",
    width: "2px",
    accent: true,
  });
  expect(ring.ratio, `${key} ring contrast`).toBeGreaterThanOrEqual(3);
}

async function fillIntent(page: Page) {
  await page
    .getByRole("textbox", { name: "Any good ideas?" })
    .fill("A synthetic eight-second managed H3 browser journey.");
  await page
    .getByRole("spinbutton", { name: "Clip duration (seconds)" })
    .fill("8");
}

test("execute, native nodes and new project draw the accent ring", async ({
  page,
}) => {
  await page.goto("/?mode=managed-entry&initialGraph=empty");
  await fillIntent(page);
  for (const key of ["app-new-project", "app-native-nodes", "app-submit"])
    await expectAccentRing(page, key);
});

test("the step count field draws the accent ring", async ({ page }) => {
  await page.goto("/?mode=managed-entry&initialGraph=empty");
  await fillIntent(page);
  await expectAccentRing(page, "app-generation-steps");
});

test("keep canvas draws the accent ring", async ({ page }) => {
  await page.goto("/?mode=managed-entry&initialGraph=dirty");
  await fillIntent(page);
  await expectAccentRing(page, "app-keep-canvas");
});

test("cancel draws the accent ring", async ({ page }) => {
  await page.goto("/?mode=managed-entry&initialGraph=empty");
  await fillIntent(page);
  // Hold the template request, so the run stays in its cancellable phase.
  await page.evaluate(() => {
    const answer = window.fetch.bind(window);
    window.fetch = async (input, init) => {
      if (String(input).endsWith("video_minimax_h3_t2v.json"))
        await new Promise(() => undefined);
      return answer(input, init);
    };
  });
  await page.locator('[data-h3-focus-key="app-submit"]').click();
  await expectAccentRing(page, "app-cancel");
});
