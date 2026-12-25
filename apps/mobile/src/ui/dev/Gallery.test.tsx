import { afterEach, describe, expect, it } from "@jest/globals";
import { act, fireEvent, render, screen } from "@testing-library/react-native";
import { BRAND_MARK_IDS } from "../brand-marks";
import { ICON_NAMES } from "../Icon";
import Gallery from "./Gallery";
import { setGalleryScheme } from "./gallery-scheme";

afterEach(async () => {
  await act(async () => setGalleryScheme(null));
});

describe("the development gallery", () => {
  it("shows the kit: every icon and brand mark, the marks, the rows, the cards", async () => {
    await render(<Gallery />);
    for (const name of ICON_NAMES) {
      expect(screen.getByText(name)).toBeTruthy();
    }
    for (const id of BRAND_MARK_IDS) {
      expect(screen.getByLabelText(`${id} mark`)).toBeTruthy();
    }
    expect(screen.getByText("Run this command?")).toBeTruthy();
    expect(screen.getByText("Upgrade to Vite 8")).toBeTruthy();
    expect(screen.getByText("Offline · saved copy")).toBeTruthy();
    for (const mic of ["Stop dictating", "Dictate, microphone access is off"]) {
      expect(screen.getByRole("button", { name: mic })).toBeTruthy();
    }
  });

  it("switches between light and dark", async () => {
    await render(<Gallery />);
    await fireEvent.press(screen.getByRole("tab", { name: "Dark" }));
    expect(screen.getByRole("tab", { name: "Dark" }).props.accessibilityState).toMatchObject({
      selected: true,
    });
    await fireEvent.press(screen.getByRole("tab", { name: "System" }));
    expect(screen.getByRole("tab", { name: "System" }).props.accessibilityState).toMatchObject({
      selected: true,
    });
  });
});
