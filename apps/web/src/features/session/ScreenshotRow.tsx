/**
 * A picture the agent's browser took, as a thumbnail with its caption that
 * opens full size. The Worker serves it inline to the session's owner alone,
 * and only when it is a JPEG screenshot. The caption is the agent's own text,
 * so it is drawn as plain text.
 */

import { artifactImagePath } from "@oncue/client";
import { ImageOff } from "lucide-react";
import { useState } from "react";
import { AttachmentViewer } from "./attachments/AttachmentViewer";

export function ScreenshotRow({
  sessionId,
  artifactId,
  caption,
}: {
  readonly sessionId: string;
  readonly artifactId: string;
  readonly caption: string;
}) {
  const [open, setOpen] = useState(false);
  const [broken, setBroken] = useState(false);
  const url = artifactImagePath(sessionId, artifactId);
  return (
    <figure data-testid="row-screenshot" className="flex flex-col gap-1.5">
      {broken ? (
        <div
          role="status"
          data-testid="screenshot-unavailable"
          className="flex h-24 w-40 flex-col items-center justify-center gap-1 rounded-lg border border-border bg-strip text-[12px] text-muted-foreground"
        >
          <ImageOff className="size-4" aria-hidden="true" />
          Picture unavailable
        </div>
      ) : (
        <button
          type="button"
          aria-label={`View ${caption}`}
          onClick={() => setOpen(true)}
          className="block w-fit max-w-full overflow-hidden rounded-lg border border-border bg-strip transition-opacity hover:opacity-90"
        >
          <img
            src={url}
            alt={caption}
            loading="lazy"
            onError={() => setBroken(true)}
            className="block max-h-56 w-auto max-w-[min(100%,420px)] object-contain"
          />
        </button>
      )}
      <figcaption data-testid="screenshot-caption" className="text-[12.5px] text-muted-foreground">
        {caption}
      </figcaption>
      <AttachmentViewer
        images={[{ url, name: caption }]}
        index={open ? 0 : null}
        onIndexChange={() => {}}
        onClose={() => setOpen(false)}
      />
    </figure>
  );
}
