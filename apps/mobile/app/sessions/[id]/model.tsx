import { useLocalSearchParams } from "expo-router";
import { ModelSheet } from "../../../src/screens/session/ModelSheet";

/** The model for a session's next run, as a system sheet over the session. */
export default function SessionModelRoute() {
  const params = useLocalSearchParams<{ id: string }>();
  return <ModelSheet sessionId={params.id} />;
}
