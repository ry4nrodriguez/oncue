import { useIsFocused, useLocalSearchParams } from "expo-router";
import { SessionScreen } from "../../src/screens/SessionScreen";

export default function SessionRoute() {
  const params = useLocalSearchParams<{ id: string; title?: string; place?: string }>();
  const focused = useIsFocused();
  return (
    <SessionScreen
      focused={focused}
      sessionId={params.id}
      title={params.title ?? "Session"}
      place={params.place === undefined || params.place.length === 0 ? null : params.place}
    />
  );
}
