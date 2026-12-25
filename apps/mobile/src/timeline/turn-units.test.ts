import { describe, expect, it } from "@jest/globals";
import { foldTurns, groupTimeline } from "@oncue/client";
import {
  applyEvent,
  applyLiveEvent,
  type CommittedEvent,
  discardLive,
  emptyView,
} from "@oncue/protocol";
import { type Fed, fixture } from "./fixtures.test-helper";
import { createTurnUnits, drawsTheSame } from "./turn-units";

const feed = (view: ReturnType<typeof emptyView>, { committed, event }: Fed) =>
  committed
    ? applyEvent(view, event as CommittedEvent)
    : applyLiveEvent(view, event as Parameters<typeof applyLiveEvent>[1]);

const FIXTURES = [
  "good-stream",
  "approval-flow",
  "permission-flow",
  "question-flow",
  "branch-rename",
  "resume-after-replacement",
  "large-log-artifact",
  "approval-expired",
  "subagents",
  "verified-refused",
];

describe("the timeline's units", () => {
  it("are what folding the view afresh gives, after every event of a session, whatever it did", () => {
    for (const name of FIXTURES) {
      const read = createTurnUnits();
      let view = emptyView();
      for (const fed of fixture(name)) {
        view = feed(view, fed);
        expect(read(view).units).toEqual(foldTurns(view, groupTimeline(view, view.timeline)));
      }
      view = discardLive(view);
      expect(read(view).units).toEqual(foldTurns(view, groupTimeline(view, view.timeline)));
    }
  });

  it("stay the same objects while only an answer's words change, and the answer's row alone draws again", () => {
    const fed = fixture("good-stream");
    const at = fed.findIndex((entry) => (entry.event as { type: string }).type === "message.delta");
    const delta = fed[at] as Fed;
    const first = fed.slice(0, at + 1).reduce(feed, emptyView());
    const second = feed(first, delta);
    const read = createTurnUnits();
    const { units } = read(first);
    expect(read(second).units).toBe(units);

    const { messageId } = (delta.event as { payload: { messageId: string } }).payload;
    const redrawn = units.filter((unit) => !drawsTheSame(first, second, unit));
    expect(units.length).toBeGreaterThan(1);
    expect(redrawn).toHaveLength(1);
    expect(JSON.stringify(redrawn[0])).toContain(messageId);
  });

  it("draw again after any committed event, and for output still arriving in an open call", () => {
    const fed = fixture("good-stream");
    let view = emptyView();
    let outputs = 0;
    for (const entry of fed) {
      const before = view;
      view = feed(view, entry);
      const { units } = createTurnUnits()(view);
      if (entry.committed) {
        expect(units.every((unit) => !drawsTheSame(before, view, unit))).toBe(true);
      } else if ((entry.event as { type: string }).type === "tool.output" && view !== before) {
        outputs += 1;
        expect(units.filter((unit) => !drawsTheSame(before, view, unit))).toHaveLength(1);
      }
    }
    expect(outputs).toBeGreaterThan(0);
  });
});
