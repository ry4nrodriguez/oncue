/**
 * The marks drawn beside a provider, harness or service, as data, so the
 * browser draws them as inline SVG and the phone with its own SVG renderer
 * from the same paths. OnCue carries no third party's logo: every mark is one
 * of OnCue's own plain shapes, drawn here, and the thing it stands for is
 * always named in words beside it, so a mark carries no name of its own.
 */
import type { RuntimeId } from "@oncue/protocol";
import type { ModelProvider } from "./api/setup";

/**
 * What a mark stands for: a harness by its runtime id, a model provider by its
 * id, or a service. Each one draws one of the neutral shapes below.
 */
export type BrandMarkId =
  | RuntimeId
  | "plain-harness"
  | ModelProvider
  | "provider"
  | "github"
  | "modal"
  | "notion";

/** OnCue's own shapes: a terminal for a harness, a disc for a model provider, a tile for a service. */
export type NeutralMarkShape = "harness" | "provider" | "service";

export interface BrandMarkPath {
  readonly d: string;
}

/** A one-colour mark that follows the surrounding text through `currentColor`. */
export interface BrandMark {
  readonly shape: NeutralMarkShape;
  readonly viewBox: string;
  readonly paths: readonly BrandMarkPath[];
}

/** The harness shape: a terminal window, drawn here rather than taken from any brand. */
export const PLAIN_HARNESS_MARK_PATH =
  "M3 3H21V21H3V3ZM5 5V19H19V5H5ZM7 9.4L8.4 8L12.4 12L8.4 16L7 14.6L9.6 12L7 9.4ZM13 15H17V17H13V15Z";

/** The provider shape: a plain disc. */
export const PROVIDER_MARK_PATH = "M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18Z";

/** The service shape: a rounded tile with a square at its centre (the inner outline winds the other way, so it cuts a hole). */
export const SERVICE_MARK_PATH =
  "M7 3h10a4 4 0 0 1 4 4v10a4 4 0 0 1-4 4H7a4 4 0 0 1-4-4V7a4 4 0 0 1 4-4Zm0 2a2 2 0 0 0-2 2v10a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V7a2 2 0 0 0-2-2H7Zm2 4h6v6H9V9Z";

export const NEUTRAL_MARKS: Readonly<Record<NeutralMarkShape, BrandMark>> = {
  harness: { shape: "harness", viewBox: "3 3 18 18", paths: [{ d: PLAIN_HARNESS_MARK_PATH }] },
  provider: { shape: "provider", viewBox: "3 3 18 18", paths: [{ d: PROVIDER_MARK_PATH }] },
  service: { shape: "service", viewBox: "3 3 18 18", paths: [{ d: SERVICE_MARK_PATH }] },
};

/** The shape each mark draws. */
export const BRAND_MARK_SHAPE: Readonly<Record<BrandMarkId, NeutralMarkShape>> = {
  opencode: "harness",
  codex: "harness",
  pi: "harness",
  claude: "harness",
  antigravity: "harness",
  "plain-harness": "harness",
  anthropic: "provider",
  openai: "provider",
  google: "provider",
  xai: "provider",
  meta: "provider",
  provider: "provider",
  github: "service",
  modal: "service",
  notion: "service",
};

/** Every mark's id, in the order the phone's gallery shows them. */
export const BRAND_MARK_IDS = Object.keys(BRAND_MARK_SHAPE) as readonly BrandMarkId[];

export const BRAND_MARKS: Readonly<Record<BrandMarkId, BrandMark>> = Object.fromEntries(
  Object.entries(BRAND_MARK_SHAPE).map(([id, shape]) => [id, NEUTRAL_MARKS[shape]]),
) as Record<BrandMarkId, BrandMark>;

/** Each harness's mark: its own id, which draws the terminal shape; its name says which it is. */
export const HARNESS_BRAND_MARK: Readonly<Record<RuntimeId, BrandMarkId>> = {
  opencode: "opencode",
  codex: "codex",
  pi: "pi",
  claude: "claude",
  antigravity: "antigravity",
};

/** A model provider's mark, for a model connection and for the provider's models alike. */
export const PROVIDER_BRAND_MARK: Readonly<Record<ModelProvider, BrandMarkId>> = {
  anthropic: "anthropic",
  openai: "openai",
  google: "google",
  xai: "xai",
  meta: "meta",
};
