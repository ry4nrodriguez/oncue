import { useLocalSearchParams } from "expo-router";
import { ContextScreen } from "../../../src/screens/details/ContextScreen";

export default function ContextRoute() {
  const { id } = useLocalSearchParams<{ id: string }>();
  return <ContextScreen sessionId={id} />;
}
