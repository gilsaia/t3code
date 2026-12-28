import { describe, expect, it } from "vite-plus/test";
import { EnvironmentId, NodeId, ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ShellSnapshot,
  OrchestrationV2Subagent,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";

import { scopedThreadKey, scopeThreadRef } from "../environment/scoped.ts";
import { threadKey } from "./entities.ts";
import { presentThreadShell, type EnvironmentThreadShell } from "./models.ts";
import { applyShellStreamEventsWithStatus } from "./shellReducer.ts";
import {
  buildConnectedDelegatedSignature,
  buildParentDelegatedSignalSignature,
  canExpandDelegatedTree,
  collectArchivedDelegatedChildKeys,
  deriveDelegatedEnvironmentShellAuthority,
  deriveSidebarDelegatedChildren,
  deriveThreadSubagentsOverview,
  deriveThreadTurnSubagents,
  foldSidebarDelegatedChildren,
  formatDelegatedProviderModelLabel,
  hasActiveDelegatedChildren,
  hasAnyThreadSubagents,
  indexConnectedDelegatedChildren,
  makeDelegatedEnvironmentShellAuthoritySelector,
  mergeExcludedDelegatedScopedKeys,
  normalizeExcludedDelegatedKeys,
  parseSidebarDelegatedToggleEntries,
  ratchetKnownDelegatedSnapshots,
  resolveDelegatedProviderDriver,
  resolveDelegatedTreeSnapshotAuthority,
  resolveParentDelegatedPresentation,
  resolveSubagentPillSegment,
  resolveSubagentStopTarget,
  serializeSidebarDelegatedToggleEntries,
  updateKnownDelegatedSnapshot,
  updateRenderedDelegatedLayout,
  updateSidebarDelegatedToggleMap,
  type AuthoritativeDelegatedSnapshot,
  type SidebarDelegatedChildRow,
} from "./threadSubagents.ts";

const at = (iso: string) => DateTime.makeUnsafe(iso);

function subagent(
  overrides: Omit<Partial<OrchestrationV2Subagent>, "id"> & { readonly id: string },
): OrchestrationV2Subagent {
  const { id, ...rest } = overrides;
  return {
    id: NodeId.make(id),
    threadId: ThreadId.make("thread-1"),
    runId: RunId.make("run-1"),
    parentNodeId: NodeId.make("node-1"),
    origin: "app_owned",
    createdBy: "agent",
    driver: ProviderDriverKind.make("codex"),
    providerInstanceId: ProviderInstanceId.make("codex"),
    providerThreadId: null,
    childThreadId: ThreadId.make(`thread-child-${id}`),
    nativeTaskRef: null,
    prompt: "Do the thing",
    title: "Worker",
    model: "gpt-5.4",
    status: "running",
    result: null,
    startedAt: at("2026-06-20T00:00:00.000Z"),
    completedAt: null,
    updatedAt: at("2026-06-20T00:00:01.000Z"),
    ...rest,
  };
}

const run = (
  id: string,
  status: "queued" | "running" | "completed" | "cancelled" | "rolled_back",
  overrides: { readonly ordinal?: number; readonly started?: boolean } = {},
) =>
  ({
    id: RunId.make(id),
    status,
    ordinal: overrides.ordinal ?? Number(id.slice("run-".length)),
    startedAt: overrides.started === false ? null : at("2026-06-20T00:00:00.000Z"),
  }) as never;
const activeRun = run("run-1", "running");
const finishedRun = run("run-1", "completed");

describe("deriveThreadTurnSubagents", () => {
  it.each(["running"] as const)("keeps finished workflows after a later %s turn", (status) => {
    const workflow = subagent({
      id: "workflow",
      status: "completed",
      workflow: { phases: [], agents: [] },
    });
    const turn = deriveThreadTurnSubagents({
      runs: [finishedRun, run("run-2", status)],
      subagents: [
        workflow,
        subagent({ id: "old", status: "completed" }),
        subagent({
          id: "recent",
          runId: RunId.make("run-2"),
          status,
          updatedAt: at("2026-06-20T00:00:09.000Z"),
        }),
      ],
    });

    expect(turn?.subagents.map((entry) => entry.id)).toEqual(["recent", "workflow"]);
    expect(resolveSubagentPillSegment(turn)).not.toBeNull();
  });

  it("scopes the roster to the active run and orders it by start time", () => {
    const turn = deriveThreadTurnSubagents({
      runs: [run("run-0", "completed"), activeRun],
      subagents: [
        subagent({ id: "b", startedAt: at("2026-06-20T00:00:05.000Z") }),
        subagent({ id: "old", runId: RunId.make("run-0"), status: "completed" }),
        subagent({ id: "a", startedAt: at("2026-06-20T00:00:02.000Z") }),
      ],
    });

    expect(turn?.runId).toBe("run-1");
    expect(turn?.subagents.map((entry) => entry.id)).toEqual(["a", "b"]);
    expect(turn?.turnActive).toBe(true);
  });

  it("lists every live agent from earlier turns once no turn is running", () => {
    const turn = deriveThreadTurnSubagents({
      runs: ["run-103", "run-105", "run-107", "run-109"].map((id) => run(id, "completed")),
      subagents: [
        subagent({
          id: "settled-103",
          runId: RunId.make("run-103"),
          status: "completed",
          startedAt: at("2026-06-20T00:00:00.000Z"),
          updatedAt: at("2026-06-20T00:00:04.000Z"),
        }),
        subagent({
          id: "bg-103",
          runId: RunId.make("run-103"),
          startedAt: at("2026-06-20T00:00:01.000Z"),
          updatedAt: at("2026-06-20T00:00:05.000Z"),
        }),
        subagent({
          id: "bg-105",
          runId: RunId.make("run-105"),
          startedAt: at("2026-06-20T00:00:02.000Z"),
          updatedAt: at("2026-06-20T00:00:06.000Z"),
        }),
        subagent({
          id: "bg-107",
          runId: RunId.make("run-107"),
          startedAt: at("2026-06-20T00:00:03.000Z"),
          updatedAt: at("2026-06-20T00:00:07.000Z"),
        }),
      ],
    });

    expect(turn?.subagents.map((entry) => entry.id)).toEqual(["bg-103", "bg-105", "bg-107"]);
    expect(resolveSubagentPillSegment(turn)?.label).toBe("3/3");
  });

  it("keeps the active turn's roster and adds a live agent from an earlier turn", () => {
    const turn = deriveThreadTurnSubagents({
      runs: [run("run-0", "completed"), activeRun],
      subagents: [
        subagent({ id: "background", runId: RunId.make("run-0") }),
        subagent({ id: "earlier-done", runId: RunId.make("run-0"), status: "completed" }),
        subagent({ id: "working", startedAt: at("2026-06-20T00:00:05.000Z") }),
        subagent({
          id: "done",
          status: "completed",
          startedAt: at("2026-06-20T00:00:06.000Z"),
        }),
      ],
    });

    expect(turn?.runId).toBe("run-1");
    expect(turn?.turnActive).toBe(true);
    expect(turn?.subagents.map((entry) => entry.id)).toEqual(["background", "working", "done"]);
    expect(resolveSubagentPillSegment(turn)?.label).toBe("2/3");
  });

  it("lists a workflow coordinator's members, which carry no run", () => {
    const turn = deriveThreadTurnSubagents({
      runs: [],
      subagents: [
        subagent({ id: "member-0", runId: null, startedAt: at("2026-06-20T00:00:01.000Z") }),
        subagent({
          id: "member-1",
          runId: null,
          status: "completed",
          startedAt: at("2026-06-20T00:00:02.000Z"),
        }),
      ],
    });

    expect(turn?.subagents.map((entry) => entry.id)).toEqual(["member-0", "member-1"]);
    expect(resolveSubagentPillSegment(turn)?.label).toBe("1/2");
  });

  const pillWithNextTask = (child: string) => {
    const projection = {
      runs: [activeRun],
      subagents: [
        subagent({
          id: "original",
          childThreadId: ThreadId.make("reviewer"),
          status: "completed",
          result: "Review complete",
          completedAt: at("2026-06-20T00:00:01.000Z"),
        }),
        subagent({
          id: "next",
          childThreadId: ThreadId.make(child),
          startedAt: at("2026-06-20T00:00:02.000Z"),
          updatedAt: at("2026-06-20T00:00:02.000Z"),
        }),
      ],
    };
    return resolveSubagentPillSegment(deriveThreadTurnSubagents(projection))?.label;
  };

  it("counts a second delegated thread as another agent", () => {
    expect(pillWithNextTask("writer")).toBe("1/2");
  });

  it("counts a follow-up in the same delegated thread as one agent", () => {
    expect(pillWithNextTask("reviewer")).toBe("1/1");
  });

  it("keeps the finished agents reachable while their turn is the latest", () => {
    const turn = deriveThreadTurnSubagents({
      runs: [finishedRun],
      subagents: [
        subagent({ id: "a", status: "completed" }),
        subagent({ id: "b", status: "failed" }),
      ],
    });

    expect(resolveSubagentPillSegment(turn)?.label).toBe("2 done");
  });

  it("drops finished agents from the pill once a later turn ran without any", () => {
    const turn = deriveThreadTurnSubagents({
      runs: [finishedRun, run("run-2", "completed")],
      subagents: [subagent({ id: "a", status: "completed" })],
    });

    expect(resolveSubagentPillSegment(turn)).toBeNull();
  });

  it("keeps the latest turn's agents when an earlier turn's background agent finishes later", () => {
    const turn = deriveThreadTurnSubagents({
      runs: [finishedRun, run("run-2", "completed")],
      subagents: [
        subagent({ id: "late", status: "completed", updatedAt: at("2026-06-20T00:00:09.000Z") }),
        subagent({
          id: "latest",
          runId: RunId.make("run-2"),
          status: "completed",
          updatedAt: at("2026-06-20T00:00:05.000Z"),
        }),
      ],
    });

    expect(turn?.subagents.map((entry) => entry.id)).toEqual(["latest"]);
    expect(resolveSubagentPillSegment(turn)?.label).toBe("1 done");
  });

  it("counts only agents the Agents sheet lists once the latest turn's child is archived", () => {
    const parentId = ThreadId.make("thread-1");
    const keptId = ThreadId.make("child-kept");
    const archivedId = ThreadId.make("child-archived");
    const projection = {
      runs: [finishedRun, run("run-2", "completed")],
      subagents: [
        subagent({ id: "kept", childThreadId: keptId, status: "completed" }),
        subagent({
          id: "archived",
          runId: RunId.make("run-2"),
          childThreadId: archivedId,
          status: "completed",
          updatedAt: at("2026-06-20T00:00:05.000Z"),
        }),
      ],
    };
    // Archiving removes the run-2 child's shell from the settled family read.
    const shells = [
      {
        id: keptId,
        status: "idle",
        activityRunStatus: null,
        lineage: {
          rootThreadId: parentId,
          parentThreadId: parentId,
          relationshipToParent: "subagent",
        },
        updatedAt: at("2026-06-20T00:00:10.000Z"),
        createdAt: at("2026-06-20T00:00:00.000Z"),
      },
    ] as unknown as ReadonlyArray<OrchestrationV2ThreadShell>;
    const family = { currentThreadId: parentId, projection, shells, childShellsComplete: true };

    const sheetChildIds = deriveThreadSubagentsOverview(family).rows.map(
      (row) => row.childThreadId,
    );
    expect(sheetChildIds).toEqual([keptId]);

    // The mobile composer pill: gated by hasAnyThreadSubagents, counted from the turn.
    const turn = deriveThreadTurnSubagents(projection, family);
    const pill = hasAnyThreadSubagents(family) ? resolveSubagentPillSegment(turn) : null;
    const pillChildIds = pill === null ? [] : (turn?.subagents ?? []).map((s) => s.childThreadId);
    expect(pillChildIds.filter((id) => !sheetChildIds.includes(id))).toEqual([]);
  });
});

const stopAgent = {
  id: NodeId.make("agent"),
  threadId: ThreadId.make("parent"),
  childThreadId: ThreadId.make("child"),
  status: "running" as const,
  origin: "app_owned" as const,
  driver: ProviderDriverKind.make("codex"),
  runId: RunId.make("run"),
  nativeTaskRef: null,
};

describe("resolveSubagentStopTarget", () => {
  it.each(["pending", "running", "waiting"] as const)(
    "stops the parent task and child of an app-owned %s agent",
    (status) => {
      expect(resolveSubagentStopTarget({ ...stopAgent, status })).toEqual({
        kind: "subagent",
        input: { threadId: stopAgent.threadId, subagentId: stopAgent.id },
      });
      expect(resolveSubagentStopTarget({ ...stopAgent, status, childThreadId: null })).toBeNull();
    },
  );

  it.each(["idle", "completed", "failed", "cancelled", "interrupted"] as const)(
    "offers no Stop for a %s agent",
    (status) => {
      expect(resolveSubagentStopTarget({ ...stopAgent, status })).toBeNull();
    },
  );

  const native = {
    ...stopAgent,
    origin: "provider_native" as const,
    driver: ProviderDriverKind.make("claudeAgent"),
    childThreadId: null,
    nativeTaskRef: {
      driver: ProviderDriverKind.make("claudeAgent"),
      strength: "strong" as const,
      nativeId: "native-task",
    },
  };

  it("targets a supported native task without interrupting its parent run", () => {
    expect(resolveSubagentStopTarget(native)).toEqual({
      kind: "subagent",
      input: { threadId: native.threadId, subagentId: native.id },
    });
  });

  it("hides native Stop when the task cannot be identified or stopped", () => {
    expect(resolveSubagentStopTarget({ ...native, nativeTaskRef: null })).toBeNull();
    expect(
      resolveSubagentStopTarget({
        ...native,
        nativeTaskRef: { ...native.nativeTaskRef, strength: "weak" },
      }),
    ).toBeNull();
    expect(
      resolveSubagentStopTarget({
        ...native,
        nativeTaskRef: { ...native.nativeTaskRef, nativeId: null },
      }),
    ).toBeNull();
    expect(resolveSubagentStopTarget({ ...native, runId: null })).toBeNull();
    expect(resolveSubagentStopTarget({ ...native, status: "completed" })).toBeNull();
    expect(
      resolveSubagentStopTarget({ ...native, driver: ProviderDriverKind.make("codex") }),
    ).toBeNull();
  });

  it("stops the whole workflow through its own command", () => {
    const workflow = { name: "Review", phases: [], agents: [] };
    expect(resolveSubagentStopTarget({ ...native, workflow })).toEqual({
      kind: "workflow",
      input: { threadId: native.threadId, subagentId: native.id },
    });
    expect(resolveSubagentStopTarget({ ...native, workflow, status: "waiting" })).toBeNull();
    expect(resolveSubagentStopTarget({ ...stopAgent, workflow })).toBeNull();
    expect(resolveSubagentStopTarget({ ...native, workflow, nativeTaskRef: null })).toBeNull();
    expect(
      resolveSubagentStopTarget({
        ...native,
        workflow,
        nativeTaskRef: { ...native.nativeTaskRef, nativeId: "" },
      }),
    ).toBeNull();
  });
});

describe("deriveThreadSubagentsOverview", () => {
  const parentId = ThreadId.make("thread-1");

  it("leaves out a settled delegated child that a settled family read no longer has", () => {
    const archivedId = ThreadId.make("child-archived");
    const keptId = ThreadId.make("child-kept");
    const liveId = ThreadId.make("child-live");
    const runs = [run("run-1", "running")];
    const subagents = [
      subagent({ id: "archived", childThreadId: archivedId, status: "completed" }),
      subagent({ id: "kept", childThreadId: keptId, status: "completed" }),
      subagent({ id: "live", childThreadId: liveId, status: "running" }),
    ];
    // Archiving removes the child's shell; the parent keeps its subagent record.
    const shells = [
      {
        id: keptId,
        status: "idle",
        activityRunStatus: null,
        lineage: {
          rootThreadId: parentId,
          parentThreadId: parentId,
          relationshipToParent: "subagent",
        },
        updatedAt: at("2026-06-20T00:00:10.000Z"),
        createdAt: at("2026-06-20T00:00:00.000Z"),
      },
    ] as unknown as ReadonlyArray<OrchestrationV2ThreadShell>;
    const derive = (childShellsComplete: boolean) =>
      deriveThreadSubagentsOverview({
        currentThreadId: parentId,
        projection: { runs, subagents },
        shells,
        childShellsComplete,
      });

    const settled = derive(true);
    expect(settled.rows.map((row) => row.childThreadId).sort()).toEqual([keptId, liveId].sort());
    expect(settled.totalCount).toBe(2);
    // A family read still pending or failed cannot prove the child is gone.
    expect(derive(false).totalCount).toBe(3);
  });

  it("keeps an active grandchild under its settled parent", () => {
    const oldChildId = ThreadId.make("child-old");
    const liveGrandchildId = ThreadId.make("grandchild-live");
    const runs = [run("run-1", "completed"), run("run-2", "running")];
    const subagents = [
      subagent({
        id: "old-parent",
        runId: RunId.make("run-1"),
        childThreadId: oldChildId,
        status: "completed",
      }),
      subagent({
        id: "current-worker",
        runId: RunId.make("run-2"),
        childThreadId: ThreadId.make("child-current"),
        status: "running",
        startedAt: at("2026-06-20T01:00:00.000Z"),
        updatedAt: at("2026-06-20T01:00:05.000Z"),
      }),
    ];
    const shells = [
      {
        id: oldChildId,
        status: "idle",
        activityRunStatus: null,
        lineage: {
          rootThreadId: parentId,
          parentThreadId: parentId,
          relationshipToParent: "subagent",
        },
        updatedAt: at("2026-06-20T00:00:10.000Z"),
        createdAt: at("2026-06-20T00:00:00.000Z"),
      },
      {
        id: liveGrandchildId,
        status: "running",
        activityRunStatus: "running",
        lineage: {
          rootThreadId: parentId,
          parentThreadId: oldChildId,
          relationshipToParent: "subagent",
        },
        updatedAt: at("2026-06-20T01:00:10.000Z"),
        createdAt: at("2026-06-20T01:00:00.000Z"),
      },
    ] as unknown as ReadonlyArray<OrchestrationV2ThreadShell>;

    const overview = deriveThreadSubagentsOverview({
      currentThreadId: parentId,
      projection: { runs, subagents },
      shells,
    });
    expect(overview.rows.map((row) => row.childThreadId)).toEqual([
      "child-current",
      oldChildId,
      liveGrandchildId,
    ]);
  });

  it("counts workflow member descendants alongside agents from earlier turns", () => {
    const staleChildId = ThreadId.make("child-stale-failed");
    const workflowMemberId = ThreadId.make("wf-member-1");
    const workflowDescendantId = ThreadId.make("wf-member-descendant");
    const runs = [run("run-1", "completed"), run("run-2", "running")];
    const subagents = [
      subagent({
        id: "old-stale-failed",
        runId: RunId.make("run-1"),
        childThreadId: staleChildId,
        status: "failed",
        startedAt: at("2026-06-20T00:00:00.000Z"),
        completedAt: at("2026-06-20T00:00:05.000Z"),
        updatedAt: at("2026-06-20T00:00:05.000Z"),
      }),
      subagent({
        id: "old-workflow",
        runId: RunId.make("run-1"),
        childThreadId: null,
        status: "completed",
        workflow: {
          phases: [],
          agents: [
            {
              id: "member-1",
              childThreadId: workflowMemberId,
              title: "Phase worker",
              status: "completed",
            } as never,
          ],
        },
        startedAt: at("2026-06-20T00:01:00.000Z"),
        completedAt: at("2026-06-20T00:01:10.000Z"),
        updatedAt: at("2026-06-20T00:01:10.000Z"),
      }),
      subagent({
        id: "current-worker",
        runId: RunId.make("run-2"),
        childThreadId: ThreadId.make("child-current"),
        status: "running",
        startedAt: at("2026-06-20T01:00:00.000Z"),
        updatedAt: at("2026-06-20T01:00:05.000Z"),
      }),
    ];
    const shells = [
      {
        id: staleChildId,
        status: "idle",
        activityRunStatus: "completed",
        lineage: {
          rootThreadId: parentId,
          parentThreadId: parentId,
          relationshipToParent: "subagent",
        },
        updatedAt: at("2026-06-20T00:00:20.000Z"),
        createdAt: at("2026-06-20T00:00:00.000Z"),
      },
      {
        id: workflowDescendantId,
        status: "idle",
        activityRunStatus: "completed",
        lineage: {
          rootThreadId: parentId,
          parentThreadId: workflowMemberId,
          relationshipToParent: "subagent",
        },
        updatedAt: at("2026-06-20T00:01:08.000Z"),
        createdAt: at("2026-06-20T00:01:02.000Z"),
      },
    ] as unknown as ReadonlyArray<OrchestrationV2ThreadShell>;

    const overview = deriveThreadSubagentsOverview({
      currentThreadId: parentId,
      projection: { runs, subagents },
      shells,
    });
    expect(overview.totalCount).toBe(4);
    expect(overview.settledCount).toBe(3);
  });
});

function makePresentedShell(
  environmentId: EnvironmentId,
  overrides: Partial<OrchestrationV2ThreadShell> & { readonly id: ThreadId },
): EnvironmentThreadShell {
  const { id, ...rest } = overrides;
  const source = {
    id,
    projectId: ProjectId.make("project-1"),
    title: "Worker thread",
    providerInstanceId: ProviderInstanceId.make("codex"),
    modelSelection: {
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-5.4",
    },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    lineage: {
      rootThreadId: id,
      parentThreadId: null,
      relationshipToParent: null,
    },
    forkedFrom: null,
    activeProviderThreadId: null,
    latestRunId: RunId.make("run-1"),
    latestRunRequestedAt: at("2026-06-20T00:00:00.000Z"),
    latestRunStartedAt: at("2026-06-20T00:00:01.000Z"),
    latestRunCompletedAt: at("2026-06-20T00:00:10.000Z"),
    activeRunId: null,
    activityRunStartedAt: null,
    activityRunStatus: null,
    status: "idle",
    pendingRuntimeRequest: null,
    latestVisibleMessage: null,
    latestUserMessageAt: at("2026-06-20T00:00:00.000Z"),
    hasActionableProposedPlan: false,
    pendingBackgroundTasks: [],
    providerInstanceHistory: [ProviderInstanceId.make("codex")],
    goal: null,
    itemCount: 1,
    visibleItemCount: 1,
    createdAt: at("2026-06-20T00:00:00.000Z"),
    updatedAt: at("2026-06-20T00:00:10.000Z"),
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    deletedAt: null,
    ...rest,
  } as unknown as OrchestrationV2ThreadShell;
  return presentThreadShell(environmentId, source);
}

describe("sidebar cross-machine delegated tree helpers", () => {
  const macEnv = EnvironmentId.make("env-mac");
  const linuxEnv = EnvironmentId.make("env-linux");
  const parentId = ThreadId.make("commander-1");
  const parentRef = scopeThreadRef(macEnv, parentId);
  const parentKey = scopedThreadKey(parentRef);
  const envLabels = new Map<EnvironmentId, string>([
    [macEnv, "Mac mini"],
    [linuxEnv, "Linux-Dev (.15)"],
  ]);

  it("indexes local subagents and remote delegatedFrom children while excluding side chats and archived threads", () => {
    const localChild = makePresentedShell(macEnv, {
      id: ThreadId.make("local-worker"),
      title: "Subagent: Local worker",
      lineage: {
        rootThreadId: parentId,
        parentThreadId: parentId,
        relationshipToParent: "subagent",
      },
    });
    const remoteChild = makePresentedShell(linuxEnv, {
      id: ThreadId.make("remote-worker"),
      title: "Build on Linux",
      delegatedFrom: {
        environmentId: macEnv,
        threadId: parentId,
        title: "Commander",
      },
    });
    const sideChat = makePresentedShell(macEnv, {
      id: ThreadId.make("side-chat"),
      lineage: {
        rootThreadId: parentId,
        parentThreadId: parentId,
        relationshipToParent: "subagent",
        sideChat: true,
      },
    });
    const archivedRemote = makePresentedShell(linuxEnv, {
      id: ThreadId.make("archived-remote"),
      archivedAt: at("2026-06-20T01:00:00.000Z"),
      delegatedFrom: {
        environmentId: macEnv,
        threadId: parentId,
        title: "Commander",
      },
    });

    const indexed = indexConnectedDelegatedChildren([
      localChild,
      remoteChild,
      sideChat,
      archivedRemote,
    ]);
    expect(indexed.get(parentKey)?.map((shell) => `${shell.environmentId}:${shell.id}`)).toEqual([
      `${macEnv}:local-worker`,
      `${linuxEnv}:remote-worker`,
    ]);
  });

  it("reconstructs remote and local agents in Case A (projection only) without misreading driver 'remote'", () => {
    const remoteId = ThreadId.make("linux-task-1");
    const rows = deriveSidebarDelegatedChildren({
      parentRef,
      projection: {
        runs: [activeRun],
        subagents: [
          subagent({
            id: "remote-1",
            driver: ProviderDriverKind.make("remote"),
            providerInstanceId: ProviderInstanceId.make("antigravity"),
            childThreadId: null,
            remoteChild: {
              environmentId: linuxEnv,
              threadId: remoteId,
              label: "Linux-Dev (.15)",
              title: "Sidebar implementation",
              runId: RunId.make("remote-run-1"),
            },
            title: "Implement sidebar tree",
            model: "gemini-3-pro",
            executedModel: "Gemini Neon (High)",
            status: "running",
            startedAt: at("2026-06-20T00:01:00.000Z"),
            updatedAt: at("2026-06-20T00:02:00.000Z"),
          }),
          subagent({
            id: "local-native",
            origin: "provider_native",
            driver: ProviderDriverKind.make("claudeAgent"),
            providerInstanceId: ProviderInstanceId.make("claudeAgent"),
            childThreadId: null,
            title: "Audit types",
            model: "claude-sonnet-4-5",
            status: "completed",
            startedAt: at("2026-06-20T00:00:00.000Z"),
            completedAt: at("2026-06-20T00:00:30.000Z"),
            updatedAt: at("2026-06-20T00:00:30.000Z"),
          }),
        ],
      },
      connectedChildren: [],
    });

    expect(rows).toHaveLength(2);
    // Stable chronological launch order: `local-native` started at 00:00:00 before `remote-1` at 00:01:00.
    expect(rows[0]).toMatchObject({
      key: "subagent:local-native",
      isRemote: false,
      threadId: null,
      status: "completed",
      statusTone: "done",
      active: false,
    });
    expect(rows[1]).toMatchObject({
      key: scopedThreadKey(scopeThreadRef(linuxEnv, remoteId)),
      environmentId: linuxEnv,
      threadId: remoteId,
      isRemote: true,
      environmentLabel: "Linux-Dev (.15)",
      title: "Implement sidebar tree",
      providerInstanceId: ProviderInstanceId.make("antigravity"),
      modelSlug: "Gemini Neon (High)",
      status: "running",
      statusTone: "working",
      active: true,
      remoteChild: {
        environmentId: linuxEnv,
        threadId: remoteId,
        label: "Linux-Dev (.15)",
      },
    });
  });

  it("merges Case A projection and Case B connected shells once per scoped key and keeps identical threadIds across machines distinct", () => {
    const sharedId = ThreadId.make("shared-thread-id");
    const rolledBackLocalRun = run("run-rb", "rolled_back");
    const remoteShell = makePresentedShell(linuxEnv, {
      id: sharedId,
      title: "Linux build worker",
      providerInstanceId: ProviderInstanceId.make("codex"),
      modelSelection: {
        instanceId: ProviderInstanceId.make("codex"),
        model: "gpt-5.4",
      },
      status: "running",
      activityRunStatus: "running",
      activityRunStartedAt: at("2026-06-20T00:05:00.000Z"),
      latestRunRequestedAt: at("2026-06-20T00:05:00.000Z"),
      latestRunStartedAt: at("2026-06-20T00:05:00.000Z"),
      latestRunCompletedAt: null,
      updatedAt: at("2026-06-20T00:05:15.000Z"),
      delegatedFrom: { environmentId: macEnv, threadId: parentId, title: "Commander" },
    });
    const localShell = makePresentedShell(macEnv, {
      id: sharedId,
      title: "Local rolled-back child",
      lineage: {
        rootThreadId: parentId,
        parentThreadId: parentId,
        relationshipToParent: "subagent",
      },
    });
    const localLiveShell = makePresentedShell(macEnv, {
      id: ThreadId.make("local-live"),
      title: "Local live child",
      lineage: {
        rootThreadId: parentId,
        parentThreadId: parentId,
        relationshipToParent: "subagent",
      },
    });

    const rows = deriveSidebarDelegatedChildren({
      parentRef,
      projection: {
        runs: [rolledBackLocalRun, activeRun],
        subagents: [
          subagent({
            id: "rb-local",
            runId: RunId.make("run-rb"),
            childThreadId: sharedId,
            status: "completed",
          }),
          subagent({
            id: "remote-follow-1",
            driver: ProviderDriverKind.make("remote"),
            providerInstanceId: ProviderInstanceId.make("codex"),
            childThreadId: null,
            remoteChild: {
              environmentId: linuxEnv,
              threadId: sharedId,
              label: "Linux-Dev (.15)",
            },
            title: "Old remote task",
            status: "completed",
            startedAt: at("2026-06-20T00:01:00.000Z"),
            completedAt: at("2026-06-20T00:02:00.000Z"),
            updatedAt: at("2026-06-20T00:02:00.000Z"),
          }),
          subagent({
            id: "remote-follow-2",
            driver: ProviderDriverKind.make("remote"),
            providerInstanceId: ProviderInstanceId.make("codex"),
            childThreadId: null,
            remoteChild: {
              environmentId: linuxEnv,
              threadId: sharedId,
              label: "Linux-Dev (.15)",
            },
            title: "Follow-up remote task",
            status: "completed",
            startedAt: at("2026-06-20T00:03:00.000Z"),
            completedAt: at("2026-06-20T00:04:00.000Z"),
            updatedAt: at("2026-06-20T00:04:00.000Z"),
          }),
        ],
      },
      connectedChildren: [remoteShell, localShell, localLiveShell],
      environmentLabelById: envLabels,
    });

    // Local rolled-back shell with `sharedId` is excluded, while remote shell with the same
    // `sharedId` is preserved and merged once with both follow-up delegation records.
    // Both shells share createdAt=00:00:00; tie-break orders by scoped key (`env-linux` < `env-mac`).
    expect(rows.map((row) => row.key)).toEqual([
      scopedThreadKey(scopeThreadRef(linuxEnv, sharedId)),
      scopedThreadKey(scopeThreadRef(macEnv, ThreadId.make("local-live"))),
    ]);
    // Connected shell is live (running at 00:05), overriding the older settled projection record.
    expect(rows[0]).toMatchObject({
      title: "Linux build worker",
      status: "running",
      statusTone: "working",
      active: true,
      startedAt: "2026-06-20T00:05:00.000Z",
      completedAt: null,
    });
  });

  it("keeps newly dispatched running projection status when connected shell only reflects an older run", () => {
    const remoteId = ThreadId.make("remote-followup");
    const staleRemoteShell = makePresentedShell(linuxEnv, {
      id: remoteId,
      title: "Remote worker",
      status: "idle",
      latestRunId: RunId.make("remote-run-1"),
      latestRunRequestedAt: at("2026-06-20T00:01:00.000Z"),
      latestRunStartedAt: at("2026-06-20T00:01:05.000Z"),
      latestRunCompletedAt: at("2026-06-20T00:02:00.000Z"),
      updatedAt: at("2026-06-20T00:02:00.000Z"),
      delegatedFrom: { environmentId: macEnv, threadId: parentId, title: "Commander" },
    });

    const rows = deriveSidebarDelegatedChildren({
      parentRef,
      projection: {
        runs: [activeRun],
        subagents: [
          subagent({
            id: "dispatch-2",
            driver: ProviderDriverKind.make("remote"),
            providerInstanceId: ProviderInstanceId.make("codex"),
            childThreadId: null,
            remoteChild: {
              environmentId: linuxEnv,
              threadId: remoteId,
              label: "Linux-Dev (.15)",
              runId: RunId.make("remote-run-2"),
            },
            status: "running",
            startedAt: at("2026-06-20T00:05:00.000Z"),
            updatedAt: at("2026-06-20T00:05:01.000Z"),
          }),
        ],
      },
      connectedChildren: [staleRemoteShell],
      environmentLabelById: envLabels,
    });

    expect(rows[0]).toMatchObject({
      status: "running",
      statusTone: "working",
      active: true,
      startedAt: "2026-06-20T00:05:00.000Z",
    });
  });

  it("prefers connected shell terminal status when it settled the exact delegated remote run", () => {
    const remoteId = ThreadId.make("remote-done");
    const remoteRunId = RunId.make("remote-run-7");
    const settledShell = makePresentedShell(linuxEnv, {
      id: remoteId,
      status: "failed",
      latestRunId: remoteRunId,
      latestRunRequestedAt: at("2026-06-20T00:05:00.000Z"),
      latestRunStartedAt: at("2026-06-20T00:05:01.000Z"),
      latestRunCompletedAt: at("2026-06-20T00:05:30.000Z"),
      updatedAt: at("2026-06-20T00:05:30.000Z"),
      delegatedFrom: { environmentId: macEnv, threadId: parentId, title: "Commander" },
    });

    const rows = deriveSidebarDelegatedChildren({
      parentRef,
      projection: {
        runs: [activeRun],
        subagents: [
          subagent({
            id: "dispatch-7",
            driver: ProviderDriverKind.make("remote"),
            providerInstanceId: ProviderInstanceId.make("codex"),
            childThreadId: null,
            remoteChild: {
              environmentId: linuxEnv,
              threadId: remoteId,
              label: "Linux-Dev (.15)",
              runId: remoteRunId,
            },
            status: "running",
            startedAt: at("2026-06-20T00:05:00.000Z"),
            updatedAt: at("2026-06-20T00:05:05.000Z"),
          }),
        ],
      },
      connectedChildren: [settledShell],
      environmentLabelById: envLabels,
    });

    expect(rows[0]).toMatchObject({
      status: "failed",
      statusTone: "failed",
      active: false,
      completedAt: "2026-06-20T00:05:30.000Z",
    });
  });

  it("formats provider/model labels cleanly without ever leaking driver 'remote'", () => {
    expect(resolveDelegatedProviderDriver("codex_work", ProviderDriverKind.make("remote"))).toBe(
      "codex",
    );
    expect(resolveDelegatedProviderDriver("remote", ProviderDriverKind.make("remote"))).toBeNull();
    expect(
      formatDelegatedProviderModelLabel({
        providerInstanceId: "codex",
        modelSlug: "gpt-5.4",
        driverKind: ProviderDriverKind.make("remote"),
      }),
    ).toEqual({
      driverKind: "codex",
      providerLabel: "Codex",
      modelLabel: "GPT-5.4",
      combinedLabel: "Codex · GPT-5.4",
    });
    expect(
      formatDelegatedProviderModelLabel({
        providerInstanceId: "claudeAgent",
        modelSlug: "claude-sonnet-4-5",
      }),
    ).toEqual({
      driverKind: "claudeAgent",
      providerLabel: "Claude",
      modelLabel: "Claude Sonnet 4.5",
      combinedLabel: "Claude Sonnet 4.5",
    });
  });

  it("detects expandable and active parent rows from shell signals without projection reads", () => {
    const idleParent = {
      runningSubagentCount: 0,
      remoteWorking: false,
      pendingBackgroundTasks: [],
    };
    const activeShell = makePresentedShell(linuxEnv, {
      id: ThreadId.make("live-child"),
      status: "running",
      activityRunStatus: "running",
    });
    const doneShell = makePresentedShell(linuxEnv, {
      id: ThreadId.make("done-child"),
      status: "idle",
    });

    expect(hasActiveDelegatedChildren(idleParent, [])).toBe(false);
    expect(canExpandDelegatedTree(idleParent, [])).toBe(false);
    expect(canExpandDelegatedTree(idleParent, [], true)).toBe(true);
    expect(canExpandDelegatedTree(idleParent, [doneShell])).toBe(true);
    expect(hasActiveDelegatedChildren(idleParent, [doneShell])).toBe(false);
    expect(hasActiveDelegatedChildren(idleParent, [activeShell])).toBe(true);
    expect(hasActiveDelegatedChildren({ ...idleParent, runningSubagentCount: 1 }, [])).toBe(true);
    expect(
      hasActiveDelegatedChildren(
        {
          ...idleParent,
          pendingBackgroundTasks: [{ taskId: "t1", kind: "subagent" }],
        },
        [],
      ),
    ).toBe(true);
  });

  it("does not let offline or stale running shells override a newer failed or completed projection", () => {
    const offlineId = ThreadId.make("remote-offline");
    const laggingId = ThreadId.make("remote-lagging");
    const offlineShell: EnvironmentThreadShell = {
      ...makePresentedShell(linuxEnv, {
        id: offlineId,
        status: "running",
        activityRunStatus: "running",
        activeRunId: RunId.make("remote-run-1"),
        activityRunStartedAt: at("2026-06-20T00:01:00.000Z"),
        latestRunId: RunId.make("remote-run-1"),
        latestRunRequestedAt: at("2026-06-20T00:01:00.000Z"),
        latestRunStartedAt: at("2026-06-20T00:01:00.000Z"),
        latestRunCompletedAt: null,
        updatedAt: at("2026-06-20T00:01:30.000Z"),
        delegatedFrom: { environmentId: macEnv, threadId: parentId, title: "Commander" },
      }),
      connectionPhase: "offline",
    };
    const laggingConnectedShell: EnvironmentThreadShell = {
      ...makePresentedShell(linuxEnv, {
        id: laggingId,
        status: "running",
        activityRunStatus: "running",
        activeRunId: RunId.make("remote-run-2"),
        activityRunStartedAt: at("2026-06-20T00:01:00.000Z"),
        latestRunId: RunId.make("remote-run-2"),
        latestRunRequestedAt: at("2026-06-20T00:01:00.000Z"),
        latestRunStartedAt: at("2026-06-20T00:01:00.000Z"),
        latestRunCompletedAt: null,
        updatedAt: at("2026-06-20T00:01:30.000Z"),
        delegatedFrom: { environmentId: macEnv, threadId: parentId, title: "Commander" },
      }),
      connectionPhase: "connected",
    };

    const rows = deriveSidebarDelegatedChildren({
      parentRef,
      projection: {
        runs: [finishedRun],
        subagents: [
          subagent({
            id: "off-1",
            driver: ProviderDriverKind.make("remote"),
            providerInstanceId: ProviderInstanceId.make("codex"),
            childThreadId: null,
            remoteChild: {
              environmentId: linuxEnv,
              threadId: offlineId,
              label: "Linux-Dev (.15)",
              runId: RunId.make("remote-run-1"),
            },
            status: "failed",
            startedAt: at("2026-06-20T00:01:00.000Z"),
            completedAt: at("2026-06-20T00:02:00.000Z"),
            updatedAt: at("2026-06-20T00:02:00.000Z"),
          }),
          subagent({
            id: "lag-1",
            driver: ProviderDriverKind.make("remote"),
            providerInstanceId: ProviderInstanceId.make("codex"),
            childThreadId: null,
            remoteChild: {
              environmentId: linuxEnv,
              threadId: laggingId,
              label: "Linux-Dev (.15)",
              runId: RunId.make("remote-run-2"),
            },
            status: "completed",
            startedAt: at("2026-06-20T00:01:00.000Z"),
            completedAt: at("2026-06-20T00:02:30.000Z"),
            updatedAt: at("2026-06-20T00:02:30.000Z"),
          }),
        ],
      },
      connectedChildren: [offlineShell, laggingConnectedShell],
      connectedEnvironmentIds: new Set([macEnv, linuxEnv]),
      environmentLabelById: envLabels,
    });

    const byId = new Map(rows.map((row) => [row.threadId, row]));
    expect(byId.get(offlineId)).toMatchObject({
      status: "failed",
      statusTone: "failed",
      active: false,
    });
    expect(byId.get(laggingId)).toMatchObject({
      status: "completed",
      statusTone: "done",
      active: false,
    });
  });

  it("excludes archived shells, remote rolled-back delegations, and missing settled local children when family read is complete", () => {
    const archivedRemoteId = ThreadId.make("archived-remote");
    const rolledBackRemoteId = ThreadId.make("rolled-back-remote");
    const goneLocalId = ThreadId.make("gone-local");
    const liveLocalId = ThreadId.make("live-local");
    const caseARemoteId = ThreadId.make("case-a-remote");

    const archivedRemoteShell = makePresentedShell(linuxEnv, {
      id: archivedRemoteId,
      archivedAt: at("2026-06-20T00:10:00.000Z"),
      delegatedFrom: { environmentId: macEnv, threadId: parentId, title: "Commander" },
    });
    const rolledBackRemoteShell = makePresentedShell(linuxEnv, {
      id: rolledBackRemoteId,
      delegatedFrom: { environmentId: macEnv, threadId: parentId, title: "Commander" },
    });

    const excluded = collectArchivedDelegatedChildKeys([
      archivedRemoteShell,
      rolledBackRemoteShell,
    ]);
    expect(excluded.has(scopedThreadKey(scopeThreadRef(linuxEnv, archivedRemoteId)))).toBe(true);

    const rows = deriveSidebarDelegatedChildren({
      parentRef,
      projection: {
        runs: [run("run-rb", "rolled_back"), activeRun],
        subagents: [
          subagent({
            id: "archived-remote-rec",
            driver: ProviderDriverKind.make("remote"),
            providerInstanceId: ProviderInstanceId.make("codex"),
            childThreadId: null,
            remoteChild: {
              environmentId: linuxEnv,
              threadId: archivedRemoteId,
              label: "Linux-Dev (.15)",
            },
            status: "completed",
          }),
          subagent({
            id: "rb-remote-rec",
            runId: RunId.make("run-rb"),
            driver: ProviderDriverKind.make("remote"),
            providerInstanceId: ProviderInstanceId.make("codex"),
            childThreadId: null,
            remoteChild: {
              environmentId: linuxEnv,
              threadId: rolledBackRemoteId,
              label: "Linux-Dev (.15)",
            },
            status: "completed",
          }),
          subagent({
            id: "gone-local-rec",
            childThreadId: goneLocalId,
            status: "completed",
          }),
          subagent({
            id: "live-local-rec",
            childThreadId: liveLocalId,
            status: "running",
          }),
          subagent({
            id: "case-a-remote-rec",
            driver: ProviderDriverKind.make("remote"),
            providerInstanceId: ProviderInstanceId.make("codex"),
            childThreadId: null,
            remoteChild: {
              environmentId: linuxEnv,
              threadId: caseARemoteId,
              label: "Linux-Dev (.15)",
            },
            status: "completed",
          }),
        ],
      },
      connectedChildren: [rolledBackRemoteShell],
      excludedScopedKeys: excluded,
      childShellsComplete: true,
      environmentLabelById: envLabels,
    });

    expect(rows.map((row) => row.threadId)).toEqual([caseARemoteId, liveLocalId]);
  });

  it("keeps stable chronological order across status transitions without jumping rows", () => {
    const firstId = ThreadId.make("agent-first");
    const secondId = ThreadId.make("agent-second");
    const makeProjection = (firstStatus: "running" | "completed") => ({
      runs: [activeRun],
      subagents: [
        subagent({
          id: "a1",
          driver: ProviderDriverKind.make("remote"),
          providerInstanceId: ProviderInstanceId.make("codex"),
          childThreadId: null,
          remoteChild: { environmentId: linuxEnv, threadId: firstId, label: "Linux-Dev (.15)" },
          status: firstStatus,
          startedAt: at("2026-06-20T00:01:00.000Z"),
          completedAt: firstStatus === "completed" ? at("2026-06-20T00:03:00.000Z") : null,
          updatedAt: at("2026-06-20T00:03:00.000Z"),
        }),
        subagent({
          id: "a2",
          driver: ProviderDriverKind.make("remote"),
          providerInstanceId: ProviderInstanceId.make("codex"),
          childThreadId: null,
          remoteChild: { environmentId: linuxEnv, threadId: secondId, label: "Linux-Dev (.15)" },
          status: "running",
          startedAt: at("2026-06-20T00:02:00.000Z"),
          updatedAt: at("2026-06-20T00:02:30.000Z"),
        }),
      ],
    });

    const whileBothRunning = deriveSidebarDelegatedChildren({
      parentRef,
      projection: makeProjection("running"),
      connectedChildren: [],
    });
    const afterFirstCompletes = deriveSidebarDelegatedChildren({
      parentRef,
      projection: makeProjection("completed"),
      connectedChildren: [],
    });

    expect(whileBothRunning.map((row) => row.threadId)).toEqual([firstId, secondId]);
    expect(afterFirstCompletes.map((row) => row.threadId)).toEqual([firstId, secondId]);
  });

  it("does not borrow earlier run start time for a queued follow-up and preserves executedModel on matching settled runs", () => {
    const queuedId = ThreadId.make("remote-queued");
    const completedId = ThreadId.make("remote-executed-model");
    const completedRunId = RunId.make("remote-run-9");

    const queuedShell = makePresentedShell(linuxEnv, {
      id: queuedId,
      status: "queued",
      activeRunId: RunId.make("remote-run-2"),
      activityRunStatus: null,
      activityRunStartedAt: null,
      latestRunId: RunId.make("remote-run-1"),
      latestRunRequestedAt: at("2026-06-20T00:01:00.000Z"),
      latestRunStartedAt: at("2026-06-20T00:01:05.000Z"),
      latestRunCompletedAt: at("2026-06-20T00:02:00.000Z"),
      updatedAt: at("2026-06-20T00:05:00.000Z"),
      delegatedFrom: { environmentId: macEnv, threadId: parentId, title: "Commander" },
    });
    const completedShell = makePresentedShell(linuxEnv, {
      id: completedId,
      status: "idle",
      modelSelection: {
        instanceId: ProviderInstanceId.make("codex"),
        model: "gpt-5.4-mini",
      },
      latestRunId: completedRunId,
      latestRunRequestedAt: at("2026-06-20T00:04:00.000Z"),
      latestRunStartedAt: at("2026-06-20T00:04:01.000Z"),
      latestRunCompletedAt: at("2026-06-20T00:04:30.000Z"),
      updatedAt: at("2026-06-20T00:04:30.000Z"),
      delegatedFrom: { environmentId: macEnv, threadId: parentId, title: "Commander" },
    });

    const rows = deriveSidebarDelegatedChildren({
      parentRef,
      projection: {
        runs: [activeRun],
        subagents: [
          subagent({
            id: "queued-followup",
            driver: ProviderDriverKind.make("remote"),
            providerInstanceId: ProviderInstanceId.make("codex"),
            childThreadId: null,
            remoteChild: {
              environmentId: linuxEnv,
              threadId: queuedId,
              label: "Linux-Dev (.15)",
              runId: RunId.make("remote-run-2"),
            },
            status: "pending",
            startedAt: null,
            updatedAt: at("2026-06-20T00:05:00.000Z"),
          }),
          subagent({
            id: "settled-matching-run",
            driver: ProviderDriverKind.make("remote"),
            providerInstanceId: ProviderInstanceId.make("codex"),
            childThreadId: null,
            remoteChild: {
              environmentId: linuxEnv,
              threadId: completedId,
              label: "Linux-Dev (.15)",
              runId: completedRunId,
            },
            executedModel: "gpt-5.4-codex",
            status: "running",
            startedAt: at("2026-06-20T00:04:01.000Z"),
            updatedAt: at("2026-06-20T00:04:10.000Z"),
          }),
        ],
      },
      connectedChildren: [queuedShell, completedShell],
      connectedEnvironmentIds: new Set([macEnv, linuxEnv]),
      environmentLabelById: envLabels,
    });

    const byId = new Map(rows.map((row) => [row.threadId, row]));
    expect(byId.get(queuedId)).toMatchObject({
      status: "pending",
      startedAt: null,
    });
    expect(byId.get(completedId)).toMatchObject({
      status: "completed",
      modelSlug: "gpt-5.4-codex",
      completedAt: "2026-06-20T00:04:30.000Z",
    });
  });

  it("excludes archived remote children removed via thread.removed reducer delta while preserving disconnected and older-settled inconclusive remotes", () => {
    const removedRemoteId = ThreadId.make("remote-archived-via-delta");
    const olderSettledRemoteId = ThreadId.make("remote-older-settled");
    const disconnectedEnv = EnvironmentId.make("env-offline-remote");
    const disconnectedRemoteId = ThreadId.make("remote-case-a-only");

    const liveRemoteShell = makePresentedShell(linuxEnv, {
      id: removedRemoteId,
      delegatedFrom: { environmentId: macEnv, threadId: parentId, title: "Commander" },
    });
    const initialSnapshot: OrchestrationV2ShellSnapshot = {
      schemaVersion: 1,
      snapshotSequence: 10,
      eventLogId: "log-linux",
      projects: [],
      threads: [liveRemoteShell.source],
      archivedThreads: [],
      olderSettled: {
        before: "2026-06-20T00:03:00.000Z",
        asOfSequence: 10,
        counts: [{ projectId: ProjectId.make("project-1"), count: 1 }],
      },
    };
    const { snapshot: afterRemoval } = applyShellStreamEventsWithStatus(initialSnapshot, [
      {
        kind: "thread.removed",
        sequence: 11,
        location: "active",
        threadId: removedRemoteId,
      },
    ]);
    expect(afterRemoval.threads).toHaveLength(0);

    const authority = deriveDelegatedEnvironmentShellAuthority([
      [
        linuxEnv,
        {
          status: "live",
          removedAt: new Map([[removedRemoteId, 11]]),
          snapshot: Option.some(afterRemoval),
        },
      ],
      [
        disconnectedEnv,
        {
          status: "cached",
          removedAt: new Map(),
          snapshot: Option.none(),
        },
      ],
    ]);

    const rows = deriveSidebarDelegatedChildren({
      parentRef,
      projection: {
        runs: [finishedRun],
        subagents: [
          subagent({
            id: "removed-remote",
            driver: ProviderDriverKind.make("remote"),
            providerInstanceId: ProviderInstanceId.make("codex"),
            childThreadId: null,
            remoteChild: {
              environmentId: linuxEnv,
              threadId: removedRemoteId,
              label: "Linux-Dev (.15)",
            },
            status: "completed",
            startedAt: at("2026-06-20T00:04:00.000Z"),
            completedAt: at("2026-06-20T00:05:00.000Z"),
            updatedAt: at("2026-06-20T00:05:00.000Z"),
          }),
          subagent({
            id: "older-settled-remote",
            driver: ProviderDriverKind.make("remote"),
            providerInstanceId: ProviderInstanceId.make("codex"),
            childThreadId: null,
            remoteChild: {
              environmentId: linuxEnv,
              threadId: olderSettledRemoteId,
              label: "Linux-Dev (.15)",
            },
            status: "completed",
            startedAt: at("2026-06-20T00:01:00.000Z"),
            completedAt: at("2026-06-20T00:02:00.000Z"),
            updatedAt: at("2026-06-20T00:02:00.000Z"),
          }),
          subagent({
            id: "disconnected-remote",
            driver: ProviderDriverKind.make("remote"),
            providerInstanceId: ProviderInstanceId.make("codex"),
            childThreadId: null,
            remoteChild: {
              environmentId: disconnectedEnv,
              threadId: disconnectedRemoteId,
              label: "Offline Box",
            },
            status: "completed",
            startedAt: at("2026-06-20T00:06:00.000Z"),
            completedAt: at("2026-06-20T00:07:00.000Z"),
            updatedAt: at("2026-06-20T00:07:00.000Z"),
          }),
        ],
      },
      connectedChildren: [],
      environmentShellAuthority: authority,
      environmentLabelById: envLabels,
    });

    expect(rows.map((row) => row.threadId)).toEqual([olderSettledRemoteId, disconnectedRemoteId]);
  });

  it("normalizes null-byte threadKey exclusions so hidden threads exclude matching projected rows", () => {
    const hiddenRemoteId = ThreadId.make("hidden-remote-child");
    const visibleRemoteId = ThreadId.make("visible-remote-child");
    const hiddenKey = threadKey({ environmentId: linuxEnv, threadId: hiddenRemoteId });

    expect(normalizeExcludedDelegatedKeys([hiddenKey]).has(`${linuxEnv}:${hiddenRemoteId}`)).toBe(
      true,
    );

    const rows = deriveSidebarDelegatedChildren({
      parentRef,
      projection: {
        runs: [finishedRun],
        subagents: [
          subagent({
            id: "hidden-rec",
            driver: ProviderDriverKind.make("remote"),
            providerInstanceId: ProviderInstanceId.make("codex"),
            childThreadId: null,
            remoteChild: {
              environmentId: linuxEnv,
              threadId: hiddenRemoteId,
              label: "Linux-Dev (.15)",
            },
            status: "completed",
          }),
          subagent({
            id: "visible-rec",
            driver: ProviderDriverKind.make("remote"),
            providerInstanceId: ProviderInstanceId.make("codex"),
            childThreadId: null,
            remoteChild: {
              environmentId: linuxEnv,
              threadId: visibleRemoteId,
              label: "Linux-Dev (.15)",
            },
            status: "completed",
          }),
        ],
      },
      connectedChildren: [],
      excludedScopedKeys: new Set([hiddenKey]),
    });

    expect(rows.map((row) => row.threadId)).toEqual([visibleRemoteId]);
  });

  it("prevents cross-machine clock skew from flipping a terminal projection back to running and prevents older running shells from bleeding into queued follow-ups", () => {
    const skewedRemoteId = ThreadId.make("remote-clock-skew");
    const skewedRunId = RunId.make("remote-run-skew");
    const followUpRemoteId = ThreadId.make("remote-queued-behind-running");

    // Bug A: Remote host clock is +10m ahead and its shell still reports the same run as running,
    // while the parent projection already settled `remoteResultRunId` as completed.
    const skewedRunningShell: EnvironmentThreadShell = {
      ...makePresentedShell(linuxEnv, {
        id: skewedRemoteId,
        status: "running",
        activeRunId: skewedRunId,
        activityRunStatus: "running",
        activityRunStartedAt: at("2026-06-20T00:15:00.000Z"),
        latestRunId: skewedRunId,
        latestRunRequestedAt: at("2026-06-20T00:15:00.000Z"),
        latestRunStartedAt: at("2026-06-20T00:15:00.000Z"),
        latestRunCompletedAt: null,
        updatedAt: at("2026-06-20T00:15:05.000Z"),
        delegatedFrom: { environmentId: macEnv, threadId: parentId, title: "Commander" },
      }),
      connectionPhase: "connected",
    };

    // Bug B: Parent queued a pending follow-up (`startedAt: null`, `updatedAt: 00:05:00`) while the
    // remote shell is still running the previous run (`00:01:00`).
    const olderRunningShell: EnvironmentThreadShell = {
      ...makePresentedShell(linuxEnv, {
        id: followUpRemoteId,
        status: "running",
        activeRunId: RunId.make("remote-run-old"),
        activityRunStatus: "running",
        activityRunStartedAt: at("2026-06-20T00:01:00.000Z"),
        latestRunId: RunId.make("remote-run-old"),
        latestRunRequestedAt: at("2026-06-20T00:01:00.000Z"),
        latestRunStartedAt: at("2026-06-20T00:01:00.000Z"),
        latestRunCompletedAt: null,
        updatedAt: at("2026-06-20T00:01:30.000Z"),
        delegatedFrom: { environmentId: macEnv, threadId: parentId, title: "Commander" },
      }),
      connectionPhase: "connected",
    };

    const rows = deriveSidebarDelegatedChildren({
      parentRef,
      projection: {
        runs: [activeRun],
        subagents: [
          subagent({
            id: "skew-rec",
            driver: ProviderDriverKind.make("remote"),
            providerInstanceId: ProviderInstanceId.make("codex"),
            childThreadId: null,
            remoteChild: {
              environmentId: linuxEnv,
              threadId: skewedRemoteId,
              label: "Linux-Dev (.15)",
            },
            remoteResultRunId: skewedRunId,
            status: "completed",
            startedAt: at("2026-06-20T00:01:00.000Z"),
            completedAt: at("2026-06-20T00:02:00.000Z"),
            updatedAt: at("2026-06-20T00:02:00.000Z"),
          }),
          subagent({
            id: "followup-queued-rec",
            driver: ProviderDriverKind.make("remote"),
            providerInstanceId: ProviderInstanceId.make("codex"),
            childThreadId: null,
            remoteChild: {
              environmentId: linuxEnv,
              threadId: followUpRemoteId,
              label: "Linux-Dev (.15)",
            },
            status: "pending",
            startedAt: null,
            updatedAt: at("2026-06-20T00:05:00.000Z"),
          }),
        ],
      },
      connectedChildren: [skewedRunningShell, olderRunningShell],
      connectedEnvironmentIds: new Set([macEnv, linuxEnv]),
      environmentLabelById: envLabels,
    });

    const byId = new Map(rows.map((row) => [row.threadId, row]));
    expect(byId.get(skewedRemoteId)).toMatchObject({
      status: "completed",
      statusTone: "done",
      active: false,
      completedAt: "2026-06-20T00:02:00.000Z",
    });
    expect(byId.get(followUpRemoteId)).toMatchObject({
      status: "pending",
      startedAt: null,
    });
  });

  it("reconciles parent disclosure, badge count, and activity against authoritative merged state and gates raw fallback on freshness", () => {
    const rolledBackShell = makePresentedShell(linuxEnv, {
      id: ThreadId.make("rb-shell"),
      delegatedFrom: { environmentId: macEnv, threadId: parentId, title: "Commander" },
    });
    const offlineRunningShell: EnvironmentThreadShell = {
      ...makePresentedShell(linuxEnv, {
        id: ThreadId.make("offline-running-shell"),
        status: "running",
        activityRunStatus: "running",
        delegatedFrom: { environmentId: macEnv, threadId: parentId, title: "Commander" },
      }),
      connectionPhase: "offline",
    };
    const idleParent = {
      runningSubagentCount: 0,
      remoteWorking: true,
      pendingBackgroundTasks: [],
    };

    const connectedEnvs = new Set([macEnv, linuxEnv]);
    // Authoritative snapshot resolved to 0 merged rows for the rolled-back shell: suppress ghost disclosure/badge.
    const rolledBackPresentation = resolveParentDelegatedPresentation({
      thread: { runningSubagentCount: 0, remoteWorking: false, pendingBackgroundTasks: [] },
      connectedChildren: [rolledBackShell],
      connectedEnvironmentIds: connectedEnvs,
      authoritativeSnapshot: {
        count: 0,
        activeCount: 0,
        signature: "",
        rawConnectedSignature: buildConnectedDelegatedSignature([rolledBackShell], connectedEnvs),
      },
    });
    expect(rolledBackPresentation).toEqual({
      canExpand: false,
      hasActive: false,
      badgeCount: 0,
    });

    // Offline running shell does not count as live activity in raw fallback either.
    const offlineFallbackPresentation = resolveParentDelegatedPresentation({
      thread: idleParent,
      connectedChildren: [offlineRunningShell],
      connectedEnvironmentIds: new Set([macEnv]),
      authoritativeSnapshot: null,
    });
    expect(offlineFallbackPresentation).toEqual({
      canExpand: true,
      hasActive: false,
      badgeCount: 1,
    });
  });

  it("stabilizes mount -> settle (activeCount: 0) -> auto-collapse without oscillation when parent runningSubagentCount lags", () => {
    const settledChild = makePresentedShell(linuxEnv, {
      id: ThreadId.make("settled-child"),
      status: "idle",
      latestRunId: RunId.make("child-run-1"),
      latestRunCompletedAt: at("2026-06-20T00:02:00.000Z"),
      delegatedFrom: { environmentId: macEnv, threadId: parentId, title: "Commander" },
    });
    const connectedEnvs = new Set([macEnv, linuxEnv]);
    let parentThread = makePresentedShell(macEnv, {
      id: parentId,
      status: "running",
      activeRunId: RunId.make("parent-turn-1"),
      latestRunId: RunId.make("parent-turn-1"),
      runningSubagentCount: 1,
    });

    let knownByKey: ReadonlyMap<string, AuthoritativeDelegatedSnapshot> = new Map();
    let renderedLayoutByKey: ReadonlyMap<string, string> = new Map();
    let treeMounted = false;
    let mountCount = 0;
    let unmountCount = 0;

    const runRenderCycle = () => {
      const ratcheted = ratchetKnownDelegatedSnapshots({
        current: knownByKey,
        threadByKey: new Map([[parentKey, parentThread]]),
        connectedByParent: new Map([[parentKey, [settledChild]]]),
        connectedEnvironmentIds: connectedEnvs,
      });
      if (ratcheted !== knownByKey) knownByKey = ratcheted;

      const presentation = resolveParentDelegatedPresentation({
        thread: parentThread,
        connectedChildren: [settledChild],
        connectedEnvironmentIds: connectedEnvs,
        authoritativeSnapshot: knownByKey.get(parentKey),
      });
      const shouldExpand = presentation.canExpand && presentation.hasActive;

      if (shouldExpand && !treeMounted) {
        treeMounted = true;
        mountCount += 1;
        const rows = deriveSidebarDelegatedChildren({
          parentRef,
          projection: { runs: [activeRun], subagents: [] },
          connectedChildren: [settledChild],
          connectedEnvironmentIds: connectedEnvs,
        });
        const snapshot = {
          count: rows.length,
          activeCount: rows.filter((row) => row.active).length,
          signature: rows.map((row) => row.key).join("|"),
          rawConnectedSignature: buildConnectedDelegatedSignature([settledChild], connectedEnvs),
          parentSignalSignature: buildParentDelegatedSignalSignature(parentThread),
          loading: false,
          authoritative: true,
        };
        renderedLayoutByKey = updateRenderedDelegatedLayout(
          renderedLayoutByKey,
          parentKey,
          snapshot,
        );
        knownByKey = updateKnownDelegatedSnapshot(knownByKey, parentKey, snapshot);
        return true;
      }
      if (!shouldExpand && treeMounted) {
        treeMounted = false;
        unmountCount += 1;
        renderedLayoutByKey = updateRenderedDelegatedLayout(renderedLayoutByKey, parentKey, null);
        knownByKey = updateKnownDelegatedSnapshot(knownByKey, parentKey, null);
        return true;
      }
      return false;
    };

    let iterations = 0;
    while (runRenderCycle() && iterations < 10) {
      iterations += 1;
    }

    expect(iterations).toBe(2);
    expect(mountCount).toBe(1);
    expect(unmountCount).toBe(1);
    expect(treeMounted).toBe(false);
    expect(renderedLayoutByKey.has(parentKey)).toBe(false);
    expect(knownByKey.get(parentKey)).toMatchObject({ count: 1, activeCount: 0 });

    // Re-evaluating while parent shell still reports runningSubagentCount === 1 remains collapsed.
    expect(runRenderCycle()).toBe(false);
    expect(mountCount).toBe(1);

    // Lagging parent shell catches up to 0: ratchets idle parent signal without re-mounting.
    parentThread = makePresentedShell(macEnv, {
      id: parentId,
      status: "running",
      activeRunId: RunId.make("parent-turn-1"),
      latestRunId: RunId.make("parent-turn-1"),
      runningSubagentCount: 0,
    });
    expect(runRenderCycle()).toBe(false);
    expect(mountCount).toBe(1);

    // A brand-new subagent starting later in the same parent turn invalidates the ratcheted snapshot.
    parentThread = makePresentedShell(macEnv, {
      id: parentId,
      status: "running",
      activeRunId: RunId.make("parent-turn-1"),
      latestRunId: RunId.make("parent-turn-1"),
      runningSubagentCount: 1,
    });
    expect(
      resolveParentDelegatedPresentation({
        thread: parentThread,
        connectedChildren: [settledChild],
        connectedEnvironmentIds: connectedEnvs,
        authoritativeSnapshot: knownByKey.get(parentKey),
      }),
    ).toEqual({
      canExpand: true,
      hasActive: true,
      badgeCount: 1,
    });
  });

  it("invalidates collapsed snapshots when an existing child starts a new run or disconnects, and strips live activity/timers from disconnected shell-only children", () => {
    const childId = ThreadId.make("reused-remote-child");
    const connectedEnvs = new Set([macEnv, linuxEnv]);
    const idleParent = {
      runningSubagentCount: 0,
      remoteWorking: false,
      pendingBackgroundTasks: [],
    };
    const settledRun1Shell = makePresentedShell(linuxEnv, {
      id: childId,
      status: "idle",
      activeRunId: null,
      latestRunId: RunId.make("run-1"),
      latestRunRequestedAt: at("2026-06-20T00:01:00.000Z"),
      latestRunStartedAt: at("2026-06-20T00:01:01.000Z"),
      latestRunCompletedAt: at("2026-06-20T00:02:00.000Z"),
      delegatedFrom: { environmentId: macEnv, threadId: parentId, title: "Commander" },
    });
    const collapsedSettledSnapshot: AuthoritativeDelegatedSnapshot = {
      count: 1,
      activeCount: 0,
      signature: scopedThreadKey(scopeThreadRef(linuxEnv, childId)),
      rawConnectedSignature: buildConnectedDelegatedSignature([settledRun1Shell], connectedEnvs),
      parentSignalSignature: buildParentDelegatedSignalSignature(idleParent),
    };

    // (a) Existing child starts run-2 while parent is collapsed -> invalidates cached snapshot and activates.
    const activeRun2Shell = makePresentedShell(linuxEnv, {
      id: childId,
      status: "running",
      activityRunStatus: "running",
      activeRunId: RunId.make("run-2"),
      activityRunStartedAt: at("2026-06-20T00:05:00.000Z"),
      latestRunId: RunId.make("run-2"),
      latestRunRequestedAt: at("2026-06-20T00:05:00.000Z"),
      latestRunStartedAt: at("2026-06-20T00:05:00.000Z"),
      latestRunCompletedAt: null,
      delegatedFrom: { environmentId: macEnv, threadId: parentId, title: "Commander" },
    });
    expect(
      resolveParentDelegatedPresentation({
        thread: idleParent,
        connectedChildren: [activeRun2Shell],
        connectedEnvironmentIds: connectedEnvs,
        authoritativeSnapshot: collapsedSettledSnapshot,
      }),
    ).toEqual({
      canExpand: true,
      hasActive: true,
      badgeCount: 1,
    });

    // If collapsed while active and the child's environment disconnects, cached activeCount is invalidated.
    const collapsedActiveSnapshot: AuthoritativeDelegatedSnapshot = {
      count: 1,
      activeCount: 1,
      signature: scopedThreadKey(scopeThreadRef(linuxEnv, childId)),
      rawConnectedSignature: buildConnectedDelegatedSignature([activeRun2Shell], connectedEnvs),
      parentSignalSignature: buildParentDelegatedSignalSignature(idleParent),
    };
    const disconnectedActiveShell: EnvironmentThreadShell = {
      ...activeRun2Shell,
      connectionPhase: "offline",
    };
    expect(
      resolveParentDelegatedPresentation({
        thread: idleParent,
        connectedChildren: [disconnectedActiveShell],
        connectedEnvironmentIds: new Set([macEnv]),
        authoritativeSnapshot: collapsedActiveSnapshot,
      }),
    ).toEqual({
      canExpand: true,
      hasActive: false,
      badgeCount: 1,
    });

    // (b) Shell-only disconnected child loses live running status/badge and ticking startedAt timer,
    // while terminal outcomes on disconnected shells remain intact.
    const terminalOfflineId = ThreadId.make("terminal-offline-child");
    const terminalOfflineShell: EnvironmentThreadShell = {
      ...settledRun1Shell,
      id: terminalOfflineId,
      source: { ...settledRun1Shell.source, id: terminalOfflineId },
      connectionPhase: "offline",
    };
    const shellOnlyRows = deriveSidebarDelegatedChildren({
      parentRef,
      projection: null,
      connectedChildren: [disconnectedActiveShell, terminalOfflineShell],
      connectedEnvironmentIds: new Set([macEnv]),
      environmentLabelById: envLabels,
    });
    const shellOnlyById = new Map(shellOnlyRows.map((row) => [row.threadId, row]));
    expect(shellOnlyById.get(childId)).toMatchObject({
      status: "idle",
      statusTone: "stopped",
      active: false,
      startedAt: null,
      completedAt: null,
    });
    expect(shellOnlyById.get(terminalOfflineId)).toMatchObject({
      status: "completed",
      statusTone: "done",
      active: false,
      completedAt: "2026-06-20T00:02:00.000Z",
    });
  });

  it("keeps pending follow-up run B pending when older settled run A has a later timestamp from a fast remote clock", () => {
    const identifiedRemoteId = ThreadId.make("remote-skew-identified");
    const queuedNoRunIdRemoteId = ThreadId.make("remote-skew-queued");

    const makeFastSettledShell = (id: ThreadId) =>
      makePresentedShell(linuxEnv, {
        id,
        status: "idle",
        activeRunId: null,
        activityRunStatus: null,
        activityRunStartedAt: null,
        latestRunId: RunId.make("remote-run-A"),
        latestRunRequestedAt: at("2026-06-20T00:11:00.000Z"),
        latestRunStartedAt: at("2026-06-20T00:11:01.000Z"),
        latestRunCompletedAt: at("2026-06-20T00:12:00.000Z"),
        updatedAt: at("2026-06-20T00:12:00.000Z"),
        delegatedFrom: { environmentId: macEnv, threadId: parentId, title: "Commander" },
      });

    const rows = deriveSidebarDelegatedChildren({
      parentRef,
      projection: {
        runs: [activeRun],
        subagents: [
          subagent({
            id: "run-b-identified",
            driver: ProviderDriverKind.make("remote"),
            providerInstanceId: ProviderInstanceId.make("codex"),
            childThreadId: null,
            remoteChild: {
              environmentId: linuxEnv,
              threadId: identifiedRemoteId,
              label: "Linux-Dev (.15)",
              runId: RunId.make("remote-run-B"),
            },
            status: "pending",
            startedAt: null,
            updatedAt: at("2026-06-20T00:05:00.000Z"),
          }),
          subagent({
            id: "run-a-prior",
            driver: ProviderDriverKind.make("remote"),
            providerInstanceId: ProviderInstanceId.make("codex"),
            childThreadId: null,
            remoteChild: {
              environmentId: linuxEnv,
              threadId: queuedNoRunIdRemoteId,
              label: "Linux-Dev (.15)",
              runId: RunId.make("remote-run-A"),
            },
            remoteResultRunId: RunId.make("remote-run-A"),
            status: "completed",
            startedAt: at("2026-06-20T00:01:00.000Z"),
            completedAt: at("2026-06-20T00:02:00.000Z"),
            updatedAt: at("2026-06-20T00:02:00.000Z"),
          }),
          subagent({
            id: "run-b-queued-no-id-yet",
            driver: ProviderDriverKind.make("remote"),
            providerInstanceId: ProviderInstanceId.make("codex"),
            childThreadId: null,
            remoteChild: {
              environmentId: linuxEnv,
              threadId: queuedNoRunIdRemoteId,
              label: "Linux-Dev (.15)",
            },
            status: "pending",
            startedAt: null,
            updatedAt: at("2026-06-20T00:05:00.000Z"),
          }),
        ],
      },
      connectedChildren: [
        makeFastSettledShell(identifiedRemoteId),
        makeFastSettledShell(queuedNoRunIdRemoteId),
      ],
      connectedEnvironmentIds: new Set([macEnv, linuxEnv]),
      environmentLabelById: envLabels,
    });

    const byId = new Map(rows.map((row) => [row.threadId, row]));
    expect(byId.get(identifiedRemoteId)).toMatchObject({
      status: "pending",
      statusTone: "working",
      active: true,
      startedAt: null,
      completedAt: null,
    });
    expect(byId.get(queuedNoRunIdRemoteId)).toMatchObject({
      status: "pending",
      statusTone: "working",
      active: true,
      startedAt: null,
      completedAt: null,
    });
  });

  it("enforces explicit removal and archive evidence across live, cached, and synchronizing shell states", () => {
    const removedViaDeltaId = ThreadId.make("remote-removed-delta");
    const archivedInSnapshotId = ThreadId.make("remote-archived-list");
    const initialShell = makePresentedShell(linuxEnv, {
      id: removedViaDeltaId,
      delegatedFrom: { environmentId: macEnv, threadId: parentId, title: "Commander" },
    });
    const archivedShell = makePresentedShell(linuxEnv, {
      id: archivedInSnapshotId,
      archivedAt: at("2026-06-20T00:06:00.000Z"),
      delegatedFrom: { environmentId: macEnv, threadId: parentId, title: "Commander" },
    });
    const initialSnapshot: OrchestrationV2ShellSnapshot = {
      schemaVersion: 1,
      snapshotSequence: 20,
      eventLogId: "log-linux",
      projects: [],
      threads: [initialShell.source],
      archivedThreads: [archivedShell.source],
    };
    const { snapshot: afterRemoval } = applyShellStreamEventsWithStatus(initialSnapshot, [
      {
        kind: "thread.removed",
        sequence: 21,
        location: "active",
        threadId: removedViaDeltaId,
      },
    ]);
    const projection = {
      runs: [finishedRun],
      subagents: [
        subagent({
          id: "delta-removed-sub",
          driver: ProviderDriverKind.make("remote"),
          providerInstanceId: ProviderInstanceId.make("codex"),
          childThreadId: null,
          remoteChild: {
            environmentId: linuxEnv,
            threadId: removedViaDeltaId,
            label: "Linux-Dev (.15)",
          },
          status: "completed",
        }),
        subagent({
          id: "archived-list-sub",
          driver: ProviderDriverKind.make("remote"),
          providerInstanceId: ProviderInstanceId.make("codex"),
          childThreadId: null,
          remoteChild: {
            environmentId: linuxEnv,
            threadId: archivedInSnapshotId,
            label: "Linux-Dev (.15)",
          },
          status: "completed",
        }),
      ],
    };

    for (const status of ["live", "cached", "synchronizing"] as const) {
      const authority = deriveDelegatedEnvironmentShellAuthority([
        [
          linuxEnv,
          {
            status,
            removedAt: new Map([[removedViaDeltaId, 21]]),
            snapshot: Option.some(afterRemoval),
          },
        ],
      ]);
      const rows = deriveSidebarDelegatedChildren({
        parentRef,
        projection,
        connectedChildren: [],
        environmentShellAuthority: authority,
      });
      expect(rows).toHaveLength(0);
    }
  });

  it("treats routeHasProjectionSubagents as a pre-hydration hint and hides empty disclosure once an authoritative 0 snapshot exists", () => {
    const idleParent = {
      runningSubagentCount: 0,
      remoteWorking: false,
      pendingBackgroundTasks: [],
    };
    const connectedEnvs = new Set([macEnv, linuxEnv]);

    // Before an authoritative snapshot exists, route projection eligibility hints disclosure.
    expect(
      resolveParentDelegatedPresentation({
        thread: idleParent,
        connectedChildren: [],
        connectedEnvironmentIds: connectedEnvs,
        authoritativeSnapshot: null,
        routeHasProjectionSubagents: true,
      }),
    ).toEqual({
      canExpand: true,
      hasActive: false,
      badgeCount: 0,
    });

    // Once authoritative snapshot resolves to 0 rows, respect 0 and hide empty disclosure.
    expect(
      resolveParentDelegatedPresentation({
        thread: idleParent,
        connectedChildren: [],
        connectedEnvironmentIds: connectedEnvs,
        authoritativeSnapshot: {
          count: 0,
          activeCount: 0,
          signature: "",
          rawConnectedSignature: "",
          parentSignalSignature: buildParentDelegatedSignalSignature(idleParent),
        },
        routeHasProjectionSubagents: true,
      }),
    ).toEqual({
      canExpand: false,
      hasActive: false,
      badgeCount: 0,
    });
  });

  it("stabilizes delegated environment shell authority references across unrelated shell updates", () => {
    const selectAuthority = makeDelegatedEnvironmentShellAuthoritySelector();
    const threadA = makePresentedShell(linuxEnv, { id: ThreadId.make("child-a") }).source;
    const threadB = makePresentedShell(macEnv, { id: ThreadId.make("parent-b") }).source;
    const removedId = ThreadId.make("removed-x");

    const linuxSnapshot1: OrchestrationV2ShellSnapshot = {
      schemaVersion: 1,
      snapshotSequence: 1,
      eventLogId: "log-linux",
      projects: [],
      threads: [threadA],
      archivedThreads: [],
      olderSettled: {
        before: "2026-06-20T00:01:00.000Z",
        asOfSequence: 1,
        counts: [{ projectId: ProjectId.make("project-1"), count: 2 }],
      },
    };
    const macSnapshot1: OrchestrationV2ShellSnapshot = {
      schemaVersion: 1,
      snapshotSequence: 1,
      eventLogId: "log-mac",
      projects: [],
      threads: [threadB],
      archivedThreads: [],
    };

    const first = selectAuthority([
      [
        linuxEnv,
        {
          status: "live",
          removedAt: new Map([[removedId, 1]]),
          snapshot: Option.some(linuxSnapshot1),
        },
      ],
      [
        macEnv,
        {
          status: "live",
          removedAt: new Map(),
          snapshot: Option.some(macSnapshot1),
        },
      ],
    ]);

    // Streaming updates replace thread objects, arrays, and removedAt map without changing membership.
    const linuxSnapshot2: OrchestrationV2ShellSnapshot = {
      ...linuxSnapshot1,
      snapshotSequence: 2,
      threads: [{ ...threadA, itemCount: 99, title: "Updated title" }],
      archivedThreads: [],
    };
    const second = selectAuthority([
      [
        linuxEnv,
        {
          status: "live",
          removedAt: new Map([[removedId, 2]]),
          snapshot: Option.some(linuxSnapshot2),
        },
      ],
      [
        macEnv,
        {
          status: "live",
          removedAt: new Map(),
          snapshot: Option.some(macSnapshot1),
        },
      ],
    ]);

    expect(second).toBe(first);
    expect(second.liveEnvironments).toBe(first.liveEnvironments);
    expect(second.removedScopedKeys).toBe(first.removedScopedKeys);
    expect(second.liveEnvironments.get(linuxEnv)).toBe(first.liveEnvironments.get(linuxEnv));

    // Membership change on macEnv updates outer map while reusing linuxEnv's entry reference.
    const threadC = makePresentedShell(macEnv, { id: ThreadId.make("parent-c") }).source;
    const third = selectAuthority([
      [
        linuxEnv,
        {
          status: "live",
          removedAt: new Map([[removedId, 2]]),
          snapshot: Option.some(linuxSnapshot2),
        },
      ],
      [
        macEnv,
        {
          status: "live",
          removedAt: new Map(),
          snapshot: Option.some({ ...macSnapshot1, threads: [threadB, threadC] }),
        },
      ],
    ]);

    expect(third).not.toBe(first);
    expect(third.liveEnvironments.get(linuxEnv)).toBe(first.liveEnvironments.get(linuxEnv));
    expect(third.removedScopedKeys).toBe(first.removedScopedKeys);
  });

  it("clears stale activity on parent disconnect across collapsed snapshots, raw fallback, and merged rows, and restores activity on reconnect", () => {
    const bothOnline = new Set([macEnv, linuxEnv]);
    const onlyRemoteOnline = new Set([linuxEnv]);

    const activeParent = makePresentedShell(macEnv, {
      id: parentId,
      status: "running",
      activeRunId: RunId.make("parent-run-1"),
      latestRunId: RunId.make("parent-run-1"),
      runningSubagentCount: 1,
    });
    const onlineProjectionSnapshot: AuthoritativeDelegatedSnapshot = {
      count: 1,
      activeCount: 1,
      signature: "subagent:native-1",
      childKeys: ["subagent:native-1"],
      rawConnectedSignature: "",
      parentSignalSignature: buildParentDelegatedSignalSignature(activeParent, bothOnline),
    };

    // (a) Parent disconnects while collapsed: invalidates active projection-only snapshot and gates raw parent fallback counts.
    expect(
      resolveParentDelegatedPresentation({
        thread: { ...activeParent, remoteWorking: true },
        connectedChildren: [],
        connectedEnvironmentIds: onlyRemoteOnline,
        authoritativeSnapshot: onlineProjectionSnapshot,
      }),
    ).toEqual({
      canExpand: true,
      hasActive: false,
      badgeCount: 1,
    });
    expect(
      resolveParentDelegatedPresentation({
        thread: { ...activeParent, connectionPhase: "offline", remoteWorking: true },
        connectedChildren: [],
        connectedEnvironmentIds: bothOnline,
        authoritativeSnapshot: null,
      }),
    ).toEqual({
      canExpand: false,
      hasActive: false,
      badgeCount: 0,
    });

    // (b) Disconnected parent's running projection merged with a connected remote shell reporting an
    // earlier completed run suppresses stale projected activity and ticking timer.
    const remoteChildId = ThreadId.make("remote-merged-child");
    const remoteCompletedEarlierRunShell = makePresentedShell(linuxEnv, {
      id: remoteChildId,
      status: "idle",
      activeRunId: null,
      latestRunId: RunId.make("remote-run-1"),
      latestRunRequestedAt: at("2026-06-20T00:01:00.000Z"),
      latestRunStartedAt: at("2026-06-20T00:01:01.000Z"),
      latestRunCompletedAt: at("2026-06-20T00:02:00.000Z"),
      delegatedFrom: { environmentId: macEnv, threadId: parentId, title: "Commander" },
    });
    const runningFollowUpProjection = {
      runs: [activeRun],
      subagents: [
        subagent({
          id: "remote-run-2-rec",
          driver: ProviderDriverKind.make("remote"),
          providerInstanceId: ProviderInstanceId.make("codex"),
          childThreadId: null,
          remoteChild: {
            environmentId: linuxEnv,
            threadId: remoteChildId,
            label: "Linux-Dev (.15)",
            runId: RunId.make("remote-run-2"),
          },
          status: "running",
          startedAt: at("2026-06-20T00:05:00.000Z"),
          updatedAt: at("2026-06-20T00:05:05.000Z"),
        }),
      ],
    };

    const disconnectedMergedRows = deriveSidebarDelegatedChildren({
      parentRef,
      projection: runningFollowUpProjection,
      connectedChildren: [remoteCompletedEarlierRunShell],
      connectedEnvironmentIds: onlyRemoteOnline,
      environmentLabelById: envLabels,
    });
    expect(disconnectedMergedRows[0]).toMatchObject({
      threadId: remoteChildId,
      status: "idle",
      statusTone: "stopped",
      active: false,
      startedAt: null,
      completedAt: null,
    });

    // If the fresh connected remote shell independently runs live work while parent is offline, live activity still shows.
    const liveRemoteRunningShell = makePresentedShell(linuxEnv, {
      id: remoteChildId,
      status: "running",
      activityRunStatus: "running",
      activeRunId: RunId.make("remote-run-2"),
      activityRunStartedAt: at("2026-06-20T00:05:02.000Z"),
      latestRunId: RunId.make("remote-run-2"),
      latestRunRequestedAt: at("2026-06-20T00:05:00.000Z"),
      latestRunStartedAt: at("2026-06-20T00:05:02.000Z"),
      latestRunCompletedAt: null,
      delegatedFrom: { environmentId: macEnv, threadId: parentId, title: "Commander" },
    });
    const independentlyLiveRows = deriveSidebarDelegatedChildren({
      parentRef,
      projection: runningFollowUpProjection,
      connectedChildren: [liveRemoteRunningShell],
      connectedEnvironmentIds: onlyRemoteOnline,
      environmentLabelById: envLabels,
    });
    expect(independentlyLiveRows[0]).toMatchObject({
      threadId: remoteChildId,
      status: "running",
      statusTone: "working",
      active: true,
      startedAt: "2026-06-20T00:05:02.000Z",
    });

    // (c) Reconnection invalidates an offline-suppressed snapshot and restores genuine live activity.
    const offlineSuppressedSnapshot: AuthoritativeDelegatedSnapshot = {
      count: 1,
      activeCount: 0,
      signature: scopedThreadKey(scopeThreadRef(linuxEnv, remoteChildId)),
      childKeys: [scopedThreadKey(scopeThreadRef(linuxEnv, remoteChildId))],
      rawConnectedSignature: buildConnectedDelegatedSignature(
        [remoteCompletedEarlierRunShell],
        onlyRemoteOnline,
      ),
      parentSignalSignature: buildParentDelegatedSignalSignature(activeParent, onlyRemoteOnline),
    };
    const ratchetedOnReconnect = ratchetKnownDelegatedSnapshots({
      current: new Map([[parentKey, offlineSuppressedSnapshot]]),
      threadByKey: new Map([[parentKey, { ...activeParent, runningSubagentCount: 0 }]]),
      connectedByParent: new Map([[parentKey, [remoteCompletedEarlierRunShell]]]),
      connectedEnvironmentIds: bothOnline,
    });
    expect(ratchetedOnReconnect.get(parentKey)?.parentSignalSignature?.startsWith("0|")).toBe(true);
    expect(
      resolveParentDelegatedPresentation({
        thread: activeParent,
        connectedChildren: [remoteCompletedEarlierRunShell],
        connectedEnvironmentIds: bothOnline,
        authoritativeSnapshot: offlineSuppressedSnapshot,
      }),
    ).toEqual({
      canExpand: true,
      hasActive: true,
      badgeCount: 1,
    });
  });

  it("treats cached and synchronizing detail projections as provisional while connected so newly running delegations are not prematurely suppressed", () => {
    const connectedEnvs = new Set([macEnv]);
    const runningParent = makePresentedShell(macEnv, {
      id: parentId,
      status: "running",
      activeRunId: RunId.make("parent-run-2"),
      latestRunId: RunId.make("parent-run-2"),
      runningSubagentCount: 1,
    });

    let knownByKey: ReadonlyMap<string, AuthoritativeDelegatedSnapshot> = new Map();

    // Cached 0-agent projection and synchronizing 1-settled-agent projection are provisional while connected.
    for (const detailStatus of ["empty", "cached", "synchronizing"] as const) {
      const zeroAuth = resolveDelegatedTreeSnapshotAuthority({
        detailStatus,
        parentFresh: true,
        count: 0,
      });
      expect(zeroAuth).toEqual({ authoritative: false, loading: true });

      const provisionalRowsAuth = resolveDelegatedTreeSnapshotAuthority({
        detailStatus,
        parentFresh: true,
        count: 1,
      });
      expect(provisionalRowsAuth).toEqual({ authoritative: false, loading: false });

      knownByKey = updateKnownDelegatedSnapshot(knownByKey, parentKey, {
        count: 0,
        activeCount: 0,
        signature: "",
        childKeys: [],
        rawConnectedSignature: "",
        parentSignalSignature: buildParentDelegatedSignalSignature(runningParent, connectedEnvs),
        ...zeroAuth,
      });
      expect(knownByKey.has(parentKey)).toBe(false);
    }

    // Tree stays active and expanded while waiting for live detail hydration.
    expect(
      resolveParentDelegatedPresentation({
        thread: runningParent,
        connectedChildren: [],
        connectedEnvironmentIds: connectedEnvs,
        authoritativeSnapshot: knownByKey.get(parentKey),
      }),
    ).toEqual({
      canExpand: true,
      hasActive: true,
      badgeCount: 1,
    });

    // Once detailStatus reaches "live" with the newly running delegation, it commits authoritatively.
    const liveAuth = resolveDelegatedTreeSnapshotAuthority({
      detailStatus: "live",
      parentFresh: true,
      count: 1,
    });
    expect(liveAuth).toEqual({ authoritative: true, loading: false });
    knownByKey = updateKnownDelegatedSnapshot(knownByKey, parentKey, {
      count: 1,
      activeCount: 1,
      signature: "subagent:new-live",
      childKeys: ["subagent:new-live"],
      rawConnectedSignature: "",
      parentSignalSignature: buildParentDelegatedSignalSignature(runningParent, connectedEnvs),
      ...liveAuth,
    });
    expect(
      resolveParentDelegatedPresentation({
        thread: runningParent,
        connectedChildren: [],
        connectedEnvironmentIds: connectedEnvs,
        authoritativeSnapshot: knownByKey.get(parentKey),
      }),
    ).toEqual({
      canExpand: true,
      hasActive: true,
      badgeCount: 1,
    });

    // Offline parent treats cached detail as settled without infinite loading.
    expect(
      resolveDelegatedTreeSnapshotAuthority({
        detailStatus: "cached",
        parentFresh: false,
        count: 0,
      }),
    ).toEqual({ authoritative: true, loading: false });
  });

  it("reconciles remembered child keys on collapsed parents when children are archived or hidden while preserving inconclusive siblings", () => {
    const connectedEnvs = new Set([macEnv, linuxEnv]);
    const idleParent = makePresentedShell(macEnv, {
      id: parentId,
      status: "idle",
      runningSubagentCount: 0,
    });
    const soleChildId = ThreadId.make("sole-archived-child");
    const soleChildKey = scopedThreadKey(scopeThreadRef(linuxEnv, soleChildId));
    const soleChildShell = makePresentedShell(linuxEnv, {
      id: soleChildId,
      status: "idle",
      delegatedFrom: { environmentId: macEnv, threadId: parentId, title: "Commander" },
    });

    const soleRememberedSnapshot: AuthoritativeDelegatedSnapshot = {
      count: 1,
      activeCount: 0,
      signature: soleChildKey,
      childKeys: [soleChildKey],
      rawConnectedSignature: buildConnectedDelegatedSignature([soleChildShell], connectedEnvs),
      parentSignalSignature: buildParentDelegatedSignalSignature(idleParent, connectedEnvs),
    };

    // Archiving the sole remembered child drops connectedChildren to [] and records exclusion -> 0 badge, hidden disclosure.
    expect(
      resolveParentDelegatedPresentation({
        thread: idleParent,
        connectedChildren: [],
        connectedEnvironmentIds: connectedEnvs,
        excludedScopedKeys: new Set([soleChildKey]),
        authoritativeSnapshot: soleRememberedSnapshot,
      }),
    ).toEqual({
      canExpand: false,
      hasActive: false,
      badgeCount: 0,
    });

    // Hidden threadKey (null-byte format) or shell authority removal on a Case-A child also reconciles to 0.
    const caseASnapshot: AuthoritativeDelegatedSnapshot = {
      count: 1,
      activeCount: 0,
      signature: soleChildKey,
      childKeys: [soleChildKey],
      rawConnectedSignature: "",
      parentSignalSignature: buildParentDelegatedSignalSignature(idleParent, connectedEnvs),
    };
    expect(
      resolveParentDelegatedPresentation({
        thread: idleParent,
        connectedChildren: [],
        connectedEnvironmentIds: connectedEnvs,
        excludedScopedKeys: new Set([
          threadKey({ environmentId: linuxEnv, threadId: soleChildId }),
        ]),
        authoritativeSnapshot: caseASnapshot,
      }),
    ).toEqual({
      canExpand: false,
      hasActive: false,
      badgeCount: 0,
    });

    // When one remembered child is archived via shell authority and a sibling on an offline host is merely
    // absent (inconclusive), only the archived child is subtracted and the inconclusive sibling stays counted.
    const offlineEnv = EnvironmentId.make("env-offline-peer");
    const inconclusiveKey = scopedThreadKey(
      scopeThreadRef(offlineEnv, ThreadId.make("inconclusive-sibling")),
    );
    const twoChildrenSnapshot: AuthoritativeDelegatedSnapshot = {
      count: 2,
      activeCount: 0,
      signature: `${soleChildKey}|${inconclusiveKey}`,
      childKeys: [soleChildKey, inconclusiveKey],
      rawConnectedSignature: buildConnectedDelegatedSignature([soleChildShell], connectedEnvs),
      parentSignalSignature: buildParentDelegatedSignalSignature(idleParent, connectedEnvs),
    };
    expect(
      resolveParentDelegatedPresentation({
        thread: idleParent,
        connectedChildren: [],
        connectedEnvironmentIds: connectedEnvs,
        environmentShellAuthority: { removedScopedKeys: new Set([soleChildKey]) },
        authoritativeSnapshot: twoChildrenSnapshot,
      }),
    ).toEqual({
      canExpand: true,
      hasActive: false,
      badgeCount: 1,
    });
  });

  it("keeps warm-resumed retained 'live' projections provisional until stream synchronization and active parent run catch-up complete", () => {
    const connectedEnvs = new Set([macEnv]);
    const newRunId = RunId.make("parent-run-2");
    const oldRun = run("parent-run-1", "completed");
    const newRun = run("parent-run-2", "running");
    const runningParent = makePresentedShell(macEnv, {
      id: parentId,
      status: "running",
      activeRunId: newRunId,
      latestRunId: newRunId,
      runningSubagentCount: 1,
    });

    let knownByKey: ReadonlyMap<string, AuthoritativeDelegatedSnapshot> = new Map();

    // 1. Warm resume holds retained detailStatus === "live" while detailSynchronized === false.
    const warmUnsyncedEmpty = resolveDelegatedTreeSnapshotAuthority({
      detailStatus: "live",
      detailSynchronized: false,
      parentFresh: true,
      count: 0,
      activeCount: 0,
      parentThread: runningParent,
      projection: { runs: [oldRun] },
    });
    expect(warmUnsyncedEmpty).toEqual({ authoritative: false, loading: true });

    const warmUnsyncedWithOldRow = resolveDelegatedTreeSnapshotAuthority({
      detailStatus: "live",
      detailSynchronized: false,
      parentFresh: true,
      count: 1,
      activeCount: 0,
      parentThread: runningParent,
      projection: { runs: [oldRun] },
    });
    expect(warmUnsyncedWithOldRow).toEqual({ authoritative: false, loading: false });

    knownByKey = updateKnownDelegatedSnapshot(knownByKey, parentKey, {
      count: 0,
      activeCount: 0,
      signature: "",
      childKeys: [],
      rawConnectedSignature: "",
      parentSignalSignature: buildParentDelegatedSignalSignature(runningParent, connectedEnvs),
      ...warmUnsyncedEmpty,
    });
    expect(knownByKey.has(parentKey)).toBe(false);
    expect(
      resolveParentDelegatedPresentation({
        thread: runningParent,
        connectedChildren: [],
        connectedEnvironmentIds: connectedEnvs,
        authoritativeSnapshot: knownByKey.get(parentKey),
      }),
    ).toEqual({
      canExpand: true,
      hasActive: true,
      badgeCount: 1,
    });

    // 2. Even if detailSynchronized is true, a projection missing the parent's activeRunId stays provisional.
    const laggingBehindNewRun = resolveDelegatedTreeSnapshotAuthority({
      detailStatus: "live",
      detailSynchronized: true,
      parentFresh: true,
      count: 0,
      activeCount: 0,
      parentThread: runningParent,
      projection: { runs: [oldRun] },
    });
    expect(laggingBehindNewRun).toEqual({ authoritative: false, loading: true });

    // 3. Once synchronized and caught up to parent-run-2, the snapshot commits authoritatively.
    const caughtUp = resolveDelegatedTreeSnapshotAuthority({
      detailStatus: "live",
      detailSynchronized: true,
      parentFresh: true,
      count: 1,
      activeCount: 1,
      parentThread: runningParent,
      projection: { runs: [oldRun, newRun] },
    });
    expect(caughtUp).toEqual({ authoritative: true, loading: false });
  });

  it("permanently prunes archived keys across removedAt clearing while keeping temporary hidden keys reversible and reusing pre-normalized sets", () => {
    const connectedEnvs = new Set([macEnv, linuxEnv]);
    const idleParent = makePresentedShell(macEnv, {
      id: parentId,
      status: "idle",
      runningSubagentCount: 0,
    });
    const archivedChildId = ThreadId.make("delta-removed-child");
    const archivedChildKey = scopedThreadKey(scopeThreadRef(linuxEnv, archivedChildId));
    const archivedChildShell = makePresentedShell(linuxEnv, {
      id: archivedChildId,
      status: "idle",
      delegatedFrom: { environmentId: macEnv, threadId: parentId, title: "Commander" },
    });

    let knownByKey: ReadonlyMap<string, AuthoritativeDelegatedSnapshot> = new Map([
      [
        parentKey,
        {
          count: 1,
          activeCount: 0,
          signature: archivedChildKey,
          childKeys: [archivedChildKey],
          rawConnectedSignature: buildConnectedDelegatedSignature(
            [archivedChildShell],
            connectedEnvs,
          ),
          parentSignalSignature: buildParentDelegatedSignalSignature(idleParent, connectedEnvs),
        },
      ],
    ]);

    // Step 1: Child is archived via thread.removed (`removedAt` populated) -> permanently pruned from knownByKey.
    const duringRemovalSet = mergeExcludedDelegatedScopedKeys(new Set([archivedChildKey]));
    knownByKey = ratchetKnownDelegatedSnapshots({
      current: knownByKey,
      threadByKey: new Map([[parentKey, idleParent]]),
      connectedByParent: new Map(),
      connectedEnvironmentIds: connectedEnvs,
      permanentlyRemovedScopedKeys: duringRemovalSet,
    });
    expect(knownByKey.get(parentKey)).toMatchObject({
      count: 0,
      activeCount: 0,
      signature: "",
      childKeys: [],
    });

    // Step 2: Authoritative shell refresh clears `removedAt` -> badge stays 0 (does not resurrect to 1).
    const afterRefreshEmptySet = mergeExcludedDelegatedScopedKeys(new Set<string>());
    knownByKey = ratchetKnownDelegatedSnapshots({
      current: knownByKey,
      threadByKey: new Map([[parentKey, idleParent]]),
      connectedByParent: new Map(),
      connectedEnvironmentIds: connectedEnvs,
      permanentlyRemovedScopedKeys: afterRefreshEmptySet,
    });
    expect(
      resolveParentDelegatedPresentation({
        thread: idleParent,
        connectedChildren: [],
        connectedEnvironmentIds: connectedEnvs,
        excludedScopedKeys: afterRefreshEmptySet,
        authoritativeSnapshot: knownByKey.get(parentKey),
      }),
    ).toEqual({
      canExpand: false,
      hasActive: false,
      badgeCount: 0,
    });

    // Step 3: Positive evidence later (unarchived live child shell reappears) restores badge 1.
    expect(
      resolveParentDelegatedPresentation({
        thread: idleParent,
        connectedChildren: [archivedChildShell],
        connectedEnvironmentIds: connectedEnvs,
        excludedScopedKeys: afterRefreshEmptySet,
        authoritativeSnapshot: knownByKey.get(parentKey),
      }),
    ).toEqual({
      canExpand: true,
      hasActive: false,
      badgeCount: 1,
    });

    // Step 4: Temporary hiddenThreadKeys mask disclosure without permanently pruning knownByKey.
    const hiddenChildId = ThreadId.make("tag-hidden-child");
    const hiddenChildKey = scopedThreadKey(scopeThreadRef(linuxEnv, hiddenChildId));
    let hiddenKnownByKey: ReadonlyMap<string, AuthoritativeDelegatedSnapshot> = new Map([
      [
        parentKey,
        {
          count: 1,
          activeCount: 0,
          signature: hiddenChildKey,
          childKeys: [hiddenChildKey],
          rawConnectedSignature: "",
          parentSignalSignature: buildParentDelegatedSignalSignature(idleParent, connectedEnvs),
        },
      ],
    ]);
    const temporaryHiddenExclusions = mergeExcludedDelegatedScopedKeys(
      afterRefreshEmptySet,
      new Set([threadKey({ environmentId: linuxEnv, threadId: hiddenChildId })]),
    );
    // Repeated normalization/merging reuses the exact pre-normalized Set reference without rebuilding.
    expect(mergeExcludedDelegatedScopedKeys(temporaryHiddenExclusions)).toBe(
      temporaryHiddenExclusions,
    );
    expect(normalizeExcludedDelegatedKeys(temporaryHiddenExclusions)).toBe(
      temporaryHiddenExclusions,
    );

    hiddenKnownByKey = ratchetKnownDelegatedSnapshots({
      current: hiddenKnownByKey,
      threadByKey: new Map([[parentKey, idleParent]]),
      connectedByParent: new Map(),
      connectedEnvironmentIds: connectedEnvs,
      permanentlyRemovedScopedKeys: afterRefreshEmptySet,
    });
    expect(
      resolveParentDelegatedPresentation({
        thread: idleParent,
        connectedChildren: [],
        connectedEnvironmentIds: connectedEnvs,
        excludedScopedKeys: temporaryHiddenExclusions,
        authoritativeSnapshot: hiddenKnownByKey.get(parentKey),
      }),
    ).toEqual({
      canExpand: false,
      hasActive: false,
      badgeCount: 0,
    });
    // Clearing temporary hidden keys immediately restores disclosure count 1.
    expect(
      resolveParentDelegatedPresentation({
        thread: idleParent,
        connectedChildren: [],
        connectedEnvironmentIds: connectedEnvs,
        excludedScopedKeys: afterRefreshEmptySet,
        authoritativeSnapshot: hiddenKnownByKey.get(parentKey),
      }),
    ).toEqual({
      canExpand: true,
      hasActive: false,
      badgeCount: 1,
    });
  });

  it("folds older completed delegated rows beyond 3 while keeping active and open route rows", () => {
    const envId = EnvironmentId.make("env-local");
    const makeRow = (
      id: string,
      opts: {
        active?: boolean;
        status?: SidebarDelegatedChildRow["status"];
        statusTone?: SidebarDelegatedChildRow["statusTone"];
        sortTimeMs: number;
        completedAt?: string | null;
      },
    ): SidebarDelegatedChildRow => {
      const threadId = ThreadId.make(id);
      const active = opts.active ?? false;
      return {
        key: scopedThreadKey(scopeThreadRef(envId, threadId)),
        environmentId: envId,
        threadId,
        isRemote: false,
        environmentLabel: "Local",
        title: id,
        providerInstanceId: null,
        modelSlug: null,
        status: opts.status ?? (active ? "running" : "completed"),
        statusTone: opts.statusTone ?? (active ? "working" : "done"),
        active,
        startedAt: null,
        completedAt: opts.completedAt ?? null,
        updatedAt: opts.completedAt ?? null,
        sortTimeMs: opts.sortTimeMs,
        remoteChild: null,
        subagentId: null,
      };
    };

    const rows = [
      makeRow("c1", { sortTimeMs: 1, completedAt: "2026-06-01T00:01:00.000Z" }),
      makeRow("a1", { active: true, sortTimeMs: 2 }),
      makeRow("c2", { sortTimeMs: 3, completedAt: "2026-06-01T00:02:00.000Z" }),
      makeRow("c3", { sortTimeMs: 4, completedAt: "2026-06-01T00:03:00.000Z" }),
      makeRow("w1", { active: true, statusTone: "waiting", sortTimeMs: 5 }),
      makeRow("c4", { sortTimeMs: 6, completedAt: "2026-06-01T00:04:00.000Z" }),
      makeRow("c5", { sortTimeMs: 7, completedAt: "2026-06-01T00:05:00.000Z" }),
    ];

    const folded = foldSidebarDelegatedChildren({ rows, showAllCompleted: false });
    expect(folded.visibleRows.map((row) => row.title)).toEqual(["a1", "c3", "w1", "c4", "c5"]);
    expect(folded.hiddenCompletedCount).toBe(2);
    expect(folded.canShowFewer).toBe(false);

    const expanded = foldSidebarDelegatedChildren({ rows, showAllCompleted: true });
    expect(expanded.visibleRows.map((row) => row.title)).toEqual([
      "c1",
      "a1",
      "c2",
      "c3",
      "w1",
      "c4",
      "c5",
    ]);
    expect(expanded.hiddenCompletedCount).toBe(0);
    expect(expanded.canShowFewer).toBe(true);

    // An older completed child that is currently open in the route stays visible.
    const withActiveOlder = foldSidebarDelegatedChildren({
      rows,
      showAllCompleted: false,
      activeThreadKey: rows[0]!.key,
    });
    expect(withActiveOlder.visibleRows.map((row) => row.title)).toEqual([
      "c1",
      "a1",
      "c3",
      "w1",
      "c4",
      "c5",
    ]);
    expect(withActiveOlder.hiddenCompletedCount).toBe(1);
    expect(withActiveOlder.canShowFewer).toBe(false);

    // At most 3 completed rows never fold.
    const threeCompleted = rows.filter((row) => row.title !== "c1" && row.title !== "c2");
    const unfolded = foldSidebarDelegatedChildren({
      rows: threeCompleted,
      showAllCompleted: false,
    });
    expect(unfolded.visibleRows).toBe(threeCompleted);
    expect(unfolded.hiddenCompletedCount).toBe(0);
    expect(unfolded.canShowFewer).toBe(false);

    // Non-terminal disconnected `idle` children are never folded even when 3+ completed rows exist.
    const idleAndThreeCompleted = [
      makeRow("idle-old", {
        active: false,
        status: "idle",
        statusTone: "stopped",
        sortTimeMs: 0,
      }),
      makeRow("done-1", { sortTimeMs: 1, completedAt: "2026-06-01T00:01:00.000Z" }),
      makeRow("done-2", { sortTimeMs: 2, completedAt: "2026-06-01T00:02:00.000Z" }),
      makeRow("done-3", { sortTimeMs: 3, completedAt: "2026-06-01T00:03:00.000Z" }),
    ];
    const withIdle = foldSidebarDelegatedChildren({
      rows: idleAndThreeCompleted,
      showAllCompleted: false,
    });
    expect(withIdle.visibleRows.map((row) => row.title)).toEqual([
      "idle-old",
      "done-1",
      "done-2",
      "done-3",
    ]);
    expect(withIdle.hiddenCompletedCount).toBe(0);
    expect(withIdle.canShowFewer).toBe(false);

    const idleAndFourCompleted = [
      ...idleAndThreeCompleted,
      makeRow("done-4", { sortTimeMs: 4, completedAt: "2026-06-01T00:04:00.000Z" }),
    ];
    const withIdleFolded = foldSidebarDelegatedChildren({
      rows: idleAndFourCompleted,
      showAllCompleted: false,
    });
    expect(withIdleFolded.visibleRows.map((row) => row.title)).toEqual([
      "idle-old",
      "done-2",
      "done-3",
      "done-4",
    ]);
    expect(withIdleFolded.hiddenCompletedCount).toBe(1);
    expect(withIdleFolded.canShowFewer).toBe(false);
  });

  it("caps and serializes sidebar delegated toggle overrides in recency order and updates rendered layout token on fold changes", () => {
    let map: ReadonlyMap<string, boolean> = new Map();
    map = updateSidebarDelegatedToggleMap(map, "k1", false, 3);
    map = updateSidebarDelegatedToggleMap(map, "k2", true, 3);
    map = updateSidebarDelegatedToggleMap(map, "k3", false, 3);
    // Refreshing k1 moves it to the most-recent tail so k2 is evicted next.
    map = updateSidebarDelegatedToggleMap(map, "k1", true, 3);
    map = updateSidebarDelegatedToggleMap(map, "k4", false, 3);
    expect(serializeSidebarDelegatedToggleEntries(map, 3)).toEqual([
      ["k3", false],
      ["k1", true],
      ["k4", false],
    ]);

    const parsed = parseSidebarDelegatedToggleEntries(
      [
        ["k1", false],
        ["bad", "nope"],
        ["", true],
        ["k2", true],
        ["k3", false],
      ],
      2,
    );
    expect([...parsed.entries()]).toEqual([
      ["k2", true],
      ["k3", false],
    ]);

    const foldedLayout = updateRenderedDelegatedLayout(new Map(), "parent", {
      count: 5,
      signature: "c1|c2|c3|c4|c5",
      renderedSignature: "c3|c4|c5:2:0",
      loading: false,
    });
    const expandedLayout = updateRenderedDelegatedLayout(foldedLayout, "parent", {
      count: 5,
      signature: "c1|c2|c3|c4|c5",
      renderedSignature: "c1|c2|c3|c4|c5:0:1",
      loading: false,
    });
    expect(expandedLayout).not.toBe(foldedLayout);
    expect(expandedLayout.get("parent")).not.toBe(foldedLayout.get("parent"));
  });
});
