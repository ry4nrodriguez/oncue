// Record 02's SandboxDriver boundary: the operations the platform needs from a
// sandbox provider, with no knowledge of Modal or HTTP. `fake-driver.ts` and
// `modal-driver.ts` implement it and `select.ts` chooses one.
//
// Every failure is a `DriverOutcome` value with a stable category and a
// retryable flag (record 02). `attempt` is the only `try`/`catch` under
// `worker/sandbox/`.

import type { SandboxExitReason, SandboxState } from "@oncue/protocol";

/** A sandbox is identified by (sessionId, generation), so operations are idempotent; no caller invents a provider id. */
export interface SandboxReference {
  readonly sessionId: string;
  readonly generation: number;
}

/** Record 02, "Prepare". */
export interface SandboxCreateSpec {
  readonly sessionId: string;
  readonly generation: number;
  readonly imageReference: string;
  readonly resourceClass: string;
  readonly regionPreference: string | null;
  readonly expirationPolicy: string;
  /** Random per generation, minted by the session object; only its hash is stored. */
  readonly bootstrapCredential: string;
  /**
   * ISO-8601: the latest moment the provider may start this sandbox. The
   * object records it, so its stop sweep can outwait a create still in flight.
   */
  readonly notAfter?: string;
  /**
   * Record 09's narrow presets: TLS on 443 to these hosts only, to which the
   * controller adds the control plane's own. Absent for all public HTTPS, so
   * an older controller, which refuses a field it does not know, still
   * creates a default sandbox and refuses a narrow one.
   */
  readonly networkPolicy?: {
    readonly kind: "allowlist";
    readonly domains: readonly string[];
  };
  /**
   * Record 09: declare the live preview's tunnel. Absent when the deployment
   * set `ONCUE_PREVIEWS` to `off`, so a controller deployed before previews,
   * which refuses unknown fields, still creates.
   */
  readonly preview?: boolean;
}

/** Record 09: the preview tunnel's public origin, `https://` and a host, nothing else. */
export interface PreviewTunnel {
  readonly origin: string;
}

/**
 * What `create` answers: the reference, and the bridge connection's name when
 * the provider gave it with the create, so `start` and `getConnection` need
 * not be asked. Absent from a controller deployed before it answered one.
 */
export interface SandboxCreated extends SandboxReference {
  readonly bridgeUrl?: string;
}

/**
 * A generation's state, and why it ended when the provider said: OnCue's own
 * terminate and an out-of-memory kill end with the same exit code.
 */
export interface SandboxStatus {
  readonly state: SandboxState;
  readonly exitReason?: SandboxExitReason;
}

export interface SandboxCommand {
  readonly commandLine: string;
  readonly timeoutMs: number;
}

export interface SandboxExecutionRef {
  readonly reference: SandboxReference;
  readonly executionId: string;
}

/**
 * Bridge connection details, not a live socket (record 02). No credential: the
 * bootstrap credential is handed to `create` once and kept nowhere the driver
 * can read it back.
 */
export interface SandboxConnection {
  readonly reference: SandboxReference;
  readonly bridgeUrl: string;
}

/**
 * A snapshot of the work tree alone, the provider's image id. Record 08,
 * "Environment snapshots": the directory is the controller's constant, so no
 * caller can name one, and nothing else in the sandbox is ever copied.
 */
export interface WorkspaceSnapshot {
  readonly workspaceImageId: string;
}

/** One line the sandbox's entrypoint printed, as the provider recorded it. */
export interface SandboxOutputLine {
  readonly stream: "stdout" | "stderr" | "system";
  readonly at: string;
  readonly text: string;
}

/**
 * Output since a cursor, and the next cursor. Before the bridge's first frame,
 * the entrypoint's output is the only thing that can say why it did not
 * connect. Untrusted text: relayed, never acted on.
 */
export interface SandboxOutput {
  readonly lines: readonly SandboxOutputLine[];
  readonly next: string;
}

/**
 * Record 02's "Prepare": the base image, built in the workspace that will run
 * the sandbox. `ready` names the image `create` should start from; `building`
 * means a build is under way and the caller asks again. `harnesses` lists the
 * harness ids that image installs (the controller's `ONCUE_SANDBOX_HARNESSES`);
 * absent from a controller older than the setting, whose image installs every
 * harness, and from the fake driver.
 */
export type ImagePreparation =
  | {
      readonly state: "ready";
      readonly imageReference: string;
      readonly harnesses?: readonly string[];
    }
  | { readonly state: "building" };

/** Stable categories, not provider-shaped errors (record 02). */
export type DriverFailureCategory =
  | "capacity"
  | "configuration"
  | "image_preparation"
  | "credentials"
  | "repository_setup"
  | "not_found"
  | "conflict"
  | "unknown";

export type DriverOutcome<T> =
  | { readonly kind: "ok"; readonly value: T }
  | {
      readonly kind: "error";
      readonly category: DriverFailureCategory;
      readonly message: string;
      readonly retryable: boolean;
    };

export interface SandboxDriver {
  /** Idempotent; waits at most `waitMs` for a build already under way. */
  prepareImage(waitMs: number): Promise<DriverOutcome<ImagePreparation>>;
  create(spec: SandboxCreateSpec): Promise<DriverOutcome<SandboxCreated>>;
  start(reference: SandboxReference): Promise<DriverOutcome<SandboxReference>>;
  stop(reference: SandboxReference): Promise<DriverOutcome<SandboxReference>>;
  destroy(reference: SandboxReference): Promise<DriverOutcome<SandboxReference>>;
  getStatus(reference: SandboxReference): Promise<DriverOutcome<SandboxStatus>>;
  execute(
    reference: SandboxReference,
    command: SandboxCommand,
  ): Promise<DriverOutcome<SandboxExecutionRef>>;
  getConnection(reference: SandboxReference): Promise<DriverOutcome<SandboxConnection>>;
  /** The preview tunnel's origin; `not_found` for a sandbox created without one. */
  previewTunnel(reference: SandboxReference): Promise<DriverOutcome<PreviewTunnel>>;
  /** Only after the bridge reported a clean scan of the tree (`environment-snapshots.ts`). */
  snapshotWorkspace(
    reference: SandboxReference,
    ttlSeconds: number,
  ): Promise<DriverOutcome<WorkspaceSnapshot>>;
  /** Mounts a snapshot over the work tree; an expired or deleted image is `not_found`. */
  restoreWorkspace(
    reference: SandboxReference,
    workspaceImageId: string,
  ): Promise<DriverOutcome<SandboxReference>>;
  /** An image already gone counts as deleted. */
  deleteSnapshots(
    imageIds: readonly string[],
  ): Promise<DriverOutcome<{ readonly deleted: number }>>;
  getOutput(
    reference: SandboxReference,
    since: string | null,
  ): Promise<DriverOutcome<SandboxOutput>>;
}

/** Derived, so a new `SandboxDriver` method is automatically a new operation. */
export type SandboxOperation = keyof SandboxDriver;

/** The one translation point from a thrown error to a `DriverOutcome`. */
export async function attempt<T>(
  run: () => Promise<T>,
  onError: (error: unknown) => DriverOutcome<T>,
): Promise<DriverOutcome<T>> {
  try {
    return { kind: "ok", value: await run() };
  } catch (error) {
    return onError(error);
  }
}
