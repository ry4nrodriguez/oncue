/**
 * Turning browser notifications on and off for this browser: the browser's
 * subscription and the server's row together. Shared by Settings and the
 * one-time line on Home.
 */

import type { NotificationsResult } from "@oncue/client";
import { addPushSubscription, removePushSubscription } from "@/lib/api/notifications";
import {
  currentSubscription,
  deviceLabel,
  endpointHashOf,
  type PushEnvironment,
  turnOff,
  turnOn,
} from "./push-client";

export type EnableResult =
  | { readonly kind: "on"; readonly result: NotificationsResult }
  | { readonly kind: "denied" }
  | { readonly kind: "failed" };

/** Call from a click: it asks the browser for permission first. */
export async function enableBrowserPush(
  publicKey: string,
  env?: PushEnvironment,
  api: { readonly add: typeof addPushSubscription } = { add: addPushSubscription },
): Promise<EnableResult> {
  const turned = await turnOn(publicKey, env);
  if (turned.kind !== "subscribed") {
    return turned;
  }
  const userAgent = (env?.navigator ?? navigator).userAgent;
  const result = await api.add(turned.subscription, deviceLabel(userAgent));
  return result.kind === "read" ? { kind: "on", result } : { kind: "failed" };
}

/** The id of this browser's row among `devices`, by its endpoint's hash, or null. */
export async function thisDeviceId(
  devices: ReadonlyArray<{ readonly id: string; readonly endpointHash: string }>,
  env?: PushEnvironment,
): Promise<string | null> {
  const subscription = await currentSubscription(env);
  if (subscription === null) {
    return null;
  }
  const hash = await endpointHashOf(subscription.endpoint);
  return devices.find((device) => device.endpointHash === hash)?.id ?? null;
}

export async function disableBrowserPush(
  deviceId: string,
  env?: PushEnvironment,
  api: { readonly remove: typeof removePushSubscription } = { remove: removePushSubscription },
): Promise<NotificationsResult> {
  await turnOff(env);
  return api.remove(deviceId);
}
