import {
  plainReason,
  PLAIN_REASON_TABLES,
} from "../src/components/plainReasons";
import { sidebarCopy } from "../src/i18n/catalog";

// B-M1605-SEQ-02: a start refused before any parent sequence exists must not poison the page
// session. The runner marks itself started before its first request, so reusing that runner for
// the next explicit Generate answered `already_started` until the page was reloaded.

import { describe, expect, it, vi } from "vitest";

import {
  ManagedSequenceClientError,
  type ManagedSequenceMutationResult,
  type ManagedSerialSequenceStartIntent,
} from "../src/host/managedSequence";
import { createManagedSerialSession } from "../src/lifecycle/managedSerialSession";
import { AppModeError } from "../src/host/appMode";
import { INPUT_GEOMETRY_RECEIPT_SCHEMA } from "../src/host/inputGeometry";
import {
  decodeVisualSequenceMediaBindingSet,
  SEQUENCE_VISUAL_BINDING_SET_SCHEMA,
} from "../src/host/sequenceMediaBindings";
import {
  createShellSession,
  type ShellRuntime,
} from "../src/lifecycle/shellSession";

const fp = (digit: string) => `sha256:${digit.repeat(64)}`;

const intent: ManagedSerialSequenceStartIntent = {
  authorization: {
    workspace_handle: `pw_${"w".repeat(40)}`,
    expected_workspace_revision: 1,
    expected_workspace_fingerprint: fp("1"),
    expected_plan_fingerprint: fp("2"),
    generation_plan_fingerprint: fp("3"),
    compiler_fingerprint: fp("4"),
    host_capability_fingerprint: fp("5"),
    generation_acceleration: {
      image_to_video: { mode: "lightning" as const, steps: 6 },
    },
    explicit_intent: "generate_approved_sequence",
  },
  qualificationFingerprint: fp("6"),
  segmentIds: ["segment.1"],
};

function subject(
  send: (
    requestId: string,
    action: string,
    payload: Record<string, unknown>,
  ) => Promise<ManagedSequenceMutationResult>,
) {
  const parentClient = { send: vi.fn(send), read: vi.fn() };
  const runtime = {
    session: createShellSession(),
    deps: {
      managedSequenceClient: parentClient,
      sequenceCoordinator: { send: vi.fn() },
      managedSequenceReattachStore: {
        read: vi.fn(() => undefined),
        replace: vi.fn(() => true),
        clear: vi.fn(),
      },
      comfyPromptHistoryClient: { read: vi.fn() },
    },
    actions: {},
  } as unknown as ShellRuntime;
  const serial = createManagedSerialSession(runtime, vi.fn());
  const bindings = { resolveChild: vi.fn() };
  const authorizations = () =>
    parentClient.send.mock.calls.filter(
      ([, action]) => action === "authorize_sequence",
    ).length;
  // Every request the session sent, in order, with its payload.
  const sent = () =>
    parentClient.send.mock.calls.map(([, action, payload]) => ({
      action,
      payload,
    }));
  return { serial, bindings, authorizations, sent };
}

function parentResult(
  parentSequenceId: string,
  state: "authorized" | "active" | "cancelled",
  revision: number,
): ManagedSequenceMutationResult {
  return Object.freeze({
    schema: "h3.context.managed_sequence_result.v1",
    parentSequenceId,
    authorizationFingerprint: fp("a"),
    readAuthorityFingerprint: fp("b"),
    state,
    revision,
    execution: null,
    childAuthority: null,
    contextWorkspaceHandle: null,
    parentExpiresAtEpochMs: 87_400_000,
    replayed: false,
  });
}

describe("B-M1605-SEQ-02 managed serial restart", () => {
  it.each(["sequence_media_changed", "sequence_media_unavailable"] as const)(
    "keeps the bounded AppMode failure %s in the session",
    async (code) => {
      const ctx = subject(async () => {
        throw new AppModeError(code, "synthetic");
      });
      await expect(
        ctx.serial.startManagedSerialSequence(intent, ctx.bindings),
      ).rejects.toMatchObject({ code });
      expect(ctx.serial.managedSerialSequenceSnapshot()).toMatchObject({
        failure: code,
      });
    },
  );
  it("starts again with a fresh runner after a start refused before any parent existed", async () => {
    const ctx = subject(async () => {
      throw new ManagedSequenceClientError("managed_sequence_rejected", 409);
    });
    await expect(
      ctx.serial.startManagedSerialSequence(intent, ctx.bindings),
    ).rejects.toMatchObject({ code: "managed_sequence_rejected" });
    expect(ctx.serial.managedSerialSequenceSnapshot()).toMatchObject({
      parentState: null,
      failure: "managed_sequence_rejected",
    });
    await expect(
      ctx.serial.startManagedSerialSequence(intent, ctx.bindings),
    ).rejects.toMatchObject({ code: "managed_sequence_rejected" });
    expect(ctx.authorizations()).toBe(2);
  });

  it("keeps a start that is still in flight exclusive", async () => {
    let release: (() => void) | undefined;
    const ctx = subject(
      () =>
        new Promise((_resolve, reject) => {
          release = () =>
            reject(
              new ManagedSequenceClientError("managed_sequence_rejected", 409),
            );
        }),
    );
    const first = ctx.serial.startManagedSerialSequence(intent, ctx.bindings);
    const second = ctx.serial.startManagedSerialSequence(intent, ctx.bindings);
    await vi.waitFor(() => expect(release).toBeDefined());
    release!();
    await expect(first).rejects.toMatchObject({
      code: "managed_sequence_rejected",
    });
    await expect(second).rejects.toMatchObject({ code: "already_started" });
    expect(ctx.authorizations()).toBe(1);
  });
});

// A Start refused after authorize leaves an authorized parent that holds the Context workspace for
// its whole idle lease. A generic 409 (the client's name for a claim drift, among others) releases
// it with one cancel at the authorized revision; nothing else may.
describe("a Start refused after its parent was authorized", () => {
  const conflict = () =>
    new ManagedSequenceClientError("managed_sequence_rejected", 409);

  /** Each authorize answers a new parent; `start` answers every Start; a cancel is answered or fails as `cancel` says. */
  function server(
    start: () => Promise<ManagedSequenceMutationResult>,
    cancel?: () => Promise<ManagedSequenceMutationResult>,
  ) {
    let parents = 0;
    return subject(async (_requestId, action, payload) => {
      if (action === "authorize_sequence") {
        parents += 1;
        return parentResult(`parent.${parents}`, "authorized", 1);
      }
      if (action === "start_sequence") return start();
      if (action === "cancel_sequence") {
        if (cancel !== undefined) return cancel();
        return parentResult(
          payload.parent_sequence_id as string,
          "cancelled",
          (payload.expected_revision as number) + 1,
        );
      }
      throw conflict();
    });
  }
  const actionsOf = (ctx: ReturnType<typeof subject>) =>
    ctx.sent().map(({ action }) => action);

  it.each([
    "managed_sequence_rejected",
    "film_storage_full",
    "qualification_continuation_unavailable",
  ] as const)(
    "cancels the authorized parent once after %s, then the next Start commits on a new parent with the new qualification",
    async (refusal) => {
      let starts = 0;
      const ctx = server(async () => {
        starts += 1;
        // The second Start commits: its child preparation then fails in this harness, after the commit.
        if (starts === 2) return parentResult("parent.2", "active", 2);
        throw new ManagedSequenceClientError(refusal, 409);
      });
      await expect(
        ctx.serial.startManagedSerialSequence(intent, ctx.bindings),
      ).rejects.toMatchObject({ code: refusal });
      expect(actionsOf(ctx)).toEqual([
        "authorize_sequence",
        "start_sequence",
        "cancel_sequence",
      ]);
      expect(ctx.sent()[2]!.payload).toMatchObject({
        parent_sequence_id: "parent.1",
        expected_revision: 1,
        authorization_fingerprint: fp("a"),
      });
      expect(ctx.serial.managedSerialSequenceSnapshot()).toMatchObject({
        parentState: null,
        failure: refusal,
      });
      // The next Generate carries the qualification read just before it, with no reload.
      await expect(
        ctx.serial.startManagedSerialSequence(
          { ...intent, qualificationFingerprint: fp("7") },
          ctx.bindings,
        ),
      ).rejects.toBeInstanceOf(Error);
      expect(actionsOf(ctx).slice(3)).toEqual([
        "authorize_sequence",
        "start_sequence",
        "prepare_sequence_child",
      ]);
      expect(ctx.sent()[4]!.payload).toMatchObject({
        parent_sequence_id: "parent.2",
        qualification_fingerprint: fp("7"),
      });
      expect(ctx.serial.managedSerialSequenceSnapshot()).toMatchObject({
        parentSequenceId: "parent.2",
        parentState: "active",
      });
      // A committed Start is never repeated: no second authorize, no cancel.
      await expect(
        ctx.serial.startManagedSerialSequence(
          { ...intent, qualificationFingerprint: fp("8") },
          ctx.bindings,
        ),
      ).rejects.toMatchObject({ code: "already_started" });
      expect(ctx.authorizations()).toBe(2);
      expect(
        actionsOf(ctx).filter((action) => action === "cancel_sequence"),
      ).toHaveLength(1);
    },
  );

  it.each([
    [
      "a 5xx refusal",
      new ManagedSequenceClientError("managed_sequence_rejected", 503),
    ],
    ["a transport failure", new Error("network")],
  ] as const)(
    "keeps the authorized parent and sends no cancel after %s",
    async (_label, error) => {
      const ctx = server(async () => {
        throw error;
      });
      await expect(
        ctx.serial.startManagedSerialSequence(intent, ctx.bindings),
      ).rejects.toBe(error);
      expect(actionsOf(ctx)).toEqual(["authorize_sequence", "start_sequence"]);
      expect(ctx.serial.managedSerialSequenceSnapshot()).toMatchObject({
        parentState: "authorized",
        parentSequenceId: "parent.1",
      });
      // The same page retries that parent: no second authorize.
      await expect(
        ctx.serial.startManagedSerialSequence(intent, ctx.bindings),
      ).rejects.toBe(error);
      expect(ctx.authorizations()).toBe(1);
    },
  );

  // An answered refusal of the cancel (here a 409, the server's `stale_parent`) leaves a parent that this
  // page can neither start nor cancel, so the page forgets its runner and the next Generate begins anew.
  it("forgets the runner when the cancel is refused, and keeps the Start's own failure", async () => {
    const ctx = server(
      async () => {
        throw conflict();
      },
      async () => {
        // The server refuses a cancel at a revision that is no longer the parent's: `stale_parent`.
        throw conflict();
      },
    );
    await expect(
      ctx.serial.startManagedSerialSequence(intent, ctx.bindings),
    ).rejects.toMatchObject({ code: "managed_sequence_rejected" });
    expect(actionsOf(ctx)).toEqual([
      "authorize_sequence",
      "start_sequence",
      "cancel_sequence",
    ]);
    expect(ctx.serial.managedSerialSequenceSnapshot()).toMatchObject({
      parentState: null,
      failure: "managed_sequence_rejected",
    });
    // The same intent authorizes a new parent, with no reload.
    await expect(
      ctx.serial.startManagedSerialSequence(intent, ctx.bindings),
    ).rejects.toMatchObject({ code: "managed_sequence_rejected" });
    expect(ctx.authorizations()).toBe(2);
  });

  it("starts a changed plan on a new parent after a refused cancel, with no reload", async () => {
    const ctx = server(
      async () => {
        throw conflict();
      },
      async () => {
        throw conflict();
      },
    );
    await expect(
      ctx.serial.startManagedSerialSequence(intent, ctx.bindings),
    ).rejects.toMatchObject({ code: "managed_sequence_rejected" });
    const changed: ManagedSerialSequenceStartIntent = {
      ...intent,
      authorization: {
        ...intent.authorization,
        expected_plan_fingerprint: fp("9"),
      },
    };
    // The refused cancel used to keep a runner whose start identity refused this intent.
    await expect(
      ctx.serial.startManagedSerialSequence(changed, ctx.bindings),
    ).rejects.toMatchObject({ code: "managed_sequence_rejected" });
    expect(ctx.authorizations()).toBe(2);
    expect(actionsOf(ctx).slice(3)).toEqual([
      "authorize_sequence",
      "start_sequence",
      "cancel_sequence",
    ]);
  });

  it.each([
    [
      "a 5xx answer",
      new ManagedSequenceClientError("managed_sequence_rejected", 503),
    ],
    ["a transport failure", new Error("network")],
  ] as const)(
    "keeps the runner when the cancel ends in %s, as its outcome is unknown",
    async (_label, cancelError) => {
      const ctx = server(
        async () => {
          throw conflict();
        },
        async () => {
          throw cancelError;
        },
      );
      await expect(
        ctx.serial.startManagedSerialSequence(intent, ctx.bindings),
      ).rejects.toMatchObject({ code: "managed_sequence_rejected" });
      expect(ctx.serial.managedSerialSequenceSnapshot()).toMatchObject({
        parentState: "authorized",
        parentSequenceId: "parent.1",
        failure: "managed_sequence_rejected",
      });
      // The same page retries that parent: no second authorize.
      await expect(
        ctx.serial.startManagedSerialSequence(intent, ctx.bindings),
      ).rejects.toMatchObject({ code: "managed_sequence_rejected" });
      expect(ctx.authorizations()).toBe(1);
    },
  );

  it("never cancels a parent whose Start was committed, whatever a later 409 says", async () => {
    const ctx = server(async () => parentResult("parent.1", "active", 2));
    await expect(
      ctx.serial.startManagedSerialSequence(intent, ctx.bindings),
    ).rejects.toBeInstanceOf(Error);
    expect(actionsOf(ctx)).toContain("prepare_sequence_child");
    expect(actionsOf(ctx)).not.toContain("cancel_sequence");
    expect(ctx.serial.managedSerialSequenceSnapshot()).toMatchObject({
      parentState: "active",
    });
  });

  it("sends no cancel when no parent was authorized", async () => {
    const ctx = subject(async () => {
      throw conflict();
    });
    await expect(
      ctx.serial.startManagedSerialSequence(intent, ctx.bindings),
    ).rejects.toMatchObject({ code: "managed_sequence_rejected" });
    expect(actionsOf(ctx)).toEqual(["authorize_sequence"]);
  });
});

describe("managed serial compile reporting", () => {
  const compileFailure = () =>
    new AppModeError(
      "compile_failed",
      "synthetic private compile detail",
      { kind: "template_unavailable" },
      "compiled_admission",
      "requested_route",
    );

  it("keeps only the closed compile code in the session snapshot", async () => {
    const original = compileFailure();
    const ctx = subject(async () => {
      throw original;
    });
    await expect(
      ctx.serial.startManagedSerialSequence(intent, ctx.bindings),
    ).rejects.toBe(original);
    const snapshot = ctx.serial.managedSerialSequenceSnapshot();
    for (const property of [
      "message",
      "reason",
      "compileStep",
      "compileAdmission",
    ])
      expect(snapshot).not.toHaveProperty(property);
    expect(JSON.stringify(snapshot)).not.toContain(original.message);
    expect(JSON.stringify(snapshot)).not.toContain("requested_route");
    expect(snapshot).toMatchObject({ failure: "compile_failed" });
  });

  it.each(["en", "zh-TW", "zh-CN"] as const)(
    "renders the snapshot through actual plainReason and existing %s catalog copy",
    async (locale) => {
      const original = compileFailure();
      const ctx = subject(async () => {
        throw original;
      });
      await expect(
        ctx.serial.startManagedSerialSequence(intent, ctx.bindings),
      ).rejects.toBe(original);
      const existingCopy = sidebarCopy(locale).errorMessages.compile_failed;
      // Pin the actual formatter independently of the lifecycle mapping.
      expect(plainReason(locale, "sequence", "compile_failed")).toBe(
        existingCopy,
      );
      const snapshot = ctx.serial.managedSerialSequenceSnapshot();
      expect(snapshot.failure).toBe("compile_failed");
      const visible = plainReason(locale, "sequence", snapshot.failure);
      expect(visible).toBe(existingCopy);
      for (const forbidden of [
        original.message,
        "compile_failed",
        "compiled_admission",
        "requested_route",
        "template_unavailable",
      ])
        expect(visible).not.toContain(forbidden);
    },
  );

  // A closed AppMode code keeps its own name and its own sentence; only a code outside the closed
  // set, and an error that is not an AppMode error, stay generic (below).
  it.each([
    [
      "queue_failed",
      new AppModeError("queue_failed", "synthetic queue detail"),
    ],
    [
      "incompatible_seam",
      new AppModeError("incompatible_seam", "synthetic seam detail"),
    ],
  ] as const)("names %s by its own code", async (code, original) => {
    const ctx = subject(async () => {
      throw original;
    });
    await expect(
      ctx.serial.startManagedSerialSequence(intent, ctx.bindings),
    ).rejects.toBe(original);
    expect(ctx.serial.managedSerialSequenceSnapshot()).toMatchObject({
      failure: code,
    });
    expect(
      JSON.stringify(ctx.serial.managedSerialSequenceSnapshot()),
    ).not.toContain(original.message);
  });

  it.each([
    [
      "an AppMode error with a code outside the closed set",
      new AppModeError(
        "synthetic_unknown_code" as never,
        "synthetic seam detail",
      ),
    ],
    ["unknown error", new Error("synthetic unknown detail")],
  ] as const)("keeps %s generic", async (_label, original) => {
    const ctx = subject(async () => {
      throw original;
    });
    await expect(
      ctx.serial.startManagedSerialSequence(intent, ctx.bindings),
    ).rejects.toBe(original);
    expect(ctx.serial.managedSerialSequenceSnapshot()).toMatchObject({
      failure: "managed_sequence_failed",
    });
    expect(
      JSON.stringify(ctx.serial.managedSerialSequenceSnapshot()),
    ).not.toContain(original.message);
  });

  it.each(["en", "zh-TW", "zh-CN"] as const)(
    "retains the %s unknown sequence-code fallback",
    (locale) => {
      expect(
        plainReason(locale, "sequence", "synthetic_unknown_sequence_code"),
      ).toBe(PLAIN_REASON_TABLES[locale].sequence.fallback);
    },
  );
});

// . A refused Start leaves an authorized parent. The sidebar reads a fresh qualification
// before every Start, so whatever the user repaired, the same runner could not start it again.
describe("a Start refused after authorize, then repaired and started again", () => {
  const opening = (fingerprint: string) => ({
    openingSource: {
      locator: "clips/mine.mp4",
      source_identity: {
        schema: "h3.context.input_geometry.receipt.v3" as const,
        kind: "video" as const,
        receipt_handle: `ig_${"r".repeat(40)}`,
        source_fingerprint: fingerprint,
      },
    },
  });
  const reference = (fingerprint: string) => ({
    sequenceTaskMode: "ref2va" as const,
    mediaBindings: decodeVisualSequenceMediaBindingSet({
      schema: SEQUENCE_VISUAL_BINDING_SET_SCHEMA,
      entries: [
        {
          asset_id: "image_1",
          role: "primary",
          kind: "image",
          loader_class: "LoadImage",
          loader_node_id: "12",
          locator: "synthetic/reference.png",
          source_identity: {
            schema: INPUT_GEOMETRY_RECEIPT_SCHEMA,
            receipt_handle: `ig_${"i".repeat(40)}`,
            source_fingerprint: fingerprint,
          },
          registry_endpoint: {
            node_id: "20",
            input_name: "image",
            source_node_id: "12",
            source_slot: 0,
          },
          transform: null,
        },
      ],
    }),
  });
  const newPlan = {
    authorization: {
      ...intent.authorization,
      expected_plan_fingerprint: fp("0"),
    },
  };
  type Patch = Partial<ManagedSerialSequenceStartIntent>;
  const repairs: ReadonlyArray<
    readonly [string, ManagedSequenceClientError["code"], number, Patch, Patch]
  > = [
    [
      "the opening video changed, then restored",
      "sequence_media_changed",
      1,
      opening(fp("8")),
      opening(fp("9")),
    ],
    [
      "the opening video changed twice, then restored",
      "sequence_media_changed",
      2,
      opening(fp("8")),
      opening(fp("9")),
    ],
    [
      "the opening video could not be read, then could",
      "sequence_media_unavailable",
      1,
      opening(fp("9")),
      opening(fp("9")),
    ],
    [
      "a reference file changed, then restored",
      "sequence_media_changed",
      1,
      reference(fp("8")),
      reference(fp("9")),
    ],
    [
      "continuation was unavailable, then a plan with cuts",
      "qualification_continuation_unavailable",
      1,
      {},
      newPlan,
    ],
    [
      "the film storage was full, then the same plan",
      "film_storage_full",
      1,
      {},
      {},
    ],
    [
      "a file was refused, then a new plan was made",
      "sequence_media_changed",
      1,
      opening(fp("8")),
      { ...newPlan, ...opening(fp("8")) },
    ],
  ];

  it.each(repairs)(
    "starts when %s",
    async (_label, code, refusals, refused, repaired) => {
      let parents = 0;
      let starts = 0;
      // A reference film's parent answers in the second result schema, which names the mode.
      const answer = (
        parentSequenceId: string,
        state: "authorized" | "active" | "cancelled",
        revision: number,
      ): ManagedSequenceMutationResult => {
        const result = parentResult(parentSequenceId, state, revision);
        return repaired.sequenceTaskMode === undefined
          ? result
          : Object.freeze({
              ...result,
              schema: "h3.context.managed_sequence_result.v2" as const,
              sequenceTaskMode: "ref2va" as const,
              failureCode: null,
            });
      };
      const ctx = subject(async (_requestId, action, payload) => {
        const parent = payload.parent_sequence_id as string;
        if (action === "authorize_sequence") {
          parents += 1;
          return answer(`parent.${parents}`, "authorized", 1);
        }
        if (action === "start_sequence") {
          starts += 1;
          if (starts <= refusals)
            throw new ManagedSequenceClientError(code, 409);
          return answer(parent, "active", 2);
        }
        if (action === "cancel_sequence") return answer(parent, "cancelled", 2);
        // The child preparation fails in this harness, after the commit.
        throw new ManagedSequenceClientError("managed_sequence_rejected", 409);
      });
      for (let attempt = 1; attempt <= refusals; attempt += 1)
        await expect(
          ctx.serial.startManagedSerialSequence(
            {
              ...intent,
              ...refused,
              qualificationFingerprint: fp(String(attempt)),
            },
            ctx.bindings,
          ),
        ).rejects.toMatchObject({ code });
      await expect(
        ctx.serial.startManagedSerialSequence(
          { ...intent, ...repaired, qualificationFingerprint: fp("7") },
          ctx.bindings,
        ),
      ).rejects.toMatchObject({ code: "managed_sequence_rejected" });
      const commits = ctx
        .sent()
        .filter(({ action }) => action === "start_sequence");
      expect(commits.at(-1)!.payload).toMatchObject({
        qualification_fingerprint: fp("7"),
        ...(repaired.openingSource === undefined
          ? {}
          : { opening_source: repaired.openingSource }),
        ...(repaired.mediaBindings === undefined
          ? {}
          : { media_bindings: repaired.mediaBindings }),
      });
      expect(ctx.serial.managedSerialSequenceSnapshot()).toMatchObject({
        parentState: "active",
        parentSequenceId: `parent.${refusals + 1}`,
      });
      expect(ctx.authorizations()).toBe(refusals + 1);
      expect(
        ctx.sent().filter(({ action }) => action === "cancel_sequence"),
      ).toHaveLength(refusals);
    },
  );
});
