/**
 * When a session object tells its workspace's open lists that its row changed.
 * Called after a projection reached D1, it compares the row's list fields with
 * the last ones it saw and says nothing when none moved, so a run's many
 * stored events cost no request of their own.
 *
 * Signals from one session are at least `NOW_SPACING_MS` apart for a status
 * and `SOON_SPACING_MS` for an activity line, with one held for the end of the
 * gap. The memory is the instance's: after a wake the first projection has
 * nothing to compare with and signals once.
 */

import type { ListChangePace, ProtocolEvent } from "@oncue/protocol";
import type { SessionHost } from "../session/object/host";
import type { OutboxRow } from "../session/outbox";
import { signalListChanged } from "./signal";

export const NOW_SPACING_MS = 1_000;
export const SOON_SPACING_MS = 5_000;

interface SignalMemory {
  /** Held from the last commit, so a signal sent by the timer reads no row. */
  workspaceId: string | null;
  /** The newest projection seen, and its list fields by the pace they ask for; null when a signal is owed whatever comes. */
  seen: { readonly sequence: number; readonly now: string; readonly soon: string } | null;
  /** The branch column is written outside the projection, so the event that follows the write marks it. */
  branchMoved: boolean;
  lastSentAt: number;
  owed: ListChangePace | null;
  timer: ReturnType<typeof setTimeout> | null;
}

const memories = new WeakMap<SessionHost, SignalMemory>();

function memoryOf(host: SessionHost): SignalMemory {
  let memory = memories.get(host);
  if (memory === undefined) {
    memory = {
      workspaceId: null,
      seen: null,
      branchMoved: false,
      lastSentAt: Number.NEGATIVE_INFINITY,
      owed: null,
      timer: null,
    };
    memories.set(host, memory);
  }
  return memory;
}

/** Every commit passes its session row here as it queues its snapshot. */
export function noteWorkspace(host: SessionHost, workspaceId: string): void {
  memoryOf(host).workspaceId = workspaceId;
}

/** Events whose commit follows a change to the row's branch column. */
const BRANCH_EVENTS: ReadonlySet<ProtocolEvent["type"]> = new Set([
  "git.push.requested",
  "git.branch.renamed",
]);

export function noteListEvent(host: SessionHost, event: Pick<ProtocolEvent, "type">): void {
  if (BRANCH_EVENTS.has(event.type)) {
    memoryOf(host).branchMoved = true;
  }
}

/** The list's own fields of a snapshot. `lastActivityAt` moves with every commit, so it is not one. */
function listFieldsOf(payloadJson: string): { readonly now: string; readonly soon: string } {
  const snapshot = JSON.parse(payloadJson) as {
    state: string;
    waitingForUser?: boolean;
    currentRunId?: string | null;
    currentRunState?: string | null;
    listFacts?: { waitingReason: string | null; activity: string | null; changes: unknown };
  };
  return {
    now: JSON.stringify([
      snapshot.state,
      snapshot.waitingForUser,
      snapshot.currentRunId,
      snapshot.currentRunState,
      snapshot.listFacts?.waitingReason,
    ]),
    soon: JSON.stringify([snapshot.listFacts?.activity, snapshot.listFacts?.changes]),
  };
}

/** `applied` is the newest session snapshot a drain wrote to D1, or undefined when it wrote none. */
export function noteProjected(host: SessionHost, applied: OutboxRow | undefined): void {
  if (applied === undefined) {
    return;
  }
  const memory = memoryOf(host);
  const before = memory.seen;
  // Drains overlap, and an older row's projection is skipped by D1 too.
  if (before !== null && applied.sequence < before.sequence) {
    return;
  }
  // A drain with no commit this wake, as the alarm's retry: one row, once a wake.
  memory.workspaceId ??= host.readSession()?.workspaceId ?? null;
  const fields = listFieldsOf(applied.payloadJson);
  memory.seen = { sequence: applied.sequence, ...fields };
  if (before === null || before.now !== fields.now || memory.branchMoved) {
    memory.branchMoved = false;
    owe(host, memory, "now");
  } else if (before.soon !== fields.soon) {
    owe(host, memory, "soon");
  }
}

function owe(host: SessionHost, memory: SignalMemory, pace: ListChangePace): void {
  if (memory.owed !== "now") {
    memory.owed = pace;
  }
  if (memory.timer !== null) {
    clearTimeout(memory.timer);
    memory.timer = null;
  }
  const spacing = memory.owed === "now" ? NOW_SPACING_MS : SOON_SPACING_MS;
  const waitMs = memory.lastSentAt + spacing - Date.now();
  if (waitMs <= 0) {
    send(host, memory);
    return;
  }
  // At most five seconds, while a run is working: an alarm would cost a stored write each time.
  memory.timer = setTimeout(() => {
    memory.timer = null;
    send(host, memory);
  }, waitMs);
}

function send(host: SessionHost, memory: SignalMemory): void {
  const pace = memory.owed as ListChangePace;
  memory.owed = null;
  memory.lastSentAt = Date.now();
  // An erased session left the list when its delete was asked, with that route's signal.
  if (memory.workspaceId === null || host.erased) {
    return;
  }
  host.objectCtx.waitUntil(
    signalListChanged(host.objectEnv, memory.workspaceId, pace).then((taken) => {
      if (!taken) {
        // Forget what was seen, so the next projection signals again.
        memory.seen = null;
      }
    }),
  );
}
