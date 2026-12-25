/**
 * The outside connections' side of the bridge's link to the session object
 * (record 06, "Tool connections"). A `connection_tools` or `connection_call`
 * from the harness becomes one `connection.request`, and the object's
 * `bridge.connection` with the same reference answers it. The bridge holds no
 * grant and decides nothing: it only carries the call and waits.
 *
 * These frames bypass the outbox and its ring, like the preview's. A call
 * whose link drops, or whose answer never comes, is answered here so the
 * harness is never left holding it; the object never repeats a call on its own.
 */

import {
  type BridgeConnectionFrame,
  CONNECTION_LIMITS,
  type ConnectionToolName,
  encodeConnectionRequest,
} from "@oncue/protocol";
import type { ToolText } from "./tool-server";

export interface ConnectionLink {
  send(text: string): void;
}

export interface ConnectionChannel {
  /** Ask the object; settles with its answer, or with OnCue's own words when it cannot. */
  request(tool: ConnectionToolName, args: unknown): Promise<ToolText>;
  handle(frame: BridgeConnectionFrame): void;
  linkUp(link: ConnectionLink): void;
  linkDown(link: ConnectionLink): void;
}

const NOT_CONNECTED: ToolText = {
  text: "Not called: the sandbox is not connected to OnCue right now. Try again in a moment.",
  isError: true,
};
const LINK_LOST: ToolText = {
  text: "The connection to OnCue dropped before the answer came. It may have run; check before calling again.",
  isError: true,
};
const TIMED_OUT: ToolText = {
  text: "OnCue did not answer in time. Try once more; if it fails again, tell the user.",
  isError: true,
};
const TOO_MANY: ToolText = {
  text: `Not called: at most ${CONNECTION_LIMITS.maxInFlight} connection calls may be open at once. Wait for one to finish.`,
  isError: true,
};
const TOO_LARGE: ToolText = {
  text: `Not called: the arguments are over ${CONNECTION_LIMITS.maxArgumentChars} characters.`,
  isError: true,
};

export function createConnectionChannel(deps: {
  readonly newRef: () => string;
  readonly timeoutMs?: number;
}): ConnectionChannel {
  let link: ConnectionLink | null = null;
  const waiting = new Map<
    string,
    { readonly resolve: (answer: ToolText) => void; readonly timer: ReturnType<typeof setTimeout> }
  >();
  const settle = (ref: string, answer: ToolText): void => {
    const entry = waiting.get(ref);
    if (entry === undefined) {
      return;
    }
    waiting.delete(ref);
    clearTimeout(entry.timer);
    entry.resolve(answer);
  };
  return {
    request(tool, args) {
      if (link === null) {
        return Promise.resolve(NOT_CONNECTED);
      }
      if (waiting.size >= CONNECTION_LIMITS.maxInFlight) {
        return Promise.resolve(TOO_MANY);
      }
      // Measured here too, so an oversized call never reaches the link.
      const encoded = JSON.stringify(args ?? {});
      if (encoded.length > CONNECTION_LIMITS.maxArgumentChars) {
        return Promise.resolve(TOO_LARGE);
      }
      const ref = deps.newRef();
      const sent = link;
      return new Promise<ToolText>((resolve) => {
        const timer = setTimeout(
          () => settle(ref, TIMED_OUT),
          deps.timeoutMs ?? CONNECTION_LIMITS.answerTimeoutMs,
        );
        timer.unref?.();
        waiting.set(ref, { resolve, timer });
        sent.send(encodeConnectionRequest({ ref, tool, arguments: args ?? {} }));
      });
    },
    handle(frame) {
      settle(frame.ref, { text: frame.text, isError: frame.isError });
    },
    linkUp(next) {
      link = next;
    },
    linkDown(gone) {
      if (link !== gone) {
        return;
      }
      link = null;
      // The answer would come on the old socket, which is gone.
      for (const ref of [...waiting.keys()]) {
        settle(ref, LINK_LOST);
      }
    },
  };
}
