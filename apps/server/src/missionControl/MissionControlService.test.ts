// @effect-diagnostics nodeBuiltinImport:off - the diff fixture is a real temp git repo.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CheckpointId,
  CheckpointScopeId,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  type OrchestrationGetFullThreadDiffResult,
  type OrchestrationV2Checkpoint,
  type OrchestrationV2Run,
  type OrchestrationV2RunStatus,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2ServerCommand,
  type OrchestrationV2StoredEvent,
  type OrchestrationV2ThreadShell,
  type Project,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as CheckpointDiffQuery from "../checkpointing/CheckpointDiffQuery.ts";
import * as ServerConfig from "../config.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import type { ActiveThreadListEntry } from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as MissionControl from "./MissionControlService.ts";

const instanceId = ProviderInstanceId.make("codex");
const projectId = ProjectId.make("project:mission-control");
const threadId = ThreadId.make("thread:mission");

const run = (id: string, status: OrchestrationV2RunStatus, ordinal = 1) =>
  ({ id: RunId.make(id), status, ordinal }) as OrchestrationV2Run;

const request = (kind: string) => ({ status: "pending", kind }) as OrchestrationV2RuntimeRequest;

const shellFor = (
  id: ThreadId,
  input: { readonly worktreePath?: string | null; readonly branch?: string | null } = {},
) =>
  ({
    id,
    projectId,
    title: id,
    providerInstanceId: instanceId,
    modelSelection: { instanceId, model: "gpt-5" },
    branch: input.branch ?? null,
    worktreePath: input.worktreePath ?? null,
    deletedAt: null,
    lineage: {
      parentThreadId: null,
      relationshipToParent: null,
      rootThreadId: id,
    },
  }) as unknown as OrchestrationV2ThreadShell;

const listEntry = (id: ThreadId): ActiveThreadListEntry =>
  ({
    id,
    projectId,
    title: id,
    lineage: shellFor(id).lineage,
    settledOverride: null,
    settledAt: null,
    snoozedUntil: null,
    updatedAt: DateTime.makeUnsafe(0),
  }) as ActiveThreadListEntry;

const gitResult = (stdout: string, exitCode = 0): GitVcsDriver.ExecuteGitResult => ({
  exitCode: exitCode as GitVcsDriver.ExecuteGitResult["exitCode"],
  stdout,
  stderr: exitCode === 0 ? "" : "fatal: not a repository",
  stdoutTruncated: false,
  stderrTruncated: false,
});

const layerPlatform = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);

const commandServices = (input: {
  readonly commands: Array<OrchestrationV2ServerCommand>;
  readonly prepared: Array<{ readonly runId: RunId }>;
  readonly runs?: ReadonlyArray<OrchestrationV2Run>;
  readonly checkpoints?: ReadonlyArray<OrchestrationV2Checkpoint>;
  readonly shell?: OrchestrationV2ThreadShell | null;
  readonly storedRun?: boolean;
}) =>
  Layer.mergeAll(
    Layer.mock(ThreadManagement.ThreadManagementService)({
      dispatch: (command) => {
        input.commands.push(command);
        const storedEvents: Array<OrchestrationV2StoredEvent> =
          input.storedRun === true && command.type === "message.dispatch"
            ? [
                {
                  sequence: 1,
                  commandId: command.commandId,
                  event: {
                    type: "run.created",
                    payload: { id: RunId.make("run:spawn") },
                  },
                } as OrchestrationV2StoredEvent,
              ]
            : [];
        return Effect.succeed({ sequence: 1, storedEvents });
      },
      getThreadRecords: () =>
        Effect.succeed({
          thread: input.shell ?? shellFor(threadId),
          runs: input.runs ?? [],
          messages: [],
          runtimeRequests: [],
          checkpoints: input.checkpoints ?? [],
        } as never),
      getThreadShell: () =>
        Effect.succeed(input.shell === undefined ? shellFor(threadId) : input.shell),
    }),
    Layer.mock(ThreadLaunchService.ThreadLaunchService)({
      prepareRun: (prepared) =>
        Effect.sync(() => {
          input.prepared.push(prepared);
        }),
    }),
    Layer.mock(ProjectService.ProjectService)({
      getById: () => Effect.succeedSome({ workspaceRoot: "C:\\repo", deletedAt: null } as Project),
    }),
    Layer.mock(GitVcsDriver.GitVcsDriver)({
      execute: (git) => Effect.succeed(gitResult(git.args[0] === "symbolic-ref" ? "main\n" : "")),
    }),
    Layer.mock(CheckpointDiffQuery.CheckpointDiffQuery)({}),
  );

const provideMission = <A, E, S>(
  effect: Effect.Effect<A, E, MissionControl.MissionControlService>,
  services: Layer.Layer<S>,
) =>
  effect.pipe(
    Effect.provide(
      MissionControl.layer.pipe(Layer.provide(services), Layer.provide(layerPlatform)),
    ),
  );

it.effect("listLiveThreads maps run status, approval, and master selection", () => {
  const runningId = ThreadId.make("thread:running");
  const approvalId = ThreadId.make("thread:approval");
  const idleId = ThreadId.make("thread:idle");
  const errorId = ThreadId.make("thread:error");
  const queuedId = ThreadId.make("thread:queued");
  const questionId = ThreadId.make("thread:question");
  const ids = [runningId, approvalId, idleId, errorId, queuedId, questionId];
  const runs = new Map<ThreadId, ReadonlyArray<OrchestrationV2Run>>([
    [runningId, [run("run:running", "running", 2)]],
    [approvalId, [run("run:approval", "running", 1)]],
    [idleId, [run("run:idle", "completed", 1)]],
    [errorId, [run("run:error", "failed", 4)]],
    [queuedId, [run("run:queued", "queued", 1)]],
  ]);
  const requests = new Map<ThreadId, ReadonlyArray<OrchestrationV2RuntimeRequest>>([
    [approvalId, [request("command"), request("user_input")]],
    [questionId, [request("user_input")]],
  ]);
  const messages = Array.from({ length: 9 }, (_, index) => ({
    id: MessageId.make(`message:${index}`),
    role: "user" as const,
    text: `text-${index}`,
    createdAt: DateTime.makeUnsafe(index * 1000),
  }));
  const diffCalls: Array<{ readonly threadId: ThreadId; readonly toTurnCount: number }> = [];
  const services = Layer.mergeAll(
    Layer.mock(ThreadManagement.ThreadManagementService)({
      listProjectThreads: () => Effect.succeed(ids.map(listEntry)),
      getThreadRecords: (id: ThreadId) =>
        Effect.succeed({
          thread:
            id === runningId
              ? shellFor(id, { worktreePath: "C:\\wt", branch: "feature" })
              : {
                  ...shellFor(id),
                  ...(id === idleId ? { messages } : {}),
                },
          runs: runs.get(id) ?? [],
          messages: id === idleId ? messages : [],
          runtimeRequests: requests.get(id) ?? [],
        } as never),
    }),
    Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
    Layer.mock(ProjectService.ProjectService)({}),
    Layer.mock(GitVcsDriver.GitVcsDriver)({}),
    Layer.mock(CheckpointDiffQuery.CheckpointDiffQuery)({
      getFullThreadDiff: (diffInput: {
        readonly threadId: ThreadId;
        readonly toTurnCount: number;
      }) => {
        diffCalls.push(diffInput);
        return Effect.succeed({
          diff: "diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n+hello\n",
          repositories: [],
        } as unknown as OrchestrationGetFullThreadDiffResult);
      },
    }),
  );
  return Effect.gen(function* () {
    const mission = yield* MissionControl.MissionControlService;
    const { threads } = yield* mission.listLiveThreads({
      projectId,
      liveThreadIds: [...ids, ThreadId.make("thread:absent")],
      selectedThreadIds: [runningId],
    });
    assert.deepEqual(
      threads.map((thread) => thread.threadId),
      ids,
    );
    const byId = new Map(threads.map((thread) => [thread.threadId, thread]));
    assert.equal(byId.get(runningId)?.status, "running");
    assert.equal(byId.get(runningId)?.selectedForMaster, true);
    assert.equal(byId.get(runningId)?.pendingApprovalCount, 0);
    assert.equal(byId.get(runningId)?.providerInstanceId, instanceId);
    assert.equal(byId.get(runningId)?.model, "gpt-5");
    assert.equal(byId.get(runningId)?.worktreeBranch, "feature");
    assert.deepEqual(byId.get(runningId)?.latestDiffSummary, {
      filesChanged: 1,
      insertions: 1,
      deletions: 0,
      summary: "1 files changed, 1 insertions, 0 deletions",
    });
    assert.deepEqual(diffCalls, [{ threadId: runningId, toTurnCount: 2 }]);
    assert.equal(byId.get(approvalId)?.status, "awaiting-approval");
    assert.equal(byId.get(approvalId)?.pendingApprovalCount, 1);
    assert.equal(byId.get(approvalId)?.selectedForMaster, false);
    assert.equal(byId.get(idleId)?.status, "idle");
    assert.equal(byId.get(idleId)?.latestDiffSummary, null);
    assert.deepEqual(
      byId.get(idleId)?.recentMessages.map((message) => message.text),
      Array.from({ length: 8 }, (_, index) => `text-${index + 1}`),
    );
    assert.equal(byId.get(errorId)?.status, "error");
    assert.equal(byId.get(queuedId)?.status, "idle");
    assert.equal(byId.get(questionId)?.status, "awaiting-approval");
    assert.equal(byId.get(questionId)?.pendingApprovalCount, 0);
  }).pipe((effect) => provideMission(effect, services));
});

it.effect("spawnSubagent emits thread.create with a parent and a deferred user message", () => {
  const commands: Array<OrchestrationV2ServerCommand> = [];
  const prepared: Array<{ readonly runId: RunId }> = [];
  const services = commandServices({
    commands,
    prepared,
    shell: shellFor(threadId),
    storedRun: true,
  });
  return Effect.gen(function* () {
    const mission = yield* MissionControl.MissionControlService;
    const spawned = yield* mission.spawnSubagent({
      parentThreadId: ThreadId.make("thread:parent"),
      projectId,
      title: "Reviewer",
      agentRole: "reviewer",
      prompt: "Read the diff",
      modelSelection: { instanceId, model: "gpt-5" },
      runtimeMode: "approval-required",
      interactionMode: "default",
    });
    assert.equal(commands.length, 2);
    const create = commands[0];
    const message = commands[1];
    assert.equal(create?.type, "thread.create");
    assert.equal(message?.type, "message.dispatch");
    if (create?.type !== "thread.create" || message?.type !== "message.dispatch") return;
    assert.equal(create.parentThreadId, ThreadId.make("thread:parent"));
    assert.equal(create.agentRole, "reviewer");
    assert.equal(create.createdBy, "user");
    assert.equal(create.creationSource, "web");
    assert.equal(create.branch, null);
    assert.equal(create.worktreePath, null);
    assert.equal(message.threadId, create.threadId);
    assert.equal(message.text, "Read the diff");
    assert.deepEqual(message.attachments, []);
    assert.equal(message.dispatchMode.type, "defer_start");
    if (message.dispatchMode.type !== "defer_start") return;
    assert.deepEqual(message.dispatchMode.workspaceStrategy, { type: "worktree", baseRef: "main" });
    assert.equal(spawned.threadId, create.threadId);
    assert.equal(spawned.worktreePath, null);
    assert.equal(spawned.branch, null);
    assert.equal(prepared.length, 1);
    assert.equal(prepared[0]?.runId, RunId.make("run:spawn"));
  }).pipe((effect) => provideMission(effect, services));
});

it.effect("messageThread emits message.dispatch", () => {
  const commands: Array<OrchestrationV2ServerCommand> = [];
  const services = commandServices({ commands, prepared: [] });
  return Effect.gen(function* () {
    const mission = yield* MissionControl.MissionControlService;
    const sent = yield* mission.messageThread({ threadId, text: "Continue" });
    assert.equal(commands.length, 1);
    const command = commands[0];
    assert.equal(command?.type, "message.dispatch");
    if (command?.type !== "message.dispatch") return;
    assert.equal(command.threadId, threadId);
    assert.equal(command.text, "Continue");
    assert.equal(command.dispatchMode.type, "start_immediately");
    assert.equal(command.createdBy, "user");
    assert.equal(command.creationSource, "web");
    assert.equal(sent.threadId, threadId);
    assert.equal(sent.commandId, command.commandId);
    assert.equal(sent.messageId, command.messageId);
  }).pipe((effect) => provideMission(effect, services));
});

it.effect("controlThread maps interrupt, approve, deny, and checkpoint rollback", () => {
  const commands: Array<OrchestrationV2ServerCommand> = [];
  const services = commandServices({
    commands,
    prepared: [],
    runs: [
      run("run:old", "running", 1),
      run("run:now", "waiting", 3),
      run("run:queued", "queued", 4),
    ],
    checkpoints: [
      {
        id: CheckpointId.make("checkpoint:1"),
        scopeId: CheckpointScopeId.make("scope:1"),
      } as OrchestrationV2Checkpoint,
    ],
  });
  const requestId = RuntimeRequestId.make("request:1");
  const checkpointId = CheckpointId.make("checkpoint:1");
  return Effect.gen(function* () {
    const mission = yield* MissionControl.MissionControlService;
    const interrupted = yield* mission.controlThread({ threadId, action: "interrupt" });
    const approved = yield* mission.controlThread({
      threadId,
      action: "approve",
      approvalRequestId: requestId,
    });
    const denied = yield* mission.controlThread({
      threadId,
      action: "deny",
      approvalRequestId: requestId,
    });
    const reverted = yield* mission.controlThread({
      threadId,
      action: "revert-checkpoint",
      checkpointId,
    });
    assert.equal(interrupted.accepted, true);
    assert.equal(approved.accepted, true);
    assert.equal(denied.accepted, true);
    assert.equal(reverted.accepted, true);
    assert.deepEqual(
      commands.map((command) => command.type),
      [
        "run.interrupt",
        "runtime-request.respond",
        "runtime-request.respond",
        "checkpoint.rollback",
      ],
    );
    const interrupt = commands[0];
    const approve = commands[1];
    const deny = commands[2];
    const rollback = commands[3];
    if (interrupt?.type !== "run.interrupt") return;
    if (approve?.type !== "runtime-request.respond") return;
    if (deny?.type !== "runtime-request.respond") return;
    if (rollback?.type !== "checkpoint.rollback") return;
    assert.equal(interrupt.runId, RunId.make("run:now"));
    assert.equal(approve.requestId, requestId);
    assert.equal(approve.decision, "accept");
    assert.equal(deny.requestId, requestId);
    assert.equal(deny.decision, "decline");
    assert.equal(rollback.checkpointId, checkpointId);
    assert.equal(rollback.scopeId, CheckpointScopeId.make("scope:1"));
    assert.isUndefined(rollback.restoreFiles);
  }).pipe((effect) => provideMission(effect, services));
});

it.effect("controlThread fails closed when the target command cannot be built", () => {
  const commands: Array<OrchestrationV2ServerCommand> = [];
  const services = commandServices({
    commands,
    prepared: [],
    runs: [run("run:queued", "queued", 1)],
    checkpoints: [],
  });
  return Effect.gen(function* () {
    const mission = yield* MissionControl.MissionControlService;
    const missingApproval = yield* mission
      .controlThread({ threadId, action: "approve" })
      .pipe(Effect.flip);
    const missingCheckpoint = yield* mission
      .controlThread({ threadId, action: "revert-checkpoint" })
      .pipe(Effect.flip);
    const unknownCheckpoint = yield* mission
      .controlThread({
        threadId,
        action: "revert-checkpoint",
        checkpointId: CheckpointId.make("checkpoint:missing"),
      })
      .pipe(Effect.flip);
    const idleInterrupt = yield* mission
      .controlThread({ threadId, action: "interrupt" })
      .pipe(Effect.flip);
    for (const error of [missingApproval, missingCheckpoint, unknownCheckpoint, idleInterrupt]) {
      assert.equal(error._tag, "MissionControlRpcError");
    }
    assert.equal(commands.length, 0);
  }).pipe((effect) => provideMission(effect, services));
});

it.effect("inspectThreadDiff fails when the thread has no worktree", () => {
  const services = commandServices({
    commands: [],
    prepared: [],
    shell: shellFor(threadId, { worktreePath: null }),
  });
  return Effect.gen(function* () {
    const mission = yield* MissionControl.MissionControlService;
    const error = yield* mission.inspectThreadDiff({ threadId }).pipe(Effect.flip);
    assert.equal(error._tag, "MissionControlRpcError");
    assert.include(error.message, "no worktree");
  }).pipe((effect) => provideMission(effect, services));
});

const layerGit = GitVcsDriver.layer.pipe(
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-mission-control-diff-" })),
  Layer.provideMerge(layerPlatform),
);

const git = (cwd: string, args: ReadonlyArray<string>) => {
  NodeChildProcess.execFileSync("git", args, {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
    stdio: "pipe",
  });
};

const makeRepo = (dirty: boolean) => {
  const cwd = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-mission-control-"));
  git(cwd, ["init", "-b", "main"]);
  git(cwd, ["config", "user.email", "test@example.com"]);
  git(cwd, ["config", "user.name", "Test"]);
  git(cwd, ["config", "commit.gpgsign", "false"]);
  NodeFS.writeFileSync(NodePath.join(cwd, "file.txt"), "before\n");
  git(cwd, ["add", "file.txt"]);
  git(cwd, ["commit", "-m", "init"]);
  if (dirty) {
    NodeFS.writeFileSync(NodePath.join(cwd, "file.txt"), "after\n");
    NodeFS.writeFileSync(NodePath.join(cwd, "added.txt"), "new\n");
    git(cwd, ["add", "added.txt"]);
  }
  return cwd;
};

const inspectRepo = (cwd: string) =>
  Effect.gen(function* () {
    const mission = yield* MissionControl.MissionControlService;
    return yield* mission.inspectThreadDiff({ threadId });
  }).pipe(
    Effect.provide(
      MissionControl.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(ThreadManagement.ThreadManagementService)({
              getThreadShell: () =>
                Effect.succeed(shellFor(threadId, { worktreePath: cwd, branch: "main" })),
            }),
            Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
            Layer.mock(ProjectService.ProjectService)({}),
            Layer.mock(CheckpointDiffQuery.CheckpointDiffQuery)({}),
          ),
        ),
        Layer.provide(layerGit),
      ),
    ),
  );

it.effect("inspectThreadDiff returns per-file patches for a dirty worktree", () => {
  const cwd = makeRepo(true);
  return inspectRepo(cwd).pipe(
    Effect.tap((result) =>
      Effect.sync(() => {
        assert.equal(result.worktreePath, cwd);
        assert.equal(result.branch, "main");
        assert.include(result.patch, "file.txt");
        assert.include(result.patch, "added.txt");
        const byPath = new Map(result.files.map((file) => [file.path, file]));
        assert.equal(byPath.get("file.txt")?.status, "modified");
        assert.equal(byPath.get("added.txt")?.status, "added");
        assert.include(byPath.get("file.txt")?.patch ?? "", "file.txt");
        assert.include(byPath.get("added.txt")?.patch ?? "", "added.txt");
      }),
    ),
    Effect.ensuring(Effect.sync(() => NodeFS.rmSync(cwd, { recursive: true, force: true }))),
  );
});

it.effect("inspectThreadDiff returns an empty patch when the worktree is clean", () => {
  const cwd = makeRepo(false);
  return inspectRepo(cwd).pipe(
    Effect.tap((result) =>
      Effect.sync(() => {
        assert.equal(result.patch.trim(), "");
        assert.deepEqual(result.files, []);
      }),
    ),
    Effect.ensuring(Effect.sync(() => NodeFS.rmSync(cwd, { recursive: true, force: true }))),
  );
});
