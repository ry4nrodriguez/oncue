/**
 * One timeline unit (`foldTurns` in `@oncue/client`) as a row: the person's
 * messages in a warm bubble, the agent's answers as Markdown, each turn's work
 * folded behind one line that opens on tap, and a quiet line for each row
 * that waits on the person, whose card with the answers sits above the
 * composer. A step that broke opens by itself once; each answered turn ends
 * with its copy button and the time.
 */
import {
  displayModelName,
  formatWholeElapsed,
  isPicture,
  messageMarkdown,
  pictureCaption,
  summarizeTool,
  type TurnUnit,
  type WorkEntry,
  type WorkUnit,
} from "@oncue/client";
import type { SessionView, TimelineItem, ToolView } from "@oncue/protocol";
import { setStringAsync } from "expo-clipboard";
import { memo, useEffect, useRef, useState } from "react";
import { Pressable, StyleSheet, View } from "react-native";
import { Markdown } from "../markdown/Markdown";
import { useTheme } from "../theme/theme";
import { SPACE } from "../theme/tokens";
import { Bubble } from "../ui/Bubble";
import { CodeBox, type CodeSection } from "../ui/CodeBox";
import { Fold } from "../ui/Fold";
import { Icon, type IconName } from "../ui/Icon";
import { StatusMark } from "../ui/StatusMark";
import { Text } from "../ui/Text";
import { ToolRow } from "../ui/ToolRow";
import { approvalRow, itemLine, questionRow, type WaitingRow } from "./describe";
import { useRevealed } from "./reveal";
import { Screenshot } from "./Screenshot";
import { drawsTheSame } from "./turn-units";
import { currentStep, turnBroke, workedMs } from "./work-line";

/** The words of a message, with what has streamed in so far for one still being written. */
export function messageText(
  view: SessionView,
  messageId: TimelineItem & { kind: "message" },
): string {
  const message = view.messages.get(messageId.messageId);
  if (message === undefined) {
    return "";
  }
  const settled = messageMarkdown(message);
  if (!message.streaming) {
    return settled;
  }
  const live = (view.live.messages.get(message.messageId) ?? [])
    .filter((part) => part.type === "text")
    .map((part) => part.text)
    .join("");
  return [settled, live].filter((text) => text.length > 0).join("\n\n");
}

/** Each kind of step's icon, as the design draws them: ran, read, edited, searched, the web. */
export function toolIcon(category: ToolView["category"]): IconName {
  switch (category) {
    case "shell":
    case "verification":
      return "terminal";
    case "git_local":
    case "git_remote":
      return "branch";
    case "file_read":
      return "read";
    case "file_write":
      return "edit";
    case "search":
      return "search";
    case "web":
    case "browser":
      return "globe";
    case "artifact":
      return "file";
    case "policy_propose":
      return "shield";
    default:
      return "terminal";
  }
}

function itemIcon(item: TimelineItem): IconName {
  switch (item.kind) {
    case "run":
      return item.transition === "failed" ||
        item.transition === "blocked" ||
        item.transition === "interrupted"
        ? "close"
        : item.transition === "verified" || item.transition === "completed_with_warnings"
          ? "check"
          : "terminal";
    case "commit":
    case "push":
    case "branch_renamed":
      return "branch";
    case "pull_request":
    case "review":
      return "pullRequest";
    case "secrets":
    case "secrets_supplied":
      return "key";
    case "artifact":
    case "changes":
      return "file";
    case "policy":
      return "shield";
    case "plan":
      return "read";
    case "progress":
      return "sandbox";
    case "check":
    case "verification":
      return "check";
    default:
      return "chevronRight";
  }
}

/**
 * A row that waits on the person: while open, a yellow dot and one line (its
 * card, with the answers and the whole detail, is above the composer); once
 * settled, how it was answered, quietly.
 */
function Waiting(props: { readonly row: WaitingRow }) {
  const { row } = props;
  if (!row.open) {
    return (
      <View accessible accessibilityLabel={`${row.title}. ${row.detail}`} testID="waiting-settled">
        <Text variant="callout" tone="muted">
          {row.title}
        </Text>
      </View>
    );
  }
  return (
    <View
      style={styles.waiting}
      accessible
      accessibilityLabel={`${row.title}. ${row.detail}`}
      testID="waiting-open"
    >
      <StatusMark kind="needs_you" />
      <Text variant="callout" tone="attentionText" style={styles.grow} numberOfLines={1}>
        {row.title}
      </Text>
    </View>
  );
}

function ToolDetail(props: { readonly tool: ToolView }) {
  const { tool } = props;
  const summary = summarizeTool(tool);
  const output = tool.output.map((chunk) => chunk.text).join("");
  // A command reads as the line that was typed; anything else as what it was given.
  const sections: CodeSection[] = [
    summary.kind === "command"
      ? {
          title: "Shell",
          text: `$ ${summary.target}`,
          onCopy: () => void setStringAsync(summary.target).catch(() => undefined),
        }
      : { title: "Input", text: JSON.stringify(tool.input, null, 2) },
  ];
  if (output.length > 0 || tool.failure !== null) {
    sections.push({
      title: "Output",
      text: output.length > 4000 ? `${output.slice(0, 4000)}\n…` : output,
      output: true,
      ...(tool.failure === null
        ? {}
        : {
            trailing: (
              <Text variant="caption" tone="danger">
                {`Failed: ${tool.failure.category.replace(/_/g, " ")}`}
              </Text>
            ),
          }),
    });
  }
  return (
    <View style={styles.detail}>
      <CodeBox sections={sections} />
      {tool.outputDropped ? (
        <Text variant="sub" tone="muted">
          Some output arrived before this phone connected and is not shown.
        </Text>
      ) : null}
    </View>
  );
}

/** A refused, declined, or expired call never ran; its row already says so and stays closed. */
const DENIALS: ReadonlySet<string> = new Set([
  "denied_by_policy",
  "approval_rejected",
  "approval_expired",
]);

/** Whether a call broke in a way worth opening for: it ran, and it failed. */
export function opensByItself(tool: Pick<ToolView, "failure">): boolean {
  return tool.failure !== null && !DENIALS.has(tool.failure.category);
}

/**
 * A tool call in a few words; a tap opens what it was given and what it
 * printed. A call that broke opens by itself, once, so the reason needs no
 * tap; the reader's own open or close then stands.
 */
function ToolLine(props: { readonly tool: ToolView }) {
  const { tool } = props;
  const broke = opensByItself(tool);
  const [open, setOpen] = useState(broke);
  const opened = useRef(broke);
  useEffect(() => {
    if (broke && !opened.current) {
      opened.current = true;
      setOpen(true);
    }
  }, [broke]);
  const summary = summarizeTool(tool);
  return (
    <View>
      <ToolRow
        icon={toolIcon(tool.category)}
        verb={summary.verb}
        target={summary.target}
        mono={summary.kind === "command"}
        failed={tool.failure !== null}
        expanded={open}
        onPress={() => setOpen((value) => !value)}
        testID={`tool-${tool.toolCallId}`}
      />
      {open ? <ToolDetail tool={tool} /> : null}
    </View>
  );
}

/** A picture from the agent's browser, drawn as one wherever its artifact row falls. */
function pictureOf(
  view: SessionView,
  item: TimelineItem,
): { readonly sessionId: string; readonly artifactId: string } | null {
  return item.kind === "artifact" &&
    view.sessionId !== null &&
    isPicture(view.artifacts.get(item.artifactId))
    ? { sessionId: view.sessionId, artifactId: item.artifactId }
    : null;
}

function PictureRow(props: {
  readonly view: SessionView;
  readonly picture: { readonly sessionId: string; readonly artifactId: string };
}) {
  const { view, picture } = props;
  return (
    <Screenshot
      sessionId={picture.sessionId}
      artifactId={picture.artifactId}
      caption={pictureCaption(view, picture.artifactId)}
    />
  );
}

function ItemLine(props: { readonly view: SessionView; readonly item: TimelineItem }) {
  const { view, item } = props;
  const picture = pictureOf(view, item);
  if (picture !== null) {
    return <PictureRow view={view} picture={picture} />;
  }
  if (item.kind === "tool") {
    const tool = view.tools.get(item.toolCallId);
    return tool === undefined ? null : <ToolLine tool={tool} />;
  }
  if (item.kind === "message") {
    const text = messageText(view, item);
    return text.length === 0 ? null : (
      <Text variant="callout" tone="muted" style={styles.aside}>
        {text}
      </Text>
    );
  }
  const line = itemLine(view, item);
  return line === null ? null : <ToolRow icon={itemIcon(item)} target={line} />;
}

function Entry(props: { readonly view: SessionView; readonly entry: WorkEntry }) {
  const { view, entry } = props;
  if (entry.kind === "item") {
    return <ItemLine view={view} item={entry.item} />;
  }
  return (
    <>
      {entry.items.map((item) => (
        <ItemLine key={`${item.kind}-${item.sequence}`} view={view} item={item} />
      ))}
    </>
  );
}

/** Calls, notes, and sandbox steps: everything the open fold lists. */
function stepCount(unit: WorkUnit): number {
  const sandboxSteps = unit.sandbox.reduce(
    (sum, sandbox) => sum + sandbox.steps.filter((step) => step.housekeeping !== true).length,
    0,
  );
  return unit.entries.reduce(
    (sum, entry) => sum + (entry.kind === "activity" ? entry.items.length : 1),
    sandboxSteps,
  );
}

/** The clock a live turn's line counts by: a tick a second while it works, none otherwise. */
function useNow(ticking: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!ticking) {
      return;
    }
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [ticking]);
  return now;
}

/**
 * A turn's work behind one line, folded until the person opens it or a call
 * in it breaks; while it works, the line itself says what is happening.
 */
function WorkRow(props: { readonly view: SessionView; readonly unit: WorkUnit }) {
  const { view, unit } = props;
  const [open, setOpen] = useState(false);
  // A call that broke opens the fold once, so its reason needs no tap; the reader's own close then stands.
  const broke = turnBroke(view, unit, opensByItself);
  const openedForBreak = useRef(false);
  useEffect(() => {
    if (broke && !openedForBreak.current) {
      openedForBreak.current = true;
      setOpen(true);
    }
  }, [broke]);
  const steps = stepCount(unit);
  const now = useNow(unit.live);
  const ms = workedMs(view, unit, now);
  const elapsed = ms === null ? null : formatWholeElapsed(ms);
  // As the web's fold line: the time and the step in hand together, one shimmer through both.
  const headline = unit.live
    ? `Working${elapsed === null ? "…" : ` for ${elapsed}`} · ${currentStep(view, unit)}`
    : unit.empty
      ? "Nothing was done"
      : `Worked${elapsed === null ? "" : ` for ${elapsed}`} · ${steps} ${steps === 1 ? "step" : "steps"}`;
  return (
    <View style={styles.work}>
      <Fold
        label={headline}
        live={unit.live}
        open={open}
        onPress={() => setOpen((value) => !value)}
        testID={unit.key}
      />
      {open ? (
        <View style={styles.steps}>
          {unit.sandbox.flatMap((sandbox) =>
            sandbox.steps
              .filter((step) => step.housekeeping !== true)
              .map((step, index) => (
                <ToolRow
                  // biome-ignore lint/suspicious/noArrayIndexKey: a generation's steps keep their order.
                  key={`sandbox-${sandbox.generation}-${index}`}
                  icon="sandbox"
                  target={step.label}
                />
              )),
          )}
          {unit.entries.map((entry) => (
            <Entry key={entry.key} view={view} entry={entry} />
          ))}
        </View>
      ) : null}
    </View>
  );
}

function timeOfDay(iso: string): string {
  const at = new Date(iso);
  return Number.isNaN(at.getTime())
    ? ""
    : at.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
}

/** Under a turn's answer: copy it as Markdown, ask about it in a side chat, and the time it was settled. */
function Stamp(props: {
  readonly text: string;
  readonly at: string | null;
  readonly onAskAbout?: ((text: string) => void) | undefined;
}) {
  const { colors } = useTheme();
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) {
      return;
    }
    const timer = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(timer);
  }, [copied]);
  const time = props.at === null ? "" : timeOfDay(props.at);
  return (
    <View style={styles.stamp}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={copied ? "Copied" : "Copy response"}
        hitSlop={10}
        onPress={() =>
          void setStringAsync(props.text).then(
            () => setCopied(true),
            () => undefined,
          )
        }
        testID="copy-response"
      >
        <Icon
          name={copied ? "check" : "copy"}
          size="sm"
          color={copied ? colors.positive : colors.faint}
        />
      </Pressable>
      {props.onAskAbout === undefined ? null : (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Ask about this in a side chat"
          hitSlop={10}
          onPress={() => props.onAskAbout?.(props.text)}
          testID="ask-about-response"
        >
          <Icon name="chat" size="sm" color={colors.faint} />
        </Pressable>
      )}
      {time === "" ? null : (
        <Text variant="sub" tone="faint">
          {time}
        </Text>
      )}
    </View>
  );
}

/** An answer, its new words paced onto the screen while it is being written. */
function Answer(props: { readonly text: string; readonly writing: boolean }) {
  const shown = useRevealed(props.text, props.writing);
  return shown.length === 0 ? null : (
    <Markdown text={shown} growing={props.writing || shown !== props.text} />
  );
}

function TimelineRowInner(props: {
  readonly view: SessionView;
  readonly unit: TurnUnit;
  /** When a copy unit's answer was settled, for its stamp. */
  readonly stamp?: string | null;
  /** Quotes an answer into a side chat; absent where none can be asked. */
  readonly onAskAbout?: ((text: string) => void) | undefined;
}) {
  const { view, unit } = props;
  switch (unit.kind) {
    case "work":
      return <WorkRow view={view} unit={unit} />;
    case "copy":
      return <Stamp text={unit.text} at={props.stamp ?? null} onAskAbout={props.onAskAbout} />;
    case "model_change": {
      const model = view.runs.get(unit.runId)?.model;
      return (
        <Text variant="sub" tone="faint" style={styles.note}>
          Switched model
          {model === null || model === undefined ? "" : ` to ${displayModelName(model.modelId)}`}
        </Text>
      );
    }
    case "activity":
      return (
        <View style={styles.steps}>
          {unit.items.map((item) => (
            <ItemLine key={`${item.kind}-${item.sequence}`} view={view} item={item} />
          ))}
        </View>
      );
    case "item":
      break;
  }
  const item = unit.item;
  if (item.kind === "message") {
    const message = view.messages.get(item.messageId);
    const text = messageText(view, item);
    if (message === undefined) {
      return null;
    }
    if (message.role === "user") {
      return <Bubble text={text} />;
    }
    // Keyed by its message: the list reuses rows, and another answer's text is not this one's growing.
    return <Answer key={message.messageId} text={text} writing={message.streaming} />;
  }
  if (item.kind === "approval") {
    const row = approvalRow(view, item);
    return row === null ? null : <Waiting row={row} />;
  }
  if (item.kind === "question") {
    const row = questionRow(view, item);
    return row === null ? null : <Waiting row={row} />;
  }
  if (item.kind === "tool") {
    const tool = view.tools.get(item.toolCallId);
    return tool === undefined ? null : <ToolLine tool={tool} />;
  }
  const picture = pictureOf(view, item);
  if (picture !== null) {
    return <PictureRow view={view} picture={picture} />;
  }
  // A finished run never says "Done": the timeline's last line tells how it ended.
  if (item.kind === "run" && item.transition === "completed") {
    return null;
  }
  const line = itemLine(view, item);
  if (line === null) {
    return null;
  }
  // The pause the run is stopped on now waits on the person, as the design marks it.
  if (
    item.kind === "run" &&
    item.transition === "paused" &&
    view.runs.get(item.runId)?.state === "paused"
  ) {
    return <Waiting row={{ open: true, title: line, detail: "" }} />;
  }
  return (
    <ToolRow
      icon={itemIcon(item)}
      target={line}
      failed={item.kind === "run" && itemIcon(item) === "close"}
    />
  );
}

/** A streaming answer changes the view many times a second, and only its own row draws from that. */
export const TimelineRow = memo(
  TimelineRowInner,
  (before, after) =>
    before.unit === after.unit &&
    (before.stamp ?? null) === (after.stamp ?? null) &&
    drawsTheSame(before.view, after.view, after.unit),
);

const styles = StyleSheet.create({
  work: { gap: 10 },
  steps: { gap: 10, paddingLeft: 2 },
  detail: { gap: SPACE.xs, paddingTop: SPACE.sm },
  aside: { fontStyle: "italic" },
  note: { textAlign: "center" },
  waiting: { flexDirection: "row", alignItems: "center", gap: 10, minHeight: 24 },
  grow: { flex: 1, minWidth: 0 },
  stamp: { flexDirection: "row", alignItems: "center", gap: 14 },
});
