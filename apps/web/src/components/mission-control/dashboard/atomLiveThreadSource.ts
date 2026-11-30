import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { ThreadCheckpointSummary } from "@t3tools/client-runtime/state/thread-checkpoints";
import type { PendingThreadRequests } from "@t3tools/client-runtime/state/thread-requests";
import { EnvironmentId, ThreadId, type OrchestrationV2ProjectedTurnItem } from "@t3tools/contracts";

import { appAtomRegistry } from "../../../rpc/atomRegistry";
import { environmentThreadDetails } from "../../../state/threads";
import {
  EMPTY_LIVE_THREAD_STREAM,
  type LiveThreadStreamSnapshot,
  type LiveThreadStreamSource,
} from "../liveThreadClient";

function toolRows(
  items: readonly OrchestrationV2ProjectedTurnItem[],
): LiveThreadStreamSnapshot["tools"] {
  const tools: LiveThreadStreamSnapshot["tools"][number][] = [];
  for (const projected of items) {
    const item = projected.item;
    if (item.type === "command_execution") {
      tools.push({ id: item.id, label: item.input, detail: item.output ?? "" });
    } else if (item.type === "file_change") {
      tools.push({
        id: item.id,
        label: item.fileName,
        detail: item.diffStr ?? item.newStr ?? "",
      });
    } else if (item.type === "file_search") {
      tools.push({ id: item.id, label: item.pattern ?? "file_search", detail: "" });
    } else if (item.type === "web_search") {
      tools.push({
        id: item.id,
        label: (item.patterns ?? []).join(", ") || "web_search",
        detail: "",
      });
    }
  }
  return tools;
}

function diffRows(
  summaries: readonly ThreadCheckpointSummary[],
): LiveThreadStreamSnapshot["diffs"] {
  return summaries.flatMap((summary) => {
    if (summary.files.length === 0 && summary.repositories === undefined) return [];
    const repositoryFiles = (summary.repositories ?? []).flatMap((repository) =>
      repository.files.map((file) => ({
        path: `${repository.name}/${file.path}`,
        additions: file.additions,
        deletions: file.deletions,
      })),
    );
    return [
      {
        id: summary.checkpointId ?? `${summary.runId}:${summary.checkpointTurnCount}`,
        label: summary.completedAt,
        files: [
          ...summary.files.map((file) => ({
            path: file.path,
            additions: file.additions,
            deletions: file.deletions,
          })),
          ...repositoryFiles,
        ],
      },
    ];
  });
}

function approvalRows(
  pending: PendingThreadRequests | null,
): LiveThreadStreamSnapshot["approvals"] {
  if (pending === null) return [];
  return pending.approvals.map((approval) => ({
    requestId: approval.requestId,
    requestKind: approval.requestKind,
    detail: approval.detail || approval.reason || approval.requestKind,
  }));
}

function readAtomLiveThreadSnapshot(
  environmentId: string,
  threadId: string,
): LiveThreadStreamSnapshot {
  const ref = scopeThreadRef(EnvironmentId.make(environmentId), ThreadId.make(threadId));
  const structure = appAtomRegistry.get(environmentThreadDetails.quietThreadAtom(ref));
  const items = appAtomRegistry.get(environmentThreadDetails.timelineVisibleTurnItemsAtom(ref));
  const pending = appAtomRegistry.get(environmentThreadDetails.pendingRequestsAtom(ref));
  const checkpoints = appAtomRegistry.get(environmentThreadDetails.checkpointSummariesAtom(ref));
  if (structure === null && items.length === 0 && pending === null && checkpoints.length === 0) {
    return EMPTY_LIVE_THREAD_STREAM;
  }
  return {
    messages: (structure?.projection.messages ?? []).map((message) => ({
      id: message.id,
      role: message.role,
      text: message.text,
    })),
    tools: toolRows(items),
    approvals: approvalRows(pending),
    diffs: diffRows(checkpoints),
  };
}

export function createAtomLiveThreadStreamSource(environmentId: string): LiveThreadStreamSource {
  return {
    subscribe(threadId, listener) {
      const ref = scopeThreadRef(EnvironmentId.make(environmentId), ThreadId.make(threadId));
      const emit = () => listener(readAtomLiveThreadSnapshot(environmentId, threadId));
      const stopStructure = appAtomRegistry.subscribe(
        environmentThreadDetails.quietThreadAtom(ref),
        emit,
      );
      const stopItems = appAtomRegistry.subscribe(
        environmentThreadDetails.timelineVisibleTurnItemsAtom(ref),
        emit,
      );
      const stopPending = appAtomRegistry.subscribe(
        environmentThreadDetails.pendingRequestsAtom(ref),
        emit,
      );
      const stopCheckpoints = appAtomRegistry.subscribe(
        environmentThreadDetails.checkpointSummariesAtom(ref),
        emit,
      );
      emit();
      return () => {
        stopStructure();
        stopItems();
        stopPending();
        stopCheckpoints();
      };
    },
  };
}
