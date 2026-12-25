/**
 * Where to work: the repository, then what the session does with a branch
 * (a new task branch from it, or work on it directly) and which branch. The
 * list of branches is read when the sheet is open for a repository, at most
 * once a minute per search; the Worker reads the chosen branch from GitHub
 * again at the start and refuses the default branch, a protected one, or
 * one another session holds, so the rows' refusals are a courtesy.
 */
import type { BranchSummary, ListBranchesResult } from "@oncue/client";
import { useRouter } from "expo-router";
import { useEffect, useRef, useState } from "react";
import { ScrollView, StyleSheet, View } from "react-native";
import { useTheme } from "../../theme/theme";
import { SPACE } from "../../theme/tokens";
import { Icon } from "../../ui/Icon";
import { Segmented } from "../../ui/Segmented";
import { Sheet } from "../../ui/Sheet";
import { Text } from "../../ui/Text";
import { isChosenBranch, switchMode, workRefusal } from "./choices";
import { useNewSessionState } from "./NewSessionContext";
import { GroupLabel, PickRow, SearchField } from "./parts";

/** How long typing pauses before branches are asked for again. */
export const SEARCH_DEBOUNCE_MS = 250;

/** A search box shows once a list is this long or GitHub cut it short. */
const SEARCH_FROM = 8;

export function RepoSheet() {
  const state = useNewSessionState();
  const router = useRouter();
  const { colors } = useTheme();
  const [repoQuery, setRepoQuery] = useState("");
  const [branchQuery, setBranchQuery] = useState("");
  const [answer, setAnswer] = useState<{
    readonly repositoryId: string;
    readonly result: ListBranchesResult;
  } | null>(null);
  const asked = useRef(0);
  const repositoryId = state.repository?.id ?? null;
  const { branches } = state;

  useEffect(() => {
    if (repositoryId === null) {
      return;
    }
    const ask = asked.current + 1;
    asked.current = ask;
    const timer = setTimeout(
      () => {
        void branches(repositoryId, branchQuery).then((result) => {
          if (asked.current === ask) {
            setAnswer({ repositoryId, result });
          }
        });
      },
      branchQuery.length === 0 ? 0 : SEARCH_DEBOUNCE_MS,
    );
    return () => clearTimeout(timer);
  }, [repositoryId, branchQuery, branches]);

  const repositories = state.choices?.repositories ?? [];
  const shownRepositories =
    repoQuery.trim().length === 0
      ? repositories
      : repositories.filter((repository) =>
          repository.fullName.toLowerCase().includes(repoQuery.trim().toLowerCase()),
        );
  const result = answer !== null && answer.repositoryId === repositoryId ? answer.result : null;
  const listed = result?.kind === "listed" ? result.branches : null;
  const existing = state.branch.mode === "existing_branch";
  const close = () => router.back();
  const pickBranch = (branch: BranchSummary) => {
    // The default branch is named by its absence, as every older session was.
    state.chooseBranch({ name: branch.default ? null : branch.name, mode: state.branch.mode });
  };

  return (
    <Sheet title="Where to work" onClose={close}>
      <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={styles.content}>
        {repositories.length > SEARCH_FROM ? (
          <SearchField
            value={repoQuery}
            onChangeText={setRepoQuery}
            placeholder="Repositories"
            label="Search repositories"
          />
        ) : null}
        <GroupLabel>Repository</GroupLabel>
        {repositories.length === 0 ? (
          <Text variant="callout" tone="muted" style={styles.line}>
            {state.setupRead === "loading"
              ? "Loading repositories…"
              : "No repository is connected. Connect one in setup."}
          </Text>
        ) : null}
        {shownRepositories.map((repository) => (
          <PickRow
            key={repository.id}
            label={repository.fullName}
            lead={
              <Icon
                name="folder"
                size="sm"
                color={repository.id === repositoryId ? colors.text : colors.muted}
              />
            }
            chosen={repository.id === repositoryId}
            flush
            onPress={() => state.chooseRepository(repository.id)}
            testID={`repository-${repository.fullName}`}
          />
        ))}

        {repositoryId === null ? null : (
          <>
            <View style={[styles.divider, { backgroundColor: colors.line }]} />
            <GroupLabel>Branch</GroupLabel>
            <View style={styles.segment}>
              <Segmented
                options={[
                  { value: "new_branch", label: "New branch" },
                  { value: "existing_branch", label: "Existing branch" },
                ]}
                value={state.branch.mode}
                onChange={(mode) => state.chooseBranch(switchMode(state.branch, mode, listed))}
              />
            </View>
            {(listed !== null && listed.length > SEARCH_FROM) ||
            (result?.kind === "listed" && result.truncated) ||
            branchQuery.length > 0 ? (
              <View style={styles.branchSearch}>
                <SearchField
                  value={branchQuery}
                  onChangeText={setBranchQuery}
                  placeholder="Find a branch"
                  label="Find a branch"
                />
              </View>
            ) : null}
            <BranchRows
              result={result}
              existing={existing}
              chosen={(branch) => isChosenBranch(state.branch, branch)}
              onPick={pickBranch}
            />
            <Text variant="sub" tone="muted" style={styles.foot}>
              {existing
                ? "The session pushes straight to this branch."
                : "The agent names the new branch at its first push."}
            </Text>
          </>
        )}
      </ScrollView>
    </Sheet>
  );
}

function BranchRows(props: {
  readonly result: ListBranchesResult | null;
  readonly existing: boolean;
  readonly chosen: (branch: BranchSummary) => boolean;
  readonly onPick: (branch: BranchSummary) => void;
}) {
  const { result } = props;
  if (result === null) {
    return (
      <Text variant="callout" tone="muted" style={styles.line}>
        Loading branches…
      </Text>
    );
  }
  if (result.kind === "reconnect_github") {
    return (
      <Text variant="callout" tone="muted" style={styles.line}>
        Reconnect GitHub to list this repository's branches.
      </Text>
    );
  }
  if (result.kind !== "listed") {
    return (
      <Text variant="callout" tone="muted" style={styles.line}>
        OnCue couldn't list the branches. Try again in a moment.
      </Text>
    );
  }
  if (result.branches.length === 0) {
    return (
      <Text variant="callout" tone="muted" style={styles.line}>
        No branch matches.
      </Text>
    );
  }
  return (
    <View testID="branch-options">
      {result.branches.map((branch) => {
        const refusal = props.existing ? workRefusal(branch) : null;
        return (
          <PickRow
            key={branch.name}
            {...(props.existing ? {} : { prefix: "From" })}
            label={branch.name}
            mono
            flush
            chosen={props.chosen(branch)}
            off={refusal !== null}
            {...(refusal === null ? { onPress: () => props.onPick(branch) } : { tail: refusal })}
            testID={`branch-${branch.name}`}
          />
        );
      })}
    </View>
  );
}

const styles = StyleSheet.create({
  content: { paddingBottom: SPACE.xxl },
  line: { paddingHorizontal: 4, paddingVertical: 12 },
  divider: { height: 1, marginHorizontal: 4, marginTop: 10 },
  segment: { paddingBottom: 10 },
  branchSearch: { paddingBottom: 6 },
  foot: { paddingHorizontal: 4, paddingTop: 6 },
});
