import { useLocalSearchParams } from "expo-router";
import { SideChatScreen } from "../../../src/screens/details/SideChatScreen";

export default function SideChatRoute() {
  const { id } = useLocalSearchParams<{ id: string }>();
  return <SideChatScreen sessionId={id} />;
}
