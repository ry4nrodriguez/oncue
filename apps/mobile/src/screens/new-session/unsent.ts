/**
 * The words typed on the new-session screen when the app had to leave it only
 * because sign-in could not be confirmed. Kept for this launch, so the screen
 * opens with them again; a confirmed sign-out forgets them (`app/_layout.tsx`).
 */
let held = "";

export function keepUnsent(text: string): void {
  held = text;
}

export function unsent(): string {
  return held;
}

export function forgetUnsent(): void {
  held = "";
}
