/**
 * One file of the Changes sheet: a changed file's hunks line by line, with
 * the new file's line numbers (the old one's for a removed line), a sign as
 * well as a tint, and arrows to the previous and next changed file. A file
 * the session left alone is shown read-only as the base commit has it, which
 * the Worker reads from GitHub (record 13). Patch and file text are the
 * sandbox's and GitHub's, drawn as text only.
 */
import type { DiffLine, ParsedDiffFile } from "@oncue/client";
import { useRouter } from "expo-router";
import { useEffect, useState } from "react";
import { FlatList, Image, Pressable, StyleSheet, View } from "react-native";
import { readArtifactText, readSessionFile, type SessionFileResult } from "../../api/sessions";
import { EmptyState } from "../../components/common";
import { useServices } from "../../services";
import { useTheme } from "../../theme/theme";
import { ROUND_SIZE, SPACE, TYPE } from "../../theme/tokens";
import { Icon } from "../../ui/Icon";
import { RoundButton } from "../../ui/RoundButton";
import { Text } from "../../ui/Text";
import { DetailSession, type SessionDetail } from "./DetailSession";
import {
  changedFiles,
  type FileDiff,
  fileDiff,
  fileFromPatch,
  hunkCounts,
  hunkWords,
  neighbours,
  pathParts,
} from "./model";
import { Counts, useClose } from "./parts";

export type DiffRow =
  | {
      readonly kind: "hunk";
      readonly key: string;
      readonly words: string;
      readonly additions: number;
      readonly deletions: number;
    }
  | { readonly kind: "line"; readonly key: string; readonly line: DiffLine };

/** A file's hunks as rows: a header per hunk, then its lines. Pure. */
export function diffRowsOf(file: ParsedDiffFile): readonly DiffRow[] {
  const rows: DiffRow[] = [];
  file.hunks.forEach((hunk, at) => {
    rows.push({ kind: "hunk", key: `h${at}`, words: hunkWords(hunk), ...hunkCounts(hunk) });
    hunk.lines.forEach((line, index) => {
      rows.push({ kind: "line", key: `${at}-${index}`, line });
    });
  });
  return rows;
}

/** The number a line shows: where it is in the new file, or the old one for a removed line. */
export function lineNumber(line: DiffLine): number | null {
  return line.kind === "removed" ? line.oldNumber : line.newNumber;
}

const SIGN = { added: "+", removed: "−", context: " " } as const;

function Line(props: { readonly line: DiffLine }) {
  const { colors } = useTheme();
  const { line } = props;
  const tint =
    line.kind === "added" ? colors.addBg : line.kind === "removed" ? colors.delBg : undefined;
  const number = lineNumber(line);
  return (
    <View
      style={[styles.line, tint === undefined ? null : { backgroundColor: tint }]}
      accessibilityLabel={`${line.kind === "context" ? "" : `${line.kind} `}line ${number ?? ""}: ${line.text}`}
    >
      <Text
        style={[styles.number, { color: colors.faint, backgroundColor: tint ?? colors.surface }]}
      >
        {number === null ? "" : String(number)}
      </Text>
      <Text style={[styles.code, { color: colors.text }]} selectable>
        {`${SIGN[line.kind]} ${line.text}`}
      </Text>
    </View>
  );
}

function Hunk(props: { readonly row: Extract<DiffRow, { kind: "hunk" }> }) {
  const { colors } = useTheme();
  return (
    <View style={[styles.hunk, { borderColor: colors.line }]}>
      <Text variant="sub" tone="muted" style={styles.grow}>
        {props.row.words}
      </Text>
      <Counts additions={props.row.additions} deletions={props.row.deletions} />
    </View>
  );
}

/** The diff a path shows, reading a stored patch when the inline one is not there. */
function useFileDiff(detail: SessionDetail, path: string): FileDiff | { readonly kind: "loading" } {
  const services = useServices();
  const shown = fileDiff(detail.view, path);
  const artifactId = shown.kind === "artifact" ? shown.artifactId : null;
  const [stored, setStored] = useState<{
    readonly key: string;
    readonly file: ParsedDiffFile | null;
  } | null>(null);
  const key = `${artifactId}:${path}`;
  useEffect(() => {
    if (artifactId === null || stored?.key === key) {
      return;
    }
    let current = true;
    void readArtifactText(services.api, detail.sessionId, artifactId).then((result) => {
      if (current) {
        setStored({ key, file: result.kind === "text" ? fileFromPatch(result.text, path) : null });
      }
    });
    return () => {
      current = false;
    };
  }, [services, detail.sessionId, artifactId, path, key, stored?.key]);
  if (shown.kind !== "artifact") {
    return shown;
  }
  if (stored?.key !== key) {
    return { kind: "loading" };
  }
  return stored.file === null ? { kind: "too_large" } : { kind: "lines", file: stored.file };
}

/** A file at the base commit, read once per path. */
function useBaseFile(sessionId: string, path: string, wanted: boolean): SessionFileResult | null {
  const services = useServices();
  const [result, setResult] = useState<{
    readonly path: string;
    readonly value: SessionFileResult;
  } | null>(null);
  useEffect(() => {
    if (!wanted) {
      return;
    }
    let current = true;
    void readSessionFile(services.api, sessionId, path).then((value) => {
      if (current) {
        setResult({ path, value });
      }
    });
    return () => {
      current = false;
    };
  }, [services, sessionId, path, wanted]);
  return result?.path === path ? result.value : null;
}

const FILE_WORDS: Partial<Record<SessionFileResult["kind"], string>> = {
  binary: "This file isn't text, so it can't be shown here.",
  too_large: "This file is too large to show here.",
  not_found: "This file isn't in the base commit.",
  not_a_file: "That is a folder, not a file.",
  reconnect_github: "GitHub needs to verify your access again. Reconnect GitHub in Settings.",
  denied: "You're signed out. Sign in again.",
  unavailable: "OnCue couldn't read this file. Try again.",
  unreachable: "OnCue couldn't be reached. Check the connection and try again.",
};

function BaseFile(props: { readonly result: SessionFileResult | null }) {
  const { colors } = useTheme();
  const { result } = props;
  if (result === null) {
    return <EmptyState title="Reading the file" sentence="As the session's base commit has it." />;
  }
  if (result.kind === "image") {
    return <Image source={{ uri: result.dataUri }} style={styles.image} resizeMode="contain" />;
  }
  if (result.kind !== "text") {
    return <EmptyState title="Can't show this file" sentence={FILE_WORDS[result.kind] ?? ""} />;
  }
  const lines = result.text.replace(/\n$/, "").split("\n");
  return (
    <FlatList
      data={lines}
      keyExtractor={(_, index) => String(index)}
      ListHeaderComponent={
        <Text variant="sub" tone="muted" style={styles.unchanged}>
          Unchanged in this session. Shown as the base commit has it.
        </Text>
      }
      renderItem={({ item, index }) => (
        <View style={styles.line}>
          <Text style={[styles.number, { color: colors.faint, backgroundColor: colors.surface }]}>
            {String(index + 1)}
          </Text>
          <Text style={[styles.code, { color: colors.text }]} selectable>
            {item}
          </Text>
        </View>
      )}
    />
  );
}

export function FileDiffBody(props: {
  readonly detail: SessionDetail;
  readonly path: string;
  readonly onOpenFile: (path: string) => void;
}) {
  const { detail, path } = props;
  const { colors, shadows } = useTheme();
  const close = useClose(detail.sessionId);
  const files = changedFiles(detail.view);
  const change = files.find((file) => file.path === path) ?? null;
  const diff = useFileDiff(detail, path);
  const base = useBaseFile(detail.sessionId, path, change === null);
  const { previous, next } = neighbours(files, path);
  const { name, folder } = pathParts(path);

  return (
    <View style={[styles.sheet, { backgroundColor: colors.bg }]}>
      <View style={styles.bar}>
        <RoundButton icon="back" label="Back to changes" onPress={close} />
        <View style={styles.title} accessible accessibilityRole="header">
          <Text variant="nav" numberOfLines={1}>
            {name}
          </Text>
          <Text variant="sub" tone="muted" numberOfLines={1}>
            {folder}
            {change === null ? null : (
              <>
                {" · "}
                <Counts additions={change.additions} deletions={change.deletions} />
              </>
            )}
          </Text>
        </View>
        {change === null ? null : (
          <View
            style={[
              styles.capsule,
              { backgroundColor: colors.glass, borderColor: colors.line, boxShadow: shadows.bar },
            ]}
          >
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Previous file"
              accessibilityState={{ disabled: previous === null }}
              disabled={previous === null}
              onPress={() => previous !== null && props.onOpenFile(previous)}
              style={[styles.slot, previous === null ? styles.off : null]}
            >
              <Icon name="chevronUp" />
            </Pressable>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Next file"
              accessibilityState={{ disabled: next === null }}
              disabled={next === null}
              onPress={() => next !== null && props.onOpenFile(next)}
              style={[styles.slot, next === null ? styles.off : null]}
            >
              <Icon name="chevronDown" />
            </Pressable>
          </View>
        )}
      </View>
      {change === null ? (
        <BaseFile result={base} />
      ) : diff.kind === "lines" ? (
        diff.file.binary ? (
          <EmptyState title="A binary file" sentence="Its change can't be shown as lines." />
        ) : (
          <FlatList
            data={diffRowsOf(diff.file) as DiffRow[]}
            keyExtractor={(row) => row.key}
            renderItem={({ item }) =>
              item.kind === "hunk" ? <Hunk row={item} /> : <Line line={item.line} />
            }
            testID="diff-lines"
          />
        )
      ) : diff.kind === "loading" || diff.kind === "artifact" ? (
        <EmptyState
          title="Reading the diff"
          sentence="It was stored apart from the session's log."
        />
      ) : diff.kind === "too_large" ? (
        <EmptyState
          title="Diff too large to show here"
          sentence="Open the session in the browser to read this file's change."
        />
      ) : (
        <EmptyState
          title="No diff for this file yet"
          sentence="It appears once the sandbox reports the session's changes."
        />
      )}
    </View>
  );
}

export function FileDiffScreen(props: { readonly sessionId: string; readonly path: string }) {
  const router = useRouter();
  return (
    <DetailSession sessionId={props.sessionId}>
      {(detail) => (
        <FileDiffBody
          detail={detail}
          path={props.path}
          onOpenFile={(path) => router.setParams({ file: path })}
        />
      )}
    </DetailSession>
  );
}

const styles = StyleSheet.create({
  sheet: { flex: 1 },
  bar: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    paddingTop: 16,
    paddingHorizontal: SPACE.lg,
    paddingBottom: 10,
  },
  title: { flex: 1, minWidth: 0 },
  capsule: {
    height: ROUND_SIZE,
    borderRadius: ROUND_SIZE / 2,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: "row",
    alignItems: "center",
    paddingHorizontal: 4,
  },
  slot: { width: 40, height: 40, borderRadius: 20, alignItems: "center", justifyContent: "center" },
  off: { opacity: 0.3 },
  grow: { flex: 1 },
  hunk: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingVertical: 7,
    paddingHorizontal: 14,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  line: { flexDirection: "row" },
  number: {
    ...TYPE.code,
    width: 42,
    textAlign: "right",
    paddingRight: 8,
    fontVariant: ["tabular-nums"],
  },
  code: { ...TYPE.code, flex: 1, paddingHorizontal: 10 },
  unchanged: { paddingHorizontal: SPACE.xl, paddingBottom: 10 },
  image: { flex: 1, margin: SPACE.lg },
});
