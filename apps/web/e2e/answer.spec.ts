import { expect, type Locator, type Page, test } from "@playwright/test";
import { scan } from "./a11y-scan";

/**
 * How an agent's Markdown reads (record 13, "Answers"), in a real browser
 * through `/dev/session?fixture=answer`. The look comes from a stylesheet and
 * from utility classes generated out of the renderer's build, neither of which
 * jsdom draws, so only computed styles can say a list has its markers or a
 * heading its size.
 */

const TRANSPARENT = "rgba(0, 0, 0, 0)";

async function styleOf(target: Locator, property: string): Promise<string> {
  return target.evaluate(
    (element, name) => getComputedStyle(element).getPropertyValue(name),
    property,
  );
}

async function openAnswer(page: Page, theme: "light" | "dark" = "light"): Promise<Locator> {
  await page.addInitScript((chosen) => {
    window.localStorage.setItem("oncue.theme", chosen);
  }, theme);
  await page.goto("/dev/session?fixture=answer");
  const answer = page.getByTestId("row-message-assistant").locator(".answer");
  await expect(answer).toBeVisible();
  return answer;
}

test("an answer's text is set at the composer's size, with room between its blocks", async ({
  page,
}) => {
  const answer = await openAnswer(page);
  expect(await styleOf(answer, "font-size")).toBe("15px");
  expect(await styleOf(answer, "line-height")).toBe("24px");

  // Every block after the first stands clear of the one before it.
  const gaps = await answer.evaluate((root) => {
    const blocks = [...root.children].map((child) => child.getBoundingClientRect());
    return blocks.slice(1).map((block, index) => block.top - (blocks[index]?.bottom ?? 0));
  });
  expect(gaps.length).toBeGreaterThan(8);
  for (const gap of gaps) {
    expect(gap).toBeGreaterThanOrEqual(7);
  }
});

test("headings step down in size and sit closer to what follows than to what came before", async ({
  page,
}) => {
  const answer = await openAnswer(page);
  const h2 = answer.locator("h2").first();
  const h3 = answer.locator("h3").first();
  const h2Size = Number.parseFloat(await styleOf(h2, "font-size"));
  const h3Size = Number.parseFloat(await styleOf(h3, "font-size"));
  expect(h2Size).toBeGreaterThan(h3Size);
  expect(h3Size).toBeGreaterThan(15);
  expect(h2Size).toBeLessThanOrEqual(21);
  expect(await styleOf(h2, "font-weight")).toBe("600");

  const { above, below } = await h3.evaluate((heading) => {
    const box = heading.getBoundingClientRect();
    const before = heading.previousElementSibling?.getBoundingClientRect();
    const after = heading.nextElementSibling?.getBoundingClientRect();
    return { above: box.top - (before?.bottom ?? 0), below: (after?.top ?? 0) - box.bottom };
  });
  expect(above).toBeGreaterThan(below * 2);
});

test("lists show their bullets and numbers, hung in the margin", async ({ page }) => {
  const answer = await openAnswer(page);
  const numbered = answer.locator("ol").first();
  const bulleted = answer.locator(":scope > ul").first();
  expect(await styleOf(numbered, "list-style-type")).toBe("decimal");
  expect(await styleOf(bulleted, "list-style-type")).toBe("disc");
  expect(await styleOf(bulleted, "list-style-position")).toBe("outside");
  expect(Number.parseFloat(await styleOf(bulleted, "padding-left"))).toBeGreaterThan(16);
  // A list inside an item is set in from it.
  const nested = numbered.locator("ul").first();
  const outerLeft = (await numbered.locator(":scope > li").first().boundingBox())?.x ?? 0;
  const nestedLeft = (await nested.locator("li").first().boundingBox())?.x ?? 0;
  expect(nestedLeft).toBeGreaterThan(outerLeft + 16);
});

test("a name from the code is a chip, and a link is the one coloured thing", async ({ page }) => {
  const answer = await openAnswer(page);
  const chip = answer
    .locator('[data-streamdown="inline-code"]')
    .filter({ hasText: "SessionScreen.tsx" });
  expect(await styleOf(chip, "background-color")).not.toBe(TRANSPARENT);
  expect(await styleOf(chip, "font-family")).toMatch(/mono/i);
  expect(await styleOf(chip, "font-weight")).toBe("400");
  expect(Number.parseFloat(await styleOf(chip, "font-size"))).toBeLessThan(15);

  const text = await styleOf(answer, "color");
  const link = answer.locator('[data-streamdown="link"]').filter({ hasText: "acme/app#168" });
  expect(await styleOf(link, "color")).not.toBe(text);
  expect(await styleOf(link, "text-decoration-line")).toBe("underline");
  expect(await styleOf(link, "font-weight")).toBe(await styleOf(answer, "font-weight"));
  // Bold is weight only: the same colour and size as the words around it.
  const strong = answer.locator('[data-streamdown="strong"]').first();
  expect(await styleOf(strong, "font-weight")).toBe("600");
  expect(await styleOf(strong, "color")).toBe(text);
});

test("a link asks before it leaves, in a dialog drawn like the app's own", async ({ page }) => {
  const answer = await openAnswer(page);
  await answer.locator('[data-streamdown="link"]').filter({ hasText: "acme/app#168" }).click();
  const dialog = page.locator('[data-streamdown="link-safety-modal"]');
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText("https://github.com/acme/app/pull/168");
  // A panel with a ground of its own, centred over the page.
  const panel = dialog.locator(":scope > div").first();
  expect(await styleOf(panel, "background-color")).not.toBe(TRANSPARENT);
  expect(await styleOf(dialog, "position")).toBe("fixed");
});

test("a table is text with hairlines: no box, no toolbar, a quiet header", async ({ page }) => {
  const answer = await openAnswer(page);
  const wrapper = answer.locator('[data-streamdown="table-wrapper"]');
  expect(await styleOf(wrapper, "border-top-width")).toBe("0px");
  expect(await styleOf(wrapper, "background-color")).toBe(TRANSPARENT);
  await expect(wrapper.locator("button")).toHaveCount(0);
  const header = wrapper.locator('[data-streamdown="table-header-cell"]').first();
  const cell = wrapper.locator('[data-streamdown="table-cell"]').first();
  expect(await styleOf(header, "color")).not.toBe(await styleOf(cell, "color"));
  expect(await styleOf(header, "background-color")).toBe(TRANSPARENT);
  expect(await styleOf(cell, "border-bottom-width")).toBe("1px");
  // The whole table shows; it does not scroll inside a short box.
  expect(await styleOf(wrapper.locator(":scope > div"), "max-height")).toBe("none");
});

test("a fence is one box with its language and Copy, coloured in the chosen theme", async ({
  page,
}) => {
  const light = await openAnswer(page, "light");
  const block = light.locator('[data-streamdown="code-block"]');
  await expect(block.locator('[data-streamdown="code-block-header"]')).toHaveText("ts");
  await expect(block.getByRole("button", { name: "Copy Code" })).toBeVisible();
  await expect(block.locator('[data-streamdown="code-block-download-button"]')).toHaveCount(0);
  expect(await styleOf(block, "border-top-width")).toBe("1px");
  // One box: the code inside has no second border.
  const body = block.locator('[data-streamdown="code-block-body"]');
  expect(await styleOf(body, "border-top-width")).toBe("0px");
  expect(await styleOf(body.locator("pre"), "font-family")).toMatch(/mono/i);

  // Highlighted: the keyword is not the colour of the plain text.
  const keyword = body.locator("span", { hasText: /^export$/ }).first();
  await expect(keyword).toBeVisible();
  const lightKeyword = await styleOf(keyword, "color");
  expect(lightKeyword).not.toBe(await styleOf(body, "color"));

  // The dark theme's colours follow the app's theme, whatever the system prefers.
  const darkPage = await page.context().newPage();
  await darkPage.emulateMedia({ colorScheme: "light" });
  const dark = await openAnswer(darkPage, "dark");
  const darkKeyword = dark
    .locator('[data-streamdown="code-block-body"] span', { hasText: /^export$/ })
    .first();
  await expect(darkKeyword).toBeVisible();
  await expect.poll(() => styleOf(darkKeyword, "color")).not.toBe(lightKeyword);
});

test("a quote is a quiet bar and upright text, and a rule is a hairline", async ({ page }) => {
  const answer = await openAnswer(page);
  const quote = answer.locator('[data-streamdown="blockquote"]');
  expect(await styleOf(quote, "font-style")).toBe("normal");
  expect(await styleOf(quote, "border-left-width")).toBe("2px");
  expect(await styleOf(quote, "color")).not.toBe(await styleOf(answer, "color"));
  const rule = answer.locator('[data-streamdown="horizontal-rule"]');
  expect(await styleOf(rule, "border-top-width")).toBe("1px");
});

test("the person's own message keeps the line breaks they typed", async ({ page }) => {
  await openAnswer(page);
  const bubble = page.getByTestId("row-message-user").locator("div").last();
  await expect(bubble).toContainText("A small bar next to the selected text would do.");
  expect(await styleOf(bubble, "white-space")).toBe("pre-wrap");
  // Two paragraphs and the empty line between them: three lines of 24 pixels, and padding.
  expect((await bubble.boundingBox())?.height ?? 0).toBeGreaterThanOrEqual(72);
  expect(await styleOf(bubble, "font-size")).toBe("15px");
});

// Contrast above all: the link, the chip, the quiet header, and the coloured code.
for (const theme of ["light", "dark"] as const) {
  test(`an answer has no serious accessibility violations (${theme})`, async ({ page }) => {
    const answer = await openAnswer(page, theme);
    // Scanned once the fence has its colours, since those are what is read.
    await expect(
      answer.locator('[data-streamdown="code-block-body"] span[style*="--shiki-dark"]').first(),
    ).toBeVisible();
    const blocking = await scan(page, "/dev/session?fixture=answer", theme);
    expect(blocking, `${theme}\n${blocking.join("\n")}`).toEqual([]);
  });
}
