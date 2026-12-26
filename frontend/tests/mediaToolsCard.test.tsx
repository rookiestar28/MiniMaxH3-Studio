import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import fixture from "./fixtures/media_runtime_wire_v4.json";
import { decodeMediaRuntimeStatus } from "../src/contracts/mediaRuntimeCodec";
import { plainReason } from "../src/components/plainReasons";
import {
  MediaToolsCard,
  deriveMediaToolsView,
  mediaToolsCopy,
} from "../src/components/MediaToolsCard";
import {
  initialMediaRuntimeState,
  type MediaToolsBinding,
} from "../src/state/mediaRuntimeState";
function binding(): {
  -readonly [K in keyof MediaToolsBinding]: MediaToolsBinding[K];
} {
  return {
    state: {
      ...initialMediaRuntimeState,
      status: "read",
      wire: decodeMediaRuntimeStatus(fixture.samples.status_setup_required),
    },
    ensure: vi.fn(),
    report: vi.fn(),
    dismiss: vi.fn(),
    rescan: vi.fn(),
    reclaim: vi.fn(),
    useLocalDirectory: vi.fn(),
    prepare: vi.fn(),
    refused: vi.fn(),
    clear: vi.fn(),
    restoreAuto: vi.fn(),
  };
}
afterEach(cleanup);
describe("manual media tools card", () => {
  it("keeps all supported component locale keys in parity", () => {
    for (const locale of ["zh-TW", "zh-CN"] as const) {
      expect(Object.keys(mediaToolsCopy[locale]).sort()).toEqual(
        Object.keys(mediaToolsCopy.en).sort(),
      );
    }
  });
  it.each(["en", "zh-TW", "zh-CN"] as const)(
    "names a writable location, not an unsupported version, in %s",
    (locale) => {
      const b = binding();
      b.state = { ...b.state, refusal: "selection_writable_by_others" };
      const v = render(
        <MediaToolsCard placement="settings" binding={b} locale={locale} />,
      );
      expect(
        v.container.querySelector(
          '[data-h3-media-tools-refusal="selection_writable_by_others"]',
        )?.textContent,
      ).toContain(
        plainReason(locale, "mediaRuntime", "selection_writable_by_others"),
      );
    },
  );
  it.each(["en", "zh-TW", "zh-CN"] as const)(
    "opens localized wire-backed help and closes with focus restored in %s",
    (locale) => {
      const b = binding();
      b.state = {
        ...b.state,
        wire: {
          ...b.state.wire!,
          manual: {
            ...b.state.wire!.manual,
            releasePage:
              "https://github.com/GyanD/codexffmpeg/releases/tag/help-wire-tag",
            archiveName: "help-wire-archive.zip",
            archiveSha256: "b".repeat(64),
            license: "help-wire-licence",
          },
        },
      };
      const v = render(
        <MediaToolsCard placement="settings" binding={b} locale={locale} />,
      );
      const help = v.container.querySelector<HTMLButtonElement>(
        '[data-h3-media-tools-action="help"]',
      )!;
      expect(help).not.toBeNull();
      expect(help.getAttribute("aria-label")).toBeTruthy();
      expect(help.getAttribute("aria-expanded")).toBe("false");
      fireEvent.click(help);
      const panel = v.container.querySelector<HTMLElement>(
        "[data-h3-media-tools-help]",
      )!;
      expect(help.getAttribute("aria-expanded")).toBe("true");
      for (const value of [
        b.state.wire!.manual.releasePage.split("/").at(-1)!,
        b.state.wire!.manual.archiveName,
        b.state.wire!.manual.archiveSha256,
        b.state.wire!.manual.license,
      ])
        expect(panel.textContent).toContain(value);
      expect(panel.textContent).toContain("Get-FileHash -Algorithm SHA256");
      expect(panel.textContent).toContain("certutil -hashfile <file> SHA256");
      expect(panel.textContent).toContain("ffmpeg.exe");
      expect(panel.textContent).toContain("ffprobe.exe");
      fireEvent.keyDown(panel, { key: "Escape" });
      expect(
        v.container.querySelector("[data-h3-media-tools-help]"),
      ).toBeNull();
      expect(document.activeElement).toBe(help);
      fireEvent.click(help);
      fireEvent.click(
        v.container.querySelector('[data-h3-media-tools-action="close-help"]')!,
      );
      expect(document.activeElement).toBe(help);
      expect(b.useLocalDirectory).not.toHaveBeenCalled();
      expect(b.rescan).not.toHaveBeenCalled();
    },
  );
  it("promotes only the pinned release page without a node action", () => {
    const b = binding();
    const v = render(
      <MediaToolsCard placement="settings" binding={b} locale="en" />,
    );
    const link = v.container.querySelector<HTMLAnchorElement>(
      '[data-h3-media-tools-action="download"]',
    )!;
    expect(link).not.toBeNull();
    expect(link.getAttribute("href")).toBe(b.state.wire!.manual.releasePage);
    expect(link.getAttribute("href")).toContain("/releases/tag/");
    expect(link.getAttribute("target")).toBe("_blank");
    expect(link.getAttribute("rel")).toBe("noopener noreferrer");
    expect(link.closest(".h3-meta")).toBeNull();
    expect(b.useLocalDirectory).not.toHaveBeenCalled();
  });
  it("keeps the checksum usable when clipboard access is unavailable", async () => {
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: undefined,
    });
    const v = render(
      <MediaToolsCard placement="settings" binding={binding()} locale="en" />,
    );
    fireEvent.click(
      v.container.querySelector('[data-h3-media-tools-action="copy"]')!,
    );
    await screen.findByText("Could not copy. Select and copy the checksum.");
    expect(
      v.container.querySelector("[data-h3-media-tools-sha]")?.textContent,
    ).toBe(fixture.samples.status_setup_required.manual.archive_sha256);
  });
  it.each(["en", "zh-TW", "zh-CN"] as const)(
    "shows manual instructions and a primary folder selection in %s",
    async (locale) => {
      const b = binding();
      const clipboard = vi.fn(async () => undefined);
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: { writeText: clipboard },
      });
      const v = render(
        <MediaToolsCard placement="settings" binding={b} locale={locale} />,
      );
      expect(b.ensure).toHaveBeenCalledTimes(1);
      const input = screen.getByRole("textbox");
      const button = v.container.querySelector<HTMLButtonElement>(
        '[data-h3-media-tools-action="primary"]',
      )!;
      expect(input.closest("details")).toBeNull();
      expect(button.disabled).toBe(true);
      fireEvent.change(input, { target: { value: "  C:/tools/bin  " } });
      fireEvent.click(button);
      expect(b.useLocalDirectory).toHaveBeenCalledWith("C:/tools/bin");
      expect(
        screen.getByText(
          fixture.samples.status_setup_required.manual.archive_name,
        ),
      ).toBeTruthy();
      fireEvent.click(
        v.container.querySelector('[data-h3-media-tools-action="copy"]')!,
      );
      await waitFor(() =>
        expect(clipboard).toHaveBeenCalledWith(
          fixture.samples.status_setup_required.manual.archive_sha256,
        ),
      );
      fireEvent.click(
        v.container.querySelector('[data-h3-media-tools-action="rescan"]')!,
      );
      expect(b.rescan).toHaveBeenCalledTimes(1);
      expect(v.container.querySelector("progress")).toBeNull();
    },
  );
  it("shows earlier-version readiness and only explicit cleanup", () => {
    const b = binding();
    b.state = {
      ...b.state,
      wire: decodeMediaRuntimeStatus(fixture.samples.status_ready_recovery),
    };
    render(<MediaToolsCard placement="settings" binding={b} locale="en" />);
    expect(screen.getByText("Set up by an earlier version")).toBeTruthy();
    expect(b.reclaim).not.toHaveBeenCalled();
    fireEvent.click(
      screen.getByRole("button", { name: "Clean up earlier setup files" }),
    );
    expect(b.reclaim).toHaveBeenCalledTimes(1);
  });
  it("a failed read cannot display cached readiness", () => {
    const b = binding();
    expect(deriveMediaToolsView({ ...b.state, status: "unavailable" })).toEqual(
      { kind: "status_unavailable" },
    );
  });
  it("an unavailable renderer has no setup controls", () => {
    const b = binding();
    const raw = JSON.parse(JSON.stringify(fixture.samples.status_override));
    raw.features.render = {
      state: "unavailable",
      reason: "render_qualification_unavailable",
    };
    b.state = { ...b.state, wire: decodeMediaRuntimeStatus(raw) };
    render(
      <MediaToolsCard
        placement="contextual-overlay"
        feature="render"
        binding={b}
        locale="en"
      />,
    );
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(screen.queryByRole("button", { name: "Use folder" })).toBeNull();
    expect(
      screen.queryByRole("link", { name: "Open download page" }),
    ).toBeNull();
  });
});

describe("M21-22 the Settings card folds manual setup only when the tools work", () => {
  const manual = (container: HTMLElement) =>
    container.querySelector('[data-h3-media-tools-source="manual"]');

  it("keeps the setup steps in view while setup is needed", () => {
    const { container } = render(
      <MediaToolsCard
        placement="settings"
        feature="render"
        binding={binding()}
        locale="en"
      />,
    );
    expect(manual(container)).not.toBeNull();
    expect(manual(container)!.closest("details")).toBeNull();
  });

  it("shows one status row and a closed disclosure once the tools are ready", () => {
    const b = binding();
    b.state = {
      ...b.state,
      wire: decodeMediaRuntimeStatus(fixture.samples.status_override),
    };
    const { container } = render(
      <MediaToolsCard
        placement="settings"
        feature="render"
        binding={b}
        locale="en"
      />,
    );
    expect(deriveMediaToolsView(b.state, "render").kind).toBe("ready");
    const block = manual(container);
    expect(block).not.toBeNull();
    const details = block!.closest("details") as HTMLDetailsElement;
    expect(details).not.toBeNull();
    expect(details.open).toBe(false);
  });
});

describe("M21-22 focus after an action while the manual setup is folded", () => {
  it("lands on the status line and leaves Advanced closed", () => {
    const b = binding();
    b.state = {
      ...b.state,
      wire: decodeMediaRuntimeStatus(fixture.samples.status_override),
    };
    const card = () => (
      <MediaToolsCard
        placement="settings"
        feature="render"
        binding={b}
        locale="en"
      />
    );
    const { container, rerender } = render(card());
    fireEvent.click(
      screen.getByRole("button", { name: mediaToolsCopy.en.checkAgain }),
    );
    b.state = { ...b.state, focusPrimary: b.state.focusPrimary + 1 };
    rerender(card());
    const advanced = container.querySelector(
      "details.h3s-mt-advanced",
    ) as HTMLDetailsElement;
    expect(advanced.open).toBe(false);
    expect(document.activeElement).toBe(
      container.querySelector(".h3s-mt-state"),
    );
  });
});

describe("linux manual media tools card", () => {
  const linuxBinding = (
    archiveName = "ffmpeg-n8.1.3-1018-g945159fc5b-linux64-gpl-8.1.tar.xz",
  ) => {
    const b = binding();
    b.state = {
      ...b.state,
      wire: {
        ...b.state.wire!,
        manual: {
          ...b.state.wire!.manual,
          releasePage:
            "https://github.com/BtbN/FFmpeg-Builds/releases/tag/autobuild-2026-11-30-12-45",
          archiveName,
          archiveSha256:
            "3bd3f0fbc19de29dc1ab395ca8539cd4f202d6a95be6a7ff7a8e2ddb966f92da", // pragma: allowlist secret
          sourceLabel: "BtbN FFmpeg-Builds linux64 GPL build",
        },
      },
    };
    return b;
  };
  it.each(["en", "zh-TW", "zh-CN"] as const)(
    "shows the Linux steps without Windows commands or file names in %s",
    (locale) => {
      const b = linuxBinding();
      const v = render(
        <MediaToolsCard placement="settings" binding={b} locale={locale} />,
      );
      const manual = v.container.querySelector<HTMLElement>(
        '[data-h3-media-tools-source="manual"]',
      )!;
      expect(manual.textContent).toContain(
        "ffmpeg-n8.1.3-1018-g945159fc5b-linux64-gpl-8.1.tar.xz",
      );
      expect(manual.textContent).not.toContain("ffmpeg.exe");
      fireEvent.click(
        v.container.querySelector('[data-h3-media-tools-action="help"]')!,
      );
      const panel = v.container.querySelector<HTMLElement>(
        "[data-h3-media-tools-help]",
      )!;
      expect(panel.textContent).toContain("sha256sum <file>");
      expect(panel.textContent).toContain(
        "3bd3f0fbc19de29dc1ab395ca8539cd4f202d6a95be6a7ff7a8e2ddb966f92da", // pragma: allowlist secret
      );
      for (const windowsOnly of [
        "Get-FileHash",
        "certutil",
        "ffmpeg.exe",
        "ffprobe.exe",
      ])
        expect(panel.textContent).not.toContain(windowsOnly);
    },
  );
  it("shows the Linux steps for an aarch64 archive", () => {
    const name = "ffmpeg-n8.1.3-1018-g945159fc5b-linuxarm64-gpl-8.1.tar.xz";
    const b = linuxBinding(name);
    const v = render(
      <MediaToolsCard placement="settings" binding={b} locale="en" />,
    );
    const manual = v.container.querySelector<HTMLElement>(
      '[data-h3-media-tools-source="manual"]',
    )!;
    expect(manual.textContent).toContain(name);
    expect(manual.textContent).not.toContain("ffmpeg.exe");
    fireEvent.click(
      v.container.querySelector('[data-h3-media-tools-action="help"]')!,
    );
    const panel = v.container.querySelector<HTMLElement>(
      "[data-h3-media-tools-help]",
    )!;
    expect(panel.textContent).toContain("sha256sum <file>");
    expect(panel.textContent).not.toContain("Get-FileHash");
  });
  it("shows the Windows steps for the ARM64 Windows archive", () => {
    const name = "ffmpeg-n8.1.3-1018-g945159fc5b-winarm64-gpl-8.1.zip";
    const b = linuxBinding(name);
    const v = render(
      <MediaToolsCard placement="settings" binding={b} locale="en" />,
    );
    const manual = v.container.querySelector<HTMLElement>(
      '[data-h3-media-tools-source="manual"]',
    )!;
    expect(manual.textContent).toContain(name);
    expect(manual.textContent).toContain("ffmpeg.exe and ffprobe.exe");
    fireEvent.click(
      v.container.querySelector('[data-h3-media-tools-action="help"]')!,
    );
    const panel = v.container.querySelector<HTMLElement>(
      "[data-h3-media-tools-help]",
    )!;
    expect(panel.textContent).toContain("Get-FileHash");
    expect(panel.textContent).not.toContain("sha256sum");
  });
  it("leaves the Windows steps for a zip archive", () => {
    const b = binding();
    const v = render(
      <MediaToolsCard placement="settings" binding={b} locale="en" />,
    );
    fireEvent.click(
      v.container.querySelector('[data-h3-media-tools-action="help"]')!,
    );
    const panel = v.container.querySelector<HTMLElement>(
      "[data-h3-media-tools-help]",
    )!;
    expect(panel.textContent).toContain("Get-FileHash");
    expect(panel.textContent).not.toContain("sha256sum");
  });
});

// a status read names why the tools cannot be used; the card has to word it, not only
// the code of a refused action.
describe("the cause of unavailable tools on the card", () => {
  const cause = "location_writable_by_others";
  const status = (row: string, state: string) => {
    const raw = JSON.parse(
      JSON.stringify(fixture.samples.status_setup_required),
    );
    for (const feature of Object.keys(raw.features))
      raw.features[feature] = { state: "unavailable", reason: row };
    raw.resolution = { ...raw.resolution, state, reason: cause };
    return decodeMediaRuntimeStatus(raw);
  };
  // The two ways a user meets it without pressing anything: an automatic search names it on the
  // feature row; a saved selection reads `invalid_config` there and only the resolution says why.
  const automatic = status(cause, "unavailable");
  const saved = status("invalid_config", "invalid_config");

  it.each(["en", "zh-TW", "zh-CN"] as const)(
    "is worded under the status line for both ways in %s",
    (locale) => {
      for (const wire of [automatic, saved]) {
        const b = binding();
        b.state = { ...b.state, wire };
        const v = render(
          <MediaToolsCard placement="settings" binding={b} locale={locale} />,
        );
        const line = v.container.querySelector(".h3s-mt-state");
        expect(line?.textContent).toContain(mediaToolsCopy[locale].unavailable);
        expect(line?.textContent).toContain(
          plainReason(locale, "mediaRuntime", cause),
        );
        cleanup();
      }
    },
  );

  it("is not said a second time when a refusal notice says it", () => {
    const b = binding();
    b.state = {
      ...b.state,
      wire: saved,
      refusal: "selection_writable_by_others",
    };
    const v = render(
      <MediaToolsCard placement="settings" binding={b} locale="en" />,
    );
    const sentence = plainReason("en", "mediaRuntime", cause);
    expect(v.container.textContent?.split(sentence)).toHaveLength(2);
  });

  it("adds no line to any other state, nor for a code it has no words for", () => {
    const initial = binding().state;
    const unworded = {
      ...automatic,
      features: Object.fromEntries(
        Object.keys(automatic.features).map((feature) => [
          feature,
          { state: "unavailable", reason: "a_reason_of_a_later_server" },
        ]),
      ),
    } as unknown as typeof automatic;
    const others = [
      initial,
      {
        ...initial,
        wire: decodeMediaRuntimeStatus(fixture.samples.status_ready_recovery),
      },
      { ...initial, wire: status("discovering", "discovering") },
      { ...initial, status: "unavailable" as const, wire: automatic },
      { ...initial, wire: unworded },
    ];
    for (const state of others) {
      const b = binding();
      b.state = state;
      const v = render(
        <MediaToolsCard placement="settings" binding={b} locale="en" />,
      );
      expect(
        v.container.querySelector("[data-h3-media-tools-cause]"),
      ).toBeNull();
      cleanup();
    }
  });
});
