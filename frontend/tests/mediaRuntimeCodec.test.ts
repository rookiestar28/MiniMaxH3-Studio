import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import fixture from "./fixtures/media_runtime_wire_v4.json";
import {
  decodeMediaRuntimeStatus,
  MEDIA_RUNTIME_ACTIONS,
  MEDIA_RUNTIME_FEATURE_REASONS,
  MEDIA_RUNTIME_RECOVERY_STATES,
  MEDIA_RUNTIME_REFUSAL_CODES,
} from "../src/contracts/mediaRuntimeCodec";
import { plainReason } from "../src/components/plainReasons";
const raw = () =>
  JSON.parse(JSON.stringify(fixture.samples.status_setup_required));
describe("manual runtime codec", () => {
  it("says in every language that the tools' location is writable", () => {
    for (const locale of ["en", "zh-TW", "zh-CN"] as const)
      for (const code of [
        "location_writable_by_others",
        "selection_writable_by_others",
      ]) {
        const sentence = plainReason(locale, "mediaRuntime", code);
        expect(sentence).toContain("chmod go-w");
        expect(sentence).toContain("/tmp");
      }
  });
  it("decodes the server samples and pins each closed vocabulary", () => {
    for (const sample of Object.values(fixture.samples))
      expect(decodeMediaRuntimeStatus(sample).schema).toBe(
        "h3.context.media_runtime_status.v4",
      );
    expect([...MEDIA_RUNTIME_ACTIONS].sort()).toEqual(
      [...fixture.vocabularies.actions].sort(),
    );
    expect([...MEDIA_RUNTIME_FEATURE_REASONS].sort()).toEqual(
      [...fixture.vocabularies.feature_reasons].sort(),
    );
    expect([...MEDIA_RUNTIME_RECOVERY_STATES].sort()).toEqual(
      [...fixture.vocabularies.recovery_states].sort(),
    );
    expect([...MEDIA_RUNTIME_REFUSAL_CODES].sort()).toEqual(
      [...fixture.vocabularies.refusal_codes].sort(),
    );
  });
  it.each([
    (v: ReturnType<typeof raw>) => {
      v.setup = null;
    },
    (v: ReturnType<typeof raw>) => {
      v.schema = "h3.context.media_runtime_status.v3";
    },
    (v: ReturnType<typeof raw>) => {
      v.actions.push("install_supported");
    },
    (v: ReturnType<typeof raw>) => {
      v.manual.archive_sha256 = "not-a-pin";
    },
    (v: ReturnType<typeof raw>) => {
      v.manual.archive_name = "../unsafe.zip";
    },
    (v: ReturnType<typeof raw>) => {
      v.manual.release_page = "https://example.invalid/file";
    },
    (v: ReturnType<typeof raw>) => {
      v.features.preview.state = "unknown";
    },
    (v: ReturnType<typeof raw>) => {
      v.features.preview.reason = null;
    },
    (v: ReturnType<typeof raw>) => {
      v.actions.push(v.actions[0]);
    },
  ])("refuses unknown or unsafe wire %$", (mutate) => {
    const value = raw();
    mutate(value);
    expect(() => decodeMediaRuntimeStatus(value)).toThrow();
  });
});

// CRITICAL: the archive-name pattern is a closed list of shapes. A re-pin that changes a shape the
// decoder does not admit makes the Media tools card refuse the server's own answer on that host
// class, so the names come from the pin table itself, one for every row.
describe("the archive name of every pinned media tool row", () => {
  const table = readFileSync(
    resolve(process.cwd(), "..", "comfyui_h3_context/core/media_tool_pins.py"),
    "utf-8",
  );
  const names = [...table.matchAll(/archive_filename=f?"([^"]+)"/g)].map(
    (match) => match[1],
  );
  const rows = [...table.matchAll(/: MediaToolPin\($/gm)];

  it("reads one name for every row of the table", () => {
    expect(rows.length).toBeGreaterThanOrEqual(4);
    expect(names).toHaveLength(rows.length);
  });

  it.each(names)("decodes %s", (name) => {
    const value = raw();
    value.manual.archive_name = name;
    expect(decodeMediaRuntimeStatus(value).manual.archiveName).toBe(name);
  });

  it.each([
    "ffmpeg-n8.1.3-win32-gpl-8.1.zip",
    "ffmpeg-n8.1.3-macos64-gpl-8.1.zip",
    "ffmpeg-n8.1.3-win64-gpl-8.1.exe",
    "tool-n8.1.3-win64-gpl-8.1.zip",
    "ffmpeg-n8.1.3-win64-gpl/8.1.zip",
  ])("still refuses the foreign name %s", (name) => {
    const value = raw();
    value.manual.archive_name = name;
    expect(() => decodeMediaRuntimeStatus(value)).toThrow();
  });
});

describe("linux manual media tools wire", () => {
  const linuxManual = {
    approximate_bytes: 62407624,
    archive_name: "ffmpeg-n8.1.3-1018-g945159fc5b-linux64-gpl-8.1.tar.xz",
    archive_sha256:
      "3bd3f0fbc19de29dc1ab395ca8539cd4f202d6a95be6a7ff7a8e2ddb966f92da", // pragma: allowlist secret
    license: "GPL-3.0-or-later",
    release_page:
      "https://github.com/BtbN/FFmpeg-Builds/releases/tag/autobuild-2026-11-30-12-45",
    source_label: "BtbN FFmpeg-Builds linux64 GPL build",
  };
  const linux = () => {
    const value = raw();
    value.manual = { ...linuxManual };
    return value;
  };
  it("decodes the pinned Linux manual block unchanged", () => {
    const decoded = decodeMediaRuntimeStatus(linux());
    expect(decoded.manual.archiveName).toBe(linuxManual.archive_name);
    expect(decoded.manual.releasePage).toBe(linuxManual.release_page);
    expect(decoded.manual.archiveSha256).toBe(linuxManual.archive_sha256);
  });
  it("decodes the aarch64 Linux archive name", () => {
    const value = linux();
    value.manual.archive_name =
      "ffmpeg-n8.1.3-1018-g945159fc5b-linuxarm64-gpl-8.1.tar.xz";
    expect(decodeMediaRuntimeStatus(value).manual.archiveName).toBe(
      value.manual.archive_name,
    );
  });
  it("decodes the ARM64 Windows archive name", () => {
    const value = linux();
    value.manual.archive_name =
      "ffmpeg-n8.1.3-1018-g945159fc5b-winarm64-gpl-8.1.zip";
    expect(decodeMediaRuntimeStatus(value).manual.archiveName).toBe(
      value.manual.archive_name,
    );
  });
  it.each([
    "ffmpeg-n8.1.3-winarm64-gpl-8.1.tar.xz",
    "ffmpeg-n8.1.3-win64-gpl-8.1.tar.xz",
    "ffmpeg-n8.1.3-winarm32-gpl-8.1.zip",
  ])("refuses the Windows archive name %s", (name) => {
    const value = linux();
    value.manual.archive_name = name;
    expect(() => decodeMediaRuntimeStatus(value)).toThrow();
  });
  it.each([
    "ffmpeg-n8.1.3-linuxarm64-gpl-8.1.zip",
    "ffmpeg-n8.1.3-linuxarm32-gpl-8.1.tar.xz",
    "ffmpeg-n8.1.3-linuxriscv64-gpl-8.1.tar.xz",
  ])("refuses the Linux archive name %s", (name) => {
    const value = linux();
    value.manual.archive_name = name;
    expect(() => decodeMediaRuntimeStatus(value)).toThrow();
  });
  it.each([
    (v: ReturnType<typeof linux>) => {
      v.manual.archive_name = "ffmpeg-n8.1.3-linux64-gpl-8.1.zip";
    },
    (v: ReturnType<typeof linux>) => {
      v.manual.archive_name = "../ffmpeg-n8.1.3-linux64-gpl-8.1.tar.xz";
    },
    (v: ReturnType<typeof linux>) => {
      v.manual.release_page =
        "https://github.com/BtbN/FFmpeg-Builds/releases/download/autobuild-2026-11-30-12-45/x.tar.xz";
    },
    (v: ReturnType<typeof linux>) => {
      v.manual.release_page =
        "https://github.com/someone-else/FFmpeg-Builds/releases/tag/x";
    },
    (v: ReturnType<typeof linux>) => {
      v.manual.archive_sha256 = "A".repeat(64);
    },
  ])("refuses an unsafe Linux manual block %$", (mutate) => {
    const value = linux();
    mutate(value);
    expect(() => decodeMediaRuntimeStatus(value)).toThrow();
  });
});
