import {
  DesktopAction,
  DesktopSessionError,
  OrchestratorMcpFailure,
  TrimmedNonEmptyString,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { McpSchema, Tool, Toolkit } from "effect/ai";

import * as DesktopService from "../../../desktop/DesktopService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";

const dependencies = [
  McpInvocationContext.McpInvocationContext,
  ThreadManagementService.ThreadManagementService,
  DesktopService.DesktopService,
];

const failure = Schema.Union([DesktopSessionError, OrchestratorMcpFailure]);

const sessionId = Schema.optional(
  TrimmedNonEmptyString.annotate({
    description:
      "Desktop session. Default: the running session, or a new lock on the primary display.",
  }),
);
const displayId = Schema.optional(
  TrimmedNonEmptyString.annotate({
    description: "Display id from a previous result. Default: the primary display.",
  }),
);

const screenshot = Schema.Struct({
  mimeType: Schema.Literal("image/jpeg"),
  data: Schema.String,
  width: Schema.Int,
  height: Schema.Int,
});

const DesktopObserveResult = Schema.Struct({
  sessionId: TrimmedNonEmptyString,
  displayId: TrimmedNonEmptyString,
  displayWidth: Schema.Int,
  displayHeight: Schema.Int,
  cursorX: Schema.Int,
  cursorY: Schema.Int,
  humanOverride: Schema.Boolean,
  activeWindowTitle: Schema.NullOr(Schema.String),
  skipped: Schema.Boolean,
  screenshot,
});

const DesktopObserveTool = Tool.make("desktop_observe", {
  description:
    "Capture this machine's desktop. Returns a JPEG, the display size, the cursor, and the active window title. x and y in later actions are local to that display, origin at its top left. Starts a locked session on the primary display when none is running.",
  parameters: Schema.Struct({ sessionId, displayId }),
  success: DesktopObserveResult,
  failure,
  dependencies,
})
  .annotate(Tool.Title, "Observe desktop")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const DesktopActBatchTool = Tool.make("desktop_act_batch", {
  description:
    "Run move, click, doubleClick, rightClick, drag, scroll, type, keyPress, and wait on the locked display in one call, then return the updated JPEG. Coordinates are local pixels. A physical mouse move or Esc pauses input until the user resumes.",
  parameters: Schema.Struct({
    sessionId,
    displayId,
    actions: Schema.Array(DesktopAction)
      .check(Schema.isMaxLength(64))
      .annotate({ description: "Ordered actions. At most 64." }),
  }),
  success: DesktopObserveResult,
  failure,
  dependencies,
})
  .annotate(Tool.Title, "Act on desktop")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

export const DesktopObserveToolkit = Toolkit.make(DesktopObserveTool);
export const DesktopActToolkit = Toolkit.make(DesktopActBatchTool);
export { DesktopActBatchTool, DesktopObserveTool };
