/**
 * Every mark's exact markup, held as its length and a 64-bit FNV-1a
 * fingerprint, so a change to any byte of any path or attribute fails here.
 * The marks are drawn from data the phone shares, and this keeps the
 * browser's drawing of them exactly as it was.
 */
import { RUNTIME_IDS } from "@oncue/protocol";
import type { ComponentType } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { HarnessMark } from "@/features/harnesses/HarnessMark";
import { BRAND_MARK_COMPONENT, GitHubMark, ModalMark, NotionMark } from "./icons";

function fingerprint(text: string): string {
  let hash = 0xcbf29ce484222325n;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= BigInt(text.charCodeAt(index));
    hash = (hash * 0x100000001b3n) & 0xffffffffffffffffn;
  }
  return hash.toString(16).padStart(16, "0");
}

const EXPECTED: Record<string, readonly [number, string]> = {
  GitHubMark: [275, "940f3878715b993d"],
  "GitHubMark:bare": [263, "d43c8b09cc28d943"],
  ModalMark: [275, "940f3878715b993d"],
  "ModalMark:bare": [263, "d43c8b09cc28d943"],
  NotionMark: [275, "940f3878715b993d"],
  "NotionMark:bare": [263, "d43c8b09cc28d943"],
  ProviderMark: [157, "daed330d268524d4"],
  "ProviderMark:bare": [145, "d5ec8e2350c5585a"],
  "harness:opencode": [226, "868cd38cd42688d9"],
  "harness-box:opencode": [289, "0141c964770f3168"],
  "harness:codex": [226, "868cd38cd42688d9"],
  "harness-box:codex": [289, "0141c964770f3168"],
  "harness:pi": [226, "868cd38cd42688d9"],
  "harness-box:pi": [289, "0141c964770f3168"],
  "harness:claude": [226, "868cd38cd42688d9"],
  "harness-box:claude": [289, "0141c964770f3168"],
  "harness:antigravity": [226, "868cd38cd42688d9"],
  "harness-box:antigravity": [289, "0141c964770f3168"],
};

const MARKS: Record<string, ComponentType<{ className?: string }>> = {
  GitHubMark,
  ModalMark,
  NotionMark,
  ProviderMark: BRAND_MARK_COMPONENT.anthropic,
};

function rendered(): Record<string, string> {
  const markup: Record<string, string> = {};
  for (const [name, Mark] of Object.entries(MARKS)) {
    markup[name] = renderToStaticMarkup(<Mark className="h-4" />);
    markup[`${name}:bare`] = renderToStaticMarkup(<Mark />);
  }
  for (const id of RUNTIME_IDS) {
    markup[`harness:${id}`] = renderToStaticMarkup(
      <HarnessMark id={id} className="h-3.5 w-auto" />,
    );
    markup[`harness-box:${id}`] = renderToStaticMarkup(
      <HarnessMark id={id} box="size-3.5" className="h-3" />,
    );
  }
  return markup;
}

describe("brand mark markup", () => {
  it("is byte for byte what each mark and harness mark has always drawn", () => {
    const markup = rendered();
    expect(Object.keys(markup).sort()).toEqual(Object.keys(EXPECTED).sort());
    for (const [name, text] of Object.entries(markup)) {
      expect([text.length, fingerprint(text)], name).toEqual(EXPECTED[name]);
    }
  });

  it("would notice a one-byte change", () => {
    const text = rendered().ProviderMark as string;
    expect(fingerprint(text)).not.toBe(fingerprint(text.replace("18", "19")));
  });
});
