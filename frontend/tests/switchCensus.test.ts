import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// An on/off control is a switch: every native checkbox in the product source carries
// `role="switch"`, with one exception the owner kept (OWNER-272): the checkbox that SELECTS a
// segment in the Production list. A selection states membership in a set, not an on/off setting.

const SRC = join(process.cwd(), "src");

function sources(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return sources(path);
    return /\.(ts|tsx)$/.test(entry.name) ? [path] : [];
  });
}

/** Every `<input ... type="checkbox" ...>` element's source text, with the file it is in. */
function checkboxes(): { file: string; element: string }[] {
  const found: { file: string; element: string }[] = [];
  for (const path of sources(SRC)) {
    const text = readFileSync(path, "utf8");
    for (const match of text.matchAll(/type="checkbox"/g)) {
      const start = text.lastIndexOf("<input", match.index);
      const end = text.indexOf("/>", match.index);
      found.push({
        file: path.slice(SRC.length + 1).replaceAll("\\", "/"),
        element: text.slice(start, end + 2),
      });
    }
  }
  return found;
}

describe("M21-17 every on/off checkbox is a switch", () => {
  it("finds the nine checkbox inputs of the census", () => {
    // A vacuous scan would pass the next test: pin the census size.
    expect(checkboxes()).toHaveLength(9);
  });

  it("leaves a checkbox without role=switch only for the segment selection", () => {
    const plain = checkboxes().filter(
      ({ element }) => !element.includes('role="switch"'),
    );
    expect(
      plain.map(({ file, element }) => ({
        file,
        selectsSegments: element.includes('"set_selection"'),
      })),
    ).toEqual([
      { file: "components/ProductionWorkbench.tsx", selectsSegments: true },
    ]);
  });
});
