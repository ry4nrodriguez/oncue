import { useLocalSearchParams } from "expo-router";
import { ChangesScreen } from "../../../../src/screens/details/ChangesScreen";

export default function ChangesRoute() {
  const { id } = useLocalSearchParams<{ id: string }>();
  return <ChangesScreen sessionId={id} />;
}
