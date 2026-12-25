// The sandbox row once the harness passes its health check (`runtime.ready`,
// record 04). Lives outside the spec because Biome forbids exports from tests.

import { RUNTIME_CATALOG, type RuntimeId } from "@oncue/protocol";
import type { Locator } from "@playwright/test";
import { expect } from "@playwright/test";

/**
 * Waits for the sandbox row to say the sandbox is ready, then reads the step
 * that names the runtime: the version the harness reports itself, so a local
 * binary off the pin fails here first. The row sits inside its message's
 * closed fold and lists its steps only when opened, so this opens both to
 * read the step and puts them back as they were.
 *
 * The timeline draws the row again when its turn starts or ends, which closes
 * it, so each step asks for the state it needs and tries again; a second
 * click made blind would open a row that had just been redrawn closed.
 */
export async function expectRuntimeReady(
  row: Locator,
  harness: RuntimeId = "opencode",
): Promise<void> {
  await expect(row).toContainText("Sandbox ready", { timeout: 90_000 });

  const fold = row.locator("xpath=ancestor::*[@data-testid='row-worked'][1]");
  const foldTrigger = fold.getByTestId("worked-trigger");
  const trigger = row.getByRole("button").first();
  const steps = row.getByTestId("action-steps");
  // A turn's row shows a short list of steps until asked for all of them.
  const all = row.getByTestId("sandbox-steps-toggle");
  const foldIsClosed = async () =>
    (await fold.count()) > 0 && (await fold.getAttribute("data-open")) !== "true";

  const openedFold = await foldIsClosed();
  if (openedFold) {
    await expect(async () => {
      if (await foldIsClosed()) {
        await foldTrigger.click();
      }
      await expect(fold).toHaveAttribute("data-open", "true", { timeout: 2_000 });
    }).toPass({ timeout: 15_000 });
  }
  const openedRow = !(await steps.isVisible());

  await expect(async () => {
    if (await foldIsClosed()) {
      await foldTrigger.click();
    }
    if (!(await steps.isVisible())) {
      await trigger.click();
    }
    if ((await all.count()) > 0 && ((await all.textContent()) ?? "").startsWith("Show all")) {
      await all.click();
    }
    await expect(steps).toContainText(
      `${harness} ${RUNTIME_CATALOG[harness].pinnedVersion} is ready`,
      { timeout: 2_000 },
    );
  }).toPass({ timeout: 30_000 });

  if (openedRow) {
    await expect(async () => {
      if (await steps.isVisible()) {
        await trigger.click();
      }
      await expect(steps).toBeHidden({ timeout: 2_000 });
    }).toPass({ timeout: 15_000 });
  }
  if (openedFold) {
    await expect(async () => {
      if ((await fold.count()) > 0 && (await fold.getAttribute("data-open")) === "true") {
        await foldTrigger.click();
      }
      await expect(fold).toHaveAttribute("data-open", "false", { timeout: 2_000 });
    }).toPass({ timeout: 15_000 });
  }
}
