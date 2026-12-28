import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import {
  buildConnectedDelegatedSignature,
  deriveSidebarDelegatedChildren,
  foldSidebarDelegatedChildren,
  formatDelegatedProviderModelLabel,
  mergeExcludedDelegatedScopedKeys,
  resolveDelegatedTreeSnapshotAuthority,
  type DelegatedChildStatusTone,
  type DelegatedLayoutSnapshotUpdate,
  type ParentDelegatedSignalThread,
  type SidebarDelegatedChildRow,
} from "@t3tools/client-runtime/state/thread-subagents";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { EnvironmentMachineKind, ScopedThreadRef } from "@t3tools/contracts/environment";
import { T, useGT, useMessages } from "gt-react";
import { ChevronDownIcon, ChevronUpIcon } from "lucide-react";
import {
  useLayoutEffect,
  useState,
  type DragEvent as ReactDragEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";

import { observeVisibleAnimation } from "~/lib/visibleAnimation";
import { cn } from "~/lib/utils";
import { useHiddenThreadKeys, useSubagentChildShellsComplete } from "~/state/entities";
import { useLinkedThreadOpener } from "~/state/linkedThreadView";
import { delegatedEnvironmentShellAuthorityAtom } from "~/state/shell";
import { environmentThreadDetails } from "~/state/threads";
import { textDirection } from "~/textDirection";

import { EnvironmentMachineIcon } from "../EnvironmentMachineIcon";
import { AgentElapsed } from "../chat/AgentElapsed";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import { getTriggerDisplayModelName } from "../chat/providerIconUtils";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { RelativeTimeLabel, type SidebarProviderEntry } from "./SidebarThreadRow";

const STATUS_DOT_CLASS_NAME: Record<DelegatedChildStatusTone, string> = {
  working:
    "bg-info motion-safe:animate-pulse [animation-play-state:var(--visible-animation-state,running)]",
  waiting: "bg-warning",
  done: "bg-success",
  failed: "bg-destructive",
  stopped: "bg-muted-foreground/50",
};

function stopPointerOrMousePropagation(
  event: ReactPointerEvent | ReactMouseEvent | ReactDragEvent,
) {
  event.stopPropagation();
}

function stopChildKeyDownPropagation(event: ReactKeyboardEvent) {
  if (event.key === "Enter" || event.key === " " || event.key === "F2" || event.key === "Escape") {
    event.stopPropagation();
  }
}

function resolveStatusLabel(gt: ReturnType<typeof useGT>, tone: DelegatedChildStatusTone): string {
  switch (tone) {
    case "working":
      return gt({ context: "delegated agent status" })`Working`;
    case "waiting":
      return gt({ context: "delegated agent status" })`Waiting`;
    case "done":
      return gt({ context: "delegated agent status" })`Done`;
    case "failed":
      return gt({ context: "delegated agent status" })`Failed`;
    case "stopped":
      return gt({ context: "delegated agent status" })`Stopped`;
  }
}

export type SidebarDelegatedLayoutSnapshot = DelegatedLayoutSnapshotUpdate;

export interface SidebarDelegatedTreeProps {
  readonly parentRef: ScopedThreadRef;
  readonly parentKey: string;
  readonly parentThread?: ParentDelegatedSignalThread | undefined;
  readonly parentFresh?: boolean | undefined;
  readonly parentSignalSignature?: string | undefined;
  readonly connectedChildren: ReadonlyArray<EnvironmentThreadShell>;
  readonly connectedEnvironmentIds: ReadonlySet<EnvironmentId>;
  readonly excludedScopedKeys: ReadonlySet<string>;
  readonly activeThreadKey: string | null;
  readonly environmentLabelById: ReadonlyMap<EnvironmentId, string>;
  readonly environmentMachineById: ReadonlyMap<EnvironmentId, EnvironmentMachineKind>;
  readonly providerEntriesByEnvironment: ReadonlyMap<
    string,
    ReadonlyMap<string, SidebarProviderEntry>
  >;
  readonly onOpenLocalThread: (threadRef: ScopedThreadRef) => void;
  readonly onBeforeNavigate?: (() => void) | undefined;
  readonly onCollapse?: (() => void) | undefined;
  readonly onDelegatedLayoutChange?:
    | ((parentKey: string, snapshot: SidebarDelegatedLayoutSnapshot | null) => void)
    | undefined;
}

function SidebarDelegatedChildItem(props: {
  readonly parentRef: ScopedThreadRef;
  readonly parentKey: string;
  readonly row: SidebarDelegatedChildRow;
  readonly isLast: boolean;
  readonly isActive: boolean;
  readonly environmentMachine: EnvironmentMachineKind;
  readonly providerEntry: SidebarProviderEntry | null;
  readonly onOpenLocalThread: (threadRef: ScopedThreadRef) => void;
  readonly onBeforeNavigate?: (() => void) | undefined;
}) {
  const gt = useGT();
  const { row, providerEntry } = props;
  const opener = useLinkedThreadOpener(props.parentRef, row.remoteChild ?? undefined, row.title);

  const matchedCatalogModel =
    providerEntry && row.modelSlug
      ? providerEntry.models.find(
          (model) =>
            model.slug === row.modelSlug || model.aliases?.includes(row.modelSlug ?? "") === true,
        )
      : undefined;
  const resolvedModelName = matchedCatalogModel
    ? getTriggerDisplayModelName(matchedCatalogModel, providerEntry?.driverKind)
    : null;
  const { driverKind, providerLabel, combinedLabel } = formatDelegatedProviderModelLabel({
    providerInstanceId: row.providerInstanceId,
    modelSlug: row.modelSlug,
    providerDisplayName: providerEntry?.displayName,
    resolvedModelName,
    driverKind: providerEntry?.driverKind,
  });

  const machineLabel = row.isRemote
    ? (row.environmentLabel ?? gt`Remote`)
    : (row.environmentLabel ?? gt`Local`);
  const statusLabel = resolveStatusLabel(gt, row.statusTone);
  const navigable = row.remoteChild !== null ? opener !== null : row.threadId !== null;

  const handleActivate = (event: ReactMouseEvent) => {
    event.preventDefault();
    event.stopPropagation();
    if (row.remoteChild !== null) {
      props.onBeforeNavigate?.();
      opener?.open("main");
      return;
    }
    if (row.threadId !== null) {
      props.onBeforeNavigate?.();
      props.onOpenLocalThread(scopeThreadRef(row.environmentId, row.threadId));
    }
  };

  const tooltipText = (
    <span className="flex flex-col gap-0.5 text-left">
      <span className="font-medium text-foreground">{row.title}</span>
      <span className="text-2xs text-muted-foreground">
        {[machineLabel, combinedLabel, statusLabel].filter(Boolean).join(" · ")}
      </span>
    </span>
  );

  const content = (
    <>
      <span className="flex min-w-0 items-center gap-1.5">
        <span
          ref={row.statusTone === "working" ? observeVisibleAnimation : undefined}
          aria-hidden
          data-status-tone={row.statusTone}
          className={cn("size-1.5 shrink-0 rounded-full", STATUS_DOT_CLASS_NAME[row.statusTone])}
        />
        <span
          className={cn(
            "min-w-0 flex-1 truncate text-xs leading-tight",
            props.isActive
              ? "font-medium text-sidebar-foreground"
              : row.active
                ? "font-medium text-sidebar-foreground/95"
                : "font-normal text-sidebar-foreground/80 group-hover/delegated-child:text-sidebar-foreground",
          )}
          dir={textDirection(row.title)}
        >
          {row.title}
        </span>
        <span className="shrink-0 text-3xs leading-tight text-secondary-label tabular-nums">
          {row.startedAt !== null && (row.active || row.completedAt !== null) ? (
            <AgentElapsed
              agent={{
                status: row.status,
                startedAt: row.startedAt,
                completedAt: row.completedAt,
              }}
              compact
            />
          ) : (
            <RelativeTimeLabel timestamp={row.updatedAt} />
          )}
        </span>
      </span>
      <span className="mt-0.5 flex min-w-0 items-center gap-1.5 pl-3">
        <span className="inline-flex max-w-[48%] shrink-0 items-center gap-1 rounded-sm bg-sidebar-row-hover px-1 py-px text-3xs leading-tight text-secondary-label">
          <EnvironmentMachineIcon
            aria-hidden
            kind={props.environmentMachine}
            className="size-2.5 shrink-0 opacity-75"
          />
          <span className="min-w-0 truncate" dir={textDirection(machineLabel)}>
            {machineLabel}
          </span>
        </span>
        {combinedLabel ? (
          <span className="flex min-w-0 flex-1 items-center gap-1 text-3xs leading-tight text-secondary-label">
            {driverKind ? (
              <ProviderInstanceIcon
                driverKind={driverKind}
                displayName={providerLabel ?? driverKind}
                accentColor={providerEntry?.accentColor}
                acpRegistryAgentId={providerEntry?.acpRegistryAgentId}
                acpRegistryIconUrl={providerEntry?.acpRegistryIconUrl}
                size="compact"
                iconClassName="size-2.5 shrink-0 opacity-75"
              />
            ) : null}
            <span className="min-w-0 truncate" dir="auto">
              {combinedLabel}
            </span>
          </span>
        ) : null}
      </span>
    </>
  );

  const rowClassName = cn(
    "group/delegated-child flex w-full flex-col rounded-md px-2 py-1 text-left outline-none select-none",
    navigable
      ? cn(
          "cursor-pointer focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
          props.isActive
            ? "bg-sidebar-row-active text-sidebar-foreground light:ring-1 light:ring-inset light:ring-sidebar-border/70"
            : "hover:bg-sidebar-row-hover",
        )
      : "cursor-default",
  );

  return (
    <div className="relative ps-3.5" data-testid="sidebar-delegated-child">
      <span
        aria-hidden
        className="pointer-events-none absolute start-1.5 top-0 bottom-0 w-2 text-sidebar-foreground/20"
      >
        {props.isLast ? null : (
          <span className="absolute inset-y-0 start-0 border-s border-current" />
        )}
        <span className="absolute start-0 top-0 h-3 w-full rounded-es border-s border-b border-current" />
      </span>
      <SharedTooltipTrigger
        side="right"
        label={tooltipText}
        render={
          navigable ? (
            <button
              type="button"
              data-sidebar-row={`delegated:${props.parentKey}:${row.key}`}
              data-sidebar-parent={props.parentKey}
              data-delegated-child-key={row.key}
              aria-current={props.isActive ? "page" : undefined}
              aria-label={`${row.title}, ${machineLabel}, ${statusLabel}`}
              onPointerDown={stopPointerOrMousePropagation}
              onClick={handleActivate}
              onDoubleClick={stopPointerOrMousePropagation}
              onDragStart={stopPointerOrMousePropagation}
              onContextMenu={stopPointerOrMousePropagation}
              onKeyDown={stopChildKeyDownPropagation}
              className={rowClassName}
            />
          ) : (
            <div data-delegated-child-key={row.key} className={rowClassName} />
          )
        }
      >
        {content}
      </SharedTooltipTrigger>
    </div>
  );
}

/**
 * Mounted only while its parent row is expanded so `subagentsSourceAtom` is lazy
 * and never subscribes for collapsed sidebar rows.
 */
export function SidebarDelegatedTree(props: SidebarDelegatedTreeProps) {
  const gt = useGT();
  const messages = useMessages();
  const { parentRef, parentKey, parentSignalSignature, onDelegatedLayoutChange } = props;
  const [showAllCompleted, setShowAllCompleted] = useState(false);
  const projection = useAtomValue(environmentThreadDetails.subagentsSourceAtom(parentRef));
  const detailStatus = useAtomValue(environmentThreadDetails.statusAtom(parentRef));
  const detailSynchronized = useAtomValue(environmentThreadDetails.synchronizedAtom(parentRef));
  const childShellsComplete = useSubagentChildShellsComplete(parentRef);
  const environmentShellAuthority = useAtomValue(delegatedEnvironmentShellAuthorityAtom);
  const hiddenThreadKeys = useHiddenThreadKeys();
  const excludedScopedKeys = mergeExcludedDelegatedScopedKeys(
    props.excludedScopedKeys,
    hiddenThreadKeys,
  );
  const parentFresh =
    props.parentFresh ?? props.connectedEnvironmentIds.has(parentRef.environmentId);
  const rows = deriveSidebarDelegatedChildren({
    parentRef,
    parentFresh,
    projection,
    connectedChildren: props.connectedChildren,
    connectedEnvironmentIds: props.connectedEnvironmentIds,
    excludedScopedKeys,
    environmentShellAuthority,
    childShellsComplete,
    environmentLabelById: props.environmentLabelById,
    resolve: messages,
  });
  const { visibleRows, hiddenCompletedCount, canShowFewer } = foldSidebarDelegatedChildren({
    rows,
    showAllCompleted,
    activeThreadKey: props.activeThreadKey,
  });
  const rowSignature = rows.map((row) => row.key).join("|");
  const visibleSignature = `${visibleRows.map((row) => row.key).join("|")}:${hiddenCompletedCount}:${canShowFewer ? 1 : 0}`;
  const rawConnectedSignature = buildConnectedDelegatedSignature(
    props.connectedChildren,
    props.connectedEnvironmentIds,
  );
  const activeCount = rows.filter((row) => row.active).length;
  const { authoritative, loading } = resolveDelegatedTreeSnapshotAuthority({
    detailStatus,
    detailSynchronized,
    parentFresh,
    count: rows.length,
    activeCount,
    parentThread: props.parentThread,
    projection,
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- notifies the parent sidebar list to refresh layout measurements and shift guard on placeholder/hydrated transitions, row changes, and fold toggles
  useLayoutEffect(() => {
    onDelegatedLayoutChange?.(parentKey, {
      count: rows.length,
      activeCount,
      signature: rowSignature,
      renderedSignature: visibleSignature,
      childKeys: rowSignature.length > 0 ? rowSignature.split("|") : [],
      rawConnectedSignature,
      parentSignalSignature,
      loading,
      authoritative,
    });
  }, [
    activeCount,
    authoritative,
    loading,
    onDelegatedLayoutChange,
    parentKey,
    parentSignalSignature,
    rawConnectedSignature,
    rowSignature,
    rows.length,
    visibleSignature,
  ]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- clears rendered layout state on unmount without erasing remembered disclosure counts
  useLayoutEffect(() => {
    return () => {
      onDelegatedLayoutChange?.(parentKey, null);
    };
  }, [onDelegatedLayoutChange, parentKey]);

  const headerLabel =
    rows.length > 0
      ? activeCount > 0 && activeCount < rows.length
        ? gt`Delegated agents (${{ active: activeCount }}/${{ total: rows.length }})`
        : gt`Delegated agents (${{ count: rows.length }})`
      : gt`Delegated agents`;
  const collapseLabel = gt({ context: "verb, collapses delegated agent list" })`Collapse`;
  const collapseAriaLabel = gt`Collapse delegated agents`;
  const showOlderLabel = gt`Show ${{ count: hiddenCompletedCount }} older`;
  const showFewerLabel = gt({
    context: "verb, hides older completed delegated agents",
  })`Show fewer`;

  const handleCollapse = (event: ReactMouseEvent) => {
    event.preventDefault();
    event.stopPropagation();
    props.onCollapse?.();
  };

  const handleToggleOlderCompleted = (event: ReactMouseEvent) => {
    event.preventDefault();
    event.stopPropagation();
    setShowAllCompleted((current) => !current);
  };

  return (
    <div
      data-testid="sidebar-delegated-tree"
      data-delegated-parent={parentKey}
      onPointerDown={stopPointerOrMousePropagation}
      onClick={stopPointerOrMousePropagation}
      onDoubleClick={stopPointerOrMousePropagation}
      onDragStart={stopPointerOrMousePropagation}
      onContextMenu={stopPointerOrMousePropagation}
      className="mt-0.5 flex flex-col gap-0.5 ps-2 pe-0.5 pb-1"
    >
      {props.onCollapse ? (
        <button
          type="button"
          data-testid="sidebar-delegated-collapse-bar"
          data-sidebar-action-for={parentKey}
          aria-label={collapseAriaLabel}
          onPointerDown={stopPointerOrMousePropagation}
          onClick={handleCollapse}
          onDoubleClick={stopPointerOrMousePropagation}
          onDragStart={stopPointerOrMousePropagation}
          onContextMenu={stopPointerOrMousePropagation}
          onKeyDown={stopChildKeyDownPropagation}
          className="group/delegated-header flex w-full cursor-pointer items-center justify-between gap-1.5 rounded-md px-1.5 py-1 text-left text-2xs font-medium text-secondary-label outline-none transition-colors hover:bg-sidebar-row-hover hover:text-sidebar-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        >
          <span className="flex min-w-0 items-center gap-1">
            <ChevronDownIcon
              aria-hidden
              className={cn(
                "size-3 shrink-0",
                activeCount > 0 ? "text-info-foreground" : "text-secondary-label",
              )}
            />
            <span className="min-w-0 truncate">{headerLabel}</span>
          </span>
          <span className="shrink-0 rounded border border-sidebar-border/70 bg-sidebar-row-hover/50 px-1.5 py-px text-3xs font-medium text-secondary-label transition-colors group-hover/delegated-header:border-sidebar-border group-hover/delegated-header:bg-sidebar-row-hover group-hover/delegated-header:text-sidebar-foreground">
            {collapseLabel}
          </span>
        </button>
      ) : null}
      {visibleRows.length > 0 ? (
        visibleRows.map((row, index) => {
          const childScopedKey =
            row.threadId === null
              ? null
              : scopedThreadKey(scopeThreadRef(row.environmentId, row.threadId));
          const providerEntry =
            row.providerInstanceId === null
              ? null
              : (props.providerEntriesByEnvironment
                  .get(row.environmentId)
                  ?.get(row.providerInstanceId) ?? null);
          const environmentMachine =
            props.environmentMachineById.get(row.environmentId) ??
            (row.isRemote ? "server" : "desktop");
          return (
            <SidebarDelegatedChildItem
              key={row.key}
              parentRef={parentRef}
              parentKey={parentKey}
              row={row}
              isLast={index === visibleRows.length - 1}
              isActive={childScopedKey !== null && childScopedKey === props.activeThreadKey}
              environmentMachine={environmentMachine}
              providerEntry={providerEntry}
              onOpenLocalThread={props.onOpenLocalThread}
              onBeforeNavigate={props.onBeforeNavigate}
            />
          );
        })
      ) : loading ? (
        <div className="ps-3.5 py-1 text-2xs text-muted-foreground">
          <T>Loading agents…</T>
        </div>
      ) : (
        <div className="ps-3.5 py-1 text-2xs text-muted-foreground">
          <T>No delegated agents</T>
        </div>
      )}
      {hiddenCompletedCount > 0 || canShowFewer ? (
        <div className="ps-3.5 pt-0.5">
          <button
            type="button"
            data-testid="sidebar-delegated-fold-toggle"
            data-sidebar-action-for={parentKey}
            aria-expanded={showAllCompleted}
            onPointerDown={stopPointerOrMousePropagation}
            onClick={handleToggleOlderCompleted}
            onDoubleClick={stopPointerOrMousePropagation}
            onDragStart={stopPointerOrMousePropagation}
            onContextMenu={stopPointerOrMousePropagation}
            onKeyDown={stopChildKeyDownPropagation}
            className="flex w-full cursor-pointer items-center gap-1 rounded-md px-2 py-1 text-left text-2xs font-medium text-secondary-label outline-none transition-colors hover:bg-sidebar-row-hover hover:text-sidebar-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          >
            {hiddenCompletedCount > 0 ? (
              <>
                <ChevronDownIcon aria-hidden className="size-3 shrink-0" />
                <span className="truncate">{showOlderLabel}</span>
              </>
            ) : (
              <>
                <ChevronUpIcon aria-hidden className="size-3 shrink-0" />
                <span className="truncate">{showFewerLabel}</span>
              </>
            )}
          </button>
        </div>
      ) : null}
    </div>
  );
}
