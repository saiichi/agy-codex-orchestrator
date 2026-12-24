import path from "node:path";
import type { BridgeConfig } from "../config.js";
import type { CodexClient } from "../codex/app-server-client.js";
import type {
  ApprovalDecision,
  AsyncUserInputQuestion,
  CodexThreadItem,
  CommandApprovalParams,
  FileChangeApprovalParams,
  JsonRpcId,
  McpServerElicitationAction,
  McpServerElicitationRequestParams,
  McpServerElicitationRequestResponse,
  ModeKind,
  PermissionsRequestApprovalParams,
  PermissionsRequestApprovalResponse,
  RequestPermissionProfile,
  ToolRequestUserInputParams,
  ToolRequestUserInputQuestion,
  ToolRequestUserInputResponse,
  TurnPlanStep,
  TurnPlanUpdatedNotification,
} from "../codex/protocol.js";
import type { SessionRegistry } from "../storage/registry.js";
import {
  classifyCommandApproval,
  classifyFileChangeApproval,
  classifyPermissionsApproval,
  type ApprovalRiskLevel,
} from "./approval-router.js";

export type LiveThreadStatus =
  | "idle"
  | "running"
  | "waiting_input"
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

export interface ExecutedCommandSummary {
  command: string;
  exitCode: number | null;
  status?: string;
}

export interface PendingApproval {
  requestId: string;
  rpcId: JsonRpcId;
  kind: "command" | "file_change" | "permissions" | "other";
  permissions?: RequestPermissionProfile;
  riskLevel: ApprovalRiskLevel;
  riskReason: string;
  command?: string;
  cwd?: string;
  grantRoot?: string;
  reason?: string;
  createdAt: string;
}

export interface PendingUserInput {
  requestId: string;
  rpcId: JsonRpcId;
  kind: "user_input" | "elicitation";
  isBlocking: boolean;
  hasSecretQuestion: boolean;
  looksLikePermissionSeeking: boolean;
  questions?: ToolRequestUserInputQuestion[];
  serverName?: string;
  mode?: string;
  message?: string;
  url?: string;
  requestedSchema?: unknown;
  createdAt: string;
}

export type WakeReason = "turn_completed" | "turn_failed" | "turn_interrupted"
  | "input_requested" | "approval_requested" | "timeout";

export interface WatchdogAlert {
  code: "scope_drift" | "thrashing" | "stall" | "over_defense_signal"
    | "defensive_hesitation" | "unverified_completion";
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
  pendingUserInputs: Array<Omit<PendingUserInput, "rpcId">>;
  planText?: string;
  planSteps?: TurnPlanStep[];
  asyncQuestions?: AsyncUserInputQuestion[];
  executedCommands: ExecutedCommandSummary[];
  watchdogAlerts: WatchdogAlert[];
  modifiedFiles: string[];
  diffSummary?: string;
  lastMessage?: string;
  errorMessage?: string;
  tokenUsage?: unknown;
}

export interface WaitAttentionSnapshot extends ThreadStatusSnapshot {
  wakeReason: WakeReason;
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
  pendingUserInputs: Map<string, PendingUserInput>;
  activeCollaborationMode: ModeKind;
  planText?: string;
  planSteps?: TurnPlanStep[];
  asyncQuestions?: AsyncUserInputQuestion[];
  executedCommands: ExecutedCommandSummary[];
  lastVerificationAfterEdit?: ExecutedCommandSummary;
  turnModifiedFiles: Set<string>;
  modifiedFiles: Set<string>;
  diffText?: string;
  lastMessage?: string;
  errorMessage?: string;
  tokenUsage?: unknown;
  lastEventAtMs: number;
  consecutiveFailures: { signature: string; count: number };
  overDefenseTryCatchAdditions: number;
  overDefenseSwallowingCatchAdditions: number;
  waiters: Set<() => void>;
  attentionWaiters: Set<() => void>;
  completionWaiters: Set<() => void>;
}

const MAX_BUFFERED_EVENTS = 250;

function looksLikePermissionSeeking(text: string): boolean {
  return /\b(?:should|shall|can|may) (?:i|we) (?:go ahead|proceed|continue|start|implement|apply|make changes|edit|modify|run|test|build|verify)\b/i.test(text)
    || /\b(?:do you want|would you like) me to (?:proceed|continue|implement|apply|edit|modify|run|test|build|verify)\b/i.test(text)
    || /\b(?:please confirm (?:whether|before)|waiting for your (?:approval|confirmation)|let me know if (?:you want me to|i should) (?:continue|proceed|run)|(?:proceed|continue|run (?:the )?tests)\s*\?)/i.test(text)
    || /(?:是否|可以|需要|要不要|要我|请确认|能否).{0,12}(?:继续|开始|实施|执行|实现|修改|编辑|运行|跑测|测试|验证)|(?:继续|执行|跑测试)(?:吗|么)[？?]|等待.{0,4}确认/.test(text);
}

function countSwallowingCatches(diff: string): number {
  let count = 0;
  // Only include added lines, stopping at the first closing brace or diff context.
  for (const match of diff.matchAll(/^\+\s*(?:}\s*)?catch\b[^{\n]*\{((?:[^\n}]|\n\+)*)}/gm)) {
    const body = match[1]!.replace(/\/\/[^\n]*|\/\*[\s\S]*?\*\/|\n\+/g, " ").trim();
    const onlyReturn = /^return\b[^;]*;?$/.test(body) && !/\b(?:throw|(?:log|error|warn)\s*\()/.test(body);
    if (!body || onlyReturn) count++;
  }
  return count;
}

function isVerificationCommand({ command }: ExecutedCommandSummary): boolean {
  // Codex may wrap the command in a shell or chain it after a directory change.
  return command.split(/[;&|\n]|-l?c\s+['"]?/).some((part) => {
    const cmd = part.trim().replace(/^(?:\w+=\S+\s+)*(?:[\w./-]+\/)?/, "");
    return /^(?:npm|yarn|pnpm|bun|deno|cargo|go|swift|make|gradle|mvn|dotnet)\s+(?:run\s+)?(?:test|check|verify|validate|build|lint|typecheck|clippy)\b/i.test(cmd)
      || /^(?:npx\s+|python3?\s+-m\s+)?(?:pytest|unittest|vitest|jest|tsc|eslint|ruff|mypy)\b/i.test(cmd)
      || /^(?:node\s+--test|(?:test|verify|build|lint|typecheck)\.sh)\b/i.test(cmd);
  });
}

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
    collaborationMode?: ModeKind;
  }): void {
    const previous = this.states.get(params.threadId);
    const state: LiveThreadState = {
      threadId: params.threadId,
      workspacePath: params.workspacePath,
      scopeIn: params.scopeIn ?? previous?.scopeIn ?? [],
      scopeOut: params.scopeOut ?? previous?.scopeOut ?? [],
      status: "running",
      activeTurnId: params.turnId,
      activeCollaborationMode: params.collaborationMode ?? "default",
      nextSeq: previous?.nextSeq ?? 1,
      events: previous?.events ?? [],
      modifiedFiles: previous?.modifiedFiles ?? new Set(),
      tokenUsage: previous?.tokenUsage,
      pendingApprovals: new Map(),
      pendingUserInputs: new Map(),
      executedCommands: [],
      turnModifiedFiles: new Set(),
      lastEventAtMs: Date.now(),
      consecutiveFailures: { signature: "", count: 0 },
      overDefenseTryCatchAdditions: 0,
      overDefenseSwallowingCatchAdditions: 0,
      waiters: new Set(),
      attentionWaiters: new Set(),
      completionWaiters: new Set(),
    };
    this.states.set(params.threadId, state);
    this.registry.updateThread(params.threadId, (rec) => ({ ...rec, status: "running" }));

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
    for (const wake of state.completionWaiters) wake();
    state.completionWaiters.clear();
  }

  private notifyAttention(state: LiveThreadState): void {
    for (const wake of state.attentionWaiters) wake();
    state.attentionWaiters.clear();
    this.notifyCompletion(state);
  }

  private updatePendingStatus(state: LiveThreadState): void {
    state.status = state.pendingUserInputs.size ? "waiting_input"
      : state.pendingApprovals.size ? "waiting_approval" : "running";
    this.registry.updateThread(state.threadId, (rec) => ({ ...rec, status: state.status }));
  }

  private handleNotification(method: string, params?: Record<string, unknown>): void {
    const threadId = typeof params?.threadId === "string" ? params.threadId : undefined;
    if (!threadId) return;
    const state = this.states.get(threadId);
    if (!state) return;

    if (method === "serverRequest/resolved") {
      const id = params?.requestId;
      const requests = [...state.pendingApprovals.values(), ...state.pendingUserInputs.values()];
      const pending = requests.find((p) => p.rpcId === id);
      if (pending) {
        if ("riskLevel" in pending) state.pendingApprovals.delete(pending.requestId);
        else state.pendingUserInputs.delete(pending.requestId);
        this.updatePendingStatus(state);
        this.pushEvent(state, method, `Server resolved request ${pending.requestId}`);
      }
      return;
    }

    if (method === "turn/plan/updated") {
      state.planSteps = (params as unknown as TurnPlanUpdatedNotification).plan;
      this.pushEvent(state, method, `Plan updated (${state.planSteps.length} steps)`);
      return;
    }

    if (method === "turn/diff/updated") {
      const diff = typeof params?.diff === "string" ? params.diff : "";
      if (diff) {
        state.diffText = diff;
        const addedTryCount = (diff.match(/^\+\s*try\s*\{/gm) ?? []).length;
        state.overDefenseTryCatchAdditions = Math.max(
          state.overDefenseTryCatchAdditions,
          addedTryCount,
        );
        state.overDefenseSwallowingCatchAdditions = Math.max(
          state.overDefenseSwallowingCatchAdditions,
          countSwallowingCatches(diff),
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

      if (item.type === "plan" && method === "item/completed") {
        state.planText = item.text;
        this.pushEvent(state, "plan", item.text ?? "");
        return;
      }

      if (item.type === "agentMessage" && method === "item/completed") {
        state.lastMessage = item.text;
        state.asyncQuestions = item.questions ?? undefined;
        this.pushEvent(state, "agentMessage", (item.text ?? "").slice(0, 240));
        return;
      }

      if (item.type === "commandExecution") {
        const cmd = item.command ?? "(command)";
        if (method === "item/started") {
          this.pushEvent(state, "command/started", `$ ${cmd}`);
        } else {
          const exitCode = item.exitCode ?? null;
          const summary = { command: cmd, exitCode, status: item.status };
          state.executedCommands.push(summary);
          if (isVerificationCommand(summary)) state.lastVerificationAfterEdit = summary;
          this.pushEvent(state, "command/completed", `$ ${cmd} -> exit ${exitCode}`);
          if (exitCode !== null && exitCode !== 0) {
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
        state.lastVerificationAfterEdit = undefined;
        const paths = (item.changes ?? [])
          .map((c) => c.path)
          .filter((p): p is string => Boolean(p));
        for (const p of paths) {
          state.modifiedFiles.add(p);
          state.turnModifiedFiles.add(p);
        }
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
      state.pendingUserInputs.clear();
      this.client.markTurnActive(-1);

      this.registry.updateThread(threadId, (rec) => ({
        ...rec,
        status: state.status,
        lastKnownTurnCount: rec.lastKnownTurnCount + 1,
      }));

      this.pushEvent(state, "turn/completed", `Turn finished with status=${state.status}`);
      this.notifyAttention(state);

      // Immediately release writer lock so user can take over cleanly in Codex Desktop App
      void this.client.threadUnsubscribe({ threadId }).catch(() => {
        // Best-effort release; thread may already be unsubscribed
      });
    }
  }

  private requestAttention(state: LiveThreadState, type: "approval/requested" | "input/requested", summary: string): void {
    this.updatePendingStatus(state);
    this.pushEvent(state, type, summary);
    this.notifyAttention(state);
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

    const createdAt = new Date().toISOString();
    if (method === "item/tool/requestUserInput") {
      const p = params as unknown as ToolRequestUserInputParams;
      const hasSecretQuestion = p.questions.some((q) => q.isSecret);
      state.pendingUserInputs.set(p.itemId, {
        requestId: p.itemId,
        rpcId,
        kind: "user_input",
        isBlocking: p.isBlocking,
        hasSecretQuestion,
        looksLikePermissionSeeking: !hasSecretQuestion && p.questions.some((q) => looksLikePermissionSeeking(q.question)),
        questions: p.questions,
        createdAt,
      });
      this.requestAttention(state, "input/requested", `Requested input for ${p.questions.length} question(s)`);
      return;
    }

    if (method === "mcpServer/elicitation/request") {
      const p = params as unknown as McpServerElicitationRequestParams;
      const requestId = String(rpcId);
      state.pendingUserInputs.set(requestId, {
        requestId,
        rpcId,
        kind: "elicitation",
        isBlocking: true,
        hasSecretQuestion: p.mode === "openai/userVerification" || p.mode === "url",
        looksLikePermissionSeeking: false,
        serverName: p.serverName,
        mode: p.mode,
        message: p.message ?? [p.title, p.description].filter(Boolean).join("\n"),
        url: p.url,
        requestedSchema: p.requestedSchema,
        createdAt,
      });
      this.requestAttention(state, "input/requested", `Elicitation from ${p.serverName} (${p.mode})`);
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
        createdAt,
      });
      this.requestAttention(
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
        createdAt,
      });
      this.requestAttention(
        state,
        "approval/requested",
        `[${classification.level}] File change approval needed${p.grantRoot ? ` (${p.grantRoot})` : ""}`,
      );
      return;
    }

    if (method === "item/permissions/requestApproval") {
      const p = params as unknown as PermissionsRequestApprovalParams;
      const classification = classifyPermissionsApproval(p.permissions, p.cwd, state.workspacePath);
      state.pendingApprovals.set(p.itemId, {
        requestId: p.itemId,
        rpcId,
        kind: "permissions",
        riskLevel: classification.level,
        riskReason: classification.reason,
        permissions: p.permissions,
        cwd: p.cwd ?? undefined,
        reason: p.reason ?? undefined,
        createdAt,
      });
      this.requestAttention(state, "approval/requested", `[${classification.level}] ${classification.reason}`);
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
      createdAt,
    });
    this.requestAttention(state, "approval/requested", `Interactive request ${method} awaits resolution`);
  }

  resolveApproval(threadId: string, requestId: string, decision: ApprovalDecision): boolean {
    const state = this.states.get(threadId);
    if (!state) return false;
    const pending = state.pendingApprovals.get(requestId);
    if (!pending) return false;

    if (pending.kind === "permissions") {
      this.client.respondToServerRequest(pending.rpcId, {
        permissions: decision === "accept" || decision === "acceptForSession" ? pending.permissions ?? {} : {},
        scope: decision === "acceptForSession" ? "session" : "turn",
      } satisfies PermissionsRequestApprovalResponse);
    } else {
      this.client.respondToServerRequest(pending.rpcId, { decision });
    }
    state.pendingApprovals.delete(requestId);
    this.updatePendingStatus(state);
    this.pushEvent(state, "approval/resolved", `Approval ${requestId} -> ${decision}`);
    return true;
  }

  resolveUserInput(threadId: string, requestId: string, response: {
    answers?: Record<string, string[]>;
    elicitationAction?: McpServerElicitationAction;
    elicitationContent?: unknown;
  }): boolean {
    const state = this.states.get(threadId);
    if (!state) return false;
    const pending = state.pendingUserInputs.get(requestId);
    if (!pending) return false;

    if (pending.kind === "user_input") {
      if (!response.answers) throw new Error("answers is required for user_input requests");
      this.client.respondToServerRequest(pending.rpcId, {
        answers: Object.fromEntries(Object.entries(response.answers).map(([k, v]) => [k, { answers: v }])),
      } satisfies ToolRequestUserInputResponse);
    } else {
      const action = response.elicitationAction;
      if (!action) throw new Error("elicitationAction is required for elicitation requests");
      this.client.respondToServerRequest(pending.rpcId, {
        action,
        content: action === "accept" ? response.elicitationContent ?? null : null,
        _meta: null,
      } satisfies McpServerElicitationRequestResponse);
    }
    state.pendingUserInputs.delete(requestId);
    this.updatePendingStatus(state);
    this.pushEvent(state, "input/resolved", `Resolved input ${requestId}`);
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
    if (state.overDefenseTryCatchAdditions >= 4 || state.overDefenseSwallowingCatchAdditions >= 2) {
      alerts.push({
        code: "over_defense_signal",
        severity: "warning",
        message: `Added ${state.overDefenseTryCatchAdditions} try blocks and ${state.overDefenseSwallowingCatchAdditions} silent catches. Check for unnecessary guards and swallowed errors.`,
      });
    }

    if (state.status === "completed" && state.activeCollaborationMode !== "plan") {
      if (state.asyncQuestions?.length ||
          (!state.turnModifiedFiles.size && looksLikePermissionSeeking(state.lastMessage ?? ""))) {
        alerts.push({
          code: "defensive_hesitation",
          severity: "warning",
          message: "Turn ended with questions or a request to proceed. Resolve routine choices and continue.",
        });
      }
      if (state.turnModifiedFiles.size) {
        const lastCheck = state.lastVerificationAfterEdit;
        const passed = lastCheck?.exitCode === 0 && (!lastCheck.status || lastCheck.status === "completed");
        if (!passed) {
          alerts.push({
            code: "unverified_completion",
            severity: "warning",
            message: lastCheck
              ? `Last verification did not pass (exit ${lastCheck.exitCode}, status ${lastCheck.status ?? "unknown"}): ${lastCheck.command}`
              : "No verification ran after the latest edit. Run real checks before handoff.",
          });
        }
      }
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
        pendingUserInputs: [],
        executedCommands: [],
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
      pendingUserInputs: Array.from(state.pendingUserInputs.values(), ({ rpcId: _omit, ...rest }) => rest),
      planText: state.planText,
      planSteps: state.planSteps,
      asyncQuestions: state.asyncQuestions,
      executedCommands: [...state.executedCommands],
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
      await this.waitForSignal(state.waiters, boundedMs);
    }

    return this.getStatus(threadId, sinceSeq, includeDiff);
  }

  async waitForAttention(threadId: string, waitSeconds = 180, includeDiff = false): Promise<WaitAttentionSnapshot> {
    const state = this.states.get(threadId);
    if (state?.status === "running") {
      await this.waitForSignal(state.attentionWaiters, Math.max(1, Math.min(600, waitSeconds)) * 1000);
    }
    const snapshot = this.getStatus(threadId, 0, includeDiff);
    if (!state && ["running", "waiting_input", "waiting_approval"].includes(snapshot.status)) {
      throw new Error(
        `No live monitor subscription for thread ${threadId} (persisted status=${snapshot.status}). ` +
        "Resume via codex_task_continue or inspect the thread in Codex Desktop App.",
      );
    }
    const reasons: Partial<Record<LiveThreadStatus, WakeReason>> = {
      waiting_input: "input_requested",
      waiting_approval: "approval_requested",
      completed: "turn_completed",
      failed: "turn_failed",
      interrupted: "turn_interrupted",
    };
    return { ...snapshot, wakeReason: reasons[snapshot.status] ?? "timeout" };
  }

  async waitForCompletion(threadId: string, timeoutSeconds = 300): Promise<ThreadStatusSnapshot> {
    const state = this.states.get(threadId);
    if (state?.status === "running") {
      await this.waitForSignal(state.completionWaiters, Math.max(1, timeoutSeconds) * 1000);
    }

    return this.getStatus(threadId, 0, true);
  }

  private waitForSignal(waiters: Set<() => void>, timeoutMs: number): Promise<void> {
    return new Promise((resolve) => {
      const wake = () => {
        clearTimeout(timer);
        waiters.delete(wake);
        resolve();
      };
      const timer = setTimeout(wake, timeoutMs);
      waiters.add(wake);
    });
  }
}
