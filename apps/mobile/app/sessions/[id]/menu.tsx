import { useLocalSearchParams } from "expo-router";
import { SessionMenuScreen } from "../../../src/screens/details/SessionMenuScreen";

export default function SessionMenuRoute() {
  const { id } = useLocalSearchParams<{ id: string }>();
  return <SessionMenuScreen sessionId={id} />;
}
