import { afterEach, describe, expect, it, jest } from "@jest/globals";
import { fireEvent, render, screen } from "@testing-library/react-native";
import { AccessibilityInfo, Linking, Platform } from "react-native";
import { DictationNote } from "./DictationNote";
import { problemNote, refusedNote } from "./use-dictation";

// The preset already mocks it.
const said = jest.mocked(AccessibilityInfo.announceForAccessibility);

afterEach(() => {
  jest.restoreAllMocks();
  said.mockClear();
});

describe("the line under the composer", () => {
  it("opens Settings where that turns dictation on, and is read out once", async () => {
    const settings = jest.spyOn(Linking, "openSettings").mockResolvedValue();
    const note = refusedNote("denied", "on_device");
    const shown = await render(<DictationNote note={note} />);
    await shown.rerender(<DictationNote note={{ ...note }} />);
    expect(said.mock.calls).toEqual([[note.text]]);
    await fireEvent.press(screen.getByRole("button", { name: "Open Settings" }));
    expect(settings).toHaveBeenCalledTimes(1);
  });

  it("offers no button for a problem Settings cannot mend, and draws nothing without one", async () => {
    const shown = await render(<DictationNote note={problemNote("no_speech")} />);
    expect(screen.getByText("Nothing was heard.")).toBeTruthy();
    expect(screen.queryByRole("button")).toBeNull();
    await shown.rerender(<DictationNote note={null} />);
    expect(screen.queryByTestId("dictation-note")).toBeNull();
  });

  it("is left to the live region on Android", async () => {
    jest.replaceProperty(Platform, "OS", "android");
    await render(<DictationNote note={problemNote("no_speech")} />);
    expect(said).not.toHaveBeenCalled();
    expect(screen.getByTestId("dictation-note").props.accessibilityLiveRegion).toBe("polite");
  });
});
