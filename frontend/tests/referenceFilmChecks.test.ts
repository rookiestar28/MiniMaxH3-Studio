import { segmentSeed } from "../src/host/segmentSeed";
import { describe, expect, it } from "vitest";

import members from "../../tests/fixtures/reference_still_members_v1.json";
import type { ReferenceStillRun } from "../src/contracts/productionPlanningCodec";
import {
  buildReferenceStillPrompt,
  type ReferenceStillAssets,
} from "../src/host/referenceStillGraph";
import {
  censusVerdict,
  childSeedProblems,
  classifyQueued,
  compiledSummary,
  compiledSummaryProblem,
  SUMMARY_TASK_OPENING,
  FILM_FIXTURE_SCHEMA,
  filmPlan,
  graphCounts,
  ownedCounts,
  OWNED_LINK_CEILING,
  OWNED_NODE_CEILING,
  REFERENCE_NODE,
  referenceChildProblems,
  referenceExecutionProblems,
  shotChangeMilliseconds,
  summarizeReferenceChild,
  SUMMARY_RELATIONSHIP_SENTENCE,
} from "./e2e/host/referenceFilmChecks";
import {
  FINISH,
  GUIDE,
  PIN_FRAMES,
  TAIL,
  type QueuedNode,
} from "./e2e/host/continuousSequenceChecks";

const run: ReferenceStillRun = members.still_run;
const assets: ReferenceStillAssets = {
  unet: "minimax_h3_fl2va.safetensors",
  textEncoder: "qwen3vl_minimax_h3.safetensors",
  videoVae: "minimax_h3_video_vae.safetensors",
  lora: "minimax_h3_fl2v_turbo.safetensors",
};

const fixture = (over: Record<string, unknown> = {}) => ({
  schema: FILM_FIXTURE_SCHEMA,
  film: "motionb-60",
  kind: "text",
  targetSeconds: 60,
  policy: "fixed_10",
  durations: [10, 10, 10, 10, 10, 10],
  boundaries: Array(5).fill("continuation_v1"),
  textRun: "one shot, the first row; every segment carries the same text",
  shots: [
    {
      text: "A.",
      startMilliseconds: 0,
      endMilliseconds: 60_000,
      hardBoundary: false,
    },
  ],
  ...over,
});

describe("the film fixture", () => {
  it("accepts a one-shot film, a six-shot film and a two-shot film", () => {
    expect(filmPlan(fixture())?.durations).toHaveLength(6);
    const six = fixture({
      boundaries: Array(5).fill("cut"),
      shots: Array.from({ length: 6 }, (_, index) => ({
        text: `Row ${index + 1}.`,
        startMilliseconds: index * 10_000,
        endMilliseconds: (index + 1) * 10_000,
        hardBoundary: false,
      })),
    });
    expect(shotChangeMilliseconds(filmPlan(six)!)).toEqual([
      10_000, 20_000, 30_000, 40_000, 50_000,
    ]);
    const two = fixture({
      shots: [
        {
          text: "A.",
          startMilliseconds: 0,
          endMilliseconds: 30_000,
          hardBoundary: false,
        },
        {
          text: "B.",
          startMilliseconds: 30_000,
          endMilliseconds: 60_000,
          hardBoundary: false,
        },
      ],
      boundaries: [
        "continuation_v1",
        "continuation_v1",
        "cut",
        "continuation_v1",
        "continuation_v1",
      ],
    });
    expect(shotChangeMilliseconds(filmPlan(two)!)).toEqual([30_000]);
  });

  it("refuses every shape the journey could not run", () => {
    const refused: Array<Record<string, unknown>> = [
      { schema: "other" },
      { film: "Bad Key" },
      { kind: "voice" },
      { durations: [10, 10, 10, 10, 10, 11] },
      { durations: [60] },
      { boundaries: ["cut"] },
      { boundaries: Array(5).fill("join") },
      { policy: 10 },
      { textRun: null },
      { shots: [] },
      {
        shots: [
          {
            text: "A.",
            startMilliseconds: 1,
            endMilliseconds: 60_000,
            hardBoundary: false,
          },
        ],
      },
      {
        shots: [
          {
            text: "A.",
            startMilliseconds: 0,
            endMilliseconds: 59_000,
            hardBoundary: false,
          },
        ],
      },
      {
        shots: [
          {
            text: "",
            startMilliseconds: 0,
            endMilliseconds: 60_000,
            hardBoundary: false,
          },
        ],
      },
    ];
    for (const over of refused) expect(filmPlan(fixture(over))).toBeNull();
    expect(filmPlan(null)).toBeNull();
    expect(filmPlan("film")).toBeNull();
  });

  it("allows a two-segment film (the 20 s films)", () => {
    const twenty = filmPlan(
      fixture({
        targetSeconds: 20,
        durations: [10, 10],
        boundaries: ["cut"],
        shots: [
          {
            text: "A.",
            startMilliseconds: 0,
            endMilliseconds: 10_000,
            hardBoundary: false,
          },
          {
            text: "B.",
            startMilliseconds: 10_000,
            endMilliseconds: 20_000,
            hardBoundary: false,
          },
        ],
      }),
    );
    expect(twenty?.boundaries).toEqual(["cut"]);
  });
});

describe("the queued still", () => {
  it("is told from a child and counted as the plan's estimate (13 nodes and 14 links, or 12 and 13)", () => {
    const fast = buildReferenceStillPrompt(run, assets) as Record<
      string,
      QueuedNode
    >;
    expect(classifyQueued(fast)).toBe("still");
    expect(graphCounts(fast)).toEqual({ nodes: 13, links: 14 });
    const standard = buildReferenceStillPrompt(
      { ...run, fast_generation: false, steps: 30 },
      { ...assets, lora: null },
    ) as Record<string, QueuedNode>;
    expect(classifyQueued(standard)).toBe("still");
    expect(graphCounts(standard)).toEqual({ nodes: 12, links: 13 });
  });

  it("is not read as a still when it has no save node, or a video output", () => {
    expect(classifyQueued({})).toBe("other");
    expect(
      classifyQueued({
        save: { class_type: "SaveImage", inputs: {} },
        video: { class_type: "SaveVideo", inputs: {} },
      }),
    ).toBe("other");
  });
});

const node = (
  class_type: string,
  inputs: Record<string, unknown> = {},
): QueuedNode => ({
  class_type,
  inputs,
});

/** A child as the splice makes it: the reference node, the card loader, and the join nodes asked. */
function child(options: {
  joined: boolean;
  capture: boolean;
  card?: string;
  video?: boolean;
  seed?: number;
}) {
  const prompt: Record<string, QueuedNode> = {
    ref: node(REFERENCE_NODE, {
      "ref_images.ref_image_0": ["card", 0],
      ...(options.video ? { "ref_videos.ref_video_0": ["clip", 0] } : {}),
    }),
    card: node("LoadImage", { image: options.card ?? "card.png" }),
    ...(options.video ? { clip: node("LoadVideo", { file: "clip.mp4" }) } : {}),
    noise: node("RandomNoise", { noise_seed: options.seed ?? 1 }),
    sched: node("BasicScheduler", { steps: 8 }),
    lora: node("LoraLoaderModelOnly", { lora_name: "x" }),
  };
  if (options.joined) {
    prompt.tail = node(TAIL, { handle: "h" });
    prompt.guide = node(GUIDE, { frame_idx: 0 });
  }
  if (options.joined || options.capture)
    prompt.finish = node(FINISH, { handle: "h" });
  return summarizeReferenceChild(prompt);
}

describe("the seeds of the queued children (A14c)", () => {
  const BASE = 261662374822964;
  const film = (seeds: readonly number[]) =>
    seeds.map((seed) => child({ joined: false, capture: false, seed }));

  it("pass when child k holds the seed of its own position, whether the film is joined or cut at every boundary", () => {
    const seeds = [0, 1, 2, 3, 4, 5].map((index) => segmentSeed(BASE, index));
    expect(seeds[0]).toBe(BASE);
    expect(new Set(seeds).size).toBe(6);
    expect(childSeedProblems(film(seeds))).toEqual([]);
    // One child alone (a film of one segment) keeps whatever the template holds.
    expect(childSeedProblems(film([BASE]))).toEqual([]);
  });

  it("refuse the film every child of which queued the same seed (the defect of the first A1)", () => {
    expect(childSeedProblems(film([BASE, BASE, BASE]))).toEqual([
      "child 2: the seed is not its own position's",
      "child 2: a seed shared",
      "child 3: the seed is not its own position's",
      "child 3: a seed shared",
    ]);
  });

  it("refuse a seed that is distinct but not the position's, a swapped pair, and a child without exactly one seed", () => {
    const [a, b, c] = [0, 1, 2].map((index) => segmentSeed(BASE, index));
    expect(childSeedProblems(film([a!, c!, b!]))).toHaveLength(2);
    expect(childSeedProblems(film([a!, 12345]))).toEqual([
      "child 2: the seed is not its own position's",
    ]);
    const none = summarizeReferenceChild({
      ref: node(REFERENCE_NODE, {}),
    });
    expect(childSeedProblems([none])).toEqual(["child 1: 0 noise seeds"]);
  });

  it("never quotes a seed in a reason", () => {
    const reasons = childSeedProblems(film([BASE, 42])).join(" ");
    expect(reasons).not.toContain("42");
    expect(reasons).not.toContain(String(BASE));
  });
});

describe("the queued children", () => {
  const joinedFilm = ["cut", "continuation_v1", "continuation_v1"] as const;
  const children = [
    child({ joined: false, capture: true }),
    child({ joined: true, capture: true }),
    child({ joined: true, capture: false }),
  ];

  it("pass for a joined film whose children name one card", () => {
    expect(referenceChildProblems(children, joinedFilm.slice(1))).toEqual([]);
  });

  it("pass for a film that carries the user's one image and one video, and refuse one without the video", () => {
    const theirs = [
      child({ joined: false, capture: true, video: true }),
      child({ joined: true, capture: true, video: true }),
      child({ joined: true, capture: false, video: true }),
    ];
    expect(
      referenceChildProblems(
        theirs,
        joinedFilm.slice(1),
        "user_image_and_video",
      ),
    ).toEqual([]);
    expect(
      referenceChildProblems(
        children,
        joinedFilm.slice(1),
        "user_image_and_video",
      ),
    ).toEqual([
      "child 1: the user's reference video is not its one video",
      "child 2: the user's reference video is not its one video",
      "child 3: the user's reference video is not its one video",
    ]);
    // A user film's video is refused when the same children are read as a card film.
    expect(referenceChildProblems(theirs, joinedFilm.slice(1))).toContain(
      "child 1: a reference video",
    );
  });

  it("pass for an all-cuts film with no splice node", () => {
    const cuts = [0, 1, 2].map(() => child({ joined: false, capture: false }));
    expect(referenceChildProblems(cuts, ["cut", "cut"])).toEqual([]);
  });

  it("refuse a second card, a reference video, a missing pin and a missing card", () => {
    const other = [
      children[0]!,
      child({ joined: true, capture: true, card: "other.png" }),
      children[2]!,
    ];
    expect(referenceChildProblems(other, joinedFilm.slice(1))).toContain(
      "card names: 2 distinct",
    );
    const video = [
      children[0]!,
      child({ joined: true, capture: true, video: true }),
      children[2]!,
    ];
    expect(referenceChildProblems(video, joinedFilm.slice(1))).toContain(
      "child 2: a reference video",
    );
    const unpinned = [
      children[0]!,
      child({ joined: false, capture: true }),
      children[2]!,
    ];
    const problems = referenceChildProblems(unpinned, joinedFilm.slice(1));
    expect(problems).toContain("child 2: tails 0");
    expect(problems).toContain("child 2: guides 0");
    const bare = summarizeReferenceChild({ ref: node(REFERENCE_NODE, {}) });
    expect(referenceChildProblems([bare, bare], ["cut"])).toContain(
      "child 1: the card is not its one image",
    );
  });

  it("record the card by digest only", () => {
    expect(JSON.stringify(children[0])).not.toContain("card.png");
    expect(children[0]!.cardNameSha256).toHaveLength(1);
    expect(children[0]!.cardNameSha256[0]).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("the managed executions", () => {
  const boundaries = ["continuation_v1", "cut"] as const;
  const executions = new Map<number, Record<string, unknown>>([
    [1, { join_policy: "cut" }],
    [
      2,
      {
        join_policy: "continuation_v1",
        pin_frames: PIN_FRAMES,
        head_trim_frames: PIN_FRAMES,
      },
    ],
    [3, { join_policy: "cut" }],
  ]);

  it("pass when each child ran the join its plan names", () => {
    expect(referenceExecutionProblems(executions, boundaries)).toEqual([]);
  });

  it("name a degrade, a wrong join, a short pin and a missing child", () => {
    const bad = new Map(executions);
    bad.set(2, {
      join_policy: "continuation_v1",
      pin_frames: 1,
      head_trim_frames: PIN_FRAMES,
    });
    bad.set(3, { join_policy: "cut", degraded_join_reason: "x" });
    bad.delete(1);
    expect(referenceExecutionProblems(bad, boundaries)).toEqual([
      "child 1: no execution",
      "child 2: pin or trim is not 39",
      "child 3: degraded",
    ]);
    const wrong = new Map(executions);
    wrong.set(3, {
      join_policy: "continuation_v1",
      pin_frames: PIN_FRAMES,
      head_trim_frames: PIN_FRAMES,
    });
    expect(referenceExecutionProblems(wrong, boundaries)).toEqual([
      "child 3: ran continuation_v1",
    ]);
  });
});

describe("the owned-set census", () => {
  it("counts the owned IDs of an observation and refuses a shapeless one", () => {
    expect(
      ownedCounts({ owned_node_ids: ["1", "2"], owned_link_ids: [] }),
    ).toEqual({ nodes: 2, links: 0 });
    expect(ownedCounts(null)).toBeNull();
    expect(ownedCounts({ owned_node_ids: "1", owned_link_ids: [] })).toBeNull();
    expect(ownedCounts({})).toBeNull();
  });

  it("records the maxima and holds the inclusive ceilings", () => {
    expect(OWNED_NODE_CEILING).toBe(32);
    expect(OWNED_LINK_CEILING).toBe(40);
    expect(
      censusVerdict([
        { nodes: 13, links: 26 },
        { nodes: 32, links: 40 },
      ]),
    ).toEqual({ cases: 2, maxNodes: 32, maxLinks: 40, withinCeilings: true });
    expect(censusVerdict([{ nodes: 33, links: 1 }]).withinCeilings).toBe(false);
    expect(censusVerdict([{ nodes: 1, links: 41 }]).withinCeilings).toBe(false);
    // No observation is not a pass.
    expect(censusVerdict([]).withinCeilings).toBe(false);
  });
});

describe("the content check", () => {
  it("hashes authored text and names, redacts paths, keeps numbers and fingerprints", async () => {
    const { contentChecked } = await import("./e2e/host/referenceFilmChecks");
    const counts = { paths: 0 };
    const out = contentChecked(
      {
        prompt: "secret words",
        shot_text: "more words",
        segment_ids: ["a", "b"],
        fingerprint: "sha256:" + "a".repeat(64),
        frames: 240,
        where: "C:\\media\\a.mp4",
        nested: [{ label: "x", count: 2 }],
      },
      counts,
    ) as Record<string, unknown>;
    expect(JSON.stringify(out)).not.toContain("secret words");
    expect(JSON.stringify(out)).not.toContain("a.mp4");
    expect(out.frames).toBe(240);
    expect(out.fingerprint).toBe("sha256:" + "a".repeat(64));
    expect((out.segment_ids as string[])[0]).toMatch(/^sha256:/);
    expect(out.where).toBe("[path redacted]");
    expect(counts.paths).toBe(1);
  });
});

describe("the compiled summary of a queued child", () => {
  const SHOT =
    "Live-action, cinematic, a side tracking shot frames the red convertible on a coastal road.";
  const compiled = (summary: string, shot: string = SHOT) => ({
    override: node("comfyui_h3_context.H3Context.AuditOverride", {
      prompt_text: [
        "subject_definitions: <Picture 1> is a supplied visual reference.",
        "",
        `summary: ${summary}`,
        "",
        "retention_analysis: No explicit retention relations were declared.",
        "",
        `detailed_description: [Shot 1] ${shot}`,
        "",
        "overall_soundscape: Not specified.",
      ].join("\n"),
    }),
  });

  it("reads the summary field only, to its blank line", () => {
    expect(compiledSummary(compiled("N/A"))).toBe("N/A");
    expect(
      compiledSummary(compiled(`${SUMMARY_RELATIONSHIP_SENTENCE} ${SHOT}`)),
    ).toBe(`${SUMMARY_RELATIONSHIP_SENTENCE} ${SHOT}`);
    expect(compiledSummary({ ref: node(REFERENCE_NODE, {}) })).toBeNull();
  });

  it("accepts N/A, an empty summary, and the film's own text after the product's sentence", () => {
    const texts = [SHOT];
    expect(compiledSummaryProblem(compiled("N/A"), texts)).toBeNull();
    expect(compiledSummaryProblem(compiled(""), texts)).toBeNull();
    expect(
      compiledSummaryProblem(compiled(SUMMARY_RELATIONSHIP_SENTENCE), texts),
    ).toBeNull();
    // A plain reference declares its task: the opening is the product's, the rest is the film's.
    expect(
      compiledSummaryProblem(compiled(SUMMARY_TASK_OPENING), texts),
    ).toBeNull();
    expect(
      compiledSummaryProblem(
        compiled(`${SUMMARY_TASK_OPENING} ${SHOT}`),
        texts,
      ),
    ).toBeNull();
    expect(
      compiledSummaryProblem(
        compiled(`${SUMMARY_RELATIONSHIP_SENTENCE} ${SHOT}`),
        texts,
      ),
    ).toBeNull();
    // A fixture line wrapped over two lines still matches.
    expect(
      compiledSummaryProblem(compiled(SHOT), [
        SHOT.replace(", a side", ",\n  a side"),
      ]),
    ).toBeNull();
  });

  it("refuses the stock sentence that coloured the A11 user-reference film, and any text the fixture lacks", () => {
    const stock =
      "A synthetic colored geometric sculpture rotates slowly against a plain background.";
    const problem = compiledSummaryProblem(
      compiled(`${SUMMARY_RELATIONSHIP_SENTENCE} ${stock}`),
      [SHOT],
    );
    expect(problem).toBe(
      "the compiled summary carries text outside the film's fixture",
    );
    // The reason is content-free.
    expect(problem).not.toContain("sculpture");
    // The task opening excuses itself only, never the text after it.
    expect(
      compiledSummaryProblem(compiled(`${SUMMARY_TASK_OPENING} ${stock}`), [
        SHOT,
      ]),
    ).toBe("the compiled summary carries text outside the film's fixture");
    expect(
      compiledSummaryProblem(compiled(`${SHOT} And a lighthouse.`), [SHOT]),
    ).not.toBeNull();
    // Text on a second line of the same field is part of it.
    expect(
      compiledSummaryProblem(compiled(`${SHOT}\n${stock}`), [SHOT]),
    ).not.toBeNull();
  });

  it("refuses a child whose compiled prompt cannot be read", () => {
    expect(
      compiledSummaryProblem({ ref: node(REFERENCE_NODE, {}) }, [SHOT]),
    ).toBe("no compiled summary");
  });
});
