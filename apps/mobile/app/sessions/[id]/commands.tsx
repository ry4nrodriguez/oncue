import { useLocalSearchParams } from "expo-router";
import { CommandsScreen } from "../../../src/screens/details/CommandsScreen";

export default function CommandsRoute() {
  const { id } = useLocalSearchParams<{ id: string }>();
  return <CommandsScreen sessionId={id} />;
}
