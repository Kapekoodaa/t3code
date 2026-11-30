import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { EyeIcon } from "lucide-react";
import { useEffect, useSyncExternalStore } from "react";

import { Button } from "~/components/ui/button";

import {
  clearLiveThreads,
  readLiveThreadState,
  showAllRunning,
  subscribeLiveThreadState,
  toggleLiveThread,
  noteChildSpawned,
  EMPTY_LIVE_THREAD_STATE,
} from "../liveThreadClient";
import { isLiveRunningThread } from "./liveTileModel";
import { WorkspaceModeSwitch } from "./WorkspaceModeSwitch";

export interface LiveSidebarThread {
  readonly id: string;
  readonly title: string;
  readonly environmentId: string;
  readonly projectId: string;
  readonly archivedAt: string | null;
  readonly hasPendingApprovals: boolean;
  readonly hasPendingUserInput?: boolean;
  readonly runtime: { readonly status: string; readonly lastError: string | null } | null;
  readonly lineage: {
    readonly parentThreadId: string | null;
    readonly relationshipToParent: "fork" | "subagent" | null;
  };
}

function useLiveMembership(environmentId: string, projectId: string, threadId: string): boolean {
  const state = useSyncExternalStore(
    (listener) => subscribeLiveThreadState(environmentId, projectId, listener),
    () => readLiveThreadState(environmentId, projectId),
    () => EMPTY_LIVE_THREAD_STATE,
  );
  return state.liveThreadIds.includes(threadId);
}

export function ShowLiveToggle(props: {
  environmentId: string;
  projectId: string;
  threadId: string;
}) {
  const gt = useGT();
  const pressed = useLiveMembership(props.environmentId, props.projectId, props.threadId);
  return (
    <Button
      size="icon-xs"
      variant={pressed ? "secondary" : "ghost-muted"}
      aria-pressed={pressed}
      aria-label={gt("Show live")}
      onPointerDown={(event) => {
        event.stopPropagation();
      }}
      onClick={(event) => {
        event.stopPropagation();
        event.preventDefault();
        toggleLiveThread(props.environmentId, props.projectId, props.threadId);
      }}
    >
      <EyeIcon />
    </Button>
  );
}

function projectPairs(threads: readonly LiveSidebarThread[]): Array<[string, string]> {
  const seen = new Set<string>();
  const pairs: Array<[string, string]> = [];
  for (const thread of threads) {
    const key = `${thread.environmentId}\0${thread.projectId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    pairs.push([thread.environmentId, thread.projectId]);
  }
  return pairs;
}

export function LiveSidebarToolbar(props: { threads: readonly LiveSidebarThread[] }) {
  const showRunning = () => {
    const groups = new Map<string, { environmentId: string; projectId: string; ids: string[] }>();
    for (const thread of props.threads) {
      if (!isLiveRunningThread(thread)) continue;
      const key = `${thread.environmentId}\0${thread.projectId}`;
      const group = groups.get(key) ?? {
        environmentId: thread.environmentId,
        projectId: thread.projectId,
        ids: [],
      };
      group.ids.push(thread.id);
      groups.set(key, group);
    }
    for (const group of groups.values()) {
      showAllRunning(group.environmentId, group.projectId, group.ids);
    }
  };
  const clear = () => {
    for (const [environmentId, projectId] of projectPairs(props.threads)) {
      clearLiveThreads(environmentId, projectId);
    }
  };
  return (
    <div className="flex flex-wrap items-center gap-1">
      <WorkspaceModeSwitch />
      <Button size="xs" variant="outline" onClick={showRunning}>
        <T>Show All Running</T>
      </Button>
      <Button size="xs" variant="ghost-muted" onClick={clear}>
        <T>Clear Live</T>
      </Button>
    </div>
  );
}

function childSpawnSignature(threads: readonly LiveSidebarThread[]): string {
  const lines: string[] = [];
  for (const thread of threads) {
    if (thread.archivedAt !== null) continue;
    if (thread.lineage.relationshipToParent !== "subagent") continue;
    const parentId = thread.lineage.parentThreadId;
    if (parentId === null) continue;
    lines.push(`${thread.environmentId}\0${thread.projectId}\0${parentId}\0${thread.id}`);
  }
  lines.sort();
  return lines.join("\n");
}

export function LiveChildSync(props: { threads: readonly LiveSidebarThread[] }) {
  const signature = childSpawnSignature(props.threads);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps the live-thread store in step with subagent shells that appear while their parent is live
  useEffect(() => {
    if (signature.length === 0) return;
    for (const line of signature.split("\n")) {
      const [environmentId, projectId, parentId, childId] = line.split("\0");
      if (!environmentId || !projectId || !parentId || !childId) continue;
      noteChildSpawned(environmentId, projectId, parentId, childId);
    }
  }, [signature]);
  return null;
}

export function SidebarNestedChildren(props: {
  threads: readonly LiveSidebarThread[];
  onOpen: (threadRef: ReturnType<typeof scopeThreadRef>) => void;
}) {
  return (
    <>
      {props.threads.map((thread) => (
        <li key={thread.id} className="list-none ps-6">
          <div className="flex min-w-0 items-center gap-1">
            <div className="min-w-0 flex-1 truncate text-left">
              <Button
                size="xs"
                variant="ghost-muted"
                onClick={() =>
                  props.onOpen(
                    scopeThreadRef(
                      EnvironmentId.make(thread.environmentId),
                      ThreadId.make(thread.id),
                    ),
                  )
                }
              >
                {thread.title}
              </Button>
            </div>
            <ShowLiveToggle
              environmentId={thread.environmentId}
              projectId={thread.projectId}
              threadId={thread.id}
            />
          </div>
        </li>
      ))}
    </>
  );
}
