import { type CommittedEvent, foldEvents, type RunId, type SessionView } from "@oncue/protocol";
import { makeCommittedEvent, screenshotEvents } from "@oncue/protocol/testing";
import { describe, expect, it } from "vitest";
import {
  foldTurns,
  groupTimeline,
  messageMarkdown,
  phaseOf,
  runInProgress,
  runOfActivity,
  type WorkUnit,
} from "./timeline-turns";

const at = (seconds: number) => new Date(Date.UTC(2026, 0, 1, 12, 0, seconds)).toISOString();

/** A second message from the person, as the run it queues. */
function secondMessage(sequence: number, seconds: number) {
  return makeCommittedEvent(
    "run.queued",
    {
      runId: "run_2" as RunId,
      eventId: "evt_q2" as never,
      occurredAt: at(seconds) as never,
      payload: {
        commandId: "cmd_2" as never,
        instruction: { messageId: "msg_user_2" as never, text: "are you there?", attachments: [] },
        continuesRunId: "run_1" as RunId,
      },
    },
    { sessionSequence: sequence },
  );
}

function works(view: SessionView): readonly WorkUnit[] {
  return foldTurns(view, groupTimeline(view, view.timeline)).filter(
    (unit): unit is WorkUnit => unit.kind === "work",
  );
}

/** One run that started a sandbox, ran a command, answered, and ended; then a second message on the same sandbox. */
function twoTurns() {
  return foldEvents([
    makeCommittedEvent("run.queued", { occurredAt: at(0) as never }, { sessionSequence: 1 }),
    makeCommittedEvent(
      "sandbox.provisioning",
      { occurredAt: at(1) as never, payload: { provider: "modal" } },
      { sessionSequence: 2 },
    ),
    makeCommittedEvent("runtime.connected", { occurredAt: at(4) as never }, { sessionSequence: 3 }),
    makeCommittedEvent("runtime.ready", { occurredAt: at(5) as never }, { sessionSequence: 4 }),
    makeCommittedEvent("run.started", { occurredAt: at(5) as never }, { sessionSequence: 5 }),
    makeCommittedEvent("tool.requested", {}, { sessionSequence: 6 }),
    makeCommittedEvent("tool.started", {}, { sessionSequence: 7 }),
    makeCommittedEvent("tool.completed", {}, { sessionSequence: 8 }),
    makeCommittedEvent(
      "message.started",
      { payload: { messageId: "msg_a" } },
      { sessionSequence: 9 },
    ),
    makeCommittedEvent(
      "message.completed",
      { payload: { messageId: "msg_a", parts: [{ type: "text", text: "All done." }] } },
      { sessionSequence: 10 },
    ),
    makeCommittedEvent("run.completed", { occurredAt: at(48) as never }, { sessionSequence: 11 }),
    secondMessage(12, 100),
    makeCommittedEvent(
      "runtime.disconnected",
      {
        occurredAt: at(101) as never,
        payload: { reason: "connection_lost", expectReconnect: true, detail: "socket closed" },
      },
      { sessionSequence: 13 },
    ),
    makeCommittedEvent(
      "runtime.connected",
      { occurredAt: at(102) as never },
      { sessionSequence: 14 },
    ),
    makeCommittedEvent(
      "runtime.disconnected",
      {
        occurredAt: at(103) as never,
        payload: { reason: "connection_lost", expectReconnect: true, detail: "socket closed" },
      },
      { sessionSequence: 15 },
    ),
    makeCommittedEvent(
      "runtime.connected",
      { occurredAt: at(104) as never },
      { sessionSequence: 16 },
    ),
  ]);
}

describe("groupTimeline", () => {
  it("folds a run's work into one group, and leaves answers, outcomes and the copy row standing", () => {
    const view = twoTurns();
    const units = groupTimeline(view, view.timeline);
    expect(
      units.map((unit) =>
        unit.kind === "activity"
          ? [unit.kind, unit.phase, unit.items.map((item) => item.kind)]
          : unit.kind === "item"
            ? [unit.kind, unit.item.kind]
            : unit.kind === "copy"
              ? [unit.kind, unit.text]
              : [unit.kind],
      ),
    ).toEqual([
      ["item", "message"],
      ["item", "sandbox"],
      ["activity", "work", ["run", "tool"]],
      ["item", "message"],
      ["item", "run"],
      ["copy", "All done."],
      ["item", "message"],
    ]);
    const activity = units.find((unit) => unit.kind === "activity");
    expect(activity?.kind === "activity" && runOfActivity(view, activity.items)).toBe("run_1");
  });
});

describe("foldTurns", () => {
  it("folds each turn's work and sandbox steps under the message that started it", () => {
    const view = twoTurns();
    expect(foldTurns(view, groupTimeline(view, view.timeline)).map((unit) => unit.key)).toEqual([
      "message-1",
      "work-1",
      "message-9",
      "run-11",
      "copy-1",
      "message-12",
      "work-12",
    ]);
    const [first, second] = works(view);
    expect(first?.sandbox.flatMap((part) => part.steps.map((step) => step.step))).toEqual([
      "provisioning",
      "connected",
      "ready",
    ]);
    // The same sandbox, later: its newer steps belong to the second message.
    expect(second?.sandbox.flatMap((part) => part.steps.map((step) => step.step))).toEqual([
      "reconnecting",
      "connected",
      "reconnecting",
      "connected",
    ]);
    expect(first?.sandbox[0]?.latest).toBe(false);
    expect(second?.sandbox[0]?.latest).toBe(true);
  });
});

describe("the small readers", () => {
  it("writes a message as markdown, code fenced with its language", () => {
    const message = {
      parts: [
        { type: "text", text: "Here:" },
        { type: "code", language: "ts", code: "const a = 1;" },
        { type: "code", language: null, code: "plain" },
        { type: "text", text: "" },
      ],
    } as unknown as Parameters<typeof messageMarkdown>[0];
    expect(messageMarkdown(message)).toBe("Here:\n\n```ts\nconst a = 1;\n```\n\n```\nplain\n```");
  });

  it("puts work and checks in their phases, and an outcome in none", () => {
    const view = twoTurns();
    const byKind = (kind: string) => view.timeline.find((item) => item.kind === kind);
    expect(phaseOf(byKind("tool") as never, null)).toBe("work");
    expect(phaseOf(byKind("message") as never, "work")).toBeNull();
    const ended = view.timeline.filter((item) => item.kind === "run").at(-1);
    expect(phaseOf(ended as never, "work")).toBeNull();
    const started = view.timeline.find((item) => item.kind === "run");
    expect(phaseOf(started as never, "checks")).toBe("checks");
    expect(phaseOf(started as never, null)).toBe("work");
  });

  it("calls a run in progress until it ends", () => {
    const view = twoTurns();
    expect(runInProgress(undefined)).toBe(false);
    expect(runInProgress(view.runs.get("run_1" as RunId))).toBe(false);
    expect(runInProgress(view.runs.get("run_2" as RunId))).toBe(true);
  });
});

describe("a finished turn's pictures", () => {
  function turnWithPictures(count: number, ended: boolean) {
    const events: CommittedEvent[] = [
      makeCommittedEvent("run.queued", { occurredAt: at(0) as never }, { sessionSequence: 1 }),
      makeCommittedEvent("run.started", { occurredAt: at(1) as never }, { sessionSequence: 2 }),
      makeCommittedEvent("tool.requested", {}, { sessionSequence: 3 }),
      makeCommittedEvent("tool.completed", {}, { sessionSequence: 4 }),
    ];
    for (let index = 0; index < count; index += 1) {
      events.push(...screenshotEvents(5 + index * 4, { artifactId: `shot_${index}` }));
    }
    const next = 5 + count * 4;
    events.push(
      makeCommittedEvent(
        "message.started",
        { payload: { messageId: "msg_a" } },
        { sessionSequence: next },
      ),
      makeCommittedEvent(
        "message.completed",
        { payload: { messageId: "msg_a", parts: [{ type: "text", text: "Here it is." }] } },
        { sessionSequence: next + 1 },
      ),
    );
    if (ended) {
      events.push(makeCommittedEvent("run.completed", {}, { sessionSequence: next + 2 }));
    }
    const view = foldEvents(events);
    return foldTurns(view, groupTimeline(view, view.timeline));
  }

  const standingPictures = (units: ReturnType<typeof turnWithPictures>) =>
    units.flatMap((unit) =>
      unit.kind === "item" && unit.item.kind === "artifact" ? [unit.item.artifactId] : [],
    );
  const foldedPictures = (units: ReturnType<typeof turnWithPictures>) =>
    units.flatMap((unit) =>
      unit.kind === "work"
        ? unit.entries.flatMap((entry) =>
            entry.kind === "activity"
              ? entry.items.flatMap((item) => (item.kind === "artifact" ? [item.artifactId] : []))
              : [],
          )
        : [],
    );

  it("keeps the last three under the fold, before the answer, and the rest inside it", () => {
    const units = turnWithPictures(5, true);
    expect(standingPictures(units)).toEqual(["shot_2", "shot_3", "shot_4"]);
    expect(foldedPictures(units)).toEqual(["shot_0", "shot_1"]);
    const kinds = units.map((unit) => (unit.kind === "item" ? unit.item.kind : unit.kind));
    expect(kinds.indexOf("work")).toBeLessThan(kinds.indexOf("artifact"));
    expect(kinds.lastIndexOf("artifact")).toBeLessThan(kinds.lastIndexOf("message"));
  });

  it("keeps a turn's work in the fold when only pictures are lifted from a group", () => {
    const units = turnWithPictures(1, true);
    expect(standingPictures(units)).toEqual(["shot_0"]);
    const work = units.find((unit): unit is WorkUnit => unit.kind === "work");
    expect(work?.entries.length).toBeGreaterThan(0);
  });

  it("drops a group left with nothing but lifted pictures, and keeps the rows around it", () => {
    const view = foldEvents([
      makeCommittedEvent("run.queued", {}, { sessionSequence: 1 }),
      makeCommittedEvent("run.started", {}, { sessionSequence: 2 }),
      makeCommittedEvent("tool.requested", {}, { sessionSequence: 3 }),
      makeCommittedEvent("tool.completed", {}, { sessionSequence: 4 }),
      makeCommittedEvent("git.committed", {}, { sessionSequence: 5 }),
      ...screenshotEvents(6),
      makeCommittedEvent("run.completed", {}, { sessionSequence: 10 }),
    ]);
    const units = foldTurns(view, groupTimeline(view, view.timeline));
    const work = units.find((unit): unit is WorkUnit => unit.kind === "work");
    const shapes = work?.entries.map((entry) =>
      entry.kind === "activity" ? entry.items.map((item) => item.kind) : entry.item.kind,
    );
    // The command's group and the commit row stay; the screenshot's call stays in its group.
    expect(shapes?.[0]).toEqual(["run", "tool"]);
    expect(shapes).toContain("commit");
    expect(JSON.stringify(shapes)).not.toContain("artifact");
    expect(units.some((unit) => unit.kind === "item" && unit.item.kind === "artifact")).toBe(true);
  });

  it("leaves every picture with its work while the turn runs", () => {
    const units = turnWithPictures(2, false);
    expect(standingPictures(units)).toEqual([]);
    expect(foldedPictures(units)).toEqual(["shot_0", "shot_1"]);
  });
});
