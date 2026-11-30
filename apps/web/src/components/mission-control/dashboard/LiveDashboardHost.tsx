import type { ScopedThreadRef } from "@t3tools/contracts";
import { T } from "gt-react";

import { usePrimaryEnvironmentId } from "~/state/environments";
import { useProjects, useQuietThreadShell, useQuietThreadShells } from "~/state/entities";

import { LiveDashboardView } from "./LiveDashboardView";

export function LiveDashboardHost(props: { threadRef: ScopedThreadRef | null }) {
  const shell = useQuietThreadShell(props.threadRef);
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const projects = useProjects();
  const threads = useQuietThreadShells();
  const environmentId = shell?.environmentId ?? primaryEnvironmentId;
  const projectId =
    shell?.projectId ??
    projects.find((project) => project.environmentId === environmentId)?.id ??
    null;
  if (environmentId === null || projectId === null) {
    return (
      <p className="p-4 text-sm text-muted-foreground">
        <T>No project is open for the live dashboard.</T>
      </p>
    );
  }
  return (
    <LiveDashboardView environmentId={environmentId} projectId={projectId} threads={threads} />
  );
}
