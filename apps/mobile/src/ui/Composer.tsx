/**
 * The floating composer, drawn from its props and sending nothing itself.
 * Idle, its button is a grey Send; while a run works and nothing is typed it
 * is Stop; with words typed it is Send, which steers a working run. A screen
 * places it, usually floating above the bottom edge. `tall` is the
 * new-session shape: the words on top, and a bar under them with Add, the
 * screen's own chips, dictation, and Send. `canSend` false keeps Send grey
 * with words typed, for a moment nothing can be sent (the link is down),
 * while typing goes on.
 */
import { AFTER_THIS_LABEL } from "@oncue/client";
import type { ReactNode, Ref } from "react";
import { StyleSheet, TextInput, type TextInputInstance, View, type ViewStyle } from "react-native";
import type { Selection } from "../dictation/place";
import type { DictationButton } from "../dictation/use-dictation";
import { useTheme } from "../theme/theme";
import { RADIUS } from "../theme/tokens";
import { IconButton } from "./IconButton";
import { Text } from "./Text";

export type ComposerAction = "send" | "stop" | "send_off" | "stop_off";

/** Which button the composer ends with, from what is typed and whether a run works. */
export function composerAction(input: {
  readonly value: string;
  readonly working: boolean;
  readonly canStop: boolean;
  readonly canSend?: boolean;
}): ComposerAction {
  if (input.value.trim().length > 0) {
    return input.canSend === false ? "send_off" : "send";
  }
  if (input.working) {
    return input.canStop ? "stop" : "stop_off";
  }
  return "send_off";
}

/** The microphone in each of dictation's states. */
function DictationMic(props: DictationButton) {
  const { label, state, onPress } = props;
  const tap = onPress === undefined ? {} : { onPress };
  switch (state) {
    case "asking":
    case "starting":
      return <IconButton label={label} kind="active" icon="mic" {...tap} />;
    case "listening":
      return <IconButton label={label} kind="active" icon="mic" selected pulse {...tap} />;
    case "stopping":
      return <IconButton label={label} kind="off" icon="mic" />;
    case "denied":
    case "restricted":
      return <IconButton label={label} kind="refused" icon="micOff" {...tap} />;
    case "idle":
    case "keyboard":
      return <IconButton label={label} icon="mic" {...tap} />;
  }
}

export function Composer(props: {
  readonly placeholder: string;
  readonly value: string;
  readonly onChangeText?: (value: string) => void;
  /** A run is working, so an empty composer offers Stop. */
  readonly working?: boolean;
  readonly onSend?: () => void;
  readonly onStop?: () => void;
  readonly onAdd?: () => void;
  /** The microphone; left out, it is not drawn. */
  readonly dictation?: DictationButton;
  readonly editable?: boolean;
  readonly style?: ViewStyle;
  /** Words above, a bar of controls below. */
  readonly tall?: boolean;
  /** In a tall composer's bar, after Add: the screen's own chips. */
  readonly accessory?: ReactNode;
  /** Above the words: attachments on their way. */
  readonly above?: ReactNode;
  /** What Send does, for a screen reader: "Start session". */
  readonly sendLabel?: string;
  /** Send is drawn off even with words typed: a send is out, or something must settle first. */
  readonly sendDisabled?: boolean;
  /** The field itself: dictation sets its cursor, or focuses it for the keyboard's own dictation. */
  readonly inputRef?: Ref<TextInputInstance>;
  /** The cursor as the person moves it; the field keeps it, and nothing here sets it. */
  readonly onSelectionChange?: (selection: Selection) => void;
  /** False keeps Send off even with words typed: the link is down. */
  readonly canSend?: boolean;
  /**
   * The run is working, so the words may wait for the next run instead of
   * steering it: a second button beside Send, there only while Send is on.
   */
  readonly onSendAfter?: () => void;
}) {
  const { colors, shadows, scheme } = useTheme();
  const action = composerAction({
    value: props.value,
    working: props.working === true,
    canStop: props.onStop !== undefined,
    ...(props.canSend === undefined ? {} : { canSend: props.canSend }),
  });
  const sendLabel = props.sendLabel ?? "Send";
  const add =
    props.onAdd === undefined ? null : <IconButton label="Add" icon="plus" onPress={props.onAdd} />;
  const field = (
    <View style={[styles.field, props.tall ? styles.tallField : null]}>
      {/* A multiline field wraps its own placeholder; the design keeps it to one line. */}
      {props.value.length === 0 ? (
        <Text
          variant="body"
          tone="faint"
          numberOfLines={1}
          style={[styles.placeholder, props.tall ? styles.tallPlaceholder : null]}
          pointerEvents="none"
          accessibilityElementsHidden
          importantForAccessibility="no-hide-descendants"
        >
          {props.placeholder}
        </Text>
      ) : null}
      <TextInput
        ref={props.inputRef}
        style={[styles.input, props.tall ? styles.tallInput : null, { color: colors.text }]}
        value={props.value}
        onChangeText={props.onChangeText}
        onSelectionChange={(event) => props.onSelectionChange?.(event.nativeEvent.selection)}
        editable={props.editable !== false && props.onChangeText !== undefined}
        keyboardAppearance={scheme}
        multiline
        accessibilityLabel={props.placeholder}
      />
    </View>
  );
  const ending = (
    <>
      {props.dictation === undefined ? null : <DictationMic {...props.dictation} />}
      {action === "send" && props.sendDisabled !== true && props.onSendAfter !== undefined ? (
        <IconButton
          label={AFTER_THIS_LABEL}
          icon="later"
          onPress={props.onSendAfter}
          testID="composer-after-this"
        />
      ) : null}
      {action === "send" && props.sendDisabled === true ? (
        <IconButton label={`${sendLabel}, not now`} kind="off" />
      ) : action === "send" ? (
        <IconButton label={sendLabel} kind="send" onPress={props.onSend ?? (() => undefined)} />
      ) : action === "stop" ? (
        <IconButton label="Stop the run" kind="stop" onPress={props.onStop ?? (() => undefined)} />
      ) : action === "stop_off" ? (
        <IconButton label="Stop, unavailable" kind="off" icon="stop" />
      ) : (
        <IconButton
          label={
            props.value.trim().length > 0
              ? `${sendLabel}, unavailable`
              : `${sendLabel}, nothing typed`
          }
          kind="off"
        />
      )}
    </>
  );
  const surface = [
    styles.composer,
    props.tall ? styles.tall : null,
    { backgroundColor: colors.elev, borderColor: colors.line, boxShadow: shadows.card },
    props.style,
  ];
  if (props.tall) {
    return (
      <View style={surface} testID="composer">
        {props.above ?? null}
        {field}
        <View style={styles.bar}>
          {add}
          {/* Centred on the + beside it; a chip on its own keeps to the top of whatever holds it. */}
          {props.accessory == null ? null : <View style={styles.accessory}>{props.accessory}</View>}
          <View style={styles.grow} />
          {ending}
        </View>
      </View>
    );
  }
  return (
    <View style={[surface, styles.stack]} testID="composer">
      {props.above ?? null}
      <View style={styles.row}>
        {add}
        {field}
        {ending}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  composer: {
    borderRadius: RADIUS.composer,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 6,
    minHeight: 54,
    flexDirection: "row",
    alignItems: "flex-end",
    gap: 2,
  },
  tall: { flexDirection: "column", alignItems: "stretch", gap: 6, padding: 8, paddingTop: 12 },
  bar: { flexDirection: "row", alignItems: "center", gap: 4 },
  accessory: { flexDirection: "row", alignItems: "center", alignSelf: "center", gap: 6 },
  stack: { flexDirection: "column", alignItems: "stretch", gap: 6 },
  row: { flexDirection: "row", alignItems: "flex-end", gap: 2 },
  grow: { flex: 1 },
  field: { flex: 1, minWidth: 0, justifyContent: "center" },
  tallField: { flex: 0, minHeight: 50, justifyContent: "flex-start", paddingHorizontal: 2 },
  placeholder: { position: "absolute", left: 6, right: 6, lineHeight: 21 },
  tallPlaceholder: { top: 2 },
  input: {
    fontSize: 16,
    lineHeight: 21,
    paddingHorizontal: 6,
    paddingTop: 10,
    paddingBottom: 10,
    maxHeight: 140,
  },
  tallInput: { paddingTop: 2, maxHeight: 200 },
});
