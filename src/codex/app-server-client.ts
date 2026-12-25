import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import readline from "node:readline";
import type { BridgeConfig } from "../config.js";
import type {
  InitializeResponse,
  JsonRpcId,
  ProjectCreateParams,
  ProjectCreateResponse,
  ProjectListParams,
  ProjectListResponse,
  ReviewStartParams,
  ReviewStartResponse,
  ThreadItemsListParams,
  ThreadItemsListResponse,
  ThreadListParams,
  ThreadListResponse,
  ThreadMetadataUpdateParams,
  ThreadReadParams,
  ThreadReadResponse,
  ThreadResumeParams,
  ThreadResumeResponse,
  ThreadSetNameParams,
  ThreadStartParams,
  ThreadStartResponse,
  ThreadTurnsListParams,
  ThreadTurnsListResponse,
  ThreadUnsubscribeParams,
  ThreadUnsubscribeResponse,
  TurnInterruptParams,
  TurnStartParams,
  TurnStartResponse,
  TurnSteerParams,
  TurnSteerResponse,
} from "./protocol.js";

export type NotificationHandler = (method: string, params: unknown) => void;
export type ServerRequestHandler = (id: JsonRpcId, method: string, params: unknown) => void;

export interface CodexClient {
  onNotification(handler: NotificationHandler): () => void;
  onServerRequest(handler: ServerRequestHandler): () => void;
  respondToServerRequest(id: JsonRpcId, result: unknown): void;
  respondErrorToServerRequest(id: JsonRpcId, code: number, message: string): void;
  markTurnActive(delta: number): void;
  retainThread(threadId: string): void;
  isThreadRetained(threadId: string): boolean;
  releaseRetainedThread(threadId: string): void;
  getServerInfo(): { codexBin: string; userAgent?: string; running: boolean };
  close(): Promise<void>;

  projectList(params?: ProjectListParams): Promise<ProjectListResponse>;
  projectCreate(params: ProjectCreateParams): Promise<ProjectCreateResponse>;
  threadStart(params: ThreadStartParams): Promise<ThreadStartResponse>;
  threadResume(params: ThreadResumeParams): Promise<ThreadResumeResponse>;
  threadRead(params: ThreadReadParams): Promise<ThreadReadResponse>;
  threadTurnsList(params: ThreadTurnsListParams): Promise<ThreadTurnsListResponse>;
  threadItemsList(params: ThreadItemsListParams): Promise<ThreadItemsListResponse>;
  threadList(params?: ThreadListParams): Promise<ThreadListResponse>;
  threadSetName(params: ThreadSetNameParams): Promise<unknown>;
  threadMetadataUpdate(params: ThreadMetadataUpdateParams): Promise<unknown>;
  threadUnsubscribe(params: ThreadUnsubscribeParams): Promise<ThreadUnsubscribeResponse>;
  turnStart(params: TurnStartParams): Promise<TurnStartResponse>;
  turnSteer(params: TurnSteerParams): Promise<TurnSteerResponse>;
  turnInterrupt(params: TurnInterruptParams): Promise<unknown>;
  reviewStart(params: ReviewStartParams): Promise<ReviewStartResponse>;
}

interface PendingRpc {
  method: string;
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

export class CodexAppServerClient implements CodexClient {
  private readonly config: BridgeConfig;
  private proc: ChildProcessWithoutNullStreams | null = null;
  private startPromise: Promise<void> | null = null;
  private nextId = 1;
  private readonly pending = new Map<JsonRpcId, PendingRpc>();
  private readonly notificationHandlers = new Set<NotificationHandler>();
  private readonly serverRequestHandlers = new Set<ServerRequestHandler>();
  private activeTurns = 0;
  private readonly retainedThreads = new Set<string>();
  private idleTimer: NodeJS.Timeout | null = null;
  private userAgent: string | undefined;

  constructor(config: BridgeConfig) {
    this.config = config;
  }

  onNotification(handler: NotificationHandler): () => void {
    this.notificationHandlers.add(handler);
    return () => this.notificationHandlers.delete(handler);
  }

  onServerRequest(handler: ServerRequestHandler): () => void {
    this.serverRequestHandlers.add(handler);
    return () => this.serverRequestHandlers.delete(handler);
  }

  markTurnActive(delta: number): void {
    this.activeTurns = Math.max(0, this.activeTurns + delta);
    this.scheduleIdleRecycle();
  }

  retainThread(threadId: string): void {
    this.retainedThreads.add(threadId);
    this.scheduleIdleRecycle();
  }

  isThreadRetained(threadId: string): boolean {
    return this.retainedThreads.has(threadId);
  }

  releaseRetainedThread(threadId: string): void {
    this.retainedThreads.delete(threadId);
    this.scheduleIdleRecycle();
  }

  getServerInfo(): { codexBin: string; userAgent?: string; running: boolean } {
    return {
      codexBin: this.config.codexBin,
      userAgent: this.userAgent,
      running: this.proc !== null && !this.proc.killed,
    };
  }

  private scheduleIdleRecycle(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    if (this.activeTurns > 0 || !this.proc) {
      return;
    }
    const ttlMs = this.retainedThreads.size > 0
      ? Math.max(this.config.idleTtlMs, this.config.monitorIdleTtlMs)
      : this.config.idleTtlMs;
    this.idleTimer = setTimeout(() => {
      if (this.activeTurns === 0 && this.pending.size === 0) {
        void this.close();
      }
    }, ttlMs);
    this.idleTimer.unref();
  }

  private async ensureStarted(): Promise<void> {
    if (this.proc && !this.proc.killed && !this.startPromise) {
      return;
    }
    if (this.startPromise) {
      return this.startPromise;
    }
    this.startPromise = this.spawnAndInitialize();
    try {
      await this.startPromise;
    } finally {
      this.startPromise = null;
    }
  }

  private async spawnAndInitialize(): Promise<void> {
    const proc = spawn(this.config.codexBin, ["app-server", "--stdio"], {
      stdio: ["pipe", "pipe", "pipe"],
      env: process.env,
    });
    this.proc = proc;

    const rl = readline.createInterface({ input: proc.stdout });
    rl.on("line", (line) => this.handleLine(line));

    proc.stderr.on("data", () => {
      // Suppress stderr noise on stdout MCP channel; RPC errors surface explicitly.
    });

    proc.once("exit", (code, signal) => {
      if (this.proc === proc) {
        this.proc = null;
        this.retainedThreads.clear();
      }
      rl.close();
      const err = new Error(
        `codex app-server exited unexpectedly (code=${code ?? "null"}, signal=${signal ?? "null"})`,
      );
      for (const [id, entry] of this.pending.entries()) {
        clearTimeout(entry.timer);
        this.pending.delete(id);
        entry.reject(err);
      }
    });

    const initResult = (await this.sendRequestRaw("initialize", {
      clientInfo: {
        name: this.config.clientName,
        title: this.config.clientTitle,
        version: this.config.clientVersion,
      },
      capabilities: {
        experimentalApi: true,
      },
    })) as InitializeResponse;

    this.userAgent = initResult.userAgent;
    this.sendRaw({ jsonrpc: "2.0", method: "initialized", params: {} });
    this.scheduleIdleRecycle();
  }

  private handleLine(line: string): void {
    const trimmed = line.trim();
    if (!trimmed) return;

    let msg: {
      id?: JsonRpcId;
      method?: string;
      params?: unknown;
      result?: unknown;
      error?: { code: number; message: string; data?: unknown };
    };
    try {
      msg = JSON.parse(trimmed);
    } catch {
      return;
    }

    if (msg.id !== undefined && msg.method === undefined) {
      const entry = this.pending.get(msg.id);
      if (!entry) return;
      this.pending.delete(msg.id);
      clearTimeout(entry.timer);
      if (msg.error) {
        entry.reject(
          new Error(`codex RPC ${entry.method} error (${msg.error.code}): ${msg.error.message}`),
        );
      } else {
        entry.resolve(msg.result);
      }
      this.scheduleIdleRecycle();
      return;
    }

    if (msg.method && msg.id !== undefined) {
      if (this.serverRequestHandlers.size === 0) {
        this.respondToServerRequest(msg.id, { decision: "decline" });
        return;
      }
      for (const handler of this.serverRequestHandlers) {
        handler(msg.id, msg.method, msg.params);
      }
      return;
    }

    if (msg.method) {
      for (const handler of this.notificationHandlers) {
        handler(msg.method, msg.params);
      }
    }
  }

  private sendRaw(payload: unknown): void {
    if (!this.proc || this.proc.killed || !this.proc.stdin.writable) {
      throw new Error("codex app-server process is not running");
    }
    this.proc.stdin.write(`${JSON.stringify(payload)}\n`);
  }

  private sendRequestRaw(method: string, params?: unknown): Promise<unknown> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`codex RPC ${method} timed out after ${this.config.rpcTimeoutMs}ms`));
      }, this.config.rpcTimeoutMs);
      this.pending.set(id, { method, resolve, reject, timer });
      try {
        this.sendRaw({ jsonrpc: "2.0", id, method, params });
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  private async request<T>(method: string, params?: unknown): Promise<T> {
    await this.ensureStarted();
    const res = await this.sendRequestRaw(method, params);
    this.scheduleIdleRecycle();
    return res as T;
  }

  respondToServerRequest(id: JsonRpcId, result: unknown): void {
    if (!this.proc || this.proc.killed) return;
    this.sendRaw({ jsonrpc: "2.0", id, result });
  }

  respondErrorToServerRequest(id: JsonRpcId, code: number, message: string): void {
    if (!this.proc || this.proc.killed) return;
    this.sendRaw({ jsonrpc: "2.0", id, error: { code, message } });
  }

  async close(): Promise<void> {
    this.retainedThreads.clear();
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    const proc = this.proc;
    this.proc = null;
    if (!proc || proc.killed) return;

    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        proc.kill("SIGTERM");
        resolve();
      }, 2000);
      proc.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
      proc.stdin.end();
    });
  }

  projectList(params: ProjectListParams = { limit: 100 }): Promise<ProjectListResponse> {
    return this.request<ProjectListResponse>("project/list", params);
  }

  projectCreate(params: ProjectCreateParams): Promise<ProjectCreateResponse> {
    return this.request<ProjectCreateResponse>("project/create", params);
  }

  threadStart(params: ThreadStartParams): Promise<ThreadStartResponse> {
    return this.request<ThreadStartResponse>("thread/start", params);
  }

  threadResume(params: ThreadResumeParams): Promise<ThreadResumeResponse> {
    return this.request<ThreadResumeResponse>("thread/resume", params);
  }

  threadRead(params: ThreadReadParams): Promise<ThreadReadResponse> {
    return this.request<ThreadReadResponse>("thread/read", params);
  }

  threadTurnsList(params: ThreadTurnsListParams): Promise<ThreadTurnsListResponse> {
    return this.request<ThreadTurnsListResponse>("thread/turns/list", params);
  }

  threadItemsList(params: ThreadItemsListParams): Promise<ThreadItemsListResponse> {
    return this.request<ThreadItemsListResponse>("thread/items/list", params);
  }

  threadList(params: ThreadListParams = {}): Promise<ThreadListResponse> {
    return this.request<ThreadListResponse>("thread/list", params);
  }

  threadSetName(params: ThreadSetNameParams): Promise<unknown> {
    return this.request("thread/name/set", params);
  }

  threadMetadataUpdate(params: ThreadMetadataUpdateParams): Promise<unknown> {
    return this.request("thread/metadata/update", params);
  }

  threadUnsubscribe(params: ThreadUnsubscribeParams): Promise<ThreadUnsubscribeResponse> {
    return this.request<ThreadUnsubscribeResponse>("thread/unsubscribe", params);
  }

  turnStart(params: TurnStartParams): Promise<TurnStartResponse> {
    return this.request<TurnStartResponse>("turn/start", params);
  }

  turnSteer(params: TurnSteerParams): Promise<TurnSteerResponse> {
    return this.request<TurnSteerResponse>("turn/steer", params);
  }

  turnInterrupt(params: TurnInterruptParams): Promise<unknown> {
    return this.request("turn/interrupt", params);
  }

  reviewStart(params: ReviewStartParams): Promise<ReviewStartResponse> {
    return this.request<ReviewStartResponse>("review/start", params);
  }
}
