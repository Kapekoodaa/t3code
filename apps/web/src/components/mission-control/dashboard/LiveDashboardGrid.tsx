import {
  closestCenter,
  DndContext,
  type DragEndEvent,
  KeyboardSensor,
  PointerSensor,
  useSensor,
  useSensors,
} from "@dnd-kit/core";
import {
  rectSortingStrategy,
  SortableContext,
  sortableKeyboardCoordinates,
  useSortable,
} from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { useGT } from "gt-react";
import { GripVerticalIcon } from "lucide-react";
import { useState, useSyncExternalStore, type CSSProperties } from "react";

import { Button } from "~/components/ui/button";
import { cn } from "~/lib/utils";

import {
  EMPTY_LIVE_THREAD_STATE,
  readLiveThreadState,
  reorderLiveThreads,
  subscribeLiveThreadState,
  type LiveThreadStreamSnapshot,
} from "../liveThreadClient";
import { LiveThreadTile } from "./LiveThreadTile";
import type { LiveTileModel } from "./liveTileModel";

function moveVisible(ids: readonly string[], activeId: string, overId: string): string[] {
  const from = ids.indexOf(activeId);
  const to = ids.indexOf(overId);
  if (from < 0 || to < 0 || from === to) return [...ids];
  const next = [...ids];
  const [item] = next.splice(from, 1);
  next.splice(to, 0, item!);
  return next;
}

function persistVisibleMove(
  liveIds: readonly string[],
  visibleIds: readonly string[],
  activeId: string,
  overId: string,
  parentOf: (id: string) => string | null,
): string[] {
  const moved = moveVisible(visibleIds, activeId, overId);
  const hidden = new Set(liveIds.filter((id) => !visibleIds.includes(id)));
  const next: string[] = [];
  for (const id of moved) {
    next.push(id);
    for (const childId of liveIds) {
      if (!hidden.has(childId) || parentOf(childId) !== id) continue;
      next.push(childId);
      hidden.delete(childId);
    }
  }
  for (const id of liveIds) {
    if (hidden.has(id)) next.push(id);
  }
  return next;
}

function SortableLiveTile(props: {
  environmentId: string;
  projectId: string;
  tile: LiveTileModel;
  selected: boolean;
  collapsed: boolean;
  showParentLink: boolean;
  snapshot?: LiveThreadStreamSnapshot | undefined;
  onCollapsedChange: (collapsed: boolean) => void;
  nestedTiles: readonly LiveTileModel[];
  nestedSelected: (id: string) => boolean;
  nestedCollapsed: (id: string) => boolean;
  onNestedCollapsed: (id: string, collapsed: boolean) => void;
  snapshotFor?: ((id: string) => LiveThreadStreamSnapshot | undefined) | undefined;
}) {
  const gt = useGT();
  const { attributes, listeners, setNodeRef, setActivatorNodeRef, transform, transition } =
    useSortable({ id: props.tile.id });
  const style: CSSProperties | undefined =
    transform === null
      ? undefined
      : {
          transform: CSS.Transform.toString(transform) ?? undefined,
          transition: transition ?? undefined,
        };
  return (
    <div
      ref={setNodeRef}
      style={style}
      data-collapsed={props.collapsed ? "true" : "false"}
      className={cn("min-w-0", props.collapsed ? "h-fit min-h-0 self-start" : "min-h-[380px]")}
    >
      <div className="flex justify-start">
        <Button
          size="icon-xs"
          variant="ghost-muted"
          ref={setActivatorNodeRef}
          {...attributes}
          {...listeners}
          aria-label={gt("Reorder {title}", { title: props.tile.title })}
        >
          <GripVerticalIcon />
        </Button>
      </div>
      <LiveThreadTile
        environmentId={props.environmentId}
        projectId={props.projectId}
        tile={props.tile}
        selected={props.selected}
        collapsed={props.collapsed}
        showParentLink={props.showParentLink}
        snapshot={props.snapshot}
        onCollapsedChange={props.onCollapsedChange}
      >
        {props.collapsed
          ? null
          : props.nestedTiles.map((child) => (
              <LiveThreadTile
                key={child.id}
                nested
                environmentId={props.environmentId}
                projectId={props.projectId}
                tile={child}
                selected={props.nestedSelected(child.id)}
                collapsed={props.nestedCollapsed(child.id)}
                showParentLink={false}
                snapshot={props.snapshotFor?.(child.id)}
                onCollapsedChange={(collapsed) => props.onNestedCollapsed(child.id, collapsed)}
              />
            ))}
      </LiveThreadTile>
    </div>
  );
}

export function LiveDashboardGrid(props: {
  environmentId: string;
  projectId: string;
  tiles: readonly LiveTileModel[];
  snapshotFor?: ((id: string) => LiveThreadStreamSnapshot | undefined) | undefined;
}) {
  const gt = useGT();
  const state = useSyncExternalStore(
    (listener) => subscribeLiveThreadState(props.environmentId, props.projectId, listener),
    () => readLiveThreadState(props.environmentId, props.projectId),
    () => EMPTY_LIVE_THREAD_STATE,
  );
  const [collapsedIds, setCollapsedIds] = useState<ReadonlySet<string>>(new Set());
  const tilesById = new Map(props.tiles.map((tile) => [tile.id, tile]));
  const parentOf = (id: string) => tilesById.get(id)?.parentId ?? null;
  const expandedParent = (parentId: string | null) =>
    parentId !== null && state.liveThreadIds.includes(parentId) && !collapsedIds.has(parentId);
  const visibleIds = state.liveThreadIds.filter((id) => !expandedParent(parentOf(id)));
  const setCollapsed = (id: string, collapsed: boolean) => {
    setCollapsedIds((current) => {
      const next = new Set(current);
      if (collapsed) next.add(id);
      else next.delete(id);
      return next;
    });
  };
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 6 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );
  const onDragEnd = (event: DragEndEvent) => {
    if (event.over === null || event.active.id === event.over.id) return;
    reorderLiveThreads(
      props.environmentId,
      props.projectId,
      persistVisibleMove(
        state.liveThreadIds,
        visibleIds,
        String(event.active.id),
        String(event.over.id),
        parentOf,
      ),
    );
  };
  return (
    <DndContext
      sensors={sensors}
      collisionDetection={closestCenter}
      onDragEnd={onDragEnd}
      accessibility={{
        screenReaderInstructions: {
          draggable: gt(
            "To pick up a tile, press Space or Enter. Use the arrow keys to move it, Space or Enter to drop it, and Escape to cancel.",
          ),
        },
      }}
    >
      <SortableContext items={[...visibleIds]} strategy={rectSortingStrategy}>
        <div className="grid content-start gap-3 grid-cols-[repeat(auto-fill,minmax(440px,1fr))] auto-rows-[minmax(380px,auto)]">
          {visibleIds.map((id) => {
            const tile = tilesById.get(id) ?? placeholderTile(id);
            const nestedTiles = state.liveThreadIds.flatMap((childId) => {
              const child = tilesById.get(childId);
              if (!child || child.parentId !== id || !expandedParent(id)) return [];
              return [child];
            });
            return (
              <SortableLiveTile
                key={id}
                environmentId={props.environmentId}
                projectId={props.projectId}
                tile={tile}
                selected={state.selectedForMasterIds.includes(id)}
                collapsed={collapsedIds.has(id)}
                showParentLink={tile.parentTitle !== null && !expandedParent(tile.parentId)}
                snapshot={props.snapshotFor?.(id)}
                snapshotFor={props.snapshotFor}
                onCollapsedChange={(collapsed) => setCollapsed(id, collapsed)}
                nestedTiles={nestedTiles}
                nestedSelected={(childId) => state.selectedForMasterIds.includes(childId)}
                nestedCollapsed={(childId) => collapsedIds.has(childId)}
                onNestedCollapsed={setCollapsed}
              />
            );
          })}
        </div>
      </SortableContext>
    </DndContext>
  );
}

function placeholderTile(id: string): LiveTileModel {
  return {
    id,
    title: id,
    providerLabel: id,
    branchLabel: null,
    status: "idle",
    parentId: null,
    parentTitle: null,
    runtimeMode: "full-access",
    interactionMode: "default",
  };
}
