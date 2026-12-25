import { afterEach, describe, expect, it } from "@jest/globals";
import { render, screen } from "@testing-library/react-native";
import { Text } from "react-native";
import { useKeyboardHeight } from "./keyboard";
import { fakeKeyboard } from "./keyboard.test-helper";

function Height() {
  return <Text>{`keyboard ${useKeyboardHeight()}`}</Text>;
}

describe("useKeyboardHeight", () => {
  let keyboard: ReturnType<typeof fakeKeyboard> | null = null;
  afterEach(() => keyboard?.restore());

  it("follows the keyboard up and down, as iOS announces it", async () => {
    keyboard = fakeKeyboard();
    await render(<Height />);
    expect(screen.getByText("keyboard 0")).toBeTruthy();
    await keyboard.show(336);
    expect(screen.getByText("keyboard 336")).toBeTruthy();
    await keyboard.hide();
    expect(screen.getByText("keyboard 0")).toBeTruthy();
  });
});
