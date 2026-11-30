import {
  MissionControlControlThreadInput,
  MissionControlControlThreadResult,
  MissionControlInspectThreadDiffInput,
  MissionControlInspectThreadDiffResult,
  MissionControlListLiveThreadsInput,
  MissionControlListLiveThreadsResult,
  MissionControlMessageThreadInput,
  MissionControlMessageThreadResult,
  MissionControlRpcError,
  MissionControlSpawnSubagentInput,
  MissionControlSpawnSubagentResult,
  OrchestratorMcpFailure,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { Tool, Toolkit } from "effect/ai";

import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as MissionControlService from "../../../missionControl/MissionControlService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const readDependencies = [
  McpInvocationContext.McpInvocationContext,
  MissionControlService.MissionControlService,
];

const writeDependencies = [
  McpInvocationContext.McpInvocationContext,
  ThreadManagementService.ThreadManagementService,
  MissionControlService.MissionControlService,
];

const MissionControlWriteFailure = Schema.Union([MissionControlRpcError, OrchestratorMcpFailure]);

const ListLiveThreadsTool = Tool.make("master_list_live_threads", {
  description:
    "List live threads for mission control, with status, recent text, and the latest diff summary.",
  parameters: MissionControlListLiveThreadsInput,
  success: MissionControlListLiveThreadsResult,
  failure: MissionControlRpcError,
  failureMode: "return",
  dependencies: readDependencies,
})
  .annotate(Tool.Title, "List live mission-control threads")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);

const InspectThreadDiffTool = Tool.make("master_inspect_thread_diff", {
  description: "Return the thread worktree's uncommitted git diff and per-file patches.",
  parameters: MissionControlInspectThreadDiffInput,
  success: MissionControlInspectThreadDiffResult,
  failure: MissionControlRpcError,
  failureMode: "return",
  dependencies: readDependencies,
})
  .annotate(Tool.Title, "Inspect a thread worktree diff")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);

const SpawnSubagentTool = Tool.make("master_spawn_subagent", {
  description: "Create a subagent thread in an isolated worktree and send its first prompt.",
  parameters: MissionControlSpawnSubagentInput,
  success: MissionControlSpawnSubagentResult,
  failure: MissionControlWriteFailure,
  failureMode: "return",
  dependencies: writeDependencies,
})
  .annotate(Tool.Title, "Spawn a mission-control subagent")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true);

const MessageThreadTool = Tool.make("master_message_thread", {
  description: "Send a user message into a thread.",
  parameters: MissionControlMessageThreadInput,
  success: MissionControlMessageThreadResult,
  failure: MissionControlWriteFailure,
  failureMode: "return",
  dependencies: writeDependencies,
})
  .annotate(Tool.Title, "Message a mission-control thread")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true);

const ControlThreadTool = Tool.make("master_control_thread", {
  description: "Interrupt a thread, approve or deny a request, or roll back a checkpoint.",
  parameters: MissionControlControlThreadInput,
  success: MissionControlControlThreadResult,
  failure: MissionControlWriteFailure,
  failureMode: "return",
  dependencies: writeDependencies,
})
  .annotate(Tool.Title, "Control a mission-control thread")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true);

export const MissionControlToolkit = Toolkit.make(
  ListLiveThreadsTool,
  InspectThreadDiffTool,
  SpawnSubagentTool,
  MessageThreadTool,
  ControlThreadTool,
);
