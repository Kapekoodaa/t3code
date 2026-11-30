import { T, useGT } from "gt-react";

import type { EnvironmentId, ProjectId } from "@t3tools/contracts";

import { Button } from "~/components/ui/button";

export type MasterQuickAction =
  | "review-selected-diffs"
  | "sync-coordinate-selected"
  | "broadcast-instruction";

export function MasterHarnessDock(props: {
  environmentId: EnvironmentId;
  projectId: ProjectId;
  liveThreadIds: readonly string[];
  onQuickAction: (action: MasterQuickAction) => void;
}) {
  const gt = useGT();
  return (
    <aside
      aria-label={gt("Master harness")}
      data-environment-id={props.environmentId}
      data-project-id={props.projectId}
      data-live-count={props.liveThreadIds.length}
      className="flex h-full min-h-0 flex-col gap-2 p-3"
    >
      <h2 className="text-sm font-medium">
        <T>Master harness</T>
      </h2>
      <Button
        size="sm"
        variant="outline"
        onClick={() => props.onQuickAction("review-selected-diffs")}
      >
        <T>Review Selected Diffs</T>
      </Button>
      <Button
        size="sm"
        variant="outline"
        onClick={() => props.onQuickAction("sync-coordinate-selected")}
      >
        <T>Sync & Coordinate Selected</T>
      </Button>
      <Button
        size="sm"
        variant="outline"
        onClick={() => props.onQuickAction("broadcast-instruction")}
      >
        <T>Broadcast Instruction</T>
      </Button>
    </aside>
  );
}
