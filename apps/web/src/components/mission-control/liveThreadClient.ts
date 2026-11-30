import * as Schema from "effect/Schema";

import {
  readLocalStorageValue,
  subscribeLocalStorageKey,
  writeLocalStorageValue,
} from "~/hooks/useLocalStorage";

export const DEFAULT_MASTER_DOCK_WIDTH = 360;
export const MIN_MASTER_DOCK_WIDTH = 280;
export const MAX_MASTER_DOCK_WIDTH = 640;
export const MASTER_DOCK_WIDTH_STEP = 16;

const LiveThreadStateSchema = Schema.Struct({
  liveThreadIds: Schema.Array(Schema.String),
  selectedForMasterIds: Schema.Array(Schema.String),
  masterThreadId: Schema.NullOr(Schema.String),
  masterDockWidth: Schema.Number,
  masterDockCollapsed: Schema.Boolean,
});

export type LiveThreadState = typeof LiveThreadStateSchema.Type;

const defaultLiveThreadState: LiveThreadState = {
  liveThreadIds: [],
  selectedForMasterIds: [],
  masterThreadId: null,
  masterDockWidth: DEFAULT_MASTER_DOCK_WIDTH,
  masterDockCollapsed: false,
};

export function missionControlStorageKey(environmentId: string, projectId: string): string {
  return `mission-control:${environmentId}:${projectId}`;
}

function clampMasterDockWidth(width: number): number {
  if (!Number.isFinite(width)) return DEFAULT_MASTER_DOCK_WIDTH;
  return Math.min(MAX_MASTER_DOCK_WIDTH, Math.max(MIN_MASTER_DOCK_WIDTH, Math.round(width)));
}

function normalizeLiveThreadState(state: LiveThreadState): LiveThreadState {
  const masterDockWidth = clampMasterDockWidth(state.masterDockWidth);
  if (masterDockWidth === state.masterDockWidth) return state;
  return { ...state, masterDockWidth };
}

export function readMissionControlRaw(key: string): string | null {
  if (typeof window === "undefined") return null;
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

const decodeLiveThreadStateJson = Schema.decodeSync(Schema.fromJsonString(LiveThreadStateSchema));

export function decodeLiveThreadState(serialized: string | null): LiveThreadState {
  if (serialized === null) return defaultLiveThreadState;
  try {
    return normalizeLiveThreadState(decodeLiveThreadStateJson(serialized));
  } catch {
    return defaultLiveThreadState;
  }
}

export function readLiveThreadState(environmentId: string, projectId: string): LiveThreadState {
  return normalizeLiveThreadState(
    readLocalStorageValue(
      missionControlStorageKey(environmentId, projectId),
      defaultLiveThreadState,
      LiveThreadStateSchema,
    ),
  );
}

export { subscribeLocalStorageKey };

function uniqueIds(ids: readonly string[]): string[] {
  const seen = new Set<string>();
  const next: string[] = [];
  for (const id of ids) {
    if (seen.has(id)) continue;
    seen.add(id);
    next.push(id);
  }
  return next;
}

function sameIds(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) return false;
  }
  return true;
}

function commitLiveThreadState(
  environmentId: string,
  projectId: string,
  current: LiveThreadState,
  next: LiveThreadState,
): LiveThreadState {
  if (
    next.masterThreadId === current.masterThreadId &&
    next.masterDockCollapsed === current.masterDockCollapsed &&
    next.masterDockWidth === current.masterDockWidth &&
    sameIds(next.liveThreadIds, current.liveThreadIds) &&
    sameIds(next.selectedForMasterIds, current.selectedForMasterIds)
  ) {
    return current;
  }
  writeLocalStorageValue(
    missionControlStorageKey(environmentId, projectId),
    {
      liveThreadIds: [...next.liveThreadIds],
      selectedForMasterIds: [...next.selectedForMasterIds],
      masterThreadId: next.masterThreadId,
      masterDockWidth: next.masterDockWidth,
      masterDockCollapsed: next.masterDockCollapsed,
    },
    defaultLiveThreadState,
    LiveThreadStateSchema,
  );
  return next;
}

function updateLiveThreadState(
  environmentId: string,
  projectId: string,
  change: (state: LiveThreadState) => LiveThreadState,
): LiveThreadState {
  const current = readLiveThreadState(environmentId, projectId);
  return commitLiveThreadState(environmentId, projectId, current, change(current));
}

export function toggleLiveThread(
  environmentId: string,
  projectId: string,
  threadId: string,
): LiveThreadState {
  return updateLiveThreadState(environmentId, projectId, (state) => {
    if (state.liveThreadIds.includes(threadId)) {
      return {
        ...state,
        liveThreadIds: state.liveThreadIds.filter((id) => id !== threadId),
        selectedForMasterIds: state.selectedForMasterIds.filter((id) => id !== threadId),
      };
    }
    return { ...state, liveThreadIds: [...state.liveThreadIds, threadId] };
  });
}

export function setLiveThreads(
  environmentId: string,
  projectId: string,
  threadIds: readonly string[],
): LiveThreadState {
  const liveThreadIds = uniqueIds(threadIds);
  const live = new Set(liveThreadIds);
  return updateLiveThreadState(environmentId, projectId, (state) => ({
    ...state,
    liveThreadIds,
    selectedForMasterIds: state.selectedForMasterIds.filter((id) => live.has(id)),
  }));
}

/** Keeps the current live order and appends running ids that are not already live. */
export function showAllRunning(
  environmentId: string,
  projectId: string,
  runningThreadIds: readonly string[],
): LiveThreadState {
  return updateLiveThreadState(environmentId, projectId, (state) => ({
    ...state,
    liveThreadIds: uniqueIds([...state.liveThreadIds, ...runningThreadIds]),
  }));
}

/** Drops live ids and selected-for-master ids. Keeps masterThreadId and dock layout. */
export function clearLiveThreads(environmentId: string, projectId: string): LiveThreadState {
  return updateLiveThreadState(environmentId, projectId, (state) => ({
    ...state,
    liveThreadIds: [],
    selectedForMasterIds: [],
  }));
}

/** Reorders the current live ids. Ids that are not live are ignored. Missing live ids stay at the end. */
export function reorderLiveThreads(
  environmentId: string,
  projectId: string,
  threadIds: readonly string[],
): LiveThreadState {
  return updateLiveThreadState(environmentId, projectId, (state) => {
    const live = new Set(state.liveThreadIds);
    const next = uniqueIds(threadIds).filter((id) => live.has(id));
    const placed = new Set(next);
    for (const id of state.liveThreadIds) {
      if (!placed.has(id)) next.push(id);
    }
    return { ...state, liveThreadIds: next };
  });
}

export function selectForMaster(
  environmentId: string,
  projectId: string,
  threadId: string,
  selected?: boolean,
): LiveThreadState {
  return updateLiveThreadState(environmentId, projectId, (state) => {
    const alreadySelected = state.selectedForMasterIds.includes(threadId);
    const shouldSelect = selected ?? !alreadySelected;
    if (shouldSelect === alreadySelected) return state;
    return {
      ...state,
      selectedForMasterIds: shouldSelect
        ? [...state.selectedForMasterIds, threadId]
        : state.selectedForMasterIds.filter((id) => id !== threadId),
    };
  });
}

export function setMasterThread(
  environmentId: string,
  projectId: string,
  threadId: string | null,
): LiveThreadState {
  return updateLiveThreadState(environmentId, projectId, (state) =>
    state.masterThreadId === threadId ? state : { ...state, masterThreadId: threadId },
  );
}

export function setMasterDockWidth(
  environmentId: string,
  projectId: string,
  width: number,
): LiveThreadState {
  const masterDockWidth = clampMasterDockWidth(width);
  return updateLiveThreadState(environmentId, projectId, (state) =>
    state.masterDockWidth === masterDockWidth ? state : { ...state, masterDockWidth },
  );
}

export function setMasterDockCollapsed(
  environmentId: string,
  projectId: string,
  collapsed: boolean,
): LiveThreadState {
  return updateLiveThreadState(environmentId, projectId, (state) =>
    state.masterDockCollapsed === collapsed ? state : { ...state, masterDockCollapsed: collapsed },
  );
}

/** Appends childThreadId only when parentThreadId is already in the live list. */
export function noteChildSpawned(
  environmentId: string,
  projectId: string,
  parentThreadId: string,
  childThreadId: string,
): LiveThreadState {
  return updateLiveThreadState(environmentId, projectId, (state) => {
    if (!state.liveThreadIds.includes(parentThreadId)) return state;
    if (state.liveThreadIds.includes(childThreadId)) return state;
    return { ...state, liveThreadIds: [...state.liveThreadIds, childThreadId] };
  });
}
