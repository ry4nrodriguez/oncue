/**
 * The live preview's side of the bridge's link to the session object: a
 * ticket's hash arrives as a `bridge.preview` frame and is answered at once,
 * and preview use is reported at most every `activityIntervalMs`. These
 * frames bypass the outbox and its ring, like the terminal's: a lost answer
 * only makes the object's wait time out, and a lost activity note only makes
 * the next one count.
 */

import { encodePreviewFrame, PREVIEW_LIMITS, type ToBridgePreview } from "@oncue/protocol";
import type { PreviewAccess } from "./preview-access";

export interface PreviewLink {
  send(text: string): void;
}

export interface PreviewChannel {
  /** The object's ticket: held or refused, answered on the link it came on. */
  handle(message: ToBridgePreview): void;
  linkUp(link: PreviewLink): void;
  linkDown(link: PreviewLink): void;
  /** Someone used the preview; sent on when the interval has passed and a link is up. */
  noteActivity(): void;
}

export function createPreviewChannel(deps: {
  readonly access: PreviewAccess;
  readonly nowMs: () => number;
}): PreviewChannel {
  let link: PreviewLink | null = null;
  let lastSentAtMs: number | null = null;
  return {
    handle(message) {
      const held = deps.access.hold(message);
      link?.send(
        encodePreviewFrame(
          held === "held"
            ? { type: "preview.ticket", ticketHash: message.ticketHash, outcome: "held" }
            : {
                type: "preview.ticket",
                ticketHash: message.ticketHash,
                outcome: "refused",
                reason: held,
              },
        ),
      );
    },
    linkUp(next) {
      link = next;
    },
    linkDown(gone) {
      if (link === gone) {
        link = null;
      }
    },
    noteActivity() {
      const now = deps.nowMs();
      if (
        link === null ||
        (lastSentAtMs !== null && now - lastSentAtMs < PREVIEW_LIMITS.activityIntervalMs)
      ) {
        return;
      }
      lastSentAtMs = now;
      link.send(encodePreviewFrame({ type: "preview.activity" }));
    },
  };
}
