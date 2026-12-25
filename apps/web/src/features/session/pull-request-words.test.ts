import { describe, expect, it } from "vitest";
import { pullRequestRowText } from "./pull-request-words";

const row = (change: "created" | "updated" | "state_changed", transition?: object) =>
  ({ kind: "pull_request", number: 8, change, sequence: 1, transition }) as Parameters<
    typeof pullRequestRowText
  >[0];

describe("the timeline's pull request row", () => {
  it("keeps created and updated as they were", () => {
    expect(pullRequestRowText(row("created"))).toBe("Pull request #8 created");
    expect(pullRequestRowText(row("updated"))).toBe("Pull request #8 updated");
  });

  it("says what a person did on GitHub, and by whom when GitHub named them", () => {
    expect(
      pullRequestRowText(row("state_changed", { from: "draft", to: "closed", actor: "octo" })),
    ).toBe("Pull request #8 closed by octo");
    expect(
      pullRequestRowText(row("state_changed", { from: "open", to: "merged", actor: "lead" })),
    ).toBe("Pull request #8 merged by lead");
    expect(
      pullRequestRowText(row("state_changed", { from: "draft", to: "closed", actor: "unknown" })),
    ).toBe("Pull request #8 closed");
    expect(
      pullRequestRowText(row("state_changed", { from: "draft", to: "open", actor: "octo" })),
    ).toBe("Pull request #8 marked ready for review by octo");
    expect(
      pullRequestRowText(row("state_changed", { from: "closed", to: "open", actor: "octo" })),
    ).toBe("Pull request #8 reopened by octo");
    expect(pullRequestRowText(row("state_changed", { from: "open", to: "draft", actor: "" }))).toBe(
      "Pull request #8 converted to a draft",
    );
    expect(
      pullRequestRowText(row("state_changed", { from: "merged", to: "draft", actor: "octo" })),
    ).toBe("Pull request #8 reopened as a draft by octo");
  });

  it("never shows the event's own name, even without the change's facts", () => {
    const text = pullRequestRowText(row("state_changed"));
    expect(text).toBe("Pull request #8 changed on GitHub");
    expect(text).not.toContain("state_changed");
  });
});
