//  gates S2 and S4, measured from rendered boxes: the editor's text-style switches are drawn
// as switches (34 x 18), not left as 200 x 30 inputs, and (S2a) each one's wrapping label, which is
// its touch target, is at least 44 px high. The static pin of `m21_03VisualSystem.test.ts`
// reads the stylesheet text; this journey reads what the browser draws, which is the only place the
// cascade against the editor's own input rule shows. The sidebar's switches sit behind host state and
// are covered by their component tests.
import { expect, test } from "@playwright/test";
import { canonicalWorkspace, snapshot } from "../helpers/nleCanonical";
import { routeGenericFixtureMedia } from "../helpers/genericFixtureMedia";

const LOCALES = ["en", "zh-TW", "zh-CN"] as const;
const SWITCH_WIDTH = 34;
const SWITCH_HEIGHT = 18;
const LABEL_TARGET = 44;

for (const locale of LOCALES) {
  test(`the editor's text-style switches are drawn as switches (${locale})`, async ({
    page,
  }) => {
    await routeGenericFixtureMedia(page);
    await canonicalWorkspace(
      page,
      undefined,
      undefined,
      `&media=1&locale=${locale}`,
    );
    const title = (await snapshot(page)).timelineSnapshot!.clips.find(
      (clip) => clip.text !== null,
    )!;
    await page
      .locator(
        `[data-h3-nle-clip="${title.clipId}"] [data-h3-nle-control="selection.set"]`,
      )
      .click();
    const inspector = page.locator('[data-h3-nle-area="inspector"]');
    await inspector.locator('[data-h3-nle-property-tab="text"]').click();
    const switches = inspector.locator('input[type="checkbox"]');
    await switches.first().waitFor();

    // Italic, and the stroke, shadow and background toggles.
    expect(await switches.count()).toBe(4);
    for (let index = 0; index < 4; index++) {
      const control = switches.nth(index);
      await expect(control).toHaveAttribute("role", "switch");
      const box = (await control.boundingBox())!;
      expect(
        { width: Math.round(box.width), height: Math.round(box.height) },
        `switch ${index} in ${locale}`,
      ).toEqual({ width: SWITCH_WIDTH, height: SWITCH_HEIGHT });
      const label = control.locator("xpath=parent::label");
      expect(
        (await label.boundingBox())!.height,
        `switch ${index} label height in ${locale}`,
      ).toBeGreaterThanOrEqual(LABEL_TARGET);
    }

    // No collateral: the widened scope selects the switch inputs only. The property body holds other
    // controls, and a field there keeps the editor's own box (full column width, 30 px target), so
    // it is not shrunk to the switch's 34 x 18 and its minimum height is not reset.
    const field = inspector
      .locator(".h3-nle-property-body > label > select")
      .first();
    await field.waitFor();
    const fieldBox = (await field.boundingBox())!;
    expect(fieldBox.height, `field height in ${locale}`).toBeGreaterThanOrEqual(
      30,
    );
    expect(fieldBox.width, `field width in ${locale}`).toBeGreaterThan(100);
    expect(
      await field.evaluate((node) => getComputedStyle(node).minHeight),
      `field min-height in ${locale}`,
    ).toBe("30px");
  });
}
