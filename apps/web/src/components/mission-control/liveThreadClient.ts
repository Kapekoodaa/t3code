/**
 * Persisted live-dashboard membership for one environment and project.
 * The key is `mission-control:${environmentId}:${projectId}`.
 * `clearLiveThreads` drops live ids and the master selection, and keeps `masterThreadId`.
 */

export interface LiveThreadState {
  readonly liveThreadIds: readonly string[];
  readonly selectedForMasterIds: readonly string[];
  readonly masterThreadId: string | null;
}

export interface LiveThreadStreamMessage {
  readonly id: string;
  readonly role: string;
  readonly text: string;
}

export interface LiveThreadStreamTool {
  readonly id: string;
  readonly label: string;
  readonly detail: string;
}

export interface LiveThreadStreamApproval {
  readonly requestId: string;
  readonly requestKind: string;
  readonly detail: string;
}

export interface LiveThreadStreamDiffFile {
  readonly path: string;
  readonly additions: number;
  readonly deletions: number;
}

export interface LiveThreadStreamDiff {
  readonly id: string;
  readonly label: string;
  readonly files: readonly LiveThreadStreamDiffFile[];
}

export interface LiveThreadStreamSnapshot {
  readonly messages: readonly LiveThreadStreamMessage[];
  readonly tools: readonly LiveThreadStreamTool[];
  readonly approvals: readonly LiveThreadStreamApproval[];
  readonly diffs: readonly LiveThreadStreamDiff[];
}

export interface LiveThreadStreamSource {
  subscribe(threadId: string, listener: (snapshot: LiveThreadStreamSnapshot) => void): () => void;
}

export const EMPTY_LIVE_THREAD_STATE: LiveThreadState = {
  liveThreadIds: [],
  selectedForMasterIds: [],
  masterThreadId: null,
};

export const EMPTY_LIVE_THREAD_STREAM: LiveThreadStreamSnapshot = {
  messages: [],
  tools: [],
  approvals: [],
  diffs: [],
};

const stateCache = new Map<string, LiveThreadState>();
const stateListeners = new Map<string, Set<() => void>>();
const streamCache = new Map<string, LiveThreadStreamSnapshot>();
const streamListeners = new Map<string, Set<() => void>>();

function liveThreadStorageKey(environmentId: string, projectId: string): string {
  return `mission-control:${environmentId}:${projectId}`;
}

function sameIds(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((id, index) => id === right[index]);
}

function sameState(left: LiveThreadState, right: LiveThreadState): boolean {
  return (
    left.masterThreadId === right.masterThreadId &&
    sameIds(left.liveThreadIds, right.liveThreadIds) &&
    sameIds(left.selectedForMasterIds, right.selectedForMasterIds)
  );
}

function asIdList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((entry): entry is string => typeof entry === "string" && entry.length > 0);
}

function parseState(raw: string | null): LiveThreadState {
  if (raw === null) return EMPTY_LIVE_THREAD_STATE;
  try {
    const parsed = JSON.parse(raw) as {
      liveThreadIds?: unknown;
      selectedForMasterIds?: unknown;
      masterThreadId?: unknown;
    };
    const masterThreadId = typeof parsed.masterThreadId === "string" ? parsed.masterThreadId : null;
    return {
      liveThreadIds: asIdList(parsed.liveThreadIds),
      selectedForMasterIds: asIdList(parsed.selectedForMasterIds),
      masterThreadId,
    };
  } catch {
    return EMPTY_LIVE_THREAD_STATE;
  }
}

function readCachedState(environmentId: string, projectId: string): LiveThreadState {
  const key = liveThreadStorageKey(environmentId, projectId);
  const cached = stateCache.get(key);
  if (cached) return cached;
  const parsed = parseState(globalThis.localStorage?.getItem(key) ?? null);
  stateCache.set(key, parsed);
  return parsed;
}

function emitState(key: string) {
  const listeners = stateListeners.get(key);
  if (!listeners) return;
  for (const listener of listeners) listener();
}

function writeState(
  environmentId: string,
  projectId: string,
  next: LiveThreadState,
): LiveThreadState {
  const key = liveThreadStorageKey(environmentId, projectId);
  const current = readCachedState(environmentId, projectId);
  if (sameState(current, next)) return current;
  stateCache.set(key, next);
  globalThis.localStorage?.setItem(key, JSON.stringify(next));
  emitState(key);
  return next;
}

function unique(ids: readonly string[]): string[] {
  const seen = new Set<string>();
  const next: string[] = [];
  for (const id of ids) {
    if (id.length === 0 || seen.has(id)) continue;
    seen.add(id);
    next.push(id);
  }
  return next;
}

function isPermutation(current: readonly string[], next: readonly string[]): boolean {
  if (current.length !== next.length) return false;
  const counts = new Map<string, number>();
  for (const id of current) counts.set(id, (counts.get(id) ?? 0) + 1);
  for (const id of next) {
    const count = counts.get(id);
    if (count === undefined || count === 0) return false;
    counts.set(id, count - 1);
  }
  return true;
}

export function readLiveThreadState(environmentId: string, projectId: string): LiveThreadState {
  return readCachedState(environmentId, projectId);
}

export function subscribeLiveThreadState(
  environmentId: string,
  projectId: string,
  listener: () => void,
): () => void {
  const key = liveThreadStorageKey(environmentId, projectId);
  const listeners = stateListeners.get(key) ?? new Set();
  listeners.add(listener);
  stateListeners.set(key, listeners);
  return () => {
    listeners.delete(listener);
  };
}

export function toggleLiveThread(
  environmentId: string,
  projectId: string,
  threadId: string,
): LiveThreadState {
  const current = readCachedState(environmentId, projectId);
  const live = current.liveThreadIds.includes(threadId)
    ? current.liveThreadIds.filter((id) => id !== threadId)
    : [...current.liveThreadIds, threadId];
  return writeState(environmentId, projectId, {
    ...current,
    liveThreadIds: live,
    selectedForMasterIds: current.selectedForMasterIds.filter((id) => live.includes(id)),
  });
}

export function setLiveThreads(
  environmentId: string,
  projectId: string,
  threadIds: readonly string[],
): LiveThreadState {
  const current = readCachedState(environmentId, projectId);
  const liveThreadIds = unique(threadIds);
  return writeState(environmentId, projectId, {
    ...current,
    liveThreadIds,
    selectedForMasterIds: current.selectedForMasterIds.filter((id) => liveThreadIds.includes(id)),
  });
}

export function showAllRunning(
  environmentId: string,
  projectId: string,
  runningThreadIds: readonly string[],
): LiveThreadState {
  const current = readCachedState(environmentId, projectId);
  const liveThreadIds = unique([...current.liveThreadIds, ...runningThreadIds]);
  return writeState(environmentId, projectId, { ...current, liveThreadIds });
}

export function clearLiveThreads(environmentId: string, projectId: string): LiveThreadState {
  const current = readCachedState(environmentId, projectId);
  return writeState(environmentId, projectId, {
    liveThreadIds: [],
    selectedForMasterIds: [],
    masterThreadId: current.masterThreadId,
  });
}

export function reorderLiveThreads(
  environmentId: string,
  projectId: string,
  orderedIds: readonly string[],
): LiveThreadState {
  const current = readCachedState(environmentId, projectId);
  if (!isPermutation(current.liveThreadIds, orderedIds)) return current;
  return writeState(environmentId, projectId, { ...current, liveThreadIds: [...orderedIds] });
}

export function selectForMaster(
  environmentId: string,
  projectId: string,
  threadIds: readonly string[],
): LiveThreadState {
  const current = readCachedState(environmentId, projectId);
  return writeState(environmentId, projectId, {
    ...current,
    selectedForMasterIds: unique(threadIds),
  });
}

export function setMasterThread(
  environmentId: string,
  projectId: string,
  threadId: string | null,
): LiveThreadState {
  const current = readCachedState(environmentId, projectId);
  return writeState(environmentId, projectId, { ...current, masterThreadId: threadId });
}

export function noteChildSpawned(
  environmentId: string,
  projectId: string,
  parentThreadId: string,
  childThreadId: string,
): LiveThreadState {
  const current = readCachedState(environmentId, projectId);
  if (!current.liveThreadIds.includes(parentThreadId)) return current;
  if (current.liveThreadIds.includes(childThreadId)) return current;
  return writeState(environmentId, projectId, {
    ...current,
    liveThreadIds: [...current.liveThreadIds, childThreadId],
  });
}

function snapshotSignature(snapshot: LiveThreadStreamSnapshot): string {
  return JSON.stringify(snapshot);
}

function emitStream(threadId: string) {
  const listeners = streamListeners.get(threadId);
  if (!listeners) return;
  for (const listener of listeners) listener();
}

export function readLiveThreadStream(threadId: string): LiveThreadStreamSnapshot {
  return streamCache.get(threadId) ?? EMPTY_LIVE_THREAD_STREAM;
}

export function subscribeLiveThreadStream(threadId: string, listener: () => void): () => void {
  const listeners = streamListeners.get(threadId) ?? new Set();
  listeners.add(listener);
  streamListeners.set(threadId, listeners);
  return () => {
    listeners.delete(listener);
  };
}

export function subscribeLiveThreadStreams(
  threadIds: readonly string[],
  source: LiveThreadStreamSource,
  listener: (threadId: string, snapshot: LiveThreadStreamSnapshot) => void,
): () => void {
  const stops = threadIds.map((threadId) =>
    source.subscribe(threadId, (snapshot) => {
      const previous = streamCache.get(threadId);
      if (previous && snapshotSignature(previous) === snapshotSignature(snapshot)) return;
      streamCache.set(threadId, snapshot);
      listener(threadId, snapshot);
      emitStream(threadId);
    }),
  );
  return () => {
    for (const stop of stops) stop();
  };
}

/** Drops the memory cache so the next read comes from localStorage. */
export function rereadLiveThreadState(environmentId: string, projectId: string): LiveThreadState {
  stateCache.delete(liveThreadStorageKey(environmentId, projectId));
  return readCachedState(environmentId, projectId);
}

export function resetLiveThreadClientForTests(): void {
  stateCache.clear();
  streamCache.clear();
  stateListeners.clear();
  streamListeners.clear();
  if (globalThis.localStorage === undefined) return;
  const keys: string[] = [];
  for (let index = 0; index < localStorage.length; index += 1) {
    const key = localStorage.key(index);
    if (key?.startsWith("mission-control:")) keys.push(key);
  }
  for (const key of keys) localStorage.removeItem(key);
}
