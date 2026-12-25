import { useLocalSearchParams } from "expo-router";
import { FileDiffScreen } from "../../../../src/screens/details/FileDiffScreen";

export default function FileDiffRoute() {
  const { id, file } = useLocalSearchParams<{ id: string; file: string }>();
  return <FileDiffScreen sessionId={id} path={file} />;
}
