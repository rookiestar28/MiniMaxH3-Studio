import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ProductionWorkbench } from "../src/components/ProductionWorkbench";
import {
  decodeProductionWorkbenchProjection,
  type ProductionWorkbenchProjection,
} from "../src/contracts/productionWorkbenchCodec";
import {
  createProductionFilmDownloadClient,
  FILM_DOWNLOAD_REQUEST_SCHEMA,
  FILM_DOWNLOAD_ROUTE,
  ProductionFilmDownloadError,
  productionFilmPath,
  type ProductionFilmDownloadState,
} from "../src/host/productionFilmDownload";
import { createProductionSession } from "../src/host/productionSession";
import type { ShellRuntime } from "../src/lifecycle/shellSession";
import { unavailableProductionAssemblyWire } from "./support/productionAssemblyWire";

const fp = (value: string) => `sha256:${value.repeat(64)}`;
const filmHandle = `out_${"a".repeat(40)}`;
const segmentHandle = `out_${"b".repeat(40)}`;

function wire() {
  return {
    schema: "h3.context.production_workbench.projection.v1",
    workspace_handle: `pw_${"a".repeat(43)}`,
    workspace_id: "workspace_1",
    workspace_revision: 2,
    workspace_fingerprint: fp("a"),
    segments: [
      {
        segment_id: "segment_1",
        ordinal: 1,
        task_mode: "t2va",
        duration: {
          duration_milliseconds: 5167,
          delivered_milliseconds: 5167,
          frame_count: 124,
          snapped: false,
        },
        relation: "independent",
        predecessor_segment_id: null,
        boundary_kind: "independent",
        closure_state: "clean",
        job_state: "clean",
        artifact_state: "complete",
        continuity_state: "unavailable",
        delivered_geometry: null,
      },
    ],
    selected_segment_ids: ["segment_1"],
    run: { state: "succeeded", completed: 1, total: 1 },
    generation_sequence: null,
    reconstruction: { state: "complete" },
    assembly: unavailableProductionAssemblyWire(),
    authority_versions: ["h3.context.av_reconstruction_receipt.v1"],
    outputs: [
      {
        output_handle: segmentHandle,
        ordinal: 1,
        state: "ready",
        segment_id: "segment_1",
        preview: false,
      },
      {
        output_handle: filmHandle,
        ordinal: 2,
        state: "ready",
        segment_id: null,
        preview: false,
      },
    ],
    allowed_actions: ["read_projection", "download_film"],
    blocker_codes: [],
    limits: { max_segments: 64, max_outputs: 65 },
  };
}

const projection = decodeProductionWorkbenchProjection(wire());
const film = projection.outputs[1]!;

afterEach(cleanup);

describe("film download wire", () => {
  it("accepts the action only beside a ready film row", () => {
    expect(projection.allowedActions).toContain("download_film");
    const base = wire();
    // Before reconstruction there is no film row; a pending film row is not yet a film.
    for (const candidate of [
      {
        ...base,
        reconstruction: { state: "unavailable" },
        outputs: [base.outputs[0]],
      },
      {
        ...base,
        outputs: [base.outputs[0], { ...base.outputs[1], state: "pending" }],
      },
    ])
      expect(() => decodeProductionWorkbenchProjection(candidate)).toThrow(
        /film download/,
      );
  });
});

describe("film download client", () => {
  it("asks with the closed identity and reads only the status", async () => {
    const fetchApi = vi.fn(async () => new Response(null, { status: 204 }));
    const client = createProductionFilmDownloadClient({ fetchApi });
    await client.check(projection, film);
    const [route, init] = fetchApi.mock.calls[0] as unknown as [
      string,
      RequestInit,
    ];
    expect(route).toBe(FILM_DOWNLOAD_ROUTE);
    expect(init.method).toBe("POST");
    expect(JSON.parse(init.body as string)).toEqual({
      schema: FILM_DOWNLOAD_REQUEST_SCHEMA,
      workspace_handle: projection.workspaceHandle,
      expected_workspace_revision: 2,
      expected_workspace_fingerprint: fp("a"),
      output_handle: filmHandle,
    });
  });

  it.each([
    [404, "not_kept"],
    [410, "not_kept"],
    [409, "stale"],
    [422, "not_prepared"],
    [423, "busy"],
    [403, "failed"],
    [500, "failed"],
    [200, "failed"],
  ])("names a %i answer %s", async (status, disposition) => {
    const client = createProductionFilmDownloadClient({
      fetchApi: async () => new Response(null, { status }),
    });
    await expect(client.check(projection, film)).rejects.toMatchObject({
      disposition,
      status,
    });
  });

  it("hands the browser a same-origin link naming one revision", () => {
    const path = productionFilmPath(projection, film);
    expect(path).toBe(
      `/h3-context/v1/production/film/${filmHandle}` +
        `?workspace_handle=${projection.workspaceHandle}` +
        `&expected_workspace_revision=2` +
        `&expected_workspace_fingerprint=sha256%3A${"a".repeat(64)}`,
    );
    const clicked: HTMLAnchorElement[] = [];
    const click = vi
      .spyOn(HTMLAnchorElement.prototype, "click")
      .mockImplementation(function (this: HTMLAnchorElement) {
        expect(this.isConnected).toBe(true);
        clicked.push(this);
      });
    createProductionFilmDownloadClient({ fetchApi: vi.fn() }).save(
      projection,
      film,
    );
    click.mockRestore();
    expect(clicked).toHaveLength(1);
    expect(clicked[0]!.getAttribute("href")).toBe(path);
    expect(clicked[0]!.download).toBe("h3-film.mp4");
    expect(clicked[0]!.referrerPolicy).toBe("no-referrer");
    expect(clicked[0]!.isConnected).toBe(false);
  });
});

function workbench(
  locale: "en" | "zh-TW" | "zh-CN",
  filmDownload?: ProductionFilmDownloadState,
  shown: ProductionWorkbenchProjection = projection,
  onFilmDownload = vi.fn(),
) {
  return (
    <ProductionWorkbench
      locale={locale}
      state={{ status: "ready", projection: shown }}
      onIntent={vi.fn()}
      filmDownload={filmDownload}
      onFilmDownload={onFilmDownload}
    />
  );
}

describe("film download control", () => {
  it("offers one button, for the film, only with the action", () => {
    const onFilmDownload = vi.fn();
    const view = render(workbench("en", undefined, projection, onFilmDownload));
    const buttons = screen.getAllByRole("button", { name: "Download film" });
    expect(buttons).toHaveLength(1);
    fireEvent.click(buttons[0]!);
    expect(onFilmDownload).toHaveBeenCalledExactlyOnceWith(filmHandle);
    view.rerender(
      workbench("en", undefined, {
        ...projection,
        allowedActions: ["read_projection"],
      }),
    );
    expect(screen.queryByRole("button", { name: "Download film" })).toBeNull();
  });

  it("disables the button while checking and says what was handed over", () => {
    const view = render(
      workbench("en", { status: "checking", outputHandle: filmHandle }),
    );
    expect(
      screen.getByRole<HTMLButtonElement>("button", { name: "Download film" })
        .disabled,
    ).toBe(true);
    expect(screen.getByText("Preparing the download…")).toBeTruthy();
    view.rerender(
      workbench("en", { status: "started", outputHandle: filmHandle }),
    );
    expect(
      screen.getByText("Download started. Your browser shows its progress."),
    ).toBeTruthy();
    // Another film's message is not this film's.
    view.rerender(
      workbench("en", {
        status: "started",
        outputHandle: `out_${"f".repeat(40)}`,
      }),
    );
    expect(screen.queryByText(/Download started/)).toBeNull();
  });

  it.each([
    [
      "en",
      "Download film",
      "not_kept",
      "Download failed: The film is no longer kept on the host. To make a new one, generate the film again from a new project.",
    ],
    [
      "en",
      "Download film",
      "not_prepared",
      "Download failed: The host could not prepare the film, so nothing was sent.",
    ],
    [
      "zh-TW",
      "下載影片",
      "not_kept",
      "下載失敗：主機上已不再保留這部成片。如要取得新的成片，請用新專案重新產生整部影片。",
    ],
    [
      "zh-TW",
      "下載影片",
      "not_prepared",
      "下載失敗：主機無法準備這部成片，因此沒有傳送任何內容。",
    ],
    [
      "zh-CN",
      "下载影片",
      "not_kept",
      "下载失败：主机上已不再保留这部成片。如需新的成片，请用新项目重新生成整部影片。",
    ],
    [
      "zh-CN",
      "下载影片",
      "not_prepared",
      "下载失败：主机无法准备这部成片，因此没有发送任何内容。",
    ],
    [
      "en",
      "Download film",
      "stale",
      "Download failed: The project changed. Try again.",
    ],
    [
      "en",
      "Download film",
      "busy",
      "Download failed: Another download or action is running. Try again when it finishes.",
    ],
    [
      "en",
      "Download film",
      "failed",
      "Download failed: The download request did not succeed.",
    ],
    ["zh-TW", "下載影片", "stale", "下載失敗：專案內容已變更，請再試一次。"],
    [
      "zh-TW",
      "下載影片",
      "busy",
      "下載失敗：另一項下載或操作正在進行，完成後再試。",
    ],
    ["zh-TW", "下載影片", "failed", "下載失敗：下載要求沒有成功。"],
    ["zh-CN", "下载影片", "stale", "下载失败：项目内容已变更，请重试。"],
    [
      "zh-CN",
      "下载影片",
      "busy",
      "下载失败：另一项下载或操作正在进行，完成后再试。",
    ],
    ["zh-CN", "下载影片", "failed", "下载失败：下载请求没有成功。"],
  ] as const)("says why in %s (%s, %s)", (locale, name, reason, words) => {
    render(
      workbench(locale, {
        status: "error",
        outputHandle: filmHandle,
        reason,
      }),
    );
    expect(screen.getByRole("button", { name })).toBeTruthy();
    expect(screen.getByRole("alert").textContent).toBe(words);
  });
});

function sessionHarness(check: () => Promise<void>) {
  const save = vi.fn();
  const checked = vi.fn(check);
  // Never settles: only what was asked for matters here.
  const send = vi.fn(() => new Promise<never>(() => undefined));
  const session = {
    productionState: { status: "ready", projection },
    productionFilmDownload: { status: "idle" } as ProductionFilmDownloadState,
    // A projection re-read closes the preview first.
    productionMediaPreview: { status: "closed" },
  };
  const actions = createProductionSession({
    session,
    deps: {
      app: {},
      appModeController: { activeWorkflow: () => undefined },
      productionActions: { send },
      productionFilmDownloadClient: { check: checked, save },
    },
    actions: { renderCurrent: vi.fn(), currentProjection: () => undefined },
  } as unknown as ShellRuntime);
  return { session, save, send, check: checked, actions };
}

describe("film download session", () => {
  it("saves only after the host said the film can be had", async () => {
    let allow: () => void = () => undefined;
    const harness = sessionHarness(
      () => new Promise<void>((resolve) => (allow = resolve)),
    );
    const first = harness.actions.downloadProductionFilm(filmHandle);
    const second = harness.actions.downloadProductionFilm(filmHandle);
    expect(harness.session.productionFilmDownload.status).toBe("checking");
    expect(harness.save).not.toHaveBeenCalled();
    allow();
    await Promise.all([first, second]);
    expect(harness.check).toHaveBeenCalledTimes(1);
    expect(harness.save).toHaveBeenCalledExactlyOnceWith(projection, film);
    expect(harness.session.productionFilmDownload).toEqual({
      status: "started",
      outputHandle: filmHandle,
    });
  });

  it("keeps the reason and saves nothing when the host refuses", async () => {
    const harness = sessionHarness(async () => {
      throw new ProductionFilmDownloadError("not_kept", 410);
    });
    await harness.actions.downloadProductionFilm(filmHandle);
    expect(harness.save).not.toHaveBeenCalled();
    expect(harness.session.productionFilmDownload).toEqual({
      status: "error",
      outputHandle: filmHandle,
      reason: "not_kept",
    });
  });

  it("reads the project again after a stale answer, and keeps saying why", async () => {
    const harness = sessionHarness(async () => {
      throw new ProductionFilmDownloadError("stale", 409);
    });
    await harness.actions.downloadProductionFilm(filmHandle);
    expect(harness.save).not.toHaveBeenCalled();
    expect(harness.send).toHaveBeenCalledExactlyOnceWith(
      expect.any(String),
      "read_projection",
      { projection },
      expect.any(AbortSignal),
    );
    expect(harness.session.productionFilmDownload).toEqual({
      status: "error",
      outputHandle: filmHandle,
      reason: "stale",
    });
  });

  it("saves nothing once the project has moved on", async () => {
    const harness = sessionHarness(async () => {
      harness.session.productionState = {
        status: "ready",
        projection: { ...projection, workspaceRevision: 3 },
      };
    });
    await harness.actions.downloadProductionFilm(filmHandle);
    expect(harness.save).not.toHaveBeenCalled();
    expect(harness.session.productionFilmDownload.status).toBe("idle");
  });

  it("never asks about a row that is not the offered film", async () => {
    const harness = sessionHarness(async () => undefined);
    await harness.actions.downloadProductionFilm(segmentHandle);
    harness.session.productionState = {
      status: "ready",
      projection: { ...projection, allowedActions: ["read_projection"] },
    };
    await harness.actions.downloadProductionFilm(filmHandle);
    expect(harness.check).not.toHaveBeenCalled();
    expect(harness.session.productionFilmDownload.status).toBe("idle");
  });
});
