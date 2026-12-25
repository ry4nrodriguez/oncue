import { useLocalSearchParams } from "expo-router";
import { ConnectionScreen } from "../../../src/screens/settings/ConnectionsScreen";

/** `id` is the connection's id, as `GET /api/connections` names it. */
export default function ConnectionRoute() {
  const params = useLocalSearchParams<{ id: string }>();
  return <ConnectionScreen connectionId={params.id} />;
}
