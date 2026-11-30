import { useGT } from "gt-react";
import { PanelRightCloseIcon, PanelRightIcon } from "lucide-react";
import { useId, useRef, useState, useSyncExternalStore, type KeyboardEvent } from "react";

import { ComposerSurface } from "~/components/chat/ComposerSurface";
import { Button } from "~/components/ui/button";
import { Checkbox } from "~/components/ui/checkbox";
import { Label } from "~/components/ui/label";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "~/components/ui/select";
import { Textarea } from "~/components/ui/textarea";
import { useResizeDrag } from "~/hooks/useResizeDrag";
import { cn, randomUUID } from "~/lib/utils";
import {
  EMPTY_LIVE_THREAD_STATE,
  MASTER_DOCK_WIDTH_STEP,
  MAX_MASTER_DOCK_WIDTH,
  MIN_MASTER_DOCK_WIDTH,
  readLiveThreadState,
  selectForMaster,
  setMasterDockCollapsed,
  setMasterDockWidth,
  setMasterThread,
  subscribeLiveThreadState,
  type LiveThreadState,
} from "../liveThreadClient";
import {
  captureCall,
  errorText,
  formatReviewSelectedDiffsPrompt,
  formatSyncSelectedPrompt,
  overlappingDiffPaths,
  type MasterDiffSnapshot,
  type ReviewThreadSection,
  type SyncThreadSection,
} from "./masterQuickActions";

const NEW_COORDINATOR_VALUE = "__t3_new_coordinator__";

export interface MasterHarnessThread {
  readonly threadId: string;
  readonly title: string;
  readonly parentThreadId: string | null;
  readonly status: string;
  readonly worktreeBranch: string | null;
  readonly providerLabel: string;
  readonly model: string;
}

export interface MasterHarnessDockProps {
  readonly environmentId: string;
  readonly projectId: string;
  readonly liveThreadIds: readonly string[];
  readonly threads: readonly MasterHarnessThread[];
  readonly onListLiveThreads: (input: {
    readonly environmentId: string;
    readonly projectId: string;
    readonly threadIds: readonly string[];
  }) => unknown;
  readonly onInspectDiff: (threadId: string) => MasterDiffSnapshot | Promise<MasterDiffSnapshot>;
  readonly onSpawnSubagent: (input: {
    readonly environmentId: string;
    readonly projectId: string;
    readonly parentThreadId: string;
  }) => { threadId: string } | Promise<{ threadId: string }>;
  readonly onMessageThread: (threadId: string, text: string) => void | Promise<void>;
  readonly onControlThread: (
    threadId: string,
    action: string,
    ids?: readonly string[],
  ) => void | Promise<void>;
  readonly onCreateCoordinator?: (input: {
    readonly title: string;
  }) => Promise<{ threadId: string }>;
}

function useMissionControlState(environmentId: string, projectId: string): LiveThreadState {
  return useSyncExternalStore(
    (onStoreChange) => subscribeLiveThreadState(environmentId, projectId, onStoreChange),
    () => readLiveThreadState(environmentId, projectId),
    () => EMPTY_LIVE_THREAD_STATE,
  );
}

function threadById(
  threads: readonly MasterHarnessThread[],
  threadId: string,
): MasterHarnessThread | undefined {
  return threads.find((thread) => thread.threadId === threadId);
}

export function MasterHarnessDock({
  environmentId,
  projectId,
  liveThreadIds,
  threads,
  onListLiveThreads,
  onInspectDiff,
  onSpawnSubagent: _onSpawnSubagent,
  onMessageThread,
  onControlThread: _onControlThread,
  onCreateCoordinator,
}: MasterHarnessDockProps) {
  const gt = useGT();
  const panelId = useId();
  const state = useMissionControlState(environmentId, projectId);
  const pendingRef = useRef(false);
  const [composer, setComposer] = useState("");
  const [pendingAction, setPendingAction] = useState<null | "review" | "sync" | "broadcast">(null);
  const [statusText, setStatusText] = useState<string | null>(null);
  const resize = useResizeDrag<HTMLDivElement>((event) => {
    const panel = event.currentTarget.closest<HTMLElement>("[data-slot='master-harness-dock']");
    if (!panel || panel.dataset.collapsed === "true") return null;
    const startWidth = Number(panel.dataset.dockWidth);
    return {
      width: startWidth,
      edge: "left",
      bounds: { min: MIN_MASTER_DOCK_WIDTH, max: MAX_MASTER_DOCK_WIDTH },
      resize(nextWidth) {
        panel.style.width = `${nextWidth}px`;
        return nextWidth;
      },
      finish(finalWidth) {
        setMasterDockWidth(environmentId, projectId, finalWidth);
      },
    };
  });
  // Created once. A new ref callback would run the previous cleanup and end a live drag.
  const [resizeRef] = useState(() => {
    const { ref } = resize;
    return (node: HTMLDivElement | null) => ref(node);
  });

  const reasonId = `${panelId}-send-reason`;
  const collapsed = state.masterDockCollapsed;
  const live = new Set(liveThreadIds);
  const selectedLiveIds = state.selectedForMasterIds.filter((threadId) => live.has(threadId));
  const quickActionsEnabled = selectedLiveIds.length > 0 && pendingAction === null;
  const masterThread = state.masterThreadId ? threadById(threads, state.masterThreadId) : undefined;
  const masterLabel =
    masterThread?.title ??
    (state.masterThreadId === null ? gt("Choose a thread") : gt("Master harness"));
  const canMessageMaster = state.masterThreadId !== null;

  const releasePending = () => {
    pendingRef.current = false;
    setPendingAction(null);
  };

  const createCoordinator = async () => {
    if (pendingRef.current) return;
    pendingRef.current = true;
    const created = onCreateCoordinator
      ? await captureCall(() => onCreateCoordinator({ title: gt("Master harness") }))
      : {
          ok: true as const,
          value: { threadId: `coordinator-${randomUUID()}` },
        };
    pendingRef.current = false;
    if (!created.ok) {
      setStatusText(errorText(created.error));
      return;
    }
    setMasterThread(environmentId, projectId, created.value.threadId);
  };

  const onMasterValue = (value: string | null) => {
    if (value === null) return;
    if (value === NEW_COORDINATOR_VALUE) {
      void createCoordinator();
      return;
    }
    setMasterThread(environmentId, projectId, value);
  };

  const reviewSelected = async () => {
    if (pendingRef.current || selectedLiveIds.length === 0) return;
    const masterThreadId = state.masterThreadId;
    if (masterThreadId === null) {
      setStatusText(gt("Select a master harness to message it."));
      return;
    }
    pendingRef.current = true;
    setPendingAction("review");
    const sections: ReviewThreadSection[] = [];
    for (const threadId of selectedLiveIds) {
      const thread = threadById(threads, threadId);
      const outcome = await captureCall(() => onInspectDiff(threadId));
      sections.push({
        threadId,
        branch: thread?.worktreeBranch ?? null,
        files: outcome.ok ? outcome.value.files.map((file) => file.path) : null,
        error: outcome.ok ? null : errorText(outcome.error),
      });
    }
    const sent = await captureCall(() =>
      onMessageThread(masterThreadId, formatReviewSelectedDiffsPrompt(sections)),
    );
    releasePending();
    setStatusText(sent.ok ? gt("Sent") : errorText(sent.error));
  };

  const syncSelected = async () => {
    if (pendingRef.current || selectedLiveIds.length === 0) return;
    const masterThreadId = state.masterThreadId;
    if (masterThreadId === null) {
      setStatusText(gt("Select a master harness to message it."));
      return;
    }
    pendingRef.current = true;
    setPendingAction("sync");
    const listed = await captureCall(() =>
      onListLiveThreads({ environmentId, projectId, threadIds: selectedLiveIds }),
    );
    const collected: { threadId: string; paths: string[] }[] = [];
    const threadSections: SyncThreadSection[] = [];
    for (const threadId of selectedLiveIds) {
      const thread = threadById(threads, threadId);
      const diff = await captureCall(() => onInspectDiff(threadId));
      if (diff.ok) {
        collected.push({ threadId, paths: diff.value.files.map((file) => file.path) });
      }
      threadSections.push({
        threadId,
        title: thread?.title ?? threadId,
        status: thread?.status ?? "",
        branch: thread?.worktreeBranch ?? null,
        error: diff.ok ? null : errorText(diff.error),
      });
    }
    const sent = await captureCall(() =>
      onMessageThread(
        masterThreadId,
        formatSyncSelectedPrompt({
          threads: threadSections,
          overlappingPaths: overlappingDiffPaths(collected),
          listError: listed.ok ? null : errorText(listed.error),
        }),
      ),
    );
    releasePending();
    setStatusText(sent.ok ? gt("Sent") : errorText(sent.error));
  };

  const broadcastInstruction = async () => {
    if (pendingRef.current || selectedLiveIds.length === 0) return;
    if (composer.trim() === "") {
      setStatusText(gt("Enter an instruction to broadcast."));
      return;
    }
    const text = composer;
    pendingRef.current = true;
    setPendingAction("broadcast");
    let failed: string | null = null;
    for (const threadId of selectedLiveIds) {
      const sent = await captureCall(() => onMessageThread(threadId, text));
      if (!sent.ok) {
        failed = errorText(sent.error);
        break;
      }
    }
    releasePending();
    if (failed === null) {
      setComposer("");
      setStatusText(gt("Sent"));
      return;
    }
    setStatusText(failed);
  };

  const sendToMaster = () => {
    const masterThreadId = state.masterThreadId;
    if (masterThreadId === null || composer.trim() === "") return;
    const text = composer;
    void captureCall(() => onMessageThread(masterThreadId, text)).then((sent) => {
      if (sent.ok) setComposer("");
      else setStatusText(errorText(sent.error));
    });
  };

  const onResizeKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const grow = event.key === "ArrowRight" || event.key === "ArrowUp";
    const shrink = event.key === "ArrowLeft" || event.key === "ArrowDown";
    if (!grow && !shrink && event.key !== "Home" && event.key !== "End") return;
    event.preventDefault();
    const next =
      event.key === "Home"
        ? MIN_MASTER_DOCK_WIDTH
        : event.key === "End"
          ? MAX_MASTER_DOCK_WIDTH
          : state.masterDockWidth + (grow ? MASTER_DOCK_WIDTH_STEP : -MASTER_DOCK_WIDTH_STEP);
    setMasterDockWidth(environmentId, projectId, next);
  };

  return (
    <aside
      id={panelId}
      aria-label={gt("Master harness")}
      data-slot="master-harness-dock"
      data-collapsed={collapsed ? "true" : "false"}
      data-dock-width={state.masterDockWidth}
      className={cn(
        "relative flex h-full min-h-0 shrink-0 flex-col border-l border-sidebar-border bg-sidebar text-sidebar-foreground",
        collapsed && "w-11",
      )}
      style={collapsed ? undefined : { width: state.masterDockWidth }}
    >
      {collapsed ? null : (
        <div
          ref={resizeRef}
          role="separator"
          aria-orientation="vertical"
          aria-label={gt("Resize master harness")}
          aria-valuemin={MIN_MASTER_DOCK_WIDTH}
          aria-valuemax={MAX_MASTER_DOCK_WIDTH}
          aria-valuenow={state.masterDockWidth}
          tabIndex={0}
          className="absolute inset-y-0 left-0 z-10 w-2 cursor-col-resize border-l border-sidebar-border touch-none focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
          onKeyDown={onResizeKeyDown}
          onLostPointerCapture={(event) => resize.onLostPointerCapture(event)}
          onPointerCancel={(event) => resize.onPointerCancel(event)}
          onPointerDown={(event) => resize.onPointerDown(event)}
          onPointerMove={(event) => resize.onPointerMove(event)}
          onPointerUp={(event) => resize.onPointerUp(event)}
        />
      )}
      <div className="flex items-center justify-between gap-2 border-b border-sidebar-border px-2 py-2">
        {collapsed ? null : (
          <h2 className="min-w-0 truncate px-1 text-sm font-medium">{gt("Master harness")}</h2>
        )}
        <Button
          variant="ghost"
          size="icon-sm"
          aria-expanded={!collapsed}
          aria-controls={panelId}
          aria-label={collapsed ? gt("Expand master harness") : gt("Collapse master harness")}
          onClick={() => setMasterDockCollapsed(environmentId, projectId, !collapsed)}
        >
          {collapsed ? <PanelRightIcon /> : <PanelRightCloseIcon />}
        </Button>
      </div>
      {collapsed ? null : (
        <>
          <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-3 py-3">
            <div className="flex flex-col gap-1.5">
              <Label>{gt("Master")}</Label>
              <Select value={state.masterThreadId} onValueChange={onMasterValue}>
                <SelectTrigger aria-label={gt("Master harness")} size="sm">
                  <SelectValue placeholder={gt("Choose a thread")}>{masterLabel}</SelectValue>
                </SelectTrigger>
                <SelectPopup>
                  <SelectItem value={NEW_COORDINATOR_VALUE}>{gt("New coordinator")}</SelectItem>
                  {state.masterThreadId !== null && masterThread === undefined ? (
                    <SelectItem value={state.masterThreadId}>{gt("Master harness")}</SelectItem>
                  ) : null}
                  {threads.map((thread) => (
                    <SelectItem key={thread.threadId} value={thread.threadId}>
                      {thread.title}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            </div>
            <section className="flex flex-col gap-2">
              <h3 className="text-xs font-medium text-muted-foreground">{gt("Live threads")}</h3>
              {liveThreadIds.length === 0 ? (
                <p className="text-sm text-muted-foreground">{gt("No live threads.")}</p>
              ) : (
                <ul className="flex max-h-64 flex-col gap-2 overflow-y-auto">
                  {liveThreadIds.map((threadId) => {
                    const thread = threadById(threads, threadId);
                    const title = thread?.title ?? threadId;
                    const checked = state.selectedForMasterIds.includes(threadId);
                    return (
                      <li key={threadId} className="flex items-start gap-2">
                        <Checkbox
                          aria-label={gt("Select {title} for the master harness", { title })}
                          checked={checked}
                          onCheckedChange={(value) =>
                            selectForMaster(environmentId, projectId, threadId, value === true)
                          }
                        />
                        <span className="min-w-0">
                          <span className="block truncate text-sm">{title}</span>
                          <span className="block truncate text-xs text-muted-foreground">
                            {thread
                              ? `${thread.status}${thread.worktreeBranch ? ` · ${thread.worktreeBranch}` : ""} · ${thread.providerLabel} · ${thread.model}`
                              : gt("Unknown thread")}
                          </span>
                        </span>
                      </li>
                    );
                  })}
                </ul>
              )}
            </section>
          </div>
          <div className="flex flex-col gap-2 border-t border-sidebar-border p-3">
            <p role="status" data-slot="master-quick-action-status" className="min-h-4 text-xs">
              {statusText ?? ""}
            </p>
            {selectedLiveIds.length === 0 ? (
              <p className="text-xs text-muted-foreground">
                {gt("Select a live thread to enable quick actions.")}
              </p>
            ) : null}
            <div className="flex flex-col items-stretch gap-1.5">
              <Button
                variant="outline"
                size="sm"
                disabled={!quickActionsEnabled}
                onClick={() => void reviewSelected()}
              >
                {gt("Review Selected Diffs")}
              </Button>
              <Button
                variant="outline"
                size="sm"
                disabled={!quickActionsEnabled}
                onClick={() => void syncSelected()}
              >
                {gt("Sync & Coordinate Selected")}
              </Button>
              <Button
                variant="outline"
                size="sm"
                disabled={!quickActionsEnabled}
                onClick={() => void broadcastInstruction()}
              >
                {gt("Broadcast Instruction")}
              </Button>
            </div>
            <ComposerSurface.Shell>
              <ComposerSurface.Host>
                <ComposerSurface.Main>
                  <div className="px-3 pt-3">
                    <Textarea
                      aria-label={gt("Message the master harness")}
                      placeholder={gt("Message the master harness")}
                      rows={3}
                      value={composer}
                      onChange={(event) => setComposer(event.target.value)}
                    />
                  </div>
                  {canMessageMaster ? null : (
                    <p id={reasonId} className="px-3 pt-1 text-xs text-muted-foreground">
                      {gt("Select a master harness to message it.")}
                    </p>
                  )}
                  <div className="flex items-center justify-end px-2 pt-2 pb-2">
                    <Button
                      size="sm"
                      disabled={!canMessageMaster || composer.trim() === ""}
                      aria-describedby={canMessageMaster ? undefined : reasonId}
                      onClick={sendToMaster}
                    >
                      {gt("Send")}
                    </Button>
                  </div>
                </ComposerSurface.Main>
              </ComposerSurface.Host>
            </ComposerSurface.Shell>
          </div>
        </>
      )}
    </aside>
  );
}
