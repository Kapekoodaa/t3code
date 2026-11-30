import * as Schema from "effect/Schema";

import {
  CheckpointId,
  CommandId,
  EnvironmentId,
  GitRefName,
  MessageId,
  NonNegativeInt,
  ProjectId,
  RuntimeRequestId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import { ModelSelection } from "./modelSelection.ts";
import { ProviderInstanceId } from "./providerInstance.ts";
import { ProviderInteractionMode, RuntimeMode } from "./providerPolicy.ts";

export const MISSION_CONTROL_WS_METHODS = {
  listLiveThreads: "master.listLiveThreads",
  inspectThreadDiff: "master.inspectThreadDiff",
  spawnSubagent: "master.spawnSubagent",
  messageThread: "master.messageThread",
  controlThread: "master.controlThread",
} as const;

export const MissionControlThreadStatus = Schema.Literals([
  "running",
  "awaiting-approval",
  "idle",
  "error",
]);
export type MissionControlThreadStatus = typeof MissionControlThreadStatus.Type;

export const MissionControlControlAction = Schema.Literals([
  "interrupt",
  "approve",
  "deny",
  "revert-checkpoint",
]);
export type MissionControlControlAction = typeof MissionControlControlAction.Type;

export const MissionControlMessageRole = Schema.Literals(["user", "assistant", "system", "tool"]);
export type MissionControlMessageRole = typeof MissionControlMessageRole.Type;

export const MissionControlRecentMessage = Schema.Struct({
  messageId: MessageId,
  role: MissionControlMessageRole,
  text: Schema.String,
});
export type MissionControlRecentMessage = typeof MissionControlRecentMessage.Type;

export const MissionControlDiffSummary = Schema.Struct({
  filesChanged: NonNegativeInt,
  insertions: NonNegativeInt,
  deletions: NonNegativeInt,
  summary: Schema.String,
});
export type MissionControlDiffSummary = typeof MissionControlDiffSummary.Type;

export const MissionControlThreadSnapshot = Schema.Struct({
  threadId: ThreadId,
  parentThreadId: Schema.NullOr(ThreadId),
  agentRole: Schema.NullOr(Schema.String),
  title: Schema.String,
  providerInstanceId: ProviderInstanceId,
  model: TrimmedNonEmptyString,
  worktreeBranch: Schema.NullOr(GitRefName),
  status: MissionControlThreadStatus,
  selectedForMaster: Schema.Boolean,
  pendingApprovalCount: NonNegativeInt,
  recentMessages: Schema.Array(MissionControlRecentMessage),
  latestDiffSummary: Schema.NullOr(MissionControlDiffSummary),
});
export type MissionControlThreadSnapshot = typeof MissionControlThreadSnapshot.Type;

export const MissionControlListLiveThreadsInput = Schema.Struct({
  projectId: ProjectId,
  environmentId: Schema.optional(EnvironmentId),
  liveThreadIds: Schema.Array(ThreadId),
  selectedThreadIds: Schema.Array(ThreadId),
});
export type MissionControlListLiveThreadsInput = typeof MissionControlListLiveThreadsInput.Type;

export const MissionControlListLiveThreadsResult = Schema.Struct({
  threads: Schema.Array(MissionControlThreadSnapshot),
});
export type MissionControlListLiveThreadsResult = typeof MissionControlListLiveThreadsResult.Type;

export const MissionControlDiffFileStatus = Schema.Literals([
  "added",
  "modified",
  "deleted",
  "renamed",
]);
export type MissionControlDiffFileStatus = typeof MissionControlDiffFileStatus.Type;

export const MissionControlDiffFile = Schema.Struct({
  path: Schema.String,
  status: MissionControlDiffFileStatus,
  patch: Schema.String,
});
export type MissionControlDiffFile = typeof MissionControlDiffFile.Type;

export const MissionControlInspectThreadDiffInput = Schema.Struct({
  threadId: ThreadId,
});
export type MissionControlInspectThreadDiffInput = typeof MissionControlInspectThreadDiffInput.Type;

export const MissionControlInspectThreadDiffResult = Schema.Struct({
  threadId: ThreadId,
  worktreePath: TrimmedNonEmptyString,
  branch: Schema.NullOr(GitRefName),
  patch: Schema.String,
  files: Schema.Array(MissionControlDiffFile),
});
export type MissionControlInspectThreadDiffResult =
  typeof MissionControlInspectThreadDiffResult.Type;

export const MissionControlSpawnSubagentInput = Schema.Struct({
  parentThreadId: ThreadId,
  projectId: ProjectId,
  title: TrimmedNonEmptyString,
  agentRole: Schema.String,
  prompt: Schema.String,
  modelSelection: ModelSelection,
  runtimeMode: RuntimeMode,
  interactionMode: ProviderInteractionMode,
});
export type MissionControlSpawnSubagentInput = typeof MissionControlSpawnSubagentInput.Type;

export const MissionControlSpawnSubagentResult = Schema.Struct({
  threadId: ThreadId,
  worktreePath: Schema.NullOr(TrimmedNonEmptyString),
  branch: Schema.NullOr(GitRefName),
});
export type MissionControlSpawnSubagentResult = typeof MissionControlSpawnSubagentResult.Type;

export const MissionControlMessageThreadInput = Schema.Struct({
  threadId: ThreadId,
  text: Schema.String,
});
export type MissionControlMessageThreadInput = typeof MissionControlMessageThreadInput.Type;

export const MissionControlMessageThreadResult = Schema.Struct({
  threadId: ThreadId,
  messageId: MessageId,
  commandId: CommandId,
});
export type MissionControlMessageThreadResult = typeof MissionControlMessageThreadResult.Type;

export const MissionControlControlThreadInput = Schema.Struct({
  threadId: ThreadId,
  action: MissionControlControlAction,
  approvalRequestId: Schema.optional(RuntimeRequestId),
  checkpointId: Schema.optional(CheckpointId),
});
export type MissionControlControlThreadInput = typeof MissionControlControlThreadInput.Type;

export const MissionControlControlThreadResult = Schema.Struct({
  threadId: ThreadId,
  action: MissionControlControlAction,
  accepted: Schema.Boolean,
});
export type MissionControlControlThreadResult = typeof MissionControlControlThreadResult.Type;

export class MissionControlRpcError extends Schema.TaggedError<MissionControlRpcError>()(
  "MissionControlRpcError",
  {
    threadId: Schema.optional(ThreadId),
    message: Schema.String,
  },
) {}
