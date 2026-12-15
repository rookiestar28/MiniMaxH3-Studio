import { type Page } from "@playwright/test";

import {
  FAST_GENERATION_DEFAULT,
  H3_FAST_GENERATION_SETTING_ID,
  H3_FAST_GENERATION_STEPS_SETTING_ID,
  H3_LIGHTNING_STEPS_SETTING_ID,
  H3_NORMAL_STEPS_SETTING_ID,
  NORMAL_STEPS_DEFAULT,
} from "../../../src/host/fastGenerationSettings";

/**
 * Writes fast generation to the product default through the host's own settings store, so that a
 * row's step receipt does not depend on what the user directory already holds. Use it only on a
 * host that was started on a copy of the user directory: the value is persisted there.
 */
export async function writeDefaultFastGeneration(page: Page): Promise<void> {
  await page.evaluate(
    async (writes) => {
      const settings = (
        window as unknown as { comfyAPI: { app: { app: any } } }
      ).comfyAPI.app.app.ui?.settings;
      if (typeof settings?.setSettingValueAsync !== "function")
        throw new Error("supported settings write seam is absent");
      for (const [id, value] of writes) {
        await settings.setSettingValueAsync(id, value);
        // The group counts are an object, so the read-back is compared as JSON.
        if (
          JSON.stringify(settings.getSettingValue(id)) !== JSON.stringify(value)
        )
          throw new Error(`${id} did not take the product default`);
      }
    },
    [
      [H3_FAST_GENERATION_SETTING_ID, FAST_GENERATION_DEFAULT.enabled],
      [H3_FAST_GENERATION_STEPS_SETTING_ID, FAST_GENERATION_DEFAULT.steps],
      [H3_NORMAL_STEPS_SETTING_ID, NORMAL_STEPS_DEFAULT],
      [
        H3_LIGHTNING_STEPS_SETTING_ID,
        { image_to_video: 8, reference_to_video: 8 },
      ],
    ] as const,
  );
}
