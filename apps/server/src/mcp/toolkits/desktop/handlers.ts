import { DesktopSessionError, type DesktopFrame } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import * as DesktopService from "../../../desktop/DesktopService.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { DesktopActToolkit, DesktopObserveToolkit } from "./tools.ts";

const imageOf = (frame: DesktopFrame) => ({
  sessionId: frame.sessionId,
  displayId: frame.displayId,
  displayWidth: frame.displayWidth,
  displayHeight: frame.displayHeight,
  cursorX: frame.cursorX,
  cursorY: frame.cursorY,
  humanOverride: frame.humanOverride,
  activeWindowTitle: frame.activeWindowTitle,
  skipped: frame.skipped,
  screenshot: {
    mimeType: "image/jpeg" as const,
    data: frame.imageBase64,
    width: frame.width,
    height: frame.height,
  },
});

const requirePixels = (frame: DesktopFrame) =>
  frame.imageBase64.length > 0
    ? Effect.succeed(imageOf(frame))
    : Effect.fail(
        new DesktopSessionError({
          code: "capture_failed",
          message: "Desktop capture did not return a frame.",
        }),
      );

export const layerObserve = McpToolAccess.toLayer(DesktopObserveToolkit, {
  desktop_observe: McpToolAccess.readsAsCaller((input) =>
    Effect.gen(function* () {
      const desktop = yield* DesktopService.DesktopService;
      const { frame } = yield* desktop.observe(input);
      return yield* requirePixels(yield* desktop.withImage(frame));
    }),
  ),
});

export const layerAct = McpToolAccess.toLayer(DesktopActToolkit, {
  desktop_act_batch: McpToolAccess.writesEnvironment((input) =>
    Effect.gen(function* () {
      const desktop = yield* DesktopService.DesktopService;
      const session = yield* desktop.prepareSession({
        ...(input.sessionId === undefined ? {} : { sessionId: input.sessionId }),
        ...(input.displayId === undefined ? {} : { displayId: input.displayId }),
      });
      const frame = yield* desktop.actBatch({
        sessionId: session.sessionId,
        actions: input.actions,
      });
      return yield* requirePixels(yield* desktop.withImage(frame));
    }),
  ),
});
