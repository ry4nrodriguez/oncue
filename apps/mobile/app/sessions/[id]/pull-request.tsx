import { useLocalSearchParams } from "expo-router";
import { PullRequestScreen } from "../../../src/screens/details/PullRequestScreen";

export default function PullRequestRoute() {
  const { id } = useLocalSearchParams<{ id: string }>();
  return <PullRequestScreen sessionId={id} />;
}
