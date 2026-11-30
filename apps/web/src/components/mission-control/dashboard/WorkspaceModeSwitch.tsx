import { useSyncExternalStore } from "react";
import { T, useGT } from "gt-react";

import { Button } from "~/components/ui/button";

import {
  readWorkspaceMode,
  setWorkspaceMode,
  subscribeWorkspaceMode,
  type WorkspaceMode,
} from "./workspaceMode";

export function useWorkspaceMode(): WorkspaceMode {
  return useSyncExternalStore(subscribeWorkspaceMode, readWorkspaceMode, () => "chat");
}

export function WorkspaceModeSwitch() {
  const gt = useGT();
  const mode = useWorkspaceMode();
  return (
    <div role="group" aria-label={gt("Workspace mode")} className="flex items-center gap-1">
      <Button
        size="xs"
        variant={mode === "chat" ? "secondary" : "ghost-muted"}
        aria-pressed={mode === "chat"}
        onClick={() => setWorkspaceMode("chat")}
      >
        <T>Chat</T>
      </Button>
      <Button
        size="xs"
        variant={mode === "live" ? "secondary" : "ghost-muted"}
        aria-pressed={mode === "live"}
        onClick={() => setWorkspaceMode("live")}
      >
        <T>Live</T>
      </Button>
    </div>
  );
}
