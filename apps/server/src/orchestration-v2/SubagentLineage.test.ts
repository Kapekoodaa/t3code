import { assert, it } from "@effect/vitest";
import {
  CommandId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";

const instanceId = ProviderInstanceId.make("codex");
const projectId = ProjectId.make("project:subagent-lineage");
const otherProjectId = ProjectId.make("project:subagent-lineage-other");
const adapter = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider process needed for lineage commands"),
} as ProviderAdapter.ProviderAdapterV2["Service"];
const layerDatabase = SqlitePersistence.layerMemory;
const layerTest = Layer.mergeAll(
  layerDatabase,
  ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest), Layer.provide(layerDatabase)),
  ProviderReplayHarness.layerWithRegistry(
    { name: "subagent-lineage" },
    ProviderAdapterRegistry.layerFromAdapters([adapter]),
    { databaseLayer: layerDatabase, runEffectWorker: false },
  ),
);

const createThread = (input: {
  readonly threadId: ThreadId;
  readonly projectId?: ProjectId;
  readonly parentThreadId?: ThreadId;
  readonly agentRole?: string;
}) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    return yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make(`create:${input.threadId}`),
      threadId: input.threadId,
      projectId: input.projectId ?? projectId,
      title: "Thread",
      modelSelection: { instanceId, model: "gpt-5" },
      runtimeMode: "approval-required",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
      ...(input.parentThreadId === undefined ? {} : { parentThreadId: input.parentThreadId }),
      ...(input.agentRole === undefined ? {} : { agentRole: input.agentRole }),
    });
  });

it.layer(layerTest)("subagent lineage", (it) => {
  it.effect("keeps today's lineage when parentThreadId is omitted", () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const threadId = ThreadId.make("thread:lineage-root");
      yield* createThread({ threadId, agentRole: "ignored-without-parent" });
      const lineage = (yield* projections.getThreadShell(threadId))?.lineage;
      assert.equal(lineage?.parentThreadId, null);
      assert.equal(lineage?.relationshipToParent, null);
      assert.equal(lineage?.rootThreadId, threadId);
      assert.isUndefined(lineage?.agentRole);
    }),
  );

  it.effect("stores a subagent parent, role, and the parent's root", () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const parentId = ThreadId.make("thread:lineage-parent");
      const childId = ThreadId.make("thread:lineage-child");
      const grandchildId = ThreadId.make("thread:lineage-grandchild");
      yield* createThread({ threadId: parentId });
      yield* createThread({
        threadId: childId,
        parentThreadId: parentId,
        agentRole: "reviewer",
      });
      yield* createThread({
        threadId: grandchildId,
        parentThreadId: childId,
        agentRole: "worker",
      });

      const child = (yield* projections.getThreadShell(childId))?.lineage;
      assert.equal(child?.parentThreadId, parentId);
      assert.equal(child?.relationshipToParent, "subagent");
      assert.equal(child?.rootThreadId, parentId);
      assert.equal(child?.agentRole, "reviewer");

      const grandchild = (yield* projections.getThreadShell(grandchildId))?.lineage;
      assert.equal(grandchild?.parentThreadId, childId);
      assert.equal(grandchild?.relationshipToParent, "subagent");
      assert.equal(grandchild?.rootThreadId, parentId);
      assert.equal(grandchild?.agentRole, "worker");

      const bareChildId = ThreadId.make("thread:lineage-child-no-role");
      yield* createThread({ threadId: bareChildId, parentThreadId: parentId });
      assert.isUndefined((yield* projections.getThreadShell(bareChildId))?.lineage.agentRole);
    }),
  );

  it.effect("rejects a missing, deleted, or other-project parent", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const missingChild = ThreadId.make("thread:lineage-missing-child");
      const missing = yield* createThread({
        threadId: missingChild,
        parentThreadId: ThreadId.make("thread:lineage-absent"),
      }).pipe(Effect.flip);
      assert.equal(missing._tag, "OrchestratorDispatchError");
      assert.include(String(missing.cause), "does not exist");
      assert.isNull(yield* projections.getThreadShell(missingChild));

      const foreignParent = ThreadId.make("thread:lineage-foreign-parent");
      const foreignChild = ThreadId.make("thread:lineage-foreign-child");
      yield* createThread({ threadId: foreignParent, projectId: otherProjectId });
      const foreign = yield* createThread({
        threadId: foreignChild,
        parentThreadId: foreignParent,
      }).pipe(Effect.flip);
      assert.equal(foreign._tag, "OrchestratorDispatchError");
      assert.include(String(foreign.cause), "another project");
      assert.isNull(yield* projections.getThreadShell(foreignChild));

      const deletedParent = ThreadId.make("thread:lineage-deleted-parent");
      const deletedChild = ThreadId.make("thread:lineage-deleted-child");
      yield* createThread({ threadId: deletedParent });
      yield* orchestrator.dispatch({
        type: "thread.delete",
        commandId: CommandId.make("delete:lineage-parent"),
        threadId: deletedParent,
      });
      const deleted = yield* createThread({
        threadId: deletedChild,
        parentThreadId: deletedParent,
      }).pipe(Effect.flip);
      assert.equal(deleted._tag, "OrchestratorDispatchError");
      assert.include(String(deleted.cause), "is deleted");
      assert.isNull(yield* projections.getThreadShell(deletedChild));
    }),
  );
});
