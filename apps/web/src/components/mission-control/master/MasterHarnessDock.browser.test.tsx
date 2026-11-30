import "~/index.css";

import type { ComponentProps } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../../test/render";
import {
  clearLiveThreads,
  DEFAULT_MASTER_DOCK_WIDTH,
  MASTER_DOCK_WIDTH_STEP,
  noteChildSpawned,
  readLiveThreadState,
  reorderLiveThreads,
  selectForMaster,
  setLiveThreads,
  setMasterThread,
  showAllRunning,
  toggleLiveThread,
} from "../liveThreadClient";
import { MasterHarnessDock, type MasterHarnessThread } from "./MasterHarnessDock";

const ENVIRONMENT_ID = "env-master";

function thread(
  overrides: Partial<MasterHarnessThread> & Pick<MasterHarnessThread, "threadId" | "title">,
): MasterHarnessThread {
  return {
    parentThreadId: null,
    status: "running",
    worktreeBranch: null,
    providerLabel: "Codex",
    model: "gpt-5.4",
    ...overrides,
  };
}

const alpha = thread({ threadId: "thread-alpha", title: "Alpha", worktreeBranch: "feat/alpha" });
const beta = thread({
  threadId: "thread-beta",
  title: "Beta",
  status: "idle",
  worktreeBranch: "feat/beta",
});
const gamma = thread({ threadId: "thread-gamma", title: "Gamma", worktreeBranch: "feat/gamma" });

function harness(
  projectId: string,
  overrides: Partial<ComponentProps<typeof MasterHarnessDock>> = {},
) {
  return (
    <MasterHarnessDock
      environmentId={ENVIRONMENT_ID}
      projectId={projectId}
      liveThreadIds={["thread-alpha", "thread-beta", "thread-gamma"]}
      threads={[alpha, beta, gamma]}
      onListLiveThreads={() => []}
      onInspectDiff={() => ({ patch: "", files: [] })}
      onSpawnSubagent={() => ({ threadId: "child" })}
      onMessageThread={() => {}}
      onControlThread={() => {}}
      {...overrides}
    />
  );
}

async function pickMaster(title: string) {
  await userEvent.click(page.getByRole("combobox", { name: "Master harness" }));
  await expect.element(page.getByRole("option", { name: title })).toBeVisible();
  await userEvent.click(page.getByRole("option", { name: title }));
}

async function selectLive(title: string) {
  await userEvent.click(
    page.getByRole("checkbox", { name: `Select ${title} for the master harness` }),
  );
}

describe("live thread storage", () => {
  it("toggles, shows running threads, reorders, notes children, and clears without the master", () => {
    const projectId = "storage";
    toggleLiveThread(ENVIRONMENT_ID, projectId, "a");
    toggleLiveThread(ENVIRONMENT_ID, projectId, "b");
    expect(readLiveThreadState(ENVIRONMENT_ID, projectId).liveThreadIds).toEqual(["a", "b"]);
    toggleLiveThread(ENVIRONMENT_ID, projectId, "a");
    expect(readLiveThreadState(ENVIRONMENT_ID, projectId).liveThreadIds).toEqual(["b"]);
    showAllRunning(ENVIRONMENT_ID, projectId, ["b", "c"]);
    expect(readLiveThreadState(ENVIRONMENT_ID, projectId).liveThreadIds).toEqual(["b", "c"]);
    setLiveThreads(ENVIRONMENT_ID, projectId, ["c", "b", "d"]);
    reorderLiveThreads(ENVIRONMENT_ID, projectId, ["d", "b", "c"]);
    expect(readLiveThreadState(ENVIRONMENT_ID, projectId).liveThreadIds).toEqual(["d", "b", "c"]);
    selectForMaster(ENVIRONMENT_ID, projectId, "b", true);
    setMasterThread(ENVIRONMENT_ID, projectId, "master");
    noteChildSpawned(ENVIRONMENT_ID, projectId, "missing", "child");
    expect(readLiveThreadState(ENVIRONMENT_ID, projectId).liveThreadIds).toEqual(["d", "b", "c"]);
    noteChildSpawned(ENVIRONMENT_ID, projectId, "b", "child");
    expect(readLiveThreadState(ENVIRONMENT_ID, projectId).liveThreadIds).toEqual([
      "d",
      "b",
      "c",
      "child",
    ]);
    clearLiveThreads(ENVIRONMENT_ID, projectId);
    const cleared = readLiveThreadState(ENVIRONMENT_ID, projectId);
    expect(cleared.liveThreadIds).toEqual([]);
    expect(cleared.selectedForMasterIds).toEqual([]);
    expect(cleared.masterThreadId).toBe("master");
  });
});

describe("MasterHarnessDock", () => {
  it("stores masterThreadId when a thread is selected", async () => {
    const projectId = "pick-master";
    await using _screen = await render(harness(projectId), { router: false });

    await pickMaster("Alpha");

    await vi.waitFor(() => {
      expect(readLiveThreadState(ENVIRONMENT_ID, projectId).masterThreadId).toBe("thread-alpha");
    });
  });

  it("reviews each selected diff and messages the master once with those file paths", async () => {
    const projectId = "review";
    const onInspectDiff = vi.fn((threadId: string) => {
      if (threadId === "thread-alpha") {
        return {
          patch: "alpha",
          files: [{ path: "src/a.ts", status: "modified", patch: "alpha" }],
        };
      }
      throw new Error("beta diff unavailable");
    });
    const onMessageThread = vi.fn();
    await using _screen = await render(
      harness(projectId, {
        liveThreadIds: ["thread-alpha", "thread-beta"],
        onInspectDiff,
        onMessageThread,
      }),
      { router: false },
    );

    await pickMaster("Gamma");
    await selectLive("Alpha");
    await selectLive("Beta");
    await userEvent.click(page.getByRole("button", { name: "Review Selected Diffs" }));

    await vi.waitFor(() => expect(onMessageThread).toHaveBeenCalledTimes(1));
    expect(onInspectDiff.mock.calls.map((call) => call[0])).toEqual([
      "thread-alpha",
      "thread-beta",
    ]);
    const [target, prompt] = onMessageThread.mock.calls[0] as [string, string];
    expect(target).toBe("thread-gamma");
    expect(prompt).toContain("thread-alpha");
    expect(prompt).toContain("feat/alpha");
    expect(prompt).toContain("src/a.ts");
    expect(prompt).toContain("thread-beta");
    expect(prompt).toContain("Diff failed: beta diff unavailable");
    await expect.element(page.getByRole("status")).toHaveTextContent("Sent");
  });

  it("reports an overlapping path and says none when paths are unique", async () => {
    const overlappingProject = "sync-overlap";
    const onInspectDiff = vi.fn((threadId: string) => ({
      patch: "",
      files:
        threadId === "thread-alpha"
          ? [
              { path: "src/shared.ts", status: "modified", patch: "" },
              { path: "src/only-alpha.ts", status: "added", patch: "" },
            ]
          : [
              { path: "src/shared.ts", status: "modified", patch: "" },
              { path: "src/only-beta.ts", status: "added", patch: "" },
            ],
    }));
    const onListLiveThreads = vi.fn(() => [{ threadId: "thread-alpha" }]);
    const onMessageThread = vi.fn();
    await using overlap = await render(
      harness(overlappingProject, {
        liveThreadIds: ["thread-alpha", "thread-beta"],
        onInspectDiff,
        onListLiveThreads,
        onMessageThread,
      }),
      { router: false },
    );

    await pickMaster("Gamma");
    await selectLive("Alpha");
    await selectLive("Beta");
    await userEvent.click(page.getByRole("button", { name: "Sync & Coordinate Selected" }));

    await vi.waitFor(() => expect(onMessageThread).toHaveBeenCalledTimes(1));
    expect(onListLiveThreads).toHaveBeenCalled();
    const overlapPrompt = onMessageThread.mock.calls[0]?.[1] as string;
    expect(overlapPrompt).toContain("Title: Alpha");
    expect(overlapPrompt).toContain("Status: running");
    expect(overlapPrompt).toContain("Branch: feat/alpha");
    expect(overlapPrompt).toContain("Title: Beta");
    expect(overlapPrompt).toContain("Status: idle");
    expect(overlapPrompt).toContain("Overlapping paths:\nsrc/shared.ts");
    expect(overlapPrompt).not.toContain("none");
    await overlap.unmount();

    const uniqueProject = "sync-unique";
    const uniqueMessage = vi.fn();
    await using _unique = await render(
      harness(uniqueProject, {
        liveThreadIds: ["thread-alpha", "thread-beta"],
        onInspectDiff: (threadId) => ({
          patch: "",
          files: [
            {
              path: threadId === "thread-alpha" ? "src/only-alpha.ts" : "src/only-beta.ts",
              status: "modified",
              patch: "",
            },
          ],
        }),
        onListLiveThreads: () => [],
        onMessageThread: uniqueMessage,
      }),
      { router: false },
    );

    await pickMaster("Gamma");
    await selectLive("Alpha");
    await selectLive("Beta");
    await userEvent.click(page.getByRole("button", { name: "Sync & Coordinate Selected" }));

    await vi.waitFor(() => expect(uniqueMessage).toHaveBeenCalledTimes(1));
    expect(uniqueMessage.mock.calls[0]?.[1]).toContain("Overlapping paths:\nnone");
  });

  it("broadcasts composer text to each selected thread and skips unselected live threads", async () => {
    const projectId = "broadcast";
    const onMessageThread = vi.fn();
    await using _screen = await render(harness(projectId, { onMessageThread }), { router: false });

    await selectLive("Alpha");
    await selectLive("Gamma");
    await userEvent.click(page.getByRole("button", { name: "Broadcast Instruction" }));
    await vi.waitFor(() => expect(onMessageThread).not.toHaveBeenCalled());
    await expect
      .element(page.getByRole("status"))
      .toHaveTextContent("Enter an instruction to broadcast.");
    await expect
      .element(page.getByRole("textbox", { name: "Message the master harness" }))
      .toHaveValue("");

    await page.getByRole("textbox", { name: "Message the master harness" }).fill("fix the race");
    await userEvent.click(page.getByRole("button", { name: "Broadcast Instruction" }));

    await vi.waitFor(() => expect(onMessageThread).toHaveBeenCalledTimes(2));
    expect(onMessageThread.mock.calls).toEqual([
      ["thread-alpha", "fix the race"],
      ["thread-gamma", "fix the race"],
    ]);
    await expect
      .element(page.getByRole("textbox", { name: "Message the master harness" }))
      .toHaveValue("");
    await expect.element(page.getByRole("status")).toHaveTextContent("Sent");
  });

  it("persists collapse and keyboard width", async () => {
    const projectId = "collapse";
    await using first = await render(harness(projectId), { router: false });

    page.getByRole("separator", { name: "Resize master harness" }).element().focus();
    await userEvent.keyboard("{ArrowRight}");
    await vi.waitFor(() => {
      expect(readLiveThreadState(ENVIRONMENT_ID, projectId).masterDockWidth).toBe(
        DEFAULT_MASTER_DOCK_WIDTH + MASTER_DOCK_WIDTH_STEP,
      );
    });

    await userEvent.click(page.getByRole("button", { name: "Collapse master harness" }));
    await vi.waitFor(() => {
      expect(readLiveThreadState(ENVIRONMENT_ID, projectId).masterDockCollapsed).toBe(true);
    });
    await expect.element(page.getByRole("button", { name: "Expand master harness" })).toBeVisible();
    await first.unmount();

    await using _second = await render(harness(projectId), { router: false });
    await expect.element(page.getByRole("button", { name: "Expand master harness" })).toBeVisible();
    expect(readLiveThreadState(ENVIRONMENT_ID, projectId).masterDockCollapsed).toBe(true);
    expect(readLiveThreadState(ENVIRONMENT_ID, projectId).masterDockWidth).toBe(
      DEFAULT_MASTER_DOCK_WIDTH + MASTER_DOCK_WIDTH_STEP,
    );
  });
});
