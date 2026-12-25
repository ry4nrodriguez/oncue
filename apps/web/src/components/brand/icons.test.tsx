import { BRAND_MARK_IDS, BRAND_MARK_SHAPE, BRAND_MARKS } from "@oncue/client";
import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { BRAND_MARK_COMPONENT, GitHubMark, ModalMark, NotionMark } from "./icons";

afterEach(cleanup);

describe("brand marks", () => {
  it("draws every mark as its neutral shape, following the text and hidden from assistive technology", () => {
    for (const id of BRAND_MARK_IDS) {
      const Mark = BRAND_MARK_COMPONENT[id];
      const { container } = render(<Mark className="h-4" />);
      const svg = container.querySelector("svg");
      expect(svg?.getAttribute("data-mark")).toBe(BRAND_MARK_SHAPE[id]);
      expect(svg?.getAttribute("fill")).toBe("currentColor");
      expect(svg?.getAttribute("aria-hidden")).toBe("true");
      expect(svg?.getAttribute("viewBox")).toBe(BRAND_MARKS[id].viewBox);
      expect([...container.querySelectorAll("path")].map((path) => path.getAttribute("d"))).toEqual(
        BRAND_MARKS[id].paths.map((path) => path.d),
      );
      // No fixed colours and no document-wide ids: nothing of any brand's own artwork.
      expect(container.querySelectorAll("[id]")).toHaveLength(0);
      expect(container.querySelectorAll("path[fill]")).toHaveLength(0);
      cleanup();
    }
  });

  it("gives GitHub, Modal and Notion the service tile", () => {
    const { container } = render(
      <div>
        <GitHubMark className="h-4" />
        <ModalMark className="h-4" />
        <NotionMark />
      </div>,
    );
    const marks = [...container.querySelectorAll("svg")];
    expect(marks.map((mark) => mark.getAttribute("data-mark"))).toEqual([
      "service",
      "service",
      "service",
    ]);
    expect(marks[2]?.hasAttribute("class")).toBe(false);
  });
});
