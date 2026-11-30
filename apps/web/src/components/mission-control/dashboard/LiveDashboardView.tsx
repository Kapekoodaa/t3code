import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import {
  CheckpointId,
  EnvironmentId,
  RuntimeRequestId,
  ThreadId,
  type MissionControlControlAction,
  type ProjectId,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { T, useGT } from "gt-react";
import { useSyncExternalStore } from "react";

import { newThreadId } from "~/lib/utils";
import {
  controlThread,
  inspectThreadDiff,
  listLiveThreads,
  messageThread,
  spawnSubagent,
} from "~/state/missionControl";
import { threadEnvironment } from "~/state/threads";
import { useAtomCommand } from "~/state/use-atom-command";

import {
  EMPTY_LIVE_THREAD_STATE,
  readLiveThreadState,
  subscribeLiveThreadState,
} from "../liveThreadClient";
import { MasterHarnessDock, type MasterHarnessThread } from "../master/MasterHarnessDock";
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

function rpcValue<A>(result: AsyncResult.AsyncResult<A, unknown>): A {
  if (result._tag === "Success") return result.value;
  const cause = result._tag === "Failure" ? result.cause : undefined;
  throw cause instanceof Error ? cause : new Error("Master harness request failed");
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
  const list = useAtomCommand(listLiveThreads, { reportFailure: false });
  const inspect = useAtomCommand(inspectThreadDiff, { reportFailure: false });
  const spawn = useAtomCommand(spawnSubagent, { reportFailure: false });
  const message = useAtomCommand(messageThread, { reportFailure: false });
  const control = useAtomCommand(controlThread, { reportFailure: false });
  const createThread = useAtomCommand(threadEnvironment.create, { reportFailure: false });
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
  const harnessThreads: MasterHarnessThread[] = [...shells.values()].map((shell) => ({
    threadId: shell.id,
    title: shell.title,
    parentThreadId:
      shell.lineage.relationshipToParent === "subagent" ? shell.lineage.parentThreadId : null,
    status: liveTileStatus(shell),
    worktreeBranch: shell.branch,
    providerLabel: shell.providerInstanceId,
    model: shell.modelSelection.model,
  }));
  const environmentId = props.environmentId;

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
      <MasterHarnessDock
        environmentId={environmentId}
        projectId={props.projectId}
        liveThreadIds={state.liveThreadIds}
        threads={harnessThreads}
        onListLiveThreads={(input) => {
          const selected = readLiveThreadState(
            props.environmentId,
            props.projectId,
          ).selectedForMasterIds;
          return list({
            environmentId,
            input: {
              projectId: props.projectId,
              environmentId,
              liveThreadIds: input.threadIds.map((id) => ThreadId.make(id)),
              selectedThreadIds: selected.map((id) => ThreadId.make(id)),
            },
          }).then(rpcValue);
        }}
        onInspectDiff={(threadId) =>
          inspect({
            environmentId,
            input: { threadId: ThreadId.make(threadId) },
          }).then((result) => {
            const diff = rpcValue(result);
            return { patch: diff.patch, files: diff.files };
          })
        }
        onSpawnSubagent={(input) => {
          const parent = shells.get(input.parentThreadId);
          if (parent === undefined) {
            return Promise.reject(new Error(gt("Parent thread is not on this board.")));
          }
          return spawn({
            environmentId,
            input: {
              parentThreadId: ThreadId.make(input.parentThreadId),
              projectId: props.projectId,
              title: gt("Subagent"),
              agentRole: "subagent",
              prompt: gt("Continue the parent thread's work."),
              modelSelection: parent.modelSelection,
              runtimeMode: parent.runtimeMode,
              interactionMode: parent.interactionMode,
            },
          }).then((result) => ({ threadId: rpcValue(result).threadId }));
        }}
        onMessageThread={(threadId, text) =>
          message({
            environmentId,
            input: { threadId: ThreadId.make(threadId), text },
          }).then((result) => {
            rpcValue(result);
          })
        }
        onControlThread={(threadId, action, ids) => {
          const requestId = ids?.[0];
          const controlAction = action as MissionControlControlAction;
          return control({
            environmentId,
            input: {
              threadId: ThreadId.make(threadId),
              action: controlAction,
              ...(controlAction === "approve" || controlAction === "deny"
                ? {
                    approvalRequestId: RuntimeRequestId.make(requestId ?? threadId),
                  }
                : {}),
              ...(controlAction === "revert-checkpoint"
                ? { checkpointId: CheckpointId.make(requestId ?? threadId) }
                : {}),
            },
          }).then((result) => {
            rpcValue(result);
          });
        }}
        onCreateCoordinator={({ title }) => {
          const sample = shells.values().next().value;
          if (sample === undefined) {
            return Promise.reject(new Error(gt("Open a thread before creating a coordinator.")));
          }
          const threadId = newThreadId();
          return createThread({
            environmentId,
            input: {
              threadId,
              projectId: props.projectId,
              title,
              modelSelection: sample.modelSelection,
              runtimeMode: sample.runtimeMode,
              interactionMode: sample.interactionMode,
              branch: null,
              worktreePath: null,
            },
          }).then((result) => {
            rpcValue(result);
            return { threadId };
          });
        }}
      />
    </div>
  );
}
