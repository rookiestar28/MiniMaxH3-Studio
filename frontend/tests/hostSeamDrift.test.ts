import {
  currentHostSeamTransitions,
  verifyCurrentHostSeamBaseline,
} from "./support/hostSeamCompatibility";
import rawFrameSourcesTransition from "../../governance/contracts/host_seam_census_transition_frame_sources_v1.json" with { type: "json" };
import rawFilmDownloadTransition from "../../governance/contracts/host_seam_census_transition_film_download_v1.json" with { type: "json" };
import rawClipTransitionTransition from "../../governance/contracts/host_seam_census_transition_clip_transition_v1.json" with { type: "json" };
import rawTabSwitchTransition from "../../governance/contracts/host_seam_census_transition_tab_switch_v1.json" with { type: "json" };
import rawReferenceCropTransition from "../../governance/contracts/host_seam_census_transition_reference_crop_v1.json" with { type: "json" };
import rawPerceptionHostTransition from "../../governance/contracts/host_seam_census_transition_perception_host_v1.json" with { type: "json" };
import rawModalKeyboardTransition from "../../governance/contracts/host_seam_census_transition_modal_keyboard_v1.json" with { type: "json" };
import rawWorkspaceStateTransition from "../../governance/contracts/host_seam_census_transition_workspace_state_v1.json" with { type: "json" };
import rawRetainedMediaTransition from "../../governance/contracts/host_seam_census_transition_retained_media_v1.json" with { type: "json" };
import rawProjectPersistenceTransition from "../../governance/contracts/host_seam_census_transition_project_persistence_v1.json" with { type: "json" };
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { resolve } from "node:path";

import { describe, expect, it } from "vitest";

import rawCensus from "../../comfyui_h3_context/contracts/host_seam_census_v1.json" with { type: "json" };
import rawBaseline from "../../governance/contracts/host_seam_drift_baseline_v1.json" with { type: "json" };
import rawFixture from "../../comfyui_h3_context/contracts/host_seam_shape_fixture_v1.json" with { type: "json" };
import rawTransition from "../../governance/contracts/host_seam_census_transition_v1.json" with { type: "json" };
import rawT02Transition from "../../governance/contracts/host_seam_census_transition_t02_v1.json" with { type: "json" };
import rawT03Transition from "../../governance/contracts/host_seam_census_transition_t03_v1.json" with { type: "json" };
import rawT04Transition from "../../governance/contracts/host_seam_census_transition_t04_v1.json" with { type: "json" };
import rawT05Transition from "../../governance/contracts/host_seam_census_transition_t05_v1.json" with { type: "json" };
import rawT06Transition from "../../governance/contracts/host_seam_census_transition_t06_v1.json" with { type: "json" };
import rawT07Transition from "../../governance/contracts/host_seam_census_transition_t07_v1.json" with { type: "json" };
import rawT08Transition from "../../governance/contracts/host_seam_census_transition_t08_v1.json" with { type: "json" };
import rawT09Transition from "../../governance/contracts/host_seam_census_transition_t09_v1.json" with { type: "json" };
import rawT10Transition from "../../governance/contracts/host_seam_census_transition_t10_v1.json" with { type: "json" };
import rawT11Transition from "../../governance/contracts/host_seam_census_transition_t11_v1.json" with { type: "json" };
import rawManagedQualificationTransition from "../../governance/contracts/host_seam_census_transition_managed_qualification_v1.json" with { type: "json" };
import rawT13Transition from "../../governance/contracts/host_seam_census_transition_t13_v1.json" with { type: "json" };
import rawT14Transition from "../../governance/contracts/host_seam_census_transition_t14_v1.json" with { type: "json" };
import rawT15Transition from "../../governance/contracts/host_seam_census_transition_t15_v1.json" with { type: "json" };
import rawT14ReleaseTransition from "../../governance/contracts/host_seam_census_transition_t14_release_v1.json" with { type: "json" };
import rawT17Transition from "../../governance/contracts/host_seam_census_transition_t17_v1.json" with { type: "json" };
import { resolveDriftPlaywrightOutput } from "../playwright.host-seam-drift.config";
import {
  assertTransportFailurePolicyClean,
  bindExactCandidateIdentity,
  classifyHostSeamDrift,
  hostProbeAvailability,
  parseHostSeamBaseline,
  summarizeHostProbeAudits,
  unavailableHostSeamProbe,
  validateHostSeamDriftEvidence,
  verifyHostSeamBaseline,
  type HostSeamBaselineWire,
  type HostSeamProbeRow,
} from "./support/hostSeamDrift";
import type { HostSeamObservationWire } from "./support/hostSeamObservation";
import {
  requiredEvidencePath,
  writeContentFreeEvidence,
} from "./support/hostSeamCapturePolicy";

const repositoryRoot = resolve(import.meta.dirname, "../..");
const censusBytes = readFileSync(
  resolve(
    repositoryRoot,
    "comfyui_h3_context/contracts/host_seam_census_v1.json",
  ),
);
const fixtureBytes = readFileSync(
  resolve(
    repositoryRoot,
    "comfyui_h3_context/contracts/host_seam_shape_fixture_v1.json",
  ),
);
const baseline: HostSeamBaselineWire = parseHostSeamBaseline(rawBaseline);
const acceptedTransitionChain = [
  rawTransition,
  rawT02Transition,
  rawT03Transition,
  rawT04Transition,
  rawT05Transition,
  rawT06Transition,
  rawT07Transition,
  rawT08Transition,
  rawT09Transition,
  rawT10Transition,
  rawT11Transition,
  rawManagedQualificationTransition,
  rawT13Transition,
  rawT14Transition,
  rawT15Transition,
] as const;
const currentTransitionChain = [
  ...acceptedTransitionChain,
  rawT14ReleaseTransition,
  rawT17Transition,
  rawModalKeyboardTransition,
  rawWorkspaceStateTransition,
  rawRetainedMediaTransition,
  rawProjectPersistenceTransition,
  rawPerceptionHostTransition,
  rawReferenceCropTransition,
  rawFrameSourcesTransition,
  rawFilmDownloadTransition,
  rawClipTransitionTransition,
  rawTabSwitchTransition,
] as const;

function replacingCurrentTransition(reference: unknown, value: unknown) {
  return currentTransitionChain.map((row) => (row === reference ? value : row));
}

function observedRows(): HostSeamProbeRow[] {
  return rawFixture.observations.map((observation) => ({
    seam_id: observation.seam_id,
    availability: "OBSERVED" as const,
    observation: observation as HostSeamObservationWire,
  }));
}

type MutableTransition = {
  schema: string;
  item: string;
  source: Record<string, string[]>;
  artifacts: Record<string, string[]>;
  changes: Record<string, unknown>[];
};

describe("complete current compatibility chain", () => {
  it("executes the supported-host preflight with the complete current chain offline", () => {
    expect(currentHostSeamTransitions).toEqual(currentTransitionChain);
    expect(verifyCurrentHostSeamBaseline(censusBytes, fixtureBytes)).toEqual({
      result: "PASS",
      reason: "COMPATIBILITY_TRANSITION_MATCH",
    });
  });

  it("rejects unauthorized additions and removals independently", () => {
    for (const key of ["added_source_paths", "removed_source_paths"] as const) {
      const bad = structuredClone(rawFrameSourcesTransition);
      bad.changes[0]![key] = [
        ...bad.changes[0]![key],
        "frontend/src/host/unapproved.ts",
      ].sort();
      expect(
        verifyHostSeamBaseline(
          rawBaseline,
          censusBytes,
          fixtureBytes,
          replacingCurrentTransition(rawFrameSourcesTransition, bad),
        ),
      ).toEqual({
        result: "DRIFTED",
        reason: "REPOSITORY_BREAKAGE",
      });
    }
  });

  const malformedPathChanges: {
    name: string;
    mutate: (value: MutableTransition) => void;
  }[] = [
    {
      name: "both arrays empty",
      mutate: (v) => {
        v.changes[0]!.added_source_paths = [];
        v.changes[0]!.removed_source_paths = [];
      },
    },
    {
      name: "overlapping arrays",
      mutate: (v) => {
        v.changes[0]!.removed_source_paths = v.changes[0]!.added_source_paths;
      },
    },
    ...(["added_source_paths", "removed_source_paths"] as const).flatMap(
      (key) => [
        {
          name: key + " duplicate",
          mutate: (v: MutableTransition) => {
            v.changes[0]![key] = ["frontend/src/a.ts", "frontend/src/a.ts"];
          },
        },
        {
          name: key + " unsorted",
          mutate: (v: MutableTransition) => {
            v.changes[0]![key] = ["frontend/src/z.ts", "frontend/src/a.ts"];
          },
        },
        {
          name: key + " invalid path",
          mutate: (v: MutableTransition) => {
            v.changes[0]![key] = ["../outside.ts"];
          },
        },
        {
          name: key + " missing",
          mutate: (v: MutableTransition) => {
            delete v.changes[0]![key];
          },
        },
        {
          name: key + " unbounded",
          mutate: (v: MutableTransition) => {
            v.changes[0]![key] = Array.from(
              { length: 65 },
              (_, i) => `frontend/src/path${String(i).padStart(2, "0")}.ts`,
            );
          },
        },
        {
          name: key + " wrong type",
          mutate: (v: MutableTransition) => {
            v.changes[0]![key] = "frontend/src/a.ts";
          },
        },
      ],
    ),
    {
      name: "owner field",
      mutate: (v) => {
        v.changes[0]!.to_owner = "frontend/src/host/appMode.ts";
      },
    },
    {
      name: "repeated seam",
      mutate: (v) => {
        v.changes[1] = v.changes[0]!;
      },
    },
    {
      name: "reordered seams",
      mutate: (v) => {
        v.changes.reverse();
      },
    },
  ];
  it.each(malformedPathChanges)(
    "rejects frame source reconciliation: $name",
    ({ mutate }) => {
      const value = structuredClone(
        rawFrameSourcesTransition,
      ) as unknown as MutableTransition;
      mutate(value);
      expect(() =>
        verifyHostSeamBaseline(
          rawBaseline,
          censusBytes,
          fixtureBytes,
          replacingCurrentTransition(rawFrameSourcesTransition, value),
        ),
      ).toThrow();
    },
  );

  it("rejects an extra transition beyond the complete current chain", () => {
    expect(
      verifyHostSeamBaseline(rawBaseline, censusBytes, fixtureBytes, [
        ...currentTransitionChain,
        rawFrameSourcesTransition,
        rawFilmDownloadTransition,
        rawClipTransitionTransition,
        rawTabSwitchTransition,
      ]),
    ).toEqual({
      result: "DRIFTED",
      reason: "REPOSITORY_BREAKAGE",
    });
  });

  it.each(currentTransitionChain.map((row, index) => ({ row, index })))(
    "rejects corruption/omission/reorder of transition $index ($row.item)",
    ({ row, index }) => {
      const transition = row as unknown as MutableTransition;
      const replace = (value: unknown) =>
        currentTransitionChain.map((entry, position) =>
          position === index ? value : entry,
        );
      // IMPORTANT: every corruption keeps all other current transitions. A shortened chain
      // would fail on length before exercising the historical field or new artifact pin.
      expect(
        verifyHostSeamBaseline(
          rawBaseline,
          censusBytes,
          fixtureBytes,
          currentTransitionChain,
        ),
      ).toEqual({ result: "PASS", reason: "COMPATIBILITY_TRANSITION_MATCH" });
      const wrongParts = (value: string[]) => ["00000000", ...value.slice(1)];
      const bad = [
        ...Object.keys(transition.source).map((key) => ({
          ...transition,
          source: {
            ...transition.source,
            [key]: wrongParts(transition.source[key]!),
          },
        })),
        ...Object.keys(transition.artifacts).map((key) => ({
          ...transition,
          artifacts: {
            ...transition.artifacts,
            [key]: wrongParts(transition.artifacts[key]!),
          },
        })),
        {
          ...transition,
          changes: transition.changes.map((change, position) => {
            if (position !== 0) return change;
            const key =
              "added_source_paths" in change
                ? "added_source_paths"
                : "removed_source_paths";
            return {
              ...change,
              [key]: [
                ...(change[key] as string[]),
                "frontend/src/host/unapproved.ts",
              ].sort(),
            };
          }),
        },
      ];
      for (const value of bad)
        expect(
          verifyHostSeamBaseline(
            rawBaseline,
            censusBytes,
            fixtureBytes,
            replace(value),
          ),
        ).toEqual({ result: "DRIFTED", reason: "REPOSITORY_BREAKAGE" });
      expect(
        verifyHostSeamBaseline(
          rawBaseline,
          censusBytes,
          fixtureBytes,
          currentTransitionChain.filter((_, position) => position !== index),
        ),
      ).toEqual({ result: "DRIFTED", reason: "REPOSITORY_BREAKAGE" });
      const reordered: unknown[] = [...currentTransitionChain];
      const other = index === 0 ? 1 : index - 1;
      [reordered[index], reordered[other]] = [
        reordered[other],
        reordered[index],
      ];
      expect(
        verifyHostSeamBaseline(
          rawBaseline,
          censusBytes,
          fixtureBytes,
          reordered,
        ),
      ).toEqual({ result: "DRIFTED", reason: "REPOSITORY_BREAKAGE" });
      expect(() =>
        verifyHostSeamBaseline(
          rawBaseline,
          censusBytes,
          fixtureBytes,
          replace({ ...transition, unexpected: true }),
        ),
      ).toThrow("closed shape");
      expect(() =>
        verifyHostSeamBaseline(
          rawBaseline,
          censusBytes,
          fixtureBytes,
          replace({ ...transition, item: "UNAPPROVED" }),
        ),
      ).toThrow("unsupported identity");
    },
  );
});

describe("host seam drift classification", () => {
  it("keeps the manual probe outside ordinary Playwright output", () => {
    expect(resolveDriftPlaywrightOutput({})).toBe(
      "test-results/host-seam-drift",
    );
    expect(
      resolveDriftPlaywrightOutput({
        H3_CONTEXT_DRIFT_PLAYWRIGHT_OUTPUT: "B:/bounded/host-seam-drift",
      }),
    ).toBe("B:/bounded/host-seam-drift");
  });

  it("returns explicit NOT_RUN when no host was supplied", () => {
    expect(hostProbeAvailability(undefined)).toEqual({
      result: "NOT_RUN",
      reason: "HOST_NOT_SUPPLIED",
    });
    expect(hostProbeAvailability("http://127.0.0.1:8188/")).toEqual({
      result: "READY",
      reason: "HOST_SUPPLIED",
    });
  });

  it("binds the accepted fixture and fails closed before transport on drift", () => {
    expect(
      verifyHostSeamBaseline(
        rawBaseline,
        censusBytes,
        fixtureBytes,
        currentTransitionChain,
      ),
    ).toEqual({
      result: "PASS",
      reason: "COMPATIBILITY_TRANSITION_MATCH",
    });
    expect(
      verifyHostSeamBaseline(rawBaseline, censusBytes, fixtureBytes),
    ).toEqual({
      result: "DRIFTED",
      reason: "REPOSITORY_BREAKAGE",
    });
    const corrupted = Buffer.from(fixtureBytes);
    corrupted[corrupted.length - 2] = 0x20;
    expect(
      verifyHostSeamBaseline(
        rawBaseline,
        censusBytes,
        corrupted,
        currentTransitionChain,
      ),
    ).toEqual({
      result: "DRIFTED",
      reason: "REPOSITORY_BREAKAGE",
    });
    expect(
      verifyHostSeamBaseline(
        rawBaseline,
        Buffer.concat([censusBytes, Buffer.from(" ")]),
        fixtureBytes,
        currentTransitionChain,
      ),
    ).toEqual({
      result: "DRIFTED",
      reason: "REPOSITORY_BREAKAGE",
    });
    expect(() =>
      verifyHostSeamBaseline(
        { ...rawBaseline, unexpected: true },
        censusBytes,
        fixtureBytes,
        currentTransitionChain,
      ),
    ).toThrow("closed shape");
    expect(() =>
      verifyHostSeamBaseline(rawBaseline, censusBytes, fixtureBytes, [
        { ...rawTransition, unexpected: true },
        rawT02Transition,
        rawT03Transition,
        rawT04Transition,
        rawT05Transition,
        rawT06Transition,
        rawT07Transition,
        rawT08Transition,
        rawT09Transition,
        rawT10Transition,
        rawT11Transition,
        rawManagedQualificationTransition,
        rawT13Transition,
        rawT14Transition,
        rawT15Transition,
        rawT14ReleaseTransition,
        rawT17Transition,
        rawModalKeyboardTransition,
        rawWorkspaceStateTransition,
        rawRetainedMediaTransition,
        rawProjectPersistenceTransition,
        rawPerceptionHostTransition,
        rawReferenceCropTransition,
        rawFrameSourcesTransition,
        rawFilmDownloadTransition,
        rawClipTransitionTransition,
        rawTabSwitchTransition,
      ]),
    ).toThrow("closed shape");
    const wrongSource = {
      ...rawBaseline,
      source: {
        ...rawBaseline.source,
        commit_parts: ["00000000", ...rawBaseline.source.commit_parts.slice(1)],
      },
    };
    expect(
      verifyHostSeamBaseline(
        wrongSource,
        censusBytes,
        fixtureBytes,
        currentTransitionChain,
      ),
    ).toEqual({
      result: "DRIFTED",
      reason: "REPOSITORY_BREAKAGE",
    });
    const wrongTransitionSource = {
      ...rawTransition,
      source: {
        ...rawTransition.source,
        commit_parts: [
          "00000000",
          ...rawTransition.source.commit_parts.slice(1),
        ],
      },
    };
    expect(
      verifyHostSeamBaseline(
        rawBaseline,
        censusBytes,
        fixtureBytes,
        replacingCurrentTransition(rawTransition, wrongTransitionSource),
      ),
    ).toEqual({
      result: "DRIFTED",
      reason: "REPOSITORY_BREAKAGE",
    });
    const wrongTransitionContract = {
      ...rawTransition,
      artifacts: {
        ...rawTransition.artifacts,
        seam_contract_sha256_parts: [
          "00000000",
          ...rawTransition.artifacts.seam_contract_sha256_parts.slice(1),
        ],
      },
    };
    const wrongTransitionChanges = {
      ...rawTransition,
      changes: rawTransition.changes.map((change, index) =>
        index === 0
          ? {
              ...change,
              added_source_paths: [
                "comfyui_h3_context/adapters/comfyui_production_workspace.py",
              ],
            }
          : change,
      ),
    };
    for (const invalidTransition of [
      wrongTransitionContract,
      wrongTransitionChanges,
    ])
      expect(
        verifyHostSeamBaseline(
          rawBaseline,
          censusBytes,
          fixtureBytes,
          replacingCurrentTransition(rawTransition, invalidTransition),
        ),
      ).toEqual({
        result: "DRIFTED",
        reason: "REPOSITORY_BREAKAGE",
      });

    const wrongT02Source = {
      ...rawT02Transition,
      source: {
        ...rawT02Transition.source,
        tree_parts: [
          "00000000",
          ...rawT02Transition.source.tree_parts.slice(1),
        ],
      },
    };
    const wrongT02Target = {
      ...rawT02Transition,
      artifacts: {
        ...rawT02Transition.artifacts,
        to_census_sha256_parts: [
          "00000000",
          ...rawT02Transition.artifacts.to_census_sha256_parts.slice(1),
        ],
      },
    };
    const wrongT02Changes = {
      ...rawT02Transition,
      changes: rawT02Transition.changes.map((change, index) =>
        index === 0
          ? {
              ...change,
              added_source_paths: [
                "comfyui_h3_context/adapters/comfyui_media_preview.py",
              ],
            }
          : change,
      ),
    };
    const wrongT04Changes = {
      ...rawT04Transition,
      changes: rawT04Transition.changes.map((change, index) =>
        index === 0
          ? {
              ...change,
              to_owner: "frontend/src/entry.tsx",
            }
          : change,
      ),
    };
    const wrongT05Changes = {
      ...rawT05Transition,
      changes: rawT05Transition.changes.map((change, index) =>
        index === 0
          ? {
              ...change,
              added_source_paths: [
                "comfyui_h3_context/adapters/comfyui_media_preview.py",
              ],
            }
          : change,
      ),
    };
    const wrongT08Changes = {
      ...rawT08Transition,
      changes: rawT08Transition.changes.map((change, index) =>
        index === 0
          ? {
              ...change,
              to_owner: "frontend/src/host/queueSeam.ts",
            }
          : change,
      ),
    };
    const wrongT09Changes = {
      ...rawT09Transition,
      changes: rawT09Transition.changes.map((change, index) =>
        index === 0
          ? {
              ...change,
              added_source_paths: ["frontend/src/host/managedSequence.ts"],
            }
          : change,
      ),
    };
    const wrongT10Source = {
      ...rawT10Transition,
      source: {
        ...rawT10Transition.source,
        tree_parts: [
          "00000000",
          ...rawT10Transition.source.tree_parts.slice(1),
        ],
      },
    };
    const wrongT10Changes = {
      ...rawT10Transition,
      changes: rawT10Transition.changes.map((change, index) =>
        index === 0
          ? {
              ...change,
              added_source_paths: [
                "frontend/src/host/productionPlanningActions.ts",
              ],
            }
          : change,
      ),
    };
    const wrongT11Source = {
      ...rawT11Transition,
      source: {
        ...rawT11Transition.source,
        tree_parts: [
          "00000000",
          ...rawT11Transition.source.tree_parts.slice(1),
        ],
      },
    };
    const wrongT11Changes = {
      ...rawT11Transition,
      changes: [
        {
          ...rawT11Transition.changes[0],
          added_source_paths: ["frontend/src/host/authoringMediaPreview.ts"],
        },
      ],
    };
    for (const [reference, value] of [
      [rawT02Transition, wrongT02Source],
      [rawT02Transition, wrongT02Target],
      [rawT02Transition, wrongT02Changes],
      [rawT04Transition, wrongT04Changes],
      [rawT05Transition, wrongT05Changes],
      [rawT08Transition, wrongT08Changes],
      [rawT09Transition, wrongT09Changes],
      [rawT10Transition, wrongT10Source],
      [rawT10Transition, wrongT10Changes],
      [rawT11Transition, wrongT11Source],
      [rawT11Transition, wrongT11Changes],
    ] as const)
      expect(
        verifyHostSeamBaseline(
          rawBaseline,
          censusBytes,
          fixtureBytes,
          replacingCurrentTransition(reference, value),
        ),
      ).toEqual({
        result: "DRIFTED",
        reason: "REPOSITORY_BREAKAGE",
      });
  });

  it("rejects a missing or malformed compatibility transition", () => {
    expect(
      verifyHostSeamBaseline(
        rawBaseline,
        censusBytes,
        fixtureBytes,
        currentTransitionChain.filter((row) => row !== rawT11Transition),
      ),
    ).toEqual({
      result: "DRIFTED",
      reason: "REPOSITORY_BREAKAGE",
    });
    expect(() =>
      verifyHostSeamBaseline(rawBaseline, censusBytes, fixtureBytes, [
        ...acceptedTransitionChain.slice(0, -5),
        { ...rawT11Transition, unexpected: true },
        rawManagedQualificationTransition,
        rawT13Transition,
        rawT14Transition,
        rawT15Transition,
        rawT14ReleaseTransition,
        rawT17Transition,
        rawModalKeyboardTransition,
        rawWorkspaceStateTransition,
        rawRetainedMediaTransition,
        rawProjectPersistenceTransition,
        rawPerceptionHostTransition,
        rawReferenceCropTransition,
        rawFrameSourcesTransition,
        rawFilmDownloadTransition,
        rawClipTransitionTransition,
        rawTabSwitchTransition,
      ]),
    ).toThrow("closed shape");
  });

  it("requires the exact managed qualification census transition", () => {
    const prior = acceptedTransitionChain.slice(0, -4);
    const transition = rawManagedQualificationTransition;
    const wrongParts = (parts: readonly string[]) => [
      "00000000",
      ...parts.slice(1),
    ];
    const invalid = [
      {
        ...transition,
        source: {
          ...transition.source,
          commit_parts: wrongParts(transition.source.commit_parts),
        },
      },
      {
        ...transition,
        source: {
          ...transition.source,
          tree_parts: wrongParts(transition.source.tree_parts),
        },
      },
      ...Object.keys(transition.artifacts).map((key) => ({
        ...transition,
        artifacts: {
          ...transition.artifacts,
          [key]: wrongParts(
            transition.artifacts[key as keyof typeof transition.artifacts],
          ),
        },
      })),
      {
        ...transition,
        changes: transition.changes.slice(0, 1),
      },
      {
        ...transition,
        changes: transition.changes.map((change, index) =>
          index === 0
            ? {
                ...change,
                added_source_paths: [
                  ...change.added_source_paths,
                  "comfyui_h3_context/adapters/unapproved.py",
                ],
              }
            : change,
        ),
      },
    ];
    for (const chain of [
      currentTransitionChain.filter((row) => row !== transition),
      ...invalid.map((value) => replacingCurrentTransition(transition, value)),
    ])
      expect(
        verifyHostSeamBaseline(rawBaseline, censusBytes, fixtureBytes, chain),
      ).toEqual({ result: "DRIFTED", reason: "REPOSITORY_BREAKAGE" });
    expect(() =>
      verifyHostSeamBaseline(rawBaseline, censusBytes, fixtureBytes, [
        ...prior,
        { ...transition, unexpected: true },
        rawT13Transition,
        rawT14Transition,
        rawT15Transition,
        rawT14ReleaseTransition,
        rawT17Transition,
        rawModalKeyboardTransition,
        rawWorkspaceStateTransition,
        rawRetainedMediaTransition,
        rawProjectPersistenceTransition,
        rawPerceptionHostTransition,
        rawReferenceCropTransition,
        rawFrameSourcesTransition,
        rawFilmDownloadTransition,
        rawClipTransitionTransition,
        rawTabSwitchTransition,
      ]),
    ).toThrow("closed shape");
    expect(() =>
      verifyHostSeamBaseline(rawBaseline, censusBytes, fixtureBytes, [
        ...prior,
        { ...transition, item: "UNAPPROVED" },
        rawT13Transition,
        rawT14Transition,
        rawT15Transition,
        rawT14ReleaseTransition,
        rawT17Transition,
        rawModalKeyboardTransition,
        rawWorkspaceStateTransition,
        rawRetainedMediaTransition,
        rawProjectPersistenceTransition,
        rawPerceptionHostTransition,
        rawReferenceCropTransition,
        rawFrameSourcesTransition,
        rawFilmDownloadTransition,
        rawClipTransitionTransition,
        rawTabSwitchTransition,
      ]),
    ).toThrow("unsupported identity");
  });

  it("requires the exact census transition", () => {
    const prior = acceptedTransitionChain.slice(0, -3);
    const transition = rawT13Transition;
    const wrongParts = (parts: readonly string[]) => [
      "00000000",
      ...parts.slice(1),
    ];
    const invalid = [
      {
        ...transition,
        source: {
          ...transition.source,
          commit_parts: wrongParts(transition.source.commit_parts),
        },
      },
      {
        ...transition,
        source: {
          ...transition.source,
          tree_parts: wrongParts(transition.source.tree_parts),
        },
      },
      ...Object.keys(transition.artifacts).map((key) => ({
        ...transition,
        artifacts: {
          ...transition.artifacts,
          [key]: wrongParts(
            transition.artifacts[key as keyof typeof transition.artifacts],
          ),
        },
      })),
      {
        ...transition,
        changes: transition.changes.map((change) => ({
          ...change,
          added_source_paths: change.added_source_paths.slice(0, 2),
        })),
      },
      {
        ...transition,
        changes: transition.changes.map((change, index) =>
          index === 0
            ? {
                ...change,
                added_source_paths: [
                  ...change.added_source_paths,
                  "frontend/src/lifecycle/unapproved.ts",
                ],
              }
            : change,
        ),
      },
    ];
    for (const chain of [
      currentTransitionChain.filter((row) => row !== transition),
      ...invalid.map((value) => replacingCurrentTransition(transition, value)),
    ])
      expect(
        verifyHostSeamBaseline(rawBaseline, censusBytes, fixtureBytes, chain),
      ).toEqual({ result: "DRIFTED", reason: "REPOSITORY_BREAKAGE" });
    expect(() =>
      verifyHostSeamBaseline(rawBaseline, censusBytes, fixtureBytes, [
        ...prior,
        { ...transition, unexpected: true },
        rawT14Transition,
        rawT15Transition,
        rawT14ReleaseTransition,
        rawT17Transition,
        rawModalKeyboardTransition,
        rawWorkspaceStateTransition,
        rawRetainedMediaTransition,
        rawProjectPersistenceTransition,
        rawPerceptionHostTransition,
        rawReferenceCropTransition,
        rawFrameSourcesTransition,
        rawFilmDownloadTransition,
        rawClipTransitionTransition,
        rawTabSwitchTransition,
      ]),
    ).toThrow("closed shape");
    expect(() =>
      verifyHostSeamBaseline(rawBaseline, censusBytes, fixtureBytes, [
        ...prior,
        { ...transition, item: "UNAPPROVED" },
        rawT14Transition,
        rawT15Transition,
        rawT14ReleaseTransition,
        rawT17Transition,
        rawModalKeyboardTransition,
        rawWorkspaceStateTransition,
        rawRetainedMediaTransition,
        rawProjectPersistenceTransition,
        rawPerceptionHostTransition,
        rawReferenceCropTransition,
        rawFrameSourcesTransition,
        rawFilmDownloadTransition,
        rawClipTransitionTransition,
        rawTabSwitchTransition,
      ]),
    ).toThrow("unsupported identity");
  });

  it("requires the exact census transition", () => {
    const prior = acceptedTransitionChain.slice(0, -2);
    const transition = rawT14Transition;
    const wrongParts = (parts: readonly string[]) => [
      "00000000",
      ...parts.slice(1),
    ];
    const invalid = [
      {
        ...transition,
        source: {
          ...transition.source,
          commit_parts: wrongParts(transition.source.commit_parts),
        },
      },
      {
        ...transition,
        source: {
          ...transition.source,
          tree_parts: wrongParts(transition.source.tree_parts),
        },
      },
      ...Object.keys(transition.artifacts).map((key) => ({
        ...transition,
        artifacts: {
          ...transition.artifacts,
          [key]: wrongParts(
            transition.artifacts[key as keyof typeof transition.artifacts],
          ),
        },
      })),
      {
        ...transition,
        changes: transition.changes.map((change) => ({
          ...change,
          added_source_paths: [
            "frontend/src/lifecycle/nleWorkspacePlanning.ts",
          ],
        })),
      },
      {
        ...transition,
        changes: transition.changes.map((change, index) =>
          index === 0
            ? {
                ...change,
                added_source_paths: [
                  ...change.added_source_paths,
                  "frontend/src/lifecycle/unapproved.ts",
                ],
              }
            : change,
        ),
      },
    ];
    for (const chain of [
      currentTransitionChain.filter((row) => row !== transition),
      ...invalid.map((value) => replacingCurrentTransition(transition, value)),
    ])
      expect(
        verifyHostSeamBaseline(rawBaseline, censusBytes, fixtureBytes, chain),
      ).toEqual({ result: "DRIFTED", reason: "REPOSITORY_BREAKAGE" });
    expect(() =>
      verifyHostSeamBaseline(rawBaseline, censusBytes, fixtureBytes, [
        ...prior,
        { ...transition, unexpected: true },
        rawT15Transition,
        rawT14ReleaseTransition,
        rawT17Transition,
        rawModalKeyboardTransition,
        rawWorkspaceStateTransition,
        rawRetainedMediaTransition,
        rawProjectPersistenceTransition,
        rawPerceptionHostTransition,
        rawReferenceCropTransition,
        rawFrameSourcesTransition,
        rawFilmDownloadTransition,
        rawClipTransitionTransition,
        rawTabSwitchTransition,
      ]),
    ).toThrow("closed shape");
    expect(() =>
      verifyHostSeamBaseline(rawBaseline, censusBytes, fixtureBytes, [
        ...prior,
        { ...transition, item: "UNAPPROVED" },
        rawT15Transition,
        rawT14ReleaseTransition,
        rawT17Transition,
        rawModalKeyboardTransition,
        rawWorkspaceStateTransition,
        rawRetainedMediaTransition,
        rawProjectPersistenceTransition,
        rawPerceptionHostTransition,
        rawReferenceCropTransition,
        rawFrameSourcesTransition,
        rawFilmDownloadTransition,
        rawClipTransitionTransition,
        rawTabSwitchTransition,
      ]),
    ).toThrow("unsupported identity");
  });

  it("requires the exact census transition", () => {
    const prior = acceptedTransitionChain.slice(0, -1);
    const transition = rawT15Transition;
    const wrongParts = (parts: readonly string[]) => [
      "00000000",
      ...parts.slice(1),
    ];
    const invalid = [
      {
        ...transition,
        source: {
          ...transition.source,
          commit_parts: wrongParts(transition.source.commit_parts),
        },
      },
      {
        ...transition,
        source: {
          ...transition.source,
          tree_parts: wrongParts(transition.source.tree_parts),
        },
      },
      ...Object.keys(transition.artifacts).map((key) => ({
        ...transition,
        artifacts: {
          ...transition.artifacts,
          [key]: wrongParts(
            transition.artifacts[key as keyof typeof transition.artifacts],
          ),
        },
      })),
      {
        ...transition,
        changes: transition.changes.map((change) => ({
          ...change,
          added_source_paths: ["frontend/src/host/mediaRuntimeCodec.ts"],
        })),
      },
      {
        ...transition,
        changes: transition.changes.map((change, index) =>
          index === 0
            ? {
                ...change,
                added_source_paths: [
                  ...change.added_source_paths,
                  "frontend/src/host/unapproved.ts",
                ],
              }
            : change,
        ),
      },
    ];
    for (const chain of [
      currentTransitionChain.filter((row) => row !== transition),
      ...invalid.map((value) => replacingCurrentTransition(transition, value)),
    ])
      expect(
        verifyHostSeamBaseline(rawBaseline, censusBytes, fixtureBytes, chain),
      ).toEqual({ result: "DRIFTED", reason: "REPOSITORY_BREAKAGE" });
    expect(() =>
      verifyHostSeamBaseline(rawBaseline, censusBytes, fixtureBytes, [
        ...prior,
        { ...transition, unexpected: true },
        rawT14ReleaseTransition,
        rawT17Transition,
        rawModalKeyboardTransition,
        rawWorkspaceStateTransition,
        rawRetainedMediaTransition,
        rawProjectPersistenceTransition,
        rawPerceptionHostTransition,
        rawReferenceCropTransition,
        rawFrameSourcesTransition,
        rawFilmDownloadTransition,
        rawClipTransitionTransition,
        rawTabSwitchTransition,
      ]),
    ).toThrow("closed shape");
    expect(() =>
      verifyHostSeamBaseline(rawBaseline, censusBytes, fixtureBytes, [
        ...prior,
        { ...transition, item: "UNAPPROVED" },
        rawT14ReleaseTransition,
        rawT17Transition,
        rawModalKeyboardTransition,
        rawWorkspaceStateTransition,
        rawRetainedMediaTransition,
        rawProjectPersistenceTransition,
        rawPerceptionHostTransition,
        rawReferenceCropTransition,
        rawFrameSourcesTransition,
        rawFilmDownloadTransition,
        rawClipTransitionTransition,
        rawTabSwitchTransition,
      ]),
    ).toThrow("unsupported identity");
  });

  it("requires the exact release census transition", () => {
    const transition = rawT14ReleaseTransition;
    const wrongParts = (parts: readonly string[]) => [
      "00000000",
      ...parts.slice(1),
    ];
    const invalid = [
      {
        ...transition,
        source: {
          ...transition.source,
          commit_parts: wrongParts(transition.source.commit_parts),
        },
      },
      {
        ...transition,
        artifacts: {
          ...transition.artifacts,
          to_census_sha256_parts: wrongParts(
            transition.artifacts.to_census_sha256_parts,
          ),
        },
      },
      {
        ...transition,
        changes: transition.changes.map((change) => ({
          ...change,
          added_source_paths: change.added_source_paths.slice(0, -1),
        })),
      },
    ];
    for (const value of invalid)
      expect(
        verifyHostSeamBaseline(
          rawBaseline,
          censusBytes,
          fixtureBytes,
          replacingCurrentTransition(transition, value),
        ),
      ).toEqual({ result: "DRIFTED", reason: "REPOSITORY_BREAKAGE" });
    expect(() =>
      verifyHostSeamBaseline(rawBaseline, censusBytes, fixtureBytes, [
        ...acceptedTransitionChain,
        { ...transition, unexpected: true },
        rawT17Transition,
        rawModalKeyboardTransition,
        rawWorkspaceStateTransition,
        rawRetainedMediaTransition,
        rawProjectPersistenceTransition,
        rawPerceptionHostTransition,
        rawReferenceCropTransition,
        rawFrameSourcesTransition,
        rawFilmDownloadTransition,
        rawClipTransitionTransition,
        rawTabSwitchTransition,
      ]),
    ).toThrow("closed shape");
    expect(() =>
      verifyHostSeamBaseline(rawBaseline, censusBytes, fixtureBytes, [
        ...acceptedTransitionChain,
        { ...transition, item: "UNAPPROVED" },
        rawT17Transition,
        rawModalKeyboardTransition,
        rawWorkspaceStateTransition,
        rawRetainedMediaTransition,
        rawProjectPersistenceTransition,
        rawPerceptionHostTransition,
        rawReferenceCropTransition,
        rawFrameSourcesTransition,
        rawFilmDownloadTransition,
        rawClipTransitionTransition,
        rawTabSwitchTransition,
      ]),
    ).toThrow("unsupported identity");
  });

  it("requires the exact census transition", () => {
    // IMPORTANT: this stage is the first removal-shape transition registered after centralized
    // ownership, so its own `from_owner`/`to_owner` pair must stay covered here; a corrupted owner
    // pair is exactly the shape the fix newly admits, and only this test exercises it.
    const prior = [...acceptedTransitionChain, rawT14ReleaseTransition];
    const transition = rawT17Transition;
    const wrongParts = (parts: readonly string[]) => [
      "00000000",
      ...parts.slice(1),
    ];
    const invalid = [
      {
        ...transition,
        source: {
          ...transition.source,
          commit_parts: wrongParts(transition.source.commit_parts),
        },
      },
      {
        ...transition,
        source: {
          ...transition.source,
          tree_parts: wrongParts(transition.source.tree_parts),
        },
      },
      ...Object.keys(transition.artifacts).map((key) => ({
        ...transition,
        artifacts: {
          ...transition.artifacts,
          [key]: wrongParts(
            transition.artifacts[key as keyof typeof transition.artifacts],
          ),
        },
      })),
      {
        // A same-owner-shaped but additional removed path: still closed-shape valid (from_owner
        // stays inside the sorted, unique removed set), so this must fail on the exact-changes
        // comparison rather than on parse.
        ...transition,
        changes: transition.changes.map((change) => ({
          ...change,
          removed_source_paths: [
            "frontend/src/lifecycle/appModeSession.ts",
            "frontend/src/lifecycle/unapproved.ts",
          ],
        })),
      },
      {
        // A plausible but wrong owner: a valid source path, not the removed path, not the seam's
        // real owner -- parses cleanly and must fail the seam-owner pin instead.
        ...transition,
        changes: transition.changes.map((change) => ({
          ...change,
          to_owner: "frontend/src/host/appMode.ts",
        })),
      },
    ];
    for (const chain of [
      [...prior, rawModalKeyboardTransition],
      ...invalid.map((value) => [...prior, value, rawModalKeyboardTransition]),
    ])
      expect(
        verifyHostSeamBaseline(rawBaseline, censusBytes, fixtureBytes, chain),
      ).toEqual({ result: "DRIFTED", reason: "REPOSITORY_BREAKAGE" });
    expect(() =>
      verifyHostSeamBaseline(rawBaseline, censusBytes, fixtureBytes, [
        ...prior,
        { ...transition, unexpected: true },
        rawModalKeyboardTransition,
        rawWorkspaceStateTransition,
        rawRetainedMediaTransition,
        rawProjectPersistenceTransition,
        rawPerceptionHostTransition,
        rawReferenceCropTransition,
        rawFrameSourcesTransition,
        rawFilmDownloadTransition,
        rawClipTransitionTransition,
        rawTabSwitchTransition,
      ]),
    ).toThrow("closed shape");
    expect(() =>
      verifyHostSeamBaseline(rawBaseline, censusBytes, fixtureBytes, [
        ...prior,
        { ...transition, item: "UNAPPROVED" },
        rawModalKeyboardTransition,
        rawWorkspaceStateTransition,
        rawRetainedMediaTransition,
        rawProjectPersistenceTransition,
        rawPerceptionHostTransition,
        rawReferenceCropTransition,
        rawFrameSourcesTransition,
        rawFilmDownloadTransition,
        rawClipTransitionTransition,
        rawTabSwitchTransition,
      ]),
    ).toThrow("unsupported identity");
  });

  it("binds supplied candidate identities to actual repository truth", () => {
    expect(
      bindExactCandidateIdentity(baseline.source, baseline.source),
    ).toEqual(baseline.source);
    expect(() =>
      bindExactCandidateIdentity(
        { ...baseline.source, tree: "0".repeat(40) },
        baseline.source,
      ),
    ).toThrow("actual Git candidate");
  });

  it("records blocked attempts but never downgrades their transport failure", () => {
    const safeAudit = {
      allow: true,
      crossOrigin: 0,
      nonGet: 0,
      credentialBearing: 0,
      promptOperation: 0,
      workflowOperation: 0,
      mediaOperation: 0,
    };
    expect(() => assertTransportFailurePolicyClean([safeAudit])).not.toThrow();
    for (const field of [
      "crossOrigin",
      "nonGet",
      "credentialBearing",
      "promptOperation",
      "workflowOperation",
      "mediaOperation",
    ] as const) {
      const blocked = { ...safeAudit, allow: false, [field]: 1 };
      expect(() => assertTransportFailurePolicyClean([blocked])).toThrow(
        "policy violation",
      );
      expect(summarizeHostProbeAudits([blocked])).toEqual(
        expect.objectContaining({
          [{
            crossOrigin: "blocked_cross_origin_attempts",
            nonGet: "blocked_non_get_attempts",
            credentialBearing: "blocked_credential_attempts",
            promptOperation: "blocked_prompt_attempts",
            workflowOperation: "blocked_workflow_attempts",
            mediaOperation: "blocked_media_attempts",
          }[field]]: 1,
        }),
      );
    }
  });

  it("classifies all 29 exact observations as PASS", () => {
    const report = classifyHostSeamDrift(rawCensus, rawFixture, observedRows());
    expect(report).toEqual({
      result: "PASS",
      reason: "MATCH",
      summary: { passed: 29, drifted: 0, unavailable: 0 },
      seams: rawFixture.observations.map((row) => ({
        seam_id: row.seam_id,
        status: "PASS",
      })),
    });
  });

  it("distinguishes host drift from localized unavailability", () => {
    const drifted = observedRows();
    drifted[0] = {
      ...drifted[0]!,
      observation: {
        ...drifted[0]!.observation!,
        readiness_state: "unavailable",
      },
    };
    expect(classifyHostSeamDrift(rawCensus, rawFixture, drifted)).toEqual(
      expect.objectContaining({
        result: "DRIFTED",
        reason: "HOST_DRIFT",
        summary: { passed: 28, drifted: 1, unavailable: 0 },
      }),
    );

    const unavailable = observedRows();
    unavailable[1] = {
      seam_id: unavailable[1]!.seam_id,
      availability: "UNAVAILABLE",
      observation: null,
    };
    expect(classifyHostSeamDrift(rawCensus, rawFixture, unavailable)).toEqual(
      expect.objectContaining({
        result: "NOT_RUN",
        reason: "PARTIAL_UNAVAILABLE",
        summary: { passed: 28, drifted: 0, unavailable: 1 },
      }),
    );

    unavailable[0] = drifted[0]!;
    expect(classifyHostSeamDrift(rawCensus, rawFixture, unavailable)).toEqual(
      expect.objectContaining({
        result: "DRIFTED",
        reason: "HOST_DRIFT",
        summary: { passed: 27, drifted: 1, unavailable: 1 },
      }),
    );

    const absent = observedRows();
    absent[0] = {
      ...absent[0]!,
      observation: {
        ...absent[0]!.observation!,
        presence: "absent",
        readiness_state: "absent",
      },
    };
    expect(classifyHostSeamDrift(rawCensus, rawFixture, absent)).toEqual(
      expect.objectContaining({
        result: "DRIFTED",
        reason: "HOST_DRIFT",
        summary: { passed: 28, drifted: 1, unavailable: 0 },
      }),
    );
  });

  it("requires one closed probe row per recorded seam", () => {
    const missing = observedRows().slice(1);
    expect(() => classifyHostSeamDrift(rawCensus, rawFixture, missing)).toThrow(
      "complete",
    );
    const duplicate = observedRows();
    duplicate[1] = duplicate[0]!;
    expect(() =>
      classifyHostSeamDrift(rawCensus, rawFixture, duplicate),
    ).toThrow("sorted and unique");
    const unknown = observedRows();
    unknown[0] = { ...unknown[0]!, seam_id: "frontend.unknown.seam" };
    expect(() => classifyHostSeamDrift(rawCensus, rawFixture, unknown)).toThrow(
      "complete",
    );
  });

  it("projects a globally unavailable host into 29 unavailable rows", () => {
    expect(unavailableHostSeamProbe(rawFixture, "HOST_UNAVAILABLE")).toEqual(
      expect.objectContaining({
        result: "NOT_RUN",
        reason: "HOST_UNAVAILABLE",
        summary: { passed: 0, drifted: 0, unavailable: 29 },
      }),
    );
  });

  it("accepts only closed content-free drift evidence", () => {
    const safe = {
      schema: "h3.context.host_seam_drift_evidence.v1",
      item: "host-seam-drift",
      result: "PASS",
      reason: "MATCH",
      source: baseline.source,
      probe: baseline.source,
      artifacts: baseline.artifacts,
      subject: { comfyui_version: "0.38.0", frontend_version: "1.53.6" },
      summary: { passed: 29, drifted: 0, unavailable: 0 },
      seams: rawFixture.observations.map((row) => ({
        seam_id: row.seam_id,
        status: "PASS",
      })),
      request_policy: {
        api_get_requests: 6,
        redirects: 0,
        browser_cookie_records_before: 0,
        browser_cookie_records_after: 0,
        model_or_queue_operations: 0,
        queue_before_running: 0,
        queue_before_pending: 0,
        queue_after_running: 0,
        queue_after_pending: 0,
        blocked_cross_origin_attempts: 8,
        blocked_non_get_attempts: 18,
        blocked_credential_attempts: 0,
        blocked_prompt_attempts: 0,
        blocked_workflow_attempts: 0,
        blocked_media_attempts: 1,
      },
      privacy: {
        prompts: 0,
        workflows: 0,
        media: 0,
        credentials: 0,
        cookies: 0,
        paths_or_urls: 0,
        arbitrary_host_values: 0,
      },
    };
    expect(() =>
      validateHostSeamDriftEvidence(
        safe,
        rawFixture,
        baseline,
        baseline.source,
      ),
    ).not.toThrow();
    expect(() =>
      validateHostSeamDriftEvidence(
        {
          ...safe,
          subject: {
            ...safe.subject,
            comfyui_revision: [
              "b323a345",
              "bbbfb2f3",
              "a95b5b73",
              "b68eb791",
              "9a26515e",
            ].join(""),
          },
        },
        rawFixture,
        baseline,
        baseline.source,
      ),
    ).toThrow("closed shape");
    for (const unsafe of [
      { ...safe, host_url: "http://127.0.0.1:8188/" },
      JSON.parse('{"constructor":true}'),
    ])
      expect(() =>
        validateHostSeamDriftEvidence(
          unsafe,
          rawFixture,
          baseline,
          baseline.source,
        ),
      ).toThrow();

    const wrongIds = {
      ...safe,
      seams: safe.seams.map((row, index) =>
        index === 0 ? { ...row, seam_id: "backend.aaa" } : row,
      ),
    };
    const wrongSemantics = { ...safe, result: "NOT_RUN" };
    const unsafePolicy = {
      ...safe,
      request_policy: {
        ...safe.request_policy,
        model_or_queue_operations: 1,
      },
    };
    for (const inconsistent of [wrongIds, wrongSemantics, unsafePolicy])
      expect(() =>
        validateHostSeamDriftEvidence(
          inconsistent,
          rawFixture,
          baseline,
          baseline.source,
        ),
      ).toThrow();

    // IMPORTANT: clean public checkouts have no private evidence directory to inherit.
    mkdirSync(resolve(repositoryRoot, ".planning"), { recursive: true });
    const temporary = mkdtempSync(
      resolve(repositoryRoot, ".planning", "evidence-test-"),
    );
    try {
      const target = requiredEvidencePath(
        repositoryRoot,
        resolve(temporary, "evidence.json"),
      );
      expect(() =>
        writeContentFreeEvidence(
          target,
          safe,
          () => `${JSON.stringify({ ...safe, subject: null }, null, 2)}\n`,
          (candidate) =>
            validateHostSeamDriftEvidence(
              candidate,
              rawFixture,
              baseline,
              baseline.source,
            ),
        ),
      ).toThrow("PASS evidence");
      expect(existsSync(target)).toBe(false);
    } finally {
      rmSync(temporary, { recursive: true, force: false });
    }
  });
});
