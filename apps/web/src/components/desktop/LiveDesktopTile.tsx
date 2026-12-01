import { useAtom, useAtomValue } from "@effect/atom-react";
import {
  DesktopSessionError,
  type DesktopAction,
  type DesktopSession,
  type EnvironmentId,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Schema from "effect/Schema";
import { AsyncResult } from "effect/reactivity";
import { T, useGT, useMessages } from "gt-react";
import { useEffect, useRef, useState } from "react";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import {
  desktopAct,
  desktopCursors,
  desktopDisplays,
  desktopFrames,
  desktopOverride,
  desktopSessionAtom,
  desktopStart,
  desktopStop,
} from "../../state/desktop";
import { hostEnvironmentIdAtom } from "../../state/primaryEnvironment";
import { useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { desktopPoint } from "./desktopCoordinates";

const isDesktopSessionError = Schema.is(DesktopSessionError);

export function LiveDesktopTile({ environmentId }: { environmentId: EnvironmentId }) {
  const gt = useGT();
  const resolve = useMessages();
  const displays = useEnvironmentQuery(desktopDisplays({ environmentId, input: {} }), resolve);
  const [session, setSession] = useAtom(desktopSessionAtom(environmentId));
  const [displayId, setDisplayId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const allowed = useAtomValue(desktopStart.permissionAtom(environmentId));
  const start = useAtomCommand(desktopStart);
  const stop = useAtomCommand(desktopStop);
  const selected =
    displayId ??
    displays.data?.displays.find((display) => !display.isPrimary)?.id ??
    displays.data?.displays[0]?.id;
  const begin = async () => {
    if (!selected || busy) return;
    setBusy(true);
    const result = await start({
      environmentId,
      input: { displayId: selected, mode: "sharedOverlay", liveFps: 30, ruler: false },
    });
    if (result._tag === "Success") setSession(result.value);
    setBusy(false);
  };
  const end = async () => {
    if (!session || busy) return;
    setBusy(true);
    const result = await stop({ environmentId, input: { sessionId: session.sessionId } });
    const error = result._tag === "Failure" ? Cause.squash(result.cause) : null;
    if (result._tag === "Success" || (isDesktopSessionError(error) && error.code === "no_session"))
      setSession(null);
    setBusy(false);
  };
  return (
    <section className="flex min-w-0 flex-col gap-3 rounded-xl border bg-card p-4">
      <header className="flex flex-wrap items-center gap-3">
        <h2 className="mr-auto font-medium">
          <T>Live Desktop</T>
        </h2>
        <div className="w-56">
          <Select
            value={selected ?? null}
            onValueChange={setDisplayId}
            disabled={session !== null || busy}
          >
            <SelectTrigger aria-label={gt("Target display")}>
              <SelectValue placeholder={gt("Target display")}>
                {displays.data?.displays.find((display) => display.id === selected)?.name}
              </SelectValue>
            </SelectTrigger>
            <SelectPopup>
              {displays.data?.displays.map((display) => (
                <SelectItem key={display.id} value={display.id}>
                  {display.name} ({display.width} × {display.height})
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        </div>
        <Button
          disabled={!allowed || busy || (!session && !selected)}
          onClick={() => void (session ? end() : begin())}
        >
          {session ? <T>Stop desktop</T> : <T>Start desktop</T>}
        </Button>
      </header>
      {displays.error && !session ? (
        <p role="alert" className="text-sm text-destructive">
          {displays.error}
        </p>
      ) : null}
      {session ? (
        <DesktopStream key={session.sessionId} environmentId={environmentId} session={session} />
      ) : (
        <p className="p-8 text-center text-sm text-muted-foreground">
          <T>Choose a display and start a desktop session. Physical input pauses agent control.</T>
        </p>
      )}
    </section>
  );
}

function DesktopStream({
  environmentId,
  session,
}: {
  environmentId: EnvironmentId;
  session: DesktopSession;
}) {
  const gt = useGT();
  const canvas = useRef<HTMLCanvasElement>(null);
  const cursorMarker = useRef<HTMLDivElement>(null);
  const [telemetry, setTelemetry] = useState({ fps: 0, paused: session.humanOverride, title: "" });
  const [interactive, setInteractive] = useState(false);
  const [latency, setLatency] = useState<number | null>(null);
  const [streamError, setStreamError] = useState<string | null>(null);
  const hostId = useAtomValue(hostEnvironmentIdAtom);
  const allowed = useAtomValue(desktopAct.permissionAtom(environmentId));
  const act = useAtomCommand(desktopAct);
  const override = useAtomCommand(desktopOverride);
  const inputBusy = useRef(false);
  const pendingInput = useRef<DesktopAction[]>([]);
  const pointerStart = useRef<{ x: number; y: number } | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Synchronizes the canvas and native overlay with the scoped frame subscription.
  useEffect(() => {
    // The frame stream paints outside React; only telemetry enters component state once per second.
    let disposed = false;
    let decoding = false;
    let count = 0;
    let since = performance.now();
    const overlay =
      environmentId === hostId ? window.desktopBridge?.updateDesktopCursor : undefined;
    let hasCursorEvent = false;
    const updateCursor = (x: number, y: number, paused: boolean) => {
      const marker = cursorMarker.current;
      if (marker) {
        marker.style.left = `${(x / session.display.width) * 100}%`;
        marker.style.top = `${(y / session.display.height) * 100}%`;
        marker.hidden = x < 0 || y < 0 || x >= session.display.width || y >= session.display.height;
      }
      if (overlay) void overlay({ display: session.display, x, y, paused });
    };
    const unsubscribeCursor = appAtomRegistry.subscribe(
      desktopCursors({ environmentId, input: { sessionId: session.sessionId } }),
      (result) => {
        if (!AsyncResult.isSuccess(result)) return;
        const cursor = result.value;
        if (cursor.humanOverride) pendingInput.current = [];
        hasCursorEvent = true;
        setTelemetry((current) =>
          current.paused === cursor.humanOverride
            ? current
            : { ...current, paused: cursor.humanOverride },
        );
        updateCursor(cursor.x, cursor.y, cursor.humanOverride);
      },
    );
    const atom = desktopFrames({ environmentId, input: { sessionId: session.sessionId } });
    const unsubscribe = appAtomRegistry.subscribe(
      atom,
      (result) => {
        if (result._tag === "Failure") {
          setStreamError(
            gt("Desktop stream disconnected. Stop and restart the session to reconnect."),
          );
          return;
        }
        if (!AsyncResult.isSuccess(result)) return;
        const frame = result.value;
        const now = performance.now();
        count += 1;
        if (now - since >= 1000) {
          setTelemetry({
            fps: Math.round((count * 1000) / (now - since)),
            paused: frame.humanOverride,
            title: frame.activeWindowTitle ?? "",
          });
          count = 0;
          since = now;
        }
        if (!hasCursorEvent) updateCursor(frame.cursorX, frame.cursorY, frame.humanOverride);
        if (frame.skipped || !frame.imageBase64 || decoding) return;
        decoding = true;
        const bytes = Uint8Array.from(atob(frame.imageBase64), (char) => char.charCodeAt(0));
        void createImageBitmap(new Blob([bytes], { type: frame.mimeType })).then(
          (bitmap) => {
            const target = canvas.current;
            if (!disposed && target) {
              if (target.width !== bitmap.width) target.width = bitmap.width;
              if (target.height !== bitmap.height) target.height = bitmap.height;
              const context = target.getContext("2d");
              context?.drawImage(bitmap, 0, 0);
            }
            bitmap.close();
            decoding = false;
          },
          () => {
            decoding = false;
          },
        );
      },
      { immediate: true },
    );
    return () => {
      disposed = true;
      pendingInput.current = [];
      unsubscribe();
      unsubscribeCursor();
      if (overlay) void overlay(null);
    };
  }, [environmentId, session, hostId, gt]);

  const send = async (actions: readonly DesktopAction[]) => {
    if (!interactive || !allowed || telemetry.paused) return;
    pendingInput.current.push(...actions);
    if (inputBusy.current) return;
    inputBusy.current = true;
    while (pendingInput.current.length > 0) {
      const batch = pendingInput.current.splice(0, 64);
      const started = performance.now();
      const result = await act({
        environmentId,
        input: { sessionId: session.sessionId, actions: batch },
      });
      setLatency(Math.round(performance.now() - started));
      if (result._tag === "Failure") pendingInput.current = [];
    }
    inputBusy.current = false;
  };
  const togglePause = async () => {
    pendingInput.current = [];
    const result = await override({
      environmentId,
      input: { sessionId: session.sessionId, enabled: !telemetry.paused },
    });
    if (result._tag === "Success")
      setTelemetry((current) => ({ ...current, paused: result.value.humanOverride }));
  };
  return (
    <>
      <div className="flex flex-wrap items-center gap-3 text-xs text-muted-foreground">
        <span>{telemetry.fps} FPS</span>
        <span>
          {latency === null
            ? gt("No actions yet")
            : gt("Action round trip: {latency} ms", { latency })}
        </span>
        <span>{session.display.name}</span>
        <span>{session.controllingAgent ?? gt("Agent desktop")}</span>
        <span className="truncate">{telemetry.title}</span>
      </div>
      <div className="flex flex-wrap gap-2">
        <Button variant="outline" disabled={!allowed} onClick={() => void togglePause()}>
          {telemetry.paused ? <T>Resume agent</T> : <T>Pause / Take control</T>}
        </Button>
        <Button
          variant="outline"
          disabled={!allowed || telemetry.paused}
          aria-pressed={interactive}
          onClick={() => setInteractive(!interactive)}
        >
          <T>Manual interaction</T>
        </Button>
      </div>
      {streamError ? (
        <p role="alert" className="text-sm text-destructive">
          {streamError}
        </p>
      ) : null}
      <div className="relative overflow-hidden rounded-lg">
        <div
          ref={cursorMarker}
          aria-hidden="true"
          className="pointer-events-none absolute z-10 size-5 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-primary"
          hidden
        />
        <canvas
          ref={canvas}
          tabIndex={interactive ? 0 : -1}
          aria-label={gt("Live desktop display")}
          className="block h-auto w-full rounded-lg bg-black outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          width={session.display.width}
          height={session.display.height}
          onPointerDown={(event) => {
            if (!interactive || event.button !== 0) return;
            event.currentTarget.focus();
            event.currentTarget.setPointerCapture(event.pointerId);
            pointerStart.current = desktopPoint(
              event.clientX,
              event.clientY,
              event.currentTarget.getBoundingClientRect(),
              session.display,
            );
          }}
          onPointerCancel={() => {
            pointerStart.current = null;
          }}
          onPointerUp={(event) => {
            if (event.button !== 0) return;
            const point = desktopPoint(
              event.clientX,
              event.clientY,
              event.currentTarget.getBoundingClientRect(),
              session.display,
            );
            const start = pointerStart.current;
            pointerStart.current = null;
            if (!point || !start) return;
            if (Math.hypot(point.x - start.x, point.y - start.y) > 4)
              void send([{ kind: "drag", ...start, x2: point.x, y2: point.y }]);
            else void send([{ kind: "click", ...point }]);
          }}
          onWheel={(event) => {
            if (!interactive) return;
            const point = desktopPoint(
              event.clientX,
              event.clientY,
              event.currentTarget.getBoundingClientRect(),
              session.display,
            );
            if (point)
              void send([
                {
                  kind: "scroll",
                  ...point,
                  scrollX: Math.sign(event.deltaX) * 3,
                  scrollY: Math.sign(event.deltaY) * 3,
                },
              ]);
          }}
          onContextMenu={(event) => {
            if (!interactive) return;
            event.preventDefault();
            const point = desktopPoint(
              event.clientX,
              event.clientY,
              event.currentTarget.getBoundingClientRect(),
              session.display,
            );
            if (point) void send([{ kind: "rightClick", ...point }]);
          }}
          onKeyDown={(event) => {
            if (!interactive) return;
            event.preventDefault();
            if (event.key === "Escape") {
              pendingInput.current = [];
              void override({
                environmentId,
                input: { sessionId: session.sessionId, enabled: true },
              });
              return;
            }
            if (event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey)
              void send([{ kind: "type", text: event.key }]);
            else if (
              [
                "Enter",
                "Tab",
                "Backspace",
                "Delete",
                "ArrowUp",
                "ArrowDown",
                "ArrowLeft",
                "ArrowRight",
              ].includes(event.key)
            )
              void send([{ kind: "keyPress", key: event.key.replace("Arrow", "") }]);
          }}
        />
      </div>
    </>
  );
}
