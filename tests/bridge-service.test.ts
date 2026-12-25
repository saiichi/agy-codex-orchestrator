import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BridgeService } from "../src/bridge-service.js";
import type {
  CodexClient,
  NotificationHandler,
  ServerRequestHandler,
} from "../src/codex/app-server-client.js";
import type {
  JsonRpcId,
  Project,
  ThreadListParams,
  ThreadResumeParams,
  ThreadStartParams,
  TurnStartParams,
} from "../src/codex/protocol.js";
import { loadConfig } from "../src/config.js";
import { createMcpServer } from "../src/index.js";
import { MONITOR_DEVELOPER_INSTRUCTIONS } from "../src/workflow/prompts.js";
import { computeReceiptHash, SessionRegistry } from "../src/storage/registry.js";
import { ThreadMonitor } from "../src/workflow/monitor.js";

class MockCodexClient implements CodexClient {
  projects: Project[] = [];
  threads = new Map<string, { id: string; name?: string; cwd?: string; projectId?: string; sandbox?: string; turns: Array<{ id: string; userText: string }> }>();
  unsubscribed: string[] = [];
  retained = new Set<string>();
  released: string[] = [];
  steered: Array<{ threadId: string; expectedTurnId: string; text: string }> = [];
  serverResponses = new Map<JsonRpcId, unknown>();
  activeDeltaTotal = 0;

  private notifHandlers = new Set<NotificationHandler>();
  private reqHandlers = new Set<ServerRequestHandler>();
  private seq = 1;

  onNotification(handler: NotificationHandler): () => void {
    this.notifHandlers.add(handler);
    return () => this.notifHandlers.delete(handler);
  }

  onServerRequest(handler: ServerRequestHandler): () => void {
    this.reqHandlers.add(handler);
    return () => this.reqHandlers.delete(handler);
  }

  emitNotification(method: string, params: unknown): void {
    for (const h of this.notifHandlers) h(method, params);
  }

  emitServerRequest(id: JsonRpcId, method: string, params: unknown): void {
    for (const h of this.reqHandlers) h(id, method, params);
  }

  respondToServerRequest(id: JsonRpcId, result: unknown): void {
    this.serverResponses.set(id, result);
  }

  respondErrorToServerRequest(id: JsonRpcId, code: number, message: string): void {
    this.serverResponses.set(id, { error: { code, message } });
  }

  markTurnActive(delta: number): void {
    this.activeDeltaTotal += delta;
  }

  retainThread(threadId: string): void {
    this.retained.add(threadId);
  }

  isThreadRetained(threadId: string): boolean {
    return this.retained.has(threadId);
  }

  releaseRetainedThread(threadId: string): void {
    this.retained.delete(threadId);
    this.released.push(threadId);
  }

  getServerInfo() {
    return { codexBin: "mock-codex", userAgent: "mock/0.180", running: true };
  }

  async close(): Promise<void> {}

  async projectList() {
    return { data: this.projects };
  }

  async projectCreate(params: { name: string; roots: Array<{ path: string }>; idempotencyKey: string }) {
    const project: Project = {
      id: `proj-${this.seq++}`,
      name: params.name,
      roots: params.roots,
    };
    this.projects.push(project);
    return { project };
  }

  async threadStart(params: ThreadStartParams) {
    const id = `thr-${this.seq++}`;
    this.threads.set(id, {
      id,
      cwd: params.cwd ?? undefined,
      projectId: params.projectId ?? undefined,
      sandbox: params.sandbox ?? undefined,
      turns: [],
    });
    return { model: "start-model", reasoningEffort: "medium", thread: { id, cwd: params.cwd ?? undefined, projectId: params.projectId ?? undefined } };
  }

  async threadResume(params: ThreadResumeParams) {
    const t = this.threads.get(params.threadId);
    return { model: "resume-model", reasoningEffort: "high", thread: { id: params.threadId, cwd: t?.cwd, projectId: t?.projectId } };
  }

  async threadRead(params: { threadId: string }) {
    const t = this.threads.get(params.threadId);
    return { thread: { id: params.threadId, name: t?.name, cwd: t?.cwd, projectId: t?.projectId } };
  }

  async threadTurnsList(params: { threadId: string }) {
    const t = this.threads.get(params.threadId);
    return { data: (t?.turns ?? []).map((turn) => ({ id: turn.id })) };
  }

  async threadItemsList(params: { threadId: string; turnId?: string | null }) {
    const t = this.threads.get(params.threadId);
    const turn = t?.turns.find((x) => x.id === params.turnId);
    return {
      data: turn
        ? [
            {
              type: "userMessage",
              id: `item-${turn.id}`,
              content: [{ type: "text", text: turn.userText }],
            },
          ]
        : [],
    };
  }

  async threadList({ cursor, limit }: ThreadListParams = {}) {
    const start = Number(cursor ?? 0);
    const end = start + (limit ?? this.threads.size);
    return {
      nextCursor: end < this.threads.size ? String(end) : null,
      data: Array.from(this.threads.values()).slice(start, end).map((t) => ({
        id: t.id,
        name: t.name,
        cwd: t.cwd,
        projectId: t.projectId,
      })),
    };
  }

  async threadSetName(params: { threadId: string; name: string }) {
    const t = this.threads.get(params.threadId);
    if (t) t.name = params.name;
    return {};
  }

  async threadMetadataUpdate() {
    return {};
  }

  async threadUnsubscribe(params: { threadId: string }) {
    this.unsubscribed.push(params.threadId);
    return { status: "unsubscribed" };
  }

  async turnStart(params: TurnStartParams) {
    const turnId = `turn-${this.seq++}`;
    const t = this.threads.get(params.threadId);
    const text = params.input.map((i) => (i.type === "text" ? i.text : "")).join("\n");
    t?.turns.push({ id: turnId, userText: text });
    return { turn: { id: turnId, status: "inProgress" } };
  }

  async turnSteer(params: { threadId: string; expectedTurnId: string; input: Array<{ type: string; text?: string }> }) {
    this.steered.push({
      threadId: params.threadId,
      expectedTurnId: params.expectedTurnId,
      text: params.input.map((i) => i.text ?? "").join("\n"),
    });
    return { turnId: params.expectedTurnId };
  }

  async turnInterrupt() {
    return {};
  }

  async reviewStart(params: { threadId: string }) {
    const turnId = `revturn-${this.seq++}`;
    return { turn: { id: turnId, status: "inProgress" }, reviewThreadId: params.threadId };
  }
}

describe("BridgeService end-to-end orchestration", () => {
  let tmpRoot: string;
  let workspaceDir: string;
  let dataDir: string;
  let mockClient: MockCodexClient;
  let registry: SessionRegistry;
  let monitor: ThreadMonitor;
  let service: BridgeService;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agy-codex-test-"));
    workspaceDir = path.join(tmpRoot, "sample-repo");
    dataDir = path.join(tmpRoot, "data");
    fs.mkdirSync(workspaceDir, { recursive: true });

    const config = loadConfig({
      AGY_CODEX_DATA_DIR: dataDir,
      CODEX_HOME: tmpRoot,
      AGY_CODEX_MAX_FIX_ROUNDS: "2",
    });
    mockClient = new MockCodexClient();
    registry = new SessionRegistry(dataDir);
    monitor = new ThreadMonitor(mockClient, registry, config);
    service = new BridgeService({ config, client: mockClient, registry, monitor });
  });

  afterEach(() => {
    monitor.dispose();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it("retries project creation once with a fresh key only for a deleted project", async () => {
    const create = vi.spyOn(mockClient, "projectCreate")
      .mockRejectedValueOnce(new Error("Idempotency key refers to deleted project"));
    const result = await service.workspaceEnsure({ workspacePath: workspaceDir });
    expect(result.created).toBe(true);
    expect(create).toHaveBeenCalledTimes(2);
    const first = create.mock.calls[0]![0];
    expect(create.mock.calls[1]![0]).toEqual({
      ...first,
      idempotencyKey: expect.stringMatching(new RegExp(`^${first.idempotencyKey}-[a-z0-9]+-[a-f0-9]{4}$`)),
    });
  });

  it.each([
    ["project unavailable", 1],
    ["idempotency key refers to deleted project", 2],
  ] as const)("propagates %s after %i attempt(s)", async (message, attempts) => {
    const error = new Error(message);
    const create = vi.spyOn(mockClient, "projectCreate").mockRejectedValue(error);
    await expect(service.workspaceEnsure({ workspacePath: workspaceDir })).rejects.toBe(error);
    expect(create).toHaveBeenCalledTimes(attempts);
  });

  it("runs a monitor plan, switches back to execution and answers questions via MCP", async () => {
    const start = vi.spyOn(mockClient, "threadStart");
    const turns = vi.spyOn(mockClient, "turnStart");
    const server = createMcpServer(service);
    const client = new Client({ name: "test", version: "1" });
    const [front, back] = InMemoryTransport.createLinkedPair();
    await server.connect(back);
    await client.connect(front);
    async function call(name: string, args: Record<string, unknown>) {
      const result = await client.callTool({ name, arguments: args });
      expect(result.isError).toBeFalsy();
      return JSON.parse((result.content as { text: string }[])[0]!.text);
    }
    try {
      expect((await client.listTools()).tools).toHaveLength(13);
      const input = {
        workspacePath: workspaceDir, title: "Parser", taskPacket: "Parse JSON",
        conversationContext: "  Empty input fails  ", agyConversationId: "chat-a",
      };
      const { threadId, turnId, receiptHash } = await call("codex_task_start", {
        ...input, workflowMode: "monitor", collaborationMode: "plan",
        lockedDecisions: ["Keep API"], scopeIn: ["src"], scopeOut: ["vendor"],
      });
      expect(mockClient.threads.get(threadId)?.name).toBe("[AGY][Monitor] Parser");
      expect(await call("codex_thread_list", { workspacePath: workspaceDir, agyConversationId: "chat-a" }))
        .toMatchObject({ threads: [{ threadId, agyConversationId: "chat-a" }] });
      expect(await call("codex_thread_list", { agyConversationId: "chat-b" })).toMatchObject({ threads: [] });
      expect(registry.getThread(threadId)?.role).toBe("monitor");
      expect(start.mock.calls[0]![0].developerInstructions).toBe(MONITOR_DEVELOPER_INSTRUCTIONS);
      expect(turns.mock.calls[0]![0]).toMatchObject({
        collaborationMode: {
          mode: "plan",
          settings: { model: "start-model", reasoning_effort: "medium", developer_instructions: null },
        },
        input: [{ text: expect.stringMatching(/Parse JSON[\s\S]*Keep API[\s\S]*vendor[\s\S]*Plan only/) }],
      });
      expect(mockClient.threads.get(threadId)!.turns[0]!.userText)
        .toContain("Parse JSON\n\n## Prior Conversation Context\nEmpty input fails\n\n## Locked Decisions");
      const plan = [{ step: "Test parser", status: "pending" }];
      mockClient.emitNotification("turn/plan/updated", { threadId, turnId, plan, explanation: null });
      mockClient.emitNotification("item/completed", { threadId, item: { type: "plan", text: "Implement parser" } });
      mockClient.emitNotification("turn/completed", { threadId, turn: { id: turnId, status: "completed" } });
      expect(await call("codex_task_wait", { threadId })).toMatchObject({
        wakeReason: "turn_completed", planText: "Implement parser", planSteps: plan,
        codexDeepLink: `codex://threads/${threadId}`, watchdogAlerts: [],
      });
      await call("codex_task_continue", {
        threadId, instruction: "  Implement\n", conversationContext: "  Return null\n", collaborationMode: "default",
      });
      expect(turns.mock.calls[1]![0].input).toEqual([{
        type: "text", text: "## New Conversation Context (From AGY Chat)\nReturn null\n\n## Instruction\nImplement",
      }]);
      expect(turns.mock.calls[1]![0].collaborationMode).toEqual({
        mode: "default",
        settings: { model: "resume-model", reasoning_effort: "high", developer_instructions: MONITOR_DEVELOPER_INSTRUCTIONS },
      });
      mockClient.emitServerRequest(42, "item/tool/requestUserInput", {
        threadId, itemId: "questions", isBlocking: false,
        questions: [{ id: "q", question: "Should I run tests?", isSecret: false }],
      });
      const snapshot = await call("codex_task_wait", { threadId });
      expect(snapshot.planText).toBeUndefined();
      expect(snapshot.planSteps).toBeUndefined();
      expect(snapshot.pendingUserInputs[0]).not.toHaveProperty("rpcId");
      expect(snapshot.pendingUserInputs[0]).toMatchObject({ isBlocking: false, looksLikePermissionSeeking: true });
      expect(new SessionRegistry(dataDir).getThread(threadId)?.status).toBe("waiting_input");
      expect((await call("codex_task_start", {
        ...input, workflowMode: "monitor", collaborationMode: "plan",
        lockedDecisions: ["Keep API"], scopeIn: ["src"], scopeOut: ["vendor"],
      }))).toMatchObject({ receiptHash, deduplicated: true });
      expect(await call("codex_task_respond_input", {
        threadId, requestId: "questions", answers: { q: ["Yes", "Run tests"] },
      })).toEqual({ resolved: true, threadId, requestId: "questions" });
      expect(mockClient.serverResponses.get(42)).toEqual({ answers: { q: { answers: ["Yes", "Run tests"] } } });
      expect(new SessionRegistry(dataDir).getThread(threadId)?.status).toBe("running");
      const forced = await call("codex_task_start", {
        ...input, workflowMode: "monitor", collaborationMode: "plan", forceNewThread: true,
        lockedDecisions: ["Keep API"], scopeIn: ["src"], scopeOut: ["vendor"],
      });
      expect(forced.threadId).not.toBe(threadId);
      expect(start).toHaveBeenCalledTimes(2);
    } finally {
      await client.close();
      await server.close();
    }
  });

  function monitorInput() {
    return {
      workspacePath: workspaceDir, title: "Retro", taskPacket: "Review the parser",
      workflowMode: "monitor" as const, agyConversationId: "chat-a",
    };
  }

  function pauseNextTurnStart() {
    const original = mockClient.turnStart.bind(mockClient);
    let resume!: () => void;
    const gate = new Promise<void>((resolve) => { resume = resolve; });
    const turn = vi.spyOn(mockClient, "turnStart").mockImplementationOnce(async (params) => {
      await gate;
      return original(params);
    });
    return { turn, resume };
  }

  it.each(["architect", "monitor"] as const)(
    "deduplicates identical session-less %s starts while turnStart is pending",
    async (workflowMode) => {
      const input = { workspacePath: workspaceDir, title: "Parser", taskPacket: "Test parser", workflowMode };
      const start = vi.spyOn(mockClient, "threadStart");
      const { turn, resume } = pauseNextTurnStart();
      const first = service.taskStart(input);
      await new Promise((resolve) => setImmediate(resolve));
      expect(turn).toHaveBeenCalledTimes(1);
      const second = service.taskStart(input);
      await new Promise((resolve) => setImmediate(resolve));
      resume();
      const [created, duplicate] = await Promise.all([first, second]);
      expect(start).toHaveBeenCalledTimes(1);
      expect(turn).toHaveBeenCalledTimes(1);
      expect(created.deduplicated).toBe(false);
      expect(duplicate).toMatchObject({
        deduplicated: true, threadId: created.threadId, turnId: created.turnId, receiptHash: created.receiptHash,
      });
    },
  );

  it.each(["initial", "follow-up"])(
    "serializes concurrent %s Monitor starts without holding the lock during sync wait",
    async (phase) => {
      const input = monitorInput();
      await service.workspaceEnsure({ workspacePath: workspaceDir });
      const start = vi.spyOn(mockClient, "threadStart");
      const resume = vi.spyOn(mockClient, "threadResume");
      const wait = vi.spyOn(monitor, "waitForCompletion");
      if (phase === "follow-up") {
        const { threadId, turnId } = await service.taskStart(input);
        mockClient.emitNotification("turn/completed", { threadId, turn: { id: turnId } });
      }
      const sync = service.taskStart({ ...input, mode: "sync", syncTimeoutSeconds: 5 });
      const duplicate = await service.taskStart({ ...input, taskPacket: "Next phase", allowDuplicate: true });
      const { threadId, turnId } = duplicate;
      expect(duplicate).toMatchObject({ deduplicated: true, reused: true, status: "running" });
      expect(turnId).toBeDefined();
      expect(start).toHaveBeenCalledTimes(1);
      expect(resume).toHaveBeenCalledTimes(phase === "follow-up" ? 1 : 0);
      expect(mockClient.threads.get(threadId)?.turns).toHaveLength(phase === "follow-up" ? 2 : 1);
      expect(wait).toHaveBeenCalledWith(threadId, 5);
      mockClient.emitNotification("item/completed", { threadId, item: { type: "agentMessage", text: "Done" } });
      mockClient.emitNotification("turn/completed", { threadId, turn: { id: turnId } });
      expect(await sync).toMatchObject({ threadId, turnId, deduplicated: false, status: "completed", summary: "Done" });
    }, 2000,
  );

  it("forwards explicit sandbox and approval policy when resuming a Monitor", async () => {
    const { threadId, turnId } = await service.taskStart(monitorInput());
    mockClient.emitNotification("turn/completed", { threadId, turn: { id: turnId } });
    const resume = vi.spyOn(mockClient, "threadResume");
    const turn = vi.spyOn(mockClient, "turnStart");
    await service.taskStart({ ...monitorInput(), sandbox: "read-only", approvalPolicy: "never" });
    expect(resume.mock.calls[0]![0]).toMatchObject({ threadId, sandbox: "read-only", approvalPolicy: "never" });
    expect(turn.mock.calls[0]![0]).toMatchObject({ threadId, approvalPolicy: "never" });
  });

  it("rejects a worktree request for an unisolated Monitor without creating or resuming a thread", async () => {
    const { threadId, turnId } = await service.taskStart(monitorInput());
    const resume = vi.spyOn(mockClient, "threadResume");
    const isolated = { ...monitorInput(), useWorktree: true };
    const conflict = /not worktree-isolated.*confirm.*forceNewThread: true/;
    await expect(service.taskStart(isolated)).rejects.toThrow(conflict);
    mockClient.emitNotification("turn/completed", { threadId, turn: { id: turnId } });
    await expect(service.taskStart(isolated)).rejects.toThrow(conflict);
    expect(mockClient.threads.size).toBe(1);
    expect(resume).not.toHaveBeenCalled();
  });

  it("keeps a Monitor released when completion arrives during manual handoff", async () => {
    const { threadId, turnId } = await service.taskStart(monitorInput());
    const retain = vi.spyOn(mockClient, "retainThread");
    const handoff = service.threadRelease({ threadId });
    mockClient.emitNotification("turn/completed", { threadId, turn: { id: turnId } });
    await handoff;
    expect(retain).not.toHaveBeenCalled();
    expect(mockClient.isThreadRetained(threadId)).toBe(false);
    expect(mockClient.unsubscribed).toEqual([threadId, threadId]);
    await service.taskContinue({ threadId, instruction: "Continue in AGY" });
    expect(mockClient.isThreadRetained(threadId)).toBe(true);
  });

  it("does not re-retain a Monitor released while continuation turnStart is pending", async () => {
    const { threadId, turnId } = await service.taskStart(monitorInput());
    mockClient.emitNotification("turn/completed", { threadId, turn: { id: turnId } });
    expect(mockClient.isThreadRetained(threadId)).toBe(true);
    const retain = vi.spyOn(mockClient, "retainThread");
    const { turn, resume } = pauseNextTurnStart();
    const continuing = service.taskContinue({ threadId, instruction: "Implement" });
    await new Promise((resolve) => setImmediate(resolve));
    expect(turn).toHaveBeenCalledTimes(1);
    await service.threadRelease({ threadId });
    expect(mockClient.isThreadRetained(threadId)).toBe(false);
    resume();
    const next = await continuing;
    expect(mockClient.isThreadRetained(threadId)).toBe(false);
    mockClient.emitNotification("turn/completed", { threadId, turn: { id: next.turnId } });
    expect(retain).not.toHaveBeenCalled();
    expect(mockClient.isThreadRetained(threadId)).toBe(false);
  });

  it.each(["threadResume", "turnStart"] as const)(
    "preserves Desktop messages and constraints for retry after a failed %s",
    async (method) => {
      const { threadId, turnId } = await service.taskStart({
        ...monitorInput(), lockedDecisions: ["old"], scopeIn: ["src"], scopeOut: ["vendor"],
      });
      mockClient.emitNotification("turn/completed", { threadId, turn: { id: turnId } });
      await service.threadRelease({ threadId });
      const before = registry.getThread(threadId);
      const userText = "Keep the public API";
      mockClient.threads.get(threadId)!.turns.push({ id: "desktop", userText });
      const message = method === "threadResume" ? "already has an active writer" : "turn rejected";
      vi.spyOn(mockClient, method).mockRejectedValueOnce(new Error(message));
      const next = { ...monitorInput(), lockedDecisions: ["new"], scopeIn: ["tests"], scopeOut: ["dist"] };
      await expect(service.taskStart(next)).rejects.toThrow(message);
      expect(new SessionRegistry(dataDir).getThread(threadId)).toEqual(before);
      expect(mockClient.isThreadRetained(threadId)).toBe(false);
      expect(await service.taskStart(next)).toMatchObject({
        threadId, continuedExisting: true, humanIntervened: true, humanMessages: [userText],
      });
      expect(registry.getThread(threadId)).toMatchObject({
        lockedDecisions: ["new"], scopeIn: ["tests"], scopeOut: ["dist"], lastKnownTurnCount: 2,
      });
    },
  );

  it.each(["threadSetName", "turnStart"] as const)(
    "releases a failed initial %s without persisting a running Monitor and permits retry",
    async (method) => {
      const error = new Error(`${method} failed`);
      const retain = vi.spyOn(mockClient, "retainThread");
      vi.spyOn(mockClient, method).mockRejectedValueOnce(error);
      await expect(service.taskStart(monitorInput())).rejects.toBe(error);
      const [failedId] = mockClient.threads.keys();
      expect(retain).not.toHaveBeenCalled();
      expect(mockClient.released).toEqual([failedId]);
      expect(mockClient.unsubscribed).toEqual([failedId]);
      expect(mockClient.activeDeltaTotal).toBe(0);
      expect(new SessionRegistry(dataDir).listThreads()).toEqual([]);
      const retry = await service.taskStart(monitorInput());
      expect(retry.threadId).not.toBe(failedId);
      expect(retry.turnId).toBeDefined();
      expect(new SessionRegistry(dataDir).listThreads()).toMatchObject([
        { threadId: retry.threadId, status: "running", lastTurnId: retry.turnId },
      ]);
      expect(mockClient.isThreadRetained(retry.threadId)).toBe(true);
    },
  );

  it("checks scope drift only for current edits while preserving the cumulative file list", async () => {
    const { threadId, turnId } = await service.taskStart({ ...monitorInput(), scopeIn: ["src"] });
    const edit = (path: string) => mockClient.emitNotification("item/completed", {
      threadId, item: { type: "fileChange", changes: [{ path }] },
    });
    edit("src/parser.ts");
    mockClient.emitNotification("turn/completed", { threadId, turn: { id: turnId } });
    await service.taskStart({ ...monitorInput(), scopeIn: ["tests"] });
    edit("tests/parser.test.ts");
    const status = monitor.getStatus(threadId);
    expect(status.modifiedFiles).toEqual(["src/parser.ts", "tests/parser.test.ts"]);
    expect(status.watchdogAlerts).toEqual([]);
    edit("src/other.ts");
    expect(monitor.getStatus(threadId).watchdogAlerts).toMatchObject([
      { code: "scope_drift", message: "Modified out-of-scope file(s): src/other.ts" },
    ]);
  });

  it.each(["running", "waiting_input", "waiting_approval"])(
    "returns the %s Monitor across phases even with allowDuplicate",
    async (status) => {
      const start = vi.spyOn(mockClient, "threadStart");
      const first = await service.taskStart(monitorInput());
      registry.updateThread(first.threadId, (rec) => ({ ...rec, status }));
      const next = await service.taskStart({
        ...monitorInput(), title: "Adoption", taskPacket: "Apply findings", allowDuplicate: true,
      });
      expect(next).toMatchObject({
        threadId: first.threadId, turnId: first.turnId, projectId: first.projectId, status,
        codexDeepLink: first.codexDeepLink, deduplicated: true, reused: true, continuedExisting: false,
      });
      expect(next.receiptHash).not.toBe(first.receiptHash);
      expect(start).toHaveBeenCalledTimes(1);
      expect(mockClient.threads.get(first.threadId)?.turns).toHaveLength(1);
    },
  );

  it("continues the completed Monitor with updated constraints and releases it for manual handoff", async () => {
    const start = vi.spyOn(mockClient, "threadStart");
    const turns = vi.spyOn(mockClient, "turnStart");
    const first = await service.taskStart({ ...monitorInput(), scopeIn: ["old"], scopeOut: ["vendor"] });
    const { threadId } = first;
    expect(mockClient.isThreadRetained(threadId)).toBe(true);
    mockClient.emitNotification("turn/completed", { threadId, turn: { id: first.turnId } });
    expect(mockClient.isThreadRetained(threadId)).toBe(true);
    expect(mockClient.unsubscribed).toEqual([]);
    const plan = await service.taskStart({
      ...monitorInput(), title: "Adoption", taskPacket: "Adopt findings", allowDuplicate: true,
      collaborationMode: "plan", model: "custom", effort: "low", conversationContext: "Keep JSON",
      lockedDecisions: ["Keep API"], scopeIn: ["src"], scopeOut: [],
    });
    expect(plan).toMatchObject({
      threadId, projectId: first.projectId, status: "running", codexDeepLink: first.codexDeepLink,
      deduplicated: false, reused: true, continuedExisting: true,
    });
    expect(plan.turnId).not.toBe(first.turnId);
    expect(mockClient.isThreadRetained(threadId)).toBe(true);
    expect(turns.mock.calls[1]![0].collaborationMode).toMatchObject({
      mode: "plan", settings: { model: "custom", reasoning_effort: "low" },
    });
    const text = mockClient.threads.get(threadId)!.turns[1]!.userText;
    expect(text).toMatch(/Keep JSON.*## Follow-up: Adoption.*Adopt findings.*Keep API.*src.*Plan only/s);
    expect(text.match(/Keep JSON/g)).toHaveLength(1);
    expect(text).not.toContain("# Task:");
    expect(new SessionRegistry(dataDir).getThread(threadId)).toMatchObject({
      lockedDecisions: ["Keep API"], scopeIn: ["src"], scopeOut: ["vendor"],
    });
    mockClient.emitNotification("turn/completed", { threadId, turn: { id: plan.turnId } });
    const exec = await service.taskStart({
      ...monitorInput(), collaborationMode: "default", taskPacket: "Implement it", scopeOut: ["dist"],
    });
    expect(exec.threadId).toBe(threadId);
    expect(registry.getThread(threadId)?.scopeOut).toEqual(["dist"]);
    expect(mockClient.threads.get(threadId)!.turns[2]!.userText).toMatch(/Implement it.*dist.*run real verification/s);
    expect(start).toHaveBeenCalledTimes(1);
    mockClient.emitNotification("turn/completed", { threadId, turn: { id: exec.turnId } });
    await service.threadRelease({ threadId });
    expect(mockClient.released).toEqual([threadId]);
    expect(mockClient.unsubscribed).toEqual([threadId]);
  });

  it("isolates identical requests by conversation, workspace and role and uses the latest Monitor", async () => {
    const input = monitorInput();
    const first = await service.taskStart(input);
    const otherChat = await service.taskStart({ ...input, agyConversationId: "chat-b" });
    const otherWorkspace = await service.taskStart({ ...input, workspacePath: tmpRoot });
    const forced = await service.taskStart({ ...input, forceNewThread: true });
    const executor = await service.taskStart({ ...input, workflowMode: "architect" });
    expect(new Set([first, otherChat, otherWorkspace, forced, executor].map((t) => t.threadId)).size).toBe(5);
    expect(await service.taskStart(input)).toMatchObject({ threadId: forced.threadId, reused: true });
  });

  it("surfaces writer conflicts on direct and automatic continuation without splitting the chat", async () => {
    const { threadId, turnId } = await service.taskStart(monitorInput());
    mockClient.emitNotification("turn/completed", { threadId, turn: { id: turnId } });
    const conflict = new Error(`codex RPC thread/resume error (-32600): thread ${threadId} already has an active writer`);
    const resume = vi.spyOn(mockClient, "threadResume").mockRejectedValue(conflict);
    const message = `Thread ${threadId} (codex://threads/${threadId}) already has an active writer`;
    await expect(service.taskContinue({ threadId, instruction: "Implement" })).rejects.toThrow(message);
    await expect(service.taskStart({ ...monitorInput(), allowDuplicate: true })).rejects.toThrow(
      /Do NOT silently start a second Monitor thread.*restart Codex Desktop App.*continue directly.*forceNewThread: true/,
    );
    expect(mockClient.threads.size).toBe(1);
    expect(mockClient.threads.get(threadId)?.turns).toHaveLength(1);
    const other = new Error("missing thread");
    resume.mockRejectedValueOnce(other);
    await expect(service.taskStart(monitorInput())).rejects.toBe(other);
  });

  it("deduplicates persisted legacy receipts only for default modes", async () => {
    const input = {
      workspacePath: fs.realpathSync(workspaceDir), title: "Parser", taskPacket: "Parse JSON",
      lockedDecisions: ["Keep API"], scopeIn: ["src"], scopeOut: ["vendor"],
    };
    const receiptHash = computeReceiptHash(input);
    const { threadId } = await service.taskStart(input);
    registry.updateThread(threadId, (rec) => ({ ...rec, receiptHash }));
    const legacy = { threadId, receiptHash, deduplicated: true };
    expect(await service.taskStart(input)).toMatchObject(legacy);
    expect(await service.taskStart({ ...input, conversationContext: " \n " })).toMatchObject(legacy);
    expect(await service.taskStart({ ...input, workflowMode: "architect", collaborationMode: "default" }))
      .toMatchObject(legacy);
    const monitor = await service.taskStart({ ...input, workflowMode: "monitor" });
    const plan = await service.taskStart({ ...input, collaborationMode: "plan" });
    expect(new Set([receiptHash, monitor.receiptHash, plan.receiptHash]).size).toBe(3);
  });

  it("includes prior chat context in executor prompts and deduplicates only equivalent contexts", async () => {
    const input = { workspacePath: workspaceDir, title: "Parser", taskPacket: "Proceed", scopeIn: ["src"] };
    const first = await service.taskStart({ ...input, conversationContext: "  Fix empty input\n" });
    expect(mockClient.threads.get(first.threadId)!.turns[0]!.userText)
      .toContain("Proceed\n\n## Prior Conversation Context\nFix empty input\n\n## Scope Boundaries");
    expect(await service.taskStart({ ...input, conversationContext: "Fix empty input" }))
      .toMatchObject({ threadId: first.threadId, receiptHash: first.receiptHash, deduplicated: true });
    const second = await service.taskStart({ ...input, conversationContext: "Fix invalid JSON" });
    expect(second.receiptHash).not.toBe(first.receiptHash);
  });

  it.each([undefined, false])("filters threads by workspace and conversation before limiting (agyOnly=%s)", async (agyOnly) => {
    const input = { workspacePath: workspaceDir, taskPacket: "Proceed", agyConversationId: "chat-a" };
    await service.taskStart({ ...input, title: "Other chat", agyConversationId: "chat-b" });
    await service.taskStart({ ...input, title: "Other workspace", workspacePath: tmpRoot });
    const first = await service.taskStart({ ...input, title: "First" });
    const second = await service.taskStart({ ...input, title: "Second" });
    const query = { workspacePath: workspaceDir, agyConversationId: "chat-a", agyOnly };
    const { threads } = await service.threadList(query);
    expect(threads.map((t) => t.threadId).sort()).toEqual([first.threadId, second.threadId].sort());
    expect(threads.map((t) => t.agyConversationId)).toEqual(["chat-a", "chat-a"]);
    const limited = await service.threadList({ ...query, limit: 1 });
    expect(limited.threads).toHaveLength(1);
    expect(limited.threads[0]!.agyConversationId).toBe("chat-a");
  });

  it("separates mode receipts, honors overrides and rejects missing collaboration models", async () => {
    const input = { workspacePath: workspaceDir, title: "Parser", taskPacket: "Test" };
    const turns = vi.spyOn(mockClient, "turnStart");
    const exec = await service.taskStart(input);
    const monitor = await service.taskStart({ ...input, workflowMode: "monitor", collaborationMode: "default" });
    const plan = await service.taskStart({ ...input, workflowMode: "monitor", collaborationMode: "plan", model: "custom", effort: "low" });
    expect(new Set([exec.receiptHash, monitor.receiptHash, plan.receiptHash]).size).toBe(3);
    expect(turns.mock.calls[0]![0].collaborationMode).toBeUndefined();
    expect(turns.mock.calls[2]![0].collaborationMode?.settings).toMatchObject({ model: "custom", reasoning_effort: "low" });
    await expect(service.taskStart({ ...input, collaborationMode: "plan", model: "" })).rejects.toThrow(/model/);
    expect(turns).toHaveBeenCalledTimes(3);
  });

  it("sleeps through progress and auto-approval, waking for input, permissions and completion", async () => {
    const { threadId, turnId } = await service.taskStart({
      workspacePath: workspaceDir, title: "Fix", taskPacket: "Fix", workflowMode: "monitor",
    });
    const params = { threadId, turnId };
    const woke = vi.fn();
    const waiting = service.taskWait({ threadId, includeDiff: true }).then((s) => { woke(s); return s; });
    const command = { type: "commandExecution", command: "npm test", exitCode: 0 };
    mockClient.emitNotification("item/started", { ...params, item: command });
    mockClient.emitServerRequest(1, "item/commandExecution/requestApproval", { ...params, command: command.command });
    mockClient.emitNotification("item/completed", { ...params, item: command });
    mockClient.emitNotification("item/completed", { ...params, item: { type: "fileChange", changes: [{ path: "file" }] } });
    mockClient.emitNotification("turn/diff/updated", { ...params, diff: "+line" });
    await new Promise((resolve) => setImmediate(resolve));
    expect(woke).not.toHaveBeenCalled();
    mockClient.emitServerRequest(2, "item/tool/requestUserInput", {
      ...params, itemId: "ask", isBlocking: true, questions: [{ id: "q", question: "Should I proceed?", isSecret: true }],
    });
    expect(await waiting).toMatchObject({
      wakeReason: "input_requested", status: "waiting_input", diffSummary: "+line",
      pendingUserInputs: [{ hasSecretQuestion: true, looksLikePermissionSeeking: false }],
      executedCommands: [{ command: "npm test", exitCode: 0 }],
    });
    expect(() => service.taskRespondInput({ threadId, requestId: "ask" })).toThrow(/answers/);
    mockClient.emitNotification("serverRequest/resolved", { threadId, requestId: 2 });
    expect(registry.getThread(threadId)?.status).toBe("running");
    const approval = service.taskWait({ threadId });
    const permissions = { fileSystem: { write: ["src"] } };
    mockClient.emitServerRequest(3, "item/permissions/requestApproval", { ...params, itemId: "grant", permissions });
    expect(await approval).toMatchObject({
      wakeReason: "approval_requested", pendingApprovals: [{ kind: "permissions", permissions, riskLevel: "needs_monitor" }],
    });
    expect(new SessionRegistry(dataDir).getThread(threadId)?.status).toBe("waiting_approval");
    service.taskApprove({ threadId, requestId: "grant", decision: "acceptForSession" });
    expect(mockClient.serverResponses.get(3)).toEqual({ permissions, scope: "session" });
    expect(registry.getThread(threadId)?.status).toBe("running");
    const done = service.taskWait({ threadId });
    mockClient.emitNotification("turn/completed", { threadId, turn: { id: turnId, status: "completed" } });
    expect(await done).toMatchObject({
      wakeReason: "turn_completed", status: "completed", watchdogAlerts: [{ code: "unverified_completion" }],
    });
  }, 3000);

  it.each(["form", "url", "openai/userVerification"])("routes %s elicitation with concurrent approvals", async (mode) => {
    const { threadId } = await service.taskStart({ workspacePath: workspaceDir, title: "Fix", taskPacket: "Fix" });
    const pending = service.taskWait({ threadId });
    mockClient.emitServerRequest(10, "mcpServer/elicitation/request", {
      threadId, mode, serverName: "tools", message: "Confirm", requestedSchema: { type: "object" },
    });
    expect(await pending).toMatchObject({
      wakeReason: "input_requested",
      pendingUserInputs: [{ requestId: "10", mode, serverName: "tools", hasSecretQuestion: mode !== "form", looksLikePermissionSeeking: false }],
    });
    mockClient.emitServerRequest(11, "item/fileChange/requestApproval", { threadId, itemId: "file" });
    mockClient.emitServerRequest(12, "item/permissions/requestApproval", { threadId, itemId: "net", permissions: { network: {} } });
    expect(registry.getThread(threadId)?.status).toBe("waiting_input");
    service.taskApprove({ threadId, requestId: "net", decision: "decline" });
    expect(mockClient.serverResponses.get(12)).toEqual({ permissions: {}, scope: "turn" });
    expect(() => service.taskRespondInput({ threadId, requestId: "10" })).toThrow(/elicitationAction/);
    const action = mode === "form" ? "accept" : "cancel";
    service.taskRespondInput({ threadId, requestId: "10", elicitationAction: action, elicitationContent: { ok: true } });
    expect(mockClient.serverResponses.get(10)).toEqual({ action, content: action === "accept" ? { ok: true } : null, _meta: null });
    expect(registry.getThread(threadId)?.status).toBe("waiting_approval");
    mockClient.emitNotification("serverRequest/resolved", { threadId, requestId: 11 });
    expect(new SessionRegistry(dataDir).getThread(threadId)?.status).toBe("running");
    expect(await service.taskStatus({ threadId })).toMatchObject({ pendingUserInputs: [], pendingApprovals: [] });
  }, 3000);

  it("ignores a late RPC resolution that collides with an unrelated input item ID", async () => {
    const { threadId } = await service.taskStart({ workspacePath: workspaceDir, title: "Fix", taskPacket: "Fix" });
    mockClient.emitServerRequest(2, "item/fileChange/requestApproval", { threadId, itemId: "file" });
    service.taskApprove({ threadId, requestId: "file", decision: "accept" });
    mockClient.emitServerRequest(5, "item/tool/requestUserInput", {
      threadId, itemId: "2", isBlocking: true, questions: [{ id: "q", question: "Continue?", isSecret: false }],
    });
    mockClient.emitNotification("serverRequest/resolved", { threadId, requestId: 2 });
    expect(await service.taskStatus({ threadId })).toMatchObject({
      status: "waiting_input", pendingUserInputs: [{ requestId: "2" }],
    });
    service.taskRespondInput({ threadId, requestId: "2", answers: { q: ["Yes"] } });
    expect(mockClient.serverResponses.get(5)).toEqual({ answers: { q: { answers: ["Yes"] } } });
  });

  it("clears both queues on interruption and ignores late responses", async () => {
    const { threadId, turnId } = await service.taskStart({ workspacePath: workspaceDir, title: "Fix", taskPacket: "Fix" });
    mockClient.emitServerRequest(21, "unknown/request", { threadId });
    expect(await service.taskWait({ threadId })).toMatchObject({
      wakeReason: "approval_requested",
      pendingApprovals: [{ kind: "other", riskLevel: "high_risk_escalate" }],
    });
    mockClient.emitServerRequest(22, "mcpServer/elicitation/request", { threadId, mode: "url", serverName: "tools" });
    mockClient.emitNotification("turn/completed", { threadId, turn: { id: turnId, status: "interrupted" } });
    mockClient.emitNotification("serverRequest/resolved", { threadId, requestId: 21 });
    expect(service.taskRespondInput({ threadId, requestId: "22", elicitationAction: "cancel" }).resolved).toBe(false);
    expect(await service.taskWait({ threadId })).toMatchObject({
      wakeReason: "turn_interrupted", pendingApprovals: [], pendingUserInputs: [],
    });
    expect(registry.getThread(threadId)?.status).toBe("interrupted");
  });

  it.each(["waiting_input", "waiting_approval"])("returns sync starts immediately on %s", async (status) => {
    const result = service.taskStart({ workspacePath: workspaceDir, title: "Fix", taskPacket: "Fix", mode: "sync" });
    await new Promise((resolve) => setImmediate(resolve));
    const [threadId] = mockClient.threads.keys();
    if (status === "waiting_input") {
      mockClient.emitServerRequest(1, "item/tool/requestUserInput", { threadId, itemId: "ask", isBlocking: true, questions: [] });
    } else {
      mockClient.emitServerRequest(1, "item/commandExecution/requestApproval", { threadId, itemId: "push", command: "git push" });
    }
    expect(await result).toMatchObject({ threadId, status });
    expect(registry.getThread(threadId!)?.status).toBe(status);
  }, 3000);

  it("groups executor and reviewer threads in the ensured Desktop project", async () => {
    const db = new DatabaseSync(path.join(tmpRoot, ".codex-global-state.sqlite"));
    try {
      db.exec("CREATE TABLE settings(scope TEXT, key TEXT, value TEXT, PRIMARY KEY(scope, key))");
      const read = db.prepare("SELECT value FROM settings WHERE scope='global' AND key=?");
      const workspace = await service.workspaceEnsure({ workspacePath: workspaceDir });
      const [projectId] = JSON.parse(read.get("project-order")!.value as string);
      expect(JSON.parse(read.get("app-server-project-id-by-legacy-project-id-by-host")!.value as string))
        .toEqual({ [`local:${tmpRoot}`]: { [projectId]: workspace.codexProjectId } });

      const input = { workspacePath: workspaceDir, title: "Parser" };
      const exec = await service.taskStart({ ...input, taskPacket: "Write parser" });
      const review = service.reviewStart({
        ...input,
        target: "uncommitted",
        specContext: "Parse JSON",
        executorThreadId: exec.threadId,
      });
      const reviewer = await vi.waitFor(() => {
        const thread = Array.from(mockClient.threads.values()).find((t) => t.name?.startsWith("[AGY][Review]"));
        expect(thread?.turns).toHaveLength(1);
        return thread!;
      });
      mockClient.emitNotification("item/completed", {
        threadId: reviewer.id,
        item: { type: "agentMessage", id: "msg", text: JSON.stringify({ verdict: "APPROVE", findings: [] }) },
      });
      mockClient.emitNotification("turn/completed", {
        threadId: reviewer.id, turn: { id: reviewer.turns[0]!.id, status: "completed" },
      });
      const { reviewThreadId } = await review;
      const assignment = { projectKind: "local", projectId };
      expect(JSON.parse(read.get("thread-project-assignments")!.value as string)).toEqual({
        [exec.threadId]: assignment,
        [reviewThreadId]: assignment,
      });
      expect(JSON.parse(read.get("thread-project-membership-host-ids")!.value as string)).toEqual({
        [exec.threadId]: "local",
        [reviewThreadId]: "local",
      });
    } finally {
      db.close();
    }
  });

  it("completes and releases the writer lock when Desktop assignment fails", async () => {
    const db = new DatabaseSync(path.join(tmpRoot, ".codex-global-state.sqlite"));
    try {
      db.exec(`CREATE TABLE settings(scope TEXT, key TEXT, value TEXT, PRIMARY KEY(scope, key));
        CREATE TRIGGER fail BEFORE INSERT ON settings WHEN NEW.key='thread-project-assignments'
        BEGIN SELECT RAISE(ABORT, 'assignment failed'); END`);
      const started = await service.taskStart({
        workspacePath: workspaceDir, title: "Parser", taskPacket: "Write parser", mode: "async",
      });
      expect(db.prepare("SELECT * FROM settings").all()).toEqual([]);
      expect(mockClient.activeDeltaTotal).toBe(1);
      expect(mockClient.threads.get(started.threadId)?.turns[0]?.id).toBe(started.turnId);
      mockClient.emitNotification("turn/completed", {
        threadId: started.threadId,
        turn: { id: started.turnId, status: "completed" },
      });
      await vi.waitFor(() => {
        expect(mockClient.unsubscribed).toEqual([started.threadId]);
        expect(mockClient.activeDeltaTotal).toBe(0);
      });
    } finally {
      db.close();
    }
  });

  it("binds workspace to Codex project idempotently, monitors drift/approvals, and releases writer lock on completion", async () => {
    const started = await service.taskStart({
      workspacePath: workspaceDir,
      title: "Implement cache",
      taskPacket: "Build an in-memory TTL cache in src/cache.ts",
      lockedDecisions: ["Use Map without external Redis"],
      scopeIn: ["src/cache.ts"],
      scopeOut: ["src/auth/"],
      mode: "async",
    });

    expect(started.deduplicated).toBe(false);
    expect(started.projectId).toBe("proj-1");
    expect(started.codexDeepLink).toBe(`codex://threads/${started.threadId}`);
    expect(mockClient.threads.get(started.threadId)?.name).toBe("[AGY][Exec] Implement cache");

    // Duplicate receipt while running returns existing thread without creating a second one
    const dup = await service.taskStart({
      workspacePath: workspaceDir,
      title: "Implement cache",
      taskPacket: "Build an in-memory TTL cache in src/cache.ts",
      lockedDecisions: ["Use Map without external Redis"],
      scopeIn: ["src/cache.ts"],
      scopeOut: ["src/auth/"],
      mode: "async",
    });
    expect(dup.deduplicated).toBe(true);
    expect(dup.threadId).toBe(started.threadId);

    // Simulate safe command approval (auto-accepted) + high-risk approval (queued)
    mockClient.emitServerRequest("req-safe", "item/commandExecution/requestApproval", {
      threadId: started.threadId,
      turnId: started.turnId,
      itemId: "item-safe",
      command: "npm test",
      cwd: fs.realpathSync(workspaceDir),
    });
    expect(mockClient.serverResponses.get("req-safe")).toEqual({ decision: "accept" });

    mockClient.emitServerRequest("req-risk", "item/commandExecution/requestApproval", {
      threadId: started.threadId,
      turnId: started.turnId,
      itemId: "item-risk",
      command: "git push --force origin main",
      cwd: fs.realpathSync(workspaceDir),
    });

    // Simulate out-of-scope file modification triggering scope_drift watchdog alert
    mockClient.emitNotification("item/completed", {
      threadId: started.threadId,
      item: {
        type: "fileChange",
        id: "fc-1",
        changes: [{ path: "src/auth/token.ts", kind: "modify" }],
      },
    });

    const st = await service.taskStatus({ threadId: started.threadId, waitSeconds: 0 });
    expect(st.status).toBe("waiting_approval");
    expect(st.pendingApprovals).toHaveLength(1);
    expect(st.pendingApprovals[0]?.riskLevel).toBe("high_risk_escalate");
    expect(st.watchdogAlerts.some((a) => a.code === "scope_drift")).toBe(true);

    // Monitor declines high-risk approval and steers Codex back in scope
    service.taskApprove({
      threadId: started.threadId,
      requestId: st.pendingApprovals[0]!.requestId,
      decision: "decline",
    });
    expect(mockClient.serverResponses.get("req-risk")).toEqual({ decision: "decline" });

    await service.taskSteer({
      threadId: started.threadId,
      expectedTurnId: started.turnId!,
      message: "Revert src/auth/token.ts and stay within src/cache.ts",
    });
    expect(mockClient.steered).toHaveLength(1);

    // Complete turn -> must auto-unsubscribe to release writer lock
    mockClient.emitNotification("item/completed", {
      threadId: started.threadId,
      item: { type: "agentMessage", id: "msg-1", text: "Done implementing src/cache.ts" },
    });
    mockClient.emitNotification("turn/completed", {
      threadId: started.threadId,
      turn: { id: started.turnId, status: "completed" },
    });

    await new Promise((r) => setTimeout(r, 10));
    expect(mockClient.unsubscribed).toContain(started.threadId);
    expect(mockClient.activeDeltaTotal).toBe(0);
  });

  it("detects human intervention made directly in Codex App when continuing a thread", async () => {
    const started = await service.taskStart({
      workspacePath: workspaceDir,
      title: "Fix bug",
      taskPacket: "Fix off-by-one",
      mode: "async",
    });

    mockClient.emitNotification("turn/completed", {
      threadId: started.threadId,
      turn: { id: started.turnId, status: "completed" },
    });

    // Simulate human typing an extra turn in Codex Desktop App
    mockClient.threads.get(started.threadId)?.turns.push({
      id: "human-turn-99",
      userText: "Please also export the helper function",
    });

    const instruction = "  Proceed with cleanup\n";
    const cont = await service.taskContinue({
      threadId: started.threadId,
      instruction,
      mode: "async",
    });

    expect(mockClient.threads.get(started.threadId)!.turns.at(-1)!.userText).toBe(instruction);
    expect(cont.humanIntervened).toBe(true);
    expect(cont.humanMessages).toContain("Please also export the helper function");
  });

  it("runs independent read-only review thread, tracks dismissals, and prevents P0 dismissal", async () => {
    const exec = await service.taskStart({
      workspacePath: workspaceDir,
      title: "Parser",
      taskPacket: "Write parser",
      mode: "async",
    });
    mockClient.emitNotification("turn/completed", {
      threadId: exec.threadId,
      turn: { id: exec.turnId, status: "completed" },
    });

    // Start independent review and simulate structured JSON response from Reviewer
    const reviewPromise = service.reviewStart({
      workspacePath: workspaceDir,
      title: "Parser",
      target: "uncommitted",
      specContext: "Must parse JSON cleanly",
      executorThreadId: exec.threadId,
    });

    // Wait one tick for review thread to register
    await new Promise((r) => setTimeout(r, 10));
    const reviewThread = Array.from(mockClient.threads.values()).find((t) =>
      t.name?.startsWith("[AGY][Review]"),
    );
    expect(reviewThread).toBeDefined();
    expect(reviewThread?.sandbox).toBe("read-only");
    expect(reviewThread?.projectId).toBe(exec.projectId);

    const reviewPayload = {
      verdict: "REQUEST_CHANGES",
      summary: "One P1 and one P0",
      spec_compliance: { passed: false, gaps: ["Missing empty check"] },
      findings: [
        {
          id: "F-01",
          severity: "P1",
          category: "correctness",
          file: "src/parser.ts",
          line: 14,
          evidence_type: "concrete_bug_trace",
          repro_or_trace: "Calling parse('') throws unhandled SyntaxError instead of returning error",
          introduced_by_fix: false,
          description: "Empty string throws unhandled SyntaxError",
          recommendation: "Return structured error on empty input",
        },
        {
          id: "F-02",
          severity: "P0",
          category: "security",
          file: "src/parser.ts",
          line: 30,
          evidence_type: "security_exploit",
          repro_or_trace: "Payload __proto__ pollutes Object.prototype during merge",
          introduced_by_fix: false,
          description: "Prototype pollution via unsanitized key merge",
          recommendation: "Skip __proto__ and constructor keys",
        },
      ],
      verification_notes: "Reviewed diff",
    };

    mockClient.emitNotification("item/completed", {
      threadId: reviewThread!.id,
      item: { type: "agentMessage", id: "rev-msg-1", text: JSON.stringify(reviewPayload) },
    });
    mockClient.emitNotification("turn/completed", {
      threadId: reviewThread!.id,
      turn: { id: "turn-x", status: "completed" },
    });

    const reviewRes = await reviewPromise;
    expect(reviewRes.evaluation.verdict).toBe("REQUEST_CHANGES");
    expect(reviewRes.evaluation.confirmedFindings).toHaveLength(2);

    const p1 = reviewRes.evaluation.confirmedFindings.find((f) => f.severity === "P1")!;
    const p0 = reviewRes.evaluation.confirmedFindings.find((f) => f.severity === "P0")!;

    // P0 cannot be unilaterally dismissed
    expect(() =>
      service.reviewDismiss({
        executorThreadId: exec.threadId,
        findingFingerprint: p0.fingerprint,
        rationale: "Ignore security",
      }),
    ).toThrow(/P0/);

    // P1 can be dismissed by Architect with rationale
    const dismissRes = service.reviewDismiss({
      executorThreadId: exec.threadId,
      findingFingerprint: p1.fingerprint,
      rationale: "Internal caller always validates non-empty string per D-1",
      lockedDecisionRef: "D-1",
    });
    expect(dismissRes.recorded).toBe(true);
    expect(dismissRes.dismissedP1Count).toBe(1);
  });
});
