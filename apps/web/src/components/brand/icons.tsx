/**
 * The marks beside providers, harnesses and services, drawn as inline SVG from
 * the shapes the phone shares (`BRAND_MARKS` in `@oncue/client`). They are
 * OnCue's own neutral shapes, not any third party's logo, and follow the text
 * through `currentColor`. `data-mark` names the shape, so a test can tell them apart.
 */
import { BRAND_MARK_IDS, BRAND_MARKS, type BrandMarkId } from "@oncue/client";
import type { ComponentType } from "react";

type BrandIconProps = { className?: string };

function markFor(id: BrandMarkId): ComponentType<BrandIconProps> {
  const mark = BRAND_MARKS[id];
  return function Mark({ className }: BrandIconProps) {
    return (
      <svg
        className={className}
        viewBox={mark.viewBox}
        fill="currentColor"
        data-mark={mark.shape}
        aria-hidden="true"
      >
        {mark.paths.map((path) => (
          <path key={path.d} d={path.d} />
        ))}
      </svg>
    );
  };
}

/** Each mark's component, for the maps from harness and provider to mark. */
export const BRAND_MARK_COMPONENT = Object.fromEntries(
  BRAND_MARK_IDS.map((id) => [id, markFor(id)]),
) as Record<BrandMarkId, ComponentType<BrandIconProps>>;

/** The mark beside GitHub, its repositories and its sign-in. */
export const GitHubMark = BRAND_MARK_COMPONENT.github;

/** The mark beside Modal, the sandbox provider. */
export const ModalMark = BRAND_MARK_COMPONENT.modal;

/** The mark beside the Notion tool connection. */
export const NotionMark = BRAND_MARK_COMPONENT.notion;
