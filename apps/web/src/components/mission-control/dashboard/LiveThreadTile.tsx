import {
  EnvironmentId,
  RuntimeRequestId,
  ThreadId,
  type ProviderApprovalDecision,
} from "@t3tools/contracts";
import { T, useGT, Var } from "gt-react";
import { ChevronDownIcon, ChevronUpIcon, XIcon } from "lucide-react";
import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";

import { newMessageId } from "~/lib/utils";
import { Button } from "~/components/ui/button";
import { Checkbox } from "~/components/ui/checkbox";
import { Input } from "~/components/ui/input";
import { threadEnvironment } from "~/state/threads";
import { useAtomCommand } from "~/state/use-atom-command";
import { useOrchestrationCommand } from "~/state/use-orchestration-command";

import { createAtomLiveThreadStreamSource } from "./atomLiveThreadSource";
import type { LiveTileModel, LiveTileStatus } from "./liveTileModel";
import {
  EMPTY_LIVE_THREAD_STREAM,
  readLiveThreadStream,
  subscribeLiveThreadStream,
  subscribeLiveThreadStreams,
  toggleLiveThread,
  selectForMaster,
  readLiveThreadState,
  type LiveThreadStreamSnapshot,
} from "../liveThreadClient";

function LiveThreadStreamBinding(props: { environmentId: string; threadId: string }) {
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps the tile stream cache in step with this thread's atoms while the tile is mounted
  useEffect(() => {
    return subscribeLiveThreadStreams(
      [props.threadId],
      createAtomLiveThreadStreamSource(props.environmentId),
      () => undefined,
    );
  }, [props.environmentId, props.threadId]);
  return null;
}

function useTileSnapshot(
  threadId: string,
  preset: LiveThreadStreamSnapshot | undefined,
): LiveThreadStreamSnapshot {
  return useSyncExternalStore(
    (listener) => (preset ? () => undefined : subscribeLiveThreadStream(threadId, listener)),
    () => preset ?? readLiveThreadStream(threadId),
    () => preset ?? EMPTY_LIVE_THREAD_STREAM,
  );
}

function StreamBody(props: { snapshot: LiveThreadStreamSnapshot }) {
  const ref = useRef<HTMLDivElement>(null);
  const tail = props.snapshot.messages.at(-1);
  const marker = `${props.snapshot.messages.length}:${props.snapshot.tools.length}:${tail?.id ?? ""}:${tail?.text.length ?? 0}:${props.snapshot.approvals.length}`;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps the stream element scrolled to the latest message while the tile is mounted
  useEffect(() => {
    const node = ref.current;
    if (node === null || marker.length === 0) return;
    node.scrollTop = node.scrollHeight;
  }, [marker]);
  return (
    <div ref={ref} className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto">
      <MessageList snapshot={props.snapshot} />
      <ToolList snapshot={props.snapshot} />
    </div>
  );
}

function MessageList(props: { snapshot: LiveThreadStreamSnapshot }) {
  const gt = useGT();
  if (props.snapshot.messages.length === 0) {
    return (
      <p className="text-xs text-muted-foreground">
        <T>No messages yet</T>
      </p>
    );
  }
  return (
    <ul aria-label={gt("Messages")} className="flex flex-col gap-1">
      {props.snapshot.messages.map((message) => (
        <li key={message.id} className="text-xs">
          <span className="font-medium">{message.role}</span> {message.text}
        </li>
      ))}
    </ul>
  );
}

function ToolList(props: { snapshot: LiveThreadStreamSnapshot }) {
  const gt = useGT();
  if (props.snapshot.tools.length === 0) return null;
  return (
    <ul aria-label={gt("Tools")} className="flex flex-col gap-1">
      {props.snapshot.tools.map((tool) => (
        <li key={tool.id} className="text-xs">
          <span className="font-medium">{tool.label}</span>
          {tool.detail.length > 0 ? <pre className="whitespace-pre-wrap">{tool.detail}</pre> : null}
        </li>
      ))}
    </ul>
  );
}

function StatusText(props: { status: LiveTileStatus }) {
  if (props.status === "running") return <T>Running</T>;
  if (props.status === "awaiting-approval") return <T>Awaiting approval</T>;
  if (props.status === "error") return <T>Error</T>;
  return <T>Idle</T>;
}

export function LiveThreadTile(props: {
  environmentId: string;
  projectId: string;
  tile: LiveTileModel;
  selected: boolean;
  collapsed: boolean;
  showParentLink: boolean;
  snapshot?: LiveThreadStreamSnapshot | undefined;
  nested?: boolean;
  onCollapsedChange: (collapsed: boolean) => void;
  children?: ReactNode;
}) {
  const gt = useGT();
  const snapshot = useTileSnapshot(props.tile.id, props.snapshot);
  const respond = useAtomCommand(threadEnvironment.respondToApproval, { reportFailure: false });
  const startTurn = useOrchestrationCommand(threadEnvironment.startTurn, { reportFailure: false });
  const interrupt = useOrchestrationCommand(threadEnvironment.interruptTurn, {
    reportFailure: false,
  });
  const [diffOpen, setDiffOpen] = useState(false);
  const decide = (requestId: string, decision: ProviderApprovalDecision) => {
    void respond({
      environmentId: EnvironmentId.make(props.environmentId),
      input: {
        threadId: ThreadId.make(props.tile.id),
        requestId: RuntimeRequestId.make(requestId),
        decision,
      },
    });
  };
  const send = (text: string) => {
    void startTurn({
      environmentId: EnvironmentId.make(props.environmentId),
      input: {
        threadId: ThreadId.make(props.tile.id),
        message: { messageId: newMessageId(), role: "user", text, attachments: [] },
        runtimeMode: props.tile.runtimeMode,
        interactionMode: props.tile.interactionMode,
        dispatchMode: "queue",
      },
    });
  };
  const stop = () => {
    void interrupt({
      environmentId: EnvironmentId.make(props.environmentId),
      input: { threadId: ThreadId.make(props.tile.id) },
    });
  };
  const toggleSelected = (checked: boolean) => {
    const current = readLiveThreadState(props.environmentId, props.projectId).selectedForMasterIds;
    const next = checked
      ? [...current, props.tile.id]
      : current.filter((id) => id !== props.tile.id);
    selectForMaster(props.environmentId, props.projectId, next);
  };
  return (
    <article
      aria-label={props.tile.title}
      className="flex h-full min-h-0 flex-col gap-2 rounded-lg border border-border bg-card p-3"
    >
      {props.snapshot === undefined ? (
        <LiveThreadStreamBinding environmentId={props.environmentId} threadId={props.tile.id} />
      ) : null}
      <header className="flex flex-wrap items-center gap-1">
        <h3 className="min-w-0 flex-1 truncate text-sm font-medium">{props.tile.title}</h3>
        <span className="rounded-md bg-muted px-1.5 py-0.5 text-xs">
          {props.tile.providerLabel}
        </span>
        {props.tile.branchLabel !== null ? (
          <span className="rounded-md bg-muted px-1.5 py-0.5 text-xs">
            {props.tile.branchLabel}
          </span>
        ) : null}
        <span className="text-xs text-muted-foreground">
          <StatusText status={props.tile.status} />
        </span>
        {props.showParentLink && props.tile.parentTitle !== null ? (
          <span className="text-xs text-muted-foreground">
            <T>
              Parent <Var>{props.tile.parentTitle}</Var>
            </T>
          </span>
        ) : null}
        <Checkbox
          aria-label={gt("Select {title} for master", { title: props.tile.title })}
          checked={props.selected}
          onCheckedChange={(checked) => {
            toggleSelected(checked);
          }}
        />
        <Button
          size="icon-xs"
          variant="ghost-muted"
          aria-expanded={!props.collapsed}
          aria-label={
            props.collapsed
              ? gt("Expand {title}", { title: props.tile.title })
              : gt("Collapse {title}", { title: props.tile.title })
          }
          onClick={() => props.onCollapsedChange(!props.collapsed)}
        >
          {props.collapsed ? <ChevronDownIcon /> : <ChevronUpIcon />}
        </Button>
        <Button
          size="icon-xs"
          variant="ghost-muted"
          aria-label={gt("Remove {title} from live", { title: props.tile.title })}
          onClick={() => toggleLiveThread(props.environmentId, props.projectId, props.tile.id)}
        >
          <XIcon />
        </Button>
      </header>
      {props.collapsed ? null : (
        <>
          <StreamBody snapshot={snapshot} />
          {snapshot.approvals.map((approval) => (
            <div key={approval.requestId} className="flex flex-col gap-1">
              <p className="text-xs">{approval.detail}</p>
              <div className="flex gap-1">
                <Button size="xs" onClick={() => decide(approval.requestId, "accept")}>
                  <T>Approve</T>
                </Button>
                <Button
                  size="xs"
                  variant="destructive-outline"
                  onClick={() => decide(approval.requestId, "decline")}
                >
                  <T>Deny</T>
                </Button>
              </div>
            </div>
          ))}
          {snapshot.diffs.length > 0 ? (
            <div className="flex flex-col gap-1">
              <Button
                size="xs"
                variant="outline"
                aria-expanded={diffOpen}
                onClick={() => setDiffOpen((open) => !open)}
              >
                <T>Turn Diff</T>
              </Button>
              {diffOpen
                ? snapshot.diffs.map((diff) => (
                    <ul key={diff.id} className="text-xs">
                      {diff.files.map((file) => (
                        <li key={file.path}>
                          {file.path} +{file.additions} -{file.deletions}
                        </li>
                      ))}
                    </ul>
                  ))
                : null}
            </div>
          ) : null}
          {props.children}
          <form
            className="flex items-center gap-1"
            onSubmit={(event) => {
              event.preventDefault();
              const form = event.currentTarget;
              const text = String(new FormData(form).get("prompt") ?? "").trim();
              if (text.length === 0) return;
              send(text);
              form.reset();
            }}
          >
            <Input
              nativeInput
              name="prompt"
              aria-label={gt("Message {title}", { title: props.tile.title })}
              placeholder={gt("Message this thread")}
            />
            <Button type="submit" size="sm">
              <T>Send</T>
            </Button>
            <Button type="button" size="sm" variant="outline" onClick={stop}>
              <T>Stop</T>
            </Button>
          </form>
        </>
      )}
    </article>
  );
}
