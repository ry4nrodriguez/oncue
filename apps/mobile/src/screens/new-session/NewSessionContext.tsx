/**
 * Everything the new-session screen and its sheets share while a start is
 * being put together: `GET /api/me`'s setup, the choices made (repository,
 * branch, harness, model, effort, approvals), the words, the attachments,
 * and the start itself. One provider holds it above the four routes, so a
 * sheet's choice is on the screen the moment the sheet closes.
 *
 * The outside connections the session may use are chosen here too: the
 * chosen repository's defaults preselect them, and the start carries them.
 *
 * The start follows the web's Home: a repository that declares development
 * secrets shows the disclosure card first and starts only from its answer; a
 * refusal keeps the words, the attachments, and every choice, in the
 * Worker's own words; a start that got no answer keeps its id, so a second
 * tap is the same start (`useNewSession`).
 */
import {
  BRANCH_REFUSAL_COPY,
  createFailureCopy,
  type ListBranchesResult,
  SESSION_CONNECTION_COPY,
  type SecretRequests,
  type SessionConnectionChoice,
  type SetupState,
} from "@oncue/client";
import type { ApprovalMode, EffortLevel } from "@oncue/protocol";
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { phoneIds } from "../../actions/ids";
import {
  type HarnessOption,
  type ModelOption,
  type StartChoices,
  startChoices,
  useNewSession,
} from "../../actions/new-session";
import type { RequestStatus } from "../../actions/use-request";
import { discardAttachment, uploadAttachment } from "../../api/attachments";
import { listBranches, readSecretRequests } from "../../api/repositories";
import { readMe } from "../../api/routes";
import {
  readRepositoryConnectionDefaults,
  setRepositoryConnectionDefaults,
} from "../../api/session-connections";
import { CONNECTIONS_REFUSED } from "../../api/sessions";
import { readApprovalSettings, setApprovalDefault } from "../../api/settings";
import { useServices } from "../../services";
import {
  type BranchChoice,
  DEFAULT_BRANCH_CHOICE,
  type Draft,
  draftProblem,
  effortOf,
  harnessAfterModel,
  modelAfterHarness,
  modelKey,
  selectedHarness,
  selectedModel,
  startInputOf,
} from "./choices";
import {
  type ConnectionsChoice,
  choiceProblem,
  listedChoice,
  sameChoice,
  toggled,
  useConnectionList,
} from "./connection-choice";
import { type Pickers, phonePickers } from "./pickers";
import { forgetUnsent, keepUnsent, unsent } from "./unsent";
import { useApprovalMode } from "./use-approval-mode";
import { type Attachments, useAttachments } from "./use-attachments";

/** The disclosure card's answer: the commit read at and the optional names ticked, never values. */
export type DisclosureAnswer = {
  readonly baseSha: string;
  readonly optional: readonly string[];
  readonly startWithoutMissing: boolean;
} | null;

export type Disclosure = {
  readonly repositoryName: string;
  readonly branch: string | null;
  readonly requests: Extract<SecretRequests, { kind: "declared" | "invalid" }>;
};

/** Why the last tap did not start a session, with where it can lead. */
export type Notice = {
  readonly text: string;
  /** The caller's own session holding a refused branch. */
  readonly sessionId?: string | null;
  /** The notice is about a model key, so Settings is offered beside it. */
  readonly modelKeys?: boolean;
};

export type SetupRead = "loading" | "read" | "unreachable" | "blocked";

export type NewSessionState = {
  readonly setup: SetupState | null;
  readonly setupRead: SetupRead;
  readonly reloadSetup: () => void;
  readonly choices: StartChoices | null;
  readonly text: string;
  readonly setText: (text: string) => void;
  readonly repository: { readonly id: string; readonly fullName: string } | null;
  readonly chooseRepository: (id: string) => void;
  readonly branch: BranchChoice;
  readonly chooseBranch: (choice: BranchChoice) => void;
  /** Branch listings read this visit, per repository; one costs GitHub several calls. */
  readonly branches: (repositoryId: string, query: string) => Promise<ListBranchesResult>;
  /** The default branch's name once a listing has said it. */
  readonly defaultBranch: string | null;
  readonly harness: HarnessOption | null;
  readonly chooseHarness: (harness: HarnessOption) => void;
  readonly model: ModelOption | null;
  readonly chooseModel: (model: ModelOption) => void;
  readonly effort: EffortLevel | null;
  readonly chooseEffort: (effort: EffortLevel) => void;
  readonly approvalMode: ApprovalMode | null;
  readonly changeApprovalMode: (mode: ApprovalMode) => void;
  readonly attachments: Attachments;
  /** The outside connections the session starts with, and the repository's default. */
  readonly connections: ConnectionsChoice;
  readonly pickers: Pickers;
  readonly disclosure: Disclosure | null;
  /** Starts from the card's answer; resolves to the session's id once created, else null. */
  readonly answerDisclosure: (answer: DisclosureAnswer | "cancel") => Promise<string | null>;
  readonly notice: Notice | null;
  readonly setNotice: (notice: Notice | null) => void;
  /** The start's own state: idle, sending, sent, not sent, or failed. */
  readonly status: RequestStatus;
  /** A tap is being worked through: the declaration read, then the start. */
  readonly busy: boolean;
  /** Starts the session; resolves to its id once the Worker created it, else null. */
  readonly send: () => Promise<string | null>;
  /** Where the composer's top sits on screen, so the Add menu opens just above it. */
  readonly composerTop: number | null;
  readonly setComposerTop: (top: number) => void;
};

const Context = createContext<NewSessionState | null>(null);

export function useNewSessionState(): NewSessionState {
  const state = useContext(Context);
  if (state === null) {
    throw new Error("useNewSessionState needs a NewSessionProvider above it");
  }
  return state;
}

/** The connection choice, and the repository it was made for. */
type ConnectionPick = {
  readonly repositoryId: string | null;
  readonly choices: readonly SessionConnectionChoice[];
  /** The repository's saved default, once read; null before or without one. */
  readonly defaults: readonly SessionConnectionChoice[] | null;
  /** The person moved a switch, so a late answer about the defaults leaves the choice alone. */
  readonly touched: boolean;
};

const NO_PICK: ConnectionPick = { repositoryId: null, choices: [], defaults: null, touched: false };

/** How long a branch listing is reused for the same repository and search. */
const LISTING_FRESH_MS = 60_000;

export function NewSessionProvider(props: {
  /** A repository named by its full name, as a folder's "new session" names it. */
  readonly initialRepository?: string | null;
  readonly initialText?: string;
  readonly pickers?: Pickers;
  readonly children: ReactNode;
}) {
  const { api, auth } = useServices();
  const [setup, setSetup] = useState<SetupState | null>(null);
  const [setupRead, setSetupRead] = useState<SetupRead>("loading");
  const [text, setText] = useState(() => props.initialText || unsent());
  const typed = useRef(text);
  typed.current = text;
  useEffect(() => {
    forgetUnsent();
    return () => {
      if (auth.unconfirmed?.() === true) {
        keepUnsent(typed.current);
      }
    };
  }, [auth]);
  const [chosenRepository, setChosenRepository] = useState<string | null>(null);
  const [chosenBranch, setChosenBranch] = useState<{
    readonly repositoryId: string | null;
    readonly choice: BranchChoice;
  } | null>(null);
  const [chosenHarness, setChosenHarness] = useState<string | null>(null);
  const [chosenModel, setChosenModel] = useState<string | null>(null);
  const [chosenEffort, setChosenEffort] = useState<{
    readonly key: string;
    readonly effort: EffortLevel;
  } | null>(null);
  const [defaults, setDefaults] = useState<ReadonlyMap<string, string>>(new Map());
  const [disclosure, setDisclosure] = useState<(Disclosure & { readonly draft: Draft }) | null>(
    null,
  );
  const [notice, setNotice] = useState<Notice | null>(null);
  const [busy, setBusy] = useState(false);
  const [composerTop, setComposerTop] = useState<number | null>(null);
  const busyRef = useRef(false);
  const listings = useRef(
    new Map<string, { readonly at: number; readonly result: Promise<ListBranchesResult> }>(),
  );

  const loadSetup = useCallback(async () => {
    const me = await readMe(api);
    if (me.kind === "allowed") {
      setSetup(me.setup);
      setSetupRead("read");
    } else {
      setSetupRead((current) =>
        current === "read" ? current : me.kind === "blocked" ? "blocked" : "unreachable",
      );
    }
  }, [api]);
  useEffect(() => {
    void loadSetup();
  }, [loadSetup]);

  const choices = useMemo(() => (setup === null ? null : startChoices(setup)), [setup]);
  const enabledRuntimes = setup?.kind === "ready" ? (setup.runtimes?.length ?? 0) : 0;

  // A repository disconnected since it was chosen is no longer a choice.
  const repository =
    choices?.repositories.find((candidate) =>
      chosenRepository === null
        ? candidate.fullName === props.initialRepository
        : candidate.id === chosenRepository,
    ) ?? null;
  // The branch belongs to the repository it was chosen in; another starts on its default branch.
  const branch =
    chosenBranch !== null && chosenBranch.repositoryId === (repository?.id ?? null)
      ? chosenBranch.choice
      : DEFAULT_BRANCH_CHOICE;

  const harnesses = choices?.harnesses ?? [];
  const models = choices?.models ?? [];
  const model = selectedModel(models, chosenModel);
  const harnessBase = selectedHarness(harnesses, chosenHarness);
  // Nothing chosen yet: the default harness gives way to one that runs the default model.
  const harness =
    chosenHarness === null && model !== null
      ? harnessAfterModel(harnesses, harnessBase, model)
      : harnessBase;
  const effort = effortOf(model, chosenEffort);

  const approvals = useApprovalMode({
    read: () => readApprovalSettings(api),
    save: (mode) => setApprovalDefault(api, mode),
  });
  const attachments = useAttachments({
    upload: (file) => uploadAttachment(api, file),
    discard: (id) => discardAttachment(api, id),
    newId: phoneIds,
  });
  const start = useNewSession(api, phoneIds);

  const toolList = useConnectionList(api, true);
  const reloadToolList = toolList.reload;
  const [pick, setPick] = useState<ConnectionPick>(NO_PICK);
  const [connectionProblem, setConnectionProblem] = useState<string | null>(null);
  const [savingDefault, setSavingDefault] = useState(false);
  const repositoryId = repository?.id ?? null;
  // A repository chosen starts from its own default; none chosen starts with every connection off.
  useEffect(() => {
    setConnectionProblem(null);
    setPick({ ...NO_PICK, repositoryId });
    if (repositoryId === null) {
      return;
    }
    let live = true;
    void readRepositoryConnectionDefaults(api, repositoryId).then((result) => {
      if (!live || result.kind !== "read") {
        return;
      }
      setPick((current) =>
        current.repositoryId !== repositoryId
          ? current
          : {
              ...current,
              defaults: result.connections,
              choices: current.touched ? current.choices : result.connections,
            },
      );
    });
    return () => {
      live = false;
    };
  }, [api, repositoryId]);
  const chosenConnections = listedChoice(pick.choices, toolList.list);
  const defaultOn =
    pick.defaults !== null &&
    pick.defaults.length > 0 &&
    sameChoice(listedChoice(pick.defaults, toolList.list), chosenConnections);

  const toggleConnection = (connectionId: string, on: boolean) => {
    const next = toggled(chosenConnections, connectionId, on);
    if (next === "too_many") {
      setConnectionProblem(SESSION_CONNECTION_COPY.tooMany);
      return;
    }
    setConnectionProblem(null);
    setPick((current) => ({ ...current, choices: next, touched: true }));
  };

  const changeRepositoryDefault = (on: boolean) => {
    if (repositoryId === null || savingDefault) {
      return;
    }
    setSavingDefault(true);
    setConnectionProblem(null);
    void setRepositoryConnectionDefaults(api, repositoryId, on ? chosenConnections : [])
      .then((result) => {
        if (result.kind === "read") {
          setPick((current) =>
            current.repositoryId === repositoryId
              ? { ...current, defaults: result.connections }
              : current,
          );
          return;
        }
        setConnectionProblem(choiceProblem(result));
        if (result.kind === "refused") {
          reloadToolList();
        }
      })
      .finally(() => setSavingDefault(false));
  };

  const connections: ConnectionsChoice = {
    list: toolList.list,
    chosen: chosenConnections,
    onToggle: toggleConnection,
    problem: connectionProblem,
    busy: false,
    ...(repositoryId === null
      ? {}
      : {
          repositoryDefault: {
            on: defaultOn,
            // Nothing on and nothing saved: there is nothing to keep for new sessions.
            disabled: savingDefault || (!defaultOn && chosenConnections.length === 0),
            onChange: changeRepositoryDefault,
          },
        }),
  };

  const branches = useCallback(
    (repositoryId: string, query: string): Promise<ListBranchesResult> => {
      const key = `${repositoryId}\n${query.trim()}`;
      const kept = listings.current.get(key);
      if (kept !== undefined && Date.now() - kept.at < LISTING_FRESH_MS) {
        return kept.result;
      }
      const result = listBranches(api, repositoryId, query).then((answer) => {
        if (answer.kind === "listed") {
          setDefaults((current) =>
            current.get(repositoryId) === answer.defaultBranch
              ? current
              : new Map(current).set(repositoryId, answer.defaultBranch),
          );
        } else {
          listings.current.delete(key);
        }
        return answer;
      });
      listings.current.set(key, { at: Date.now(), result });
      return result;
    },
    [api],
  );

  const draftNow = (): Draft => ({
    text,
    repositoryId: repository?.id ?? null,
    branch,
    harness,
    model,
    effort,
    approvalMode: approvals.mode,
    attachments: attachments.refs,
    connections: chosenConnections,
  });

  const launch = async (draft: Draft, answer: DisclosureAnswer): Promise<string | null> => {
    const result = await start.start({
      ...startInputOf(draft, enabledRuntimes),
      ...(answer === null ? {} : { secrets: answer }),
    });
    if (result === null) {
      return null;
    }
    if (result.kind === "created") {
      attachments.clear();
      setText("");
      return result.sessionId;
    }
    const staleCard =
      result.kind === "base_moved" || ("error" in result && result.error === "secrets_disclosure");
    if (staleCard && draft.repositoryId !== null) {
      // The card was drawn before the branch moved or the file changed: read it
      // again at the tip and ask again, keeping the words and the start's id.
      const requests = await readSecretRequests(api, draft.repositoryId, draft.branch.name);
      if (requests.kind === "declared" || requests.kind === "invalid") {
        setDisclosure({
          repositoryName: repository?.fullName ?? "This repository",
          branch: draft.branch.name,
          requests,
          draft,
        });
        return null;
      }
    }
    if (result.kind === "invalid" && result.error === CONNECTIONS_REFUSED) {
      // A connection was removed or turned off since the list was read.
      setNotice({ text: SESSION_CONNECTION_COPY.refused });
      reloadToolList();
      return null;
    }
    if (result.kind === "unreachable" || result.kind === "denied") {
      setNotice({
        text:
          result.kind === "unreachable"
            ? "Not sent. OnCue couldn't be reached. Tap Send to try again."
            : "You're signed out. Sign in again.",
      });
      return null;
    }
    setNotice({
      text: createFailureCopy(result),
      sessionId: result.kind === "branch_refused" ? result.sessionId : null,
      modelKeys: result.kind === "model_refused",
    });
    if (result.kind === "model_refused") {
      // The list the choice came from is out of date: read it again.
      void loadSetup();
    }
    return null;
  };

  const sendNow = async (): Promise<string | null> => {
    const draft = draftNow();
    const problem = draftProblem(draft, choices);
    if (problem !== null) {
      setNotice({ text: problem });
      return null;
    }
    if (attachments.blocking) {
      setNotice({
        text: "Wait for the files to finish uploading, or remove the ones that failed.",
      });
      return null;
    }
    if (draft.repositoryId === null) {
      return launch(draft, null);
    }
    const requests = await readSecretRequests(api, draft.repositoryId, draft.branch.name);
    switch (requests.kind) {
      case "none":
        return launch(draft, null);
      case "branch_missing":
        setNotice({ text: BRANCH_REFUSAL_COPY.missing });
        return null;
      case "declared":
      case "invalid":
        // Not a failure: the words stay, and the card asks.
        setDisclosure({
          repositoryName: repository?.fullName ?? "This repository",
          branch: draft.branch.name,
          requests,
          draft,
        });
        return null;
      default:
        // An unreadable declaration is never read as "asks for nothing".
        setNotice({
          text: createFailureCopy({
            kind: "refused",
            reason: "admission_refused",
            error:
              requests.kind === "reconnect_github"
                ? "github_reverification_required"
                : "secrets_unreadable",
          }),
        });
        return null;
    }
  };

  const run = async (work: () => Promise<string | null>): Promise<string | null> => {
    if (busyRef.current) {
      return null;
    }
    busyRef.current = true;
    setBusy(true);
    try {
      return await work();
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  const send = () =>
    run(() => {
      setNotice(null);
      setDisclosure(null);
      return sendNow();
    });

  const answerDisclosure = async (answer: DisclosureAnswer | "cancel"): Promise<string | null> => {
    const card = disclosure;
    setDisclosure(null);
    if (card === null || answer === "cancel") {
      return null;
    }
    return run(() => launch(card.draft, answer));
  };

  const value: NewSessionState = {
    setup,
    setupRead,
    reloadSetup: () => void loadSetup(),
    choices,
    text,
    setText: (next) => {
      setText(next);
    },
    repository,
    chooseRepository: (id) => {
      setChosenRepository(id);
      setNotice(null);
    },
    branch,
    chooseBranch: (choice) => {
      setChosenBranch({ repositoryId: repository?.id ?? null, choice });
      setNotice(null);
    },
    branches,
    defaultBranch: repository === null ? null : (defaults.get(repository.id) ?? null),
    harness,
    chooseHarness: (next) => {
      setChosenHarness(next.id);
      const moved = modelAfterHarness(models, next, model);
      if (moved !== null && moved !== model) {
        setChosenModel(modelKey(moved));
      }
    },
    model,
    chooseModel: (next) => {
      setChosenModel(modelKey(next));
      const moved = harnessAfterModel(harnesses, harness, next);
      if (moved !== null && moved !== harness) {
        setChosenHarness(moved.id);
      }
    },
    effort,
    chooseEffort: (level) => {
      if (model !== null) {
        setChosenEffort({ key: modelKey(model), effort: level });
      }
    },
    approvalMode: approvals.mode,
    changeApprovalMode: approvals.change,
    attachments,
    connections,
    pickers: props.pickers ?? phonePickers,
    disclosure,
    answerDisclosure,
    notice,
    setNotice,
    status: start.status,
    busy,
    send,
    composerTop,
    setComposerTop,
  };
  return <Context.Provider value={value}>{props.children}</Context.Provider>;
}
