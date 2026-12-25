import type { BridgeConfig } from "./config.js";
import type { CodexClient } from "./codex/app-server-client.js";
import { syncCodexDesktopProjectIndex } from "./codex/desktop-project-sync.js";
import type {
  ApprovalDecision,
  AskForApproval,
  CodexThread,
  CollaborationMode,
  McpServerElicitationAction,
  ModeKind,
  SandboxMode,
  ThreadStartResponse,
} from "./codex/protocol.js";
import {
  codexDeepLink,
  createIsolatedWorktree,
  ensureWorkspaceProject,
  type EnsureWorkspaceResult,
  inspectGitDiff,
  normalizeWorkspacePath,
  openThreadInCodexApp,
} from "./codex/workspace-sync.js";
import { computeReceiptHash, type SessionRegistry } from "./storage/registry.js";
import {
  evaluateReviewRound,
  parseReviewOutput,
  type ConvergenceEvaluation,
} from "./workflow/convergence-guard.js";
import type { ThreadMonitor } from "./workflow/monitor.js";
import {
  buildContinueInstruction,
  buildExecutorPrompt,
  buildMonitorPrompt,
  buildReviewerPrompt,
  EXECUTOR_DEVELOPER_INSTRUCTIONS,
  MONITOR_DEVELOPER_INSTRUCTIONS,
  REVIEW_OUTPUT_SCHEMA,
  REVIEWER_DEVELOPER_INSTRUCTIONS,
} from "./workflow/prompts.js";

export interface BridgeDeps {
  config: BridgeConfig;
  client: CodexClient;
  registry: SessionRegistry;
  monitor: ThreadMonitor;
}

export class BridgeService {
  private readonly config: BridgeConfig;
  private readonly client: CodexClient;
  private readonly registry: SessionRegistry;
  private readonly monitor: ThreadMonitor;

  constructor(deps: BridgeDeps) {
    this.config = deps.config;
    this.client = deps.client;
    this.registry = deps.registry;
    this.monitor = deps.monitor;
  }

  async workspaceEnsure(input: {
    workspacePath: string;
    projectName?: string;
    openInApp?: boolean;
  }) {
    return ensureWorkspaceProject(this.client, this.registry, input.workspacePath, {
      projectName: input.projectName,
      codexHome: this.config.codexHome,
      syncDesktopIndex: this.config.syncDesktopIndex,
      openInApp: input.openInApp,
    });
  }

  private syncDesktopThread(ws: EnsureWorkspaceResult, threadId: string): void {
    if (!this.config.syncDesktopIndex) return;
    syncCodexDesktopProjectIndex({
      codexHome: this.config.codexHome,
      workspacePath: ws.workspacePath,
      projectName: ws.projectName,
      appServerProjectId: ws.codexProjectId,
      threadId,
    });
  }

  private collaborationMode(
    input: { collaborationMode?: ModeKind; model?: string; effort?: string },
    thread: ThreadStartResponse,
    instructions: string,
  ): CollaborationMode | undefined {
    if (!input.collaborationMode) return;
    const model = input.model ?? thread.model ?? this.config.defaultModel;
    if (!model?.trim()) throw new Error("collaborationMode requires a model. Set model or AGY_CODEX_DEFAULT_MODEL.");
    return {
      mode: input.collaborationMode,
      settings: {
        model,
        reasoning_effort: input.effort ?? thread.reasoningEffort ?? this.config.defaultEffort ?? null,
        developer_instructions: input.collaborationMode === "plan" ? null : instructions,
      },
    };
  }

  async taskStart(input: {
    workspacePath: string;
    title: string;
    taskPacket: string;
    conversationContext?: string;
    workflowMode?: "architect" | "monitor";
    collaborationMode?: ModeKind;
    lockedDecisions?: string[];
    scopeIn?: string[];
    scopeOut?: string[];
    mode?: "async" | "sync";
    syncTimeoutSeconds?: number;
    model?: string;
    effort?: string;
    sandbox?: SandboxMode;
    approvalPolicy?: AskForApproval;
    useWorktree?: boolean;
    agyConversationId?: string;
    allowDuplicate?: boolean;
    openInApp?: boolean;
  }) {
    const ws = await ensureWorkspaceProject(this.client, this.registry, input.workspacePath, {
      openInApp: input.openInApp,
    });

    const isMonitor = input.workflowMode === "monitor";
    const trimmedContext = input.conversationContext?.trim();
    const receiptHash = computeReceiptHash({
      workspacePath: ws.workspacePath,
      title: input.title,
      taskPacket: input.taskPacket,
      ...(trimmedContext && { conversationContext: trimmedContext }),
      ...(isMonitor && { workflowMode: input.workflowMode }),
      ...(input.collaborationMode === "plan" && { collaborationMode: input.collaborationMode }),
      lockedDecisions: input.lockedDecisions ?? [],
      scopeIn: input.scopeIn ?? [],
      scopeOut: input.scopeOut ?? [],
    });

    if (!input.allowDuplicate) {
      const existing = this.registry.findByReceiptHash(ws.workspacePath, receiptHash);
      if (existing && ["running", "waiting_input", "waiting_approval"].includes(existing.status)) {
        return {
          deduplicated: true,
          threadId: existing.threadId,
          turnId: existing.lastTurnId,
          projectId: existing.projectId,
          status: existing.status,
          receiptHash,
          codexDeepLink: codexDeepLink(existing.threadId),
          worktreePath: existing.worktreePath,
        };
      }
    }

    const worktreePath = input.useWorktree
      ? createIsolatedWorktree(ws.workspacePath, input.title)
      : undefined;
    const effectiveCwd = worktreePath ?? ws.workspacePath;
    const threadTitle = isMonitor ? `[AGY][Monitor] ${input.title}` : `[AGY][Exec] ${input.title}`;
    const developerInstructions = isMonitor ? MONITOR_DEVELOPER_INSTRUCTIONS : EXECUTOR_DEVELOPER_INSTRUCTIONS;

    const threadRes = await this.client.threadStart({
      cwd: effectiveCwd,
      projectId: ws.codexProjectId,
      model: input.model ?? this.config.defaultModel ?? null,
      sandbox: input.sandbox ?? "workspace-write",
      approvalPolicy: input.approvalPolicy ?? "on-request",
      developerInstructions,
      threadSource: "user",
      ephemeral: false,
    });
    const threadId = threadRes.thread.id;
    this.syncDesktopThread(ws, threadId);

    await this.client.threadSetName({ threadId, name: threadTitle });

    const promptInput = { ...input, conversationContext: trimmedContext || undefined };
    const promptText = isMonitor ? buildMonitorPrompt(promptInput) : buildExecutorPrompt(promptInput);
    const collaborationMode = this.collaborationMode(input, threadRes, developerInstructions);

    const now = new Date().toISOString();
    this.registry.upsertThread({
      threadId,
      workspacePath: ws.workspacePath,
      projectId: ws.codexProjectId,
      role: isMonitor ? "monitor" : "executor",
      title: threadTitle,
      agyConversationId: input.agyConversationId,
      worktreePath,
      receiptHash,
      status: "running",
      lastKnownTurnCount: 0,
      fixRounds: 0,
      reviewRounds: 0,
      dismissedP1Count: 0,
      diffHashes: [],
      lockedDecisions: input.lockedDecisions ?? [],
      scopeIn: input.scopeIn ?? [],
      scopeOut: input.scopeOut ?? [],
      issueLedger: {},
      createdAt: now,
      updatedAt: now,
    });

    const turnRes = await this.client.turnStart({
      threadId,
      input: [{ type: "text", text: promptText }],
      collaborationMode,
      effort: input.effort ?? this.config.defaultEffort ?? null,
    });
    const turnId = turnRes.turn.id;

    this.registry.updateThread(threadId, (rec) => ({ ...rec, lastTurnId: turnId }));
    this.monitor.registerActiveTurn({
      threadId,
      turnId,
      workspacePath: effectiveCwd,
      collaborationMode: input.collaborationMode ?? "default",
      scopeIn: input.scopeIn,
      scopeOut: input.scopeOut,
    });

    const mode = input.mode ?? "async";
    if (mode === "sync") {
      const snapshot = await this.monitor.waitForCompletion(
        threadId,
        input.syncTimeoutSeconds ?? 300,
      );
      return {
        deduplicated: false,
        threadId,
        turnId,
        projectId: ws.codexProjectId,
        status: snapshot.status,
        receiptHash,
        codexDeepLink: codexDeepLink(threadId),
        worktreePath,
        summary: snapshot.lastMessage,
        modifiedFiles: snapshot.modifiedFiles,
        pendingApprovals: snapshot.pendingApprovals,
        pendingUserInputs: snapshot.pendingUserInputs,
        planText: snapshot.planText,
        planSteps: snapshot.planSteps,
        asyncQuestions: snapshot.asyncQuestions,
        executedCommands: snapshot.executedCommands,
        watchdogAlerts: snapshot.watchdogAlerts,
      };
    }

    return {
      deduplicated: false,
      threadId,
      turnId,
      projectId: ws.codexProjectId,
      status: "running",
      receiptHash,
      codexDeepLink: codexDeepLink(threadId),
      worktreePath,
    };
  }

  async taskContinue(input: {
    threadId: string;
    instruction: string;
    conversationContext?: string;
    collaborationMode?: ModeKind;
    model?: string;
    isFixRound?: boolean;
    mode?: "async" | "sync";
    syncTimeoutSeconds?: number;
    effort?: string;
  }) {
    const existing = this.registry.getThread(input.threadId);

    // Check for human takeover messages added directly in Codex Desktop App
    let humanIntervened = false;
    const humanMessages: string[] = [];
    try {
      const turnsRes = await this.client.threadTurnsList({
        threadId: input.threadId,
        limit: 50,
        sortDirection: "asc",
      });
      const turns = turnsRes.data ?? turnsRes.turns ?? [];
      if (existing && turns.length > existing.lastKnownTurnCount) {
        humanIntervened = true;
        const extraTurns = turns.slice(existing.lastKnownTurnCount);
        for (const t of extraTurns) {
          const itemsRes = await this.client.threadItemsList({
            threadId: input.threadId,
            turnId: t.id,
            limit: 50,
          });
          const items = itemsRes.data ?? itemsRes.items ?? [];
          for (const item of items) {
            if (item.type === "userMessage" && Array.isArray(item.content)) {
              const text = item.content
                .map((c) => c.text ?? "")
                .filter(Boolean)
                .join("\n")
                .trim();
              if (text) humanMessages.push(text);
            }
          }
        }
        this.registry.updateThread(input.threadId, (rec) => ({
          ...rec,
          lastKnownTurnCount: turns.length,
        }));
      }
    } catch {
      // Non-fatal if server does not have paginated turns yet
    }

    const resumeRes = await this.client.threadResume({
      threadId: input.threadId,
      cwd: existing?.worktreePath ?? existing?.workspacePath ?? null,
      model: input.model,
    });

    const instructions = existing?.role === "monitor"
      ? MONITOR_DEVELOPER_INSTRUCTIONS : EXECUTOR_DEVELOPER_INSTRUCTIONS;
    const turnRes = await this.client.turnStart({
      threadId: input.threadId,
      input: [{ type: "text", text: buildContinueInstruction(input.instruction, input.conversationContext) }],
      collaborationMode: this.collaborationMode(input, resumeRes, instructions),
      effort: input.effort ?? this.config.defaultEffort ?? null,
    });
    const turnId = turnRes.turn.id;

    this.registry.updateThread(input.threadId, (rec) => ({
      ...rec,
      status: "running",
      lastTurnId: turnId,
      fixRounds: input.isFixRound ? rec.fixRounds + 1 : rec.fixRounds,
    }));

    this.monitor.registerActiveTurn({
      threadId: input.threadId,
      turnId,
      workspacePath: existing?.worktreePath ?? existing?.workspacePath ?? process.cwd(),
      collaborationMode: input.collaborationMode ?? "default",
      scopeIn: existing?.scopeIn,
      scopeOut: existing?.scopeOut,
    });

    const mode = input.mode ?? "async";
    if (mode === "sync") {
      const snapshot = await this.monitor.waitForCompletion(
        input.threadId,
        input.syncTimeoutSeconds ?? 300,
      );
      return {
        threadId: input.threadId,
        turnId,
        status: snapshot.status,
        humanIntervened,
        humanMessages,
        codexDeepLink: codexDeepLink(input.threadId),
        summary: snapshot.lastMessage,
        modifiedFiles: snapshot.modifiedFiles,
        pendingApprovals: snapshot.pendingApprovals,
        pendingUserInputs: snapshot.pendingUserInputs,
        planText: snapshot.planText,
        planSteps: snapshot.planSteps,
        asyncQuestions: snapshot.asyncQuestions,
        executedCommands: snapshot.executedCommands,
        watchdogAlerts: snapshot.watchdogAlerts,
      };
    }

    return {
      threadId: input.threadId,
      turnId,
      status: "running",
      humanIntervened,
      humanMessages,
      codexDeepLink: codexDeepLink(input.threadId),
    };
  }

  async taskStatus(input: {
    threadId: string;
    sinceSeq?: number;
    waitSeconds?: number;
    includeDiff?: boolean;
  }) {
    const snapshot = await this.monitor.waitForUpdate(
      input.threadId,
      input.sinceSeq ?? 0,
      input.waitSeconds ?? 0,
      input.includeDiff ?? false,
    );
    return {
      ...snapshot,
      codexDeepLink: codexDeepLink(input.threadId),
    };
  }

  async taskWait(input: { threadId: string; waitSeconds?: number; includeDiff?: boolean }) {
    const snapshot = await this.monitor.waitForAttention(input.threadId, input.waitSeconds, input.includeDiff);
    return { ...snapshot, codexDeepLink: codexDeepLink(input.threadId) };
  }

  taskRespondInput(input: {
    threadId: string;
    requestId: string;
    answers?: Record<string, string[]>;
    elicitationAction?: McpServerElicitationAction;
    elicitationContent?: unknown;
  }) {
    const { threadId, requestId } = input;
    const resolved = this.monitor.resolveUserInput(threadId, requestId, input);
    return { resolved, threadId, requestId };
  }

  async taskSteer(input: { threadId: string; expectedTurnId: string; message: string }) {
    const res = await this.client.turnSteer({
      threadId: input.threadId,
      expectedTurnId: input.expectedTurnId,
      input: [{ type: "text", text: input.message }],
    });
    return {
      accepted: true,
      threadId: input.threadId,
      turnId: res.turnId ?? input.expectedTurnId,
    };
  }

  async taskInterrupt(input: { threadId: string; turnId?: string; reason?: string }) {
    await this.client.turnInterrupt({
      threadId: input.threadId,
      turnId: input.turnId ?? null,
    });
    return {
      interrupted: true,
      threadId: input.threadId,
      reason: input.reason ?? "Interrupted by AGY monitor",
    };
  }

  taskApprove(input: { threadId: string; requestId: string; decision: ApprovalDecision }) {
    const resolved = this.monitor.resolveApproval(
      input.threadId,
      input.requestId,
      input.decision,
    );
    return {
      resolved,
      threadId: input.threadId,
      requestId: input.requestId,
      decision: input.decision,
    };
  }

  async reviewStart(input: {
    workspacePath: string;
    title: string;
    target: "uncommitted" | "baseBranch" | "commit" | "custom";
    baseBranch?: string;
    commitSha?: string;
    customInstructions?: string;
    specContext: string;
    lockedDecisions?: string[];
    executorThreadId?: string;
    round?: number;
    model?: string;
    effort?: string;
    timeoutSeconds?: number;
    agyConversationId?: string;
  }): Promise<{
    reviewThreadId: string;
    turnId: string;
    projectId: string;
    round: number;
    codexDeepLink: string;
    changedFiles: string[];
    diffStat: string;
    evaluation: ConvergenceEvaluation;
  }> {
    const ws = await ensureWorkspaceProject(this.client, this.registry, input.workspacePath);
    const execRec = input.executorThreadId
      ? this.registry.getThread(input.executorThreadId)
      : undefined;

    const effectiveCwd = execRec?.worktreePath ?? ws.workspacePath;
    const round = input.round ?? (execRec ? execRec.reviewRounds + 1 : 1);
    const mergedLockedDecisions =
      input.lockedDecisions && input.lockedDecisions.length > 0
        ? input.lockedDecisions
        : execRec?.lockedDecisions ?? [];

    const gitInfo = inspectGitDiff(
      effectiveCwd,
      input.target,
      input.target === "baseBranch" ? input.baseBranch : input.commitSha,
    );

    const targetDescription =
      input.target === "baseBranch"
        ? `Diff against base branch \`${input.baseBranch ?? "main"}\``
        : input.target === "commit"
          ? `Commit \`${input.commitSha ?? "HEAD"}\``
          : input.target === "custom"
            ? input.customInstructions ?? "Custom review scope"
            : "Current uncommitted working tree changes (staged, unstaged, and untracked files)";

    const reviewTitle = `[AGY][Review] ${input.title} (R${round})`;

    const threadRes = await this.client.threadStart({
      cwd: effectiveCwd,
      projectId: ws.codexProjectId,
      model: input.model ?? this.config.defaultModel ?? null,
      sandbox: "read-only",
      approvalPolicy: "never",
      developerInstructions: REVIEWER_DEVELOPER_INSTRUCTIONS,
      threadSource: "user",
      ephemeral: false,
    });
    const reviewThreadId = threadRes.thread.id;
    this.syncDesktopThread(ws, reviewThreadId);
    await this.client.threadSetName({ threadId: reviewThreadId, name: reviewTitle });

    const priorLedger = execRec?.issueLedger ?? {};
    const promptText = buildReviewerPrompt({
      title: input.title,
      targetDescription,
      specContext: input.specContext,
      lockedDecisions: mergedLockedDecisions,
      round,
      priorLedger: Object.values(priorLedger),
      changedFiles: gitInfo.changedFiles,
      customInstructions: input.customInstructions,
    });

    const now = new Date().toISOString();
    this.registry.upsertThread({
      threadId: reviewThreadId,
      workspacePath: ws.workspacePath,
      projectId: ws.codexProjectId,
      role: "reviewer",
      title: reviewTitle,
      agyConversationId: input.agyConversationId ?? execRec?.agyConversationId,
      executorThreadId: input.executorThreadId,
      worktreePath: execRec?.worktreePath,
      status: "running",
      lastKnownTurnCount: 0,
      fixRounds: 0,
      reviewRounds: round,
      dismissedP1Count: 0,
      diffHashes: [],
      lockedDecisions: mergedLockedDecisions,
      scopeIn: [],
      scopeOut: [],
      issueLedger: {},
      createdAt: now,
      updatedAt: now,
    });

    const turnRes = await this.client.turnStart({
      threadId: reviewThreadId,
      input: [{ type: "text", text: promptText }],
      effort: input.effort ?? this.config.defaultEffort ?? null,
      outputSchema: REVIEW_OUTPUT_SCHEMA,
    });
    const turnId = turnRes.turn.id;

    this.monitor.registerActiveTurn({
      threadId: reviewThreadId,
      turnId,
      workspacePath: effectiveCwd,
    });

    const snapshot = await this.monitor.waitForCompletion(
      reviewThreadId,
      input.timeoutSeconds ?? 300,
    );

    if (!snapshot.lastMessage) {
      throw new Error(
        `Review turn ${turnId} ended (${snapshot.status}) without structured review output${snapshot.errorMessage ? `: ${snapshot.errorMessage}` : ""}`,
      );
    }

    const rawPayload = parseReviewOutput(snapshot.lastMessage);
    const evaluation = evaluateReviewRound({
      taskTitle: input.title,
      reviewThreadId,
      codexDeepLink: codexDeepLink(reviewThreadId),
      raw: rawPayload,
      round,
      fixRoundsCompleted: execRec?.fixRounds ?? Math.max(0, round - 1),
      maxFixRounds: this.config.maxFixRounds,
      maxDisputeRounds: this.config.maxDisputeRounds,
      maxDismissedP1: this.config.maxDismissedP1,
      dismissedP1Count: execRec?.dismissedP1Count ?? 0,
      priorLedger,
      changedFiles: gitInfo.changedFiles,
      diffHashes: execRec?.diffHashes ?? [],
      currentDiffHash: gitInfo.diffHash || undefined,
    });

    if (execRec) {
      const nextDiffHashes = gitInfo.diffHash
        ? [...execRec.diffHashes, gitInfo.diffHash]
        : execRec.diffHashes;
      this.registry.updateThread(execRec.threadId, (rec) => ({
        ...rec,
        reviewRounds: round,
        issueLedger: evaluation.updatedLedger,
        diffHashes: nextDiffHashes,
      }));
    }

    this.registry.updateThread(reviewThreadId, (rec) => ({
      ...rec,
      status: snapshot.status,
      issueLedger: evaluation.updatedLedger,
    }));

    return {
      reviewThreadId,
      turnId,
      projectId: ws.codexProjectId,
      round,
      codexDeepLink: codexDeepLink(reviewThreadId),
      changedFiles: gitInfo.changedFiles,
      diffStat: gitInfo.diffStat,
      evaluation,
    };
  }

  reviewDismiss(input: {
    executorThreadId: string;
    findingFingerprint: string;
    rationale: string;
    lockedDecisionRef?: string;
  }) {
    const rec = this.registry.getThread(input.executorThreadId);
    if (!rec) {
      throw new Error(`Executor thread not found in registry: ${input.executorThreadId}`);
    }
    const entry = rec.issueLedger[input.findingFingerprint];
    if (!entry) {
      throw new Error(`Finding fingerprint not found in ledger: ${input.findingFingerprint}`);
    }
    if (entry.severity === "P0") {
      throw new Error(
        "P0 findings cannot be unilaterally dismissed by Architect; fix or escalate to user via Arbitration Card.",
      );
    }

    const alreadyDismissed = entry.status === "dismissed_by_architect";
    const nextDismissedCount =
      !alreadyDismissed && entry.severity === "P1" ? rec.dismissedP1Count + 1 : rec.dismissedP1Count;

    this.registry.updateThread(input.executorThreadId, (current) => ({
      ...current,
      dismissedP1Count: nextDismissedCount,
      issueLedger: {
        ...current.issueLedger,
        [input.findingFingerprint]: {
          ...entry,
          status: "dismissed_by_architect",
          dismissRationale: input.rationale,
          lockedDecisionRef: input.lockedDecisionRef,
        },
      },
    }));

    return {
      recorded: true,
      executorThreadId: input.executorThreadId,
      findingFingerprint: input.findingFingerprint,
      dismissedP1Count: nextDismissedCount,
      circuitBreakTriggered: nextDismissedCount >= this.config.maxDismissedP1,
    };
  }

  async threadList(input: { workspacePath?: string; agyConversationId?: string; agyOnly?: boolean; limit?: number }) {
    const normalizedWs = input.workspacePath
      ? normalizeWorkspacePath(input.workspacePath)
      : undefined;
    const limit = input.limit ?? 30;

    if (input.agyOnly !== false) {
      const localRows = this.registry.listThreads(normalizedWs, limit, input.agyConversationId);
      return {
        source: "registry",
        threads: localRows.map((t) => ({
          threadId: t.threadId,
          title: t.title,
          role: t.role,
          agyConversationId: t.agyConversationId,
          status: t.status,
          workspacePath: t.workspacePath,
          projectId: t.projectId,
          fixRounds: t.fixRounds,
          reviewRounds: t.reviewRounds,
          updatedAt: t.updatedAt,
          codexDeepLink: codexDeepLink(t.threadId),
        })),
      };
    }

    const matchingIds = input.agyConversationId === undefined ? undefined : new Set(
      this.registry.listThreads(normalizedWs, Number.MAX_SAFE_INTEGER, input.agyConversationId).map((t) => t.threadId),
    );
    const threads: CodexThread[] = [];
    const maxResults = matchingIds ? Math.min(limit, matchingIds.size) : limit;
    let cursor: string | undefined;
    while (threads.length < maxResults) {
      const res = await this.client.threadList({ cwd: normalizedWs ?? null, archived: false, limit, cursor });
      threads.push(...(matchingIds ? res.data.filter((t) => matchingIds.has(t.id)) : res.data));
      if (!matchingIds || !res.nextCursor) break;
      cursor = res.nextCursor;
    }
    return {
      source: "codex_app_server",
      threads: threads.slice(0, limit).map((t) => ({
        threadId: t.id,
        ...(matchingIds && { agyConversationId: input.agyConversationId }),
        title: t.name ?? t.preview ?? "(untitled)",
        cwd: t.cwd,
        projectId: t.projectId,
        updatedAt: t.updatedAt,
        codexDeepLink: codexDeepLink(t.id),
      })),
    };
  }

  async threadRelease(input: { threadId: string; openInApp?: boolean }) {
    let status = "unsubscribed";
    try {
      const res = await this.client.threadUnsubscribe({ threadId: input.threadId });
      status = res.status;
    } catch {
      status = "already_unsubscribed";
    }

    if (input.openInApp) {
      openThreadInCodexApp(input.threadId);
    }

    return {
      released: true,
      status,
      threadId: input.threadId,
      codexDeepLink: codexDeepLink(input.threadId),
    };
  }
}
