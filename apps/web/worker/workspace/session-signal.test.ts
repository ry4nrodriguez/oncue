// When a session tells its workspace's lists: which projected changes do, how
// they are spaced, and what a real object sends while its run works.

import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionHost } from "../session/object/host";
import type { OutboxRow } from "../session/outbox";
import { type ListSocket, openListSocket } from "../test/list-socket";
import {
  finishRun,
  readyBridge,
  registerSessionWorlds,
  sessionOnRealDriver,
  settle,
  waitFor,
} from "../test/session-world";
import {
  NOW_SPACING_MS,
  noteListEvent,
  noteProjected,
  noteWorkspace,
  SOON_SPACING_MS,
} from "./session-signal";

interface Told {
  readonly workspaceId: string;
  readonly pace: string;
}

function fakeHost(options: { workspaceId?: string | null } = {}) {
  const told: Told[] = [];
  const control = { refuse: false, reads: 0 };
  const host = {
    erased: false,
    objectCtx: { waitUntil: () => undefined },
    objectEnv: {
      WORKSPACE: {
        idFromName: (name: string) => name,
        get: (workspaceId: string) => ({
          async listChanged(pace: string) {
            told.push({ workspaceId, pace });
            if (control.refuse) {
              throw new Error("over quota");
            }
          },
        }),
      },
    },
    readSession() {
      control.reads += 1;
      return options.workspaceId === null ? null : { workspaceId: options.workspaceId ?? "ws_a" };
    },
  };
  return { host: host as unknown as SessionHost, told, control, raw: host };
}

const BASE = {
  state: "active",
  lastActivityAt: "t0",
  waitingForUser: false,
  currentRunId: "run_1",
  currentRunState: "running",
  listFacts: { waitingReason: null, activity: null, changes: null },
};

function row(sequence: number, change: Record<string, unknown> = {}): OutboxRow {
  return {
    sequence,
    payloadJson: JSON.stringify({ ...BASE, lastActivityAt: `t${sequence}`, ...change }),
  } as unknown as OutboxRow;
}

const facts = (change: Record<string, unknown>) => ({
  listFacts: { ...BASE.listFacts, ...change },
});

describe("which projections signal", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("signals the first projection of a wake, then only a change to what the list shows", () => {
    const { host, told } = fakeHost();
    noteWorkspace(host, "ws_a");
    noteProjected(host, undefined);
    expect(told).toEqual([]);
    noteProjected(host, row(1));
    expect(told).toEqual([{ workspaceId: "ws_a", pace: "now" }]);
    // Commits that move only the activity time, and an older row draining late.
    vi.advanceTimersByTime(SOON_SPACING_MS);
    for (let sequence = 2; sequence < 50; sequence += 1) {
      noteProjected(host, row(sequence));
    }
    noteProjected(host, row(3, { currentRunState: "queued" }));
    vi.advanceTimersByTime(SOON_SPACING_MS * 2);
    expect(told).toHaveLength(1);

    const changes: Array<readonly [Record<string, unknown>, string]> = [
      [{ currentRunState: "paused" }, "now"],
      [{ currentRunState: "paused", waitingForUser: true }, "now"],
      [{ currentRunState: "paused", ...facts({ waitingReason: "Allow npm install?" }) }, "now"],
      [{ currentRunId: "run_2" }, "now"],
      [{ currentRunId: "run_2", ...facts({ activity: "Running npm test" }) }, "soon"],
      [
        { currentRunId: "run_2", ...facts({ changes: { files: 1, added: 2, removed: 0 } }) },
        "soon",
      ],
      [{ currentRunId: "run_2", state: "archived" }, "now"],
    ];
    changes.forEach(([change, pace], index) => {
      vi.advanceTimersByTime(SOON_SPACING_MS);
      noteProjected(host, row(100 + index, change));
      expect(told.at(-1)?.pace, JSON.stringify(change)).toBe(pace);
      expect(told).toHaveLength(index + 2);
    });
  });

  it("signals a branch named or renamed, whose column no projection carries", () => {
    const { host, told } = fakeHost();
    noteProjected(host, row(1));
    vi.advanceTimersByTime(SOON_SPACING_MS);
    for (const [index, type] of (["git.push.requested", "git.branch.renamed"] as const).entries()) {
      noteListEvent(host, { type });
      noteProjected(host, row(2 + index));
      expect(told).toHaveLength(2 + index);
      vi.advanceTimersByTime(SOON_SPACING_MS);
    }
    noteListEvent(host, { type: "message.completed" });
    noteProjected(host, row(9));
    expect(told).toHaveLength(3);
  });

  it("spaces a burst: one now, one at the end of the second, and activity at most every five", () => {
    const { host, told } = fakeHost();
    noteProjected(host, row(1));
    for (const [index, currentRunState] of ["queued", "provisioning", "ready"].entries()) {
      noteProjected(host, row(2 + index, { currentRunState }));
    }
    expect(told).toHaveLength(1);
    vi.advanceTimersByTime(NOW_SPACING_MS);
    expect(told.map((entry) => entry.pace)).toEqual(["now", "now"]);

    // A minute of an activity that changes ten times a second.
    const before = told.length;
    for (let tick = 0; tick < 600; tick += 1) {
      noteProjected(
        host,
        row(10 + tick, { currentRunState: "ready", ...facts({ activity: `step ${tick}` }) }),
      );
      vi.advanceTimersByTime(100);
    }
    expect(told.length - before).toBeLessThanOrEqual(60_000 / SOON_SPACING_MS);
    expect(told.slice(before).every((entry) => entry.pace === "soon")).toBe(true);

    // A status never waits behind an activity already held.
    noteProjected(host, row(1000, { currentRunState: "ready", ...facts({ activity: "held" }) }));
    const held = told.length;
    vi.advanceTimersByTime(NOW_SPACING_MS);
    noteProjected(host, row(1001, { currentRunState: "paused" }));
    noteProjected(host, row(1002, { currentRunState: "paused", ...facts({ activity: "after" }) }));
    expect(told.at(-1)?.pace).toBe("now");
    expect(told.length).toBe(held + 1);
    vi.advanceTimersByTime(SOON_SPACING_MS);
    expect(told.length).toBe(held + 2);
    // An activity noted while a status is held goes out with it.
    noteProjected(host, row(1003, { currentRunState: "verified" }));
    noteProjected(host, row(1004, { currentRunState: "paused" }));
    noteProjected(
      host,
      row(1005, { currentRunState: "paused", ...facts({ activity: "with it" }) }),
    );
    vi.advanceTimersByTime(NOW_SPACING_MS);
    expect(told.at(-1)?.pace).toBe("now");
  });

  it("signals again on the next projection after one that failed", async () => {
    const { host, told, control } = fakeHost();
    control.refuse = true;
    noteProjected(host, row(1));
    await vi.advanceTimersByTimeAsync(SOON_SPACING_MS);
    control.refuse = false;
    noteProjected(host, row(2));
    expect(told).toHaveLength(2);
  });

  it("reads the session once for a drain no commit preceded, and tells nobody of an erased one", () => {
    const known = fakeHost();
    noteProjected(known.host, row(1));
    noteProjected(known.host, row(2, { currentRunState: "paused" }));
    expect(known.control.reads).toBe(1);

    const gone = fakeHost({ workspaceId: null });
    noteProjected(gone.host, row(1));
    expect(gone.told).toEqual([]);

    const erased = fakeHost();
    noteWorkspace(erased.host, "ws_a");
    erased.raw.erased = true;
    noteProjected(erased.host, row(1));
    expect(erased.told).toEqual([]);
  });
});

/** What a list would read from D1 at each signal it hears, oldest first. */
function readAtEachSignal(list: ListSocket, workspaceId: string): string[] {
  const seen: string[] = [];
  list.socket.addEventListener("message", () => {
    void env.DB.prepare(
      "SELECT state, current_run_state AS run, waiting_for_user AS waiting FROM session_index WHERE workspace_id = ?",
    )
      .bind(workspaceId)
      .first<{ state: string; run: string; waiting: number }>()
      .then((found) => seen.push(`${found?.state} ${found?.run} ${found?.waiting}`));
  });
  return seen;
}

describe("a real session object", () => {
  registerSessionWorlds();

  it("tells its own workspace alone of a working run, a question, and nothing before D1 says so", async () => {
    const workspaceId = "ws_signal_states";
    const list = await openListSocket(workspaceId);
    const other = await openListSocket("ws_signal_other");
    await waitFor(() => list.frames.length === 1 && other.frames.length === 1, "connected");
    const seen = readAtEachSignal(list, workspaceId);

    const world = await sessionOnRealDriver("sess_signal_states", { workspaceId, realLists: true });
    const bridge = await readyBridge(world);
    bridge.send(bridge.event("run.started", { runId: "run_1" }));
    await waitFor(() => seen.includes("active running 0"), "the working state");
    bridge.send(bridge.event("question.asked", { runId: "run_1", payload: { questionId: "q_1" } }));
    await waitFor(() => seen.some((line) => line.endsWith(" 1")), "needs you");
    await settle();
    expect(other.frames).toHaveLength(1);
  });

  it("tells of the run's end", async () => {
    const workspaceId = "ws_signal_end";
    const world = await sessionOnRealDriver("sess_signal_end", { workspaceId, realLists: true });
    const bridge = await readyBridge(world);
    const list = await openListSocket(workspaceId);
    const seen = readAtEachSignal(list, workspaceId);
    await finishRun(world, bridge);
    await waitFor(() => seen.includes("active completed_with_warnings 0"), "the end");
  });
});
