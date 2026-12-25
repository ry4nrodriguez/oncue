import { useLocalSearchParams } from "expo-router";
import { RepositoryScreen } from "../../../src/screens/settings/RepositoryScreen";

/** `repo` is the repository's connection id, as `GET /api/repositories` names it. */
export default function RepositoryRoute() {
  const params = useLocalSearchParams<{ repo: string }>();
  return <RepositoryScreen repositoryConnectionId={params.repo} />;
}
