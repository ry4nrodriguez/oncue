import { expect, type Page } from "@playwright/test";

/**
 * Home starts with no repository chosen and refuses to send without one, so a
 * lane that starts a session picks one first: the one named, or the first
 * listed. A no-op when the control already names it.
 */
export async function chooseRepository(page: Page, fullName?: string): Promise<void> {
  const picker = page.getByTestId("repository-picker");
  await expect(picker).toBeVisible({ timeout: 15_000 });
  const label = (await picker.getAttribute("aria-label")) ?? "";
  const chosen =
    fullName === undefined
      ? label.startsWith("Repository: ")
      : label.startsWith(`Repository: ${fullName}.`);
  if (chosen) {
    return;
  }
  await picker.click();
  const panel = page.getByTestId("repository-panel");
  const row =
    fullName === undefined
      ? panel.getByRole("menuitemradio").first()
      : panel.getByRole("menuitemradio", { name: fullName, exact: true });
  await row.click();
  // The panel stays open on the branch row after a choice; a lane that wants
  // the usual branch closes it.
  if (await panel.isVisible()) {
    await page.keyboard.press("Escape");
  }
  await expect(panel).toBeHidden();
  await expect(picker).toHaveAttribute(
    "aria-label",
    fullName === undefined
      ? /^Repository: /
      : new RegExp(`^Repository: ${escapeRegExp(fullName)}\\.`),
  );
}

/**
 * Sends Home's first message on a chosen repository and waits for the
 * session's page. The page is already on Home, signed in.
 */
export async function startFromHome(
  page: Page,
  text: string,
  options: { readonly repository?: string } = {},
): Promise<void> {
  const composer = page.getByRole("textbox", { name: "Message" });
  await expect(composer).toBeVisible({ timeout: 30_000 });
  await chooseRepository(page, options.repository);
  await composer.fill(text);
  await page.getByRole("button", { name: "Send message" }).click();
  await page.waitForURL(/\/sessions\/[^/]+$/, { timeout: 30_000 });
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
