import { useLocalSearchParams } from "expo-router";
import { PreviewScreen } from "../../../src/screens/details/PreviewScreen";

export default function PreviewRoute() {
  const { id } = useLocalSearchParams<{ id: string }>();
  return <PreviewScreen sessionId={id} />;
}
