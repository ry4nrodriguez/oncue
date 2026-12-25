/**
 * Home's microphone asks the new-session screen to listen on arrival. The
 * request is kept here and taken once, never in a route parameter, so a link
 * from outside the app can never open the microphone.
 */
let asked = false;

export function askToDictate(): void {
  asked = true;
}

/** Forgets a request whose screen never took it, before the screen is opened some other way. */
export function forgetDictationRequest(): void {
  asked = false;
}

export function takeDictationRequest(): boolean {
  const taken = asked;
  asked = false;
  return taken;
}
