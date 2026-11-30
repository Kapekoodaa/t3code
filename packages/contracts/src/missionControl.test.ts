import { describe, expect, it } from "@effect/vitest";
import * as Schema from "effect/Schema";

import {
  MISSION_CONTROL_WS_METHODS,
  MissionControlControlThreadInput,
  MissionControlControlThreadResult,
  MissionControlInspectThreadDiffInput,
  MissionControlInspectThreadDiffResult,
  MissionControlListLiveThreadsInput,
  MissionControlListLiveThreadsResult,
  MissionControlMessageThreadInput,
  MissionControlMessageThreadResult,
  MissionControlSpawnSubagentInput,
  MissionControlSpawnSubagentResult,
} from "./missionControl.ts";
import {
  OrchestrationV2AppThreadLineage,
  OrchestrationV2Command,
  OrchestrationV2DomainEventJson,
} from "./orchestrationV2.ts";
import { WsRpcGroup } from "./rpc.ts";

const decodeCommand = Schema.decodeUnknownSync(OrchestrationV2Command);
const decodeLineage = Schema.decodeUnknownSync(OrchestrationV2AppThreadLineage);
const decodeThreadCreated = Schema.decodeUnknownSync(OrchestrationV2DomainEventJson);

const threadCreate = {
  type: "thread.create",
  commandId: "command-1",
  threadId: "thread-1",
  projectId: "project-1",
  title: "Thread",
  modelSelection: { instanceId: "codex", model: "gpt-5-codex" },
  runtimeMode: "full-access",
  interactionMode: "default",
  branch: null,
  worktreePath: null,
  createdBy: "user",
  creationSource: "web",
};

const createdAt = "2026-04-20T00:00:00.000Z";

const threadCreated = (lineage: { readonly agentRole?: string }) => ({
  id: "event-1",
  type: "thread.created",
  threadId: "thread-1",
  occurredAt: createdAt,
  payload: {
    createdBy: "user",
    creationSource: "web",
    id: "thread-1",
    projectId: "project-1",
    title: "Thread",
    providerInstanceId: "codex",
    modelSelection: { instanceId: "codex", model: "gpt-5-codex" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: {
      parentThreadId: null,
      relationshipToParent: null,
      rootThreadId: "thread-1",
      ...lineage,
    },
    forkedFrom: null,
    createdAt,
    updatedAt: createdAt,
    archivedAt: null,
    deletedAt: null,
  },
});

const roundTrip = (schema: Schema.Top, input: unknown): void => {
  const codec = schema as Schema.Codec<unknown, unknown>;
  const decode = Schema.decodeUnknownSync(codec);
  const decoded = decode(input);
  const encoded = Schema.encodeSync(codec)(decoded);
  expect(decode(encoded)).toEqual(decoded);
};

describe("mission control contracts", () => {
  it("decodes thread.create without parentThreadId and agentRole", () => {
    const command = decodeCommand(threadCreate);
    expect(command.type).toBe("thread.create");
    if (command.type !== "thread.create") return;
    expect(command.parentThreadId).toBeUndefined();
    expect(command.agentRole).toBeUndefined();
  });

  it("decodes thread.create with parentThreadId and agentRole", () => {
    const command = decodeCommand({
      ...threadCreate,
      parentThreadId: "thread-parent",
      agentRole: "researcher",
    });
    expect(command).toMatchObject({
      type: "thread.create",
      parentThreadId: "thread-parent",
      agentRole: "researcher",
    });
  });

  it("decodes thread lineage without agentRole and with agentRole", () => {
    const withoutRole = {
      parentThreadId: null,
      relationshipToParent: null,
      rootThreadId: "thread-1",
    };
    expect(decodeLineage(withoutRole).agentRole).toBeUndefined();
    expect(decodeLineage({ ...withoutRole, agentRole: "researcher" }).agentRole).toBe("researcher");

    const createdWithoutRole = decodeThreadCreated(threadCreated({}));
    expect(createdWithoutRole.type).toBe("thread.created");
    if (createdWithoutRole.type !== "thread.created") return;
    expect(createdWithoutRole.payload.lineage.agentRole).toBeUndefined();

    const createdWithRole = decodeThreadCreated(threadCreated({ agentRole: "researcher" }));
    expect(createdWithRole.type).toBe("thread.created");
    if (createdWithRole.type !== "thread.created") return;
    expect(createdWithRole.payload.lineage.agentRole).toBe("researcher");
  });

  it("round-trips each master method input and output", () => {
    const snapshot = {
      threadId: "thread-child",
      parentThreadId: "thread-parent",
      agentRole: "researcher",
      title: "Research",
      providerInstanceId: "codex",
      model: "gpt-5-codex",
      worktreeBranch: "mission/research",
      status: "running",
      selectedForMaster: true,
      pendingApprovalCount: 1,
      recentMessages: [{ messageId: "message-1", role: "assistant", text: "Looking" }],
      latestDiffSummary: {
        filesChanged: 2,
        insertions: 10,
        deletions: 1,
        summary: "two files",
      },
    };

    roundTrip(MissionControlListLiveThreadsInput, {
      projectId: "project-1",
      environmentId: "environment-1",
      liveThreadIds: ["thread-child"],
      selectedThreadIds: ["thread-child"],
    });
    roundTrip(MissionControlListLiveThreadsResult, { threads: [snapshot] });

    roundTrip(MissionControlInspectThreadDiffInput, { threadId: "thread-child" });
    roundTrip(MissionControlInspectThreadDiffResult, {
      threadId: "thread-child",
      worktreePath: "/work/research",
      branch: "mission/research",
      patch: "diff --git a/a.ts b/a.ts",
      files: [{ path: "a.ts", status: "modified", patch: "@@ -1 +1 @@" }],
    });

    roundTrip(MissionControlSpawnSubagentInput, {
      parentThreadId: "thread-parent",
      projectId: "project-1",
      title: "Research",
      agentRole: "researcher",
      prompt: "Find the source",
      modelSelection: { instanceId: "codex", model: "gpt-5-codex" },
      runtimeMode: "full-access",
      interactionMode: "default",
    });
    roundTrip(MissionControlSpawnSubagentResult, {
      threadId: "thread-child",
      worktreePath: null,
      branch: null,
    });

    roundTrip(MissionControlMessageThreadInput, { threadId: "thread-child", text: "Continue" });
    roundTrip(MissionControlMessageThreadResult, {
      threadId: "thread-child",
      messageId: "message-2",
      commandId: "command-2",
    });

    roundTrip(MissionControlControlThreadInput, {
      threadId: "thread-child",
      action: "revert-checkpoint",
      approvalRequestId: "approval-1",
      checkpointId: "checkpoint-1",
    });
    roundTrip(MissionControlControlThreadResult, {
      threadId: "thread-child",
      action: "approve",
      accepted: true,
    });
  });

  it("registers every master method on the websocket RPC group", () => {
    for (const method of Object.values(MISSION_CONTROL_WS_METHODS)) {
      expect(WsRpcGroup.requests.has(method)).toBe(true);
    }
  });
});
