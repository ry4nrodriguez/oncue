/**
 * The words one dictation has heard. The recognizer reports a stretch of
 * speech as interim words it keeps replacing, then as a final; a long
 * dictation has several finals, each holding only its own stretch. Words
 * already shown are never dropped.
 */
export type Transcript = {
  readonly committed: string;
  readonly interim: string;
  /** The stretch committed last, to recognise a final that repeats it. */
  readonly last: string;
};

export const NOTHING_HEARD: Transcript = { committed: "", interim: "", last: "" };

/** `a` then `b`, with one space where neither side already has whitespace. */
export function joinWords(a: string, b: string): string {
  return a === "" || b === "" || /\s$/.test(a) || /^\s/.test(b) ? a + b : `${a} ${b}`;
}

/** Keeps the interim words for good: after an empty final, no match, or an error. */
export function settleWords(transcript: Transcript): Transcript {
  const { committed, interim } = transcript;
  return interim === ""
    ? transcript
    : { committed: joinWords(committed, interim), interim: "", last: interim };
}

export function hearWords(
  transcript: Transcript,
  heard: { readonly words: string; readonly final: boolean },
): Transcript {
  if (heard.words.trim() === "") {
    // iOS sends an empty final after a real one.
    return heard.final ? settleWords(transcript) : transcript;
  }
  if (!heard.final) {
    return { ...transcript, interim: heard.words };
  }
  if (transcript.interim === "" && heard.words.trim() === transcript.last.trim()) {
    // The last stretch again, which stopping may repeat: nothing new was said since.
    return transcript;
  }
  return {
    committed: joinWords(transcript.committed, heard.words),
    interim: "",
    last: heard.words,
  };
}

export function wordsOf(transcript: Transcript): string {
  return joinWords(transcript.committed, transcript.interim);
}
