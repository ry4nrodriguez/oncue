/**
 * Where dictated words go in a draft: between what stood before and after
 * the cursor when the microphone was tapped. Selected text is replaced once
 * there are words, and stays when nothing is heard.
 */
import { joinWords } from "./transcript";

export type Selection = { readonly start: number; readonly end: number };

export type Place = {
  readonly before: string;
  readonly selected: string;
  readonly after: string;
};

/** No known selection is the end of the draft, where the browser puts dictated words. */
export function placeAt(text: string, selection: Selection | null): Place {
  const start = Math.min(selection?.start ?? text.length, text.length);
  const end = Math.min(Math.max(selection?.end ?? text.length, start), text.length);
  return {
    before: text.slice(0, start),
    selected: text.slice(start, end),
    after: text.slice(end),
  };
}

export function placeWords(place: Place, words: string): string {
  if (words.trim() === "") {
    return place.before + place.selected + place.after;
  }
  return joinWords(joinWords(place.before, words.trimStart()), place.after);
}
