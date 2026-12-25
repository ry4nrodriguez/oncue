import { describe, expect, it } from "vitest";
import {
  cleanTitle,
  MAX_TITLE_CHARS,
  type NotificationFacts,
  pushPayload,
  webhookBody,
} from "./payload";

const FACTS: NotificationFacts = {
  kind: "needs_you",
  state: "question",
  title: "Fix the login bug",
  link: "https://oncue.example.com/sessions/ses_1",
};

describe("pushPayload", () => {
  it("carries exactly a title, a state, and a link", () => {
    const decoded = JSON.parse(pushPayload(FACTS)) as Record<string, unknown>;
    expect(Object.keys(decoded).sort()).toEqual(["link", "state", "title"]);
    expect(decoded).toEqual({ title: FACTS.title, state: "question", link: FACTS.link });
  });

  it("drops anything else a caller tries to pass along", () => {
    const smuggled = {
      ...FACTS,
      command: "cat .env",
      output: "AWS_SECRET_ACCESS_KEY=abc",
      files: ["src/secret.ts"],
      secretNames: ["STRIPE_KEY"],
    } as NotificationFacts;
    const text = pushPayload(smuggled);
    expect(Object.keys(JSON.parse(text) as object).sort()).toEqual(["link", "state", "title"]);
    for (const forbidden of ["cat .env", "AWS_SECRET", "src/secret.ts", "STRIPE_KEY"]) {
      expect(text).not.toContain(forbidden);
    }
  });
});

describe("webhookBody", () => {
  it("names the delivery and the session's title, state, and link, and a line for chat tools", () => {
    const body = JSON.parse(webhookBody(FACTS, "ses_1:42", "2026-11-21T00:00:00.000Z")) as Record<
      string,
      unknown
    >;
    expect(Object.keys(body).sort()).toEqual(["id", "occurredAt", "session", "text", "type"]);
    expect(body.type).toBe("session.needs_you");
    expect(body.id).toBe("ses_1:42");
    expect(body.session).toEqual({ title: FACTS.title, state: "question", link: FACTS.link });
    expect(body.text).toBe(`Fix the login bug asked you a question: ${FACTS.link}`);
  });

  it("types finished and test deliveries", () => {
    const finished = JSON.parse(
      webhookBody({ ...FACTS, kind: "finished", state: "verified" }, "a", "b"),
    ) as { type: string };
    const test = JSON.parse(webhookBody({ ...FACTS, kind: "test", state: "test" }, "a", "b")) as {
      type: string;
    };
    expect(finished.type).toBe("session.finished");
    expect(test.type).toBe("test");
  });

  it("escapes markup in the title so a chat tool cannot read a mention or a link into it", () => {
    const body = JSON.parse(
      webhookBody({ ...FACTS, title: "<!channel> & <https://evil|click>" }, "a", "b"),
    ) as { text: string; session: { title: string } };
    expect(body.text.startsWith("&lt;!channel&gt; &amp; &lt;https://evil|click&gt;")).toBe(true);
    expect(body.session.title).toBe("<!channel> & <https://evil|click>");
  });
});

describe("cleanTitle", () => {
  it("names an untitled session", () => {
    expect(cleanTitle(null)).toBe("Untitled session");
    expect(cleanTitle("   \n\t ")).toBe("Untitled session");
  });

  it("flattens control characters and bounds the length", () => {
    expect(cleanTitle("one\ntwo\u0007three")).toBe("one two three");
    const long = cleanTitle("x".repeat(500));
    expect(long).toHaveLength(MAX_TITLE_CHARS);
    expect(long.endsWith("…")).toBe(true);
    expect(cleanTitle("short")).toBe("short");
  });
});
