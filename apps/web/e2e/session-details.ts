import { expect, type Page } from "@playwright/test";

/**
 * A chat opens with the session details closed, so a lane that reads or
 * clicks them opens them first. The header's button says whether they are
 * open (`aria-pressed`), so this is a no-op when they already are. The name
 * is kept from when the details were pinned, for the lanes that call it.
 */
export async function pinSessionDetails(page: Page): Promise<void> {
  const toggle = page.getByTestId("rail-toggle");
  const rail = page.getByTestId("context-rail");
  await expect(toggle).toBeVisible({ timeout: 15_000 });
  if ((await toggle.getAttribute("aria-pressed")) !== "true") {
    await toggle.click();
  }
  await expect(rail).toBeVisible();
}

/**
 * Brings the side panel's Modal tab to the front, where the sandbox's state
 * and its actions live: from the tab if it is open, else from the panel's list
 * of views or its "+", opening the panel first when it is closed.
 */
export async function openModalPanel(page: Page): Promise<void> {
  await openPanelTab(page, { tab: "modal", label: "Modal", pane: "panel-modal" });
}

/**
 * Brings one of the side panel's tabs to the front the way `openModalPanel`
 * does: `tab` is its id in the panel's test ids, `label` its name in the "+"
 * menu, and `pane` the test id of what it shows.
 */
export async function openPanelTab(
  page: Page,
  { tab: name, label, pane: paneId }: { tab: string; label: string; pane: string },
): Promise<void> {
  const pane = page.getByTestId(paneId);
  if (await pane.isVisible()) {
    return;
  }
  const panel = page.getByTestId("session-panel");
  if (!(await panel.isVisible())) {
    // By its test id: its name also says the sandbox's state while one is up.
    await page.getByTestId("panel-toggle").click();
    await expect(panel).toBeVisible();
  }
  const tab = page.getByTestId(`panel-tab-${name}`);
  const launch = page.getByTestId(`panel-open-${name}`);
  if (await tab.isVisible()) {
    await tab.click();
  } else if (await launch.isVisible()) {
    await launch.click();
  } else {
    await page.getByRole("button", { name: "Open another tab" }).click();
    await page.getByRole("menuitem", { name: label }).click();
  }
  await expect(pane).toBeVisible();
}
