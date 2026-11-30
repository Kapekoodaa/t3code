import * as Effect from "effect/Effect";

import * as MissionControl from "../../../missionControl/MissionControlService.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { MissionControlToolkit } from "./tools.ts";

const agent = { createdBy: "agent", creationSource: "mcp" } as const;

const handlers = {
  master_list_live_threads: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      const mission = yield* MissionControl.MissionControlService;
      return yield* mission.listLiveThreads(input);
    }),
  ),
  master_inspect_thread_diff: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      const mission = yield* MissionControl.MissionControlService;
      return yield* mission.inspectThreadDiff(input);
    }),
  ),
  master_spawn_subagent: McpToolAccess.writesThreads(
    (input) => [input.parentThreadId],
    (input) =>
      Effect.gen(function* () {
        const mission = yield* MissionControl.MissionControlService;
        return yield* mission.spawnSubagent(input, agent);
      }),
  ),
  master_message_thread: McpToolAccess.writesThreads(
    (input) => [input.threadId],
    (input) =>
      Effect.gen(function* () {
        const mission = yield* MissionControl.MissionControlService;
        return yield* mission.messageThread(input, agent);
      }),
  ),
  master_control_thread: McpToolAccess.writesThreads(
    (input) => [input.threadId],
    (input) =>
      Effect.gen(function* () {
        const mission = yield* MissionControl.MissionControlService;
        return yield* mission.controlThread(input);
      }),
  ),
} satisfies McpToolAccess.Handlers<typeof MissionControlToolkit.tools>;

export const layer = McpToolAccess.toLayer(MissionControlToolkit, handlers);
