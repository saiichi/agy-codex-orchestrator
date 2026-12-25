import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CodexAppServerClient, type NotificationHandler } from "../src/codex/app-server-client.js";
import type { ModeKind } from "../src/codex/protocol.js";
import { loadConfig } from "../src/config.js";
import { SessionRegistry, type ThreadRole } from "../src/storage/registry.js";
import { ThreadMonitor } from "../src/workflow/monitor.js";

describe("Monitor Mode attention and per-turn watchdogs", () => {
  const threadId = "thread";
  let workspacePath: string;
  let monitor: ThreadMonitor;
  let client: CodexAppServerClient;
  let registry: SessionRegistry;
  let config: ReturnType<typeof loadConfig>;
  let emit: NotificationHandler;

  beforeEach(() => {
    workspacePath = fs.mkdtempSync(path.join(os.tmpdir(), "agy-monitor-"));
    config = loadConfig({ AGY_CODEX_DATA_DIR: workspacePath });
    client = new CodexAppServerClient(config);
    registry = new SessionRegistry(workspacePath);
    const notifications = vi.spyOn(client, "onNotification");
    vi.spyOn(client, "threadUnsubscribe").mockResolvedValue({ status: "unsubscribed" });
    monitor = new ThreadMonitor(client, registry, config);
    emit = notifications.mock.calls[0]![0];
  });

  afterEach(() => {
    monitor.dispose();
    fs.rmSync(workspacePath, { recursive: true, force: true });
    vi.useRealTimers();
  });

  function start(collaborationMode: ModeKind = "default") {
    monitor.registerActiveTurn({ threadId, workspacePath, turnId: "turn", collaborationMode });
  }

  function item(type: string, data: Record<string, unknown>) {
    emit("item/completed", { threadId, item: { id: "item", type, ...data } });
  }

  function finish(status = "completed") {
    emit("turn/completed", { threadId, turn: { id: "turn", status } });
    return monitor.getStatus(threadId).watchdogAlerts.map((a) => a.code);
  }

  function persistThread(role: ThreadRole, status: string) {
    const now = new Date().toISOString();
    registry.upsertThread({
      threadId, workspacePath, projectId: "project", role, title: "Task", status,
      lastKnownTurnCount: 0, fixRounds: 0, reviewRounds: 0, dismissedP1Count: 0,
      diffHashes: [], lockedDecisions: [], scopeIn: [], scopeOut: [], issueLedger: {},
      createdAt: now, updatedAt: now,
    });
  }

  it.each([
    ["monitor", true, true],
    ["monitor", false, false],
    ["executor", true, false],
    ["reviewer", true, false],
  ] as const)("handles %s completion with monitorHoldLock=%s", (role, holdLock, retained) => {
    config.monitorHoldLock = holdLock;
    persistThread(role, "running");
    client.retainThread(threadId);
    const retain = vi.spyOn(client, "retainThread");
    const release = vi.spyOn(client, "releaseRetainedThread");
    start();
    finish();
    expect(retain).not.toHaveBeenCalled();
    expect(client.isThreadRetained(threadId)).toBe(retained);
    expect(release.mock.calls).toEqual(retained ? [] : [[threadId]]);
    expect(vi.mocked(client.threadUnsubscribe).mock.calls).toEqual(retained ? [] : [[{ threadId }]]);
  });

  it.each(["running", "waiting_input", "waiting_approval", "completed", "failed", "interrupted"])(
    "distinguishes persisted %s from a live subscription after restart",
    async (status) => {
      persistThread("monitor", status);
      monitor.dispose();
      monitor = new ThreadMonitor(new CodexAppServerClient(config), new SessionRegistry(workspacePath), config);
      const waiting = monitor.waitForAttention(threadId);
      if (["completed", "failed", "interrupted"].includes(status)) {
        await expect(waiting).resolves.toMatchObject({ status, wakeReason: `turn_${status}` });
      } else {
        await expect(waiting).rejects.toThrow(
          new RegExp(`no live monitor subscription.*persisted status=${status}.*codex_task_continue.*Codex Desktop App`, "i"),
        );
      }
    },
  );

  it("times out after 180s without progress wakeups and removes the timer", async () => {
    vi.useFakeTimers();
    start();
    const waiting = monitor.waitForAttention(threadId);
    await vi.advanceTimersByTimeAsync(179999);
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(await waiting).toMatchObject({ wakeReason: "timeout", watchdogAlerts: [{ code: "stall" }] });
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["completed", "failed", "interrupted"])("wakes current and subsequent waiters on %s", async (status) => {
    start();
    const waiting = monitor.waitForAttention(threadId);
    finish(status);
    const expected = { status, wakeReason: `turn_${status}` };
    expect(await waiting).toMatchObject(expected);
    expect(await monitor.waitForAttention(threadId)).toMatchObject(expected);
  }, 3000);

  it("counts silent catches and added try blocks separately without accumulating duplicate diffs", () => {
    start();
    const diff = [
      "+try {", "+} catch (err) { throw err; }",
      "+  try {", "+  } catch {", "+    // ignore", "+    return null;", "+  }",
      "+try {", "+} catch (e) { console.error(e); }", "-catch {}",
    ].join("\n");
    emit("turn/diff/updated", { threadId, diff });
    emit("turn/diff/updated", { threadId, diff });
    expect(monitor.getStatus(threadId).watchdogAlerts).toEqual([]);
    emit("turn/diff/updated", { threadId, diff: diff + "\n+catch (err) { /* ignore */ }" });
    expect(finish()).toEqual(["over_defense_signal"]);
    start();
    expect(monitor.getStatus(threadId).watchdogAlerts).toEqual([]);
    emit("turn/diff/updated", { threadId, diff: "+  try {\n".repeat(4) });
    expect(finish()).toEqual(["over_defense_signal"]);
  });

  it.each([
    "Should I proceed with the changes?",
    "Would you like me to run the tests?",
    "是否需要我继续修改文件？",
    "要我跑测试吗？",
  ])("flags permission-seeking stops without edits: %s", (text) => {
    start();
    item("agentMessage", { text });
    expect(finish()).toEqual(["defensive_hesitation"]);
    start();
    item("fileChange", { changes: [{ path: "src/file.ts" }] });
    item("commandExecution", { command: "npm test", exitCode: 0 });
    item("agentMessage", { text });
    expect(finish()).toEqual([]);
  });

  it("exempts plans and resets questions, file changes, messages and command history between turns", () => {
    const questions = [{ title: "Which format?", options: ["JSON", "CSV"] }];
    start("plan");
    item("agentMessage", { text: "Should I proceed?", questions });
    expect(finish()).toEqual([]);
    start();
    item("fileChange", { changes: [{ path: "src/file.ts" }] });
    item("commandExecution", { command: "pytest", exitCode: 0 });
    item("agentMessage", { text: "Choice", questions });
    expect(finish()).toEqual(["defensive_hesitation"]);
    expect(monitor.getStatus(threadId).asyncQuestions).toEqual(questions);
    start();
    const snapshot = monitor.getStatus(threadId);
    expect(snapshot.executedCommands).toEqual([]);
    expect(snapshot.modifiedFiles).toEqual(["src/file.ts"]);
    expect(snapshot.asyncQuestions).toBeUndefined();
    expect(snapshot.lastMessage).toBeUndefined();
    expect(finish()).toEqual([]);
  });

  it.each([
    { status: "declined", exitCode: null },
    { status: "declined", exitCode: 0 },
    { status: "completed", exitCode: undefined },
  ])("rejects incomplete verification with $status and exit $exitCode", ({ status, exitCode }) => {
    start();
    item("fileChange", { changes: [{ path: "src/main.ts" }] });
    item("commandExecution", { command: "npm test", status, exitCode });
    expect(monitor.getStatus(threadId).executedCommands).toEqual([
      { command: "npm test", status, exitCode: exitCode ?? null },
    ]);
    expect(finish()).toEqual(["unverified_completion"]);
  });

  it("requires fresh verification after each edit, including after a passing baseline", () => {
    start();
    item("commandExecution", { command: "npm test", status: "completed", exitCode: 0 });
    item("fileChange", { changes: [{ path: "src/main.ts" }] });
    expect(finish()).toEqual(["unverified_completion"]);
    start();
    item("fileChange", { changes: [{ path: "src/main.ts" }] });
    item("commandExecution", { command: "npm test", status: "completed", exitCode: 0 });
    item("fileChange", { changes: [{ path: "src/main.ts" }] });
    expect(finish()).toEqual(["unverified_completion"]);
  });

  it.each([
    { commands: [], unverified: true },
    { commands: [["echo npm test", 0], ["cat tests/test.ts", 0]], unverified: true },
    { commands: [["npm run build", 0], ["npm test", 1], ["git diff", 0]], unverified: true },
    { commands: [["npm test", 1], ["/bin/zsh -lc 'npm test'", 0]], unverified: false },
    { commands: [["npx tsc --noEmit", 0]], unverified: false },
    { commands: [["pnpm lint", 0]], unverified: false },
    { commands: [["go test ./...", 0]], unverified: false },
  ])("checks the last real verification command in $commands", ({ commands, unverified }) => {
    start();
    item("fileChange", { changes: [{ path: "src/main.ts" }] });
    for (const [command, exitCode] of commands) item("commandExecution", { command, exitCode });
    expect(monitor.getStatus(threadId).watchdogAlerts).toEqual([]);
    expect(finish()).toEqual(unverified ? ["unverified_completion"] : []);
  });
});
