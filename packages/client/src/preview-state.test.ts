import { foldEvents } from "@oncue/protocol";
import { makeCommittedEvent } from "@oncue/protocol/testing";
import { describe, expect, it } from "vitest";
import { failureSentence, previewStateOf, shouldAutoStart, stoppedSentence } from "./preview-state";

type Step = Parameters<typeof makeCommittedEvent>;

/** A session's events up to a point: a sandbox, its runtime, and what the bridge said about the preview. */
function viewOf(
  extra: ReadonlyArray<Step> = [],
  options: { capabilities?: string[]; generation?: number } = {},
) {
  const generation = options.generation ?? 1;
  const base: Step[] = [
    ["sandbox.provisioning", { sandboxGeneration: generation }],
    ["sandbox.attached", { sandboxGeneration: generation }],
    [
      "runtime.connected",
      {
        sandboxGeneration: generation,
        payload: {
          capabilities: options.capabilities ?? ["model_switch", "terminal", "preview"],
        },
      },
    ],
    ["runtime.ready", { sandboxGeneration: generation }],
  ];
  return foldEvents(
    [...base, ...extra].map(([type, overrides], index) =>
      makeCommittedEvent(type, overrides, { sessionSequence: index + 1 }),
    ),
  );
}

const declared = (port: number | null = 5173, generation = 1): Step => [
  "environment.preview",
  {
    sandboxGeneration: generation,
    payload: {
      relay: "available",
      declared: port !== null,
      port,
      source: port === null ? null : "start",
    },
  },
];

const app = (
  state: "starting" | "ready" | "failed" | "exited" | "stopped",
  fields: Record<string, unknown> = {},
): Step => [
  "environment.app",
  {
    payload: {
      appRunId: "app_1",
      state,
      port: 5173,
      durationMs: null,
      exitCode: null,
      reason: null,
      outputTail: null,
      ...fields,
    },
  },
];

describe("previewStateOf", () => {
  it("reads every state the panel shows", () => {
    expect(previewStateOf(foldEvents([]))).toEqual({ kind: "no_sandbox" });
    expect(
      previewStateOf(
        foldEvents([makeCommittedEvent("sandbox.provisioning", {}, { sessionSequence: 1 })]),
      ),
    ).toEqual({ kind: "starting" });
    expect(previewStateOf(viewOf([], { capabilities: ["terminal"] }))).toEqual({
      kind: "unavailable",
    });
    expect(previewStateOf(viewOf())).toEqual({ kind: "reading" });
    expect(previewStateOf(viewOf([declared(null)]))).toEqual({ kind: "not_declared" });
    expect(previewStateOf(viewOf([declared()]))).toEqual({
      kind: "idle",
      port: 5173,
      stopped: false,
    });
    expect(previewStateOf(viewOf([declared(), app("starting")])).kind).toBe("app_starting");
    expect(previewStateOf(viewOf([declared(), app("ready")]))).toEqual({
      kind: "app_ready",
      port: 5173,
    });
    expect(
      previewStateOf(viewOf([declared(), app("failed", { reason: "timed_out", outputTail: "x" })])),
    ).toMatchObject({ kind: "app_failed", reason: "timed_out", outputTail: "x" });
    expect(previewStateOf(viewOf([declared(), app("failed")]))).toMatchObject({
      reason: "could_not_start",
    });
    expect(previewStateOf(viewOf([declared(), app("exited", { exitCode: 2 })]))).toEqual({
      kind: "app_exited",
      exitCode: 2,
    });
    expect(previewStateOf(viewOf([declared(), app("stopped")]))).toEqual({
      kind: "idle",
      port: 5173,
      stopped: true,
    });
  });

  it("keeps the preview through a bridge reconnect, and waits on a runtime never ready", () => {
    const reconnected = viewOf([
      declared(),
      app("ready"),
      [
        "runtime.disconnected",
        { payload: { reason: "connection_lost", detail: "socket closed", expectReconnect: true } },
      ],
      ["runtime.connected", { payload: { capabilities: ["model_switch", "terminal", "preview"] } }],
    ]);
    expect(previewStateOf(reconnected).kind).toBe("app_ready");
    const fresh = foldEvents([
      makeCommittedEvent("sandbox.provisioning", {}, { sessionSequence: 1 }),
      makeCommittedEvent(
        "runtime.connected",
        { payload: { runtimeName: "none", runtimeVersion: "none", capabilities: ["preview"] } },
        { sessionSequence: 2 },
      ),
    ]);
    expect(previewStateOf(fresh)).toEqual({ kind: "starting" });
  });

  it("says a preview fact of an older generation is not this one's", () => {
    const view = viewOf([declared(5173, 1)], { generation: 2 });
    expect(previewStateOf(view)).toEqual({ kind: "reading" });
    const unavailable = viewOf([
      [
        "environment.preview",
        { payload: { relay: "unavailable", declared: false, port: null, source: null } },
      ],
    ]);
    expect(previewStateOf(unavailable)).toEqual({ kind: "unavailable" });
  });

  it.each([
    ["idle", "idle"],
    ["keepalive_expired", "idle"],
    ["user_requested", "user"],
    ["disappeared", "lost"],
    ["failure", "lost"],
    ["lifetime_ceiling", "other"],
  ] as const)("names a stop for %s as %s", (reason, why) => {
    const view = viewOf([
      declared(),
      app("ready"),
      [
        "sandbox.stopped",
        {
          payload: {
            outcome: "stopped",
            reason,
            checkpointId: null,
            unsavedWorkWarning: null,
            diagnostics: [],
          },
        },
      ],
    ]);
    expect(previewStateOf(view)).toEqual({ kind: "stopped", why });
    expect(stoppedSentence(why).length).toBeGreaterThan(20);
  });

  it("auto-starts only a declared app nobody stopped", () => {
    expect(shouldAutoStart({ kind: "idle", port: 1, stopped: false })).toBe(true);
    expect(shouldAutoStart({ kind: "idle", port: 1, stopped: true })).toBe(false);
    expect(shouldAutoStart({ kind: "not_declared" })).toBe(false);
  });

  it("says why an app failed", () => {
    const base = { kind: "app_failed", port: 5173, exitCode: null, outputTail: null } as const;
    expect(failureSentence({ ...base, reason: "timed_out" })).toContain("port 5173");
    expect(failureSentence({ ...base, reason: "could_not_start" })).toContain("couldn't be run");
    expect(failureSentence({ ...base, reason: "exited_early" })).toBe(
      "It exited before it was ready.",
    );
    expect(failureSentence({ ...base, reason: "exited_early", exitCode: 127 })).toContain("127");
  });
});
