import { mkdirSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { expect, type Page, test } from "@playwright/test";
import { DOUBLE_MODAL_PAIR, existingIdsFor, seedStatements } from "../scripts/seed-local";
import { deriveWorkspaceId } from "../worker/auth/register";
import { BROWSE_CAPTION } from "../worker/test/provider-double";
import { scan } from "./a11y-scan";
import { appOrigin } from "./app-origin";
import { cascadeDelete } from "./cascade-delete";
import { devGitHubSeed } from "./dev-github-world";
import { startGitHubDouble } from "./github-double-server";
import { startFromHome } from "./home";
import { devVars } from "./lane-auth";
import { queryD1, queryD1Batch } from "./local-d1";
import {
  PROVIDER_DOUBLE_ORIGIN,
  type RecordedDoubleCall,
  startProviderDouble,
} from "./provider-double-server";
import { startControllerDouble } from "./sandbox-controller-double";
import { DEV_SUBJECT } from "./setup-local-auth.mjs";

/**
 * The agent's browser, end to end: the real Worker, session object, bridge,
 * OpenCode, browser host, and a real headless Chromium, with the provider
 * double's `[double: browse]` script opening a page this file serves on
 * loopback, reading it, and taking a picture. The picture reaches the model as
 * an image, the page's words reach it labelled untrusted, and the timeline
 * draws the picture from the owner-only image route.
 */

const SHOTS = fileURLToPath(new URL("../test-results/screenshots/browser/", import.meta.url));

/** A real sandbox start, a real OpenCode, and a real Chromium, with room to spare. */
const PICTURE_MS = 180_000;

const LANE_TITLE = "Browser,";

const PAGE_WORDS = "Orchard checkout, step two";

test.describe.configure({ mode: "serial" });

let closers: Array<() => Promise<void>> = [];
let siteUrl = "";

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
  const workspaceId = await deriveWorkspaceId(DEV_SUBJECT);
  await cascadeDelete(
    [
      {
        table: "session_index",
        where: `workspace_id = '${workspaceId}' AND title LIKE '${LANE_TITLE}%'`,
      },
    ],
    queryD1Batch,
  );
}

/** A page with words and colour enough to tell a real picture from a blank one. */
function startSite(): Promise<{ readonly server: Server; readonly url: string }> {
  const server = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    response.end(
      `<!doctype html><title>Orchard</title><body style="background:#1f6f43;color:#fff;font:32px sans-serif"><h1>${PAGE_WORDS}</h1><button>Pay now</button></body>`,
    );
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo;
      resolve({ server, url: `http://127.0.0.1:${port}/checkout` });
    });
  });
}

async function providerCalls(): Promise<RecordedDoubleCall[]> {
  const answer = await fetch(`${PROVIDER_DOUBLE_ORIGIN}/__calls`);
  return ((await answer.json()) as { calls: RecordedDoubleCall[] }).calls;
}

test.beforeAll(async () => {
  if (process.env.ONCUE_DEV_CHROMIUM_BIN === undefined) {
    throw new Error(
      "no chrome-headless-shell for the agent's browser: run `pnpm --filter @oncue/web exec playwright install chromium`, or name one in ONCUE_DEV_CHROMIUM_BIN",
    );
  }
  const origin = await appOrigin();
  const github = await startGitHubDouble(undefined, origin);
  await github.setState(devGitHubSeed());
  const model = await startProviderDouble();
  await model.setMode("ok");
  const controller = await startControllerDouble({ controlPlaneOrigin: origin });
  const served = await startSite();
  siteUrl = served.url;
  closers = [
    () => github.close(),
    () => model.close(),
    () => controller.close(),
    () => new Promise<void>((resolve) => served.server.close(() => resolve())),
  ];
  await seedDevWorkspace();
});

test.afterAll(async () => {
  for (const close of closers) {
    await close();
  }
});

async function shoot(page: Page, name: string): Promise<void> {
  mkdirSync(SHOTS, { recursive: true });
  for (const theme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme: theme });
    await page.screenshot({ path: `${SHOTS}${name}-${theme}.png` });
  }
  await page.emulateMedia({ colorScheme: "light" });
}

test("the agent opens a page, reads it as untrusted, and its picture shows on the timeline", async ({
  page,
}) => {
  test.setTimeout(PICTURE_MS + 60_000);
  const before = await providerCalls();
  await page.goto(`/dev/sign-in?as=${DEV_SUBJECT}`);
  await startFromHome(
    page,
    `${LANE_TITLE} check the checkout page at ${siteUrl} [double: browse] ${Date.now().toString(36)}`,
  );
  const sessionId = new URL(page.url()).pathname.split("/").at(-1) as string;

  // The finished turn keeps its picture outside the fold, captioned by the call.
  const row = page.getByTestId("row-screenshot");
  await expect(row).toBeVisible({ timeout: PICTURE_MS });
  await expect(row.getByTestId("screenshot-caption")).toHaveText(BROWSE_CAPTION);
  const image = row.getByRole("img");
  await expect(image).toHaveAttribute(
    "src",
    new RegExp(`^/api/sessions/${sessionId}/artifacts/[^/]+/image$`),
  );
  await expect
    .poll(() => image.evaluate((element) => (element as HTMLImageElement).naturalWidth), {
      timeout: 30_000,
    })
    .toBeGreaterThan(0);

  // The route serves the owner a JPEG that can neither run nor be embedded elsewhere.
  const src = (await image.getAttribute("src")) as string;
  const answer = await page.request.get(src);
  expect(answer.status()).toBe(200);
  expect(answer.headers()["content-type"]).toBe("image/jpeg");
  expect(answer.headers()["x-content-type-options"]).toBe("nosniff");
  expect(answer.headers()["content-security-policy"]).toBe("sandbox; default-src 'none'");
  const bytes = await answer.body();
  expect([...bytes.subarray(0, 3)]).toEqual([0xff, 0xd8, 0xff]);

  // Signed out, the picture is refused.
  const stranger = await page.context().browser()?.newContext();
  const refused = await stranger?.request.get(new URL(src, page.url()).toString());
  expect(refused?.status()).toBe(401);
  await stranger?.close();

  // The model saw the picture as an image, and the page's words labelled untrusted.
  const during = (await providerCalls()).slice(before.length);
  expect(during.reduce((total, call) => total + call.images, 0)).toBeGreaterThan(0);
  const pages = during.reduce(
    (total, call) => ({
      opened: total.opened + call.pageBlocks.opened,
      closed: total.closed + call.pageBlocks.closed,
    }),
    { opened: 0, closed: 0 },
  );
  expect(pages.opened).toBeGreaterThan(0);
  expect(pages.closed).toBe(pages.opened);

  await shoot(page, "timeline-picture");
  expect(await scan(page, "a picture from the agent's browser")).toEqual([]);

  // Full size, and back.
  await row.getByRole("button", { name: `View ${BROWSE_CAPTION}` }).click();
  const viewer = page.getByTestId("attachment-viewer");
  await expect(viewer.getByRole("img")).toHaveAttribute("src", src);
  await shoot(page, "picture-full-size");
  await page.keyboard.press("Escape");
  await expect(viewer).toHaveCount(0);
});
