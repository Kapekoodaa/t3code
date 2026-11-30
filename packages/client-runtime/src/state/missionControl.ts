/**
 * Live threads per environment and project. Key `mission-control:${environmentId}:${projectId}`.
 * `MissionControlPersistence`, not `EnvironmentCacheStore`. New store reads the prior write.
 */
import {
  ORCHESTRATION_V2_WS_METHODS,
  ThreadId,
  type EnvironmentId,
  type OrchestrationV2ThreadStreamItem,
  type ProjectId,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import { subscribeDynamic } from "../rpc/client.ts";

export const MISSION_CONTROL_STORAGE_KEY_PREFIX = "mission-control";

/** `mission-control:${environmentId}:${projectId}`. Both ids, so projects stay apart. */
export function missionControlStorageKey(
  environmentId: EnvironmentId,
  projectId: ProjectId,
): string {
  return `${MISSION_CONTROL_STORAGE_KEY_PREFIX}:${environmentId}:${projectId}`;
}

const StoredLiveThreadState = Schema.Struct({
  liveThreadIds: Schema.Array(ThreadId),
  selectedForMasterThreadIds: Schema.Array(ThreadId),
  masterThreadId: Schema.NullOr(ThreadId),
});

const StoredLiveThreadWire = Schema.Struct({
  liveThreadIds: Schema.Array(ThreadId),
  selectedForMasterThreadIds: Schema.optional(Schema.Array(ThreadId)),
  selectedForMasterIds: Schema.optional(Schema.Array(ThreadId)),
  masterThreadId: Schema.NullOr(ThreadId),
  masterDockWidth: Schema.optional(Schema.Number),
  masterDockCollapsed: Schema.optional(Schema.Boolean),
});

const storedCodec = Schema.fromJsonString(Schema.toCodecJson(StoredLiveThreadState));
const wireCodec = Schema.fromJsonString(Schema.toCodecJson(StoredLiveThreadWire));
const decodeWire = Schema.decodeEffect(wireCodec);
const encodeStored = Schema.encodeEffect(storedCodec);

export interface LiveThreadState {
  readonly liveThreadIds: ReadonlyArray<ThreadId>;
  readonly selectedForMasterThreadIds: ReadonlyArray<ThreadId>;
  readonly masterThreadId: ThreadId | null;
}

export const EMPTY_LIVE_THREAD_STATE: LiveThreadState = {
  liveThreadIds: [],
  selectedForMasterThreadIds: [],
  masterThreadId: null,
};

export class MissionControlPersistenceError extends Schema.TaggedError<MissionControlPersistenceError>()(
  "MissionControlPersistenceError",
  { message: Schema.String },
) {}

/**
 * Key-value backend. Not the connection catalog or `EnvironmentCacheStore`.
 * `load`/`save` must survive a new `makeMissionControlStore`.
 */
export interface MissionControlPersistence {
  readonly load: (
    key: string,
  ) => Effect.Effect<Option.Option<string>, MissionControlPersistenceError>;
  readonly save: (
    key: string,
    payload: string,
  ) => Effect.Effect<void, MissionControlPersistenceError>;
}

/** Handle for one environment + project supervisor. Opaque to callers. */
export interface MissionControlSupervision {
  readonly key: string;
}

interface SupervisionInternal {
  readonly key: string;
  readonly handle: MissionControlSupervision;
  subscribers: number;
  stopped: boolean;
  readonly scope: Scope.Closeable;
  readonly fibers: Map<ThreadId, Fiber.Fiber<void, never>>;
}

export class MissionControlStore extends Context.Service<
  MissionControlStore,
  {
    readonly read: (
      environmentId: EnvironmentId,
      projectId: ProjectId,
    ) => Effect.Effect<LiveThreadState, MissionControlPersistenceError>;
    readonly update: (
      environmentId: EnvironmentId,
      projectId: ProjectId,
      change: (state: LiveThreadState) => LiveThreadState,
    ) => Effect.Effect<LiveThreadState, MissionControlPersistenceError>;
    readonly liveThreadRef: (
      environmentId: EnvironmentId,
      projectId: ProjectId,
    ) => Effect.Effect<
      SubscriptionRef.SubscriptionRef<LiveThreadState>,
      MissionControlPersistenceError
    >;
    readonly withLock: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
    readonly claimSupervision: <R>(
      key: string,
      open: (threadId: ThreadId) => Effect.Effect<void, never, R>,
    ) => Effect.Effect<
      { readonly supervision: MissionControlSupervision; readonly created: boolean },
      MissionControlPersistenceError,
      R
    >;
    readonly releaseSupervision: (supervision: MissionControlSupervision) => Effect.Effect<void>;
  }
>()("@t3tools/client-runtime/state/missionControl/MissionControlStore") {}

function dedupe(ids: ReadonlyArray<ThreadId>): ReadonlyArray<ThreadId> {
  const seen = new Set<ThreadId>();
  const next: ThreadId[] = [];
  for (const id of ids) {
    if (seen.has(id)) continue;
    seen.add(id);
    next.push(id);
  }
  return next;
}

function sameOrder(left: ReadonlyArray<ThreadId>, right: ReadonlyArray<ThreadId>): boolean {
  return left.length === right.length && left.every((id, index) => id === right[index]);
}

function toggle(state: LiveThreadState, threadId: ThreadId): LiveThreadState {
  if (!state.liveThreadIds.includes(threadId)) {
    return { ...state, liveThreadIds: [...state.liveThreadIds, threadId] };
  }
  return {
    ...state,
    liveThreadIds: state.liveThreadIds.filter((id) => id !== threadId),
    selectedForMasterThreadIds: state.selectedForMasterThreadIds.filter((id) => id !== threadId),
  };
}

function setLive(state: LiveThreadState, threadIds: ReadonlyArray<ThreadId>): LiveThreadState {
  const liveThreadIds = dedupe(threadIds);
  const live = new Set(liveThreadIds);
  const selectedForMasterThreadIds = state.selectedForMasterThreadIds.filter((id) => live.has(id));
  if (
    sameOrder(state.liveThreadIds, liveThreadIds) &&
    sameOrder(state.selectedForMasterThreadIds, selectedForMasterThreadIds)
  ) {
    return state;
  }
  return { ...state, liveThreadIds, selectedForMasterThreadIds };
}

function unionRunning(
  state: LiveThreadState,
  runningThreadIds: ReadonlyArray<ThreadId>,
): LiveThreadState {
  const seen = new Set(state.liveThreadIds);
  const added: ThreadId[] = [];
  for (const threadId of runningThreadIds) {
    if (seen.has(threadId)) continue;
    seen.add(threadId);
    added.push(threadId);
  }
  if (added.length === 0) return state;
  return { ...state, liveThreadIds: [...state.liveThreadIds, ...added] };
}

function clearLive(state: LiveThreadState): LiveThreadState {
  if (state.liveThreadIds.length === 0 && state.selectedForMasterThreadIds.length === 0) {
    return state;
  }
  return { ...state, liveThreadIds: [], selectedForMasterThreadIds: [] };
}

/**
 * Unknown ids are ignored. A full permutation of the live ids becomes the
 * order. Live ids missing from `threadIds` stay, appended in their old order.
 */
function reorder(state: LiveThreadState, threadIds: ReadonlyArray<ThreadId>): LiveThreadState {
  const live = new Set(state.liveThreadIds);
  const next: ThreadId[] = [];
  const seen = new Set<ThreadId>();
  for (const threadId of threadIds) {
    if (!live.has(threadId) || seen.has(threadId)) continue;
    seen.add(threadId);
    next.push(threadId);
  }
  for (const threadId of state.liveThreadIds) {
    if (seen.has(threadId)) continue;
    seen.add(threadId);
    next.push(threadId);
  }
  if (sameOrder(state.liveThreadIds, next)) return state;
  return { ...state, liveThreadIds: next };
}

function select(state: LiveThreadState, threadId: ThreadId, selected: boolean): LiveThreadState {
  if (!state.liveThreadIds.includes(threadId)) return state;
  const has = state.selectedForMasterThreadIds.includes(threadId);
  if (selected === has) return state;
  return {
    ...state,
    selectedForMasterThreadIds: selected
      ? [...state.selectedForMasterThreadIds, threadId]
      : state.selectedForMasterThreadIds.filter((id) => id !== threadId),
  };
}

function setMaster(state: LiveThreadState, threadId: ThreadId | null): LiveThreadState {
  if (state.masterThreadId === threadId) return state;
  return { ...state, masterThreadId: threadId };
}

function noteChild(
  state: LiveThreadState,
  parentThreadId: ThreadId,
  childThreadId: ThreadId,
): LiveThreadState {
  if (!state.liveThreadIds.includes(parentThreadId)) return state;
  if (state.liveThreadIds.includes(childThreadId)) return state;
  return { ...state, liveThreadIds: [...state.liveThreadIds, childThreadId] };
}

export function makeMissionControlStore(
  persistence: MissionControlPersistence,
): MissionControlStore["Service"] {
  const lock = Semaphore.makeUnsafe(1);
  const refs = new Map<string, SubscriptionRef.SubscriptionRef<LiveThreadState>>();
  const supervisions = new Map<string, SupervisionInternal>();
  const supervisionByHandle = new WeakMap<MissionControlSupervision, SupervisionInternal>();

  const decodeState = Effect.fn("MissionControlStore.decodeState")(function* (raw: string) {
    const wire = yield* decodeWire(raw).pipe(Effect.option);
    if (Option.isNone(wire)) return EMPTY_LIVE_THREAD_STATE;
    const selected = wire.value.selectedForMasterThreadIds ?? wire.value.selectedForMasterIds ?? [];
    return {
      liveThreadIds: wire.value.liveThreadIds,
      selectedForMasterThreadIds: selected,
      masterThreadId: wire.value.masterThreadId,
    };
  });

  const ensureRef = Effect.fn("MissionControlStore.ensureRef")(function* (key: string) {
    const cached = refs.get(key);
    if (cached !== undefined) return cached;
    const raw = yield* persistence.load(key);
    const again = refs.get(key);
    if (again !== undefined) return again;
    const initial =
      Option.isNone(raw) || raw.value === ""
        ? EMPTY_LIVE_THREAD_STATE
        : yield* decodeState(raw.value);
    const ref = yield* SubscriptionRef.make(initial);
    refs.set(key, ref);
    return ref;
  });

  const withLock = <A, E, R>(effect: Effect.Effect<A, E, R>) => lock.withPermits(1)(effect);

  const liveThreadRef = Effect.fn("MissionControlStore.liveThreadRef")(function* (
    environmentId: EnvironmentId,
    projectId: ProjectId,
  ) {
    return yield* withLock(ensureRef(missionControlStorageKey(environmentId, projectId)));
  });

  const read = Effect.fn("MissionControlStore.read")(function* (
    environmentId: EnvironmentId,
    projectId: ProjectId,
  ) {
    const ref = yield* liveThreadRef(environmentId, projectId);
    return yield* SubscriptionRef.get(ref);
  });

  const writeChanged = Effect.fn("MissionControlStore.writeChanged")(function* (
    key: string,
    change: (state: LiveThreadState) => LiveThreadState,
  ) {
    const ref = yield* ensureRef(key);
    const current = yield* SubscriptionRef.get(ref);
    const next = change(current);
    if (next === current) return current;
    const payload = yield* encodeStored(next).pipe(
      Effect.mapError(
        (error) =>
          new MissionControlPersistenceError({
            message: `Failed to encode live thread state: ${error.message}`,
          }),
      ),
    );
    yield* persistence.save(key, payload);
    yield* SubscriptionRef.set(ref, next);
    return next;
  });

  const insertSupervision = Effect.fn("MissionControlStore.insertSupervision")(function* (
    key: string,
  ) {
    const existing = supervisions.get(key);
    if (existing !== undefined && !existing.stopped) {
      existing.subscribers += 1;
      return { entry: existing, created: false as const };
    }
    const scope = yield* Scope.make();
    const handle: MissionControlSupervision = { key };
    const entry: SupervisionInternal = {
      key,
      handle,
      subscribers: 1,
      stopped: false,
      scope,
      fibers: new Map(),
    };
    supervisions.set(key, entry);
    supervisionByHandle.set(handle, entry);
    return { entry, created: true as const };
  });

  const detachSupervision = (supervision: MissionControlSupervision): Scope.Closeable | null => {
    const entry = supervisionByHandle.get(supervision);
    if (entry === undefined || entry.stopped) return null;
    entry.subscribers -= 1;
    if (entry.subscribers > 0) return null;
    entry.stopped = true;
    supervisions.delete(entry.key);
    return entry.scope;
  };

  const update = Effect.fn("MissionControlStore.update")(function* (
    environmentId: EnvironmentId,
    projectId: ProjectId,
    change: (state: LiveThreadState) => LiveThreadState,
  ) {
    const key = missionControlStorageKey(environmentId, projectId);
    return yield* withLock(writeChanged(key, change));
  });

  const reconcile = Effect.fn("MissionControlStore.reconcile")(function* <R>(
    entry: SupervisionInternal,
    ids: ReadonlyArray<ThreadId>,
    open: (threadId: ThreadId) => Effect.Effect<void, never, R>,
  ) {
    if (entry.stopped) return;
    const wanted = new Set(ids);
    const stopping: Array<Fiber.Fiber<void, never>> = [];
    for (const [threadId, fiber] of entry.fibers) {
      if (wanted.has(threadId)) continue;
      entry.fibers.delete(threadId);
      stopping.push(fiber);
    }
    for (const fiber of stopping) {
      yield* Fiber.interrupt(fiber);
    }
    if (entry.stopped) return;
    for (const threadId of ids) {
      if (entry.stopped || entry.fibers.has(threadId)) continue;
      const cell: { fiber?: Fiber.Fiber<void, never> } = {};
      const fiber = yield* open(threadId).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            if (cell.fiber !== undefined && entry.fibers.get(threadId) === cell.fiber) {
              entry.fibers.delete(threadId);
            }
          }),
        ),
        Effect.forkIn(entry.scope),
      );
      cell.fiber = fiber;
      if (entry.stopped) {
        yield* Fiber.interrupt(fiber);
        continue;
      }
      entry.fibers.set(threadId, fiber);
    }
  });

  const claimSupervision = Effect.fn("MissionControlStore.claimSupervision")(function* <R>(
    key: string,
    open: (threadId: ThreadId) => Effect.Effect<void, never, R>,
  ) {
    const ref = yield* withLock(ensureRef(key));
    const claimed = yield* withLock(insertSupervision(key));
    if (claimed.created && !claimed.entry.stopped) {
      yield* SubscriptionRef.changes(ref).pipe(
        Stream.runForEach((state) => reconcile(claimed.entry, state.liveThreadIds, open)),
        Effect.forkIn(claimed.entry.scope),
      );
    }
    return { supervision: claimed.entry.handle, created: claimed.created };
  });

  const releaseSupervision = Effect.fn("MissionControlStore.releaseSupervision")(function* (
    supervision: MissionControlSupervision,
  ) {
    const scope = yield* withLock(Effect.sync(() => detachSupervision(supervision)));
    if (scope === null) return;
    yield* Scope.close(scope, Exit.void);
  });

  return MissionControlStore.of({
    read,
    update,
    liveThreadRef,
    withLock,
    claimSupervision,
    releaseSupervision,
  });
}

export const readLiveThreadState = Effect.fn("readLiveThreadState")(function* (
  environmentId: EnvironmentId,
  projectId: ProjectId,
) {
  const store = yield* MissionControlStore;
  return yield* store.read(environmentId, projectId);
});

export const toggleLiveThread = Effect.fn("toggleLiveThread")(function* (
  environmentId: EnvironmentId,
  projectId: ProjectId,
  threadId: ThreadId,
) {
  const store = yield* MissionControlStore;
  return yield* store.update(environmentId, projectId, (state) => toggle(state, threadId));
});

export const setLiveThreads = Effect.fn("setLiveThreads")(function* (
  environmentId: EnvironmentId,
  projectId: ProjectId,
  threadIds: ReadonlyArray<ThreadId>,
) {
  const store = yield* MissionControlStore;
  return yield* store.update(environmentId, projectId, (state) => setLive(state, threadIds));
});

export const showAllRunning = Effect.fn("showAllRunning")(function* (
  environmentId: EnvironmentId,
  projectId: ProjectId,
  runningThreadIds: ReadonlyArray<ThreadId>,
) {
  const store = yield* MissionControlStore;
  return yield* store.update(environmentId, projectId, (state) =>
    unionRunning(state, runningThreadIds),
  );
});

export const clearLiveThreads = Effect.fn("clearLiveThreads")(function* (
  environmentId: EnvironmentId,
  projectId: ProjectId,
) {
  const store = yield* MissionControlStore;
  return yield* store.update(environmentId, projectId, clearLive);
});

export const reorderLiveThreads = Effect.fn("reorderLiveThreads")(function* (
  environmentId: EnvironmentId,
  projectId: ProjectId,
  threadIds: ReadonlyArray<ThreadId>,
) {
  const store = yield* MissionControlStore;
  return yield* store.update(environmentId, projectId, (state) => reorder(state, threadIds));
});

export const selectForMaster = Effect.fn("selectForMaster")(function* (
  environmentId: EnvironmentId,
  projectId: ProjectId,
  threadId: ThreadId,
  selected: boolean,
) {
  const store = yield* MissionControlStore;
  return yield* store.update(environmentId, projectId, (state) =>
    select(state, threadId, selected),
  );
});

export const setMasterThread = Effect.fn("setMasterThread")(function* (
  environmentId: EnvironmentId,
  projectId: ProjectId,
  threadId: ThreadId | null,
) {
  const store = yield* MissionControlStore;
  return yield* store.update(environmentId, projectId, (state) => setMaster(state, threadId));
});

export const noteChildSpawned = Effect.fn("noteChildSpawned")(function* (
  environmentId: EnvironmentId,
  projectId: ProjectId,
  parentThreadId: ThreadId,
  childThreadId: ThreadId,
) {
  const store = yield* MissionControlStore;
  return yield* store.update(environmentId, projectId, (state) =>
    noteChild(state, parentThreadId, childThreadId),
  );
});

export interface SubscribeLiveThreadStreamsOptions<A, E = never, R = never> {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  /** `orchestration.subscribeThread` via `connectLiveThread` on the existing RPC client. */
  readonly connect: (threadId: ThreadId) => Stream.Stream<A, E, R>;
  readonly handlers: {
    readonly onEvent: (threadId: ThreadId, event: A) => Effect.Effect<void, E, R>;
  };
}

const openLiveThread = <A, E, R>(
  options: SubscribeLiveThreadStreamsOptions<A, E, R>,
  threadId: ThreadId,
) =>
  options.connect(threadId).pipe(
    Stream.runForEach((event) => options.handlers.onEvent(threadId, event)),
    Effect.exit,
    Effect.flatMap((exit) =>
      Exit.isFailure(exit)
        ? Effect.logWarning(
            `Mission control live thread stream ended for ${threadId}: ${Cause.pretty(exit.cause)}`,
          )
        : Effect.void,
    ),
  );

/**
 * One stream per live thread. Idempotent per store, environment, and project.
 * Dispose the surrounding scope to close only streams this supervisor opened.
 */
export const subscribeLiveThreadStreams = Effect.fn("subscribeLiveThreadStreams")(function* <
  A,
  E,
  R,
>(options: SubscribeLiveThreadStreamsOptions<A, E, R>) {
  const store = yield* MissionControlStore;
  const key = missionControlStorageKey(options.environmentId, options.projectId);
  const claimed = yield* store.claimSupervision(key, (threadId) =>
    openLiveThread(options, threadId),
  );
  yield* Effect.addFinalizer(() => store.releaseSupervision(claimed.supervision));
  return yield* Effect.never;
});

const rememberThreadSequence = (
  sequence: Ref.Ref<number | undefined>,
  item: OrchestrationV2ThreadStreamItem,
) => {
  switch (item.kind) {
    case "snapshot":
      return Ref.set(sequence, item.snapshotSequence);
    case "event":
    case "unknown-event":
      return Ref.set(sequence, item.sequence);
    case "synchronized":
      return Effect.void;
  }
};

/**
 * `orchestration.subscribeThread` on the existing session client. Another RPC stream, not a second socket.
 * `afterSequence` advances so a restarted attempt resumes, same as `threads.ts`.
 */
const liveThreadInput = Effect.fn("connectLiveThread.input")(function* (
  threadId: ThreadId,
  sequence: Ref.Ref<number | undefined>,
) {
  const afterSequence = yield* Ref.get(sequence);
  return afterSequence === undefined
    ? {
        threadId,
        requestCompletionMarker: true as const,
        acceptDedupedBodies: true as const,
      }
    : {
        threadId,
        afterSequence,
        requestCompletionMarker: true as const,
        acceptDedupedBodies: true as const,
      };
});

const openLiveThreadSocket = Effect.fn("connectLiveThread")(function* (threadId: ThreadId) {
  const sequence = yield* Ref.make<number | undefined>(undefined);
  return subscribeDynamic(ORCHESTRATION_V2_WS_METHODS.subscribeThread, () =>
    liveThreadInput(threadId, sequence),
  ).pipe(Stream.tap((item) => rememberThreadSequence(sequence, item)));
});

export const connectLiveThread = (threadId: ThreadId) =>
  Stream.unwrap(openLiveThreadSocket(threadId));
