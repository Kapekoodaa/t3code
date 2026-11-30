export type WorkspaceMode = "chat" | "live";

const MODE_KEY = "mission-control:workspace-mode";
const listeners = new Set<() => void>();
let cached: WorkspaceMode | null = null;

function readStoredMode(): WorkspaceMode {
  return globalThis.localStorage?.getItem(MODE_KEY) === "live" ? "live" : "chat";
}

export function readWorkspaceMode(): WorkspaceMode {
  cached ??= readStoredMode();
  return cached;
}

export function setWorkspaceMode(mode: WorkspaceMode): void {
  if (readWorkspaceMode() === mode) return;
  cached = mode;
  globalThis.localStorage?.setItem(MODE_KEY, mode);
  for (const listener of listeners) listener();
}

export function subscribeWorkspaceMode(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function resetWorkspaceModeForTests(): void {
  cached = null;
  listeners.clear();
  globalThis.localStorage?.removeItem(MODE_KEY);
}
