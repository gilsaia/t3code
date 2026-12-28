import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import type { EnvironmentId, NodeId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { PROVIDER_DISPLAY_NAMES } from "@t3tools/contracts/model";
import {
  canStopNativeSubagent,
  isOrchestrationV2WorkActive,
  orchestrationV2SubagentDisplayStatus,
  type OrchestrationV2Subagent,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadShell,
  type OrchestrationV2TurnItemStatus,
} from "@t3tools/contracts/orchestrationV2";
import {
  isProviderDriverKind,
  type ProviderDriverKind,
  type ProviderInstanceId,
} from "@t3tools/contracts/providerInstance";
import { copySorted } from "@t3tools/shared/Array";
import { formatModelSlugName } from "@t3tools/shared/model";

import { scopedThreadKey, scopeThreadRef } from "../environment/scoped.ts";
import { resolveLinkedThreadOpen } from "../linkedThread.ts";
import { sideThreadKindOf } from "../sideThread.ts";
import { parseThreadKey } from "./entities.ts";
import type { EnvironmentShellState } from "./environmentShells.ts";
import type { EnvironmentThreadShell, ThreadRunSummary, ThreadRuntimeSummary } from "./models.ts";
import type { EnvironmentThreadStatus } from "./threadState.ts";
import { formatSubagentDisplayTitle } from "./subagentDisplay.ts";
import {
  deriveWorkflowGroups,
  isActiveSubagentStatus,
  isTerminalSubagentStatus,
  projectedSubagentsToRuntime,
  promptTitle,
  type SubagentWorkflowGroup,
} from "./subagentRuntime.ts";
import { selectLatestSubagentsByChildThread } from "./threadRelationships.ts";
import { resolveActiveThreadRun } from "./threadWorkflows.ts";
import { mSource, msg, plural, part } from "gt-i18n";
import type { M } from "gt-i18n";

type Projection = OrchestrationV2ThreadProjection;
type Subagent = OrchestrationV2Subagent;
type RunId = Projection["runs"][number]["id"];

export interface ThreadTurnSubagents {
  readonly runId: RunId | null;
  readonly turnActive: boolean;
  /** No later turn has run since these agents' turn. */
  readonly latestTurn: boolean;
  readonly subagents: ReadonlyArray<Subagent>;
  readonly liveCount: number;
  readonly settledCount: number;
}

export interface SubagentPillSegment {
  readonly label: string;
  readonly accessibilityLabel: string;
}

function orderKey(subagent: Subagent): number {
  return DateTime.toEpochMillis(subagent.startedAt ?? subagent.updatedAt);
}

function deduplicateSubagentsByThread(subagents: ReadonlyArray<Subagent>): ReadonlyArray<Subagent> {
  const latestByChildThread = selectLatestSubagentsByChildThread(subagents);
  const latestByRemoteKey = new Map<string, Subagent>();
  const threadless: Subagent[] = [];
  for (const subagent of subagents) {
    if (subagent.childThreadId !== null) continue;
    if (subagent.remoteChild !== undefined) {
      const key = `${subagent.remoteChild.environmentId}:${subagent.remoteChild.threadId}`;
      const existing = latestByRemoteKey.get(key);
      if (existing === undefined || isPreferredRemoteSubagent(subagent, existing)) {
        latestByRemoteKey.set(key, subagent);
      }
      continue;
    }
    threadless.push(subagent);
  }
  return [...latestByChildThread.values(), ...latestByRemoteKey.values(), ...threadless];
}

/** A settled child missing from a settled family read was archived or deleted. */
function isGoneChildSubagent(subagent: Subagent, shellIds: ReadonlySet<ThreadId>): boolean {
  return (
    subagent.childThreadId !== null &&
    !shellIds.has(subagent.childThreadId) &&
    !isOrchestrationV2WorkActive(normalizeSubagentStatus(subagent.status))
  );
}

export function deriveThreadTurnSubagents(
  projection: Pick<Projection, "runs" | "subagents">,
  family?: {
    readonly shells: ReadonlyArray<OrchestrationV2ThreadShell>;
    /** True once a settled family read backs `shells`, so a missing child shell means it is gone. */
    readonly childShellsComplete?: boolean | undefined;
  },
): ThreadTurnSubagents | null {
  const rolledBackRunIds = new Set(
    projection.runs.filter((run) => run.status === "rolled_back").map((run) => run.id),
  );
  const shellIds =
    family?.childShellsComplete === true ? new Set(family.shells.map((shell) => shell.id)) : null;
  const eligible = projection.subagents.filter(
    (subagent) =>
      (subagent.runId === null || !rolledBackRunIds.has(subagent.runId)) &&
      (shellIds === null || !isGoneChildSubagent(subagent, shellIds)),
  );
  const [first] = eligible;
  if (first === undefined) return null;
  const activeRun = resolveActiveThreadRun(projection);
  const latestUpdated = eligible.reduce(
    (latest, subagent) =>
      DateTime.toEpochMillis(subagent.updatedAt) > DateTime.toEpochMillis(latest.updatedAt)
        ? subagent
        : latest,
    first,
  );
  // Ordinal, not array position: a reordered queue can leave the projection's runs out of order.
  // Queued and never-started runs have not replaced anything yet.
  const latestStartedRun = projection.runs.reduce<Projection["runs"][number] | null>(
    (latest, run) =>
      run.startedAt !== null &&
      !rolledBackRunIds.has(run.id) &&
      (latest === null || run.ordinal > latest.ordinal)
        ? run
        : latest,
    null,
  );
  const latestStartedRunHasAgents =
    latestStartedRun !== null &&
    eligible.some((subagent) => subagent.runId === latestStartedRun.id);
  const runId =
    activeRun?.id ?? (latestStartedRunHasAgents ? latestStartedRun.id : latestUpdated.runId);
  const subagents = copySorted(
    deduplicateSubagentsByThread(
      eligible.filter(
        (subagent) =>
          subagent.runId === runId ||
          isActiveSubagentStatus(subagent.status) ||
          subagent.workflow !== undefined,
      ),
    ),
    (left, right) => orderKey(left) - orderKey(right) || left.id.localeCompare(right.id),
  );
  if (subagents.length === 0) return null;

  let liveCount = 0;
  let settledCount = 0;
  for (const subagent of subagents) {
    if (isActiveSubagentStatus(subagent.status)) liveCount += 1;
    else if (isTerminalSubagentStatus(subagent.status)) settledCount += 1;
  }
  return {
    runId,
    turnActive: activeRun !== null,
    latestTurn: runId === null || latestStartedRun === null || runId === latestStartedRun.id,
    subagents,
    liveCount,
    settledCount,
  };
}

export function resolveSubagentPillSegment(
  turn: ThreadTurnSubagents | null,
  resolve: M = mSource,
): SubagentPillSegment | null {
  if (turn === null) return null;
  // Finished agents stay reachable until a later turn replaces them; workflows always stay reachable.
  if (
    !turn.turnActive &&
    !turn.latestTurn &&
    turn.liveCount === 0 &&
    !turn.subagents.some((subagent) => subagent.workflow !== undefined)
  ) {
    return null;
  }
  const total = turn.subagents.length;
  if (turn.liveCount > 0) {
    return {
      label: `${turn.liveCount}/${total}`,
      accessibilityLabel: resolve(
        msg`${plural(
          { total },
          {
            one: part`${{ live: turn.liveCount }} of ${{ total }} agent working`,
            other: part`${{ live: turn.liveCount }} of ${{ total }} agents working`,
          },
        )}`,
      ),
    };
  }
  return {
    label: resolve(msg`${{ count: turn.settledCount }} done`),
    accessibilityLabel: resolve(
      msg`${plural(
        { count: turn.settledCount },
        {
          one: part`${{ count: turn.settledCount }} agent done`,
          other: part`${{ count: turn.settledCount }} agents done`,
        },
      )}`,
    ),
  };
}

export interface SubagentThreadTarget {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  /** Set when the thread is read through the environment that links to it, not opened there. */
  readonly linked?: { readonly viaEnvironmentId: EnvironmentId; readonly label: string };
}

/**
 * Where an agent's thread opens: here, in the linked environment that runs it when this app is
 * connected there, or read-only through this environment's link. Once the link is gone a saved
 * environment opens in place, where the app can reconnect to it; with neither, the read-only view
 * says what to link again. Null when there is no thread.
 */
export function subagentThreadTarget(
  subagent: Pick<Subagent, "childThreadId" | "remoteChild">,
  environmentId: EnvironmentId,
  ownConnection: (environmentId: EnvironmentId) => { readonly connected: boolean } | undefined,
  /** Whether `environmentId` still holds a link to the given environment. */
  isLinked: (environmentId: EnvironmentId) => boolean,
): SubagentThreadTarget | null {
  if (subagent.childThreadId !== null) {
    return { environmentId, threadId: subagent.childThreadId };
  }
  const remote = subagent.remoteChild;
  if (remote === undefined) return null;
  const target = { environmentId: remote.environmentId, threadId: remote.threadId };
  const open = resolveLinkedThreadOpen({
    environmentId: remote.environmentId,
    viaEnvironmentId: environmentId,
    own: ownConnection(remote.environmentId),
    linked: isLinked(remote.environmentId),
  });
  return open === "direct"
    ? target
    : { ...target, linked: { viaEnvironmentId: environmentId, label: remote.label } };
}

/** How an agent row's Stop reaches the agent, or null when it offers none. */
export function resolveSubagentStopTarget(
  subagent: Pick<
    Subagent,
    | "id"
    | "threadId"
    | "childThreadId"
    | "status"
    | "origin"
    | "driver"
    | "runId"
    | "nativeTaskRef"
    | "workflow"
  >,
) {
  if (!isActiveSubagentStatus(subagent.status)) return null;
  if (subagent.workflow !== undefined) {
    return subagent.status === "running" &&
      subagent.origin === "provider_native" &&
      subagent.driver === "claudeAgent" &&
      Boolean(subagent.nativeTaskRef?.nativeId)
      ? {
          kind: "workflow" as const,
          input: { threadId: subagent.threadId, subagentId: subagent.id },
        }
      : null;
  }
  if (subagent.origin === "app_owned" && subagent.childThreadId !== null) {
    return {
      kind: "subagent" as const,
      input: { threadId: subagent.threadId, subagentId: subagent.id },
    };
  }
  if (canStopNativeSubagent(subagent)) {
    return {
      kind: "subagent" as const,
      input: { threadId: subagent.threadId, subagentId: subagent.id },
    };
  }
  return null;
}

const VALID_SUBAGENT_STATUSES = new Set<string>([
  "idle",
  "pending",
  "running",
  "waiting",
  "completed",
  "failed",
  "cancelled",
  "interrupted",
]);

export function normalizeSubagentStatus(
  status: string | null | undefined,
): OrchestrationV2TurnItemStatus {
  if (status === "preparing" || status === "starting" || status === "queued") return "pending";
  if (status === "in_progress") return "running";
  if (status === "blocked") return "waiting";
  if (status === "error") return "failed";
  if (status === "rolled_back") return "interrupted";
  return status !== null && status !== undefined && VALID_SUBAGENT_STATUSES.has(status)
    ? (status as OrchestrationV2TurnItemStatus)
    : "idle";
}

function shellSubagentStatus(
  shell: Pick<OrchestrationV2ThreadShell, "activityRunStatus" | "status">,
): OrchestrationV2TurnItemStatus {
  return normalizeSubagentStatus(
    shell.activityRunStatus ?? (shell.status === "queued" ? "pending" : shell.status),
  );
}

export function isSubagentShellActive(
  shell: Pick<OrchestrationV2ThreadShell, "activityRunStatus" | "status">,
): boolean {
  return isOrchestrationV2WorkActive(shellSubagentStatus(shell));
}

function dateTimeMillis(value: DateTime.Utc | null | undefined): number {
  return value ? DateTime.toEpochMillis(value) : 0;
}

export interface SubagentShellTimingSource {
  readonly status: string;
  readonly activityRunStatus?: string | null | undefined;
  readonly activityRunStartedAt?: DateTime.Utc | null | undefined;
  readonly latestRunRequestedAt?: DateTime.Utc | null | undefined;
  readonly latestRunStartedAt?: DateTime.Utc | null | undefined;
  readonly latestRunCompletedAt?: DateTime.Utc | null | undefined;
  readonly updatedAt?: DateTime.Utc | null | undefined;
}

export function resolveShellReconciledSubagentTiming(
  agentRefMs: number,
  childShell: SubagentShellTimingSource,
): {
  readonly status: OrchestrationV2TurnItemStatus;
  readonly startedAt: DateTime.Utc | null;
  readonly completedAt: DateTime.Utc | null;
  readonly updatedAt: DateTime.Utc | null;
} | null {
  const liveStatus =
    childShell.activityRunStatus ?? (childShell.status === "queued" ? "queued" : null);
  const latestRunMs = Math.max(
    dateTimeMillis(childShell.latestRunRequestedAt),
    dateTimeMillis(childShell.latestRunStartedAt),
  );
  if (liveStatus === null && !(latestRunMs > 0 && latestRunMs > agentRefMs)) return null;
  const startedAt =
    liveStatus !== null
      ? (childShell.activityRunStartedAt ?? null)
      : (childShell.latestRunStartedAt ?? null);
  const completedAt = liveStatus !== null ? null : (childShell.latestRunCompletedAt ?? null);
  return {
    status: normalizeSubagentStatus(liveStatus ?? childShell.status),
    startedAt,
    completedAt,
    updatedAt: completedAt ?? startedAt ?? childShell.updatedAt ?? null,
  };
}

export function reconcileProjectedSubagentWithShell(
  subagent: Subagent,
  childShell: SubagentShellTimingSource | null,
): Subagent {
  if (
    childShell === null ||
    subagent.workflow !== undefined ||
    isActiveSubagentStatus(subagent.status)
  ) {
    return subagent;
  }
  const timing = resolveShellReconciledSubagentTiming(
    dateTimeMillis(subagent.completedAt ?? subagent.updatedAt ?? subagent.startedAt),
    childShell,
  );
  if (timing === null) return subagent;
  const { progress: _progress, ...rest } = subagent;
  return {
    ...rest,
    status: timing.status,
    startedAt: timing.startedAt,
    completedAt: timing.completedAt,
    updatedAt: timing.updatedAt ?? subagent.updatedAt,
    result: null,
  };
}

function remoteSubagentRank(status: OrchestrationV2TurnItemStatus): number {
  if (!isOrchestrationV2WorkActive(status)) return 0;
  return status === "pending" ? 1 : 2;
}

/** Which of two tasks sent to the same linked-environment thread shows that thread's live state. */
export function isPreferredRemoteSubagent(candidate: Subagent, current: Subagent): boolean {
  const currentRank = remoteSubagentRank(normalizeSubagentStatus(current.status));
  const candidateRank = remoteSubagentRank(normalizeSubagentStatus(candidate.status));
  if (currentRank !== candidateRank) return candidateRank > currentRank;
  const candidateMs = dateTimeMillis(candidate.startedAt ?? candidate.updatedAt);
  const currentMs = dateTimeMillis(current.startedAt ?? current.updatedAt);
  if (candidateMs !== currentMs) return candidateMs > currentMs;
  const candidateUpdated = dateTimeMillis(candidate.updatedAt);
  const currentUpdated = dateTimeMillis(current.updatedAt);
  if (candidateUpdated !== currentUpdated) return candidateUpdated > currentUpdated;
  return candidate.id >= current.id;
}

export type OverviewSubagentStopTarget =
  | {
      readonly kind: "workflow" | "subagent";
      readonly input: { readonly threadId: ThreadId; readonly subagentId: NodeId };
    }
  | { readonly kind: "thread"; readonly input: { readonly threadId: ThreadId } };

/**
 * Resolves how Stop reaches a subagent row in an Agents overview, reusing
 * `resolveSubagentStopTarget` with thread-level fallback only for active app-owned children.
 */
export function resolveOverviewSubagentStopTarget(input: {
  readonly subagent: Subagent | null;
  readonly childThreadId: ThreadId | null;
  readonly childShell: Pick<OrchestrationV2ThreadShell, "lineage" | "creationSource"> | null;
  readonly active: boolean;
}): OverviewSubagentStopTarget | null {
  if (input.subagent !== null) {
    const projectedTarget = resolveSubagentStopTarget(input.subagent);
    if (projectedTarget !== null) return projectedTarget;
    if (input.subagent.origin === "provider_native") return null;
  }
  if (
    input.active &&
    input.childThreadId !== null &&
    input.childShell !== null &&
    sideThreadKindOf(input.childShell) === "subagent"
  ) {
    return { kind: "thread", input: { threadId: input.childThreadId } };
  }
  return null;
}

export interface ThreadSubagentOverviewRow {
  readonly key: string;
  readonly depth: number;
  readonly parentThreadId: ThreadId;
  readonly childThreadId: ThreadId | null;
  readonly subagent: Subagent | null;
  readonly rawSubagent: Subagent | null;
  readonly childShell: OrchestrationV2ThreadShell | null;
  readonly workflowGroup: SubagentWorkflowGroup | null;
  readonly stopTarget: OverviewSubagentStopTarget | null;
  readonly status: OrchestrationV2TurnItemStatus;
  readonly active: boolean;
  readonly subtreeActive: boolean;
  readonly childCount: number;
  readonly startedAt: DateTime.Utc | null;
  readonly completedAt: DateTime.Utc | null;
  readonly updatedAt: DateTime.Utc | null;
  readonly sortTimeMs: number;
}

export interface ThreadSubagentsOverview {
  readonly rows: ReadonlyArray<ThreadSubagentOverviewRow>;
  readonly workflowMemberDescendants: ReadonlyMap<
    ThreadId,
    ReadonlyArray<ThreadSubagentOverviewRow>
  >;
  readonly statuses: ReadonlyArray<OrchestrationV2TurnItemStatus>;
  readonly totalCount: number;
  readonly liveCount: number;
  readonly settledCount: number;
}

interface OverviewTreeNode {
  readonly row: ThreadSubagentOverviewRow;
  readonly children: ReadonlyArray<OverviewTreeNode>;
}

const workflowMembers = (group: SubagentWorkflowGroup) => [
  ...group.phases.flatMap((phase) => phase.members),
  ...group.unphasedMembers,
];

function compareOverviewNodes(left: OverviewTreeNode, right: OverviewTreeNode): number {
  if (left.row.subtreeActive !== right.row.subtreeActive) {
    return left.row.subtreeActive ? -1 : 1;
  }
  if (left.row.sortTimeMs !== right.row.sortTimeMs) {
    return right.row.sortTimeMs - left.row.sortTimeMs;
  }
  return left.row.key < right.row.key ? -1 : left.row.key > right.row.key ? 1 : 0;
}

function flattenOverviewNodes(nodes: ReadonlyArray<OverviewTreeNode>): ThreadSubagentOverviewRow[] {
  const rows: ThreadSubagentOverviewRow[] = [];
  const visit = (node: OverviewTreeNode) => {
    rows.push(node.row);
    for (const child of node.children) visit(child);
  };
  for (const node of nodes) visit(node);
  return rows;
}

function collectSubagentThreadIds(subagent: Subagent, target: Set<ThreadId>): void {
  if (subagent.childThreadId !== null) target.add(subagent.childThreadId);
  for (const agent of subagent.workflow?.agents ?? []) {
    if (agent.childThreadId != null) target.add(agent.childThreadId as ThreadId);
  }
}

export function partitionProjectionSubagents(
  projection: Pick<Projection, "runs" | "subagents"> | null | undefined,
) {
  if (projection == null) {
    return { eligible: [] as Subagent[], rolledBackOnlyChildThreadIds: new Set<ThreadId>() };
  }
  const rolledBackRunIds = new Set(
    projection.runs.filter((run) => run.status === "rolled_back").map((run) => run.id),
  );
  const eligible: Subagent[] = [];
  const kept = new Set<ThreadId>();
  const rolledBackOnly = new Set<ThreadId>();
  for (const subagent of projection.subagents) {
    if (subagent.runId !== null && rolledBackRunIds.has(subagent.runId)) {
      collectSubagentThreadIds(subagent, rolledBackOnly);
      continue;
    }
    eligible.push(subagent);
    collectSubagentThreadIds(subagent, kept);
  }
  for (const threadId of kept) rolledBackOnly.delete(threadId);
  return { eligible, rolledBackOnlyChildThreadIds: rolledBackOnly };
}

/** Excludes child shells whose ancestor is only referenced by rolled-back runs. */
export function filterNonRolledBackSubagentShells(
  shells: ReadonlyArray<OrchestrationV2ThreadShell>,
  rolledBackOnlyChildThreadIds: ReadonlySet<ThreadId>,
): ReadonlyArray<OrchestrationV2ThreadShell> {
  if (rolledBackOnlyChildThreadIds.size === 0 || shells.length === 0) return shells;
  const byId = new Map(shells.map((shell) => [shell.id, shell]));
  return shells.filter((shell) => {
    const seen = new Set<ThreadId>();
    let current: OrchestrationV2ThreadShell | undefined = shell;
    while (current !== undefined && !seen.has(current.id)) {
      if (rolledBackOnlyChildThreadIds.has(current.id)) return false;
      seen.add(current.id);
      const parentId: ThreadId | null = current.lineage.parentThreadId;
      current = parentId === null ? undefined : byId.get(parentId);
    }
    return true;
  });
}

/** Whether the thread keeps a settled delegated child that only a settled family read can prove gone. */
export function hasSettledDelegatedChild(
  projection: Pick<Projection, "runs" | "subagents"> | null | undefined,
): boolean {
  return partitionProjectionSubagents(projection).eligible.some(
    (subagent) =>
      subagent.childThreadId !== null &&
      !isOrchestrationV2WorkActive(normalizeSubagentStatus(subagent.status)),
  );
}

/** Lightweight check for whether a thread has any non-rolled-back subagents across all turns. */
export function hasAnyThreadSubagents(input: {
  readonly currentThreadId: ThreadId;
  readonly projection: Pick<Projection, "runs" | "subagents"> | null | undefined;
  readonly shells: ReadonlyArray<OrchestrationV2ThreadShell>;
  /** True once a settled family read backs `shells`, so a missing child shell means it is gone. */
  readonly childShellsComplete?: boolean | undefined;
}): boolean {
  const projection = input.projection;
  let rolledBackRunIds: Set<RunId> | null = null;
  if (projection != null && projection.subagents.length > 0) {
    for (const run of projection.runs) {
      if (run.status === "rolled_back") {
        rolledBackRunIds ??= new Set();
        rolledBackRunIds.add(run.id);
      }
    }
    let shellIds: Set<ThreadId> | null = null;
    for (const subagent of projection.subagents) {
      if (subagent.runId !== null && rolledBackRunIds?.has(subagent.runId) === true) continue;
      // Matches deriveThreadSubagentsOverview.
      if (input.childShellsComplete === true) {
        shellIds ??= new Set(input.shells.map((shell) => shell.id));
        if (isGoneChildSubagent(subagent, shellIds)) continue;
      }
      return true;
    }
  }
  if (input.shells.length === 0) return false;
  const { rolledBackOnlyChildThreadIds } =
    rolledBackRunIds === null
      ? { rolledBackOnlyChildThreadIds: new Set<ThreadId>() }
      : partitionProjectionSubagents(projection);
  return input.shells.some(
    (shell) =>
      shell.id !== input.currentThreadId &&
      !rolledBackOnlyChildThreadIds.has(shell.id) &&
      shell.lineage.parentThreadId === input.currentThreadId &&
      shell.lineage.relationshipToParent === "subagent" &&
      shell.lineage.sideChat !== true,
  );
}

function resolveFocusSubagentRunId(
  projection: Pick<Projection, "runs" | "subagents"> | null | undefined,
  eligible: ReadonlyArray<Subagent>,
): RunId | null {
  if (projection == null || eligible.length === 0) return null;
  const eligibleRunIds = new Set<RunId>();
  for (const subagent of eligible) {
    if (subagent.runId !== null) eligibleRunIds.add(subagent.runId);
  }
  const activeRun = resolveActiveThreadRun(projection);
  if (activeRun !== null && eligibleRunIds.has(activeRun.id)) {
    return activeRun.id;
  }
  let latestStartedRun: Projection["runs"][number] | null = null;
  for (const run of projection.runs) {
    if (run.status === "rolled_back" || run.startedAt === null) continue;
    if (!eligibleRunIds.has(run.id)) continue;
    if (latestStartedRun === null || run.ordinal > latestStartedRun.ordinal) {
      latestStartedRun = run;
    }
  }
  if (latestStartedRun !== null) {
    return latestStartedRun.id;
  }
  let latestUpdated = eligible[0]!;
  let latestUpdatedMs = DateTime.toEpochMillis(latestUpdated.updatedAt);
  for (let i = 1; i < eligible.length; i += 1) {
    const candidate = eligible[i]!;
    const ms = DateTime.toEpochMillis(candidate.updatedAt);
    if (ms > latestUpdatedMs) {
      latestUpdated = candidate;
      latestUpdatedMs = ms;
    }
  }
  return latestUpdated.runId;
}

export function deriveThreadSubagentsOverview(input: {
  readonly currentThreadId: ThreadId;
  readonly projection: Pick<Projection, "runs" | "subagents"> | null | undefined;
  readonly shells: ReadonlyArray<OrchestrationV2ThreadShell>;
  readonly reopenedRemoteTaskIds?: ReadonlySet<NodeId> | undefined;
  readonly isThreadHidden?: ((threadId: ThreadId) => boolean) | undefined;
  /** True once a settled family read backs `shells`, so a missing child shell means it is gone. */
  readonly childShellsComplete?: boolean | undefined;
  readonly resolve?: M;
}): ThreadSubagentsOverview {
  const resolve = input.resolve ?? mSource;
  const { eligible, rolledBackOnlyChildThreadIds } = partitionProjectionSubagents(input.projection);
  const focusRunId = resolveFocusSubagentRunId(input.projection, eligible);
  const latestByChildThread = selectLatestSubagentsByChildThread(eligible);
  // Archived and deleted children leave the active shells, but the parent keeps its record. Only a
  // settled family read proves absence; a live child stays, since its record can precede its shell.
  const goneChildThreadIds = new Set<ThreadId>();
  if (input.childShellsComplete === true) {
    const shellIds = new Set(input.shells.map((shell) => shell.id));
    for (const [childThreadId, subagent] of latestByChildThread) {
      if (
        !shellIds.has(childThreadId) &&
        !isOrchestrationV2WorkActive(normalizeSubagentStatus(subagent.status))
      ) {
        goneChildThreadIds.add(childThreadId);
      }
    }
  }
  const isHidden = (threadId: ThreadId) =>
    goneChildThreadIds.has(threadId) || input.isThreadHidden?.(threadId) === true;

  const shellsById = new Map<ThreadId, OrchestrationV2ThreadShell>();
  const childSubagentsByParentId = new Map<ThreadId, OrchestrationV2ThreadShell[]>();
  for (const shell of input.shells) {
    if (shellsById.has(shell.id)) continue;
    shellsById.set(shell.id, shell);
    if (
      isHidden(shell.id) ||
      shell.lineage.relationshipToParent !== "subagent" ||
      shell.lineage.sideChat === true
    ) {
      continue;
    }
    const parentId = shell.lineage.parentThreadId;
    if (parentId === null || parentId === shell.id) continue;
    const list = childSubagentsByParentId.get(parentId);
    if (list) list.push(shell);
    else childSubagentsByParentId.set(parentId, [shell]);
  }

  const activeSubtreeThreadIds = new Set<ThreadId>();
  for (const shell of shellsById.values()) {
    if (!isSubagentShellActive(shell)) continue;
    let current: OrchestrationV2ThreadShell | undefined = shell;
    while (current !== undefined && !activeSubtreeThreadIds.has(current.id)) {
      activeSubtreeThreadIds.add(current.id);
      const parentId: ThreadId | null = current.lineage.parentThreadId;
      if (parentId === null || parentId === input.currentThreadId) break;
      const parentShell = shellsById.get(parentId);
      if (parentShell === undefined) {
        activeSubtreeThreadIds.add(parentId);
        break;
      }
      current = parentShell;
    }
  }

  const latestByRemoteKey = new Map<string, Subagent>();
  const threadlessNative: Subagent[] = [];
  for (const subagent of eligible) {
    if (subagent.childThreadId !== null) continue;
    if (subagent.remoteChild !== undefined) {
      let candidate: Subagent = subagent;
      if (input.reopenedRemoteTaskIds?.has(subagent.id) === true) {
        const { progress: _progress, ...rest } = subagent;
        candidate = {
          ...rest,
          status: "running",
          startedAt: null,
          completedAt: null,
          result: null,
        };
      }
      const key = `${subagent.remoteChild.environmentId}:${subagent.remoteChild.threadId}`;
      const existing = latestByRemoteKey.get(key);
      if (existing === undefined || isPreferredRemoteSubagent(candidate, existing)) {
        latestByRemoteKey.set(key, candidate);
      }
      continue;
    }
    threadlessNative.push(subagent);
  }

  const visibleByChildThread = [...latestByChildThread].filter(
    ([childThreadId]) => !isHidden(childThreadId),
  );
  // Only workflow-bearing subagents produce workflow groups; skip converting ordinary rows.
  const workflowCandidates: Subagent[] = [];
  for (const [, subagent] of visibleByChildThread) {
    if (subagent.workflow !== undefined) workflowCandidates.push(subagent);
  }
  for (const subagent of latestByRemoteKey.values()) {
    if (subagent.workflow !== undefined) workflowCandidates.push(subagent);
  }
  for (const subagent of threadlessNative) {
    if (subagent.workflow !== undefined) workflowCandidates.push(subagent);
  }
  const workflowGroupsById = new Map<string, SubagentWorkflowGroup>(
    workflowCandidates.length === 0
      ? []
      : deriveWorkflowGroups(
          projectedSubagentsToRuntime(workflowCandidates).filter(
            (agent) => agent.childThreadId === null || !isHidden(agent.childThreadId as ThreadId),
          ),
          resolve,
        ).map((group) => [group.workflow.id, group]),
  );

  const workflowMemberThreadIds = new Set<ThreadId>();
  for (const group of workflowGroupsById.values()) {
    for (const member of workflowMembers(group)) {
      if (member.childThreadId !== null)
        workflowMemberThreadIds.add(member.childThreadId as ThreadId);
    }
  }

  const visited = new Set<ThreadId>([input.currentThreadId, ...workflowMemberThreadIds]);

  // Visible agents owned by this thread. Each one's launcher id is its subagent node id, which a
  // shell-only child carries as forkedFrom. A native agent launched by another agent is owned by
  // this thread too, so it nests by parentNodeId rather than shell lineage.
  interface LocalEntry {
    readonly key: string;
    readonly childThreadId: ThreadId | null;
    readonly projected: Subagent | null;
    readonly launcherId: NodeId | null;
  }
  const localEntries: LocalEntry[] = [];
  for (const [childThreadId, projected] of visibleByChildThread) {
    if (visited.has(childThreadId)) continue;
    localEntries.push({
      key: `thread:${childThreadId}`,
      childThreadId,
      projected,
      launcherId: projected.id,
    });
  }
  for (const shell of childSubagentsByParentId.get(input.currentThreadId) ?? []) {
    if (
      visited.has(shell.id) ||
      latestByChildThread.has(shell.id) ||
      rolledBackOnlyChildThreadIds.has(shell.id)
    ) {
      continue;
    }
    localEntries.push({
      key: `thread:${shell.id}`,
      childThreadId: shell.id,
      projected: null,
      launcherId: shell.forkedFrom?.type === "node" ? shell.forkedFrom.nodeId : null,
    });
  }
  for (const projected of threadlessNative) {
    localEntries.push({
      key: `subagent:${projected.id}`,
      childThreadId: null,
      projected,
      launcherId: projected.id,
    });
  }
  const launcherIds = new Set<NodeId | null>(localEntries.map((entry) => entry.launcherId));
  const nativeParentIdOf = (entry: LocalEntry) =>
    entry.projected?.origin === "provider_native" && launcherIds.has(entry.projected.parentNodeId)
      ? entry.projected.parentNodeId
      : null;
  const nestedByLauncherId = new Map<NodeId, LocalEntry[]>();
  for (const entry of localEntries) {
    const parentId = nativeParentIdOf(entry);
    if (parentId === null) continue;
    const list = nestedByLauncherId.get(parentId);
    if (list) list.push(entry);
    else nestedByLauncherId.set(parentId, [entry]);
  }
  const placedEntries = new Set<LocalEntry>();

  const buildNode = (params: {
    readonly key: string;
    readonly depth: number;
    readonly parentThreadId: ThreadId;
    readonly childThreadId: ThreadId | null;
    readonly projected: Subagent | null;
    readonly workflowGroup?: SubagentWorkflowGroup | null;
    readonly launcherId?: NodeId | null;
  }): OverviewTreeNode => {
    const { childThreadId, projected } = params;
    if (childThreadId !== null) visited.add(childThreadId);
    const childShell = childThreadId === null ? null : (shellsById.get(childThreadId) ?? null);
    const workflowGroup =
      params.workflowGroup !== undefined
        ? params.workflowGroup
        : projected === null
          ? null
          : (workflowGroupsById.get(projected.id) ?? null);
    const reconciled =
      projected === null ? null : reconcileProjectedSubagentWithShell(projected, childShell);
    const status = workflowGroup
      ? normalizeSubagentStatus(workflowGroup.workflow.status)
      : reconciled !== null
        ? normalizeSubagentStatus(reconciled.status)
        : childShell !== null
          ? shellSubagentStatus(childShell)
          : "idle";
    const active = isOrchestrationV2WorkActive(status);
    const startedAt =
      reconciled !== null
        ? reconciled.startedAt
        : active
          ? (childShell?.activityRunStartedAt ?? null)
          : (childShell?.latestRunStartedAt ?? childShell?.createdAt ?? null);
    const completedAt = active
      ? null
      : reconciled !== null
        ? reconciled.completedAt
        : (childShell?.latestRunCompletedAt ?? null);
    const updatedAt =
      childShell?.updatedAt ??
      completedAt ??
      reconciled?.updatedAt ??
      reconciled?.startedAt ??
      null;

    const childNodes: OverviewTreeNode[] = [];
    const nestedEntries =
      params.launcherId == null ? undefined : nestedByLauncherId.get(params.launcherId);
    for (const nested of nestedEntries ?? []) {
      const node = buildLocalNode(nested, params.depth + 1);
      if (node !== null) childNodes.push(node);
    }
    if (childThreadId !== null) {
      for (const nestedShell of childSubagentsByParentId.get(childThreadId) ?? []) {
        if (!visited.has(nestedShell.id)) {
          childNodes.push(
            buildNode({
              key: `thread:${nestedShell.id}`,
              depth: params.depth + 1,
              parentThreadId: childThreadId,
              childThreadId: nestedShell.id,
              projected: null,
            }),
          );
        }
      }
    }
    childNodes.sort(compareOverviewNodes);

    return {
      row: {
        key: params.key,
        depth: params.depth,
        parentThreadId: params.parentThreadId,
        childThreadId,
        subagent: reconciled,
        rawSubagent: projected,
        childShell,
        workflowGroup,
        stopTarget: resolveOverviewSubagentStopTarget({
          subagent: projected,
          childThreadId,
          childShell,
          active,
        }),
        status,
        active,
        subtreeActive: active || childNodes.some((child) => child.row.subtreeActive),
        childCount: childNodes.length,
        startedAt,
        completedAt,
        updatedAt,
        sortTimeMs: Math.max(
          dateTimeMillis(startedAt),
          dateTimeMillis(completedAt),
          dateTimeMillis(reconciled?.updatedAt),
          dateTimeMillis(childShell?.updatedAt),
          dateTimeMillis(childShell?.createdAt),
        ),
      },
      children: childNodes,
    };
  };

  /** Builds a row owned by this thread, or null when it is already shown. */
  const buildLocalNode = (entry: LocalEntry, depth: number): OverviewTreeNode | null => {
    if (placedEntries.has(entry)) return null;
    if (entry.childThreadId !== null && visited.has(entry.childThreadId)) return null;
    placedEntries.add(entry);
    return buildNode({ ...entry, depth, parentThreadId: input.currentThreadId });
  };

  const activeWorkflowMemberStatus = (
    group: SubagentWorkflowGroup,
  ): OrchestrationV2TurnItemStatus | null => {
    let best: OrchestrationV2TurnItemStatus | null = null;
    for (const member of workflowMembers(group)) {
      if (member.childThreadId === null) continue;
      const shell = shellsById.get(member.childThreadId as ThreadId);
      if (shell === undefined || !isSubagentShellActive(shell)) continue;
      const status = shellSubagentStatus(shell);
      if (best === null || remoteSubagentRank(status) > remoteSubagentRank(best)) {
        best = status;
      }
    }
    return best;
  };

  const hasActiveNativeDescendant = (
    launcherId: NodeId | null,
    seen = new Set<NodeId>(),
  ): boolean => {
    if (launcherId === null || seen.has(launcherId)) return false;
    seen.add(launcherId);
    for (const child of nestedByLauncherId.get(launcherId) ?? []) {
      if (
        child.projected !== null &&
        isActiveSubagentStatus(normalizeSubagentStatus(child.projected.status))
      ) {
        return true;
      }
      if (child.childThreadId !== null && activeSubtreeThreadIds.has(child.childThreadId)) {
        return true;
      }
      if (hasActiveNativeDescendant(child.launcherId, seen)) return true;
    }
    return false;
  };

  const isLocalEntryActive = (entry: LocalEntry): boolean => {
    const workflowGroup =
      entry.projected === null ? null : (workflowGroupsById.get(entry.projected.id) ?? null);
    if (workflowGroup !== null) {
      if (
        isOrchestrationV2WorkActive(normalizeSubagentStatus(workflowGroup.workflow.status)) ||
        activeWorkflowMemberStatus(workflowGroup) !== null ||
        workflowMembers(workflowGroup).some(
          (member) =>
            member.childThreadId !== null &&
            activeSubtreeThreadIds.has(member.childThreadId as ThreadId),
        )
      ) {
        return true;
      }
    }
    if (
      entry.projected !== null &&
      isOrchestrationV2WorkActive(normalizeSubagentStatus(entry.projected.status))
    ) {
      return true;
    }
    if (entry.childThreadId !== null && activeSubtreeThreadIds.has(entry.childThreadId)) {
      return true;
    }
    return hasActiveNativeDescendant(entry.launcherId);
  };

  const quickSortTimeMs = (
    projected: Subagent | null,
    childShell: OrchestrationV2ThreadShell | null,
  ): number =>
    Math.max(
      dateTimeMillis(projected?.startedAt),
      dateTimeMillis(projected?.completedAt),
      dateTimeMillis(projected?.updatedAt),
      dateTimeMillis(childShell?.updatedAt),
      dateTimeMillis(childShell?.createdAt),
    );

  type RootCandidate =
    | {
        readonly kind: "local";
        readonly key: string;
        readonly entry: LocalEntry;
        readonly active: boolean;
        readonly inFocusTurn: boolean;
        readonly sortTimeMs: number;
      }
    | {
        readonly kind: "remote";
        readonly key: string;
        readonly subagent: Subagent;
        readonly active: boolean;
        readonly inFocusTurn: boolean;
        readonly sortTimeMs: number;
      };

  const rootCandidates: RootCandidate[] = [];
  const rootEntries = localEntries.filter((entry) => nativeParentIdOf(entry) === null);
  const rootEntrySet = new Set(rootEntries);
  const candidateLocalEntries =
    rootEntries.length === localEntries.length
      ? rootEntries
      : [...rootEntries, ...localEntries.filter((entry) => !rootEntrySet.has(entry))];

  // Skip entries already nested beneath a local root so only actual roots enter rootCandidates.
  const nestedEntrySet = new Set<LocalEntry>();
  const markNested = (launcherId: NodeId | null, seen = new Set<NodeId>()) => {
    if (launcherId === null || seen.has(launcherId)) return;
    seen.add(launcherId);
    for (const child of nestedByLauncherId.get(launcherId) ?? []) {
      nestedEntrySet.add(child);
      markNested(child.launcherId, seen);
    }
  };
  for (const entry of rootEntries) markNested(entry.launcherId);

  for (const entry of candidateLocalEntries) {
    if (nestedEntrySet.has(entry)) continue;
    const childShell =
      entry.childThreadId === null ? null : (shellsById.get(entry.childThreadId) ?? null);
    const active = isLocalEntryActive(entry);
    const inFocusTurn =
      focusRunId === null
        ? true
        : entry.projected !== null
          ? entry.projected.runId === focusRunId ||
            (entry.projected.workflow !== undefined && entry.projected.runId === null)
          : false;
    rootCandidates.push({
      kind: "local",
      key: entry.key,
      entry,
      active,
      inFocusTurn,
      sortTimeMs: quickSortTimeMs(entry.projected, childShell),
    });
  }
  for (const [remoteKey, remoteSubagent] of latestByRemoteKey.entries()) {
    const active = isOrchestrationV2WorkActive(normalizeSubagentStatus(remoteSubagent.status));
    rootCandidates.push({
      kind: "remote",
      key: `remote:${remoteKey}`,
      subagent: remoteSubagent,
      active,
      inFocusTurn: focusRunId === null || remoteSubagent.runId === focusRunId,
      sortTimeMs: quickSortTimeMs(remoteSubagent, null),
    });
  }

  rootCandidates.sort((left, right) => {
    if (left.active !== right.active) return left.active ? -1 : 1;
    if (left.sortTimeMs !== right.sortTimeMs) return right.sortTimeMs - left.sortTimeMs;
    return left.key < right.key ? -1 : left.key > right.key ? 1 : 0;
  });

  // A resumed child can be both a projected root and a descendant by shell lineage.
  // The first tree built claims it, so preserve the original priority for active roots
  // and the eight most recent settled roots from the focus turn before sorting for display.
  const rootNodes: OverviewTreeNode[] = [];
  const appendRoot = (candidate: RootCandidate) => {
    const node =
      candidate.kind === "local"
        ? buildLocalNode(candidate.entry, 0)
        : buildNode({
            key: candidate.key,
            depth: 0,
            parentThreadId: input.currentThreadId,
            childThreadId: null,
            projected: candidate.subagent,
            workflowGroup: null,
          });
    if (node !== null) rootNodes.push(node);
  };
  const deferredRoots: RootCandidate[] = [];
  let settledSlots = 8;
  for (const candidate of rootCandidates) {
    if (candidate.active) {
      appendRoot(candidate);
    } else if (candidate.inFocusTurn && settledSlots > 0) {
      appendRoot(candidate);
      settledSlots -= 1;
    } else {
      deferredRoots.push(candidate);
    }
  }
  for (const candidate of deferredRoots) appendRoot(candidate);

  const materializedWorkflowMemberIds = new Set<ThreadId>();
  const collectMaterializedWorkflowMembers = (nodes: ReadonlyArray<OverviewTreeNode>) => {
    for (const node of nodes) {
      if (node.row.workflowGroup !== null) {
        for (const member of workflowMembers(node.row.workflowGroup)) {
          if (member.childThreadId !== null) {
            materializedWorkflowMemberIds.add(member.childThreadId as ThreadId);
          }
        }
      }
      if (node.children.length > 0) collectMaterializedWorkflowMembers(node.children);
    }
  };
  collectMaterializedWorkflowMembers(rootNodes);

  const workflowMemberDescendants = new Map<ThreadId, ReadonlyArray<ThreadSubagentOverviewRow>>();
  for (const memberThreadId of materializedWorkflowMemberIds) {
    const memberChildNodes: OverviewTreeNode[] = [];
    for (const nestedShell of childSubagentsByParentId.get(memberThreadId) ?? []) {
      if (!visited.has(nestedShell.id)) {
        memberChildNodes.push(
          buildNode({
            key: `thread:${nestedShell.id}`,
            depth: 1,
            parentThreadId: memberThreadId,
            childThreadId: nestedShell.id,
            projected: null,
          }),
        );
      }
    }
    if (memberChildNodes.length === 0) continue;
    memberChildNodes.sort(compareOverviewNodes);
    workflowMemberDescendants.set(memberThreadId, flattenOverviewNodes(memberChildNodes));
  }

  const markWorkflowSubtreeActive = (node: OverviewTreeNode): OverviewTreeNode => {
    const { workflowGroup } = node.row;
    if (workflowGroup === null || node.row.subtreeActive) return node;
    const memberActive =
      activeWorkflowMemberStatus(workflowGroup) !== null ||
      workflowMembers(workflowGroup).some(
        (member) =>
          member.childThreadId !== null &&
          workflowMemberDescendants
            .get(member.childThreadId as ThreadId)
            ?.some((d) => d.subtreeActive) === true,
      );
    return memberActive ? { ...node, row: { ...node.row, subtreeActive: true } } : node;
  };

  const rows = flattenOverviewNodes(
    rootNodes.map(markWorkflowSubtreeActive).sort(compareOverviewNodes),
  );

  const statuses: OrchestrationV2TurnItemStatus[] = [];
  let totalCount = 0;
  let liveCount = 0;
  let settledCount = 0;
  const countRow = (row: ThreadSubagentOverviewRow) => {
    const effectiveStatus =
      row.workflowGroup !== null && !row.active
        ? (activeWorkflowMemberStatus(row.workflowGroup) ?? row.status)
        : row.status;
    totalCount += 1;
    statuses.push(effectiveStatus);
    if (isActiveSubagentStatus(effectiveStatus)) liveCount += 1;
    else if (isTerminalSubagentStatus(effectiveStatus)) settledCount += 1;
  };
  for (const row of rows) countRow(row);
  for (const descendants of workflowMemberDescendants.values()) {
    for (const row of descendants) countRow(row);
  }

  return {
    rows,
    workflowMemberDescendants,
    statuses,
    totalCount,
    liveCount,
    settledCount,
  };
}

export type DelegatedChildStatusTone = "working" | "waiting" | "done" | "failed" | "stopped";

export interface SidebarDelegatedChildRow {
  readonly key: string;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId | null;
  readonly isRemote: boolean;
  readonly environmentLabel: string | null;
  readonly title: string;
  readonly providerInstanceId: ProviderInstanceId | null;
  readonly modelSlug: string | null;
  readonly status: OrchestrationV2TurnItemStatus;
  readonly statusTone: DelegatedChildStatusTone;
  readonly active: boolean;
  readonly startedAt: string | null;
  readonly completedAt: string | null;
  readonly updatedAt: string | null;
  /** Stable launch/creation timestamp used for ordering so status updates never reorder rows. */
  readonly sortTimeMs: number;
  readonly remoteChild: {
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
    readonly label: string;
  } | null;
  readonly subagentId: NodeId | null;
}

export function resolveDelegatedChildStatusTone(
  status: OrchestrationV2TurnItemStatus,
): DelegatedChildStatusTone {
  switch (status) {
    case "pending":
    case "running":
      return "working";
    case "waiting":
      return "waiting";
    case "completed":
      return "done";
    case "failed":
      return "failed";
    case "idle":
    case "cancelled":
    case "interrupted":
      return "stopped";
  }
}

function humanizeProviderInstanceId(instanceId: string): string {
  return instanceId
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .replace(/[_:-]+/g, " ")
    .trim()
    .replace(/\b\w/g, (char) => char.toUpperCase());
}

/**
 * Resolves a real provider driver from a known catalog driver or providerInstanceId.
 * Remote launches record `driver: "remote"`, which is never a provider identity.
 */
export function resolveDelegatedProviderDriver(
  providerInstanceId: string | null | undefined,
  knownDriver?: ProviderDriverKind | null | undefined,
): ProviderDriverKind | null {
  if (knownDriver != null && knownDriver !== "remote") return knownDriver;
  const trimmed = providerInstanceId?.trim();
  if (!trimmed || trimmed === "remote") return null;
  if (
    isProviderDriverKind(trimmed) &&
    Object.prototype.hasOwnProperty.call(PROVIDER_DISPLAY_NAMES, trimmed)
  ) {
    return trimmed;
  }
  const separatorIndex = trimmed.search(/[_:]/);
  if (separatorIndex > 0) {
    const prefix = trimmed.slice(0, separatorIndex);
    if (
      prefix !== "remote" &&
      isProviderDriverKind(prefix) &&
      Object.prototype.hasOwnProperty.call(PROVIDER_DISPLAY_NAMES, prefix)
    ) {
      return prefix;
    }
  }
  return null;
}

export function formatDelegatedProviderModelLabel(input: {
  readonly providerInstanceId: string | null | undefined;
  readonly modelSlug: string | null | undefined;
  readonly providerDisplayName?: string | null | undefined;
  readonly resolvedModelName?: string | null | undefined;
  readonly driverKind?: ProviderDriverKind | null | undefined;
}): {
  readonly driverKind: ProviderDriverKind | null;
  readonly providerLabel: string | null;
  readonly modelLabel: string | null;
  readonly combinedLabel: string | null;
} {
  const driverKind = resolveDelegatedProviderDriver(input.providerInstanceId, input.driverKind);
  const rawInstanceId = input.providerInstanceId?.trim();
  const providerLabel =
    input.providerDisplayName?.trim() ||
    (driverKind !== null ? (PROVIDER_DISPLAY_NAMES[driverKind] ?? null) : null) ||
    (rawInstanceId && rawInstanceId !== "remote"
      ? humanizeProviderInstanceId(rawInstanceId)
      : null);
  const rawModel = input.modelSlug?.trim();
  const modelLabel =
    input.resolvedModelName?.trim() || (rawModel ? formatModelSlugName(rawModel) : null);
  const combinedLabel =
    providerLabel && modelLabel
      ? modelLabel.toLowerCase().includes(providerLabel.toLowerCase())
        ? modelLabel
        : `${providerLabel} · ${modelLabel}`
      : (modelLabel ?? providerLabel);
  return { driverKind, providerLabel, modelLabel, combinedLabel };
}

export function connectedDelegatedChildStatus(
  shell: Pick<
    EnvironmentThreadShell,
    | "hasPendingApprovals"
    | "hasPendingUserInput"
    | "blockedOnThreadWait"
    | "runningSubagentCount"
    | "pendingBackgroundTasks"
    | "source"
  >,
): OrchestrationV2TurnItemStatus {
  if (shell.hasPendingApprovals || shell.hasPendingUserInput || shell.blockedOnThreadWait) {
    return "waiting";
  }
  const source = shell.source;
  if (source.activityRunStatus != null) {
    return normalizeSubagentStatus(source.activityRunStatus);
  }
  if (source.status === "queued") return "pending";
  if (
    source.status === "idle" &&
    ((shell.runningSubagentCount ?? 0) > 0 ||
      shell.pendingBackgroundTasks.some((task) => task.kind === "subagent"))
  ) {
    return "waiting";
  }
  if (source.status === "idle" && source.latestRunId !== null) return "completed";
  return normalizeSubagentStatus(source.status);
}

export function isConnectedDelegatedChildActive(
  shell: Pick<
    EnvironmentThreadShell,
    | "hasPendingApprovals"
    | "hasPendingUserInput"
    | "blockedOnThreadWait"
    | "runningSubagentCount"
    | "pendingBackgroundTasks"
    | "source"
  >,
): boolean {
  return isOrchestrationV2WorkActive(connectedDelegatedChildStatus(shell));
}

export function indexConnectedDelegatedChildren(
  threads: ReadonlyArray<EnvironmentThreadShell>,
): ReadonlyMap<string, ReadonlyArray<EnvironmentThreadShell>> {
  const byParent = new Map<string, EnvironmentThreadShell[]>();
  const seenByParent = new Map<string, Set<string>>();
  for (const thread of threads) {
    if (
      thread.archivedAt !== null ||
      thread.deletedAt !== null ||
      thread.lineage.sideChat === true
    ) {
      continue;
    }
    let parentRef: ScopedThreadRef | null = null;
    if (thread.delegatedFrom != null) {
      parentRef = scopeThreadRef(thread.delegatedFrom.environmentId, thread.delegatedFrom.threadId);
    } else if (
      thread.lineage.relationshipToParent === "subagent" &&
      thread.lineage.parentThreadId !== null
    ) {
      parentRef = scopeThreadRef(thread.environmentId, thread.lineage.parentThreadId);
    }
    if (
      parentRef === null ||
      (parentRef.environmentId === thread.environmentId && parentRef.threadId === thread.id)
    ) {
      continue;
    }
    const parentKey = scopedThreadKey(parentRef);
    const childKey = scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
    let seen = seenByParent.get(parentKey);
    if (seen === undefined) {
      seen = new Set();
      seenByParent.set(parentKey, seen);
    }
    if (seen.has(childKey)) continue;
    seen.add(childKey);
    const list = byParent.get(parentKey);
    if (list === undefined) byParent.set(parentKey, [thread]);
    else list.push(thread);
  }
  return byParent;
}

const EMPTY_NORMALIZED_EXCLUDED_KEYS: ReadonlySet<string> = new Set();
const NORMALIZED_EXCLUDED_KEY_SETS = new WeakSet<ReadonlySet<string>>();
NORMALIZED_EXCLUDED_KEY_SETS.add(EMPTY_NORMALIZED_EXCLUDED_KEYS);

function markNormalizedExcludedSet(set: ReadonlySet<string>): ReadonlySet<string> {
  NORMALIZED_EXCLUDED_KEY_SETS.add(set);
  return set;
}

function isReadonlySet(value: Iterable<string>): value is ReadonlySet<string> {
  return value instanceof Set;
}

export function collectArchivedDelegatedChildKeys(
  threads: ReadonlyArray<EnvironmentThreadShell>,
): ReadonlySet<string> {
  let archived: Set<string> | null = null;
  for (const thread of threads) {
    if (thread.archivedAt === null && thread.deletedAt === null) continue;
    if (thread.lineage.sideChat === true) continue;
    if (thread.delegatedFrom != null || thread.lineage.relationshipToParent === "subagent") {
      archived ??= new Set();
      archived.add(scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)));
    }
  }
  return archived === null ? EMPTY_NORMALIZED_EXCLUDED_KEYS : markNormalizedExcludedSet(archived);
}

/**
 * Normalizes keys from either `threadKey` (`environmentId\0threadId`) or `scopedThreadKey`
 * (`environmentId:threadId`) into `scopedThreadKey` format.
 */
export function normalizeExcludedDelegatedKeys(keys: Iterable<string>): ReadonlySet<string> {
  if (isReadonlySet(keys)) {
    if (keys.size === 0) return EMPTY_NORMALIZED_EXCLUDED_KEYS;
    if (NORMALIZED_EXCLUDED_KEY_SETS.has(keys)) return keys;
    let hasNullByteKey = false;
    for (const key of keys) {
      if (key.includes("\u0000")) {
        hasNullByteKey = true;
        break;
      }
    }
    if (!hasNullByteKey) return markNormalizedExcludedSet(keys);
  }
  const normalized = new Set<string>();
  for (const key of keys) {
    if (key.includes("\u0000")) {
      normalized.add(scopedThreadKey(parseThreadKey(key)));
    } else {
      normalized.add(key);
    }
  }
  return normalized.size === 0
    ? EMPTY_NORMALIZED_EXCLUDED_KEYS
    : markNormalizedExcludedSet(normalized);
}

export function mergeExcludedDelegatedScopedKeys(
  ...sources: ReadonlyArray<Iterable<string> | undefined>
): ReadonlySet<string> {
  let singleSource: Iterable<string> | null = null;
  let nonEmptyCount = 0;
  for (const source of sources) {
    if (source === undefined) continue;
    if (isReadonlySet(source) && source.size === 0) continue;
    singleSource = source;
    nonEmptyCount += 1;
  }
  if (nonEmptyCount === 0) return EMPTY_NORMALIZED_EXCLUDED_KEYS;
  if (nonEmptyCount === 1 && singleSource !== null) {
    return normalizeExcludedDelegatedKeys(singleSource);
  }
  let merged: Set<string> | null = null;
  for (const source of sources) {
    if (source === undefined) continue;
    if (isReadonlySet(source) && source.size === 0) continue;
    for (const key of source) {
      merged ??= new Set();
      if (key.includes("\u0000")) {
        merged.add(scopedThreadKey(parseThreadKey(key)));
      } else {
        merged.add(key);
      }
    }
  }
  return merged === null ? EMPTY_NORMALIZED_EXCLUDED_KEYS : markNormalizedExcludedSet(merged);
}

export interface DelegatedEnvironmentShellAuthorityEntry {
  readonly presentThreadIds: ReadonlySet<ThreadId>;
  readonly olderSettledBeforeMs: number | null;
}

export interface DelegatedEnvironmentShellAuthority {
  /** Authoritative removal/archive scoped keys observed across environment shells (live or cached). */
  readonly removedScopedKeys: ReadonlySet<string>;
  /**
   * Per live environment whose snapshot is loaded: thread IDs currently in `snapshot.threads` and
   * the `olderSettled.before` cutoff (null when no older settled threads were omitted).
   */
  readonly liveEnvironments: ReadonlyMap<EnvironmentId, DelegatedEnvironmentShellAuthorityEntry>;
}

function readonlySetsEqual<T>(left: ReadonlySet<T>, right: ReadonlySet<T>): boolean {
  if (left.size !== right.size) return false;
  for (const item of left) {
    if (!right.has(item)) return false;
  }
  return true;
}

function collectEnvironmentShellAuthoritySets(
  environmentId: EnvironmentId,
  state: Pick<EnvironmentShellState, "removedAt" | "snapshot">,
): {
  readonly presentThreadIds: Set<ThreadId>;
  readonly envRemovedScopedKeys: Set<string>;
} {
  const presentThreadIds = new Set<ThreadId>();
  const envRemovedScopedKeys = new Set<string>();
  if (Option.isSome(state.snapshot)) {
    const snapshot = state.snapshot.value;
    for (const thread of snapshot.threads) {
      if (thread.archivedAt === null && thread.deletedAt === null) {
        presentThreadIds.add(thread.id);
      } else {
        envRemovedScopedKeys.add(scopedThreadKey(scopeThreadRef(environmentId, thread.id)));
      }
    }
    for (const archived of snapshot.archivedThreads) {
      if (!presentThreadIds.has(archived.id)) {
        envRemovedScopedKeys.add(scopedThreadKey(scopeThreadRef(environmentId, archived.id)));
      }
    }
  }
  for (const threadId of state.removedAt.keys()) {
    if (!presentThreadIds.has(threadId)) {
      envRemovedScopedKeys.add(scopedThreadKey(scopeThreadRef(environmentId, threadId)));
    }
  }
  return { presentThreadIds, envRemovedScopedKeys };
}

export function deriveDelegatedEnvironmentShellAuthority(
  states: Iterable<
    readonly [EnvironmentId, Pick<EnvironmentShellState, "status" | "removedAt" | "snapshot">]
  >,
): DelegatedEnvironmentShellAuthority {
  const removedScopedKeys = new Set<string>();
  const liveEnvironments = new Map<EnvironmentId, DelegatedEnvironmentShellAuthorityEntry>();
  for (const [environmentId, state] of states) {
    const { presentThreadIds, envRemovedScopedKeys } = collectEnvironmentShellAuthoritySets(
      environmentId,
      state,
    );
    for (const key of envRemovedScopedKeys) {
      removedScopedKeys.add(key);
    }
    // Absence-based inference only applies to live snapshots; explicit archive/removal evidence persists offline.
    if (state.status !== "live" || Option.isNone(state.snapshot)) continue;
    const snapshot = state.snapshot.value;
    const hasOmittedOlderSettled =
      snapshot.olderSettled !== undefined &&
      snapshot.olderSettled.counts.some((entry) => entry.count > 0);
    const olderSettledBeforeMs = hasOmittedOlderSettled
      ? parseIsoEpochMs(snapshot.olderSettled!.before)
      : null;
    liveEnvironments.set(environmentId, {
      presentThreadIds,
      olderSettledBeforeMs,
    });
  }
  return {
    removedScopedKeys:
      removedScopedKeys.size === 0
        ? EMPTY_NORMALIZED_EXCLUDED_KEYS
        : markNormalizedExcludedSet(removedScopedKeys),
    liveEnvironments,
  };
}

interface CachedEnvironmentShellAuthority {
  readonly isLive: boolean;
  readonly hasSnapshot: boolean;
  readonly olderSettledBeforeRaw: string | null;
  readonly olderSettledBeforeMs: number | null;
  readonly threadsRef: OrchestrationV2ThreadShell[] | readonly OrchestrationV2ThreadShell[] | null;
  readonly archivedThreadsRef: ReadonlyArray<{ readonly id: ThreadId }> | null;
  readonly removedAtRef: EnvironmentShellState["removedAt"];
  readonly presentThreadIds: ReadonlySet<ThreadId>;
  readonly envRemovedScopedKeys: ReadonlySet<string>;
  readonly liveEntry: DelegatedEnvironmentShellAuthorityEntry | null;
}

export function makeDelegatedEnvironmentShellAuthoritySelector() {
  const cachedByEnvironment = new Map<EnvironmentId, CachedEnvironmentShellAuthority>();
  let previousAuthority: DelegatedEnvironmentShellAuthority | null = null;

  return (
    states: Iterable<
      readonly [EnvironmentId, Pick<EnvironmentShellState, "status" | "removedAt" | "snapshot">]
    >,
  ): DelegatedEnvironmentShellAuthority => {
    const seenEnvironments = new Set<EnvironmentId>();
    const nextLiveEnvironments = new Map<EnvironmentId, DelegatedEnvironmentShellAuthorityEntry>();
    const removedParts: Array<ReadonlySet<string>> = [];

    for (const [environmentId, state] of states) {
      seenEnvironments.add(environmentId);
      const hasSnapshot = Option.isSome(state.snapshot);
      const snapshot = hasSnapshot ? state.snapshot.value : null;
      const isLive = state.status === "live" && snapshot !== null;
      const hasOmittedOlderSettled =
        isLive &&
        snapshot.olderSettled !== undefined &&
        snapshot.olderSettled.counts.some((entry) => entry.count > 0);
      const olderSettledBeforeRaw = hasOmittedOlderSettled ? snapshot.olderSettled!.before : null;
      const olderSettledBeforeMs =
        olderSettledBeforeRaw !== null ? parseIsoEpochMs(olderSettledBeforeRaw) : null;
      const threadsRef = snapshot?.threads ?? null;
      const archivedThreadsRef = snapshot?.archivedThreads ?? null;
      const prior = cachedByEnvironment.get(environmentId);

      let entry: CachedEnvironmentShellAuthority;
      if (
        prior !== undefined &&
        prior.isLive === isLive &&
        prior.hasSnapshot === hasSnapshot &&
        prior.olderSettledBeforeRaw === olderSettledBeforeRaw &&
        prior.olderSettledBeforeMs === olderSettledBeforeMs &&
        prior.threadsRef === threadsRef &&
        prior.archivedThreadsRef === archivedThreadsRef &&
        prior.removedAtRef === state.removedAt
      ) {
        entry = prior;
      } else {
        const derived = collectEnvironmentShellAuthoritySets(environmentId, state);
        const presentThreadIds =
          prior !== undefined && readonlySetsEqual(prior.presentThreadIds, derived.presentThreadIds)
            ? prior.presentThreadIds
            : derived.presentThreadIds;
        const envRemovedScopedKeys =
          prior !== undefined &&
          readonlySetsEqual(prior.envRemovedScopedKeys, derived.envRemovedScopedKeys)
            ? prior.envRemovedScopedKeys
            : derived.envRemovedScopedKeys;
        const liveEntry = !isLive
          ? null
          : prior?.liveEntry != null &&
              prior.liveEntry.presentThreadIds === presentThreadIds &&
              prior.liveEntry.olderSettledBeforeMs === olderSettledBeforeMs &&
              prior.olderSettledBeforeRaw === olderSettledBeforeRaw
            ? prior.liveEntry
            : { presentThreadIds, olderSettledBeforeMs };
        entry = {
          isLive,
          hasSnapshot,
          olderSettledBeforeRaw,
          olderSettledBeforeMs,
          threadsRef,
          archivedThreadsRef,
          removedAtRef: state.removedAt,
          presentThreadIds,
          envRemovedScopedKeys,
          liveEntry,
        };
        cachedByEnvironment.set(environmentId, entry);
      }

      if (entry.liveEntry !== null) {
        nextLiveEnvironments.set(environmentId, entry.liveEntry);
      }
      if (entry.envRemovedScopedKeys.size > 0) {
        removedParts.push(entry.envRemovedScopedKeys);
      }
    }

    for (const environmentId of cachedByEnvironment.keys()) {
      if (!seenEnvironments.has(environmentId)) {
        cachedByEnvironment.delete(environmentId);
      }
    }

    const candidateRemovedKeys = new Set<string>();
    for (const partSet of removedParts) {
      for (const key of partSet) {
        candidateRemovedKeys.add(key);
      }
    }

    const sameLiveMap =
      previousAuthority !== null &&
      nextLiveEnvironments.size === previousAuthority.liveEnvironments.size &&
      [...nextLiveEnvironments].every(
        ([environmentId, liveEntry]) =>
          previousAuthority!.liveEnvironments.get(environmentId) === liveEntry,
      );
    const liveEnvironments = sameLiveMap
      ? previousAuthority!.liveEnvironments
      : nextLiveEnvironments;
    const removedScopedKeys =
      previousAuthority !== null &&
      readonlySetsEqual(previousAuthority.removedScopedKeys, candidateRemovedKeys)
        ? previousAuthority.removedScopedKeys
        : candidateRemovedKeys.size === 0
          ? EMPTY_NORMALIZED_EXCLUDED_KEYS
          : markNormalizedExcludedSet(candidateRemovedKeys);

    if (
      previousAuthority !== null &&
      liveEnvironments === previousAuthority.liveEnvironments &&
      removedScopedKeys === previousAuthority.removedScopedKeys
    ) {
      return previousAuthority;
    }
    previousAuthority = { removedScopedKeys, liveEnvironments };
    return previousAuthority;
  };
}

export function isConnectedDelegatedShellFresh(
  shell: Pick<EnvironmentThreadShell, "environmentId" | "connectionPhase">,
  connectedEnvironmentIds: ReadonlySet<EnvironmentId> | undefined,
): boolean {
  if (shell.connectionPhase !== undefined && shell.connectionPhase !== "connected") {
    return false;
  }
  if (connectedEnvironmentIds !== undefined && !connectedEnvironmentIds.has(shell.environmentId)) {
    return false;
  }
  return true;
}

export function isParentDelegatedThreadFresh(
  thread: {
    readonly environmentId?: EnvironmentId | undefined;
    readonly connectionPhase?: EnvironmentThreadShell["connectionPhase"];
  },
  connectedEnvironmentIds?: ReadonlySet<EnvironmentId> | undefined,
): boolean {
  if (thread.connectionPhase !== undefined && thread.connectionPhase !== "connected") {
    return false;
  }
  if (
    thread.environmentId !== undefined &&
    connectedEnvironmentIds !== undefined &&
    !connectedEnvironmentIds.has(thread.environmentId)
  ) {
    return false;
  }
  return true;
}

export function hasActiveDelegatedChildren(
  thread: Pick<
    EnvironmentThreadShell,
    "runningSubagentCount" | "remoteWorking" | "pendingBackgroundTasks"
  > & {
    readonly environmentId?: EnvironmentId | undefined;
    readonly connectionPhase?: EnvironmentThreadShell["connectionPhase"];
  },
  connectedChildren: ReadonlyArray<EnvironmentThreadShell>,
  connectedEnvironmentIds?: ReadonlySet<EnvironmentId> | undefined,
): boolean {
  const parentFresh = isParentDelegatedThreadFresh(thread, connectedEnvironmentIds);
  const hasFreshActiveShell = connectedChildren.some(
    (child) =>
      isConnectedDelegatedShellFresh(child, connectedEnvironmentIds) &&
      isConnectedDelegatedChildActive(child),
  );
  return (
    hasFreshActiveShell ||
    (parentFresh &&
      ((thread.runningSubagentCount ?? 0) > 0 ||
        thread.pendingBackgroundTasks.some((task) => task.kind === "subagent") ||
        (connectedChildren.length === 0 && thread.remoteWorking === true)))
  );
}

export function canExpandDelegatedTree(
  thread: Pick<
    EnvironmentThreadShell,
    "runningSubagentCount" | "remoteWorking" | "pendingBackgroundTasks"
  > & {
    readonly environmentId?: EnvironmentId | undefined;
    readonly connectionPhase?: EnvironmentThreadShell["connectionPhase"];
  },
  connectedChildren: ReadonlyArray<EnvironmentThreadShell>,
  hasKnownSubagents = false,
  connectedEnvironmentIds?: ReadonlySet<EnvironmentId> | undefined,
): boolean {
  return (
    connectedChildren.length > 0 ||
    hasKnownSubagents ||
    hasActiveDelegatedChildren(thread, connectedChildren, connectedEnvironmentIds)
  );
}

export const IDLE_PARENT_DELEGATED_SIGNAL_SIGNATURE = "1|0|0:|0|";

export type ParentDelegatedSignalThread = Pick<
  EnvironmentThreadShell,
  "runningSubagentCount" | "remoteWorking" | "pendingBackgroundTasks"
> & {
  readonly environmentId?: EnvironmentId | undefined;
  readonly connectionPhase?: EnvironmentThreadShell["connectionPhase"];
  readonly runtime?: Pick<ThreadRuntimeSummary, "activeRunId"> | null | undefined;
  readonly latestRun?: Pick<ThreadRunSummary, "runId"> | null | undefined;
  readonly source?: Pick<OrchestrationV2ThreadShell, "activeRunId" | "latestRunId"> | undefined;
};

export function buildConnectedDelegatedSignature(
  connectedChildren: ReadonlyArray<EnvironmentThreadShell>,
  connectedEnvironmentIds?: ReadonlySet<EnvironmentId> | undefined,
): string {
  if (connectedChildren.length === 0) return "";
  return connectedChildren
    .map((child) => {
      const key = scopedThreadKey(scopeThreadRef(child.environmentId, child.id));
      const fresh = isConnectedDelegatedShellFresh(child, connectedEnvironmentIds) ? "1" : "0";
      const status = connectedDelegatedChildStatus(child);
      const activeRunId = child.source.activeRunId ?? "";
      const latestRunId = child.source.latestRunId ?? "";
      const latestRunRequestedMs = dateTimeMillis(child.source.latestRunRequestedAt);
      const activityStartedMs = dateTimeMillis(child.source.activityRunStartedAt);
      return `${key}@${fresh}:${status}:${activeRunId}:${latestRunId}:${latestRunRequestedMs}:${activityStartedMs}`;
    })
    .sort()
    .join("|");
}

export function buildParentDelegatedSignalSignature(
  thread: ParentDelegatedSignalThread,
  connectedEnvironmentIds?: ReadonlySet<EnvironmentId> | undefined,
): string {
  const fresh = isParentDelegatedThreadFresh(thread, connectedEnvironmentIds) ? 1 : 0;
  const runningCount = thread.runningSubagentCount ?? 0;
  const pendingSubagentIds = thread.pendingBackgroundTasks
    .filter((task) => task.kind === "subagent")
    .map((task) => task.taskId)
    .sort();
  const remoteWorking = thread.remoteWorking === true ? 1 : 0;
  const hasOwnSignal = runningCount > 0 || pendingSubagentIds.length > 0 || remoteWorking > 0;
  const runIdentity = hasOwnSignal
    ? String(
        thread.latestRun?.runId ??
          thread.source?.latestRunId ??
          thread.runtime?.activeRunId ??
          thread.source?.activeRunId ??
          "",
      )
    : "";
  return `${fresh}|${runningCount}|${pendingSubagentIds.length}:${pendingSubagentIds.join(",")}|${remoteWorking}|${runIdentity}`;
}

/**
 * While a parent is connected, only synchronized (`"live"` with an active synchronized stream, or
 * `"deleted"`) detail streams whose runs have caught up to the parent's active delegation signal
 * may commit authoritative snapshots; `"cached"`, `"synchronizing"`, and unsynchronized warm-resume
 * `"live"` projections display provisionally while keeping the live subscription mounted.
 */
export function resolveDelegatedTreeSnapshotAuthority(input: {
  readonly detailStatus: EnvironmentThreadStatus;
  readonly detailSynchronized?: boolean | undefined;
  readonly parentFresh: boolean;
  readonly count: number;
  readonly activeCount?: number | undefined;
  readonly parentThread?: ParentDelegatedSignalThread | null | undefined;
  readonly projection?: Pick<Projection, "runs"> | null | undefined;
}): {
  readonly authoritative: boolean;
  readonly loading: boolean;
} {
  if (!input.parentFresh || input.detailStatus === "deleted") {
    return { authoritative: true, loading: false };
  }
  const streamSynchronized = input.detailStatus === "live" && input.detailSynchronized !== false;
  if (!streamSynchronized) {
    return { authoritative: false, loading: input.count === 0 };
  }
  const activeCount = input.activeCount ?? 0;
  const parent = input.parentThread;
  if (activeCount === 0 && parent != null) {
    const parentSignalsActiveWork =
      (parent.runningSubagentCount ?? 0) > 0 ||
      parent.pendingBackgroundTasks.some((task) => task.kind === "subagent") ||
      parent.remoteWorking === true;
    const expectedParentRunId =
      parent.runtime?.activeRunId ??
      parent.source?.activeRunId ??
      parent.latestRun?.runId ??
      parent.source?.latestRunId ??
      null;
    if (
      parentSignalsActiveWork &&
      expectedParentRunId !== null &&
      (input.projection == null ||
        !input.projection.runs.some((run) => run.id === expectedParentRunId))
    ) {
      return { authoritative: false, loading: input.count === 0 };
    }
  }
  return { authoritative: true, loading: false };
}

export interface AuthoritativeDelegatedSnapshot {
  readonly count: number;
  readonly activeCount: number;
  readonly signature: string;
  readonly rawConnectedSignature: string;
  readonly parentSignalSignature?: string | undefined;
  readonly childKeys?: ReadonlyArray<string> | undefined;
}

export interface DelegatedLayoutSnapshotUpdate extends AuthoritativeDelegatedSnapshot {
  readonly loading: boolean;
  readonly authoritative: boolean;
  /** Visible-row layout signature when folding hides older completed rows without changing authoritative count. */
  readonly renderedSignature?: string | undefined;
}

function stringArraysEqual(
  left: ReadonlyArray<string> | undefined,
  right: ReadonlyArray<string> | undefined,
): boolean {
  if (left === right) return true;
  if (left === undefined || right === undefined || left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) return false;
  }
  return true;
}

export function updateRenderedDelegatedLayout(
  current: ReadonlyMap<string, string>,
  parentKey: string,
  snapshot: Pick<
    DelegatedLayoutSnapshotUpdate,
    "count" | "signature" | "loading" | "renderedSignature"
  > | null,
): ReadonlyMap<string, string> {
  if (snapshot === null) {
    if (!current.has(parentKey)) return current;
    const next = new Map(current);
    next.delete(parentKey);
    return next;
  }
  const token = snapshot.loading
    ? "loading"
    : snapshot.renderedSignature !== undefined
      ? `ready:${snapshot.count}:${snapshot.signature}:${snapshot.renderedSignature}`
      : `ready:${snapshot.count}:${snapshot.signature}`;
  if (current.get(parentKey) === token) return current;
  const next = new Map(current);
  next.set(parentKey, token);
  return next;
}

export function updateKnownDelegatedSnapshot(
  current: ReadonlyMap<string, AuthoritativeDelegatedSnapshot>,
  parentKey: string,
  snapshot: DelegatedLayoutSnapshotUpdate | null,
): ReadonlyMap<string, AuthoritativeDelegatedSnapshot> {
  // Unmount (null) or non-authoritative hydration never clears or invalidates known snapshots.
  if (snapshot === null || !snapshot.authoritative) return current;
  const prior = current.get(parentKey);
  if (
    prior?.count === snapshot.count &&
    prior.activeCount === snapshot.activeCount &&
    prior.signature === snapshot.signature &&
    prior.rawConnectedSignature === snapshot.rawConnectedSignature &&
    prior.parentSignalSignature === snapshot.parentSignalSignature &&
    stringArraysEqual(prior.childKeys, snapshot.childKeys)
  ) {
    return current;
  }
  const next = new Map(current);
  next.set(parentKey, {
    count: snapshot.count,
    activeCount: snapshot.activeCount,
    signature: snapshot.signature,
    rawConnectedSignature: snapshot.rawConnectedSignature,
    parentSignalSignature: snapshot.parentSignalSignature,
    childKeys: snapshot.childKeys,
  });
  return next;
}

/**
 * Permanently prunes explicitly archived/removed child keys from remembered snapshots (so clearing
 * `removedAt` on a later shell refresh never resurrects an archived child) and ratchets settled
 * online snapshots down to the idle parent signature once a lagging parent shell clears to 0.
 */
export function ratchetKnownDelegatedSnapshots(input: {
  readonly current: ReadonlyMap<string, AuthoritativeDelegatedSnapshot>;
  readonly threadByKey: ReadonlyMap<string, ParentDelegatedSignalThread>;
  readonly connectedByParent: ReadonlyMap<string, ReadonlyArray<EnvironmentThreadShell>>;
  readonly connectedEnvironmentIds?: ReadonlySet<EnvironmentId> | undefined;
  readonly permanentlyRemovedScopedKeys?: ReadonlySet<string> | undefined;
}): ReadonlyMap<string, AuthoritativeDelegatedSnapshot> {
  if (input.current.size === 0) return input.current;
  const removedKeys = mergeExcludedDelegatedScopedKeys(input.permanentlyRemovedScopedKeys);
  let next: Map<string, AuthoritativeDelegatedSnapshot> | null = null;
  for (const [key, known] of input.current) {
    let working = known;
    if (removedKeys.size > 0) {
      const knownKeys =
        working.childKeys !== undefined
          ? working.childKeys
          : working.signature.length > 0
            ? working.signature.split("|")
            : undefined;
      if (knownKeys !== undefined && knownKeys.some((childKey) => removedKeys.has(childKey))) {
        const prunedChildKeys = knownKeys.filter((childKey) => !removedKeys.has(childKey));
        const prunedCount = prunedChildKeys.length;
        const prunedActiveCount = Math.min(working.activeCount, prunedCount);
        const visibleConnected = (input.connectedByParent.get(key) ?? []).filter(
          (child) =>
            child.archivedAt === null &&
            child.deletedAt === null &&
            child.lineage.sideChat !== true &&
            !removedKeys.has(scopedThreadKey(scopeThreadRef(child.environmentId, child.id))),
        );
        working = {
          ...working,
          count: prunedCount,
          activeCount: prunedActiveCount,
          signature: prunedChildKeys.join("|"),
          childKeys: prunedChildKeys,
          rawConnectedSignature:
            prunedActiveCount === 0
              ? buildConnectedDelegatedSignature(visibleConnected, input.connectedEnvironmentIds)
              : working.rawConnectedSignature,
        };
      }
    }

    if (
      working.activeCount === 0 &&
      working.parentSignalSignature !== undefined &&
      working.parentSignalSignature !== IDLE_PARENT_DELEGATED_SIGNAL_SIGNATURE &&
      !working.parentSignalSignature.startsWith("0|")
    ) {
      const thread = input.threadByKey.get(key);
      if (
        thread !== undefined &&
        buildParentDelegatedSignalSignature(thread, input.connectedEnvironmentIds) ===
          IDLE_PARENT_DELEGATED_SIGNAL_SIGNATURE
      ) {
        const rawConnected = buildConnectedDelegatedSignature(
          input.connectedByParent.get(key) ?? [],
          input.connectedEnvironmentIds,
        );
        if (rawConnected === working.rawConnectedSignature) {
          working = {
            ...working,
            parentSignalSignature: IDLE_PARENT_DELEGATED_SIGNAL_SIGNATURE,
          };
        }
      }
    }

    if (working !== known) {
      next ??= new Map(input.current);
      next.set(key, working);
    }
  }
  return next ?? input.current;
}

/**
 * Reconciles parent disclosure, badge count, and live activity with the authoritative merged child
 * snapshot strictly via underlying parent/child signal signatures (decoupled from mount state),
 * reconciles remembered child keys against explicit archive/removal/hidden exclusions, and gates
 * raw fallback activity on both parent and child connection freshness.
 */
export function resolveParentDelegatedPresentation(input: {
  readonly thread: ParentDelegatedSignalThread;
  readonly connectedChildren: ReadonlyArray<EnvironmentThreadShell>;
  readonly connectedEnvironmentIds?: ReadonlySet<EnvironmentId> | undefined;
  readonly excludedScopedKeys?: ReadonlySet<string> | undefined;
  readonly environmentShellAuthority?:
    | Pick<DelegatedEnvironmentShellAuthority, "removedScopedKeys">
    | undefined;
  readonly authoritativeSnapshot?: AuthoritativeDelegatedSnapshot | null | undefined;
  readonly routeHasProjectionSubagents?: boolean | undefined;
}): {
  readonly canExpand: boolean;
  readonly hasActive: boolean;
  readonly badgeCount: number;
} {
  const excludedKeys = mergeExcludedDelegatedScopedKeys(
    input.excludedScopedKeys,
    input.environmentShellAuthority?.removedScopedKeys,
  );
  const rawConnectedSignature = buildConnectedDelegatedSignature(
    input.connectedChildren,
    input.connectedEnvironmentIds,
  );
  const parentFresh = isParentDelegatedThreadFresh(input.thread, input.connectedEnvironmentIds);
  const parentSignalSignature = buildParentDelegatedSignalSignature(
    input.thread,
    input.connectedEnvironmentIds,
  );
  const parentOwnPendingSubagents = input.thread.pendingBackgroundTasks.filter(
    (task) => task.kind === "subagent",
  ).length;
  const parentOwnRunning = parentFresh
    ? Math.max(input.thread.runningSubagentCount ?? 0, parentOwnPendingSubagents)
    : 0;
  const snapshot = input.authoritativeSnapshot;
  const snapshotKeys =
    snapshot == null
      ? undefined
      : snapshot.childKeys !== undefined
        ? snapshot.childKeys
        : snapshot.signature.length > 0
          ? snapshot.signature.split("|")
          : snapshot.count === 0
            ? []
            : undefined;
  let removedRememberedKey = false;
  const remainingRememberedKeys = new Set<string>();
  if (snapshotKeys !== undefined) {
    for (const key of snapshotKeys) {
      if (excludedKeys.has(key)) {
        removedRememberedKey = true;
      } else {
        remainingRememberedKeys.add(key);
      }
    }
  }
  const snapshotParentSignalSignature =
    snapshot?.parentSignalSignature ?? IDLE_PARENT_DELEGATED_SIGNAL_SIGNATURE;
  const snapshotParentWasFresh = !snapshotParentSignalSignature.startsWith("0|");
  const parentHasNoOwnActivity = parentSignalSignature === IDLE_PARENT_DELEGATED_SIGNAL_SIGNATURE;
  const snapshotCurrent =
    snapshot != null &&
    snapshot.rawConnectedSignature === rawConnectedSignature &&
    (snapshotParentSignalSignature === parentSignalSignature ||
      (snapshotParentWasFresh &&
        parentFresh &&
        snapshot.activeCount === 0 &&
        parentHasNoOwnActivity));

  if (snapshotCurrent && (!removedRememberedKey || snapshot.activeCount === 0)) {
    const effectiveCount =
      removedRememberedKey && snapshotKeys !== undefined
        ? remainingRememberedKeys.size
        : snapshot.count;
    return {
      canExpand: effectiveCount > 0,
      hasActive: snapshot.activeCount > 0 && effectiveCount > 0,
      badgeCount: effectiveCount,
    };
  }

  const visibleConnectedChildren = input.connectedChildren.filter((child) => {
    if (child.archivedAt !== null || child.deletedAt !== null || child.lineage.sideChat === true) {
      return false;
    }
    const key = scopedThreadKey(scopeThreadRef(child.environmentId, child.id));
    return !excludedKeys.has(key);
  });
  const freshActiveConnected = visibleConnectedChildren.filter(
    (child) =>
      isConnectedDelegatedShellFresh(child, input.connectedEnvironmentIds) &&
      isConnectedDelegatedChildActive(child),
  ).length;
  const runningCount = Math.max(parentOwnRunning, freshActiveConnected);
  const hasActive =
    runningCount > 0 ||
    (parentFresh && visibleConnectedChildren.length === 0 && input.thread.remoteWorking === true);
  const knownChildKeys = new Set<string>(remainingRememberedKeys);
  for (const child of visibleConnectedChildren) {
    knownChildKeys.add(scopedThreadKey(scopeThreadRef(child.environmentId, child.id)));
  }
  const rememberedCount =
    snapshot != null && snapshotKeys === undefined ? snapshot.count : knownChildKeys.size;
  const canExpand =
    rememberedCount > 0 ||
    hasActive ||
    (snapshot == null && input.routeHasProjectionSubagents === true);
  return {
    canExpand,
    hasActive,
    badgeCount: Math.max(rememberedCount, runningCount),
  };
}

function nonEmptyTrimmed(value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : null;
}

function parseIsoEpochMs(iso: string | null | undefined): number {
  if (!iso) return 0;
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : 0;
}

function collectScopedSubagentKeys(
  parentEnvironmentId: EnvironmentId,
  subagent: Subagent,
  target: Set<string>,
): void {
  if (subagent.childThreadId !== null) {
    target.add(scopedThreadKey(scopeThreadRef(parentEnvironmentId, subagent.childThreadId)));
  }
  if (subagent.remoteChild !== undefined) {
    target.add(
      scopedThreadKey(
        scopeThreadRef(subagent.remoteChild.environmentId, subagent.remoteChild.threadId),
      ),
    );
  }
  for (const agent of subagent.workflow?.agents ?? []) {
    if (agent.childThreadId != null) {
      target.add(
        scopedThreadKey(scopeThreadRef(parentEnvironmentId, agent.childThreadId as ThreadId)),
      );
    }
  }
}

function partitionDelegatedProjectionSubagents(
  parentEnvironmentId: EnvironmentId,
  projection: Pick<Projection, "runs" | "subagents"> | null | undefined,
) {
  if (projection == null) {
    return { eligible: [] as Subagent[], rolledBackOnlyScopedKeys: new Set<string>() };
  }
  const rolledBackRunIds = new Set(
    projection.runs.filter((run) => run.status === "rolled_back").map((run) => run.id),
  );
  const eligible: Subagent[] = [];
  const kept = new Set<string>();
  const rolledBackOnly = new Set<string>();
  for (const subagent of projection.subagents) {
    if (subagent.runId !== null && rolledBackRunIds.has(subagent.runId)) {
      collectScopedSubagentKeys(parentEnvironmentId, subagent, rolledBackOnly);
      continue;
    }
    eligible.push(subagent);
    collectScopedSubagentKeys(parentEnvironmentId, subagent, kept);
  }
  for (const key of kept) rolledBackOnly.delete(key);
  return { eligible, rolledBackOnlyScopedKeys: rolledBackOnly };
}

function isPreferredDelegatedProjectionRecord(candidate: Subagent, current: Subagent): boolean {
  const currentRank = remoteSubagentRank(
    normalizeSubagentStatus(orchestrationV2SubagentDisplayStatus(current)),
  );
  const candidateRank = remoteSubagentRank(
    normalizeSubagentStatus(orchestrationV2SubagentDisplayStatus(candidate)),
  );
  if (currentRank !== candidateRank) return candidateRank > currentRank;
  const candidateMs = dateTimeMillis(candidate.startedAt ?? candidate.updatedAt);
  const currentMs = dateTimeMillis(current.startedAt ?? current.updatedAt);
  if (candidateMs !== currentMs) return candidateMs > currentMs;
  const candidateUpdated = dateTimeMillis(candidate.updatedAt);
  const currentUpdated = dateTimeMillis(current.updatedAt);
  if (candidateUpdated !== currentUpdated) return candidateUpdated > currentUpdated;
  return candidate.id >= current.id;
}

export function deriveSidebarDelegatedChildren(input: {
  readonly parentRef: ScopedThreadRef;
  readonly parentFresh?: boolean | undefined;
  readonly projection: Pick<Projection, "runs" | "subagents"> | null | undefined;
  readonly connectedChildren: ReadonlyArray<EnvironmentThreadShell>;
  readonly connectedEnvironmentIds?: ReadonlySet<EnvironmentId> | undefined;
  readonly excludedScopedKeys?: ReadonlySet<string> | undefined;
  readonly environmentShellAuthority?: DelegatedEnvironmentShellAuthority | undefined;
  /** True once a settled local family read backs local shells, proving missing settled local children are gone. */
  readonly childShellsComplete?: boolean | undefined;
  readonly environmentLabelById?: ReadonlyMap<EnvironmentId, string> | undefined;
  readonly resolve?: M | undefined;
}): ReadonlyArray<SidebarDelegatedChildRow> {
  const resolve = input.resolve ?? mSource;
  const { eligible, rolledBackOnlyScopedKeys } = partitionDelegatedProjectionSubagents(
    input.parentRef.environmentId,
    input.projection,
  );

  const excludedKeys = new Set<string>(
    input.excludedScopedKeys ? normalizeExcludedDelegatedKeys(input.excludedScopedKeys) : [],
  );
  if (input.environmentShellAuthority !== undefined) {
    for (const key of input.environmentShellAuthority.removedScopedKeys) {
      excludedKeys.add(key);
    }
  }
  const shellByScopedKey = new Map<string, EnvironmentThreadShell>();
  const presentLocalShellIds = new Set<ThreadId>();
  for (const shell of input.connectedChildren) {
    if (shell.lineage.sideChat === true) continue;
    const key = scopedThreadKey(scopeThreadRef(shell.environmentId, shell.id));
    if (shell.archivedAt !== null || shell.deletedAt !== null) {
      excludedKeys.add(key);
      continue;
    }
    if (rolledBackOnlyScopedKeys.has(key) || excludedKeys.has(key)) {
      continue;
    }
    if (!shellByScopedKey.has(key)) {
      shellByScopedKey.set(key, shell);
      if (shell.environmentId === input.parentRef.environmentId) {
        presentLocalShellIds.add(shell.id);
      }
    }
  }

  const projectedByScopedKey = new Map<string, Subagent>();
  const earliestProjectedMsByScopedKey = new Map<string, number>();
  const priorProjectedRunIdsByScopedKey = new Map<string, Set<RunId>>();
  const threadlessProjected: Subagent[] = [];
  const recordEarliest = (key: string, subagent: Subagent) => {
    const ms = dateTimeMillis(subagent.startedAt ?? subagent.updatedAt);
    if (ms <= 0) return;
    const existing = earliestProjectedMsByScopedKey.get(key);
    if (existing === undefined || ms < existing) {
      earliestProjectedMsByScopedKey.set(key, ms);
    }
  };
  for (const subagent of eligible) {
    if (subagent.childThreadId !== null) {
      const key = scopedThreadKey(
        scopeThreadRef(input.parentRef.environmentId, subagent.childThreadId),
      );
      if (excludedKeys.has(key)) continue;
      recordEarliest(key, subagent);
      const existing = projectedByScopedKey.get(key);
      if (existing === undefined || isPreferredDelegatedProjectionRecord(subagent, existing)) {
        projectedByScopedKey.set(key, subagent);
      }
      continue;
    }
    if (subagent.remoteChild !== undefined) {
      const key = scopedThreadKey(
        scopeThreadRef(subagent.remoteChild.environmentId, subagent.remoteChild.threadId),
      );
      if (excludedKeys.has(key)) continue;
      recordEarliest(key, subagent);
      const existing = projectedByScopedKey.get(key);
      if (existing === undefined || isPreferredDelegatedProjectionRecord(subagent, existing)) {
        projectedByScopedKey.set(key, subagent);
      }
      continue;
    }
    threadlessProjected.push(subagent);
  }
  for (const subagent of eligible) {
    const key =
      subagent.childThreadId !== null
        ? scopedThreadKey(scopeThreadRef(input.parentRef.environmentId, subagent.childThreadId))
        : subagent.remoteChild !== undefined
          ? scopedThreadKey(
              scopeThreadRef(subagent.remoteChild.environmentId, subagent.remoteChild.threadId),
            )
          : null;
    if (key === null || projectedByScopedKey.get(key) === subagent) continue;
    if (subagent.remoteChild?.runId === undefined && subagent.remoteResultRunId === undefined) {
      continue;
    }
    let priorIds = priorProjectedRunIdsByScopedKey.get(key);
    if (priorIds === undefined) {
      priorIds = new Set();
      priorProjectedRunIdsByScopedKey.set(key, priorIds);
    }
    if (subagent.remoteChild?.runId !== undefined) priorIds.add(subagent.remoteChild.runId);
    if (subagent.remoteResultRunId !== undefined) priorIds.add(subagent.remoteResultRunId);
  }

  if (input.childShellsComplete === true) {
    for (const [key, subagent] of projectedByScopedKey) {
      if (
        subagent.childThreadId !== null &&
        subagent.remoteChild === undefined &&
        !presentLocalShellIds.has(subagent.childThreadId) &&
        !isOrchestrationV2WorkActive(
          normalizeSubagentStatus(orchestrationV2SubagentDisplayStatus(subagent)),
        )
      ) {
        projectedByScopedKey.delete(key);
      }
    }
  }

  if (input.environmentShellAuthority !== undefined) {
    for (const [key, subagent] of projectedByScopedKey) {
      const remote = subagent.remoteChild;
      if (remote === undefined || shellByScopedKey.has(key)) continue;
      const liveEnv = input.environmentShellAuthority.liveEnvironments.get(remote.environmentId);
      if (liveEnv === undefined || liveEnv.presentThreadIds.has(remote.threadId)) continue;
      const status = normalizeSubagentStatus(orchestrationV2SubagentDisplayStatus(subagent));
      // Keep live remote launches whose shell has not arrived yet, and older settled threads that
      // may fall behind a truncated snapshot's olderSettled cutoff.
      if (isOrchestrationV2WorkActive(status)) continue;
      const refMs = dateTimeMillis(
        subagent.completedAt ?? subagent.updatedAt ?? subagent.startedAt,
      );
      if (
        liveEnv.olderSettledBeforeMs !== null &&
        (refMs === 0 || refMs < liveEnv.olderSettledBeforeMs)
      ) {
        continue;
      }
      projectedByScopedKey.delete(key);
    }
  }

  const rows: SidebarDelegatedChildRow[] = [];
  const buildMergedRow = (
    key: string,
    projected: Subagent | null,
    shell: EnvironmentThreadShell | null,
  ): SidebarDelegatedChildRow => {
    const environmentId =
      shell?.environmentId ??
      projected?.remoteChild?.environmentId ??
      input.parentRef.environmentId;
    const threadId =
      shell?.id ?? projected?.remoteChild?.threadId ?? projected?.childThreadId ?? null;
    const isRemote = environmentId !== input.parentRef.environmentId;
    const environmentLabel =
      input.environmentLabelById?.get(environmentId) ??
      nonEmptyTrimmed(projected?.remoteChild?.label) ??
      null;

    let status: OrchestrationV2TurnItemStatus;
    let startedAt: string | null;
    let completedAt: string | null;
    let updatedAt: string | null;
    let preferShell = false;
    let shellMatchesProjectedRun = false;

    const parentEnvironmentFresh =
      input.parentFresh ??
      (input.connectedEnvironmentIds === undefined ||
        input.connectedEnvironmentIds.has(input.parentRef.environmentId));

    if (projected === null && shell !== null) {
      preferShell = true;
      const shellFresh = isConnectedDelegatedShellFresh(shell, input.connectedEnvironmentIds);
      const rawStatus = connectedDelegatedChildStatus(shell);
      const suppressedOfflineActive = !shellFresh && isOrchestrationV2WorkActive(rawStatus);
      status = suppressedOfflineActive ? "idle" : rawStatus;
      const active = isOrchestrationV2WorkActive(status);
      if (suppressedOfflineActive || status === "pending") {
        startedAt = null;
        completedAt = null;
      } else if (active) {
        startedAt =
          shell.runtime?.activityStartedAt ??
          (shell.source.activeRunId !== null &&
          shell.source.activeRunId === shell.source.latestRunId
            ? (shell.latestRun?.startedAt ?? null)
            : null);
        completedAt = null;
      } else {
        startedAt = shell.latestRun?.startedAt ?? shell.createdAt;
        completedAt = shell.latestRun?.completedAt ?? null;
      }
      updatedAt = shell.updatedAt;
    } else if (projected !== null && shell === null) {
      const rawStatus = normalizeSubagentStatus(orchestrationV2SubagentDisplayStatus(projected));
      const suppressedOfflineActive =
        !parentEnvironmentFresh && isOrchestrationV2WorkActive(rawStatus);
      status = suppressedOfflineActive ? "idle" : rawStatus;
      const active = isOrchestrationV2WorkActive(status);
      startedAt =
        suppressedOfflineActive || status === "pending"
          ? null
          : projected.startedAt === null
            ? null
            : DateTime.formatIso(projected.startedAt);
      completedAt =
        suppressedOfflineActive || active
          ? null
          : projected.completedAt === null
            ? null
            : DateTime.formatIso(projected.completedAt);
      updatedAt = DateTime.formatIso(projected.updatedAt);
    } else {
      const subagent = projected!;
      const connected = shell!;
      const shellFresh = isConnectedDelegatedShellFresh(connected, input.connectedEnvironmentIds);
      const projectedStatus = normalizeSubagentStatus(
        orchestrationV2SubagentDisplayStatus(subagent),
      );
      const projectedActive = isOrchestrationV2WorkActive(projectedStatus);
      const projectedRefMs = dateTimeMillis(
        subagent.completedAt ?? subagent.updatedAt ?? subagent.startedAt,
      );
      const projectedDispatchMs = dateTimeMillis(subagent.startedAt ?? subagent.updatedAt);
      const shellStatus = connectedDelegatedChildStatus(connected);
      const shellActive = isOrchestrationV2WorkActive(shellStatus);
      const shellActiveMs = Math.max(
        dateTimeMillis(connected.source.activityRunStartedAt),
        dateTimeMillis(connected.source.latestRunRequestedAt),
        dateTimeMillis(connected.source.latestRunStartedAt),
      );
      const shellLatestRunMs = Math.max(
        dateTimeMillis(connected.source.latestRunRequestedAt),
        dateTimeMillis(connected.source.latestRunStartedAt),
      );
      const projectedRunIds = new Set<RunId>();
      if (subagent.remoteChild?.runId !== undefined)
        projectedRunIds.add(subagent.remoteChild.runId);
      if (subagent.remoteResultRunId !== undefined) projectedRunIds.add(subagent.remoteResultRunId);
      const hasProjectedRunId = projectedRunIds.size > 0;
      const priorProjectedRunIds = priorProjectedRunIdsByScopedKey.get(key);
      const shellActiveMatchesProjectedRun =
        connected.source.activeRunId !== null && projectedRunIds.has(connected.source.activeRunId);
      const shellLatestMatchesProjectedRun =
        connected.source.latestRunId !== null && projectedRunIds.has(connected.source.latestRunId);
      const shellLatestIsKnownPriorRun =
        connected.source.latestRunId !== null &&
        (priorProjectedRunIds?.has(connected.source.latestRunId) ?? false);
      const shellActiveIsKnownPriorRun =
        connected.source.activeRunId !== null &&
        (priorProjectedRunIds?.has(connected.source.activeRunId) ?? false);
      const shellIsTerminallySettled =
        !shellActive &&
        connected.source.latestRunCompletedAt != null &&
        isTerminalSubagentStatus(shellStatus);
      const shellSettledSameRemoteRun =
        shellFresh && shellIsTerminallySettled && shellLatestMatchesProjectedRun;
      // An active/pending delegation with a run identity (or cross-machine/pending status) requires
      // a matching run ID to settle from the shell, preventing fast remote clocks on an earlier run
      // from flipping a newly queued follow-up to completed.
      const canSettleViaTimestampFallback =
        !projectedActive || (!hasProjectedRunId && projectedStatus !== "pending" && !isRemote);
      const shellHasNewerSettledRun =
        shellFresh &&
        shellIsTerminallySettled &&
        !shellLatestMatchesProjectedRun &&
        !shellLatestIsKnownPriorRun &&
        canSettleViaTimestampFallback &&
        shellLatestRunMs > 0 &&
        shellLatestRunMs > projectedRefMs;

      // Never let a lagging shell flip a terminal same-run projection back to running (even with
      // cross-machine clock skew), nor let an older running run bleed into a queued follow-up.
      const shellRunsOlderActiveThanFollowUp =
        shellActiveIsKnownPriorRun ||
        (hasProjectedRunId &&
          connected.source.activeRunId !== null &&
          !shellActiveMatchesProjectedRun &&
          (projectedStatus === "pending" ||
            (shellActiveMs > 0 &&
              projectedDispatchMs > 0 &&
              shellActiveMs < projectedDispatchMs))) ||
        (projectedStatus === "pending" &&
          subagent.startedAt === null &&
          !shellActiveMatchesProjectedRun &&
          shellActiveMs > 0 &&
          projectedDispatchMs > 0 &&
          shellActiveMs < projectedDispatchMs);

      const shellActiveCanOverride =
        shellFresh &&
        shellActive &&
        (projectedActive
          ? !parentEnvironmentFresh || !shellRunsOlderActiveThanFollowUp
          : !shellActiveMatchesProjectedRun &&
            !shellLatestMatchesProjectedRun &&
            !shellActiveIsKnownPriorRun &&
            (shellActiveMs === 0 || shellActiveMs > projectedRefMs));

      if (shellActiveCanOverride) {
        preferShell = true;
        shellMatchesProjectedRun =
          shellActiveMatchesProjectedRun ||
          (parentEnvironmentFresh && !hasProjectedRunId && projectedActive);
        status = shellStatus;
        if (shellStatus === "pending") {
          startedAt = null;
        } else {
          startedAt =
            connected.runtime?.activityStartedAt ??
            (connected.source.activeRunId !== null &&
            connected.source.activeRunId === connected.source.latestRunId
              ? (connected.latestRun?.startedAt ?? null)
              : null) ??
            (shellMatchesProjectedRun && subagent.startedAt !== null
              ? DateTime.formatIso(subagent.startedAt)
              : null);
        }
        completedAt = null;
        updatedAt = connected.updatedAt;
      } else if (shellSettledSameRemoteRun || shellHasNewerSettledRun) {
        preferShell = true;
        shellMatchesProjectedRun = shellSettledSameRemoteRun;
        status = shellStatus;
        startedAt =
          connected.latestRun?.startedAt ??
          (shellSettledSameRemoteRun && subagent.startedAt !== null
            ? DateTime.formatIso(subagent.startedAt)
            : null);
        completedAt =
          connected.latestRun?.completedAt ??
          (shellSettledSameRemoteRun && subagent.completedAt !== null
            ? DateTime.formatIso(subagent.completedAt)
            : null);
        updatedAt = connected.updatedAt;
      } else if ((!shellFresh || !parentEnvironmentFresh) && projectedActive) {
        status = "idle";
        startedAt = null;
        completedAt = null;
        updatedAt = DateTime.formatIso(subagent.updatedAt);
      } else {
        status = projectedStatus;
        startedAt =
          projectedStatus === "pending"
            ? null
            : subagent.startedAt === null
              ? null
              : DateTime.formatIso(subagent.startedAt);
        completedAt = projectedActive
          ? null
          : subagent.completedAt === null
            ? null
            : DateTime.formatIso(subagent.completedAt);
        updatedAt = DateTime.formatIso(subagent.updatedAt);
      }
    }

    const active = isOrchestrationV2WorkActive(status);
    const shellRepresentsNewerRun =
      projected === null || (preferShell && !shellMatchesProjectedRun);
    const providerInstanceId = shellRepresentsNewerRun
      ? (shell?.runtime?.providerInstanceId ??
        shell?.modelSelection.instanceId ??
        shell?.providerInstanceId ??
        projected?.modelSelection?.instanceId ??
        projected?.providerInstanceId ??
        null)
      : (projected?.modelSelection?.instanceId ??
        projected?.providerInstanceId ??
        shell?.runtime?.providerInstanceId ??
        shell?.modelSelection.instanceId ??
        shell?.providerInstanceId ??
        null);
    const modelSlug = shellRepresentsNewerRun
      ? (nonEmptyTrimmed(shell?.modelSelection.model) ??
        nonEmptyTrimmed(projected?.executedModel) ??
        nonEmptyTrimmed(projected?.modelSelection?.model) ??
        nonEmptyTrimmed(projected?.model))
      : (nonEmptyTrimmed(projected?.executedModel) ??
        nonEmptyTrimmed(projected?.modelSelection?.model) ??
        nonEmptyTrimmed(shell?.modelSelection.model) ??
        nonEmptyTrimmed(projected?.model));

    const rawTitle =
      nonEmptyTrimmed(shell?.title) ??
      nonEmptyTrimmed(projected?.title) ??
      nonEmptyTrimmed(projected?.remoteChild?.title) ??
      (projected && projected.prompt.trim().length > 0 ? promptTitle(projected.prompt) : null) ??
      resolve(msg("Subagent"));

    const shellCreatedMs = shell === null ? 0 : parseIsoEpochMs(shell.createdAt);
    const projectedFirstMs =
      earliestProjectedMsByScopedKey.get(key) ??
      (projected === null ? 0 : dateTimeMillis(projected.startedAt ?? projected.updatedAt));
    const sortTimeMs =
      shellCreatedMs > 0 && projectedFirstMs > 0
        ? Math.min(shellCreatedMs, projectedFirstMs)
        : shellCreatedMs || projectedFirstMs;

    return {
      key,
      environmentId,
      threadId,
      isRemote,
      environmentLabel,
      title: formatSubagentDisplayTitle(rawTitle),
      providerInstanceId,
      modelSlug,
      status,
      statusTone: resolveDelegatedChildStatusTone(status),
      active,
      startedAt,
      completedAt,
      updatedAt,
      sortTimeMs,
      remoteChild:
        isRemote && threadId !== null
          ? {
              environmentId,
              threadId,
              label: environmentLabel ?? projected?.remoteChild?.label ?? "",
            }
          : null,
      subagentId: projected?.id ?? null,
    };
  };

  const mergedKeys = new Set<string>([...projectedByScopedKey.keys(), ...shellByScopedKey.keys()]);
  for (const key of mergedKeys) {
    rows.push(
      buildMergedRow(key, projectedByScopedKey.get(key) ?? null, shellByScopedKey.get(key) ?? null),
    );
  }
  for (const projected of threadlessProjected) {
    rows.push(buildMergedRow(`subagent:${projected.id}`, projected, null));
  }

  return copySorted(rows, (left, right) => {
    if (left.sortTimeMs !== right.sortTimeMs) return left.sortTimeMs - right.sortTimeMs;
    return left.key < right.key ? -1 : left.key > right.key ? 1 : 0;
  });
}

export const SIDEBAR_DELEGATED_TERMINAL_PREVIEW_COUNT = 3;
export const SIDEBAR_DELEGATED_TOGGLE_MAX_ENTRIES = 200;

export interface FoldedSidebarDelegatedChildren {
  readonly visibleRows: ReadonlyArray<SidebarDelegatedChildRow>;
  readonly hiddenCompletedCount: number;
  readonly canShowFewer: boolean;
}

function terminalRecencyMs(row: SidebarDelegatedChildRow): number {
  return Math.max(parseIsoEpochMs(row.completedAt), parseIsoEpochMs(row.updatedAt), row.sortTimeMs);
}

function rowMatchesActiveThreadKey(
  row: SidebarDelegatedChildRow,
  activeThreadKey: string | null | undefined,
): boolean {
  if (!activeThreadKey) return false;
  if (row.key === activeThreadKey) return true;
  return (
    row.threadId !== null &&
    scopedThreadKey(scopeThreadRef(row.environmentId, row.threadId)) === activeThreadKey
  );
}

/**
 * Keeps all non-terminal (active and idle) rows plus the latest `maxVisibleCompleted` terminal rows
 * (and any terminal row currently open in the route) while preserving chronological row order.
 */
export function foldSidebarDelegatedChildren(input: {
  readonly rows: ReadonlyArray<SidebarDelegatedChildRow>;
  readonly showAllCompleted: boolean;
  readonly activeThreadKey?: string | null | undefined;
  readonly maxVisibleCompleted?: number | undefined;
}): FoldedSidebarDelegatedChildren {
  const limit = Math.max(0, input.maxVisibleCompleted ?? SIDEBAR_DELEGATED_TERMINAL_PREVIEW_COUNT);
  const terminalIndexed: Array<{ readonly row: SidebarDelegatedChildRow; readonly index: number }> =
    [];
  for (let index = 0; index < input.rows.length; index += 1) {
    const row = input.rows[index]!;
    if (isTerminalSubagentStatus(row.status)) terminalIndexed.push({ row, index });
  }
  if (terminalIndexed.length <= limit) {
    return {
      visibleRows: input.rows,
      hiddenCompletedCount: 0,
      canShowFewer: false,
    };
  }

  const latestTerminalIndices = new Set(
    copySorted(terminalIndexed, (left, right) => {
      const recencyDiff = terminalRecencyMs(right.row) - terminalRecencyMs(left.row);
      if (recencyDiff !== 0) return recencyDiff;
      return right.index - left.index;
    })
      .slice(0, limit)
      .map((entry) => entry.index),
  );

  const foldedVisible: SidebarDelegatedChildRow[] = [];
  for (let index = 0; index < input.rows.length; index += 1) {
    const row = input.rows[index]!;
    if (
      !isTerminalSubagentStatus(row.status) ||
      latestTerminalIndices.has(index) ||
      rowMatchesActiveThreadKey(row, input.activeThreadKey)
    ) {
      foldedVisible.push(row);
    }
  }
  const foldableCount = input.rows.length - foldedVisible.length;
  if (foldableCount === 0) {
    return {
      visibleRows: input.rows,
      hiddenCompletedCount: 0,
      canShowFewer: false,
    };
  }
  if (input.showAllCompleted) {
    return {
      visibleRows: input.rows,
      hiddenCompletedCount: 0,
      canShowFewer: true,
    };
  }
  return {
    visibleRows: foldedVisible,
    hiddenCompletedCount: foldableCount,
    canShowFewer: false,
  };
}

export function updateSidebarDelegatedToggleMap(
  current: ReadonlyMap<string, boolean>,
  parentKey: string,
  expanded: boolean,
  maxEntries = SIDEBAR_DELEGATED_TOGGLE_MAX_ENTRIES,
): ReadonlyMap<string, boolean> {
  const cap = Math.max(0, Math.floor(maxEntries));
  if (cap === 0) return current.size === 0 ? current : new Map();
  const next = new Map(current);
  // Re-insert so the most recently toggled parent stays at the tail when evicting old entries.
  next.delete(parentKey);
  next.set(parentKey, expanded);
  while (next.size > cap) {
    const oldest = next.keys().next();
    if (oldest.done) break;
    next.delete(oldest.value);
  }
  return next;
}

export function parseSidebarDelegatedToggleEntries(
  raw: unknown,
  maxEntries = SIDEBAR_DELEGATED_TOGGLE_MAX_ENTRIES,
): ReadonlyMap<string, boolean> {
  const cap = Math.max(0, Math.floor(maxEntries));
  const result = new Map<string, boolean>();
  if (cap === 0 || raw === null || raw === undefined) return result;

  const entries: Array<readonly [string, boolean]> = [];
  if (Array.isArray(raw)) {
    for (const entry of raw) {
      if (
        Array.isArray(entry) &&
        entry.length === 2 &&
        typeof entry[0] === "string" &&
        entry[0].length > 0 &&
        typeof entry[1] === "boolean"
      ) {
        entries.push([entry[0], entry[1]]);
      }
    }
  } else if (typeof raw === "object") {
    for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
      if (key.length > 0 && typeof value === "boolean") {
        entries.push([key, value]);
      }
    }
  }

  for (const [key, value] of entries) {
    result.delete(key);
    result.set(key, value);
    if (result.size > cap) {
      const oldest = result.keys().next();
      if (!oldest.done) result.delete(oldest.value);
    }
  }
  return result;
}

export function serializeSidebarDelegatedToggleEntries(
  map: ReadonlyMap<string, boolean>,
  maxEntries = SIDEBAR_DELEGATED_TOGGLE_MAX_ENTRIES,
): ReadonlyArray<readonly [string, boolean]> {
  const cap = Math.max(0, Math.floor(maxEntries));
  if (cap === 0 || map.size === 0) return [];
  const entries = [...map.entries()];
  return entries.length > cap ? entries.slice(entries.length - cap) : entries;
}
