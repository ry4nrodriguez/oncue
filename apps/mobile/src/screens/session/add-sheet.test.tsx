import { describe, expect, it } from "@jest/globals";
import { DEFAULT_POLICY, type SessionPolicy } from "@oncue/client";
import type { SessionView } from "@oncue/protocol";
import { fireEvent, render, screen, waitFor } from "@testing-library/react-native";
import type { SessionAction } from "../../actions/session-commands";
import type { SessionActions } from "../../actions/use-session-actions";
import type { PhoneApi } from "../../api/request";
import { fixture, viewOf } from "../../timeline/fixtures.test-helper";
import type { Pickers } from "../new-session/pickers";
import type { Attachments, PickedFile } from "./Attachments";
import { SessionAddMenu, sessionApprovalMode } from "./SessionAddMenu";

const POLICY: SessionPolicy = {
  version: 3,
  commit: "auto",
  push: "manual",
  pullRequest: "manual",
  planApproval: "proceed",
  fileEdits: "allowed",
  agentPush: "ask",
};

function withPolicy(view: SessionView, policy: SessionPolicy | null): SessionView {
  return { ...view, policy: { ...view.policy, current: policy } };
}

function fakeApi(defaultMode: "ask" | "always") {
  const seen: { path: string; body: unknown }[] = [];
  const settings = { defaultMode, rules: [] };
  const api: PhoneApi = {
    request: (async (path: string, init?: { body?: unknown }) => {
      seen.push({ path, body: init?.body ?? null });
      return { kind: "answered" as const, status: 200, body: settings };
    }) as never,
    requestRaw: async () => ({ kind: "unreachable" }),
  };
  return { api, seen };
}

function fakeActions() {
  const sent: SessionAction[] = [];
  const actions = {
    send: (action: SessionAction) => sent.push(action),
  } as unknown as SessionActions;
  return { actions, sent };
}

function fakeAttachments() {
  const added: PickedFile[] = [];
  const attachments = {
    list: [],
    room: 5,
    add: (files: readonly PickedFile[]) => added.push(...files),
    remove: () => undefined,
    clear: () => undefined,
    ready: true,
    refs: [],
  } as Attachments;
  return { attachments, added };
}

const PHOTO: PickedFile = { uri: "file:///p.jpg", name: "p.jpg", kind: "image" };

const PICKERS: Pickers = {
  camera: async () => ({ kind: "picked", files: [{ ...PHOTO, kind: "image", size: 1 }] }),
  photos: async () => ({ kind: "picked", files: [{ ...PHOTO, kind: "image", size: 1 }] }),
  files: async () => ({
    kind: "picked",
    files: [{ uri: "file:///r.pdf", name: "r.pdf", kind: "file", size: 1 }],
  }),
};

async function show(options: {
  readonly runtime?: string | null;
  readonly policy?: SessionPolicy | null;
  readonly defaultMode?: "ask" | "always";
}) {
  const view = withPolicy(
    viewOf(fixture("good-stream", 16)),
    options.policy === undefined ? POLICY : options.policy,
  );
  const { api, seen } = fakeApi(options.defaultMode ?? "ask");
  const { actions, sent } = fakeActions();
  const { attachments, added } = fakeAttachments();
  const closed: string[] = [];
  await render(
    <SessionAddMenu
      open
      onClose={() => closed.push("closed")}
      composerTop={700}
      sessionId="sess_1"
      view={view}
      actions={actions}
      api={api}
      runtime={options.runtime === undefined ? "opencode" : options.runtime}
      attachments={attachments}
      pickers={PICKERS}
      onProblem={() => undefined}
    />,
  );
  return { seen, sent, added, closed };
}

describe("a session's Add", () => {
  it("is the new-session screen's sheet: camera, photos, files, approvals, and pushes", async () => {
    await show({});
    for (const label of ["Camera", "Photos", "Files"]) {
      expect(screen.getByRole("menuitem", { name: label })).toBeTruthy();
    }
    await waitFor(() =>
      expect(screen.getByRole("menuitem", { name: "Approvals, Ask each time" })).toBeTruthy(),
    );
    expect(screen.getByRole("menuitem", { name: "Pushes, Ask first" })).toBeTruthy();
  });

  it("adds what a picker returns to this message and closes", async () => {
    const { added, closed } = await show({});
    await fireEvent.press(screen.getByRole("menuitem", { name: "Files" }));
    await waitFor(() =>
      expect(added).toEqual([{ uri: "file:///r.pdf", name: "r.pdf", kind: "file", size: 1 }]),
    );
    expect(closed).toEqual(["closed"]);
  });

  it("changes this session's approvals and saves the workspace's half", async () => {
    const { sent, seen } = await show({});
    await waitFor(() =>
      expect(screen.getByRole("menuitem", { name: "Approvals, Ask each time" })).toBeTruthy(),
    );
    await fireEvent.press(screen.getByRole("menuitem", { name: "Approvals, Ask each time" }));
    await fireEvent.press(screen.getByRole("menuitem", { name: /^Always allow/ }));
    expect(sent.map((action) => action.key)).toEqual(["approval-mode:always"]);
    await waitFor(() =>
      expect(seen.some((call) => call.path === "/api/approval-settings/default")).toBe(true),
    );
  });

  it("changes this session's push level at the policy's version", async () => {
    const { sent } = await show({});
    await fireEvent.press(screen.getByRole("menuitem", { name: "Pushes, Ask first" }));
    await fireEvent.press(screen.getByRole("menuitem", { name: "Do it itself" }));
    expect(sent).toHaveLength(1);
    expect(sent[0]?.key).toContain('"policyVersion":3');
  });

  it("offers no approvals for a harness whose gate never asks", async () => {
    await show({ runtime: "codex" });
    expect(screen.queryByRole("menuitem", { name: /^Approvals/ })).toBeNull();
  });

  it("changes the push level of a session with no policy event yet, from the default", async () => {
    const { sent, closed } = await show({ policy: null });
    const pushes = screen.getByRole("menuitem", { name: "Pushes, Ask first" });
    expect(pushes.props.accessibilityState?.disabled ?? false).toBe(false);
    await fireEvent.press(pushes);
    await fireEvent.press(screen.getByRole("menuitem", { name: "Do it itself" }));
    expect(closed).toEqual(["closed"]);
    expect(sent).toHaveLength(1);
    // The web's rail writes the same change at the default policy's version.
    expect(sent[0]?.build("cmd_1")).toEqual({
      type: "policy.set",
      commandId: "cmd_1",
      runId: null,
      expected: { scope: "session", state: "active" },
      payload: {
        action: "set",
        policyVersion: DEFAULT_POLICY.version,
        commit: "auto",
        push: "auto",
        pullRequest: "auto_after_verification",
        agentPush: "ask",
      },
    });
  });

  it("sends nothing for the default level on a session with no policy event yet", async () => {
    const { sent } = await show({ policy: null });
    await fireEvent.press(screen.getByRole("menuitem", { name: "Pushes, Ask first" }));
    await fireEvent.press(screen.getByRole("menuitem", { name: "Ask first" }));
    expect(sent.map((action) => action.build("cmd_1"))).toEqual([null]);
  });
});

describe("the session's approvals mode", () => {
  it("is the workspace's always, else the session's choice, and unknown before the workspace is read", () => {
    expect(sessionApprovalMode("session", null)).toBeNull();
    expect(sessionApprovalMode("session", "always")).toBe("always");
    expect(sessionApprovalMode("session", "ask")).toBe("session");
    expect(sessionApprovalMode(null, "ask")).toBe("ask");
    expect(sessionApprovalMode("always", "ask")).toBe("ask");
  });
});
