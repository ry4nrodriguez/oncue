import { useLocalSearchParams } from "expo-router";
import { SandboxScreen } from "../../../src/screens/details/SandboxScreen";

export default function SandboxRoute() {
  const { id } = useLocalSearchParams<{ id: string }>();
  return <SandboxScreen sessionId={id} />;
}
