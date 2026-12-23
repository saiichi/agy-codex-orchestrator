import path from "node:path";
import type { BridgeConfig } from "../config.js";
import type { CodexClient } from "../codex/app-server-client.js";
import type {
  ApprovalDecision,
  CodexThreadItem,
  CommandApprovalParams,
  FileChangeApprovalParams,
  JsonRpcId,
} from "../codex/protocol.js";
import type { SessionRegistry } from "../storage/registry.js";
import {
  classifyCommandApproval,
  classifyFileChangeApproval,
  type ApprovalRiskLevel,
} from "./approval-router.js";

export type LiveThreadStatus =
  | "idle"
  | "running"
  | "waiting_approval"
  | "completed"
  | "failed"
  | "interrupted";

export interface MonitoredEvent {
  seq: number;
  ts: string;
  type: string;
  summary: string;
}

export interface PendingApproval {
  requestId: string;
  rpcId: JsonRpcId;
  kind: "command" | "file_change" | "other";
  riskLevel: ApprovalRiskLevel;
  riskReason: string;
  command?: string;
  cwd?: string;
  grantRoot?: string;
  reason?: string;
  createdAt: string;
}

export interface WatchdogAlert {
  code: "scope_drift" | "thrashing" | "stall" | "over_defense_signal";
  severity: "warning" | "high";
  message: string;
}

export interface ThreadStatusSnapshot {
  threadId: string;
  status: LiveThreadStatus;
  activeTurnId?: string;
  nextSeq: number;
  events: MonitoredEvent[];
  pendingApprovals: Array<Omit<PendingApproval, "rpcId">>;
  watchdogAlerts: WatchdogAlert[];
  modifiedFiles: string[];
  diffSummary?: string;
  lastMessage?: string;
  errorMessage?: string;
  tokenUsage?: unknown;
}

interface LiveThreadState {
  threadId: string;
  workspacePath: string;
  scopeIn: string[];
  scopeOut: string[];
  status: LiveThreadStatus;
  activeTurnId?: string;
  nextSeq: number;
  events: MonitoredEvent[];
  pendingApprovals: Map<string, PendingApproval>;
  modifiedFiles: Set<string>;
  diffText?: string;
  lastMessage?: string;
  errorMessage?: string;
  tokenUsage?: unknown;
  lastEventAtMs: number;
  consecutiveFailures: { signature: string; count: number };
  overDefenseTryCatchAdditions: number;
  waiters: Set<() => void>;
  completionWaiters: Set<() => void>;
}

const MAX_BUFFERED_EVENTS = 250;

function matchesScopePattern(filePath: string, patterns: string[], workspacePath: string): boolean {
  const rel = path.isAbsolute(filePath)
    ? path.relative(workspacePath, filePath)
    : filePath.replace(/^\.\//, "");
  return patterns.some((raw) => {
    const clean = raw.replace(/^\.\//, "").replace(/\/\*+$/, "").replace(/\/$/, "");
    return rel === clean || rel.startsWith(`${clean}/`);
  });
}

export class ThreadMonitor {
  private readonly states = new Map<string, LiveThreadState>();
  private readonly client: CodexClient;
  private readonly registry: SessionRegistry;
  private readonly config: BridgeConfig;
  private readonly unsubNotif: () => void;
  private readonly unsubReq: () => void;

  constructor(client: CodexClient, registry: SessionRegistry, config: BridgeConfig) {
    this.client = client;
    this.registry = registry;
    this.config = config;

    this.unsubNotif = client.onNotification((method, params) => {
      this.handleNotification(method, params as Record<string, unknown> | undefined);
    });
    this.unsubReq = client.onServerRequest((id, method, params) => {
      this.handleServerRequest(id, method, params as Record<string, unknown> | undefined);
    });
  }

  dispose(): void {
    this.unsubNotif();
    this.unsubReq();
  }

  registerActiveTurn(params: {
    threadId: string;
    turnId: string;
    workspacePath: string;
    scopeIn?: string[];
    scopeOut?: string[];
  }): void {
    let state = this.states.get(params.threadId);
    if (!state) {
      state = {
        threadId: params.threadId,
        workspacePath: params.workspacePath,
        scopeIn: params.scopeIn ?? [],
        scopeOut: params.scopeOut ?? [],
        status: "running",
        activeTurnId: params.turnId,
        nextSeq: 1,
        events: [],
        pendingApprovals: new Map(),
        modifiedFiles: new Set(),
        lastEventAtMs: Date.now(),
        consecutiveFailures: { signature: "", count: 0 },
        overDefenseTryCatchAdditions: 0,
        waiters: new Set(),
        completionWaiters: new Set(),
      };
      this.states.set(params.threadId, state);
    } else {
      state.workspacePath = params.workspacePath;
      if (params.scopeIn) state.scopeIn = params.scopeIn;
      if (params.scopeOut) state.scopeOut = params.scopeOut;
      state.status = "running";
      state.activeTurnId = params.turnId;
      state.errorMessage = undefined;
      state.lastEventAtMs = Date.now();
      state.consecutiveFailures = { signature: "", count: 0 };
    }

    this.client.markTurnActive(1);
    this.pushEvent(state, "turn/started", `Turn ${params.turnId} started`);
  }

  private pushEvent(state: LiveThreadState, type: string, summary: string): void {
    state.lastEventAtMs = Date.now();
    state.events.push({
      seq: state.nextSeq++,
      ts: new Date().toISOString(),
      type,
      summary: summary.slice(0, 500),
    });
    if (state.events.length > MAX_BUFFERED_EVENTS) {
      state.events.splice(0, state.events.length - MAX_BUFFERED_EVENTS);
    }
    this.notifyWaiters(state);
  }

  private notifyWaiters(state: LiveThreadState): void {
    for (const wake of state.waiters) wake();
    state.waiters.clear();
  }

  private notifyCompletion(state: LiveThreadState): void {
    this.notifyWaiters(state);
    for (const wake of state.completionWaiters) wake();
    state.completionWaiters.clear();
  }

  private handleNotification(method: string, params?: Record<string, unknown>): void {
    const threadId = typeof params?.threadId === "string" ? params.threadId : undefined;
    if (!threadId) return;
    const state = this.states.get(threadId);
    if (!state) return;

    if (method === "turn/diff/updated") {
      const diff = typeof params?.diff === "string" ? params.diff : "";
      if (diff) {
        state.diffText = diff;
        const addedTryCount = (diff.match(/^\+\s*try\s*\{/gm) ?? []).length;
        state.overDefenseTryCatchAdditions = Math.max(
          state.overDefenseTryCatchAdditions,
          addedTryCount,
        );
        this.pushEvent(state, "turn/diff/updated", `Diff updated (${diff.split("\n").length} lines)`);
      }
      return;
    }

    if (method === "thread/tokenUsage/updated") {
      state.tokenUsage = params?.tokenUsage ?? params;
      return;
    }

    if (method === "item/started" || method === "item/completed") {
      const item = params?.item as CodexThreadItem | undefined;
      if (!item) return;

      if (item.type === "agentMessage" && method === "item/completed" && item.text) {
        state.lastMessage = item.text;
        this.pushEvent(state, "agentMessage", item.text.slice(0, 240));
        return;
      }

      if (item.type === "commandExecution") {
        const cmd = item.command ?? "(command)";
        if (method === "item/started") {
          this.pushEvent(state, "command/started", `$ ${cmd}`);
        } else {
          const exitCode = item.exitCode ?? 0;
          this.pushEvent(state, "command/completed", `$ ${cmd} -> exit ${exitCode}`);
          if (exitCode !== 0) {
            const sig = cmd.trim().split(/\s+/).slice(0, 3).join(" ");
            if (state.consecutiveFailures.signature === sig) {
              state.consecutiveFailures.count += 1;
            } else {
              state.consecutiveFailures = { signature: sig, count: 1 };
            }
          } else {
            state.consecutiveFailures = { signature: "", count: 0 };
          }
        }
        return;
      }

      if (item.type === "fileChange" && method === "item/completed") {
        const paths = (item.changes ?? [])
          .map((c) => c.path)
          .filter((p): p is string => Boolean(p));
        for (const p of paths) state.modifiedFiles.add(p);
        this.pushEvent(
          state,
          "fileChange",
          `Modified ${paths.length} file(s): ${paths.slice(0, 5).join(", ")}`,
        );
        return;
      }

      if (item.type === "exitedReviewMode" && method === "item/completed" && item.review) {
        state.lastMessage = item.review;
        this.pushEvent(state, "review/completed", item.review.slice(0, 240));
      }
      return;
    }

    if (method === "turn/completed") {
      const turn = params?.turn as { id?: string; status?: string; error?: { message?: string } } | undefined;
      const turnStatus = turn?.status ?? "completed";
      if (turnStatus === "interrupted") {
        state.status = "interrupted";
      } else if (turnStatus === "failed") {
        state.status = "failed";
        state.errorMessage = turn?.error?.message ?? "Codex turn failed";
      } else {
        state.status = "completed";
      }
      state.activeTurnId = undefined;
      state.pendingApprovals.clear();
      this.client.markTurnActive(-1);

      this.registry.updateThread(threadId, (rec) => ({
        ...rec,
        status: state.status,
        lastKnownTurnCount: rec.lastKnownTurnCount + 1,
      }));

      this.pushEvent(state, "turn/completed", `Turn finished with status=${state.status}`);
      this.notifyCompletion(state);

      // Immediately release writer lock so user can take over cleanly in Codex Desktop App
      void this.client.threadUnsubscribe({ threadId }).catch(() => {
        // Best-effort release; thread may already be unsubscribed
      });
    }
  }

  private handleServerRequest(
    rpcId: JsonRpcId,
    method: string,
    params?: Record<string, unknown>,
  ): void {
    const threadId = typeof params?.threadId === "string" ? params.threadId : undefined;
    if (!threadId) {
      this.client.respondToServerRequest(rpcId, { decision: "decline" });
      return;
    }
    const state = this.states.get(threadId);
    if (!state) {
      this.client.respondToServerRequest(rpcId, { decision: "decline" });
      return;
    }

    if (method === "item/commandExecution/requestApproval") {
      const p = params as unknown as CommandApprovalParams;
      const classification = classifyCommandApproval(p.command, p.cwd, state.workspacePath);

      if (classification.level === "safe_auto" && this.config.autoApproveSafeCommands) {
        this.client.respondToServerRequest(rpcId, { decision: "accept" });
        this.pushEvent(
          state,
          "approval/auto_accepted",
          `Auto-approved safe command: ${p.command ?? "(empty)"}`,
        );
        return;
      }

      const requestId = p.approvalId ?? p.itemId ?? String(rpcId);
      state.pendingApprovals.set(requestId, {
        requestId,
        rpcId,
        kind: "command",
        riskLevel: classification.level,
        riskReason: classification.reason,
        command: p.command ?? undefined,
        cwd: p.cwd ?? undefined,
        reason: p.reason ?? undefined,
        createdAt: new Date().toISOString(),
      });
      state.status = "waiting_approval";
      this.pushEvent(
        state,
        "approval/requested",
        `[${classification.level}] Command approval needed: ${p.command ?? "(unknown)"}`,
      );
      return;
    }

    if (method === "item/fileChange/requestApproval") {
      const p = params as unknown as FileChangeApprovalParams;
      const classification = classifyFileChangeApproval(p.grantRoot, state.workspacePath);
      const requestId = p.itemId ?? String(rpcId);
      state.pendingApprovals.set(requestId, {
        requestId,
        rpcId,
        kind: "file_change",
        riskLevel: classification.level,
        riskReason: classification.reason,
        grantRoot: p.grantRoot ?? undefined,
        reason: p.reason ?? undefined,
        createdAt: new Date().toISOString(),
      });
      state.status = "waiting_approval";
      this.pushEvent(
        state,
        "approval/requested",
        `[${classification.level}] File change approval needed${p.grantRoot ? ` (${p.grantRoot})` : ""}`,
      );
      return;
    }

    // Any other interactive request -> queue for AGY monitor
    const requestId = String(rpcId);
    state.pendingApprovals.set(requestId, {
      requestId,
      rpcId,
      kind: "other",
      riskLevel: "high_risk_escalate",
      riskReason: `Unhandled interactive server request: ${method}`,
      reason: method,
      createdAt: new Date().toISOString(),
    });
    state.status = "waiting_approval";
    this.pushEvent(state, "approval/requested", `Interactive request ${method} awaits resolution`);
  }

  resolveApproval(threadId: string, requestId: string, decision: ApprovalDecision): boolean {
    const state = this.states.get(threadId);
    if (!state) return false;
    const pending = state.pendingApprovals.get(requestId);
    if (!pending) return false;

    state.pendingApprovals.delete(requestId);
    this.client.respondToServerRequest(pending.rpcId, { decision });
    if (state.pendingApprovals.size === 0 && state.status === "waiting_approval") {
      state.status = "running";
    }
    this.pushEvent(state, "approval/resolved", `Approval ${requestId} -> ${decision}`);
    return true;
  }

  computeWatchdogAlerts(state: LiveThreadState): WatchdogAlert[] {
    const alerts: WatchdogAlert[] = [];

    // 1. Scope drift detection
    if (state.scopeOut.length > 0 || state.scopeIn.length > 0) {
      const drifted: string[] = [];
      for (const file of state.modifiedFiles) {
        const hitsOut =
          state.scopeOut.length > 0 && matchesScopePattern(file, state.scopeOut, state.workspacePath);
        const missesIn =
          state.scopeIn.length > 0 && !matchesScopePattern(file, state.scopeIn, state.workspacePath);
        if (hitsOut || missesIn) {
          drifted.push(file);
        }
      }
      if (drifted.length > 0) {
        alerts.push({
          code: "scope_drift",
          severity: "high",
          message: `Modified out-of-scope file(s): ${drifted.join(", ")}`,
        });
      }
    }

    // 2. Thrashing detection
    if (state.consecutiveFailures.count >= this.config.thrashThreshold) {
      alerts.push({
        code: "thrashing",
        severity: "high",
        message: `Command "${state.consecutiveFailures.signature}" failed ${state.consecutiveFailures.count} times consecutively`,
      });
    }

    // 3. Stall detection
    if (
      state.status === "running" &&
      Date.now() - state.lastEventAtMs >= this.config.stallThresholdMs
    ) {
      const idleSec = Math.round((Date.now() - state.lastEventAtMs) / 1000);
      alerts.push({
        code: "stall",
        severity: "warning",
        message: `No new events for ${idleSec}s while turn is running`,
      });
    }

    // 4. Over-defense bloat heuristic
    if (state.overDefenseTryCatchAdditions >= 5) {
      alerts.push({
        code: "over_defense_signal",
        severity: "warning",
        message: `Added ${state.overDefenseTryCatchAdditions} new try/catch blocks; verify executor is not adding redundant defensive boilerplate`,
      });
    }

    return alerts;
  }

  getStatus(threadId: string, sinceSeq = 0, includeDiff = false): ThreadStatusSnapshot {
    const state = this.states.get(threadId);
    if (!state) {
      const persisted = this.registry.getThread(threadId);
      return {
        threadId,
        status: (persisted?.status as LiveThreadStatus | undefined) ?? "idle",
        nextSeq: 1,
        events: [],
        pendingApprovals: [],
        watchdogAlerts: [],
        modifiedFiles: [],
      };
    }

    const events = state.events.filter((e) => e.seq > sinceSeq);
    const pendingApprovals = Array.from(state.pendingApprovals.values()).map(
      ({ rpcId: _omit, ...rest }) => rest,
    );

    return {
      threadId,
      status: state.status,
      activeTurnId: state.activeTurnId,
      nextSeq: state.nextSeq,
      events,
      pendingApprovals,
      watchdogAlerts: this.computeWatchdogAlerts(state),
      modifiedFiles: Array.from(state.modifiedFiles),
      diffSummary: includeDiff ? state.diffText : undefined,
      lastMessage: state.lastMessage,
      errorMessage: state.errorMessage,
      tokenUsage: state.tokenUsage,
    };
  }

  async waitForUpdate(
    threadId: string,
    sinceSeq: number,
    waitSeconds: number,
    includeDiff = false,
  ): Promise<ThreadStatusSnapshot> {
    const boundedMs = Math.max(0, Math.min(60, waitSeconds)) * 1000;
    const state = this.states.get(threadId);

    if (
      state &&
      boundedMs > 0 &&
      state.status === "running" &&
      state.nextSeq - 1 <= sinceSeq &&
      state.pendingApprovals.size === 0
    ) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          state.waiters.delete(wake);
          resolve();
        }, boundedMs);
        const wake = () => {
          clearTimeout(timer);
          resolve();
        };
        state.waiters.add(wake);
      });
    }

    return this.getStatus(threadId, sinceSeq, includeDiff);
  }

  async waitForCompletion(threadId: string, timeoutSeconds = 300): Promise<ThreadStatusSnapshot> {
    const state = this.states.get(threadId);
    if (!state) {
      return this.getStatus(threadId, 0, true);
    }

    if (state.status === "running") {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          state.completionWaiters.delete(wake);
          resolve();
        }, Math.max(1, timeoutSeconds) * 1000);
        const wake = () => {
          clearTimeout(timer);
          resolve();
        };
        state.completionWaiters.add(wake);
      });
    }

    return this.getStatus(threadId, 0, true);
  }
}
