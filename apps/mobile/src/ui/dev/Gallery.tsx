/**
 * Every component of the phone's kit in every state, on one page, with a
 * light and dark switch, for reviewing the kit in the simulator. A
 * development build only: the route that shows it renders nothing else in a
 * release build, and this module is left out of that bundle.
 */
import { useRouter } from "expo-router";
import { StatusBar } from "expo-status-bar";
import { type ReactNode, useState } from "react";
import { ScrollView, StyleSheet, View } from "react-native";
import { SafeAreaInsetsContext } from "react-native-safe-area-context";
import { SetupPanel } from "../../sessions/SetupPanel";
import { type Scheme, ThemeProvider, useTheme } from "../../theme/theme";
import { type Colors, SPACE, TYPE, type TypeVariant } from "../../theme/tokens";
import { BrandMark, OnCueMark } from "../BrandMark";
import { Bubble } from "../Bubble";
import { Button } from "../Button";
import { BRAND_MARK_IDS } from "../brand-marks";
import { Capsule } from "../Capsule";
import { ChangesChip } from "../ChangesChip";
import { Chip } from "../Chip";
import { CodeBox } from "../CodeBox";
import { Composer } from "../Composer";
import { ConnectionPill } from "../ConnectionPill";
import { DecisionCard } from "../DecisionCard";
import { FilterPill } from "../FilterPill";
import { Fold } from "../Fold";
import { ICON_NAMES, Icon } from "../Icon";
import { IconButton } from "../IconButton";
import { PopoverMenu } from "../PopoverMenu";
import { RoundButton } from "../RoundButton";
import { Segmented } from "../Segmented";
import { SessionRow } from "../SessionRow";
import { Sheet } from "../Sheet";
import { Shimmer } from "../Shimmer";
import { type MarkKind, StatusMark } from "../StatusMark";
import { Text } from "../Text";
import { Toggle } from "../Toggle";
import { ToolRow } from "../ToolRow";
import { TopBar, useInsets, useTopBarInset } from "../TopBar";
import { setGalleryScheme, useGalleryScheme } from "./gallery-scheme";

const NO_INSETS = { top: 0, right: 0, bottom: 0, left: 0 };
const nothing = () => undefined;

function Section(props: { readonly title: string; readonly children: ReactNode }) {
  return (
    <View style={styles.section}>
      <Text variant="sub" tone="muted" strong style={styles.sectionTitle}>
        {props.title.toUpperCase()}
      </Text>
      <View style={styles.sectionBody}>{props.children}</View>
    </View>
  );
}

function Frame(props: { readonly children: ReactNode; readonly padded?: boolean }) {
  const { colors } = useTheme();
  return (
    <View
      style={[
        styles.frame,
        { borderColor: colors.line, backgroundColor: colors.bg },
        props.padded === false ? null : styles.framePadded,
      ]}
    >
      {props.children}
    </View>
  );
}

const SWATCHES: readonly (keyof Colors)[] = [
  "bg",
  "elev",
  "surface",
  "surface2",
  "grouped",
  "bubble",
  "line",
  "lineStrong",
  "text",
  "muted",
  "faint",
  "accent",
  "button",
  "attention",
  "finished",
  "positive",
  "danger",
  "link",
];

const TYPE_SAMPLES: readonly [TypeVariant, string][] = [
  ["title", "Settings"],
  ["nav", "Add a retry helper with a budget"],
  ["row", "Fix the flaky widget test"],
  ["body", "The helper runs the attempt until it succeeds or the budget is spent."],
  ["callout", "Ran npm test · Edited 3 files"],
  ["sub", "acme/api · retry-budget · 4m"],
  ["caption", "Stops in 18 min"],
  ["mono", "$ npm test -- --run widgets"],
];

const MARKS: readonly [MarkKind, string][] = [
  ["working", "Working"],
  ["needs_you", "Needs you"],
  ["new", "New result"],
  ["failed", "Failed, unseen"],
  ["none", "Nothing"],
];

function GalleryBody(props: { readonly scheme: Scheme | null }) {
  const { colors, scheme } = useTheme();
  const router = useRouter();
  const top = useTopBarInset();
  const insets = useInsets();
  const [filter, setFilter] = useState<"all" | "needs" | "working">("all");
  const [segment, setSegment] = useState<"changed" | "all">("changed");
  const [toggle, setToggle] = useState(true);
  const [typed, setTyped] = useState("Use fake timers instead");
  const [menu, setMenu] = useState(false);
  return (
    <View style={[styles.fill, { backgroundColor: colors.bg }]}>
      <StatusBar style={scheme === "dark" ? "light" : "dark"} />
      <ScrollView
        contentContainerStyle={{ paddingTop: top + SPACE.sm, paddingBottom: insets.bottom + 40 }}
      >
        <Section title="Appearance">
          <Segmented
            options={[
              { value: "system", label: "System" },
              { value: "light", label: "Light" },
              { value: "dark", label: "Dark" },
            ]}
            value={props.scheme ?? "system"}
            onChange={(value) => setGalleryScheme(value === "system" ? null : value)}
          />
        </Section>

        <Section title="Colour">
          <View style={styles.wrap}>
            {SWATCHES.map((name) => (
              <View key={name} style={styles.swatch}>
                <View
                  style={[
                    styles.chipc,
                    { backgroundColor: colors[name], borderColor: colors.line },
                  ]}
                />
                <Text variant="caption">{name}</Text>
              </View>
            ))}
          </View>
        </Section>

        <Section title="Type">
          {TYPE_SAMPLES.map(([variant, sample]) => (
            <View key={variant}>
              <Text variant="caption" tone="faint">
                {`${variant} · ${TYPE[variant].fontSize}/${TYPE[variant].lineHeight}`}
              </Text>
              <Text variant={variant}>{sample}</Text>
            </View>
          ))}
        </Section>

        <Section title="Icons">
          <View style={styles.wrap}>
            {ICON_NAMES.map((name) => (
              <View key={name} style={styles.iconCell}>
                <Icon name={name} />
                <Text variant="caption" tone="muted" numberOfLines={1}>
                  {name}
                </Text>
              </View>
            ))}
          </View>
        </Section>

        <Section title="Status marks">
          {MARKS.map(([kind, label]) => (
            <View key={kind} style={styles.row}>
              <StatusMark kind={kind} label={label} />
              <Text variant="callout">{label}</Text>
            </View>
          ))}
          <View style={styles.row}>
            <StatusMark kind="working" big />
            <Shimmer>Running npm test -- --repeat 20</Shimmer>
          </View>
        </Section>

        <Section title="Brand marks">
          <View style={styles.wrap}>
            <OnCueMark size={28} label="OnCue" />
            {BRAND_MARK_IDS.map((id) => (
              <View key={id} style={styles.brandCell}>
                <BrandMark id={id} tile="lg" label={`${id} mark`} />
                <Text variant="caption" tone="muted">
                  {id}
                </Text>
              </View>
            ))}
          </View>
          <View style={styles.wrap}>
            {BRAND_MARK_IDS.map((id) => (
              <BrandMark key={id} id={id} size={22} />
            ))}
          </View>
        </Section>

        <Section title="Buttons">
          <View style={styles.wrap}>
            <Button label="Allow once" onPress={nothing} />
            <Button label="Deny" variant="quiet" onPress={nothing} />
            <Button label="Push" variant="outline" onPress={nothing} />
            <Button label="Stop sandbox" variant="danger" onPress={nothing} />
            <Button label="Not now" variant="quiet" size="sm" onPress={nothing} />
            <Button label="New" icon="plus" size="sm" onPress={nothing} />
            <Button label="Disabled" disabled onPress={nothing} />
            <Button label="Open in browser" variant="link" onPress={nothing} />
          </View>
          <Button label="Open in browser" icon="external" full onPress={nothing} />
          <View style={styles.wrap}>
            <IconButton label="Send" kind="send" onPress={nothing} />
            <IconButton label="Stop the run" kind="stop" onPress={nothing} />
            <IconButton label="Send, nothing typed" kind="off" />
            <IconButton label="Add" icon="plus" onPress={nothing} />
            <RoundButton icon="back" label="Back" onPress={nothing} />
            <Capsule contextPercent={42} onMore={nothing} />
            <Capsule contextPercent={88} />
          </View>
        </Section>

        <Section title="Top bar">
          <Frame padded={false}>
            <SafeAreaInsetsContext.Provider value={NO_INSETS}>
              <View style={styles.barDemo}>
                <TopBar
                  left={<RoundButton icon="back" label="Back" onPress={nothing} />}
                  right={<Capsule contextPercent={18} onMore={nothing} />}
                  title="Fix the flaky widget test"
                  subtitle="acme/api · fix-flaky-widget"
                />
              </View>
              <View style={styles.barDemo}>
                <TopBar
                  centred
                  left={<RoundButton icon="menu" label="Menu" onPress={nothing} />}
                  right={<RoundButton icon="search" label="Search" onPress={nothing} />}
                >
                  <View style={styles.row}>
                    <OnCueMark size={22} />
                    <Text variant="nav">OnCue</Text>
                  </View>
                </TopBar>
              </View>
            </SafeAreaInsetsContext.Provider>
          </Frame>
        </Section>

        <Section title="Filters and chips">
          <ScrollView horizontal contentContainerStyle={styles.row}>
            <FilterPill label="All" selected={filter === "all"} onPress={() => setFilter("all")} />
            <FilterPill
              label="Needs you"
              count={2}
              needsYou
              selected={filter === "needs"}
              onPress={() => setFilter("needs")}
            />
            <FilterPill
              label="Working"
              count={3}
              selected={filter === "working"}
              onPress={() => setFilter("working")}
            />
          </ScrollView>
          <View style={styles.wrap}>
            <Chip label="acme/api" icon="folder" />
            <Chip label="Opus 5.5" detail="High" onPress={nothing} />
            <ChangesChip files={4} additions={72} deletions={3} onPress={nothing} />
          </View>
          <ChangesChip files={4} additions={72} deletions={3} variant="card" onPress={nothing} />
        </Section>

        <Section title="Segmented and switch">
          <Segmented
            options={[
              { value: "changed", label: "Changed" },
              { value: "all", label: "All files" },
            ]}
            value={segment}
            onChange={setSegment}
          />
          <View style={[styles.row, styles.between]}>
            <Text variant="callout">Needs you</Text>
            <Toggle label="Needs you notifications" value={toggle} onChange={setToggle} />
          </View>
        </Section>

        <Section title="Connection">
          <View style={styles.wrap}>
            <ConnectionPill state="reconnecting" label="Reconnecting" hint="" />
            <ConnectionPill state="offline" label="Offline · saved copy" hint="" />
          </View>
        </Section>

        <Section title="Session rows">
          <Frame padded={false}>
            <SessionRow
              mark="needs_you"
              markLabel="Needs you"
              title="Add a retry helper with a budget"
              line={{ tone: "needs_you", text: "Run npm install?" }}
              onPress={nothing}
            />
            <SessionRow
              mark="working"
              markLabel="Working"
              title="Fix the flaky widget test"
              line={{ tone: "working", text: "Running npm test" }}
              onPress={nothing}
            />
            <SessionRow
              mark="new"
              markLabel="New result"
              title="Tidy the README headings"
              line={{ tone: "plain", text: "+12 −4 · 2 files" }}
              tail="3m"
              unread
              onPress={nothing}
            />
            <SessionRow
              mark="failed"
              markLabel="Failed, unseen"
              title="Upgrade to Vite 8"
              line={{ tone: "failed", text: "Checks failed" }}
              tail="1h"
              unread
              onPress={nothing}
            />
            <SessionRow mark="none" title="Explain the retry budget" tail="2d" onPress={nothing} />
            <SessionRow mark="none" title="A selected row" tail="5d" selected onPress={nothing} />
          </Frame>
        </Section>

        <Section title="Timeline">
          <Frame>
            <View style={styles.timeline}>
              <Bubble text="Add a retry helper with a budget and cover it with tests." />
              <Fold label="Worked for 1m 35s" open={false} onPress={nothing} />
              <Fold label="Working for 1m 12s" open onPress={nothing} />
              <ToolRow icon="read" target="Read 4 files, searched twice" onPress={nothing} />
              <ToolRow
                icon="edit"
                verb="Edited"
                target="src/retry.js"
                additions={21}
                onPress={nothing}
              />
              <ToolRow
                icon="terminal"
                target="npm test"
                mono
                detail=" · 1 failed"
                failed
                expanded={false}
                onPress={nothing}
              />
              <ToolRow icon="search" verb="Searched for" target="setTimeout" detail=" · 3 hits" />
              <View style={styles.row}>
                <StatusMark kind="working" big />
                <Shimmer>Running npm test</Shimmer>
              </View>
              <CodeBox
                sections={[
                  { title: "Shell", text: "$ npm test -- --repeat 20", onCopy: nothing },
                  {
                    title: "Output · last 3 lines",
                    trailing: (
                      <Text variant="caption" tone="danger">
                        exit 1
                      </Text>
                    ),
                    text: " ✗ widgets › debounces input (run 7)\n   Expected: 1\nTests: 4 failed, 76 passed",
                    output: true,
                  },
                ]}
              />
            </View>
          </Frame>
        </Section>

        <Section title="Composer">
          <Composer
            placeholder="Ask OnCue to build something"
            value=""
            onAdd={nothing}
            dictation={{ label: "Dictate", state: "idle", onPress: nothing }}
          />
          <Composer
            placeholder="Steer, or queue the next message"
            value=""
            working
            onAdd={nothing}
            dictation={{ label: "Dictate", state: "idle", onPress: nothing }}
            onStop={nothing}
          />
          <Composer
            placeholder="Steer, or queue the next message"
            value={typed}
            onChangeText={setTyped}
            working
            onAdd={nothing}
            dictation={{ label: "Dictate", state: "idle", onPress: nothing }}
            onStop={nothing}
            onSend={nothing}
          />
          <Composer
            placeholder="Draft a reply"
            value=""
            working
            onAdd={nothing}
            dictation={{ label: "Dictate", state: "idle", onPress: nothing }}
          />
          <Composer
            placeholder="Describe the task"
            value="Fix the flaky test and"
            onAdd={nothing}
            dictation={{ label: "Stop dictating", state: "listening", onPress: nothing }}
            onSend={nothing}
          />
          <Composer
            placeholder="Describe the task"
            value=""
            onAdd={nothing}
            dictation={{
              label: "Dictate, microphone access is off",
              state: "denied",
              onPress: nothing,
            }}
          />
        </Section>

        <Section title="Decision card">
          <DecisionCard
            title="Run this command?"
            actions={[
              { label: "Deny", variant: "quiet", onPress: nothing },
              { label: "Allow once", onPress: nothing },
            ]}
          >
            <CodeBox sections={[{ text: "npm install p-retry@6" }]} />
          </DecisionCard>
          <DecisionCard
            title="Push and open a draft PR?"
            actions={[
              { label: "Not now", variant: "quiet", onPress: nothing },
              { label: "Push and open", onPress: nothing },
            ]}
          />
        </Section>

        <Section title="Unfinished setup">
          <Frame padded={false}>
            <SetupPanel
              setup={{
                kind: "connect_modal",
                modelConnections: [
                  { modelConnectionId: "m1", label: "Work key", provider: "anthropic" },
                ],
              }}
              onOpenWeb={nothing}
              onCheckAgain={nothing}
            />
          </Frame>
        </Section>

        <Section title="Sheet and menu">
          <Frame padded={false}>
            <View style={styles.sheetDemo}>
              <Sheet title="Changes" subtitle="+72 −3 · 4 files" onClose={nothing} grabber>
                <Text variant="callout" tone="muted">
                  The sheet's content sits here.
                </Text>
              </Sheet>
            </View>
          </Frame>
          <View style={styles.wrap}>
            <Button
              label="Open as a system sheet"
              variant="outline"
              size="sm"
              onPress={() => router.push("/dev/sheet")}
            />
            <Button label="Open a menu" variant="outline" size="sm" onPress={() => setMenu(true)} />
          </View>
          <PopoverMenu
            visible={menu}
            onClose={() => setMenu(false)}
            anchor={{ top: top + 8, right: SPACE.lg }}
            entries={[
              { kind: "header", label: "Session" },
              { label: "Pin", icon: "pin", onPress: nothing },
              { label: "Rename", icon: "edit", onPress: nothing },
              { label: "Model", icon: "agents", tail: "Opus 5.5", onPress: nothing },
              { kind: "separator" },
              { label: "Delete", icon: "trash", danger: true, onPress: nothing },
            ]}
          />
        </Section>
      </ScrollView>
      <TopBar
        title="Kit"
        subtitle="Development only"
        left={
          <RoundButton
            icon="back"
            label="Back"
            onPress={() => (router.canGoBack() ? router.back() : router.replace("/"))}
          />
        }
      />
    </View>
  );
}

export default function Gallery() {
  const scheme = useGalleryScheme();
  return (
    <ThemeProvider scheme={scheme}>
      <GalleryBody scheme={scheme} />
    </ThemeProvider>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  section: { paddingHorizontal: SPACE.xl, paddingTop: SPACE.xl },
  sectionTitle: { letterSpacing: 0.6, marginBottom: SPACE.sm },
  sectionBody: { gap: SPACE.md },
  wrap: { flexDirection: "row", flexWrap: "wrap", gap: SPACE.sm, alignItems: "center" },
  row: { flexDirection: "row", alignItems: "center", gap: SPACE.sm },
  between: { justifyContent: "space-between" },
  swatch: { width: 76, gap: 4 },
  chipc: { height: 40, borderRadius: 10, borderWidth: StyleSheet.hairlineWidth },
  iconCell: { width: 76, alignItems: "center", gap: 4, paddingVertical: 4 },
  brandCell: { alignItems: "center", gap: 4 },
  frame: { borderWidth: 1, borderRadius: 20, overflow: "hidden" },
  framePadded: { padding: 18 },
  barDemo: { height: 64 },
  timeline: { gap: 14 },
  sheetDemo: { height: 160 },
});
