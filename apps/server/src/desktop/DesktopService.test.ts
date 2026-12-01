import { assert, describe, it } from "@effect/vitest";
import { DesktopSessionError } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Option from "effect/Option";

const isDesktopSessionError = Schema.is(DesktopSessionError);

import { makeDesktopService } from "./DesktopService.ts";
import type { DesktopWorkerConnection } from "./DesktopWorker.ts";
import type { RawDisplay, RawFrame, WorkerPush, WorkerRequest, WorkerSuccess } from "./protocol.ts";

const display: RawDisplay = {
  id: 1,
  x: 100,
  y: 200,
  width: 640,
  height: 480,
  scaleX100: 150,
  primary: true,
  name: "Secondary",
};

const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xd9]);

const frame = (skipped: boolean): RawFrame => ({
  sessionId: 1,
  displayId: 1,
  width: 80,
  height: 40,
  displayWidth: 640,
  displayHeight: 480,
  cursorX: 3,
  cursorY: 4,
  humanOverride: false,
  skipped,
  tileHash: 11n,
  jpeg: skipped ? new Uint8Array() : jpeg,
  windowTitle: "Editor",
});

const scripted = (
  calls: WorkerRequest[],
  reply: (request: WorkerRequest) => WorkerSuccess | DesktopSessionError,
) => {
  const connection: DesktopWorkerConnection = {
    request: (request) => {
      calls.push(request);
      const answered = reply(request);
      return isDesktopSessionError(answered) ? Effect.fail(answered) : Effect.succeed(answered);
    },
    close: Effect.void,
  };
  return connection;
};

describe("DesktopService", () => {
  it.effect(
    "replays the latest live frame to a late viewer and stops capture when each viewer leaves",
    () =>
      Effect.gen(function* () {
        const calls: WorkerRequest[] = [];
        let first = true;
        const desktop = yield* makeDesktopService((push: (event: WorkerPush) => void) =>
          Effect.succeed(
            scripted(calls, (request) => {
              if (request._tag === "List") return { _tag: "Displays", displays: [display] };
              if (request._tag === "Start") return { _tag: "Started", sessionId: 1, display };
              if (request._tag === "Subscribe") {
                if (request.enabled && first) {
                  first = false;
                  push({ _tag: "Live", frame: frame(false) });
                }
                return { _tag: "Subscribed", enabled: request.enabled };
              }
              return new DesktopSessionError({ code: "bad_request", message: request._tag });
            }),
          ),
        );
        const session = yield* desktop.prepareSession({});
        const initial = yield* Stream.runHead(desktop.frames(session.sessionId));
        const replayed = yield* Stream.runHead(desktop.frames(session.sessionId));
        assert.equal(Option.getOrThrow(initial).imageBase64, Buffer.from(jpeg).toString("base64"));
        assert.deepEqual(replayed, initial);
        assert.deepEqual(
          calls.filter((call) => call._tag === "Subscribe").map((call) => call.enabled),
          [true, false, true, false],
        );
      }).pipe(Effect.scoped),
  );
  it.effect(
    "locks the primary display and returns a cached frame when the next capture is unchanged",
    () =>
      Effect.gen(function* () {
        const calls: WorkerRequest[] = [];
        let captures = 0;
        const open = () =>
          Effect.succeed(
            scripted(calls, (request) => {
              if (request._tag === "List") return { _tag: "Displays", displays: [display] };
              if (request._tag === "Start") return { _tag: "Started", sessionId: 1, display };
              if (request._tag === "Capture" && request.purpose === 0)
                return {
                  _tag: "Frame",
                  frame: { ...frame(false), width: 160, jpeg: new Uint8Array([9, 8, 7]) },
                };
              if (request._tag === "Capture")
                return { _tag: "Frame", frame: frame(captures++ > 0) };
              return new DesktopSessionError({ code: "bad_request", message: request._tag });
            }),
          );
        const desktop = yield* makeDesktopService(open);
        const first = yield* desktop.observe({});
        assert.equal(first.session.display.id, "1");
        assert.equal(first.session.display.scaleFactor, 1.5);
        assert.equal(first.session.display.x, 100);
        assert.equal(first.frame.activeWindowTitle, "Editor");
        assert.equal(first.frame.imageBase64.length > 0, true);
        yield* desktop.captureFrame({ sessionId: first.session.sessionId, purpose: "live" });
        const second = yield* desktop.observe({ sessionId: first.session.sessionId });
        assert.equal(second.frame.skipped, true);
        assert.equal(second.frame.imageBase64, first.frame.imageBase64);
        assert.deepEqual(
          calls.map((call) => call._tag),
          ["List", "Start", "Capture", "Capture", "Capture"],
        );
        const started = calls[1];
        assert.ok(started && started._tag === "Start");
        assert.equal(started.mode, 0);
        assert.equal(started.ruler, true);
        assert.equal(started.liveFps, 0);
      }).pipe(Effect.scoped),
  );

  it.effect("reports human override and does not invent a success frame", () =>
    Effect.gen(function* () {
      const calls: WorkerRequest[] = [];
      const open = () =>
        Effect.succeed(
          scripted(calls, (request) => {
            if (request._tag === "List") return { _tag: "Displays", displays: [display] };
            if (request._tag === "Start") return { _tag: "Started", sessionId: 1, display };
            if (request._tag === "Act") {
              return new DesktopSessionError({ code: "human_override", message: "paused" });
            }
            return new DesktopSessionError({ code: "bad_request", message: request._tag });
          }),
        );
      const desktop = yield* makeDesktopService(open);
      const session = yield* desktop.prepareSession({});
      const error = yield* desktop
        .actBatch({ sessionId: session.sessionId, actions: [{ kind: "click", x: 1, y: 2 }] })
        .pipe(Effect.flip);
      assert.equal(error.code, "human_override");
      const acted = calls.find((call) => call._tag === "Act");
      assert.ok(acted && acted._tag === "Act");
      assert.equal(acted.actions[0]?.kind, "click");
      assert.equal(acted.actions[0]?.x, 1);
    }).pipe(Effect.scoped),
  );
});
