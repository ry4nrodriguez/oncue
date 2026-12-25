import { expect, type Page } from "@playwright/test";

/**
 * Everything done for a message (tool rows, the sandbox's steps, commits,
 * activity groups) sits behind that message's closed "Working" / "Worked"
 * line. A lane that reads or clicks those rows opens the folds first: every
 * one on the page that has rows, or only the last with `{ last: true }`.
 * A fold that is already open is left alone, so calling this again after more
 * work arrives opens only what is new.
 */
export async function openWorked(
  page: Page,
  options: { readonly last?: boolean } = {},
): Promise<void> {
  const closed = page.locator(
    "[data-testid='row-worked'][data-open='false']:has([data-testid='worked-trigger'])",
  );
  if (options.last === true) {
    const fold = page
      .locator("[data-testid='row-worked']:has([data-testid='worked-trigger'])")
      .last();
    await expect(fold).toBeVisible({ timeout: 15_000 });
    if ((await fold.getAttribute("data-open")) !== "true") {
      await fold.getByTestId("worked-trigger").click();
    }
    await expect(fold).toHaveAttribute("data-open", "true");
    return;
  }
  // Opening one removes it from the closed set, so always take the first.
  for (let guard = 0; guard < 50 && (await closed.count()) > 0; guard += 1) {
    await closed.first().getByTestId("worked-trigger").click();
  }
  await expect(closed).toHaveCount(0);
}
