/**
 * Sessions over one warm desktop worker.
 * RPC and MCP share this service. A missing binary is a typed error, not a fake frame.
 */

import {
  DesktopSessionError,
  type DesktopActBatchInput,
  type DesktopCaptureInput,
  type DesktopCursorEvent,
  type DesktopDisplay,
  type DesktopFrame,
  type DesktopListDisplaysResult,
  type DesktopSession,
  type DesktopSessionMode,
  type DesktopSessionRef,
  type DesktopSetHumanOverrideInput,
  type DesktopStartSessionInput,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import { ChildProcessSpawner } from "effect/process";

import { connectDesktopWorker, type DesktopWorkerConnection } from "./DesktopWorker.ts";
import type { RawDisplay, RawFrame, WorkerPush, WorkerRequest, WorkerSuccess } from "./protocol.ts";

const MODE_LOCKED = 0;
const MODE_SHARED = 1;

interface LiveSession {
  readonly sessionId: string;
  readonly numericId: number;
  readonly display: DesktopDisplay;
  readonly mode: DesktopSessionMode;
  readonly humanOverride: boolean;
  readonly controllingAgent: string | null;
  readonly liveFps: number;
  readonly ruler: boolean;
  readonly cursorX: number;
  readonly cursorY: number;
}

export class DesktopService extends Context.Service<
  DesktopService,
  {
    readonly listDisplays: Effect.Effect<DesktopListDisplaysResult, DesktopSessionError>;
    readonly startSession: (
      input: DesktopStartSessionInput,
    ) => Effect.Effect<DesktopSession, DesktopSessionError>;
    readonly stopSession: (
      input: DesktopSessionRef,
    ) => Effect.Effect<DesktopSessionRef, DesktopSessionError>;
    readonly actBatch: (
      input: DesktopActBatchInput,
    ) => Effect.Effect<DesktopFrame, DesktopSessionError>;
    readonly captureFrame: (
      input: DesktopCaptureInput,
    ) => Effect.Effect<DesktopFrame, DesktopSessionError>;
    readonly setHumanOverride: (
      input: DesktopSetHumanOverrideInput,
    ) => Effect.Effect<{ readonly humanOverride: boolean }, DesktopSessionError>;
    readonly cursorEvents: (
      sessionId: string,
    ) => Stream.Stream<DesktopCursorEvent, DesktopSessionError>;
    readonly frames: (sessionId: string) => Stream.Stream<DesktopFrame, DesktopSessionError>;
    readonly observe: (input: {
      readonly sessionId?: string | undefined;
      readonly displayId?: string | undefined;
    }) => Effect.Effect<
      { readonly session: DesktopSession; readonly frame: DesktopFrame },
      DesktopSessionError
    >;
    readonly prepareSession: (input: {
      readonly sessionId?: string | undefined;
      readonly displayId?: string | undefined;
    }) => Effect.Effect<DesktopSession, DesktopSessionError>;
    readonly withImage: (frame: DesktopFrame) => Effect.Effect<DesktopFrame>;
  }
>()("t3/desktop/DesktopService") {}

const fail = (code: DesktopSessionError["code"], message: string) =>
  new DesktopSessionError({ code, message });

const toDisplay = (display: RawDisplay): DesktopDisplay => ({
  id: String(display.id),
  name: display.name,
  x: display.x,
  y: display.y,
  width: display.width,
  height: display.height,
  isPrimary: display.primary,
  scaleFactor: display.scaleX100 / 100,
});

const toFrame = (frame: RawFrame, capturedAtMs: number): DesktopFrame => ({
  sessionId: String(frame.sessionId),
  displayId: String(frame.displayId),
  width: frame.width,
  height: frame.height,
  displayWidth: frame.displayWidth,
  displayHeight: frame.displayHeight,
  cursorX: frame.cursorX,
  cursorY: frame.cursorY,
  humanOverride: frame.humanOverride,
  skipped: frame.skipped,
  tileHash: frame.tileHash.toString(),
  mimeType: "image/jpeg",
  imageBase64: Buffer.from(frame.jpeg).toString("base64"),
  activeWindowTitle: frame.windowTitle.length > 0 ? frame.windowTitle : null,
  capturedAtMs,
});

const numericId = (value: string, label: string) => {
  if (!/^\d+$/.test(value)) {
    return Effect.fail(
      fail("bad_request", `${label} is not a display id from desktop.listDisplays`),
    );
  }
  const id = Number(value);
  if (!Number.isSafeInteger(id) || id > 0xffff_ffff) {
    return Effect.fail(fail("bad_request", `${label} is out of range`));
  }
  return Effect.succeed(id);
};

const asSession = (session: LiveSession): DesktopSession => ({
  sessionId: session.sessionId,
  display: session.display,
  mode: session.mode,
  humanOverride: session.humanOverride,
  controllingAgent: session.controllingAgent,
});

interface SessionPick {
  readonly sessionId?: string | undefined;
  readonly displayId?: string | undefined;
}

export const makeDesktopService = Effect.fn("desktop.make")(function* (
  open: (
    onEvent: (event: WorkerPush) => void,
  ) => Effect.Effect<DesktopWorkerConnection, DesktopSessionError>,
) {
  const gate = yield* Semaphore.make(1);
  const connectionRef = yield* Ref.make<DesktopWorkerConnection | null>(null);
  const sessionRef = yield* Ref.make<LiveSession | null>(null);
  const cacheRef = yield* Ref.make<ReadonlyMap<string, string>>(new Map());
  const cursors = yield* PubSub.sliding<DesktopCursorEvent>({ capacity: 64, replay: 1 });
  const liveFrames = yield* PubSub.sliding<DesktopFrame>({ capacity: 1, replay: 1 });
  const subscribers = yield* Ref.make(0);
  const runFork = Effect.runForkWith(yield* Effect.context<never>());
  let acceptEvents: (event: WorkerPush) => void = () => undefined;

  const remember = (frame: DesktopFrame) =>
    frame.imageBase64.length === 0
      ? Effect.void
      : Ref.update(cacheRef, (cache) => {
          const next = new Map(cache);
          next.set(frame.sessionId, frame.imageBase64);
          return next;
        });

  const withSession = (sessionId: string, frame: DesktopFrame) =>
    Ref.update(sessionRef, (current) =>
      current !== null && current.sessionId === sessionId
        ? {
            ...current,
            humanOverride: frame.humanOverride,
            cursorX: frame.cursorX,
            cursorY: frame.cursorY,
          }
        : current,
    );

  acceptEvents = (event) => {
    if (event._tag === "Cursor") {
      const cursor: DesktopCursorEvent = {
        sessionId: String(event.sessionId),
        x: event.x,
        y: event.y,
        humanOverride: event.humanOverride,
        reason: event.reason === 1 ? "escape" : "pointer",
      };
      runFork(
        Effect.all(
          [
            Ref.update(sessionRef, (current) =>
              current !== null && current.sessionId === cursor.sessionId
                ? {
                    ...current,
                    humanOverride: cursor.humanOverride,
                    cursorX: cursor.x,
                    cursorY: cursor.y,
                  }
                : current,
            ),
            PubSub.publish(cursors, cursor),
          ],
          { discard: true },
        ),
      );
      return;
    }
    runFork(
      Clock.currentTimeMillis.pipe(
        Effect.flatMap((capturedAtMs) => {
          const frame = toFrame(event.frame, capturedAtMs);
          return Effect.all(
            [withSession(frame.sessionId, frame), PubSub.publish(liveFrames, frame)],
            { discard: true },
          );
        }),
      ),
    );
  };

  const drop = (error: DesktopSessionError) =>
    Ref.get(connectionRef).pipe(
      Effect.flatMap((current) => (current === null ? Effect.void : current.close)),
      Effect.andThen(Ref.set(connectionRef, null)),
      Effect.andThen(Effect.fail(error)),
    );

  const worker = gate.withPermits(1)(
    Effect.gen(function* () {
      const current = yield* Ref.get(connectionRef);
      if (current) return current;
      const next = yield* open(acceptEvents);
      yield* Ref.set(connectionRef, next);
      return next;
    }),
  );

  const call = Effect.fn("desktop.call")(function* <T extends WorkerSuccess["_tag"]>(
    request: WorkerRequest,
    tag: T,
  ): Effect.fn.Return<Extract<WorkerSuccess, { readonly _tag: T }>, DesktopSessionError> {
    const connection = yield* worker.pipe(
      Effect.catchTags({
        DesktopSessionError: (error) =>
          error.code === "worker_unavailable" ? drop(error) : Effect.fail(error),
      }),
    );
    const message = yield* connection.request(request).pipe(
      Effect.catchTags({
        DesktopSessionError: (error) =>
          error.code === "worker_unavailable" ? drop(error) : Effect.fail(error),
      }),
    );
    if (message._tag !== tag) {
      return yield* fail("bad_request", `desktop worker replied ${message._tag}`);
    }
    return message as Extract<WorkerSuccess, { readonly _tag: T }>;
  });

  const requireSession = Effect.fn("desktop.requireSession")(function* (sessionId: string) {
    const current = yield* Ref.get(sessionRef);
    if (current === null || current.sessionId !== sessionId) {
      return yield* fail("no_session", "No desktop session is running with that id.");
    }
    return current;
  });

  const listDisplays: DesktopService["Service"]["listDisplays"] = Effect.gen(function* () {
    const listed = yield* call({ _tag: "List" }, "Displays");
    return { displays: listed.displays.map(toDisplay) };
  });

  const lockDisplay = Effect.fn("desktop.lockDisplay")(function* (
    display: DesktopDisplay,
    mode: DesktopSessionMode,
    liveFps: number,
    ruler: boolean,
    controllingAgent: string | null,
  ) {
    const displayId = yield* numericId(display.id, "displayId");
    const started = yield* call(
      {
        _tag: "Start",
        displayId,
        mode: mode === "sharedOverlay" ? MODE_SHARED : MODE_LOCKED,
        liveFps: 0,
        ruler,
      },
      "Started",
    );
    const session: LiveSession = {
      sessionId: String(started.sessionId),
      numericId: started.sessionId,
      display: toDisplay(started.display),
      mode,
      humanOverride: false,
      controllingAgent,
      liveFps,
      ruler,
      cursorX: 0,
      cursorY: 0,
    };
    yield* Ref.set(sessionRef, session);
    yield* Ref.set(cacheRef, new Map());
    return asSession(session);
  });

  const startSession = Effect.fn("desktop.startSession")(function* (
    input: DesktopStartSessionInput,
  ) {
    const displayId = yield* numericId(input.displayId, "displayId");
    const listed = yield* call({ _tag: "List" }, "Displays");
    const display = listed.displays.find((entry) => entry.id === displayId);
    if (display === undefined) {
      return yield* fail("bad_request", `Display ${input.displayId} is not attached.`);
    }
    return yield* lockDisplay(
      toDisplay(display),
      input.mode,
      input.liveFps ?? 30,
      input.ruler ?? true,
      input.controllingAgent ?? null,
    );
  });

  const ensureSession = Effect.fn("desktop.ensureSession")(function* (input: SessionPick) {
    const current = yield* Ref.get(sessionRef);
    if (input.sessionId !== undefined) {
      if (current === null || current.sessionId !== input.sessionId) {
        return yield* fail("no_session", "No desktop session is running with that id.");
      }
      if (input.displayId !== undefined && current.display.id !== input.displayId) {
        return yield* fail("bad_request", "That session is locked to a different display.");
      }
      return current;
    }
    if (current && (input.displayId === undefined || current.display.id === input.displayId)) {
      return current;
    }
    const listed = yield* listDisplays;
    const display =
      (input.displayId === undefined
        ? undefined
        : listed.displays.find((entry) => entry.id === input.displayId)) ??
      listed.displays.find((entry) => entry.isPrimary) ??
      listed.displays[0];
    if (display === undefined) {
      return yield* fail("capture_failed", "No display is available.");
    }
    if (input.displayId !== undefined && display.id !== input.displayId) {
      return yield* fail("bad_request", `Display ${input.displayId} is not attached.`);
    }
    yield* lockDisplay(display, "lockedDisplay", 30, true, null);
    const started = yield* Ref.get(sessionRef);
    if (started === null) return yield* fail("no_session", "Desktop session did not start.");
    return started;
  });

  const stopSession = Effect.fn("desktop.stopSession")(function* (input: DesktopSessionRef) {
    const session = yield* requireSession(input.sessionId);
    yield* call({ _tag: "Stop", sessionId: session.numericId }, "Stopped");
    yield* Ref.set(sessionRef, null);
    yield* Ref.set(cacheRef, new Map());
    return { sessionId: input.sessionId };
  });

  const capture = Effect.fn("desktop.capture")(function* (session: LiveSession, purpose: 0 | 1) {
    const captured = yield* call(
      { _tag: "Capture", sessionId: session.numericId, purpose },
      "Frame",
    );
    const frame = toFrame(captured.frame, yield* Clock.currentTimeMillis);
    if (purpose === 1) yield* remember(frame);
    yield* withSession(frame.sessionId, frame);
    return frame;
  });

  const captureFrame = Effect.fn("desktop.captureFrame")(function* (input: DesktopCaptureInput) {
    const session = yield* requireSession(input.sessionId);
    return yield* capture(session, input.purpose === "agent" ? 1 : 0);
  });

  const actBatch = Effect.fn("desktop.actBatch")(function* (input: DesktopActBatchInput) {
    const session = yield* requireSession(input.sessionId);
    const acted = yield* call(
      { _tag: "Act", sessionId: session.numericId, actions: input.actions },
      "Frame",
    );
    const frame = toFrame(acted.frame, yield* Clock.currentTimeMillis);
    yield* remember(frame);
    yield* withSession(frame.sessionId, frame);
    return frame;
  });

  const setHumanOverride = Effect.fn("desktop.setHumanOverride")(function* (
    input: DesktopSetHumanOverrideInput,
  ) {
    const session = yield* requireSession(input.sessionId);
    const result = yield* call(
      { _tag: "Override", sessionId: session.numericId, enabled: input.enabled },
      "Override",
    );
    yield* Ref.update(sessionRef, (current) =>
      current !== null && current.sessionId === input.sessionId
        ? { ...current, humanOverride: result.humanOverride }
        : current,
    );
    const updated = (yield* Ref.get(sessionRef)) ?? session;
    const cursor: DesktopCursorEvent = {
      sessionId: input.sessionId,
      x: updated.cursorX,
      y: updated.cursorY,
      humanOverride: result.humanOverride,
      reason: "pointer",
    };
    yield* PubSub.publish(cursors, cursor);
    return { humanOverride: result.humanOverride };
  });

  const cursorEvents = (sessionId: string) =>
    Stream.unwrap(
      requireSession(sessionId).pipe(
        Effect.map(() =>
          Stream.fromPubSub(cursors).pipe(Stream.filter((event) => event.sessionId === sessionId)),
        ),
      ),
    );

  const unsubscribe = Effect.gen(function* () {
    const left = yield* Ref.updateAndGet(subscribers, (value) => Math.max(0, value - 1));
    if (left > 0) return;
    const current = yield* Ref.get(sessionRef);
    if (current === null) return;
    yield* call(
      { _tag: "Subscribe", sessionId: current.numericId, enabled: false, fps: 0 },
      "Subscribed",
    ).pipe(Effect.ignore);
  });

  const frames = (sessionId: string) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const session = yield* requireSession(sessionId);
        const count = yield* Ref.updateAndGet(subscribers, (value) => value + 1);
        if (count === 1) {
          const subscribed = yield* Effect.result(
            call(
              {
                _tag: "Subscribe",
                sessionId: session.numericId,
                enabled: true,
                fps: session.liveFps,
              },
              "Subscribed",
            ),
          );
          if (Result.isFailure(subscribed)) {
            yield* Ref.update(subscribers, (value) => Math.max(0, value - 1));
            return yield* subscribed.failure;
          }
        }
        return Stream.fromPubSub(liveFrames).pipe(
          Stream.filter((frame) => frame.sessionId === sessionId),
          Stream.ensuring(unsubscribe),
        );
      }),
    );

  const withCachedImage = Effect.fn("desktop.withImage")(function* (frame: DesktopFrame) {
    if (frame.imageBase64.length > 0) return frame;
    const cached = (yield* Ref.get(cacheRef)).get(frame.sessionId);
    return cached === undefined ? frame : { ...frame, imageBase64: cached };
  });

  const observe = Effect.fn("desktop.observe")(function* (input: SessionPick) {
    const session = yield* ensureSession(input);
    const frame = yield* withCachedImage(yield* capture(session, 1));
    const current = (yield* Ref.get(sessionRef)) ?? session;
    return { session: asSession(current), frame };
  });

  const prepareSession = Effect.fn("desktop.prepareSession")(function* (input: SessionPick) {
    return asSession(yield* ensureSession(input));
  });

  yield* Effect.addFinalizer(() =>
    Ref.get(connectionRef).pipe(
      Effect.flatMap((current) => (current === null ? Effect.void : current.close)),
      Effect.ignore,
    ),
  );

  return DesktopService.of({
    listDisplays,
    startSession,
    stopSession,
    actBatch,
    captureFrame,
    setHumanOverride,
    cursorEvents,
    frames,
    observe,
    prepareSession,
    withImage: withCachedImage,
  });
});

const makeLive = Effect.fn("desktop.makeLive")(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const scope = yield* Effect.scope;
  const override = Option.getOrUndefined(
    yield* Config.String("T3CODE_DESKTOP_WORKER_PATH").pipe(Config.option),
  );
  const open = Effect.fn("desktop.openPrepared")(function* (onEvent: (event: WorkerPush) => void) {
    return yield* connectDesktopWorker(override, onEvent).pipe(
      Effect.provideService(Scope.Scope, scope),
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    );
  });
  return yield* makeDesktopService(open);
});

export const layer = Layer.effect(DesktopService, makeLive());
