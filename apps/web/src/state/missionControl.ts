import { MISSION_CONTROL_WS_METHODS } from "@t3tools/contracts";
import { createEnvironmentRpcCommand } from "@t3tools/client-runtime/state/runtime";

import { connectionAtomRuntime } from "../connection/runtime";

export const listLiveThreads = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:mission-control:list-live-threads",
  tag: MISSION_CONTROL_WS_METHODS.listLiveThreads,
});

export const inspectThreadDiff = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:mission-control:inspect-thread-diff",
  tag: MISSION_CONTROL_WS_METHODS.inspectThreadDiff,
});

export const spawnSubagent = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:mission-control:spawn-subagent",
  tag: MISSION_CONTROL_WS_METHODS.spawnSubagent,
});

export const messageThread = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:mission-control:message-thread",
  tag: MISSION_CONTROL_WS_METHODS.messageThread,
});

export const controlThread = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:mission-control:control-thread",
  tag: MISSION_CONTROL_WS_METHODS.controlThread,
});
