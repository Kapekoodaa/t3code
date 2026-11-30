import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import {
  clearLiveThreads,
  connectLiveThread,
  EMPTY_LIVE_THREAD_STATE,
  makeMissionControlStore,
  MISSION_CONTROL_STORAGE_KEY_PREFIX,
  missionControlStorageKey,
  noteChildSpawned,
  readLiveThreadState,
  reorderLiveThreads,
  selectForMaster,
  setLiveThreads,
  setMasterThread,
  showAllRunning,
  subscribeLiveThreadStreams,
  toggleLiveThread,
  type LiveThreadState,
  type MissionControlPersistence,
  MissionControlStore,
} from "./missionControl.ts";

const env = EnvironmentId.make("env-1");
const otherEnv = EnvironmentId.make("env-2");
const project = ProjectId.make("project-1");
const otherProject = ProjectId.make("project-2");
const threadA = ThreadId.make("thread-a");
const threadB = ThreadId.make("thread-b");
const threadC = ThreadId.make("thread-c");
const threadD = ThreadId.make("thread-d");
const threadUnknown = ThreadId.make("thread-unknown");

function memoryPersistence(records: Map<string, string>): MissionControlPersistence {
  return {
    load: (key) => Effect.sync(() => Option.fromUndefinedOr(records.get(key))),
    save: (key, payload) =>
      Effect.sync(() => {
        records.set(key, payload);
      }),
  };
}

function provide(store: MissionControlStore["Service"]) {
  return <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(Effect.provideService(MissionControlStore, store));
}

const flush = Effect.gen(function* () {
  for (let step = 0; step < 32; step++) yield* Effect.yieldNow;
});

describe("mission control state", () => {
  it.effect("persists live threads, selection, and master thread across store instances", () =>
    Effect.gen(function* () {
      const records = new Map<string, string>();
      const first = makeMissionControlStore(memoryPersistence(records));
      const use = provide(first);
      const key = missionControlStorageKey(env, project);
      expect(key).toBe(`${MISSION_CONTROL_STORAGE_KEY_PREFIX}:${env}:${project}`);
      expect(Stream.isStream(connectLiveThread(threadA))).toBe(true);

      expect(yield* use(readLiveThreadState(env, project))).toEqual(EMPTY_LIVE_THREAD_STATE);
      yield* use(toggleLiveThread(env, project, threadA));
      yield* use(selectForMaster(env, project, threadA, true));
      yield* use(setMasterThread(env, project, threadB));
      yield* use(toggleLiveThread(otherEnv, project, threadC));

      const second = makeMissionControlStore(memoryPersistence(records));
      const reloaded = yield* readLiveThreadState(env, project).pipe(
        Effect.provideService(MissionControlStore, second),
      );
      expect(reloaded).toEqual({
        liveThreadIds: [threadA],
        selectedForMasterThreadIds: [threadA],
        masterThreadId: threadB,
      } satisfies LiveThreadState);
      expect(
        yield* readLiveThreadState(otherEnv, project).pipe(
          Effect.provideService(MissionControlStore, second),
        ),
      ).toEqual({
        liveThreadIds: [threadC],
        selectedForMasterThreadIds: [],
        masterThreadId: null,
      } satisfies LiveThreadState);
      expect(
        yield* readLiveThreadState(env, otherProject).pipe(
          Effect.provideService(MissionControlStore, second),
        ),
      ).toEqual(EMPTY_LIVE_THREAD_STATE);
      expect(records.has(key)).toBe(true);
      expect(records.has(missionControlStorageKey(otherEnv, project))).toBe(true);
    }),
  );

  it.effect("ignores a corrupt record", () =>
    Effect.gen(function* () {
      const records = new Map<string, string>([
        [missionControlStorageKey(env, project), "not-json"],
      ]);
      const store = makeMissionControlStore(memoryPersistence(records));
      expect(yield* provide(store)(readLiveThreadState(env, project))).toEqual(
        EMPTY_LIVE_THREAD_STATE,
      );
    }),
  );

  it.effect("toggles, shows running threads, clears, and reorders", () =>
    Effect.gen(function* () {
      const store = makeMissionControlStore(memoryPersistence(new Map()));
      const use = provide(store);

      expect(yield* use(toggleLiveThread(env, project, threadA))).toMatchObject({
        liveThreadIds: [threadA],
      });
      yield* use(selectForMaster(env, project, threadA, true));
      expect(yield* use(toggleLiveThread(env, project, threadB))).toMatchObject({
        liveThreadIds: [threadA, threadB],
        selectedForMasterThreadIds: [threadA],
      });
      expect(yield* use(toggleLiveThread(env, project, threadA))).toEqual({
        liveThreadIds: [threadB],
        selectedForMasterThreadIds: [],
        masterThreadId: null,
      });

      expect(
        yield* use(setLiveThreads(env, project, [threadA, threadB, threadA, threadC])),
      ).toMatchObject({
        liveThreadIds: [threadA, threadB, threadC],
      });
      yield* use(selectForMaster(env, project, threadA, true));
      yield* use(selectForMaster(env, project, threadC, true));
      expect(yield* use(selectForMaster(env, project, threadD, true))).toMatchObject({
        selectedForMasterThreadIds: [threadA, threadC],
      });

      expect(
        yield* use(showAllRunning(env, project, [threadB, threadD, threadB, threadC])),
      ).toMatchObject({
        liveThreadIds: [threadA, threadB, threadC, threadD],
      });

      expect(
        yield* use(reorderLiveThreads(env, project, [threadC, threadUnknown, threadA, threadA])),
      ).toMatchObject({
        liveThreadIds: [threadC, threadA, threadB, threadD],
      });
      expect(
        yield* use(reorderLiveThreads(env, project, [threadD, threadC, threadB, threadA])),
      ).toMatchObject({
        liveThreadIds: [threadD, threadC, threadB, threadA],
      });

      yield* use(setMasterThread(env, project, threadA));
      expect(yield* use(clearLiveThreads(env, project))).toEqual({
        liveThreadIds: [],
        selectedForMasterThreadIds: [],
        masterThreadId: threadA,
      });
      expect(yield* use(setLiveThreads(env, project, [threadB]))).toMatchObject({
        masterThreadId: threadA,
        liveThreadIds: [threadB],
      });
    }),
  );

  it.effect("adds a spawned child only when the parent is live", () =>
    Effect.gen(function* () {
      const store = makeMissionControlStore(memoryPersistence(new Map()));
      const use = provide(store);
      expect(yield* use(noteChildSpawned(env, project, threadA, threadB))).toEqual(
        EMPTY_LIVE_THREAD_STATE,
      );
      yield* use(setLiveThreads(env, project, [threadA]));
      expect(yield* use(noteChildSpawned(env, project, threadA, threadB))).toMatchObject({
        liveThreadIds: [threadA, threadB],
      });
      expect(yield* use(noteChildSpawned(env, project, threadA, threadB))).toMatchObject({
        liveThreadIds: [threadA, threadB],
      });
    }),
  );

  it.effect("reads a browser blob that uses selectedForMasterIds", () =>
    Effect.gen(function* () {
      const records = new Map<string, string>();
      records.set(
        missionControlStorageKey(env, project),
        JSON.stringify({
          liveThreadIds: [threadA],
          selectedForMasterIds: [threadA],
          masterThreadId: threadB,
          masterDockWidth: 400,
          masterDockCollapsed: true,
        }),
      );
      const store = makeMissionControlStore(memoryPersistence(records));
      expect(yield* provide(store)(readLiveThreadState(env, project))).toMatchObject({
        liveThreadIds: [threadA],
        selectedForMasterThreadIds: [threadA],
        masterThreadId: threadB,
      });
    }),
  );
});

describe("mission control supervision", () => {
  it.effect("runs two thread streams, drops one, and disposes the rest", () =>
    Effect.gen(function* () {
      const records = new Map<string, string>();
      const store = makeMissionControlStore(memoryPersistence(records));
      const use = provide(store);
      yield* use(setLiveThreads(env, project, [threadA, threadB]));

      const opens = yield* Queue.unbounded<{
        readonly threadId: ThreadId;
        readonly events: Queue.Queue<string>;
        readonly closed: Deferred.Deferred<void>;
      }>();
      const received = yield* Queue.unbounded<{
        readonly threadId: ThreadId;
        readonly event: string;
      }>();
      const connects = yield* Ref.make(0);
      const connect = (threadId: ThreadId) =>
        Stream.unwrap(
          Effect.gen(function* () {
            yield* Ref.update(connects, (count) => count + 1);
            const events = yield* Queue.unbounded<string>();
            const closed = yield* Deferred.make<void>();
            yield* Effect.acquireRelease(Queue.offer(opens, { threadId, events, closed }), () =>
              Deferred.succeed(closed, undefined),
            );
            return Stream.fromQueue(events);
          }),
        );
      const options = {
        environmentId: env,
        projectId: project,
        connect,
        handlers: {
          onEvent: (threadId: ThreadId, event: string) =>
            Queue.offer(received, { threadId, event }),
        },
      };

      const scope = yield* Scope.make();
      const scopeClosed = yield* Ref.make(false);
      const closeScope = Effect.gen(function* () {
        if (yield* Ref.getAndSet(scopeClosed, true)) return;
        yield* Scope.close(scope, Exit.void);
      });
      yield* Effect.addFinalizer(() => closeScope);

      const subscribe = subscribeLiveThreadStreams(options).pipe(
        Effect.provideService(MissionControlStore, store),
        Effect.scoped,
        Effect.forkIn(scope),
      );
      yield* subscribe;
      const first = yield* Queue.take(opens);
      const second = yield* Queue.take(opens);
      expect(yield* Ref.get(connects)).toBe(2);
      const byId = new Map([first, second].map((open) => [open.threadId, open]));
      expect([...byId.keys()].sort()).toEqual([threadA, threadB].sort());

      yield* subscribe;
      yield* flush;
      expect(yield* Ref.get(connects)).toBe(2);
      expect(Option.isNone(yield* Queue.poll(opens))).toBe(true);

      const streamA = byId.get(threadA);
      const streamB = byId.get(threadB);
      if (streamA === undefined || streamB === undefined) {
        return yield* Effect.die("missing live thread stream");
      }
      yield* Queue.offer(streamA.events, "from-a");
      yield* Queue.offer(streamB.events, "from-b");
      const delivered = [yield* Queue.take(received), yield* Queue.take(received)];
      expect(delivered).toEqual(
        expect.arrayContaining([
          { threadId: threadA, event: "from-a" },
          { threadId: threadB, event: "from-b" },
        ]),
      );

      yield* use(toggleLiveThread(env, project, threadA));
      yield* Deferred.await(streamA.closed);
      expect(Option.isNone(yield* Deferred.poll(streamB.closed))).toBe(true);
      yield* Queue.offer(streamA.events, "late-a");
      yield* Queue.offer(streamB.events, "late-b");
      expect(yield* Queue.take(received)).toEqual({ threadId: threadB, event: "late-b" });
      yield* flush;
      expect(Option.isNone(yield* Queue.poll(received))).toBe(true);

      expect(yield* use(noteChildSpawned(env, project, threadB, threadC))).toMatchObject({
        liveThreadIds: [threadB, threadC],
      });
      const child = yield* Queue.take(opens);
      expect(child.threadId).toBe(threadC);
      expect(yield* use(noteChildSpawned(env, project, threadA, threadD))).toMatchObject({
        liveThreadIds: [threadB, threadC],
      });
      yield* flush;
      expect(Option.isNone(yield* Queue.poll(opens))).toBe(true);

      const unrelatedClosed = yield* Deferred.make<void>();
      yield* Stream.unwrap(
        Effect.gen(function* () {
          const events = yield* Queue.unbounded<string>();
          yield* Effect.acquireRelease(Effect.void, () =>
            Deferred.succeed(unrelatedClosed, undefined),
          );
          return Stream.fromQueue(events);
        }),
      ).pipe(Stream.runDrain, Effect.forkChild);

      yield* closeScope;
      yield* Deferred.await(streamB.closed);
      yield* Deferred.await(child.closed);
      expect(Option.isNone(yield* Deferred.poll(unrelatedClosed))).toBe(true);
    }),
  );
});
