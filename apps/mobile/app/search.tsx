import { useLocalSearchParams } from "expo-router";
import { SearchScreen } from "../src/screens/home/SearchScreen";

/** `repo` starts the search in one repository; `archived=only` lists archived sessions alone. */
export default function SearchRoute() {
  const params = useLocalSearchParams<{ repo?: string; archived?: string }>();
  return (
    <SearchScreen
      repository={params.repo === undefined || params.repo.length === 0 ? null : params.repo}
      archivedOnly={params.archived === "only"}
    />
  );
}
