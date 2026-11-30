import { WS_METHODS, type DesktopSession, type EnvironmentId } from "@t3tools/contracts";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "@t3tools/client-runtime/state/runtime";
import { Atom } from "effect/reactivity";
import { connectionAtomRuntime } from "../connection/runtime";

export const desktopSessionAtom = Atom.family((_environmentId: EnvironmentId) =>
  Atom.make<DesktopSession | null>(null).pipe(Atom.keepAlive),
);
export const desktopDisplays = createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
  label: "desktop:displays",
  tag: WS_METHODS.desktopListDisplays,
});
export const desktopStart = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "desktop:start",
  tag: WS_METHODS.desktopStartSession,
});
export const desktopStop = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "desktop:stop",
  tag: WS_METHODS.desktopStopSession,
});
export const desktopOverride = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "desktop:override",
  tag: WS_METHODS.desktopSetHumanOverride,
});
export const desktopAct = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "desktop:act",
  tag: WS_METHODS.desktopActBatch,
});
export const desktopFrames = createEnvironmentRpcSubscriptionAtomFamily(connectionAtomRuntime, {
  label: "desktop:frames",
  tag: WS_METHODS.desktopSubscribeFrames,
  idleTtlMs: 0,
});
export const desktopCursors = createEnvironmentRpcSubscriptionAtomFamily(connectionAtomRuntime, {
  label: "desktop:cursors",
  tag: WS_METHODS.desktopCursorMoved,
  idleTtlMs: 0,
});
