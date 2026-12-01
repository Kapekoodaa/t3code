/**
 * One warm desktop-worker process and its named pipe.
 * The listener comes up after capture boots, so connect retries.
 */

import * as NodeNet from "node:net";
import { DesktopSessionError } from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import type { ChildProcessHandle } from "effect/process/ChildProcessSpawner";
import * as HostProcess from "@t3tools/shared/HostProcess";

import {
  decodeBody,
  encodeRequest,
  PROTOCOL_VERSION,
  ProtocolError,
  takeFrames,
  type WorkerPush,
  type WorkerRequest,
  type WorkerSuccess,
} from "./protocol.ts";

const CONNECT_ATTEMPTS = 50;
const CONNECT_GAP_MS = 20;

export interface DesktopWorkerConnection {
  readonly request: (request: WorkerRequest) => Effect.Effect<WorkerSuccess, DesktopSessionError>;
  readonly close: Effect.Effect<void>;
}

const isDesktopSessionError = Schema.is(DesktopSessionError);

const unavailable = (message: string) =>
  new DesktopSessionError({ code: "worker_unavailable", message });

const badRequest = (message: string) => new DesktopSessionError({ code: "bad_request", message });

const textOf = (cause: unknown): string => {
  if (typeof cause === "string") return cause;
  if (cause instanceof Error) return cause.message;
  if (typeof cause === "object" && cause !== null && "message" in cause) {
    const message = cause.message;
    if (typeof message === "string" && message.length > 0) return message;
  }
  return "desktop worker failed";
};

const executableName = (platform: NodeJS.Platform) =>
  platform === "win32" ? "t3-desktop-worker.exe" : "t3-desktop-worker";

function expectedTag(request: WorkerRequest): WorkerSuccess["_tag"] {
  switch (request._tag) {
    case "Hello":
      return "Hello";
    case "List":
      return "Displays";
    case "Start":
      return "Started";
    case "Stop":
      return "Stopped";
    case "Act":
    case "Capture":
      return "Frame";
    case "Override":
      return "Override";
    case "Subscribe":
      return "Subscribed";
  }
}

const timeoutFor = (request: WorkerRequest): Duration.Duration => {
  if (request._tag !== "Act") return Duration.seconds(10);
  const waits = request.actions.reduce((total, action) => total + (action.delayMs ?? 0), 0);
  return Duration.millis(Math.min(150_000, 5_000 + waits + request.actions.length * 50));
};

const connectSocket = (pipePath: string) =>
  Effect.callback<NodeNet.Socket, DesktopSessionError>((resume) => {
    const socket = NodeNet.createConnection(pipePath);
    const fail = (error: Error) => {
      socket.removeListener("connect", ready);
      socket.destroy();
      resume(Effect.fail(unavailable(error.message)));
    };
    const ready = () => {
      socket.removeListener("error", fail);
      resume(Effect.succeed(socket));
    };
    socket.once("error", fail);
    socket.once("connect", ready);
    return Effect.sync(() => {
      socket.removeListener("error", fail);
      socket.removeListener("connect", ready);
      if (!socket.destroyed) socket.destroy();
    });
  });

const connectWhenListening = Effect.fn("desktop.connectPipe")(function* (pipePath: string) {
  let last = "pipe is not listening";
  for (let attempt = 0; attempt < CONNECT_ATTEMPTS; attempt += 1) {
    const connected = yield* Effect.result(connectSocket(pipePath));
    if (connected._tag === "Success") return connected.success;
    last = connected.failure.message;
    yield* Effect.sleep(Duration.millis(CONNECT_GAP_MS));
  }
  return yield* unavailable(last);
});

const findBinary = Effect.fn("desktop.findBinary")(function* (override: string | undefined) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const executablePath = yield* HostProcess.ExecutablePath;
  const name = executableName(platform);
  const roots = [
    path.resolve(import.meta.dirname, "../../../../native/desktop-worker"),
    path.resolve(import.meta.dirname, "../../../native/desktop-worker"),
  ];
  const candidates = [
    ...(override === undefined ? [] : [override]),
    path.resolve(
      path.dirname(executablePath),
      platform === "darwin" ? "../Resources" : "resources",
      "desktop-worker",
      name,
    ),
    ...roots.flatMap((root) => [
      path.join(root, "target", "release", name),
      path.join(root, "target", "debug", name),
    ]),
    path.resolve(import.meta.dirname, "desktop-worker", name),
    path.resolve(import.meta.dirname, "../desktop-worker", name),
  ];
  for (const candidate of candidates) {
    const exists = yield* fileSystem.exists(candidate).pipe(Effect.orElseSucceed(() => false));
    if (exists) return candidate;
  }
  return null;
});

const readAnnounce = Effect.fn("desktop.readAnnounce")(function* (child: ChildProcessHandle) {
  const announced = yield* Deferred.make<string>();
  const stderrText = yield* Ref.make("");
  yield* child.stderr.pipe(
    Stream.decodeText(),
    Stream.runForEach((chunk) =>
      Ref.update(stderrText, (current) => (current + chunk).slice(-2_000)),
    ),
    Effect.ignore,
    Effect.forkScoped,
  );
  yield* child.stdout.pipe(
    Stream.decodeText(),
    Stream.splitLines,
    Stream.map((line) => line.trim()),
    Stream.filter((line) => line.startsWith("pipe:")),
    Stream.runForEach((line) =>
      Deferred.succeed(announced, line.slice("pipe:".length)).pipe(Effect.ignore),
    ),
    Effect.ignore,
    Effect.forkScoped,
  );
  const exited = child.exitCode.pipe(
    Effect.ignore,
    Effect.andThen(
      Ref.get(stderrText).pipe(
        Effect.flatMap((stderr) =>
          Effect.fail(
            unavailable(stderr.trim() || "desktop worker exited before the pipe was ready"),
          ),
        ),
      ),
    ),
  );
  return yield* Deferred.await(announced).pipe(
    Effect.raceFirst(exited),
    Effect.timeoutOption(Duration.seconds(15)),
    Effect.flatMap(
      Option.match({
        onNone: () =>
          Ref.get(stderrText).pipe(
            Effect.flatMap((stderr) =>
              Effect.fail(unavailable(stderr.trim() || "desktop worker did not announce its pipe")),
            ),
          ),
        onSome: Effect.succeed,
      }),
    ),
  );
});

export const connectDesktopWorker = Effect.fn("desktop.connectWorker")(function* (
  override: string | undefined,
  onEvent: (event: WorkerPush) => void,
) {
  const binaryPath = yield* findBinary(override);
  if (binaryPath === null) {
    return yield* unavailable(
      "The desktop worker binary is not built. Run cargo build --manifest-path native/desktop-worker/Cargo.toml --bin t3-desktop-worker.",
    );
  }
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const command = ChildProcess.make(binaryPath, [], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    windowsHide: true,
  });
  const child = yield* spawner
    .spawn(command)
    .pipe(Effect.mapError((cause) => unavailable(textOf(cause))));
  const release = child.kill().pipe(Effect.ignore);
  const pipePath = yield* readAnnounce(child).pipe(Effect.onError(() => release));
  const socket = yield* connectWhenListening(pipePath).pipe(Effect.onError(() => release));

  let buffer = Buffer.alloc(0);
  let nextId = 1;
  const pending = new Map<
    number,
    {
      readonly expect: WorkerSuccess["_tag"];
      readonly finish: (effect: Effect.Effect<WorkerSuccess, DesktopSessionError>) => void;
    }
  >();

  const failAll = (error: DesktopSessionError) => {
    for (const waiter of pending.values()) waiter.finish(Effect.fail(error));
    pending.clear();
  };

  const dispatch = (opcode: number, body: Buffer) => {
    let decoded: ReturnType<typeof decodeBody>;
    try {
      decoded = decodeBody(opcode, body);
    } catch (cause) {
      if (cause instanceof ProtocolError) failAll(badRequest(cause.message));
      return;
    }
    const requestId = decoded.requestId;
    const message = decoded.message;
    if (isDesktopSessionError(message)) {
      const waiter = pending.get(requestId);
      if (waiter) {
        pending.delete(requestId);
        waiter.finish(Effect.fail(message));
      }
      return;
    }
    if (message._tag === "Cursor" || message._tag === "Live") {
      onEvent(message);
      return;
    }
    const waiter = pending.get(requestId);
    if (!waiter) return;
    pending.delete(requestId);
    if (message._tag !== waiter.expect) {
      waiter.finish(
        Effect.fail(badRequest(`desktop worker replied ${message._tag} to ${waiter.expect}`)),
      );
      return;
    }
    if (message._tag === "Hello" && message.version !== PROTOCOL_VERSION) {
      waiter.finish(
        Effect.fail(
          new DesktopSessionError({ code: "bad_version", message: "protocol version mismatch" }),
        ),
      );
      return;
    }
    waiter.finish(Effect.succeed(message));
  };

  socket.on("data", (chunk: Buffer) => {
    buffer = Buffer.concat([buffer, chunk]);
    try {
      const taken = takeFrames(buffer);
      buffer = Buffer.from(taken.rest);
      for (const frame of taken.frames) dispatch(frame.opcode, frame.body);
    } catch (cause) {
      const message = cause instanceof ProtocolError ? cause.message : "bad desktop frame";
      failAll(badRequest(message));
      socket.destroy();
    }
  });
  socket.on("error", () => {
    failAll(unavailable("desktop worker pipe failed"));
  });
  socket.on("close", () => {
    failAll(unavailable("desktop worker disconnected"));
  });

  const close = Effect.sync(() => {
    socket.destroy();
  }).pipe(Effect.andThen(release));

  const request = (call: WorkerRequest) =>
    Effect.callback<WorkerSuccess, DesktopSessionError>((resume) => {
      if (socket.destroyed) {
        resume(Effect.fail(unavailable("desktop worker disconnected")));
        return Effect.void;
      }
      const id = nextId;
      nextId += 1;
      let settled = false;
      const finish = (effect: Effect.Effect<WorkerSuccess, DesktopSessionError>) => {
        if (settled) return;
        settled = true;
        pending.delete(id);
        resume(effect);
      };
      pending.set(id, { expect: expectedTag(call), finish });
      try {
        socket.write(encodeRequest(id, call));
      } catch (cause) {
        finish(Effect.fail(unavailable(textOf(cause))));
      }
      return Effect.sync(() => {
        settled = true;
        pending.delete(id);
      });
    }).pipe(
      Effect.timeoutOption(timeoutFor(call)),
      Effect.flatMap(
        Option.match({
          onNone: () => Effect.fail(unavailable("desktop worker timed out")),
          onSome: Effect.succeed,
        }),
      ),
    );

  const hello = yield* request({ _tag: "Hello" }).pipe(Effect.onError(() => close));
  if (hello._tag !== "Hello") {
    yield* close;
    return yield* badRequest("desktop worker hello failed");
  }

  return { request, close } satisfies DesktopWorkerConnection;
});
