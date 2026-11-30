import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { useState, useSyncExternalStore } from "react";

import { useResizeDrag } from "~/hooks/useResizeDrag";
import { Button } from "~/components/ui/button";

import {
  EMPTY_LIVE_THREAD_STATE,
  readLiveThreadState,
  subscribeLiveThreadState,
} from "../liveThreadClient";
import { MasterHarnessDock, type MasterQuickAction } from "../master/MasterHarnessDock";
import { LiveDashboardGrid } from "./LiveDashboardGrid";
import { liveTileStatus, type LiveTileModel } from "./liveTileModel";

function branchLabel(branch: string | null, worktreePath: string | null): string | null {
  if (branch !== null && branch.length > 0) return branch;
  if (worktreePath === null || worktreePath.length === 0) return null;
  const last = worktreePath.split(/[\\/]/u).at(-1);
  return last && last.length > 0 ? last : null;
}

function toLiveTile(shell: EnvironmentThreadShell, parentTitle: string | null): LiveTileModel {
  const parentId =
    shell.lineage.relationshipToParent === "subagent" ? shell.lineage.parentThreadId : null;
  return {
    id: shell.id,
    title: shell.title,
    providerLabel: `${shell.providerInstanceId} ${shell.modelSelection.model}`,
    branchLabel: branchLabel(shell.branch, shell.worktreePath),
    status: liveTileStatus(shell),
    parentId,
    parentTitle: parentId === null ? null : parentTitle,
    runtimeMode: shell.runtimeMode,
    interactionMode: shell.interactionMode,
  };
}

export function LiveDashboardView(props: {
  environmentId: EnvironmentId;
  projectId: ProjectId;
  threads: readonly EnvironmentThreadShell[];
}) {
  const gt = useGT();
  const state = useSyncExternalStore(
    (listener) => subscribeLiveThreadState(props.environmentId, props.projectId, listener),
    () => readLiveThreadState(props.environmentId, props.projectId),
    () => EMPTY_LIVE_THREAD_STATE,
  );
  const [dockWidth, setDockWidth] = useState(320);
  const [dockOpen, setDockOpen] = useState(true);
  const [quickAction, setQuickAction] = useState<MasterQuickAction | null>(null);
  const resize = useResizeDrag<HTMLDivElement>(() => ({
    width: dockWidth,
    edge: "left",
    bounds: { min: 240, max: 640 },
    resize: (width) => {
      setDockWidth(width);
      return width;
    },
    finish: () => undefined,
  }));
  const titles = new Map(props.threads.map((thread) => [thread.id, thread.title]));
  const shells = new Map(
    props.threads
      .filter(
        (thread) =>
          thread.environmentId === props.environmentId && thread.projectId === props.projectId,
      )
      .map((thread) => [thread.id as string, thread]),
  );
  const tiles = state.liveThreadIds.map((id) => {
    const shell = shells.get(id);
    if (!shell) {
      return {
        id,
        title: id,
        providerLabel: id,
        branchLabel: null,
        status: "idle" as const,
        parentId: null,
        parentTitle: null,
        runtimeMode: "full-access" as const,
        interactionMode: "default" as const,
      };
    }
    const parentId =
      shell.lineage.relationshipToParent === "subagent" ? shell.lineage.parentThreadId : null;
    return toLiveTile(shell, parentId === null ? null : (titles.get(parentId) ?? null));
  });
  return (
    <div className="flex h-full min-h-0">
      <div className="min-h-0 min-w-0 flex-1 overflow-y-auto p-3">
        {state.liveThreadIds.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            <T>No live threads. Turn on Show live for a thread, or show all running.</T>
          </p>
        ) : null}
        <LiveDashboardGrid
          environmentId={props.environmentId}
          projectId={props.projectId}
          tiles={tiles}
        />
      </div>
      <div
        className="flex h-full shrink-0 border-s border-border"
        style={dockOpen ? { width: dockWidth } : undefined}
      >
        {dockOpen ? (
          <div
            role="separator"
            aria-orientation="vertical"
            aria-label={gt("Resize master harness")}
            className="w-1 shrink-0 cursor-col-resize"
            {...resize}
          />
        ) : null}
        {dockOpen ? (
          <div className="min-w-0 flex-1">
            <div className="flex justify-end">
              <Button
                size="xs"
                variant="ghost-muted"
                aria-expanded={dockOpen}
                aria-label={gt("Collapse master harness")}
                onClick={() => setDockOpen(false)}
              >
                <T>Collapse</T>
              </Button>
            </div>
            <MasterHarnessDock
              environmentId={props.environmentId}
              projectId={props.projectId}
              liveThreadIds={state.liveThreadIds}
              onQuickAction={setQuickAction}
            />
            {quickAction !== null ? (
              <p className="sr-only" role="status">
                {quickAction}
              </p>
            ) : null}
          </div>
        ) : (
          <Button
            size="xs"
            variant="ghost-muted"
            aria-expanded={false}
            aria-label={gt("Expand master harness")}
            onClick={() => setDockOpen(true)}
          >
            <T>Master harness</T>
          </Button>
        )}
      </div>
    </div>
  );
}
