import { describe, expect, it } from "vitest";
import { matchesPreparedSequenceMedia } from "../src/host/preparedSequenceAdmission";
import { preparedSequenceExecutionSources } from "../src/host/preparedSequenceObservation";
import { preparedTemplateGeometryFixture } from "./support/preparedSequenceTemplateGeometryFixture";

describe("prepared frame child template geometry", () => {
  type Output = Record<
    string,
    { class_type: string; inputs: Record<string, unknown> }
  >;
  const CHILDREN = [
    ["i2va", "fl2va"],
    ["l2va", "l2va"],
  ] as const;
  const ASPECT = { aspect_ratio: "16:9 (Widescreen)" } as const;
  const admits = (
    fixture: ReturnType<typeof preparedTemplateGeometryFixture>,
    prepared = fixture.prepared,
  ) =>
    matchesPreparedSequenceMedia(
      fixture.compiled,
      fixture.result.mediaNodeIds,
      fixture.inputs,
      prepared,
    );
  const nativeOf = (
    fixture: ReturnType<typeof preparedTemplateGeometryFixture>,
  ) =>
    preparedSequenceExecutionSources(
      fixture.compiled,
      fixture.result.mediaNodeIds,
      fixture.inputs,
    ).native;

  it.each(CHILDREN)(
    "binds the size image of the %s child of %s and checks its scale values",
    (task, parent) => {
      const fixture = preparedTemplateGeometryFixture(task, parent);
      const { result, template, before } = fixture;
      const output = fixture.compiled.output as Output;
      expect(template).toEqual(before);
      const loader =
        task === "l2va"
          ? result.mediaNodeIds.lastFrame
          : result.mediaNodeIds.firstFrame;
      expect(output["28"]!.inputs).toEqual({
        image: [String(loader), 0],
        upscale_method: "nearest-exact",
        megapixels: 0.8,
        resolution_steps: 32,
      });
      expect(nativeOf(fixture).width).toEqual(["29", 0]);
      expect(nativeOf(fixture).height).toEqual(["29", 1]);
      expect(admits(fixture)).toBe(true);
      // The run's own values are what is checked: a parent that was authorized with others
      // refuses this graph.
      expect(
        admits(fixture, {
          ...fixture.prepared,
          canvasParameters: { megapixels: 0.9 },
        }),
      ).toBe(false);
    },
  );

  it.each(CHILDREN)(
    "admits the %s child of %s on the canvas's aspect with the dormant branch",
    (task, parent) => {
      const fixture = preparedTemplateGeometryFixture(task, parent, ASPECT);
      const output = fixture.compiled.output as Output;
      expect(output["28"]!.inputs.image).toBeUndefined();
      expect(output["29"]!.inputs).toEqual({ image: ["28", 0] });
      expect(output["27"]!.inputs).toEqual({
        aspect_ratio: "16:9 (Widescreen)",
        megapixels: 0.8,
        multiple: 32,
      });
      expect(nativeOf(fixture).width).toEqual(["27", 0]);
      expect(nativeOf(fixture).height).toEqual(["27", 1]);
      expect(admits(fixture)).toBe(true);
      for (const other of [
        { aspect_ratio: "1:1 (Square)" },
        { ...ASPECT, megapixels: 0.6 },
        { ...ASPECT, multiple: 16 },
      ])
        expect(
          admits(fixture, { ...fixture.prepared, canvasParameters: other }),
        ).toBe(false);
    },
  );

  it("admits the canvas's exact width and height, and nothing else", () => {
    const size = { width: 960, height: 544 };
    const fixture = preparedTemplateGeometryFixture("i2va", "fl2va", size);
    const output = fixture.compiled.output as Output;
    const native = Object.values(output).find(
      (node) => node.class_type === "MiniMaxH3ImageToVideo",
    )!;
    // What the host compiles for an unlinked widget.
    Object.assign(native.inputs, size);
    expect(admits(fixture)).toBe(true);
    native.inputs.height = 576;
    expect(admits(fixture)).toBe(false);
  });

  it.each([
    "anchor_width",
    "anchor_height",
    "size_width_consumer",
    "size_height_consumer",
    "size_batch_consumer",
    "linked_scale_image",
    "literal_scale_image",
    "extra_scale",
    "extra_size",
    "missing_size",
    "missing_scale",
    "wrong_size_source",
    "wrong_size_slot",
    "extra_size_input",
    "external_scale_consumer",
    "other_scale_slot_consumer",
  ])(
    "refuses an active or malformed template geometry branch: %s",
    (defect) => {
      const { inputs, prepared, result, compiled } =
        preparedTemplateGeometryFixture("i2va", "fl2va", ASPECT);
      const output = compiled.output as Record<
        string,
        { class_type: string; inputs: Record<string, unknown> }
      >;
      const native = Object.values(output).find(
        (node) => node.class_type === "MiniMaxH3ImageToVideo",
      )!;
      if (defect === "anchor_width") native.inputs.width = ["29", 0];
      if (defect === "anchor_height") native.inputs.height = ["29", 1];
      if (defect.startsWith("size_") && defect.endsWith("_consumer"))
        output.consumer = {
          class_type: "SyntheticConsumer",
          inputs: {
            value: [
              "29",
              defect === "size_width_consumer"
                ? 0
                : defect === "size_height_consumer"
                  ? 1
                  : 2,
            ],
          },
        };
      if (defect === "linked_scale_image")
        output["28"]!.inputs.image = [
          String(result.mediaNodeIds.firstFrame),
          0,
        ];
      if (defect === "literal_scale_image")
        output["28"]!.inputs.image = "literal";
      if (defect === "extra_scale")
        output.extra = structuredClone(output["28"]!);
      if (defect === "extra_size")
        output.extra = structuredClone(output["29"]!);
      if (defect === "missing_size") delete output["29"];
      if (defect === "missing_scale") delete output["28"];
      if (defect === "wrong_size_source")
        output["29"]!.inputs.image = [
          String(result.mediaNodeIds.firstFrame),
          0,
        ];
      if (defect === "wrong_size_slot") output["29"]!.inputs.image = ["28", 1];
      if (defect === "extra_size_input") output["29"]!.inputs.extra = ["28", 0];
      if (
        defect.endsWith("scale_consumer") ||
        defect === "other_scale_slot_consumer"
      )
        output.consumer = {
          class_type: "SyntheticConsumer",
          inputs: {
            value: ["28", defect === "other_scale_slot_consumer" ? 1 : 0],
          },
        };
      expect(
        matchesPreparedSequenceMedia(
          compiled,
          result.mediaNodeIds,
          inputs,
          prepared,
        ),
      ).toBe(false);
    },
  );
});
