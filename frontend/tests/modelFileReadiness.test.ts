import { describe, expect, it, vi } from "vitest";

import { ADMITTED } from "../src/host/appModeAdmission";
import type { AppModeAdmission } from "../src/host/appModeContract";
import {
  chosenLoraSteps,
  modelFileReadiness,
  modelFileTurboStatus,
} from "../src/host/modelFileReadiness";
import {
  AUTOMATIC_MODEL_FILES,
  withModelFileChoice,
  type ModelFileChoices,
} from "../src/host/modelFileSettings";
import type { MaterializationAssetRole } from "../src/host/officialAssetResolution";
import {
  familySpecs,
  nodeDefinitions,
} from "./support/officialAssetInventoryFixture";

const OWN = "Own\\mine.safetensors";

/** A host that lists the user's file for every slot of the image family. */
function definitions(): () => unknown {
  const inventory = Object.fromEntries(
    familySpecs("image_to_video").map((spec) => [spec.folderCategory, [OWN]]),
  );
  const registry = nodeDefinitions(inventory);
  return () => registry;
}

function choose(
  slot: MaterializationAssetRole,
  value = OWN,
  base: ModelFileChoices = AUTOMATIC_MODEL_FILES,
): ModelFileChoices {
  return withModelFileChoice(
    base,
    slot,
    slot.endsWith("turbo_lora")
      ? { mode: "custom", value, steps: 4 }
      : { mode: "custom", value },
  );
}

const missing: AppModeAdmission = {
  status: "refused",
  reason: "missing_asset",
  remediation: "select_installed_asset_on_canvas",
  unsatisfiedSlots: ["video_unet", "audio_vae"],
};

describe("what the sidebar says about chosen model files", () => {
  it("changes nothing, and asks the host nothing, when every slot is automatic", () => {
    const read = vi.fn();
    for (const choices of [undefined, AUTOMATIC_MODEL_FILES]) {
      expect(modelFileReadiness(missing, choices, "t2va", read)).toEqual({
        admission: missing,
        unlisted: [],
      });
      expect(modelFileTurboStatus("absent", choices, "t2va", read)).toBe(
        "absent",
      );
    }
    expect(read).not.toHaveBeenCalled();
  });

  it("stops reporting an official file as missing for a slot the user filled", () => {
    expect(
      modelFileReadiness(missing, choose("video_unet"), "t2va", definitions()),
    ).toEqual({
      admission: { ...missing, unsatisfiedSlots: ["audio_vae"] },
      unlisted: [],
    });
    expect(
      modelFileReadiness(
        missing,
        choose("audio_vae", OWN, choose("video_unet")),
        "t2va",
        definitions(),
      ),
    ).toEqual({ admission: ADMITTED, unlisted: [] });
  });

  it("names a chosen file the host no longer lists, even where the profile is satisfied", () => {
    expect(
      modelFileReadiness(
        ADMITTED,
        choose("text_encoder", "gone.safetensors"),
        "t2va",
        definitions(),
      ),
    ).toEqual({ admission: ADMITTED, unlisted: ["text_encoder"] });
  });

  it("gives no verdict when the host list cannot be read", () => {
    expect(
      modelFileReadiness(
        missing,
        choose("video_unet"),
        "t2va",
        () => undefined,
      ),
    ).toEqual({ admission: missing, unlisted: [] });
    expect(
      modelFileTurboStatus(
        "present",
        choose("image_turbo_lora"),
        "t2va",
        () => undefined,
      ),
    ).toBeUndefined();
  });

  it("leaves a refusal about the host itself as it is", () => {
    const drift: AppModeAdmission = {
      status: "refused",
      reason: "template_drift",
      remediation: "requalify_template",
      unsatisfiedSlots: [],
    };
    expect(
      modelFileReadiness(drift, choose("video_unet"), "t2va", definitions())
        .admission,
    ).toBe(drift);
  });

  it("ignores a choice that belongs to the other family", () => {
    expect(
      modelFileReadiness(
        missing,
        choose("reference_unet", "gone.safetensors"),
        "t2va",
        definitions(),
      ),
    ).toEqual({ admission: missing, unlisted: [] });
  });

  it.each([
    ["absent", OWN, "present"],
    ["present", "gone.safetensors", "absent"],
  ] as const)(
    "reports the chosen LoRA instead of the official one (%s profile)",
    (profile, value, expected) => {
      expect(
        modelFileTurboStatus(
          profile,
          choose("image_turbo_lora", value),
          "t2va",
          definitions(),
        ),
      ).toBe(expected);
    },
  );

  it("takes the steps from the chosen LoRA of the mode's own family", () => {
    const choices = choose("image_turbo_lora");
    expect(chosenLoraSteps(choices, "t2va")).toBe(4);
    expect(chosenLoraSteps(choices, "fl2va")).toBe(4);
    expect(chosenLoraSteps(choices, "ref2va")).toBeUndefined();
    expect(chosenLoraSteps(AUTOMATIC_MODEL_FILES, "t2va")).toBeUndefined();
  });
});
