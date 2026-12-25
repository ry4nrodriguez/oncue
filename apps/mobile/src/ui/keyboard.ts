/**
 * The keyboard's height while it is up, so a composer can ride just above
 * it. iOS announces the keyboard before it moves, so the composer moves with
 * it; Android only once it has.
 */
import { useEffect, useState } from "react";
import { Keyboard, Platform } from "react-native";

/** The gap between a composer and the top of the keyboard. */
export const ABOVE_KEYBOARD = 10;

export function useKeyboardHeight(): number {
  const [height, setHeight] = useState(0);
  useEffect(() => {
    const ios = Platform.OS === "ios";
    const show = Keyboard.addListener(ios ? "keyboardWillShow" : "keyboardDidShow", (event) =>
      setHeight(event.endCoordinates.height),
    );
    const hide = Keyboard.addListener(ios ? "keyboardWillHide" : "keyboardDidHide", () =>
      setHeight(0),
    );
    return () => {
      show.remove();
      hide.remove();
    };
  }, []);
  return height;
}
