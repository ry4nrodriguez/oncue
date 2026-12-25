import { expect, type Page, test } from "@playwright/test";
import { DOUBLE_MODAL_PAIR, existingIdsFor, seedStatements } from "../scripts/seed-local";
import { DOUBLE_WORKSPACES } from "../worker/test/notion-double";
import { scan } from "./a11y-scan";
import { chooseRepository } from "./home";
import { devVars } from "./lane-auth";
import { queryD1, queryD1Batch } from "./local-d1";
import {
  NOTION_DOUBLE_ORIGIN,
  type RunningNotionDouble,
  startNotionDouble,
} from "./notion-double-server";
import { DEV_SUBJECT } from "./setup-local-auth.mjs";

/**
 * Settings, Connections, end to end in a real browser: the real Worker signs
 * in to the Notion double through its consent page, stores the grant, tests
 * it, replaces it on Reconnect, and revokes it on Disconnect. Nothing here
 * reaches Notion; `/__calls` proves the double answered.
 *
 * It uses the `pnpm dev` subject, which no other test connects anything for,
 * and leaves it with no connection.
 */

test.describe.configure({ mode: "serial" });

const CONNECTIONS = "/settings/connections";

async function signIn(page: Page): Promise<void> {
  await page.goto(`/dev/sign-in?as=${DEV_SUBJECT}&to=${CONNECTIONS}`);
  await expect(page.getByRole("heading", { name: "Connections" })).toBeVisible({ timeout: 20_000 });
}

/** Leaves the subject with no Notion connection, whatever an earlier run left. */
async function disconnectAll(page: Page): Promise<void> {
  const listed = await page.request.get("/api/connections");
  expect(listed.status()).toBe(200);
  const body = (await listed.json()) as { connections: { connectionId: string }[] };
  for (const row of body.connections) {
    const removed = await page.request.delete(`/api/connections/${row.connectionId}`);
    expect([200, 404]).toContain(removed.status());
  }
}

/** Chooses a workspace on the double's consent page and waits to land back on Settings. */
async function consent(page: Page, choice: string): Promise<void> {
  await page.waitForURL(`${NOTION_DOUBLE_ORIGIN}/authorize?**`);
  await page.getByRole("button", { name: choice }).click();
  await page.waitForURL(`**${CONNECTIONS}`);
}

let double: RunningNotionDouble | null = null;

/** The dev subject's rows, as `pnpm dev` writes them, since Playwright's own server seeds nothing. */
async function seedDevWorkspace(): Promise<void> {
  const keyringSecret = devVars().get("ONCUE_BROKER_KEYRING");
  if (keyringSecret === undefined) {
    throw new Error(
      "apps/web/.dev.vars has no keyring; run `node apps/web/e2e/setup-local-auth.mjs`",
    );
  }
  await queryD1Batch(
    await seedStatements({
      subject: DEV_SUBJECT,
      keyringSecret,
      modalPair: DOUBLE_MODAL_PAIR,
      modalWorkspaceName: "oncue-local-double",
      existing: await existingIdsFor(DEV_SUBJECT, queryD1),
    }),
  );
}

test.beforeAll(async () => {
  double = await startNotionDouble();
  await double.reset();
  await seedDevWorkspace();
});

test.afterAll(async () => {
  await double?.close();
});

test("connect, test, reconnect, decline, and disconnect Notion against the double", async ({
  page,
}) => {
  await signIn(page);
  await disconnectAll(page);
  await page.reload();
  const notion = page.getByRole("region", { name: "Notion" });
  await expect(notion.getByRole("button", { name: "Connect", exact: true })).toBeVisible();
  await scan(page, "connections, not connected");

  // Connect: the Worker's sign-in, the double's consent page, and back.
  await notion.getByRole("button", { name: "Connect", exact: true }).click();
  await consent(page, `Allow ${DOUBLE_WORKSPACES[0].name}`);
  await expect(page.getByRole("status")).toHaveText("Notion connected.");
  // The finish value is spent and gone from the address.
  expect(new URL(page.url()).hash).toBe("");
  await expect(notion.getByText(DOUBLE_WORKSPACES[0].name)).toBeVisible();
  await expect(notion.getByText(/Reconnect by/)).toBeVisible();
  await scan(page, "connections, connected");

  // Test asks the double for its tools.
  const label = `the Notion connection ${DOUBLE_WORKSPACES[0].name}`;
  await notion.getByRole("button", { name: `Test ${label}` }).click();
  await expect(page.getByRole("status")).toContainText("Every tool OnCue uses is there");

  // Reconnect to the same workspace replaces the grant in place: still one row.
  await notion.getByRole("button", { name: `Reconnect ${label}` }).click();
  await consent(page, `Allow ${DOUBLE_WORKSPACES[0].name}`);
  await expect(page.getByRole("status")).toHaveText("Notion connected.");
  await expect(notion.getByRole("button", { name: /^Disconnect/ })).toHaveCount(1);

  // Declining on the consent page stores nothing and says so.
  await notion.getByRole("button", { name: `Reconnect ${label}` }).click();
  await consent(page, "Decline");
  await expect(page.getByRole("alert")).toContainText("Notion was not connected");
  await expect(notion.getByRole("button", { name: /^Disconnect/ })).toHaveCount(1);

  // Disconnect revokes at the double and brings Connect back.
  await notion.getByRole("button", { name: `Disconnect ${label}` }).click();
  const dialog = page.getByTestId("disconnect-dialog");
  await dialog.getByRole("button", { name: "Disconnect" }).click();
  await expect(page.getByRole("status")).toContainText(
    "Notion confirmed OnCue's access is removed",
  );
  await expect(notion.getByRole("button", { name: "Connect", exact: true })).toBeVisible();

  // The double answered every step, and OnCue never asked for a tool it does not offer.
  const calls = (await (await page.request.get(`${NOTION_DOUBLE_ORIGIN}/__calls`)).json()) as {
    calls: { path: string; mcpMethod?: string; tool?: string }[];
  };
  const paths = calls.calls.map((call) => call.path);
  expect(paths).toContain("/token");
  expect(calls.calls.some((call) => call.mcpMethod === "tools/list")).toBe(true);
  expect(calls.calls.filter((call) => call.mcpMethod === "tools/call")).toEqual([]);
});

test("a finish value replayed after use, or made up, ends without storing anything", async ({
  page,
}) => {
  await signIn(page);
  await page.goto(`${CONNECTIONS}#flow=tcf_made_up&finish=not_a_real_value`);
  await expect(page.getByRole("alert")).toHaveText("This sign-in has ended. Start again.");
  expect(new URL(page.url()).hash).toBe("");
  await expect(
    page
      .getByRole("region", { name: "Notion" })
      .getByRole("button", { name: "Connect", exact: true }),
  ).toBeVisible();
});

test("a connection picked on Home becomes the repository's default, and a session's composer turns it off", async ({
  page,
}) => {
  // Connecting, Home, and a session's first load share one budget.
  test.setTimeout(120_000);
  await signIn(page);
  await disconnectAll(page);
  await page.reload();
  const notion = page.getByRole("region", { name: "Notion" });
  await notion.getByRole("button", { name: "Connect", exact: true }).click();
  await consent(page, `Allow ${DOUBLE_WORKSPACES[0].name}`);
  await expect(page.getByRole("status")).toHaveText("Notion connected.");
  const label = `Notion · ${DOUBLE_WORKSPACES[0].name}`;
  const listed = (await (await page.request.get("/api/connections")).json()) as {
    connections: { connectionId: string }[];
  };
  const connectionId = listed.connections[0]?.connectionId ?? "";
  expect(connectionId).toMatch(/^[A-Za-z0-9_-]+$/);
  const defaultRows = () =>
    queryD1<{ connection_id: string }>(
      `SELECT connection_id FROM repository_tool_default WHERE connection_id = '${connectionId}'`,
    );

  // Home: off until picked, then picked and kept as the repository's default.
  await page.goto("/");
  await chooseRepository(page, "acme/widgets");
  await page.getByRole("button", { name: "Add" }).click();
  const group = page.getByRole("group", { name: "Connections" });
  const row = group.getByRole("menuitemcheckbox", { name: new RegExp(`^${label}`) });
  await expect(row).toHaveAttribute("aria-checked", "false");
  await row.click();
  await expect(row).toHaveAttribute("aria-checked", "true");
  const keep = group.getByRole("menuitemcheckbox", { name: /Turn on for new sessions/ });
  await keep.click();
  await expect(keep).toHaveAttribute("aria-checked", "true");
  await scan(page, "home, connections in the add menu");
  await page.keyboard.press("Escape");
  const chips = page.getByRole("list", { name: "Connections in this session" });
  await expect(chips.getByText(label)).toBeVisible();
  await expect.poll(async () => (await defaultRows()).length).toBe(1);

  // A fresh visit to Home starts from the repository's default.
  await page.goto("/");
  await chooseRepository(page, "acme/widgets");
  await expect(chips.getByText(label)).toBeVisible();

  // The create request carries a choice, checked in the Worker. A start from
  // Home also needs the GitHub, provider, and controller doubles, which only
  // the lanes that own their ports may run, so this one creates directly.
  const keys = (await (await page.request.get("/api/model-connections")).json()) as {
    connections: { connectionId: string; status: string }[];
  };
  const modelConnectionId = keys.connections.find((key) => key.status === "active")?.connectionId;
  const refusedId = crypto.randomUUID();
  const createdId = crypto.randomUUID();
  const refused = await page.request.post("/api/sessions", {
    data: {
      modelConnectionId,
      commandId: refusedId,
      instruction: { messageId: refusedId, text: "Read the roadmap page", attachments: [] },
      connections: [{ connectionId: "tc_not_ours", access: "read" }],
    },
  });
  expect(refused.status()).toBe(400);
  expect(await refused.json()).toEqual({ error: "invalid_request", reason: "connections" });
  const created = await page.request.post("/api/sessions", {
    data: {
      modelConnectionId,
      commandId: createdId,
      instruction: { messageId: createdId, text: "Read the roadmap page", attachments: [] },
      connections: [{ connectionId, access: "read" }],
    },
  });
  expect(created.ok()).toBe(true);
  const { sessionId } = (await created.json()) as { sessionId: string };
  const held = async () =>
    (
      (await (await page.request.get(`/api/sessions/${sessionId}/connections`)).json()) as {
        connections: { connectionId: string }[];
      }
    ).connections.map((choice) => choice.connectionId);
  expect(await held()).toEqual([connectionId]);
  await page.goto(`/sessions/${sessionId}`);

  // The session's composer shows it and turns it off at the session.
  await page.getByRole("button", { name: `Turn off ${label}` }).click();
  await expect(page.getByRole("list", { name: "Connections in this session" })).toBeHidden();
  await expect.poll(held).toEqual([]);

  // Disconnecting removes the repository's default with the grant.
  await disconnectAll(page);
  expect(await defaultRows()).toEqual([]);
  const deleted = await page.request.delete(`/api/sessions/${sessionId}`);
  expect(deleted.ok()).toBe(true);
});
