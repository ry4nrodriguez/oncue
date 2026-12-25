import {
  DEFAULT_SIDEBAR_PREFERENCES,
  type SessionSummary,
  type SidebarFolder,
  type SidebarGroups,
  type SidebarPreferences,
} from "@oncue/client";
import {
  act,
  cleanup,
  createEvent,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ThemeProvider } from "@/lib/theme";
import { CARD_DELAY_MS, SessionRow } from "./SessionRow";
import { Sidebar } from "./Sidebar";
import { FOLDER_SORT_LABELS, SESSION_SORT_LABELS, SidebarFilter } from "./SidebarFilter";
import {
  archiveFolderCopy,
  deleteFolderCopy,
  FOLDER_DRAG_TYPE,
  FOLDER_PAGE,
  FolderSection,
  newSessionPath,
  runOverSessions,
} from "./SidebarFolder";
import { type ArchiveOutcome, type SessionListActions, SessionListContext } from "./session-list";
import type { UpdateSidebarPreferences } from "./sidebar-preferences";

vi.mock("@clerk/react", async () => (await import("@/test/clerk-stub")).clerkModule());

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

function session(id: string, part: Partial<SessionSummary> = {}): SessionSummary {
  return {
    sessionId: id,
    title: `Session ${id}`,
    activity: { kind: "idle" },
    pinned: false,
    archived: false,
    runOpen: false,
    runtime: "opencode",
    repository: "acme/widgets",
    branch: "oncue/task-1a2b",
    lastActiveAt: Date.now() - 5 * 60_000,
    createdAt: 0,
    ...part,
  };
}

function folder(part: Partial<SidebarFolder> = {}): SidebarFolder {
  return {
    key: "acme/widgets",
    name: "widgets",
    repository: "acme/widgets",
    sessions: [session("a"), session("b")],
    collapsed: false,
    marked: false,
    working: false,
    lastActiveAt: 0,
    ...part,
  };
}

function actions(overrides: Partial<SessionListActions> = {}) {
  return {
    runChanged: vi.fn(),
    archive: vi.fn(async (): Promise<ArchiveOutcome> => ({ kind: "done" })),
    unarchive: vi.fn(async (): Promise<string | null> => null),
    remove: vi.fn(async (): Promise<string | null> => null),
    ...overrides,
  } satisfies SessionListActions;
}

function withRouter(element: React.ReactElement, shell: SessionListActions = actions()) {
  const router = createMemoryRouter(
    [
      {
        path: "*",
        element: (
          <ThemeProvider>
            <SessionListContext value={shell}>{element}</SessionListContext>
          </ThemeProvider>
        ),
      },
    ],
    { initialEntries: ["/"] },
  );
  render(<RouterProvider router={router} />);
  return router;
}

// Base UI opens a menu from the pointer sequence, not a bare `click`.
async function openMenu(trigger: HTMLElement) {
  fireEvent.pointerDown(trigger, { pointerType: "mouse" });
  fireEvent.mouseDown(trigger, { detail: 1 });
  return await screen.findByRole("menu");
}

async function chooseFolderItem(name: string) {
  await openMenu(screen.getByTestId("folder-menu"));
  await act(async () => {
    fireEvent.click(screen.getByRole("menuitem", { name }));
  });
}

/** The part of a drag's data jsdom does not supply. */
function transfer(data: Record<string, string> = {}) {
  const held = { ...data };
  return {
    setData: (type: string, value: string) => {
      held[type] = value;
    },
    getData: (type: string) => held[type] ?? "",
    get types() {
      return Object.keys(held);
    },
    effectAllowed: "",
    dropEffect: "",
  };
}

/** A drag over `element` with the pointer at `clientY`; jsdom's drag events carry no position of their own. */
function dragOverAt(
  element: HTMLElement,
  dataTransfer: ReturnType<typeof transfer>,
  clientY: number,
) {
  const event = createEvent.dragOver(element, { dataTransfer });
  Object.defineProperty(event, "clientY", { value: clientY });
  fireEvent(element, event);
}

describe("FolderSection", () => {
  it("lists its sessions a step in from its name, and folds", () => {
    const onToggle = vi.fn();
    withRouter(<FolderSection folder={folder()} onToggle={onToggle} />);
    const toggle = screen.getByTestId("folder-toggle");
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(toggle.getAttribute("title")).toBe("acme/widgets");
    expect(screen.getAllByTestId("session-title").map((title) => title.textContent)).toEqual([
      "Session a",
      "Session b",
    ]);
    expect((screen.getByText("Session a").closest("a") as HTMLElement).className).toContain("pl-7");
    fireEvent.click(toggle);
    expect(onToggle).toHaveBeenCalledTimes(1);
  });

  it("folded, lists nothing and wears one mark when something inside is marked; open, it wears none", () => {
    withRouter(
      <>
        <FolderSection folder={folder({ collapsed: true, marked: true })} onToggle={() => {}} />
        <FolderSection
          folder={folder({ key: "acme/quiet", name: "quiet", collapsed: true })}
          onToggle={() => {}}
        />
        <FolderSection
          folder={folder({ key: "acme/open", name: "open", marked: true })}
          onToggle={() => {}}
        />
      </>,
    );
    const [marked, quiet, open] = screen.getAllByTestId("sidebar-folder");
    expect(within(marked as HTMLElement).queryByTestId("session-title")).toBeNull();
    expect(
      within(marked as HTMLElement)
        .getByTestId("folder-mark")
        .getAttribute("aria-label"),
    ).toBe("Activity inside");
    // The mark sits where a session's harness mark sits on its own row.
    const slot = within(marked as HTMLElement)
      .getByTestId("folder-mark")
      .className.split(" ");
    expect(slot).toEqual(expect.arrayContaining(["absolute", "right-2", "size-4"]));
    expect(within(quiet as HTMLElement).queryByTestId("folder-mark")).toBeNull();
    expect(within(open as HTMLElement).queryByTestId("folder-mark")).toBeNull();
  });

  it("lists the first few sessions and the rest on request", () => {
    const many = Array.from({ length: FOLDER_PAGE + 3 }, (_, index) => session(`s${index}`));
    withRouter(<FolderSection folder={folder({ sessions: many })} onToggle={() => {}} />);
    expect(screen.getAllByTestId("session-title")).toHaveLength(FOLDER_PAGE);
    const more = screen.getByTestId("folder-more");
    expect(more.textContent).toBe("Show 3 more");
    fireEvent.click(more);
    expect(screen.getAllByTestId("session-title")).toHaveLength(FOLDER_PAGE + 3);
    expect(more.textContent).toBe("Show less");
    fireEvent.click(more);
    expect(screen.getAllByTestId("session-title")).toHaveLength(FOLDER_PAGE);
  });

  it("offers no Show more for a folder that fits", () => {
    const fits = Array.from({ length: FOLDER_PAGE }, (_, index) => session(`s${index}`));
    withRouter(<FolderSection folder={folder({ sessions: fits })} onToggle={() => {}} />);
    expect(screen.queryByTestId("folder-more")).toBeNull();
  });

  it("starts a new session with the repository named in the address", () => {
    withRouter(<FolderSection folder={folder()} onToggle={() => {}} />);
    const link = screen.getByRole("link", { name: "New session in widgets" });
    expect(link.getAttribute("href")).toBe("/?repository=acme%2Fwidgets");
    expect(newSessionPath(null)).toBe("/");
  });

  it("links to the repository on GitHub and to its settings", async () => {
    withRouter(<FolderSection folder={folder()} onToggle={() => {}} />);
    const menu = await openMenu(screen.getByRole("button", { name: "Options for widgets" }));
    const github = within(menu).getByRole("menuitem", { name: "Open on GitHub" });
    expect(github.getAttribute("href")).toBe("https://github.com/acme/widgets");
    expect(github.getAttribute("target")).toBe("_blank");
    expect(github.getAttribute("rel")).toBe("noreferrer");
    expect(
      within(menu).getByRole("menuitem", { name: "Repository settings" }).getAttribute("href"),
    ).toBe("/settings/repositories");
    // With nothing to remember an order, the menu offers no moves.
    expect(within(menu).queryByRole("menuitem", { name: /Move/ })).toBeNull();
  });

  it("has no repository links for the folder of sessions without one", async () => {
    withRouter(
      <FolderSection
        folder={folder({ key: "(none)", name: "No repository", repository: null })}
        onToggle={() => {}}
      />,
    );
    const menu = await openMenu(screen.getByTestId("folder-menu"));
    expect(within(menu).queryByRole("menuitem", { name: "Open on GitHub" })).toBeNull();
    expect(within(menu).getByRole("menuitem", { name: "Archive chats" })).toBeTruthy();
    expect(screen.getByTestId("folder-new-session").getAttribute("href")).toBe("/");
  });

  it("moves up and down from its menu, where there is somewhere to go", async () => {
    const onMove = vi.fn();
    withRouter(
      <FolderSection
        folder={folder()}
        onToggle={() => {}}
        moves={{ canMoveUp: false, canMoveDown: true, onMove, onDrop: vi.fn() }}
      />,
    );
    const menu = await openMenu(screen.getByTestId("folder-menu"));
    expect(
      within(menu).getByRole("menuitem", { name: "Move up" }).getAttribute("aria-disabled"),
    ).toBe("true");
    await act(async () => {
      fireEvent.click(within(menu).getByRole("menuitem", { name: "Move down" }));
    });
    expect(onMove).toHaveBeenCalledWith("down");
    await chooseFolderItem("Move up");
    expect(onMove).toHaveBeenCalledTimes(1);
  });

  it("is dropped before or after another folder, by which half the pointer is over", () => {
    const onDrop = vi.fn();
    withRouter(
      <FolderSection
        folder={folder()}
        onToggle={() => {}}
        moves={{ canMoveUp: true, canMoveDown: true, onMove: vi.fn(), onDrop }}
      />,
    );
    const header = screen.getByTestId("folder-toggle").parentElement as HTMLElement;
    expect(header.getAttribute("draggable")).toBe("true");
    header.getBoundingClientRect = () =>
      ({ top: 100, height: 30, left: 0, right: 200, bottom: 130, width: 200 }) as DOMRect;

    const started = transfer();
    fireEvent.dragStart(header, { dataTransfer: started });
    expect(started.getData(FOLDER_DRAG_TYPE)).toBe("acme/widgets");

    const carried = transfer({ [FOLDER_DRAG_TYPE]: "acme/api" });
    dragOverAt(header, carried, 125);
    expect(header.className).toContain("shadow-[0_2px_0_0");
    fireEvent.drop(header, { dataTransfer: carried });
    expect(onDrop).toHaveBeenLastCalledWith("acme/api", true);
    expect(header.className).not.toContain("shadow-[0_");

    dragOverAt(header, carried, 104);
    expect(header.className).toContain("shadow-[0_-2px_0_0");
    fireEvent.dragLeave(header);
    expect(header.className).not.toContain("shadow-[0_");
    dragOverAt(header, carried, 104);
    fireEvent.drop(header, { dataTransfer: carried });
    expect(onDrop).toHaveBeenLastCalledWith("acme/api", false);
  });

  it("ignores a drag that is not a folder, and does not drag where nothing remembers an order", () => {
    const onDrop = vi.fn();
    withRouter(
      <>
        <FolderSection
          folder={folder()}
          onToggle={() => {}}
          moves={{ canMoveUp: true, canMoveDown: true, onMove: vi.fn(), onDrop }}
        />
        <FolderSection folder={folder({ key: "acme/fixed", name: "fixed" })} onToggle={() => {}} />
      </>,
    );
    const [movable, fixed] = screen
      .getAllByTestId("folder-toggle")
      .map((toggle) => toggle.parentElement as HTMLElement);
    const file = transfer({ "text/plain": "a file" });
    dragOverAt(movable as HTMLElement, file, 0);
    fireEvent.drop(movable as HTMLElement, { dataTransfer: file });
    expect(onDrop).not.toHaveBeenCalled();

    expect((fixed as HTMLElement).getAttribute("draggable")).toBe("false");
    const carried = transfer({ [FOLDER_DRAG_TYPE]: "acme/api" });
    dragOverAt(fixed as HTMLElement, carried, 0);
    fireEvent.drop(fixed as HTMLElement, { dataTransfer: carried });
    expect((fixed as HTMLElement).className).not.toContain("shadow-[0_");
  });

  it("archives every session in it, after saying how many and which runs it cancels", async () => {
    const shell = actions();
    const sessions = [session("a"), session("b", { runOpen: true }), session("c")];
    withRouter(<FolderSection folder={folder({ sessions })} onToggle={() => {}} />, shell);
    await chooseFolderItem("Archive chats");
    const dialog = await screen.findByTestId("archive-folder-dialog");
    expect(dialog.textContent).toContain("Archive 3 sessions in widgets?");
    expect(dialog.textContent).toContain(archiveFolderCopy(3, "widgets", 1));
    expect(shell.archive).not.toHaveBeenCalled();
    await act(async () => {
      fireEvent.click(screen.getByTestId("folder-confirm"));
    });
    expect(vi.mocked(shell.archive).mock.calls).toEqual([
      ["a", true],
      ["b", true],
      ["c", true],
    ]);
    await waitFor(() => expect(screen.queryByTestId("archive-folder-dialog")).toBeNull());
    expect(shell.remove).not.toHaveBeenCalled();
  });

  it("deletes every session in it only after a confirmation that says what is erased and what stays", async () => {
    const shell = actions();
    withRouter(<FolderSection folder={folder()} onToggle={() => {}} />, shell);
    await chooseFolderItem("Delete chats");
    const dialog = await screen.findByTestId("delete-folder-dialog");
    expect(dialog.textContent).toContain("Delete 2 sessions in widgets?");
    expect(dialog.textContent).toContain(deleteFolderCopy(2, "widgets"));
    expect(dialog.textContent).toContain("The repository, its GitHub branches");
    // Backing out erases nothing.
    fireEvent.click(screen.getByRole("button", { name: "Keep them" }));
    await waitFor(() => expect(screen.queryByTestId("delete-folder-dialog")).toBeNull());
    expect(shell.remove).not.toHaveBeenCalled();

    await chooseFolderItem("Delete chats");
    await act(async () => {
      fireEvent.click(await screen.findByTestId("folder-confirm"));
    });
    expect(vi.mocked(shell.remove).mock.calls).toEqual([["a"], ["b"]]);
    await waitFor(() => expect(screen.queryByTestId("delete-folder-dialog")).toBeNull());
    expect(shell.archive).not.toHaveBeenCalled();
  });

  it("says how many it could not delete or archive, and stays open", async () => {
    const shell = actions({
      remove: vi.fn(async (id: string) => (id === "b" ? "No." : null)),
      archive: vi.fn(async (): Promise<ArchiveOutcome> => ({ kind: "error", message: "No." })),
    });
    withRouter(<FolderSection folder={folder()} onToggle={() => {}} />, shell);
    await chooseFolderItem("Delete chats");
    await act(async () => {
      fireEvent.click(await screen.findByTestId("folder-confirm"));
    });
    expect((await screen.findByRole("alert")).textContent).toBe(
      "OnCue couldn't delete 1 of 2. The rest is done. Try again in a moment.",
    );
    expect(screen.getByTestId("delete-folder-dialog")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Keep them" }));
    await waitFor(() => expect(screen.queryByTestId("delete-folder-dialog")).toBeNull());

    await chooseFolderItem("Archive chats");
    // A new question starts without the last one's error.
    expect(screen.queryByRole("alert")).toBeNull();
    await act(async () => {
      fireEvent.click(await screen.findByTestId("folder-confirm"));
    });
    expect((await screen.findByRole("alert")).textContent).toBe(
      "OnCue couldn't archive 2 of 2. The rest are done. Try again in a moment.",
    );
  });

  it("holds the dialog open and its button busy while the work is under way", async () => {
    let finish: (value: string | null) => void = () => {};
    const shell = actions({
      remove: vi.fn(
        () =>
          new Promise<string | null>((resolve) => {
            finish = resolve;
          }),
      ),
    });
    withRouter(
      <FolderSection folder={folder({ sessions: [session("only")] })} onToggle={() => {}} />,
      shell,
    );
    await chooseFolderItem("Delete chats");
    const dialog = await screen.findByTestId("delete-folder-dialog");
    expect(dialog.textContent).toContain("Delete the session in widgets?");
    const confirm = screen.getByTestId("folder-confirm") as HTMLButtonElement;
    expect(confirm.textContent).toBe("Delete chats");
    fireEvent.click(confirm);
    await waitFor(() => expect(confirm.textContent).toBe("Deleting…"));
    expect(confirm.disabled).toBe(true);
    // Escape does nothing while the answer has nowhere else to land.
    fireEvent.keyDown(dialog, { key: "Escape" });
    expect(screen.getByTestId("delete-folder-dialog")).toBeTruthy();
    await act(async () => {
      finish(null);
    });
    await waitFor(() => expect(screen.queryByTestId("delete-folder-dialog")).toBeNull());
  });
});

describe("what a folder's dialogs say", () => {
  it("counts the sessions, and the runs archiving would cancel", () => {
    expect(deleteFolderCopy(1, "api")).toContain("the 1 session in api");
    expect(deleteFolderCopy(4, "api")).toContain("all 4 sessions in api");
    expect(archiveFolderCopy(1, "api", 0)).toBe(
      "The 1 session in api moves to Archived, where you can read it and restore it.",
    );
    expect(archiveFolderCopy(3, "api", 0)).toBe(
      "All 3 sessions in api move to Archived, where you can read them and restore them.",
    );
    expect(archiveFolderCopy(3, "api", 1)).toContain(
      "One is still working: archiving cancels that run,",
    );
    expect(archiveFolderCopy(3, "api", 2)).toContain(
      "2 are still working: archiving cancels those runs,",
    );
  });
});

describe("runOverSessions", () => {
  const three = [session("a"), session("b"), session("c")];

  it("deletes each session in turn and counts the ones it could not", async () => {
    const order: string[] = [];
    const remove = vi.fn(async (id: string) => {
      order.push(id);
      return id === "b" ? "refused" : null;
    });
    const archive = vi.fn(async (): Promise<ArchiveOutcome> => ({ kind: "done" }));
    expect(await runOverSessions(three, "delete", { remove, archive })).toBe(1);
    expect(order).toEqual(["a", "b", "c"]);
    expect(archive).not.toHaveBeenCalled();
  });

  it("archives each session, cancelling an open run, and counts anything but done as not done", async () => {
    const outcomes: Record<string, ArchiveOutcome> = {
      a: { kind: "done" },
      b: { kind: "run_open" },
      c: { kind: "error", message: "no" },
    };
    const archive = vi.fn(
      async (id: string): Promise<ArchiveOutcome> => outcomes[id] as ArchiveOutcome,
    );
    const remove = vi.fn(async () => null);
    expect(await runOverSessions(three, "archive", { remove, archive })).toBe(2);
    expect(archive.mock.calls).toEqual([
      ["a", true],
      ["b", true],
      ["c", true],
    ]);
    expect(remove).not.toHaveBeenCalled();
    expect(await runOverSessions([], "delete", { remove, archive })).toBe(0);
  });
});

describe("SidebarFilter", () => {
  function setUp(preferences: SidebarPreferences = DEFAULT_SIDEBAR_PREFERENCES) {
    let current = preferences;
    const onChange = vi.fn<UpdateSidebarPreferences>((change) => {
      current = change(current);
    });
    withRouter(<SidebarFilter preferences={preferences} onChange={onChange} />);
    return { latest: () => current, onChange };
  }

  it("says what shows and how each level is sorted", async () => {
    setUp({ ...DEFAULT_SIDEBAR_PREFERENCES, showArchived: true, folderSort: "manual" });
    const menu = await openMenu(
      screen.getByRole("button", { name: "Filter and sort the sidebar" }),
    );
    const checked = (name: string, role = "menuitemradio") =>
      within(menu).getByRole(role, { name }).getAttribute("aria-checked");
    expect(checked("Working", "menuitemcheckbox")).toBe("true");
    expect(checked("Archived", "menuitemcheckbox")).toBe("true");
    const [folders, sessions] = within(menu).getAllByRole("group");
    expect(folders?.getAttribute("aria-labelledby")).toBeTruthy();
    expect(
      within(folders as HTMLElement)
        .getAllByRole("menuitemradio")
        .map((item) => [item.textContent, item.getAttribute("aria-checked")]),
    ).toEqual([
      [FOLDER_SORT_LABELS.manual, "true"],
      [FOLDER_SORT_LABELS.last_active, "false"],
      [FOLDER_SORT_LABELS.name, "false"],
    ]);
    expect(
      within(sessions as HTMLElement)
        .getAllByRole("menuitemradio")
        .map((item) => [item.textContent, item.getAttribute("aria-checked")]),
    ).toEqual([
      [SESSION_SORT_LABELS.last_active, "true"],
      [SESSION_SORT_LABELS.newest, "false"],
      [SESSION_SORT_LABELS.name, "false"],
    ]);
  });

  it("changes one choice at a time and keeps the rest", async () => {
    const { latest, onChange } = setUp();
    await openMenu(screen.getByTestId("sidebar-filter"));
    await act(async () => {
      fireEvent.click(screen.getByTestId("filter-show-working"));
    });
    expect(latest()).toEqual({ ...DEFAULT_SIDEBAR_PREFERENCES, showWorking: false });
    await act(async () => {
      fireEvent.click(screen.getByTestId("filter-show-archived"));
    });
    await act(async () => {
      fireEvent.click(screen.getByTestId("filter-folder-sort-name"));
    });
    await act(async () => {
      fireEvent.click(screen.getByTestId("filter-session-sort-newest"));
    });
    expect(onChange).toHaveBeenCalledTimes(4);
    expect(latest()).toEqual({
      ...DEFAULT_SIDEBAR_PREFERENCES,
      showWorking: false,
      showArchived: true,
      folderSort: "name",
      sessionSort: "newest",
    });
    // The menu stays open, so several choices take one visit.
    expect(screen.getByTestId("sidebar-filter-menu")).toBeTruthy();
  });
});

describe("a session's card", () => {
  it("shows beside a row the pointer rests on: its title, when it was last worked on, its folder and its branch", () => {
    vi.useFakeTimers();
    withRouter(<SessionRow session={session("a", { title: "Fix the login bug" })} />);
    const row = screen.getByText("Fix the login bug").closest("a")?.parentElement as HTMLElement;
    row.getBoundingClientRect = () =>
      ({ top: 80, right: 240, left: 0, bottom: 110, width: 240, height: 30 }) as DOMRect;
    fireEvent.mouseEnter(row);
    expect(screen.queryByTestId("session-card")).toBeNull();
    act(() => {
      vi.advanceTimersByTime(CARD_DELAY_MS);
    });
    const card = screen.getByTestId("session-card");
    expect(card.getAttribute("role")).toBe("tooltip");
    expect(card.style.left).toBe("250px");
    expect(card.style.top).toBe("80px");
    expect(within(card).getByText("Fix the login bug")).toBeTruthy();
    expect(within(card).getByTestId("session-card-when").textContent).toBe("5m ago");
    expect(within(card).getByTestId("session-card-folder").textContent).toBe("widgets");
    expect(within(card).getByTestId("session-card-branch").textContent).toBe("oncue/task-1a2b");
    // The link is described by the card while it shows.
    expect(screen.getByRole("link").getAttribute("aria-describedby")).toBe(card.id);
    fireEvent.mouseLeave(row);
    expect(screen.queryByTestId("session-card")).toBeNull();
    expect(screen.getByRole("link").getAttribute("aria-describedby")).toBeNull();
  });

  it("does not show for a pointer only passing over, or once the row is pressed", () => {
    vi.useFakeTimers();
    withRouter(<SessionRow session={session("a")} />);
    const row = screen.getByText("Session a").closest("a")?.parentElement as HTMLElement;
    fireEvent.mouseEnter(row);
    act(() => {
      vi.advanceTimersByTime(CARD_DELAY_MS - 50);
    });
    fireEvent.mouseLeave(row);
    act(() => {
      vi.advanceTimersByTime(CARD_DELAY_MS);
    });
    expect(screen.queryByTestId("session-card")).toBeNull();

    fireEvent.mouseEnter(row);
    act(() => {
      vi.advanceTimersByTime(CARD_DELAY_MS);
    });
    expect(screen.getByTestId("session-card")).toBeTruthy();
    fireEvent.pointerDown(row);
    expect(screen.queryByTestId("session-card")).toBeNull();
  });

  it("names the folder of a session without a repository, and leaves out a branch it does not know", () => {
    vi.useFakeTimers();
    withRouter(<SessionRow session={session("a", { repository: null, branch: null })} />);
    const row = screen.getByText("Session a").closest("a")?.parentElement as HTMLElement;
    fireEvent.mouseEnter(row);
    act(() => {
      vi.advanceTimersByTime(CARD_DELAY_MS);
    });
    expect(screen.getByTestId("session-card-folder").textContent).toBe("No repository");
    expect(screen.queryByTestId("session-card-branch")).toBeNull();
  });

  it("is dropped with its row", () => {
    vi.useFakeTimers();
    withRouter(<SessionRow session={session("a")} />);
    const row = screen.getByText("Session a").closest("a")?.parentElement as HTMLElement;
    fireEvent.mouseEnter(row);
    cleanup();
    act(() => {
      vi.advanceTimersByTime(CARD_DELAY_MS);
    });
    expect(screen.queryByTestId("session-card")).toBeNull();
  });
});

describe("Sidebar sections, search and order", () => {
  const working = session("w", { title: "Busy one", activity: { kind: "working" } });
  const GROUPS: SidebarGroups = {
    pinned: [],
    working: [working],
    folders: [
      folder({ key: "acme/api", name: "api", repository: "acme/api", sessions: [working] }),
      folder({ sessions: [session("a")] }),
      folder({ key: "acme/zed", name: "zed", repository: "acme/zed", sessions: [session("z")] }),
    ],
    archived: [session("old", { title: "Old one", archived: true })],
  };

  function sidebar(
    preferences: SidebarPreferences,
    props: Partial<React.ComponentProps<typeof Sidebar>> = {},
  ) {
    let current = preferences;
    const onPreferencesChange = vi.fn<UpdateSidebarPreferences>((change) => {
      current = change(current);
    });
    withRouter(
      <Sidebar
        pinned
        width={264}
        groups={GROUPS}
        onToggle={() => {}}
        onResizeStart={() => {}}
        preferences={preferences}
        onPreferencesChange={onPreferencesChange}
        {...props}
      />,
    );
    return { latest: () => current };
  }

  it("lists Working above the folders, and Archived only when asked for", () => {
    sidebar(DEFAULT_SIDEBAR_PREFERENCES);
    expect(screen.getByRole("button", { name: "Working" })).toBeTruthy();
    // Under Working and in its folder.
    expect(screen.getAllByText("Busy one")).toHaveLength(2);
    expect(screen.queryByRole("button", { name: "Archived" })).toBeNull();
    expect(screen.queryByText("Old one")).toBeNull();
    cleanup();

    sidebar({ ...DEFAULT_SIDEBAR_PREFERENCES, showWorking: false, showArchived: true });
    expect(screen.queryByRole("button", { name: "Working" })).toBeNull();
    expect(screen.getAllByText("Busy one")).toHaveLength(1);
    const archived = screen.getByRole("button", { name: "Archived" });
    // Closed until opened.
    expect(archived.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(archived);
    expect(screen.getByText("Old one")).toBeTruthy();
  });

  it("starts a new session from a plus, the same mark each folder's own button wears", () => {
    sidebar(DEFAULT_SIDEBAR_PREFERENCES);
    const top = screen.getByRole("link", { name: "New session" });
    expect(top.getAttribute("href")).toBe("/");
    expect(top.querySelector(".lucide-plus")).not.toBeNull();
    expect(
      screen.getByRole("link", { name: "New session in api" }).querySelector(".lucide-plus"),
    ).not.toBeNull();
  });

  it("remembers a fold on the account", () => {
    const { latest } = sidebar(DEFAULT_SIDEBAR_PREFERENCES);
    fireEvent.click(screen.getAllByTestId("folder-toggle")[1] as HTMLElement);
    expect(latest().collapsedFolders).toEqual(["acme/widgets"]);
  });

  it("makes the order the owner's own on a move, starting from what is on screen", async () => {
    const { latest } = sidebar(DEFAULT_SIDEBAR_PREFERENCES);
    await openMenu(screen.getByRole("button", { name: "Options for zed" }));
    // The last folder cannot move down.
    expect(screen.getByRole("menuitem", { name: "Move down" }).getAttribute("aria-disabled")).toBe(
      "true",
    );
    await act(async () => {
      fireEvent.click(screen.getByRole("menuitem", { name: "Move up" }));
    });
    expect(latest().folderSort).toBe("manual");
    expect(latest().folderOrder).toEqual(["acme/api", "acme/zed", "acme/widgets"]);
  });

  it("takes a dropped folder into the owner's order too", () => {
    const { latest } = sidebar(DEFAULT_SIDEBAR_PREFERENCES);
    const first = (screen.getAllByTestId("folder-toggle")[0] as HTMLElement)
      .parentElement as HTMLElement;
    first.getBoundingClientRect = () =>
      ({ top: 0, height: 30, left: 0, right: 200, bottom: 30, width: 200 }) as DOMRect;
    const carried = transfer({ [FOLDER_DRAG_TYPE]: "acme/zed" });
    dragOverAt(first, carried, 2);
    fireEvent.drop(first, { dataTransfer: carried });
    expect(latest().folderSort).toBe("manual");
    expect(latest().folderOrder).toEqual(["acme/zed", "acme/api", "acme/widgets"]);
  });

  it("searches from a box that opens beside New session, and clears on Escape", () => {
    const onQueryChange = vi.fn();
    sidebar(DEFAULT_SIDEBAR_PREFERENCES, { query: "", onQueryChange });
    expect(screen.queryByTestId("sidebar-search")).toBeNull();
    const toggle = screen.getByRole("button", { name: "Search sessions" });
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    const box = screen.getByTestId("sidebar-search");
    fireEvent.change(box, { target: { value: "login" } });
    expect(onQueryChange).toHaveBeenLastCalledWith("login");
    fireEvent.keyDown(box, { key: "a" });
    expect(screen.getByTestId("sidebar-search")).toBeTruthy();
    fireEvent.keyDown(box, { key: "Escape" });
    expect(onQueryChange).toHaveBeenLastCalledWith("");
    expect(screen.queryByTestId("sidebar-search")).toBeNull();

    fireEvent.click(toggle);
    fireEvent.click(screen.getByRole("button", { name: "Close search" }));
    expect(screen.queryByTestId("sidebar-search")).toBeNull();
    fireEvent.click(toggle);
    fireEvent.click(toggle);
    expect(screen.queryByTestId("sidebar-search")).toBeNull();
  });

  it("says when a search matches nothing, and opens Archived for a match there", () => {
    const none: SidebarGroups = { pinned: [], working: [], folders: [], archived: [] };
    sidebar(DEFAULT_SIDEBAR_PREFERENCES, { groups: none, query: "zzz", onQueryChange: vi.fn() });
    expect(screen.getByTestId("sidebar-no-match").textContent).toBe("No session matches.");
    cleanup();

    sidebar(
      { ...DEFAULT_SIDEBAR_PREFERENCES, showArchived: true },
      { groups: { ...none, archived: GROUPS.archived }, query: "old", onQueryChange: vi.fn() },
    );
    expect(screen.queryByTestId("sidebar-no-match")).toBeNull();
    expect(screen.getByText("Old one")).toBeTruthy();
    cleanup();

    // With no search, an empty sidebar says nothing.
    sidebar(DEFAULT_SIDEBAR_PREFERENCES, { groups: none, onQueryChange: vi.fn() });
    expect(screen.queryByTestId("sidebar-no-match")).toBeNull();
  });

  it("offers no search, filter or moves where nothing takes them", async () => {
    withRouter(
      <Sidebar pinned width={264} groups={GROUPS} onToggle={() => {}} onResizeStart={() => {}} />,
    );
    expect(screen.queryByRole("button", { name: "Search sessions" })).toBeNull();
    expect(screen.queryByTestId("sidebar-filter")).toBeNull();
    const menu = await openMenu(screen.getByRole("button", { name: "Options for api" }));
    expect(within(menu).queryByRole("menuitem", { name: /Move/ })).toBeNull();
  });
});
