/**
 * Home's one-time offer of browser notifications (record 17). It shows only
 * while this browser has neither granted nor denied permission, the
 * deployment can send pushes, and it has not been dismissed here; the
 * browser's own prompt comes only from the "Turn on" click.
 */

import { Bell } from "lucide-react";
import { useEffect, useState } from "react";
import { readNotifications } from "@/lib/api/notifications";
import { enableBrowserPush } from "./enable";
import { notificationPermission, type PushEnvironment, pushSupport } from "./push-client";

export const DISMISSED_KEY = "oncue.notify-line.dismissed";

function dismissed(): boolean {
  try {
    return window.localStorage.getItem(DISMISSED_KEY) === "1";
  } catch {
    return false;
  }
}

function remember(): void {
  try {
    window.localStorage.setItem(DISMISSED_KEY, "1");
  } catch {
    // Blocked storage: the line shows again next time, which is harmless.
  }
}

export interface NotifyLineProps {
  readonly env?: PushEnvironment;
  readonly api?: {
    readonly read: typeof readNotifications;
    readonly enable: typeof enableBrowserPush;
  };
}

const REAL_API = { read: readNotifications, enable: enableBrowserPush };

export function NotifyLine({ env, api = REAL_API }: NotifyLineProps) {
  const [publicKey, setPublicKey] = useState<string | null>(null);
  const [gone, setGone] = useState(false);
  const eligible =
    !dismissed() && pushSupport(env) === "ready" && notificationPermission(env) === "default";

  useEffect(() => {
    if (!eligible) {
      return;
    }
    let live = true;
    void api.read().then((result) => {
      if (live && result.kind === "read" && result.settings.push.configured) {
        setPublicKey(result.settings.push.publicKey);
      }
    });
    return () => {
      live = false;
    };
  }, [eligible, api]);

  if (!eligible || gone || publicKey === null) {
    return null;
  }
  const close = () => {
    remember();
    setGone(true);
  };
  return (
    <p
      data-testid="home-notify-line"
      className="mt-2.5 flex items-center gap-2 px-1 text-[13px] text-muted-foreground"
    >
      <Bell className="size-3.5 shrink-0" aria-hidden="true" />
      <span className="min-w-0 flex-1">Get a notification when a session needs you.</span>
      <button
        type="button"
        data-testid="home-notify-line-on"
        className="text-text underline underline-offset-2"
        onClick={() => {
          void api.enable(publicKey, env).finally(close);
        }}
      >
        Turn on
      </button>
      <button type="button" className="text-faint hover:text-text" onClick={close}>
        Not now
      </button>
    </p>
  );
}
