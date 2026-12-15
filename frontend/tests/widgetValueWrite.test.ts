import { describe, expect, it } from "vitest";

import {
  widgetNamesOf,
  writeWidgetValue,
  writeWidgetValues,
} from "../src/host/widgetValueWrite";
import { RESTORE_MODELS, restoreWidgets } from "./support/widgetRestoreModels";

type Json = Record<string, unknown>;

const SAVE_NAMES = ["filename_prefix", "format", "codec"] as const;

function sink(withMap: boolean): Json {
  const node: Json = {
    id: 6,
    type: "SaveVideo",
    widgets_values: ["video/MiniMax_H3", "auto", "auto"],
  };
  if (withMap)
    node.widgets_values_named = {
      filename_prefix: "video/MiniMax_H3",
      format: "auto",
      codec: "auto",
    };
  return node;
}

describe("template widget writes keep the named map in step", () => {
  it("writes only the positional array on a node without a named map and never makes one", () => {
    const node = sink(false);
    const before = structuredClone(node);
    const result = writeWidgetValue(node, 0, "filename_prefix", "video/run");
    expect(result?.state).toBe("no_named_map");
    expect(node.widgets_values).toEqual(["video/run", "auto", "auto"]);
    expect(Object.hasOwn(node, "widgets_values_named")).toBe(false);
    // Byte-identical to a plain positional write on the same input.
    const plain = structuredClone(before);
    (plain.widgets_values as unknown[])[0] = "video/run";
    expect(JSON.stringify(node)).toBe(JSON.stringify(plain));
  });

  it("writes the slot and the same value under its name when the map carries the key", () => {
    const node = sink(true);
    const result = writeWidgetValue(node, 0, "filename_prefix", "video/run");
    expect(result).toEqual({
      state: "mirrored",
      mirrored: ["filename_prefix"],
      missing: [],
      unnamed: [],
    });
    expect(node.widgets_values).toEqual(["video/run", "auto", "auto"]);
    expect(node.widgets_values_named).toEqual({
      filename_prefix: "video/run",
      format: "auto",
      codec: "auto",
    });
    for (const model of RESTORE_MODELS)
      expect(restoreWidgets(node, SAVE_NAMES, model)).toEqual({
        filename_prefix: "video/run",
        format: "auto",
        codec: "auto",
      });
  });

  it("keeps a typed value typed in both copies", () => {
    const node: Json = {
      type: "PrimitiveFloat",
      widgets_values: [5],
      widgets_values_named: { value: 5 },
    };
    writeWidgetValues(node, ["value"], [5.167]);
    expect((node.widgets_values as unknown[])[0]).toBe(5.167);
    expect((node.widgets_values_named as Json).value).toBe(5.167);
    expect(typeof (node.widgets_values_named as Json).value).toBe("number");
  });

  it("copies on write: the arrays and maps the template was loaded with are never edited", () => {
    const sharedValues = ["video/MiniMax_H3", "auto", "auto"];
    const sharedNamed = {
      filename_prefix: "video/MiniMax_H3",
      format: "auto",
      codec: "auto",
    };
    const node: Json = {
      widgets_values: sharedValues,
      widgets_values_named: sharedNamed,
    };
    writeWidgetValue(node, 0, "filename_prefix", "video/run");
    expect(sharedValues[0]).toBe("video/MiniMax_H3");
    expect(sharedNamed.filename_prefix).toBe("video/MiniMax_H3");
    expect(node.widgets_values).not.toBe(sharedValues);
    expect(node.widgets_values_named).not.toBe(sharedNamed);
  });

  it("reports a name the map lacks, adds no key, and keeps the positional write", () => {
    const node: Json = {
      widgets_values: ["a", "b"],
      widgets_values_named: { other: "kept" },
    };
    const named = node.widgets_values_named;
    const result = writeWidgetValue(node, 0, "filename_prefix", "x");
    expect(result).toEqual({
      state: "partial",
      mirrored: [],
      missing: ["filename_prefix"],
      unnamed: [],
    });
    expect(node.widgets_values).toEqual(["x", "b"]);
    // The map is left exactly as it was: same object, no invented key.
    expect(node.widgets_values_named).toBe(named);
    expect(node.widgets_values_named).toEqual({ other: "kept" });
  });

  it("leaves a map that is not a record alone", () => {
    for (const unusable of [null, [], "text", 3]) {
      const node: Json = {
        widgets_values: ["a"],
        widgets_values_named: unusable,
      };
      const result = writeWidgetValue(node, 0, "name", "x");
      expect(result?.state).toBe("no_named_map");
      expect(node.widgets_values).toEqual(["x"]);
      expect(node.widgets_values_named).toBe(unusable);
    }
  });

  it("changes nothing when the node has no such slot", () => {
    for (const node of [
      { widgets_values_named: { v: 1 } } as Json,
      { widgets_values: "not an array" } as Json,
      { widgets_values: [1] } as Json,
    ]) {
      const before = structuredClone(node);
      expect(writeWidgetValue(node, 3, "v", 9)).toBeUndefined();
      expect(writeWidgetValue(node, -1, "v", 9)).toBeUndefined();
      expect(writeWidgetValue(node, 1.5, "v", 9)).toBeUndefined();
      expect(node).toEqual(before);
    }
  });

  it("replaces a whole array, mirrors the named slots and reports the unnamed ones", () => {
    const node: Json = {
      widgets_values: ["old.png", "image", "extra"],
      widgets_values_named: { image: "old.png", upload: "image" },
    };
    const result = writeWidgetValues(
      node,
      ["image", "upload"],
      ["new.png", "image", "tail"],
    );
    expect(node.widgets_values).toEqual(["new.png", "image", "tail"]);
    expect(node.widgets_values_named).toEqual({
      image: "new.png",
      upload: "image",
    });
    expect(result).toEqual({
      state: "partial",
      mirrored: ["image", "upload"],
      missing: [],
      unnamed: [2],
    });
  });

  it("replaces a whole array byte-identically on a node without a named map", () => {
    const node: Json = { id: 3, widgets_values: ["x", 1, 2] };
    const result = writeWidgetValues(
      node,
      ["a", "b", "c"],
      ["nearest", 0.8, 32],
    );
    expect(result.state).toBe("no_named_map");
    expect(JSON.stringify(node)).toBe(
      JSON.stringify({ id: 3, widgets_values: ["nearest", 0.8, 32] }),
    );
  });

  it("writes an array even where the node had none, as the callers always did", () => {
    const node: Json = { id: 4 };
    writeWidgetValues(node, ["value"], [7]);
    expect(node.widgets_values).toEqual([7]);
    expect(Object.hasOwn(node, "widgets_values_named")).toBe(false);
  });
});

describe("the widget-name table", () => {
  it("names each class as the official 1.61 templates key it, in slot order", () => {
    // Read-only census of `widgets_values_named` in the official H3 templates.
    expect(widgetNamesOf("LoadImage")).toEqual(["image", "upload"]);
    expect(widgetNamesOf("LoadVideo")).toEqual(["file", "upload"]);
    expect(widgetNamesOf("LoadAudio")).toEqual(["audio", "upload"]);
    expect(widgetNamesOf("PrimitiveFloat")).toEqual(["value"]);
    expect(widgetNamesOf("ImageScaleToTotalPixels")).toEqual([
      "upscale_method",
      "megapixels",
      "resolution_steps",
    ]);
  });

  it("carries no name for a class it does not list, inherited object keys included", () => {
    for (const type of [
      "SaveVideo",
      "constructor",
      "__proto__",
      "toString",
      "",
    ])
      expect(widgetNamesOf(type)).toEqual([]);
  });

  it("keeps LoadAudio's UI-only third slot out of the named map and reports it", () => {
    const node: Json = {
      widgets_values: ["old.wav", "audio", ""],
      widgets_values_named: { audio: "old.wav", upload: "audio" },
    };
    const result = writeWidgetValues(node, widgetNamesOf("LoadAudio"), [
      "score.wav",
      "audio",
      "",
    ]);
    expect(node.widgets_values).toEqual(["score.wav", "audio", ""]);
    expect(node.widgets_values_named).toEqual({
      audio: "score.wav",
      upload: "audio",
    });
    expect(result.unnamed).toEqual([2]);
  });

  it("leaves a named slot alone when the new values stop short of it", () => {
    const node: Json = {
      widgets_values: ["old.png", "image"],
      widgets_values_named: { image: "old.png", upload: "image" },
    };
    writeWidgetValues(node, widgetNamesOf("LoadImage"), ["new.png"]);
    expect(node.widgets_values).toEqual(["new.png"]);
    expect(node.widgets_values_named).toEqual({
      image: "new.png",
      upload: "image",
    });
  });
});
