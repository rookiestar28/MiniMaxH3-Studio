/** What one splice is told about the run it materializes. */
import type { CanvasParameters } from "./canvasParameters";
import type { SpliceMedia } from "./templateGraphTopology";

export type SpliceOptions = {
  readonly sequenceTaskMode?: "i2va" | "l2va" | "fl2va";
  readonly taskMode: string;
  readonly userIntent: string;
  readonly durationSeconds: number;
  readonly media?: SpliceMedia;
  /** The values the user set on the canvas; absent where the run keeps the template's. */
  readonly canvasParameters?: CanvasParameters;
  /**
   *  D5: where this run's artifact is written, as a deterministic
   * content-free path prefix. The template ships `video/MiniMax_H3` for every
   * workflow, so two revisions of the same segment would write into the same
   * place and the second would be indistinguishable from the first. The caller
   * computes the value; this module only writes it.
   */
  readonly artifactPrefix?: string;
  /**
   *  D13: splice into a graph the user assembled rather than into a
   * template this repository materializes.
   *
   * In connect mode the repository owns exactly the splice seam — inserting the
   * context pipeline and rewiring the designated anchor's `prompt` widget to a
   * link. It touches no media input, discards no node and rewrites no artifact
   * location, because every one of those belongs to a graph it does not own and
   * cannot warrant.
   */
  readonly connect?: boolean;
  /** The anchor the user designated; mandatory when the graph has more than one. */
  readonly designatedAnchorId?: number;
  readonly canonicalLowering?: Readonly<{
    readonly baseReportFingerprint: string;
    readonly baseReportRevision: number;
    readonly overrideRevision: number;
    readonly reason: "Materialize approved Production segment prompt";
  }>;
};
