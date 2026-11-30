import type { ProviderInteractionMode, RuntimeMode } from "@t3tools/contracts";

export type LiveTileStatus = "running" | "awaiting-approval" | "idle" | "error";

const RUNNING_STATUSES = new Set(["preparing", "queued", "starting", "running"]);

export interface LiveTileThread {
  readonly archivedAt: string | null;
  readonly hasPendingApprovals: boolean;
  readonly hasPendingUserInput?: boolean;
  readonly runtime: { readonly status: string; readonly lastError: string | null } | null;
}

export function liveTileStatus(thread: LiveTileThread): LiveTileStatus {
  if (thread.hasPendingApprovals || thread.hasPendingUserInput) return "awaiting-approval";
  const status = thread.runtime?.status;
  if (status === "failed") return "error";
  if (status !== undefined && RUNNING_STATUSES.has(status)) return "running";
  if (thread.runtime?.lastError) return "error";
  return "idle";
}

export function isLiveRunningThread(thread: LiveTileThread): boolean {
  return thread.archivedAt === null && liveTileStatus(thread) === "running";
}

export interface LiveTileModel {
  readonly id: string;
  readonly title: string;
  readonly providerLabel: string;
  readonly branchLabel: string | null;
  readonly status: LiveTileStatus;
  readonly parentId: string | null;
  readonly parentTitle: string | null;
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode: ProviderInteractionMode;
}

export function groupSubagentChildren<
  T extends {
    readonly archivedAt: string | null;
    readonly environmentId: string;
    readonly id: string;
    readonly lineage: {
      readonly parentThreadId: string | null;
      readonly relationshipToParent: "fork" | "subagent" | null;
    };
  },
>(threads: readonly T[]): ReadonlyMap<string, readonly T[]> {
  const grouped = new Map<string, T[]>();
  for (const thread of threads) {
    if (thread.archivedAt !== null) continue;
    if (thread.lineage.relationshipToParent !== "subagent") continue;
    const parentId = thread.lineage.parentThreadId;
    if (parentId === null) continue;
    const key = `${thread.environmentId}\0${parentId}`;
    const siblings = grouped.get(key);
    if (siblings) siblings.push(thread);
    else grouped.set(key, [thread]);
  }
  return grouped;
}

export function subagentChildKey(environmentId: string, parentThreadId: string): string {
  return `${environmentId}\0${parentThreadId}`;
}
