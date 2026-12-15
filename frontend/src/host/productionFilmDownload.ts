// Saving the assembled film: ask the host whether it can be had, then let the browser fetch it.
// The film is never read into the page: it can be gigabytes, and the browser shows its progress.
import type {
  ProductionOutput,
  ProductionWorkbenchProjection,
} from "../contracts/productionWorkbenchCodec";

export const FILM_DOWNLOAD_REQUEST_SCHEMA =
  "h3.context.production.film_download.request.v1";
export const FILM_DOWNLOAD_ROUTE = "/h3-context/v1/production/film-download";
export const FILM_ROUTE_PREFIX = "/h3-context/v1/production/film/";
export const FILM_FILE_NAME = "h3-film.mp4";

export type ProductionFilmDownloadDisposition =
  "not_kept" | "not_prepared" | "stale" | "busy" | "failed";

// Keyed by the film's output handle alone: a replaced assembly has another handle, and a message
// about this film must survive the re-read that a stale answer triggers.
export type ProductionFilmDownloadState =
  | Readonly<{ status: "idle" }>
  | Readonly<{ status: "checking" | "started"; outputHandle: string }>
  | Readonly<{
      status: "error";
      outputHandle: string;
      reason: ProductionFilmDownloadDisposition;
    }>;

export class ProductionFilmDownloadError extends Error {
  constructor(
    readonly disposition: ProductionFilmDownloadDisposition,
    readonly status: number,
  ) {
    super(disposition);
  }
}

const dispositionByStatus: Readonly<
  Record<number, ProductionFilmDownloadDisposition>
> = Object.freeze({
  404: "not_kept",
  409: "stale",
  410: "not_kept",
  422: "not_prepared",
  423: "busy",
});

export function productionFilmPath(
  projection: ProductionWorkbenchProjection,
  output: ProductionOutput,
): string {
  const query = new URLSearchParams({
    workspace_handle: projection.workspaceHandle,
    expected_workspace_revision: String(projection.workspaceRevision),
    expected_workspace_fingerprint: projection.workspaceFingerprint,
  });
  return `${FILM_ROUTE_PREFIX}${encodeURIComponent(output.outputHandle)}?${query.toString()}`;
}

// A native download navigation: the same pattern as the clip editor's "Download original".
function followDownloadLink(href: string): void {
  const link = document.createElement("a");
  link.href = href;
  link.download = FILM_FILE_NAME;
  link.referrerPolicy = "no-referrer";
  document.body.append(link);
  link.click();
  link.remove();
}

export function createProductionFilmDownloadClient({
  fetchApi,
  startDownload = followDownloadLink,
}: {
  fetchApi: (route: string, init: RequestInit) => Promise<Response>;
  startDownload?: (href: string) => void;
}) {
  return Object.freeze({
    async check(
      projection: ProductionWorkbenchProjection,
      output: ProductionOutput,
    ): Promise<void> {
      const response = await fetchApi(FILM_DOWNLOAD_ROUTE, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          schema: FILM_DOWNLOAD_REQUEST_SCHEMA,
          workspace_handle: projection.workspaceHandle,
          expected_workspace_revision: projection.workspaceRevision,
          expected_workspace_fingerprint: projection.workspaceFingerprint,
          output_handle: output.outputHandle,
        }),
        redirect: "error",
        cache: "no-store",
        credentials: "same-origin",
      });
      // Only the status is read; a refusal has no body and a success has none either.
      await response.body?.cancel().catch(() => undefined);
      if (response.status !== 204)
        throw new ProductionFilmDownloadError(
          dispositionByStatus[response.status] ?? "failed",
          response.status,
        );
    },
    save(
      projection: ProductionWorkbenchProjection,
      output: ProductionOutput,
    ): void {
      startDownload(productionFilmPath(projection, output));
    },
  });
}
