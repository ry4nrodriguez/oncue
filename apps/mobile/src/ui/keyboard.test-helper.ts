/**
 * Raises and lowers the system keyboard in a test: the listeners a screen
 * adds through `Keyboard.addListener` are kept and called as iOS calls them.
 */
import { jest } from "@jest/globals";
import { act } from "@testing-library/react-native";
import { Keyboard, type KeyboardEvent } from "react-native";

type Listener = (event: KeyboardEvent) => void;

export function fakeKeyboard(): {
  readonly show: (height: number) => Promise<void>;
  readonly hide: () => Promise<void>;
  readonly restore: () => void;
} {
  const listeners = new Map<string, Set<Listener>>();
  const spy = jest.spyOn(Keyboard, "addListener").mockImplementation(((
    name: string,
    listener: Listener,
  ) => {
    const set = listeners.get(name) ?? new Set<Listener>();
    set.add(listener);
    listeners.set(name, set);
    return { remove: () => set.delete(listener) };
  }) as unknown as typeof Keyboard.addListener);
  const emit = async (name: string, height: number) => {
    const event = {
      duration: 250,
      easing: "keyboard",
      startCoordinates: { screenX: 0, screenY: 874, width: 402, height: 0 },
      endCoordinates: { screenX: 0, screenY: 874 - height, width: 402, height },
    } as KeyboardEvent;
    await act(() => {
      for (const listener of listeners.get(name) ?? []) {
        listener(event);
      }
    });
  };
  return {
    show: (height) => emit("keyboardWillShow", height),
    hide: () => emit("keyboardWillHide", 0),
    restore: () => spy.mockRestore(),
  };
}
