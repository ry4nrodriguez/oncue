import { useLocalSearchParams } from "expo-router";
import { TerminalScreen } from "../../../src/screens/details/terminal/TerminalScreen";

export default function TerminalRoute() {
  const { id } = useLocalSearchParams<{ id: string }>();
  return <TerminalScreen sessionId={id} />;
}
