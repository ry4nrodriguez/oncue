import { defineFamily } from "../define";
import {
  counter,
  nullable,
  picklist,
  shortText,
  strictObject,
  terminalCols,
  terminalId,
  terminalRows,
} from "../schema";

// The session owner's terminal (records 02 and 13): that one was opened, and
// that it closed and why. Nothing typed or shown is ever an event; these two
// carry no content, and the object mints both.
export const TERMINAL_CLOSE_REASONS = [
  // The owner closed it.
  "user",
  // The shell ended on its own; `exitCode` or `signal` says how.
  "exited",
  // The bridge could not start it.
  "failed_to_start",
  // The sandbox began to stop, so the terminal closed first.
  "sandbox_stopping",
  // The bridge sent more than the relay's bounds allow.
  "rate_exceeded",
] as const;

export const TERMINAL_EVENTS = defineFamily("terminal", {
  "terminal.opened": {
    scope: "session",
    origin: "control",
    durability: "durable",
    payload: strictObject({ terminalId, rows: terminalRows, cols: terminalCols }),
  },
  "terminal.closed": {
    scope: "session",
    origin: "control",
    durability: "durable",
    payload: strictObject({
      terminalId,
      reason: picklist(TERMINAL_CLOSE_REASONS),
      exitCode: nullable(counter),
      signal: nullable(shortText),
    }),
  },
});
