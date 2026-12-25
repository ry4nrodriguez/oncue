import { type BundledLanguage, bundledLanguages, codeToTokens } from "shiki";
import type { CodeHighlighterPlugin } from "streamdown";
import { CODE_THEMES, codeLanguage } from "./code-block";

type Highlight = NonNullable<ReturnType<CodeHighlighterPlugin["highlight"]>>;
type Listener = (result: Highlight) => void;

/** The themes a `code` part's block uses, so a fence in an answer matches it. */
const THEMES: [string, string] = [...CODE_THEMES];

/** Finished highlights kept, so an answer drawn again does not highlight again. */
const KEPT = 200;
const finished = new Map<string, Highlight>();
const waiting = new Map<string, Listener[]>();

function keep(key: string, result: Highlight): void {
  if (finished.size >= KEPT) {
    const oldest = finished.keys().next();
    if (oldest.done !== true) {
      finished.delete(oldest.value);
    }
  }
  finished.set(key, result);
}

/**
 * Colours a fenced block in an answer with the grammars and themes the app
 * already ships. Streamdown shows the plain code until the tokens arrive, and
 * for good when the language is unknown or its grammar fails to load.
 */
export const answerHighlighter: CodeHighlighterPlugin = {
  name: "shiki",
  type: "code-highlighter",
  getSupportedLanguages: () => Object.keys(bundledLanguages),
  getThemes: () => THEMES,
  supportsLanguage: (language) => codeLanguage(language) !== null,
  highlight({ code, language }, callback) {
    const grammar: BundledLanguage | null = codeLanguage(language);
    if (grammar === null) {
      return null;
    }
    const key = `${grammar}\u0000${code}`;
    const done = finished.get(key);
    if (done !== undefined) {
      return done;
    }
    const listeners = waiting.get(key);
    if (listeners !== undefined) {
      // The same block is already being highlighted; this caller hears of it too.
      if (callback !== undefined) {
        listeners.push(callback);
      }
      return null;
    }
    waiting.set(key, callback === undefined ? [] : [callback]);
    codeToTokens(code, { lang: grammar, themes: { light: THEMES[0], dark: THEMES[1] } }).then(
      (tokens) => {
        const result: Highlight = { tokens: tokens.tokens };
        keep(key, result);
        for (const listener of waiting.get(key) ?? []) {
          listener(result);
        }
        waiting.delete(key);
      },
      () => {
        // The plain code stays.
        waiting.delete(key);
      },
    );
    return null;
  },
};
