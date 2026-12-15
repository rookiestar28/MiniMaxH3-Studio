import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  modelFilesCopy,
  type ModelFilesBinding,
} from "../src/components/ModelFilesSection";
import { SettingsPage } from "../src/components/SettingsPage";
import { GENERATION_STEPS_DEFAULT } from "../src/host/generationSteps";
import {
  readHostAssetLists,
  type ModelFileLists,
} from "../src/host/customAssetResolution";
import {
  AUTOMATIC_MODEL_FILES,
  withModelFileChoice,
  type ModelFileChoices,
  type ModelFileSettingSnapshot,
} from "../src/host/modelFileSettings";
import { OFFICIAL_ASSET_MANIFEST } from "../src/host/officialAssetResolution";

afterEach(cleanup);

const language = { status: "ready", value: "auto", pending: false } as const;
const OWN = "加速與功能性\\Own_Turbo_8step_V1.2.safetensors";
const GONE = "my_gone_model.safetensors";
const LOCALES = ["en", "zh-TW", "zh-CN"] as const;

const everyList = (entries: readonly string[] = [OWN]): ModelFileLists =>
  Object.fromEntries(
    OFFICIAL_ASSET_MANIFEST.slots.map(({ slot }) => [slot, entries]),
  );

function binding(
  choices: ModelFileChoices = AUTOMATIC_MODEL_FILES,
  lists: ModelFileLists = everyList(),
  patch: Partial<ModelFileSettingSnapshot> = {},
) {
  const onWrite = vi.fn();
  const value: ModelFilesBinding = {
    snapshot: { status: "ready", choices, pending: false, ...patch },
    lists: () => lists,
    onWrite,
  };
  return { value, onWrite };
}

const onStepsWrite = vi.fn();

function page(
  modelFiles: ModelFilesBinding,
  locale: (typeof LOCALES)[number] = "en",
  fastEnabled = true,
) {
  return render(
    <SettingsPage
      locale={locale}
      snapshot={language}
      onWrite={vi.fn()}
      fastGeneration={{
        status: "ready",
        enabled: fastEnabled,
        steps: 6,
        pending: false,
        stepSettings: {
          ...GENERATION_STEPS_DEFAULT,
          lightningSteps: { image_to_video: 12, reference_to_video: 8 },
        },
      }}
      onFastGenerationWrite={onStepsWrite}
      modelFiles={modelFiles}
    />,
  );
}

const select = (container: HTMLElement, slot: string) =>
  container.querySelector<HTMLSelectElement>(`#h3-model-${slot}`)!;

const steps = (container: HTMLElement, slot: string) =>
  container.querySelector<HTMLSelectElement>(`#h3-model-${slot}-steps`);

const lora = (value: string, count = 4) =>
  withModelFileChoice(AUTOMATIC_MODEL_FILES, "image_turbo_lora", {
    mode: "custom",
    value,
    steps: count,
  });

describe("the Models group of the Settings page", () => {
  it("is absent without a binding", () => {
    const { container } = render(
      <SettingsPage locale="en" snapshot={language} onWrite={vi.fn()} />,
    );
    expect(container.querySelector(".h3s-models")).toBeNull();
  });

  it.each(LOCALES)(
    "%s shows one labelled select per file, automatic by default",
    (locale) => {
      const words = modelFilesCopy[locale];
      const { container } = page(binding().value, locale);

      expect(screen.getByRole("group", { name: words.title })).toBeTruthy();
      for (const [heading, labels] of [
        [words.familyImage, [words.videoModel, words.lora]],
        [words.familyReference, [words.referenceModel, words.lora]],
        [
          words.familyShared,
          [words.textEncoder, words.videoVae, words.audioVae],
        ],
      ] as const) {
        const group = within(screen.getByRole("group", { name: heading }));
        for (const label of labels) {
          const field = group.getByLabelText(label) as HTMLSelectElement;
          expect(field.value).toBe("");
          expect(field.options[0]!.textContent).toBe(words.automatic);
        }
      }
      // Both Lightning LoRA rows carry their group's step field, with the official LoRA too.
      expect(
        Array.from(
          container.querySelectorAll<HTMLSelectElement>(
            '.h3s-models [id$="-steps"]',
          ),
        ).map((field) => [field.id, field.value]),
      ).toEqual([
        ["h3-model-image_turbo_lora-steps", "12"],
        ["h3-model-reference_turbo_lora-steps", "8"],
      ]);
    },
  );

  it("offers each host entry as its exact string, subfolder and case included", () => {
    const { container } = page(binding().value);

    const options = Array.from(select(container, "video_unet").options);
    expect(options.map((option) => option.value)).toEqual(["", OWN]);
    expect(options[1]!.textContent).toBe(OWN);
  });

  it("writes the exact string for a model, and eight steps for a newly chosen LoRA", async () => {
    const { value, onWrite } = binding();
    const { container } = page(value);

    await userEvent.selectOptions(select(container, "video_unet"), OWN);
    await userEvent.selectOptions(select(container, "image_turbo_lora"), OWN);

    expect(onWrite.mock.calls).toEqual([
      ["video_unet", { mode: "custom", value: OWN }],
      ["image_turbo_lora", { mode: "custom", value: OWN, steps: 8 }],
    ]);
  });

  it("goes back to automatic", async () => {
    const { value, onWrite } = binding(lora(OWN));
    const { container } = page(value);

    await userEvent.selectOptions(select(container, "image_turbo_lora"), "");

    expect(onWrite).toHaveBeenCalledWith("image_turbo_lora", {
      mode: "automatic",
    });
  });

  it("writes the group count from the LoRA row, one to fifty", async () => {
    const { value, onWrite } = binding(lora(OWN));
    const { container } = page(value);
    onStepsWrite.mockClear();

    const field = steps(container, "image_turbo_lora")!;
    expect(field.value).toBe("12");
    expect(field.options).toHaveLength(50);

    await userEvent.selectOptions(field, "30");
    await userEvent.selectOptions(
      steps(container, "reference_turbo_lora")!,
      "4",
    );

    expect(onStepsWrite.mock.calls).toEqual([
      [{ lightningSteps: { family: "image_to_video", value: 30 } }],
      [{ lightningSteps: { family: "reference_to_video", value: 4 } }],
    ]);
    expect(onWrite).not.toHaveBeenCalled();
  });

  it("says a chosen LoRA is not used while fast generation is off", () => {
    page(binding(lora(OWN)).value, "en", false);

    expect(screen.getByText(modelFilesCopy.en.loraOffNote)).toBeTruthy();
  });

  it.each(LOCALES)(
    "%s keeps a file the host no longer lists, marked and explained",
    (locale) => {
      const words = modelFilesCopy[locale];
      const choices = withModelFileChoice(lora(GONE), "video_unet", {
        mode: "custom",
        value: GONE,
      });
      const { container } = page(binding(choices).value, locale);

      for (const [slot, warning] of [
        ["video_unet", words.missingModel],
        ["image_turbo_lora", words.missingLora],
      ] as const) {
        const field = select(container, slot);
        expect(field.value).toBe(GONE);
        expect(field.selectedOptions[0]!.textContent).toBe(
          words.notFoundOption.replace("{name}", GONE),
        );
        expect(field.getAttribute("aria-invalid")).toBe("true");
        const described = field.getAttribute("aria-describedby")!;
        expect(container.querySelector(`#${described}`)!.textContent).toBe(
          warning,
        );
      }
      // The step count of a LoRA that is not found is still the user's to set.
      expect(steps(container, "image_turbo_lora")!.value).toBe("12");
    },
  );

  it("shows a stored choice and refuses changes while the host list cannot be read", () => {
    const { container } = page(binding(lora(OWN), {}).value);

    const field = select(container, "image_turbo_lora");
    expect(field.disabled).toBe(true);
    expect(field.value).toBe(OWN);
    expect(field.getAttribute("aria-invalid")).toBeNull();
    expect(screen.getByText(modelFilesCopy.en.listUnavailable)).toBeTruthy();
  });

  it.each([
    [{ pending: true }, modelFilesCopy.en.pending],
    [{ status: "write_failed" }, modelFilesCopy.en.failed],
    [{ status: "setting_storage_unavailable" }, modelFilesCopy.en.unavailable],
  ] as const)("reports %j", (patch, message) => {
    page(binding(AUTOMATIC_MODEL_FILES, everyList(), patch).value);

    expect(screen.getByText(message)).toBeTruthy();
  });
});

describe("the host lists the group offers", () => {
  it("leaves out an unsafe entry without losing the rest", () => {
    const lists = readHostAssetLists({
      CLIPLoader: {
        nodeData: {
          name: "CLIPLoader",
          input: { required: { clip_name: [[OWN, "../outside.safetensors"]] } },
        },
      },
    });

    expect(lists.text_encoder).toEqual([OWN]);
    expect(Object.keys(lists)).toEqual(["text_encoder"]);
  });

  it("is empty when the host's definitions cannot be read", () => {
    expect(readHostAssetLists(undefined)).toEqual({});
  });
});
