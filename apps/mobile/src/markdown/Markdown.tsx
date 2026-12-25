import { memo, useMemo, useRef } from "react";
import { Linking, ScrollView, StyleSheet, Text, View } from "react-native";
import { useTheme } from "../theme/theme";
import { type Colors, MONO, RADIUS, SPACE, TYPE } from "../theme/tokens";
import {
  type Block,
  type GrowingMarkdown,
  growingMarkdown,
  parseMarkdown,
  type Span,
} from "./parse";

/** Inline spans; links in the link colour, code in the monospace on a grey ground. */
function Spans(props: { readonly spans: readonly Span[]; readonly palette: Colors }) {
  const { spans, palette } = props;
  return (
    <>
      {spans.map((span, index) => {
        const style = [
          span.bold === true ? styles.bold : null,
          span.italic === true ? styles.italic : null,
          span.strike === true ? styles.strike : null,
          span.code === true
            ? [styles.inlineCode, { backgroundColor: palette.surface, color: palette.text }]
            : null,
          span.href === undefined ? null : [styles.link, { color: palette.link }],
        ];
        const href = span.href;
        return href === undefined ? (
          // biome-ignore lint/suspicious/noArrayIndexKey: spans have no identity but their place.
          <Text key={index} style={style}>
            {span.text}
          </Text>
        ) : (
          <Text
            // biome-ignore lint/suspicious/noArrayIndexKey: spans have no identity but their place.
            key={index}
            style={style}
            accessibilityRole="link"
            onPress={() => {
              void Linking.openURL(href);
            }}
          >
            {span.text}
          </Text>
        );
      })}
    </>
  );
}

/** Drawn again only for another block, so a growing answer redraws its end alone. */
const BlockView = memo(function BlockView(props: {
  readonly block: Block;
  readonly palette: Colors;
}) {
  const { block, palette } = props;
  const text = { color: palette.text };
  switch (block.kind) {
    case "paragraph":
      return (
        <Text style={[styles.paragraph, text]}>
          <Spans spans={block.spans} palette={palette} />
        </Text>
      );
    case "heading":
      return (
        <Text
          accessibilityRole="header"
          style={[styles.heading, block.level <= 2 ? styles.headingLarge : null, text]}
        >
          <Spans spans={block.spans} palette={palette} />
        </Text>
      );
    case "code":
      return (
        <ScrollView
          horizontal
          style={[
            styles.codeBlock,
            { backgroundColor: palette.surface, borderColor: palette.line },
          ]}
          contentContainerStyle={styles.codeContent}
          accessibilityLabel={block.language === null ? "Code" : `${block.language} code`}
        >
          <Text style={[styles.code, text]} selectable>
            {block.text}
          </Text>
        </ScrollView>
      );
    case "list":
      return (
        <View style={styles.list}>
          {block.items.map((item, index) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: list items have no identity but their place.
            <View key={index} style={styles.listItem}>
              <Text style={[styles.marker, { color: palette.muted }]}>
                {block.ordered ? `${block.start + index}.` : "•"}
              </Text>
              <View style={styles.listBody}>
                {item.map((child, childIndex) => (
                  // biome-ignore lint/suspicious/noArrayIndexKey: blocks have no identity but their place.
                  <BlockView key={childIndex} block={child} palette={palette} />
                ))}
              </View>
            </View>
          ))}
        </View>
      );
    case "quote":
      return (
        <View style={[styles.quote, { borderLeftColor: palette.line }]}>
          {block.blocks.map((child, index) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: blocks have no identity but their place.
            <BlockView key={index} block={child} palette={palette} />
          ))}
        </View>
      );
    case "table":
      return (
        <ScrollView horizontal style={styles.table}>
          <View>
            {block.rows.map((row, rowIndex) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: rows have no identity but their place.
              <View key={rowIndex} style={[styles.tableRow, { borderColor: palette.line }]}>
                {row.map((cell, cellIndex) => (
                  <Text
                    // biome-ignore lint/suspicious/noArrayIndexKey: cells have no identity but their place.
                    key={cellIndex}
                    style={[styles.tableCell, text, rowIndex === 0 ? styles.bold : null]}
                  >
                    <Spans spans={cell} palette={palette} />
                  </Text>
                ))}
              </View>
            ))}
          </View>
        </ScrollView>
      );
    case "rule":
      return <View style={[styles.rule, { backgroundColor: palette.line }]} />;
  }
});

/**
 * Assistant text as Markdown, with code blocks that scroll sideways rather
 * than wrap. `growing` is for a text whose end is still being added to.
 */
export function Markdown(props: { readonly text: string; readonly growing?: boolean }) {
  const { text, growing = false } = props;
  const palette = useTheme().colors;
  const reader = useRef<GrowingMarkdown | null>(null);
  const blocks = useMemo(() => {
    if (!growing) {
      // Through the same reader, so settling an answer draws again only what reads differently.
      return reader.current === null ? parseMarkdown(text) : reader.current(text, true);
    }
    reader.current ??= growingMarkdown();
    return reader.current(text);
  }, [text, growing]);
  return (
    <View style={styles.root}>
      {blocks.map((block, index) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: blocks have no identity but their place.
        <BlockView key={index} block={block} palette={palette} />
      ))}
    </View>
  );
}

const styles = StyleSheet.create({
  root: { gap: 10 },
  paragraph: { ...TYPE.body },
  heading: { ...TYPE.body, fontWeight: "600" },
  headingLarge: { ...TYPE.nav },
  bold: { fontWeight: "600" },
  italic: { fontStyle: "italic" },
  strike: { textDecorationLine: "line-through" },
  link: { fontWeight: "500" },
  inlineCode: { fontFamily: MONO, fontSize: 14 },
  codeBlock: { borderRadius: RADIUS.control, borderWidth: 1 },
  codeContent: { paddingVertical: SPACE.md, paddingHorizontal: 14 },
  code: { ...TYPE.code },
  list: { gap: SPACE.xxs },
  listItem: { flexDirection: "row", gap: SPACE.sm },
  marker: { ...TYPE.body, minWidth: 18, textAlign: "right" },
  listBody: { flex: 1, gap: SPACE.xs },
  quote: { borderLeftWidth: 3, paddingLeft: SPACE.md, gap: SPACE.sm },
  table: { flexGrow: 0 },
  tableRow: { flexDirection: "row", borderBottomWidth: StyleSheet.hairlineWidth },
  tableCell: { ...TYPE.callout, minWidth: 96, paddingVertical: SPACE.xs, paddingRight: SPACE.md },
  rule: { height: StyleSheet.hairlineWidth },
});
