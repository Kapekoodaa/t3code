import {
  CheckpointId,
  CommandId,
  MessageId,
  MissionControlRpcError,
  RuntimeRequestId,
  ThreadId,
  type MissionControlControlThreadInput,
  type MissionControlControlThreadResult,
  type MissionControlDiffFile,
  type MissionControlDiffFileStatus,
  type MissionControlDiffSummary,
  type MissionControlInspectThreadDiffInput,
  type MissionControlInspectThreadDiffResult,
  type MissionControlListLiveThreadsInput,
  type MissionControlListLiveThreadsResult,
  type MissionControlMessageThreadInput,
  type MissionControlMessageThreadResult,
  type MissionControlSpawnSubagentInput,
  type MissionControlSpawnSubagentResult,
  type MissionControlThreadSnapshot,
  type OrchestrationGetFullThreadDiffResult,
  type OrchestrationV2Actor,
  type OrchestrationV2CreationSource,
  type OrchestrationV2Run,
  type OrchestrationV2RunStatus,
  type OrchestrationV2ServerCommand,
  type OrchestrationV2ThreadLaunchWorkspaceStrategy,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SecureRandom from "effect/crypto/SecureRandom";

import * as CheckpointDiffQuery from "../checkpointing/CheckpointDiffQuery.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import type { ProjectionRecordField } from "../orchestration-v2/ProjectionStore.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";

export interface MissionControlActor {
  readonly createdBy: OrchestrationV2Actor;
  readonly creationSource: OrchestrationV2CreationSource;
}

const webUser: MissionControlActor = { createdBy: "user", creationSource: "web" };

const TURN_IN_PROGRESS = new Set<OrchestrationV2RunStatus>([
  "preparing",
  "starting",
  "running",
  "waiting",
]);

const APPROVAL_KINDS = new Set([
  "command",
  "file-read",
  "file-change",
  "mcp-elicitation",
  "permission",
]);

const rpcError = (message: string, threadId?: ThreadId) =>
  new MissionControlRpcError({
    message,
    ...(threadId === undefined ? {} : { threadId }),
  });

const latestRun = (runs: ReadonlyArray<OrchestrationV2Run>) => {
  let latest: OrchestrationV2Run | undefined;
  for (const run of runs) {
    if (latest === undefined || run.ordinal > latest.ordinal) latest = run;
  }
  return latest;
};

const countDiff = (diff: string) => {
  let filesChanged = 0;
  let insertions = 0;
  let deletions = 0;
  for (const line of diff.split("\n")) {
    if (line.startsWith("diff --git ")) filesChanged += 1;
    else if (line.startsWith("+") && !line.startsWith("+++")) insertions += 1;
    else if (line.startsWith("-") && !line.startsWith("---")) deletions += 1;
  }
  return { filesChanged, insertions, deletions };
};

const summarizeFullDiff = (
  result: OrchestrationGetFullThreadDiffResult,
): MissionControlDiffSummary => {
  const parts = [result.diff, ...(result.repositories ?? []).map((repository) => repository.diff)];
  let filesChanged = 0;
  let insertions = 0;
  let deletions = 0;
  for (const part of parts) {
    const counted = countDiff(part);
    filesChanged += counted.filesChanged;
    insertions += counted.insertions;
    deletions += counted.deletions;
  }
  return {
    filesChanged,
    insertions,
    deletions,
    summary: `${filesChanged} files changed, ${insertions} insertions, ${deletions} deletions`,
  };
};

const unquoteGitPath = (value: string) => {
  const trimmed = value.trim();
  if (!trimmed.startsWith('"') || !trimmed.endsWith('"') || trimmed.length < 2) return trimmed;
  return trimmed.slice(1, -1).replace(/\\([\\"nrt])/g, (_match, escaped: string) => {
    if (escaped === "n") return "\n";
    if (escaped === "t") return "\t";
    if (escaped === "r") return "\r";
    return escaped;
  });
};

const diffFileStatus = (code: string): MissionControlDiffFileStatus => {
  if (code.startsWith("A")) return "added";
  if (code.startsWith("D")) return "deleted";
  if (code.startsWith("R")) return "renamed";
  return "modified";
};

const parseNameStatus = (
  stdout: string,
): ReadonlyArray<{ path: string; status: MissionControlDiffFileStatus }> => {
  const files: Array<{ path: string; status: MissionControlDiffFileStatus }> = [];
  for (const line of stdout.split(/\r?\n/)) {
    if (line.length === 0) continue;
    const tab = line.indexOf("\t");
    if (tab < 0) continue;
    const code = line.slice(0, tab);
    const rest = line.slice(tab + 1);
    const path = unquoteGitPath(rest.split("\t").at(-1) ?? rest);
    files.push({ path, status: diffFileStatus(code) });
  }
  return files;
};

const patchByPath = (patch: string): ReadonlyMap<string, string> => {
  const sections = patch.length === 0 ? [] : patch.split(/\n(?=diff --git )/);
  const byPath = new Map<string, string>();
  for (const section of sections) {
    if (!section.startsWith("diff --git ")) continue;
    const header = section.split("\n", 1)[0] ?? "";
    const marker = " b/";
    const at = header.lastIndexOf(marker);
    if (at < 0) continue;
    byPath.set(unquoteGitPath(header.slice(at + marker.length)), section);
  }
  return byPath;
};

export class MissionControlService extends Context.Service<
  MissionControlService,
  {
    readonly listLiveThreads: (
      input: MissionControlListLiveThreadsInput,
    ) => Effect.Effect<MissionControlListLiveThreadsResult, MissionControlRpcError>;
    readonly inspectThreadDiff: (
      input: MissionControlInspectThreadDiffInput,
    ) => Effect.Effect<MissionControlInspectThreadDiffResult, MissionControlRpcError>;
    readonly spawnSubagent: (
      input: MissionControlSpawnSubagentInput,
      actor?: MissionControlActor,
    ) => Effect.Effect<MissionControlSpawnSubagentResult, MissionControlRpcError>;
    readonly messageThread: (
      input: MissionControlMessageThreadInput,
      actor?: MissionControlActor,
    ) => Effect.Effect<MissionControlMessageThreadResult, MissionControlRpcError>;
    readonly controlThread: (
      input: MissionControlControlThreadInput,
    ) => Effect.Effect<MissionControlControlThreadResult, MissionControlRpcError>;
  }
>()("t3/missionControl/MissionControlService") {}

const make = Effect.gen(function* () {
  const threads = yield* ThreadManagement.ThreadManagementService;
  const launches = yield* ThreadLaunchService.ThreadLaunchService;
  const projects = yield* ProjectService.ProjectService;
  const git = yield* GitVcsDriver.GitVcsDriver;
  const diffs = yield* CheckpointDiffQuery.CheckpointDiffQuery;
  const random = yield* SecureRandom.SecureRandom;

  const mint = <Id>(brand: (value: string) => Id) =>
    random.uuidV4().pipe(
      Effect.orDie,
      Effect.map((id) => brand(id)),
    );

  const load = <K extends ProjectionRecordField>(threadId: ThreadId, fields: ReadonlyArray<K>) =>
    threads
      .getThreadRecords(threadId, fields)
      .pipe(Effect.mapError((cause) => rpcError(cause.message, threadId)));

  const commit = (command: OrchestrationV2ServerCommand) =>
    threads
      .dispatch(command)
      .pipe(
        Effect.mapError((cause) =>
          rpcError(cause.message, "threadId" in command ? command.threadId : undefined),
        ),
      );

  const readGit = (cwd: string, args: ReadonlyArray<string>) =>
    git
      .execute({
        operation: "missionControl.worktreeBase",
        cwd,
        args,
        allowNonZeroExit: true,
        timeoutMs: 5_000,
      })
      .pipe(Effect.orElseSucceed(() => null));

  const isolatedWorktreeStrategy = Effect.fn("MissionControl.isolatedWorktreeStrategy")(function* (
    workspaceRoot: string,
  ) {
    const head = yield* readGit(workspaceRoot, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
    const branch = head?.exitCode === 0 ? head.stdout.trim() : "";
    if (branch.length > 0) {
      return {
        type: "worktree",
        baseRef: branch,
      } as const satisfies OrchestrationV2ThreadLaunchWorkspaceStrategy;
    }
    const commit = yield* readGit(workspaceRoot, ["rev-parse", "--verify", "--quiet", "HEAD"]);
    const sha = commit?.exitCode === 0 ? commit.stdout.trim() : "";
    return {
      type: "worktree",
      baseRef: sha.length > 0 ? sha : "HEAD",
    } as const satisfies OrchestrationV2ThreadLaunchWorkspaceStrategy;
  });

  const listLiveThreads = Effect.fn("MissionControl.listLiveThreads")(function* (
    input: MissionControlListLiveThreadsInput,
  ) {
    // environmentId names a linked environment at the RPC edge. This lists the local project.
    const listed = yield* threads
      .listProjectThreads({ projectId: input.projectId, includeSubagents: true })
      .pipe(Effect.mapError((cause) => rpcError(cause.message)));
    const byId = new Map(listed.map((thread) => [thread.id, thread]));
    const live = new Set(input.liveThreadIds.filter((id) => byId.has(id)));
    const wanted = new Set<ThreadId>(live);
    for (const id of live) {
      const parent = byId.get(id)?.lineage.parentThreadId;
      if (parent != null && byId.has(parent)) wanted.add(parent);
    }
    for (const thread of listed) {
      const parent = thread.lineage.parentThreadId;
      if (parent !== null && live.has(parent)) wanted.add(thread.id);
    }
    const ordered: Array<ThreadId> = [];
    const seen = new Set<ThreadId>();
    const push = (id: ThreadId) => {
      if (!wanted.has(id) || seen.has(id)) return;
      seen.add(id);
      ordered.push(id);
    };
    for (const id of input.liveThreadIds) push(id);
    for (const thread of listed) push(thread.id);
    const selected = new Set(input.selectedThreadIds);

    const snapshots = yield* Effect.forEach(
      ordered,
      Effect.fnUntraced(function* (threadId: ThreadId) {
        const records = yield* load(threadId, ["runs", "messages", "runtimeRequests"]);
        const thread = records.thread;
        const pending = records.runtimeRequests.filter((request) => request.status === "pending");
        const latest = latestRun(records.runs);
        const turnInProgress = records.runs.some((run) => TURN_IN_PROGRESS.has(run.status));
        const status =
          pending.length > 0
            ? "awaiting-approval"
            : turnInProgress
              ? "running"
              : latest?.status === "failed"
                ? "error"
                : "idle";
        const toTurnCount = records.runs.reduce((max, run) => Math.max(max, run.ordinal), 0);
        const latestDiffSummary =
          thread.worktreePath === null
            ? null
            : yield* diffs.getFullThreadDiff({ threadId, toTurnCount }).pipe(
                Effect.map(summarizeFullDiff),
                Effect.orElseSucceed(() => null),
              );
        const recentMessages = records.messages
          .toSorted(
            (left, right) =>
              DateTime.toEpochMillis(left.createdAt) - DateTime.toEpochMillis(right.createdAt) ||
              left.id.localeCompare(right.id),
          )
          .slice(-8)
          .map((message) => ({
            messageId: message.id,
            role: message.role,
            text: message.text,
          }));
        const snapshot: MissionControlThreadSnapshot = {
          threadId,
          parentThreadId: thread.lineage.parentThreadId,
          agentRole: thread.lineage.agentRole ?? null,
          title: thread.title,
          providerInstanceId: thread.providerInstanceId,
          model: thread.modelSelection.model,
          worktreeBranch: thread.branch,
          status,
          selectedForMaster: selected.has(threadId),
          pendingApprovalCount: pending.filter((request) => APPROVAL_KINDS.has(request.kind))
            .length,
          recentMessages,
          latestDiffSummary,
        };
        return snapshot;
      }),
      { concurrency: 4 },
    );
    return { threads: snapshots };
  });

  const inspectThreadDiff = Effect.fn("MissionControl.inspectThreadDiff")(function* (
    input: MissionControlInspectThreadDiffInput,
  ) {
    const shell = yield* threads
      .getThreadShell(input.threadId)
      .pipe(Effect.mapError((cause) => rpcError(cause.message, input.threadId)));
    if (shell === null || shell.deletedAt !== null) {
      return yield* rpcError(`Thread ${input.threadId} was not found.`, input.threadId);
    }
    const worktreePath = shell.worktreePath;
    if (worktreePath === null) {
      return yield* rpcError(`Thread ${input.threadId} has no worktree.`, input.threadId);
    }
    const gitText = (args: ReadonlyArray<string>) =>
      git
        .execute({
          operation: "missionControl.inspectThreadDiff",
          cwd: worktreePath,
          args,
          allowNonZeroExit: true,
          timeoutMs: 30_000,
          maxOutputBytes: 10_000_000,
        })
        .pipe(
          Effect.mapError((cause) => rpcError(cause.message, input.threadId)),
          Effect.flatMap((result) => {
            if (result.stdoutTruncated) {
              return rpcError("Git diff output was truncated.", input.threadId);
            }
            if (result.exitCode !== 0) {
              const detail = result.stderr.trim();
              return rpcError(detail.length > 0 ? detail : "git diff failed.", input.threadId);
            }
            return Effect.succeed(result.stdout);
          }),
        );
    // Checkpoint diffs omit uncommitted work. Name-status and the patch come from this worktree.
    const nameStatus = yield* gitText(["diff", "--name-status", "--find-renames", "HEAD"]);
    const patch = yield* gitText(["diff", "--find-renames", "HEAD"]);
    const sections = patchByPath(patch);
    const files: Array<MissionControlDiffFile> = parseNameStatus(nameStatus).map((file) => ({
      path: file.path,
      status: file.status,
      patch: sections.get(file.path) ?? "",
    }));
    return {
      threadId: input.threadId,
      worktreePath,
      branch: shell.branch,
      patch,
      files,
    };
  });

  const spawnSubagent = Effect.fn("MissionControl.spawnSubagent")(function* (
    input: MissionControlSpawnSubagentInput,
    actor?: MissionControlActor,
  ) {
    const who = actor ?? webUser;
    const project = yield* projects
      .getById(input.projectId)
      .pipe(Effect.mapError((cause) => rpcError(cause.message)));
    if (Option.isNone(project) || project.value.deletedAt !== null) {
      return yield* rpcError(`Project ${input.projectId} was not found.`);
    }
    const workspaceStrategy = yield* isolatedWorktreeStrategy(project.value.workspaceRoot);
    const threadId = yield* mint(ThreadId.make);
    const createCommandId = yield* mint(CommandId.make);
    const messageCommandId = yield* mint(CommandId.make);
    const messageId = yield* mint(MessageId.make);
    yield* commit({
      type: "thread.create",
      commandId: createCommandId,
      threadId,
      projectId: input.projectId,
      title: input.title,
      modelSelection: input.modelSelection,
      runtimeMode: input.runtimeMode,
      interactionMode: input.interactionMode,
      branch: null,
      worktreePath: null,
      parentThreadId: input.parentThreadId,
      agentRole: input.agentRole,
      createdBy: who.createdBy,
      creationSource: who.creationSource,
    });
    const accepted = yield* commit({
      type: "message.dispatch",
      commandId: messageCommandId,
      threadId,
      messageId,
      text: input.prompt,
      attachments: [],
      dispatchMode: { type: "defer_start", workspaceStrategy },
      createdBy: who.createdBy,
      creationSource: who.creationSource,
    });
    const created = accepted.storedEvents.find((stored) => stored.event.type === "run.created");
    let runId = created?.event.type === "run.created" ? created.event.payload.id : null;
    if (runId === null) {
      const records = yield* load(threadId, ["runs"]);
      runId = records.runs.find((run) => run.status === "preparing")?.id ?? null;
    }
    if (runId !== null) {
      // Preparation catches its own failures and records them on the run.
      yield* launches.prepareRun({ commandId: messageCommandId, threadId, runId });
    }
    const shell = yield* threads
      .getThreadShell(threadId)
      .pipe(Effect.mapError((cause) => rpcError(cause.message, threadId)));
    return {
      threadId,
      worktreePath: shell?.worktreePath ?? null,
      branch: shell?.branch ?? null,
    };
  });

  const messageThread = Effect.fn("MissionControl.messageThread")(function* (
    input: MissionControlMessageThreadInput,
    actor?: MissionControlActor,
  ) {
    const who = actor ?? webUser;
    const commandId = yield* mint(CommandId.make);
    const messageId = yield* mint(MessageId.make);
    yield* commit({
      type: "message.dispatch",
      commandId,
      threadId: input.threadId,
      messageId,
      text: input.text,
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      createdBy: who.createdBy,
      creationSource: who.creationSource,
    });
    return { threadId: input.threadId, messageId, commandId };
  });

  const controlThread = Effect.fn("MissionControl.controlThread")(function* (
    input: MissionControlControlThreadInput,
  ) {
    const threadId = input.threadId;
    const commandId = yield* mint(CommandId.make);
    if (input.action === "interrupt") {
      const records = yield* load(threadId, ["runs"]);
      const target = latestRun(records.runs.filter((run) => TURN_IN_PROGRESS.has(run.status)));
      if (target === undefined) {
        return yield* rpcError("No run is in progress.", threadId);
      }
      yield* commit({
        type: "run.interrupt",
        commandId,
        threadId,
        runId: target.id,
      });
    } else if (input.action === "approve" || input.action === "deny") {
      const requestId: RuntimeRequestId | undefined = input.approvalRequestId;
      if (requestId === undefined) {
        return yield* rpcError("approvalRequestId is required.", threadId);
      }
      yield* commit({
        type: "runtime-request.respond",
        commandId,
        threadId,
        requestId,
        decision: input.action === "approve" ? "accept" : "decline",
      });
    } else {
      const checkpointId: CheckpointId | undefined = input.checkpointId;
      if (checkpointId === undefined) {
        return yield* rpcError("checkpointId is required.", threadId);
      }
      const records = yield* load(threadId, ["checkpoints"]);
      const checkpoint = records.checkpoints.find((item) => item.id === checkpointId);
      if (checkpoint === undefined) {
        return yield* rpcError("Checkpoint was not found.", threadId);
      }
      yield* commit({
        type: "checkpoint.rollback",
        commandId,
        threadId,
        scopeId: checkpoint.scopeId,
        checkpointId,
      });
    }
    return { threadId, action: input.action, accepted: true as const };
  });

  return MissionControlService.of({
    listLiveThreads,
    inspectThreadDiff,
    spawnSubagent,
    messageThread,
    controlThread,
  });
});

export const layer = Layer.effect(MissionControlService, make);
