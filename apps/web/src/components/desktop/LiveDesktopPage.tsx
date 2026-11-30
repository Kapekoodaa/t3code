import { useAtomValue } from "@effect/atom-react";
import { T, useGT } from "gt-react";
import { useState } from "react";
import type { EnvironmentId } from "@t3tools/contracts";
import { useEnvironments } from "../../state/environments";
import { primaryEnvironmentIdAtom } from "../../state/primaryEnvironment";
import { SidebarInset } from "../ui/sidebar";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { LiveDesktopTile } from "./LiveDesktopTile";

export function LiveDesktopPage() {
  const gt = useGT();
  const { environments } = useEnvironments();
  const primary = useAtomValue(primaryEnvironmentIdAtom);
  const [picked, setPicked] = useState<EnvironmentId | null>(null);
  const environmentId = picked ?? primary ?? environments[0]?.environmentId;
  return (
    <SidebarInset className="h-dvh overflow-auto scrollbar-gutter-both">
      <div className="mx-auto flex w-full max-w-7xl flex-col gap-5 p-6">
        <header className="flex flex-wrap items-center justify-between gap-4">
          <h1 className="text-xl font-semibold">
            <T>Live Desktop</T>
          </h1>
          <div className="w-64">
            <Select value={environmentId ?? null} onValueChange={setPicked}>
              <SelectTrigger aria-label={gt("Environment")}>
                <SelectValue>
                  {
                    environments.find((environment) => environment.environmentId === environmentId)
                      ?.label
                  }
                </SelectValue>
              </SelectTrigger>
              <SelectPopup>
                {environments.map((environment) => (
                  <SelectItem key={environment.environmentId} value={environment.environmentId}>
                    {environment.label}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          </div>
        </header>
        <p className="text-sm text-muted-foreground">
          <T>
            View and control the selected environment’s desktop. Starting a session shares that
            display with desktop-enabled agents.
          </T>
        </p>
        {environmentId ? (
          <LiveDesktopTile key={environmentId} environmentId={environmentId} />
        ) : (
          <p>
            <T>Connect to an environment to view its desktop.</T>
          </p>
        )}
      </div>
    </SidebarInset>
  );
}
