/**
 * The page the app's `connections/finished` link opens. Usually the sign-in
 * sheet receives that address itself and this page never shows; when the
 * system opens the app by the link instead, this page spends the answer
 * (unless the sheet already did) and moves on to Settings, Connections.
 */
import { useLocalSearchParams, useRouter } from "expo-router";
import { useEffect, useRef } from "react";
import { finishFromReturn } from "../../auth/connection-sign-in";
import { useServices } from "../../services";
import { Note, SettingsPage } from "./parts";

export function ConnectionReturnScreen() {
  const { api } = useServices();
  const router = useRouter();
  const params = useLocalSearchParams<{ flow?: string; finish?: string; result?: string }>();
  const started = useRef(false);
  useEffect(() => {
    if (started.current) {
      return;
    }
    started.current = true;
    const query = new URLSearchParams();
    for (const key of ["flow", "finish", "result"] as const) {
      const value = params[key];
      if (typeof value === "string") {
        query.set(key, value);
      }
    }
    void finishFromReturn(api, `connections/finished?${query.toString()}`).finally(() => {
      router.replace("/settings/connections");
    });
  }, [api, params, router]);
  return (
    <SettingsPage title="Connections">
      <Note>Finishing the sign-in…</Note>
    </SettingsPage>
  );
}
