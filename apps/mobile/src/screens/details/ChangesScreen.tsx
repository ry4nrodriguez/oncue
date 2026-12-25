/**
 * Changes (record 13, "Review panel", on a phone): the session's changed
 * files with their counts, or every file of the repository at the diff's
 * head with the changed ones marked; how OnCue's checks stand; Run checks;
 * and Push. A row opens that file's diff, or, for a file the session left
 * alone, the file as the base commit has it.
 */
import { gitButtonStates } from "@oncue/client";
import type { FileChange } from "@oncue/protocol";
import { useRouter } from "expo-router";
import { useEffect, useMemo, useState } from "react";
import { FlatList, Pressable, StyleSheet, View } from "react-native";
import { pushAction, runChecksAction } from "../../actions/session-commands";
import { readArtifactText } from "../../api/sessions";
import { EmptyState } from "../../components/common";
import { useServices } from "../../services";
import { useTheme } from "../../theme/theme";
import { SPACE } from "../../theme/tokens";
import { Button } from "../../ui/Button";
import { Icon } from "../../ui/Icon";
import { Segmented } from "../../ui/Segmented";
import { Text } from "../../ui/Text";
import { DetailSession, type SessionDetail } from "./DetailSession";
import { changedFiles, checksLine, filesWord, listingPaths, pathParts } from "./model";
import { Counts, DetailSheet, Footer, Note } from "./parts";
import { bindAction } from "./use-action";

type Scope = "changed" | "all";

const SCOPES = [
  { value: "changed", label: "Changed" },
  { value: "all", label: "All files" },
] as const;

/** The repository's paths at the diff's head, from the tree listing the bridge stored. */
function useListing(detail: SessionDetail, wanted: boolean): readonly string[] | "failed" | null {
  const services = useServices();
  const artifactId = detail.view.git.sessionDiff?.tree?.artifactId ?? null;
  const [listing, setListing] = useState<{
    readonly id: string;
    readonly paths: readonly string[] | "failed";
  } | null>(null);
  useEffect(() => {
    if (!wanted || artifactId === null || listing?.id === artifactId) {
      return;
    }
    let current = true;
    void readArtifactText(services.api, detail.sessionId, artifactId).then((result) => {
      if (current) {
        setListing({
          id: artifactId,
          paths: result.kind === "text" ? listingPaths(result.text) : "failed",
        });
      }
    });
    return () => {
      current = false;
    };
  }, [services, detail.sessionId, artifactId, wanted, listing?.id]);
  return listing?.id === artifactId ? listing.paths : null;
}

function FileRow(props: {
  readonly path: string;
  readonly change: FileChange | null;
  readonly onPress: () => void;
}) {
  const { colors } = useTheme();
  const { name, folder } = pathParts(props.path);
  const { change } = props;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={
        change === null
          ? `${props.path}, unchanged`
          : `${props.path}, ${change.status}, ${change.additions} added, ${change.deletions} removed`
      }
      onPress={props.onPress}
      style={({ pressed }) => [
        styles.file,
        { borderColor: colors.line },
        pressed ? { backgroundColor: colors.surface } : null,
      ]}
    >
      <Icon name="file" size="sm" color={colors.muted} />
      <View style={styles.grow}>
        <View style={styles.nameLine}>
          <Text variant="body" numberOfLines={1} style={styles.name}>
            {name}
          </Text>
          {change?.status === "added" ? (
            <Text
              variant="caption"
              tone="positive"
              style={[styles.badge, { backgroundColor: colors.addBg }]}
            >
              NEW
            </Text>
          ) : change?.status === "deleted" ? (
            <Text
              variant="caption"
              tone="danger"
              style={[styles.badge, { backgroundColor: colors.delBg }]}
            >
              DELETED
            </Text>
          ) : null}
        </View>
        <Text variant="sub" tone="muted" numberOfLines={1}>
          {folder}
        </Text>
      </View>
      {change === null ? null : (
        <Counts additions={change.additions} deletions={change.deletions} variant="callout" />
      )}
    </Pressable>
  );
}

export function ChangesBody(props: {
  readonly detail: SessionDetail;
  readonly onOpenFile: (path: string) => void;
}) {
  const { detail } = props;
  const { view, actions } = detail;
  const { colors } = useTheme();
  const [scope, setScope] = useState<Scope>("changed");
  const files = changedFiles(view);
  const listing = useListing(detail, scope === "all");
  const byPath = useMemo(() => new Map(files.map((file) => [file.path, file])), [files]);
  const rows: readonly string[] =
    scope === "changed"
      ? files.map((file) => file.path)
      : Array.isArray(listing)
        ? listing
        : files.map((file) => file.path);
  const checks = checksLine(view);
  const git = gitButtonStates(view, {
    existingBranch: detail.row?.branchMode === "existing_branch",
  });
  const run = view.run;
  const checksOff =
    run === null || run.model === null
      ? "Nothing to check yet."
      : run.outcome === null
        ? "Available when this run ends."
        : null;
  const runChecks = bindAction(actions, runChecksAction(run));
  const push = bindAction(actions, pushAction());
  const branch = view.git.namedBranch ?? detail.row?.taskBranch ?? null;

  return (
    <DetailSheet
      sessionId={detail.sessionId}
      title="Changes"
      subtitle={
        <Text variant="sub" tone="muted" numberOfLines={1}>
          <Counts additions={view.git.additions} deletions={view.git.deletions} />
          {` · ${filesWord(files.length)}${branch === null ? "" : ` · ${branch}`}`}
        </Text>
      }
    >
      <View style={styles.bleed}>
        <View style={styles.segment}>
          <Segmented options={SCOPES} value={scope} onChange={setScope} />
        </View>
        {scope === "all" && listing === "failed" ? (
          <Note>OnCue couldn't read the file list, so only the changed files are shown.</Note>
        ) : null}
        {rows.length === 0 ? (
          <EmptyState
            title="No changes yet"
            sentence="Files the agent changes appear here, with what changed in each."
          />
        ) : (
          <FlatList
            style={[styles.list, { borderColor: colors.line }]}
            data={rows as string[]}
            keyExtractor={(path) => path}
            renderItem={({ item }) => (
              <FileRow
                path={item}
                change={byPath.get(item) ?? null}
                onPress={() => props.onOpenFile(item)}
              />
            )}
            ListFooterComponent={
              checks === null ? undefined : (
                <View style={styles.checks} testID="checks-line">
                  <Icon
                    name={checks.tone === "danger" ? "close" : "check"}
                    size="sm"
                    color={
                      checks.tone === "positive"
                        ? colors.positive
                        : checks.tone === "danger"
                          ? colors.danger
                          : colors.muted
                    }
                  />
                  <Text variant="callout" tone={checks.tone}>
                    {checks.words}
                  </Text>
                </View>
              )
            }
          />
        )}
        <Note testID="push-off">{git.pushOff ?? checksOff}</Note>
        <Note tone="danger">{push.problem ?? runChecks.problem ?? git.refusal}</Note>
        <Footer>
          <View style={styles.grow}>
            <Button
              label="Run checks"
              variant="quiet"
              full
              disabled={checksOff !== null || runChecks.busy}
              onPress={runChecks.press}
            />
          </View>
          <View style={styles.grow}>
            <Button
              label={git.pushOff === "Pushing…" || push.busy ? "Pushing…" : "Push"}
              full
              disabled={git.pushOff !== null || push.busy}
              onPress={push.press}
            />
          </View>
        </Footer>
      </View>
    </DetailSheet>
  );
}

export function ChangesScreen(props: { readonly sessionId: string }) {
  const router = useRouter();
  return (
    <DetailSession sessionId={props.sessionId}>
      {(detail) => (
        <ChangesBody
          detail={detail}
          onOpenFile={(path) =>
            router.push({
              pathname: "/sessions/[id]/changes/[file]",
              params: { id: props.sessionId, file: path },
            })
          }
        />
      )}
    </DetailSession>
  );
}

const styles = StyleSheet.create({
  bleed: { flex: 1, marginHorizontal: -SPACE.lg },
  segment: { paddingTop: 2, paddingHorizontal: SPACE.lg, paddingBottom: 10 },
  list: { flex: 1, borderTopWidth: StyleSheet.hairlineWidth },
  file: {
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
    minHeight: 58,
    paddingHorizontal: SPACE.xl,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  grow: { flex: 1, minWidth: 0 },
  nameLine: { flexDirection: "row", alignItems: "center", gap: 6 },
  name: { flexShrink: 1 },
  badge: { borderRadius: 5, paddingHorizontal: 5, overflow: "hidden", fontWeight: "600" },
  checks: { flexDirection: "row", alignItems: "center", gap: 10, padding: SPACE.xl },
});
