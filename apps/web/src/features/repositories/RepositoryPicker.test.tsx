import type { ListBranchesResult, RepositorySummary } from "@oncue/client";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  type BranchChoice,
  branchSummary,
  DEFAULT_BRANCH_CHOICE,
  isUsualBranch,
} from "./BranchPicker";
import { NONE_SELECTED, RepositoryPicker, splitRepositoryName } from "./RepositoryPicker";

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

const REPOSITORIES: readonly RepositorySummary[] = [
  { repositoryConnectionId: "rc_1", fullName: "acme/first" },
  { repositoryConnectionId: "rc_2", fullName: "acme/second" },
  { repositoryConnectionId: "rc_3", fullName: "acme/third" },
];

// Base UI activates a menu item from the pointer sequence, not a bare `click`, so drive the real sequence.
function pointerClick(element: Element) {
  fireEvent.pointerDown(element, { button: 0, pointerType: "mouse", isPrimary: true });
  fireEvent.mouseDown(element, { button: 0 });
  fireEvent.pointerUp(element, { button: 0, pointerType: "mouse", isPrimary: true });
  fireEvent.mouseUp(element, { button: 0 });
  fireEvent.click(element, { button: 0 });
}

async function openMenu() {
  pointerClick(screen.getByRole("button"));
  return await screen.findByRole("menu");
}

describe("RepositoryPicker", () => {
  it("names the selected repository on the trigger", () => {
    render(<RepositoryPicker repositories={REPOSITORIES} selectedId="rc_2" onSelect={vi.fn()} />);
    expect(screen.getByRole("button").textContent).toContain("acme/second");
  });

  it("reports the repository the user picks", async () => {
    const onSelect = vi.fn();
    render(<RepositoryPicker repositories={REPOSITORIES} selectedId="rc_1" onSelect={onSelect} />);

    const menu = await openMenu();
    pointerClick(within(menu).getByRole("menuitemradio", { name: /acme\/third/ }));

    await waitFor(() => {
      expect(onSelect).toHaveBeenCalledWith("rc_3");
    });
    expect(onSelect).toHaveBeenCalledTimes(1);
  });

  it("marks exactly the selected row as checked", async () => {
    render(<RepositoryPicker repositories={REPOSITORIES} selectedId="rc_2" onSelect={vi.fn()} />);

    const menu = await openMenu();
    const checked = within(menu)
      .getAllByRole("menuitemradio")
      .filter((row) => row.getAttribute("aria-checked") === "true");

    expect(checked).toHaveLength(1);
    expect(checked[0]?.textContent).toContain("acme/second");
  });

  it("offers every connected repository", async () => {
    render(<RepositoryPicker repositories={REPOSITORIES} selectedId="rc_1" onSelect={vi.fn()} />);

    const menu = await openMenu();
    expect(within(menu).getAllByRole("menuitemradio")).toHaveLength(3);
  });

  it("says so rather than disappearing when nothing is connected", () => {
    render(<RepositoryPicker repositories={[]} selectedId={null} onSelect={vi.fn()} />);

    expect(screen.getByText("No repository")).not.toBeNull();
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("names the repository without offering a choice when the label is fixed", () => {
    render(
      <RepositoryPicker
        repositories={REPOSITORIES}
        selectedId="rc_1"
        onSelect={vi.fn()}
        fixedLabel="acme/second"
      />,
    );

    // The title carries the whole name where a narrow bar shows only part of it.
    expect(screen.getByTitle("acme/second").textContent).toBe("acme/second");
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("splits the owner from the repository's own name, so a narrow bar can drop the owner", () => {
    expect(splitRepositoryName("acme/second")).toEqual(["acme/", "second"]);
    expect(splitRepositoryName("No repository")).toEqual(["", "No repository"]);

    render(<RepositoryPicker repositories={REPOSITORIES} selectedId="rc_2" onSelect={vi.fn()} />);
    const owner = screen.getByText("acme/");
    // Hidden by the bar's own width, never the window's.
    expect(owner.className).toContain("/strip:hidden");
    expect(owner.parentElement?.textContent).toBe("acme/second");
    cleanup();

    // With nothing chosen the control says so, and there is no owner to drop.
    render(<RepositoryPicker repositories={REPOSITORIES} selectedId={null} onSelect={vi.fn()} />);
    expect(screen.getByRole("button", { name: "Choose a repository" }).textContent).toBe(
      "No repository selected",
    );
  });

  it("cannot be opened while disabled", () => {
    render(
      <RepositoryPicker
        repositories={REPOSITORIES}
        selectedId="rc_1"
        onSelect={vi.fn()}
        disabled
      />,
    );

    pointerClick(screen.getByRole("button"));
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("falls back to the empty label when the selected id is not connected", () => {
    render(
      <RepositoryPicker repositories={REPOSITORIES} selectedId="rc_gone" onSelect={vi.fn()} />,
    );

    expect(screen.getByRole("button").textContent).toContain("No repository");
  });

  describe("on Home, with the branch inside", () => {
    const LISTED: ListBranchesResult = {
      kind: "listed",
      defaultBranch: "main",
      branches: [
        { name: "main", protected: true, default: true },
        { name: "feature/login", protected: false, default: false },
      ],
      truncated: false,
    };

    function Home() {
      const [selectedId, setSelectedId] = useState<string | null>(null);
      const [choice, setChoice] = useState<BranchChoice>(DEFAULT_BRANCH_CHOICE);
      return (
        <RepositoryPicker
          repositories={REPOSITORIES}
          selectedId={selectedId}
          onSelect={setSelectedId}
          branch={{ choice, onChange: setChoice, load: async () => LISTED }}
        />
      );
    }

    it("starts with none chosen, lists only repositories, and shows no branch until one is picked", async () => {
      render(<Home />);
      const trigger = screen.getByTestId("repository-picker");
      expect(trigger.textContent).toBe(NONE_SELECTED);
      const menu = await openMenu();
      const rows = within(menu).getAllByRole("menuitemradio");
      // A session needs a repository, so "none" is not a row.
      expect(rows.map((row) => row.textContent)).toEqual([
        "acme/first",
        "acme/second",
        "acme/third",
      ]);
      expect(rows.every((row) => row.getAttribute("aria-checked") === "false")).toBe(true);
      expect(screen.queryByTestId("branch-picker")).toBeNull();
    });

    it("keeps the panel open on a picked repository and offers its branch in one row", async () => {
      render(<Home />);
      const menu = await openMenu();
      fireEvent.click(within(menu).getByRole("menuitemradio", { name: "acme/second" }));
      expect(screen.getByTestId("repository-picker").textContent).toBe("acme/second");
      // The usual branch is said in the row and left off the closed control.
      expect(screen.getByTestId("branch-picker-label").textContent).toBe("New branch from default");
      expect(screen.queryByTestId("repository-picker-branch")).toBeNull();
    });

    it("opens the branch choice in place, and a picked branch closes the panel and is named on the control", async () => {
      render(<Home />);
      fireEvent.click(within(await openMenu()).getByRole("menuitemradio", { name: "acme/first" }));
      fireEvent.click(screen.getByTestId("branch-picker"));
      expect(screen.getByTestId("branch-back").textContent).toBe("Branch for acme/first");
      // The two modes say what they do; no sentence under them repeats it.
      expect(screen.getByTestId("branch-picker-panel").textContent).not.toContain("pushes to");
      const option = await waitFor(() => {
        const found = screen
          .getAllByTestId("branch-option")
          .find((row) => row.dataset.branch === "feature/login");
        expect(found).toBeDefined();
        return found as HTMLElement;
      });
      fireEvent.click(option);
      await waitFor(() => expect(screen.queryByTestId("repository-panel")).toBeNull());
      const trigger = screen.getByTestId("repository-picker");
      expect(screen.getByTestId("repository-picker-branch").textContent).toBe("feature/login");
      expect(trigger.getAttribute("aria-label")).toBe(
        "Repository: acme/first. Branch: From feature/login. Choose a different one",
      );
      // Reopened, it starts on the repository list again, with the branch in its row.
      await openMenu();
      expect(screen.getByTestId("branch-picker-label").textContent).toBe(
        "New branch from feature/login",
      );
    });

    it("goes back from the branch choice to the list", async () => {
      render(<Home />);
      fireEvent.click(within(await openMenu()).getByRole("menuitemradio", { name: "acme/first" }));
      fireEvent.click(screen.getByTestId("branch-picker"));
      fireEvent.click(screen.getByTestId("branch-back"));
      expect(screen.getByRole("menu")).toBeTruthy();
      expect(screen.queryByTestId("branch-search")).toBeNull();
    });

    it("says the choice in a few words for the branch row", () => {
      expect(branchSummary(DEFAULT_BRANCH_CHOICE)).toBe("New branch from default");
      expect(branchSummary({ name: "dev", mode: "new_branch" })).toBe("New branch from dev");
      expect(branchSummary({ name: "dev", mode: "existing_branch" })).toBe("Work on dev");
      expect(branchSummary({ name: null, mode: "existing_branch" })).toBe(
        "Pick a branch to work on",
      );
      expect(isUsualBranch(DEFAULT_BRANCH_CHOICE)).toBe(true);
      expect(isUsualBranch({ name: "dev", mode: "new_branch" })).toBe(false);
      expect(isUsualBranch({ name: null, mode: "existing_branch" })).toBe(false);
    });
  });
});
