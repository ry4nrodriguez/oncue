import { useLocalSearchParams } from "expo-router";
import { AgentsScreen } from "../../../src/screens/details/AgentsScreen";

export default function AgentsRoute() {
  const { id } = useLocalSearchParams<{ id: string }>();
  return <AgentsScreen sessionId={id} />;
}
