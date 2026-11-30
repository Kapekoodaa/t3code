import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import "~/index.css";

import { render } from "../../../../test/render";
import {
  readLiveThreadState,
  rereadLiveThreadState,
  resetLiveThreadClientForTests,
  setLiveThreads,
  setMasterThread,
  type LiveThreadStreamSnapshot,
} from "../liveThreadClient";
import { LiveDashboardGrid } from "./LiveDashboardGrid";
import {
  LiveChildSync,
  LiveSidebarToolbar,
  ShowLiveToggle,
  type LiveSidebarThread,
} from "./sidebarLive";
import { resetWorkspaceModeForTests } from "./workspaceMode";
import type { LiveTileModel } from "./liveTileModel";

const environmentId = EnvironmentId.make("env-live");
const projectId = ProjectId.make("proj-live");
const EMPTY_SNAPSHOT: LiveThreadStreamSnapshot = {
  messages: [],
  tools: [],
  approvals: [],
  diffs: [],
};

function isolateMissionControl(): Disposable {
  resetLiveThreadClientForTests();
  resetWorkspaceModeForTests();
  return {
    [Symbol.dispose]() {
      resetLiveThreadClientForTests();
      resetWorkspaceModeForTests();
    },
  };
}

function shell(id: string, overrides: Partial<LiveSidebarThread> = {}): LiveSidebarThread {
  return {
    id,
    title: id,
    environmentId,
    projectId,
    archivedAt: null,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    runtime: { status: "idle", lastError: null },
    lineage: { parentThreadId: null, relationshipToParent: null },
    ...overrides,
  };
}

function tile(id: string, title: string, parentId: string | null = null): LiveTileModel {
  return {
    id,
    title,
    providerLabel: "codex gpt",
    branchLabel: "main",
    status: "idle",
    parentId,
    parentTitle: parentId === null ? null : "Alpha",
    runtimeMode: "full-access",
    interactionMode: "default",
  };
}

it("toggles show live and keeps the thread after a new client read", async () => {
  using _mission = isolateMissionControl();
  const threadId = ThreadId.make("thread-alpha");
  await using screen = await render(
    <ShowLiveToggle environmentId={environmentId} projectId={projectId} threadId={threadId} />,
  );
  const toggle = screen.getByRole("button", { name: "Show live" });
  await toggle.click();
  expect(readLiveThreadState(environmentId, projectId).liveThreadIds).toEqual([threadId]);
  await screen.unmount();
  expect(rereadLiveThreadState(environmentId, projectId).liveThreadIds).toEqual([threadId]);
  await using again = await render(
    <ShowLiveToggle environmentId={environmentId} projectId={projectId} threadId={threadId} />,
  );
  await expect
    .element(again.getByRole("button", { name: "Show live" }))
    .toHaveAttribute("aria-pressed", "true");
});

it("shows every running thread and clears live ids without the master thread", async () => {
  using _mission = isolateMissionControl();
  const running = shell(ThreadId.make("thread-running"), {
    runtime: { status: "running", lastError: null },
  });
  const idle = shell(ThreadId.make("thread-idle"));
  setMasterThread(environmentId, projectId, ThreadId.make("thread-master"));
  await using screen = await render(<LiveSidebarToolbar threads={[running, idle]} />);
  await screen.getByRole("button", { name: "Show All Running" }).click();
  expect(readLiveThreadState(environmentId, projectId).liveThreadIds).toEqual([running.id]);
  await screen.getByRole("button", { name: "Clear Live" }).click();
  const cleared = readLiveThreadState(environmentId, projectId);
  expect(cleared.liveThreadIds).toEqual([]);
  expect(cleared.selectedForMasterIds).toEqual([]);
  expect(cleared.masterThreadId).toBe(ThreadId.make("thread-master"));
});

it("adds a child thread when its parent is already live", async () => {
  using _mission = isolateMissionControl();
  const parent = shell(ThreadId.make("thread-parent"));
  const child = shell(ThreadId.make("thread-child"), {
    lineage: { parentThreadId: parent.id, relationshipToParent: "subagent" },
  });
  await using hidden = await render(<LiveChildSync threads={[parent, child]} />);
  expect(readLiveThreadState(environmentId, projectId).liveThreadIds).toEqual([]);
  await hidden.unmount();

  setLiveThreads(environmentId, projectId, [parent.id]);
  await using screen = await render(<LiveChildSync threads={[parent]} />);
  await screen.rerender(<LiveChildSync threads={[parent, child]} />);
  expect(readLiveThreadState(environmentId, projectId).liveThreadIds).toEqual([
    parent.id,
    child.id,
  ]);
});

it("renders one tile per live thread and removes a tile", async () => {
  using _mission = isolateMissionControl();
  const alpha = ThreadId.make("thread-alpha");
  const beta = ThreadId.make("thread-beta");
  setLiveThreads(environmentId, projectId, [alpha, beta]);
  await using screen = await render(
    <LiveDashboardGrid
      environmentId={environmentId}
      projectId={projectId}
      tiles={[tile(alpha, "Alpha"), tile(beta, "Beta")]}
      snapshotFor={() => EMPTY_SNAPSHOT}
    />,
  );
  await expect.element(screen.getByRole("article", { name: "Alpha" })).toBeVisible();
  await expect.element(screen.getByRole("article", { name: "Beta" })).toBeVisible();
  await screen.getByRole("button", { name: "Remove Beta from live" }).click();
  await expect.element(screen.getByRole("article", { name: "Beta" })).not.toBeInTheDocument();
  expect(readLiveThreadState(environmentId, projectId).liveThreadIds).toEqual([alpha]);
});

it("selects a tile for the master harness", async () => {
  using _mission = isolateMissionControl();
  const alpha = ThreadId.make("thread-alpha");
  setLiveThreads(environmentId, projectId, [alpha]);
  await using screen = await render(
    <LiveDashboardGrid
      environmentId={environmentId}
      projectId={projectId}
      tiles={[tile(alpha, "Alpha")]}
      snapshotFor={() => EMPTY_SNAPSHOT}
    />,
  );
  await screen.getByRole("checkbox", { name: "Select Alpha for master" }).click();
  expect(readLiveThreadState(environmentId, projectId).selectedForMasterIds).toEqual([alpha]);
});

it("reorders tiles and stores the new live order", async () => {
  using _mission = isolateMissionControl();
  const alpha = ThreadId.make("thread-alpha");
  const beta = ThreadId.make("thread-beta");
  setLiveThreads(environmentId, projectId, [alpha, beta]);
  const container = document.createElement("div");
  container.style.width = "480px";
  await using screen = await render(
    <LiveDashboardGrid
      environmentId={environmentId}
      projectId={projectId}
      tiles={[tile(alpha, "Alpha"), tile(beta, "Beta")]}
      snapshotFor={() => EMPTY_SNAPSHOT}
    />,
    { container },
  );
  await screen.getByRole("button", { name: "Reorder Alpha" }).click();
  await userEvent.keyboard("{Space}");
  await userEvent.keyboard("{ArrowDown}");
  await userEvent.keyboard("{Space}");
  expect(readLiveThreadState(environmentId, projectId).liveThreadIds).toEqual([beta, alpha]);
});
