/**
 * Pull request (records 07 and 13): the branch and where it goes, the pull
 * request's state and number with a link to GitHub, GitHub's checks with
 * Refresh, the review comments, and the browser's git buttons with the same
 * rules (`gitButtonStates`): Push, Push anyway, Create draft PR, Update from
 * base, and Delete branch. A button that cannot work says why beneath it,
 * and the object's newest refusal is shown in its own words. The pull request
 * is read on GitHub; nothing here edits it.
 */
import { gitButtonStates, resolveConflictsMessage, sandboxIsLive } from "@oncue/client";
import * as WebBrowser from "expo-web-browser";
import { useEffect, useState } from "react";
import { Alert, Pressable, ScrollView, StyleSheet, View } from "react-native";
import {
  cleanupAction,
  messageAction,
  openPullRequestAction,
  pushAction,
  refreshFeedbackAction,
  updateFromBaseAction,
} from "../../actions/session-commands";
import { useTheme } from "../../theme/theme";
import { MONO, RADIUS, SPACE } from "../../theme/tokens";
import { Button } from "../../ui/Button";
import { Icon } from "../../ui/Icon";
import { Text } from "../../ui/Text";
import { DetailSession, type SessionDetail } from "./DetailSession";
import {
  agoWords,
  ciGapWords,
  ciTone,
  ciWord,
  latestPushAt,
  pullRequestUrl,
  pullRequestWord,
  reviewComments,
} from "./model";
import { Counts, DetailSheet, Footer, Group, GroupLabel, GroupRow, Note, Spinner } from "./parts";
import { bindAction } from "./use-action";

const NOT_NAMED = "Named when the session first pushes.";

function useNow(intervalMs: number): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(timer);
  }, [intervalMs]);
  return now;
}

/** Opens GitHub in the in-app browser; only an https github.com link gets here. */
function openOnGitHub(url: string): void {
  void WebBrowser.openBrowserAsync(url).catch(() => undefined);
}

export function PullRequestBody(props: {
  readonly detail: SessionDetail;
  readonly open?: (url: string) => void;
}) {
  const { detail } = props;
  const { view, actions, row } = detail;
  const { colors } = useTheme();
  const now = useNow(30_000);
  const open = props.open ?? openOnGitHub;
  const existing = row?.branchMode === "existing_branch";
  const states = gitButtonStates(view, { existingBranch: existing });
  const pullRequest = view.git.pullRequest;
  const branch = view.git.namedBranch ?? row?.taskBranch ?? null;
  const base = pullRequest?.baseBranch ?? row?.baseBranch ?? "the default branch";
  const url =
    pullRequest === null ? null : pullRequestUrl(pullRequest, row?.repositoryFullName ?? null);
  const pushedAt = latestPushAt(view);
  const ci = view.ci.head;
  const comments = reviewComments(view);
  const ciGap = ciGapWords(view.ci.readFailure);

  const push = bindAction(actions, pushAction());
  const pushAnyway = bindAction(actions, pushAction({ pushAnyway: true }));
  const createPr = bindAction(actions, openPullRequestAction());
  const refresh = bindAction(actions, refreshFeedbackAction());
  const update = bindAction(actions, updateFromBaseAction());
  const cleanup = bindAction(actions, cleanupAction());
  const resolve = bindAction(
    actions,
    messageAction({
      run: view.run,
      text: resolveConflictsMessage(states.conflictFiles),
      sandboxLive: sandboxIsLive(view.sandbox.state),
    }),
  );
  const problem =
    push.problem ??
    pushAnyway.problem ??
    createPr.problem ??
    update.problem ??
    cleanup.problem ??
    refresh.problem;

  const confirmCleanup = () => {
    Alert.alert(
      "Delete the branch on GitHub?",
      `This deletes ${branch ?? "the branch"} and its saved checkpoint on GitHub. The pull request stays as it is.`,
      [
        { text: "Cancel", style: "cancel" },
        { text: "Delete branch", style: "destructive", onPress: cleanup.press },
      ],
    );
  };

  return (
    <DetailSheet
      sessionId={detail.sessionId}
      title="Pull request"
      subtitle={
        <Text variant="sub" tone="muted" numberOfLines={1} style={styles.mono}>
          {branch === null ? NOT_NAMED : `${branch} → ${base}`}
        </Text>
      }
    >
      <View style={styles.bleed}>
        <ScrollView contentContainerStyle={styles.scroll}>
          <View style={[styles.card, { borderColor: colors.line }]} testID="pr-card">
            {pullRequest === null ? (
              <>
                <Text variant="row" strong>
                  No pull request yet
                </Text>
                <Text variant="sub" tone="muted">
                  {states.pullRequestOff ??
                    "Create a draft pull request to open the branch for review on GitHub."}
                </Text>
              </>
            ) : (
              <>
                <View style={styles.cardHead}>
                  <View style={[styles.state, { backgroundColor: colors.surface2 }]}>
                    <Icon name="pullRequest" size="xs" color={colors.muted} />
                    <Text variant="sub" tone="muted" strong>
                      {pullRequestWord(pullRequest)}
                    </Text>
                  </View>
                  <Text variant="sub" tone="muted" style={styles.number}>
                    {`#${pullRequest.number}`}
                  </Text>
                  <View style={styles.grow} />
                  {url === null ? null : (
                    <Pressable
                      accessibilityRole="link"
                      accessibilityLabel={`Open pull request ${pullRequest.number} on GitHub`}
                      onPress={() => open(url)}
                      style={styles.link}
                    >
                      <Text variant="callout" tone="link">
                        GitHub
                      </Text>
                      <Icon name="external" size="xs" color={colors.link} />
                    </Pressable>
                  )}
                </View>
                <Text variant="row" strong numberOfLines={2}>
                  {pullRequest.title ?? `Pull request #${pullRequest.number}`}
                </Text>
                <Text variant="sub" tone="muted">
                  {`${view.git.commits.length} ${view.git.commits.length === 1 ? "commit" : "commits"}`}
                  {pushedAt === null ? "" : ` · pushed ${agoWords(pushedAt, now)}`}
                  {" · "}
                  <Counts additions={view.git.additions} deletions={view.git.deletions} />
                </Text>
              </>
            )}
          </View>

          {states.baseUpdateLine === null ? null : (
            <Note tone={states.conflictFiles.length > 0 ? "attentionText" : "muted"}>
              {states.baseUpdateLine}
            </Note>
          )}
          {states.branchDeletedLine === null ? null : <Note>{states.branchDeletedLine}</Note>}

          {pullRequest === null && ci === null && ciGap === null ? null : (
            <>
              <View style={styles.labelRow}>
                <View style={styles.grow}>
                  <GroupLabel>GitHub checks</GroupLabel>
                </View>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="Refresh GitHub checks"
                  disabled={refresh.busy}
                  onPress={refresh.press}
                  style={styles.refresh}
                >
                  <Icon name="refresh" size="sm" color={colors.muted} />
                </Pressable>
              </View>
              <Group testID="ci-group">
                {ci === null || ci.checks.length === 0 ? (
                  <GroupRow last>
                    <Text variant="callout" tone="muted">
                      {ciGap ?? (ci === null ? "Not read yet." : "No checks on this commit.")}
                    </Text>
                  </GroupRow>
                ) : (
                  ci.checks.map((check, index) => {
                    const tone = ciTone(check);
                    return (
                      <GroupRow key={check.checkRunId} last={index === ci.checks.length - 1}>
                        {tone === "running" ? (
                          <Spinner />
                        ) : (
                          <Icon
                            name={tone === "failed" ? "close" : "check"}
                            size="sm"
                            color={
                              tone === "passed"
                                ? colors.positive
                                : tone === "failed"
                                  ? colors.danger
                                  : colors.muted
                            }
                          />
                        )}
                        <Text variant="callout" style={styles.grow} numberOfLines={1}>
                          {check.name}
                        </Text>
                        <Text variant="sub" tone="muted">
                          {ciWord(check)}
                        </Text>
                      </GroupRow>
                    );
                  })
                )}
              </Group>
            </>
          )}

          {pullRequest === null ? null : (
            <>
              <GroupLabel>Review</GroupLabel>
              <Group testID="review-group">
                {comments.length === 0 ? (
                  <GroupRow last>
                    <Text variant="callout" tone="muted">
                      No comments yet
                    </Text>
                  </GroupRow>
                ) : (
                  comments.map((item, index) => (
                    <GroupRow key={item.reviewItemId} last={index === comments.length - 1}>
                      <View style={[styles.grow, styles.comment]}>
                        <Text variant="sub" tone="muted" numberOfLines={1}>
                          {item.author}
                          {item.location === null ? "" : ` · ${item.location.path}`}
                        </Text>
                        <Text variant="callout" numberOfLines={3}>
                          {item.body}
                        </Text>
                      </View>
                    </GroupRow>
                  ))
                )}
              </Group>
            </>
          )}

          <View style={styles.more}>
            <Button
              label="Update from base"
              variant="outline"
              size="sm"
              disabled={states.updateOff !== null || update.busy}
              onPress={update.press}
            />
            {states.conflictFiles.length > 0 ? (
              <Button
                label="Ask the agent to resolve"
                variant="outline"
                size="sm"
                disabled={resolve.busy}
                onPress={resolve.press}
              />
            ) : null}
            {states.offersCleanup ? (
              <Button
                label="Delete branch"
                variant="danger"
                size="sm"
                disabled={cleanup.busy}
                onPress={confirmCleanup}
              />
            ) : null}
          </View>
          <Note>{states.updateOff}</Note>
        </ScrollView>
        <Note testID="git-off">
          {states.pushOff ?? (states.hasPullRequest ? null : states.pullRequestOff)}
        </Note>
        <Note tone="danger" testID="git-problem">
          {problem ?? states.refusal}
        </Note>
        <Footer>
          {states.offersPushAnyway && states.pushOff === null ? (
            <View style={styles.grow}>
              <Button
                label="Push anyway"
                variant="quiet"
                full
                disabled={pushAnyway.busy}
                onPress={pushAnyway.press}
              />
            </View>
          ) : null}
          {states.hasPullRequest ? null : (
            <View style={styles.grow}>
              <Button
                label="Create draft PR"
                variant="quiet"
                full
                disabled={states.pullRequestOff !== null || createPr.busy}
                onPress={createPr.press}
              />
            </View>
          )}
          <View style={styles.grow}>
            <Button
              label={states.pushOff === "Pushing…" || push.busy ? "Pushing…" : "Push"}
              full
              disabled={states.pushOff !== null || push.busy}
              onPress={push.press}
            />
          </View>
        </Footer>
      </View>
    </DetailSheet>
  );
}

export function PullRequestScreen(props: { readonly sessionId: string }) {
  return (
    <DetailSession sessionId={props.sessionId}>
      {(detail) => <PullRequestBody detail={detail} />}
    </DetailSession>
  );
}

const styles = StyleSheet.create({
  bleed: { flex: 1, marginHorizontal: -SPACE.lg },
  scroll: { paddingBottom: SPACE.lg },
  mono: { fontFamily: MONO, fontSize: 12 },
  card: {
    marginHorizontal: SPACE.lg,
    borderWidth: 1,
    borderRadius: RADIUS.card + 2,
    padding: SPACE.lg,
    gap: 10,
  },
  cardHead: { flexDirection: "row", alignItems: "center", gap: 8 },
  state: {
    height: 26,
    borderRadius: 13,
    paddingHorizontal: 10,
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  number: { fontVariant: ["tabular-nums"] },
  grow: { flex: 1, minWidth: 0 },
  link: { flexDirection: "row", alignItems: "center", gap: 4, paddingVertical: 4 },
  labelRow: { flexDirection: "row", alignItems: "flex-end", paddingRight: SPACE.lg + 4 },
  refresh: { padding: 6, marginBottom: 2 },
  comment: { paddingVertical: 10, gap: 2 },
  more: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 8,
    paddingHorizontal: SPACE.lg,
    paddingTop: SPACE.lg,
  },
});
