import * as Schema from "effect/Schema";

import { NonNegativeInt, PositiveInt, TrimmedNonEmptyString } from "./baseSchemas.ts";

export const DESKTOP_PROTOCOL_VERSION = 1 as const;

export const DesktopSessionMode = Schema.Literals(["lockedDisplay", "sharedOverlay"]);
export type DesktopSessionMode = typeof DesktopSessionMode.Type;

export const DesktopActionKind = Schema.Literals([
  "move",
  "click",
  "doubleClick",
  "rightClick",
  "drag",
  "scroll",
  "type",
  "keyPress",
  "wait",
]);
export type DesktopActionKind = typeof DesktopActionKind.Type;

const POINT_KINDS = new Set<DesktopActionKind>([
  "move",
  "click",
  "doubleClick",
  "rightClick",
  "drag",
  "scroll",
]);

export const DesktopAction = Schema.Struct({
  kind: DesktopActionKind,
  x: Schema.optionalKey(Schema.Int),
  y: Schema.optionalKey(Schema.Int),
  x2: Schema.optionalKey(Schema.Int),
  y2: Schema.optionalKey(Schema.Int),
  scrollX: Schema.optionalKey(Schema.Int),
  scrollY: Schema.optionalKey(Schema.Int),
  text: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(4096))),
  key: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(64))),
  /** Gap before this action. The worker clamps a pointer action to 15–50ms. A wait may be longer. */
  delayMs: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 2000 }))),
}).check(
  Schema.makeFilter(
    (action) => {
      if (POINT_KINDS.has(action.kind) && (action.x === undefined || action.y === undefined)) {
        return false;
      }
      if (action.kind === "drag" && (action.x2 === undefined || action.y2 === undefined)) {
        return false;
      }
      if (action.kind === "type" && (action.text === undefined || action.text.length === 0)) {
        return false;
      }
      if (action.kind === "keyPress" && (action.key === undefined || action.key.length === 0)) {
        return false;
      }
      return true;
    },
    { expected: "a complete desktop action" },
  ),
);
export type DesktopAction = typeof DesktopAction.Type;

export const DesktopDisplay = Schema.Struct({
  id: TrimmedNonEmptyString,
  name: Schema.String,
  x: Schema.Int,
  y: Schema.Int,
  width: PositiveInt,
  height: PositiveInt,
  isPrimary: Schema.Boolean,
  scaleFactor: Schema.Number,
});
export type DesktopDisplay = typeof DesktopDisplay.Type;

export const DesktopCursorOverlay = Schema.NullOr(
  Schema.Struct({
    display: DesktopDisplay,
    x: Schema.Int,
    y: Schema.Int,
    paused: Schema.Boolean,
  }),
);
export type DesktopCursorOverlay = typeof DesktopCursorOverlay.Type;

export const DesktopListDisplaysResult = Schema.Struct({
  displays: Schema.Array(DesktopDisplay),
});
export type DesktopListDisplaysResult = typeof DesktopListDisplaysResult.Type;

export const DesktopStartSessionInput = Schema.Struct({
  displayId: TrimmedNonEmptyString,
  mode: DesktopSessionMode,
  liveFps: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 30, maximum: 60 }))),
  ruler: Schema.optionalKey(Schema.Boolean),
  controllingAgent: Schema.optionalKey(TrimmedNonEmptyString),
});
export type DesktopStartSessionInput = typeof DesktopStartSessionInput.Type;

export const DesktopSession = Schema.Struct({
  sessionId: TrimmedNonEmptyString,
  display: DesktopDisplay,
  mode: DesktopSessionMode,
  humanOverride: Schema.Boolean,
  controllingAgent: Schema.NullOr(TrimmedNonEmptyString),
});
export type DesktopSession = typeof DesktopSession.Type;

export const DesktopSessionRef = Schema.Struct({
  sessionId: TrimmedNonEmptyString,
});
export type DesktopSessionRef = typeof DesktopSessionRef.Type;

export const DesktopActBatchInput = Schema.Struct({
  sessionId: TrimmedNonEmptyString,
  actions: Schema.Array(DesktopAction).check(Schema.isMaxLength(64)),
});
export type DesktopActBatchInput = typeof DesktopActBatchInput.Type;

export const DesktopCaptureInput = Schema.Struct({
  sessionId: TrimmedNonEmptyString,
  purpose: Schema.Literals(["live", "agent"]),
});
export type DesktopCaptureInput = typeof DesktopCaptureInput.Type;

export const DesktopSetHumanOverrideInput = Schema.Struct({
  sessionId: TrimmedNonEmptyString,
  enabled: Schema.Boolean,
});
export type DesktopSetHumanOverrideInput = typeof DesktopSetHumanOverrideInput.Type;

export const DesktopFrame = Schema.Struct({
  sessionId: TrimmedNonEmptyString,
  displayId: TrimmedNonEmptyString,
  width: NonNegativeInt,
  height: NonNegativeInt,
  displayWidth: PositiveInt,
  displayHeight: PositiveInt,
  cursorX: Schema.Int,
  cursorY: Schema.Int,
  humanOverride: Schema.Boolean,
  skipped: Schema.Boolean,
  tileHash: Schema.String,
  mimeType: Schema.Literals(["image/jpeg"]),
  /** Empty when `skipped` is true. The client keeps the previous image. */
  imageBase64: Schema.String,
  activeWindowTitle: Schema.NullOr(Schema.String),
  capturedAtMs: NonNegativeInt,
});
export type DesktopFrame = typeof DesktopFrame.Type;

export const DesktopCursorEvent = Schema.Struct({
  sessionId: TrimmedNonEmptyString,
  x: Schema.Int,
  y: Schema.Int,
  humanOverride: Schema.Boolean,
  reason: Schema.Literals(["pointer", "escape"]),
});
export type DesktopCursorEvent = typeof DesktopCursorEvent.Type;

export const DesktopSubscribeFramesInput = DesktopSessionRef;
export type DesktopSubscribeFramesInput = typeof DesktopSubscribeFramesInput.Type;

export class DesktopSessionError extends Schema.TaggedError<DesktopSessionError>()(
  "DesktopSessionError",
  {
    code: Schema.Literals([
      "worker_unavailable",
      "bad_version",
      "no_session",
      "out_of_display",
      "human_override",
      "capture_failed",
      "input_failed",
      "bad_request",
    ]),
    message: Schema.String,
  },
) {}
