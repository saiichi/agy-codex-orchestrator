#!/usr/bin/env node
import fs from "node:fs";
import { pathToFileURL } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { BridgeService } from "./bridge-service.js";
import { CodexAppServerClient } from "./codex/app-server-client.js";
import { loadConfig } from "./config.js";
import { SessionRegistry } from "./storage/registry.js";
import { ThreadMonitor } from "./workflow/monitor.js";

function jsonResult(data: unknown) {
  return {
    content: [
      {
        type: "text" as const,
        text: JSON.stringify(data, null, 2),
      },
    ],
  };
}

export function createMcpServer(service: BridgeService): McpServer {
  const server = new McpServer({
    name: "agy-codex-bridge",
    version: "0.1.0",
  });

  server.tool(
    "codex_workspace_ensure",
    "Normalize an AGY workspace path and idempotently ensure a matching Codex Project exists so Codex threads appear in the same workspace in Codex Desktop App.",
    {
      workspacePath: z.string().min(1),
      projectName: z.string().optional(),
      openInApp: z.boolean().optional(),
    },
    async (args) => jsonResult(await service.workspaceEnsure(args)),
  );

  server.tool(
    "codex_task_start",
    "Start a workspace-bound Codex Executor thread or an explicitly requested Monitor Mode thread, with optional worktree isolation.",
    {
      workspacePath: z.string().min(1),
      title: z.string().min(1),
      taskPacket: z.string().min(1),
      conversationContext: z.string().optional(),
      workflowMode: z.enum(["architect", "monitor"]).default("architect"),
      collaborationMode: z.enum(["plan", "default"]).optional(),
      lockedDecisions: z.array(z.string()).optional(),
      scopeIn: z.array(z.string()).optional(),
      scopeOut: z.array(z.string()).optional(),
      mode: z.enum(["async", "sync"]).default("async"),
      syncTimeoutSeconds: z.number().int().min(5).max(900).optional(),
      model: z.string().optional(),
      effort: z.string().optional(),
      sandbox: z.enum(["read-only", "workspace-write", "danger-full-access"]).optional(),
      approvalPolicy: z.enum(["untrusted", "on-request", "never"]).optional(),
      useWorktree: z.boolean().optional(),
      agyConversationId: z.string().optional(),
      allowDuplicate: z.boolean().optional(),
      forceNewThread: z.boolean().optional().describe(
        "Break the default 1-to-1 AGY conversation to Monitor thread binding. Set true only with explicit user authorization.",
      ),
      openInApp: z.boolean().optional(),
    },
    async (args) => jsonResult(await service.taskStart(args)),
  );

  server.tool(
    "codex_task_continue",
    "Continue an Executor or Monitor thread, optionally switching from plan to default for implementation. Checks for human intervention in Codex App.",
    {
      threadId: z.string().min(1),
      instruction: z.string().min(1),
      conversationContext: z.string().optional(),
      collaborationMode: z.enum(["plan", "default"]).optional(),
      model: z.string().optional(),
      isFixRound: z.boolean().optional(),
      mode: z.enum(["async", "sync"]).default("async"),
      syncTimeoutSeconds: z.number().int().min(5).max(900).optional(),
      effort: z.string().optional(),
    },
    async (args) => jsonResult(await service.taskContinue(args)),
  );

  server.tool(
    "codex_task_status",
    "Monitor a Codex thread via bounded long-poll. Returns incremental events, modified files, pending approvals, diff summary, and Watchdog alerts (scope drift, thrashing, stall, over-defense).",
    {
      threadId: z.string().min(1),
      sinceSeq: z.number().int().min(0).optional(),
      waitSeconds: z.number().int().min(0).max(60).optional(),
      includeDiff: z.boolean().optional(),
    },
    async (args) => jsonResult(await service.taskStatus(args)),
  );

  server.tool(
    "codex_task_wait",
    "Wait quietly for a turn to end, a user input request, a queued approval or timeout. Ordinary progress does not wake this call.",
    {
      threadId: z.string().min(1),
      waitSeconds: z.number().int().min(5).max(600).default(180),
      includeDiff: z.boolean().optional(),
    },
    async (args) => jsonResult(await service.taskWait(args)),
  );

  server.tool(
    "codex_task_respond_input",
    "Answer pending Codex questions by question ID or respond to an MCP elicitation with an action and optional content.",
    {
      threadId: z.string().min(1),
      requestId: z.string().min(1),
      answers: z.record(z.array(z.string())).optional(),
      elicitationAction: z.enum(["accept", "decline", "cancel"]).optional(),
      elicitationContent: z.unknown().optional(),
    },
    async (args) => jsonResult(service.taskRespondInput(args)),
  );

  server.tool(
    "codex_task_steer",
    "Inject a live mid-turn steering instruction into a running Codex turn (turn/steer) when monitoring detects drift or inefficiency.",
    {
      threadId: z.string().min(1),
      expectedTurnId: z.string().min(1),
      message: z.string().min(1),
    },
    async (args) => jsonResult(await service.taskSteer(args)),
  );

  server.tool(
    "codex_task_interrupt",
    "Gracefully interrupt a running Codex turn (turn/interrupt).",
    {
      threadId: z.string().min(1),
      turnId: z.string().optional(),
      reason: z.string().optional(),
    },
    async (args) => jsonResult(await service.taskInterrupt(args)),
  );

  server.tool(
    "codex_task_approve",
    "Resolve a pending command, file change or permissions approval from codex_task_status or codex_task_wait.",
    {
      threadId: z.string().min(1),
      requestId: z.string().min(1),
      decision: z.enum(["accept", "acceptForSession", "decline", "cancel"]),
    },
    async (args) => jsonResult(service.taskApprove(args)),
  );

  server.tool(
    "codex_review_start",
    "Start an independent read-only Codex Reviewer thread ([AGY][Review]) in the same workspace. Runs deterministic evidence-bar demotion, delta-only re-review enforcement, oscillation detection, and circuit-break arbitration.",
    {
      workspacePath: z.string().min(1),
      title: z.string().min(1),
      target: z.enum(["uncommitted", "baseBranch", "commit", "custom"]).default("uncommitted"),
      baseBranch: z.string().optional(),
      commitSha: z.string().optional(),
      customInstructions: z.string().optional(),
      specContext: z.string().min(1),
      lockedDecisions: z.array(z.string()).optional(),
      executorThreadId: z.string().optional(),
      round: z.number().int().min(1).optional(),
      model: z.string().optional(),
      effort: z.string().optional(),
      timeoutSeconds: z.number().int().min(10).max(900).optional(),
      agyConversationId: z.string().optional(),
    },
    async (args) => jsonResult(await service.reviewStart(args)),
  );

  server.tool(
    "codex_review_dismiss",
    "Record an Architect dismissal of a non-P0 finding in the monotonic issue ledger so Reviewer cannot re-raise it in subsequent rounds.",
    {
      executorThreadId: z.string().min(1),
      findingFingerprint: z.string().min(1),
      rationale: z.string().min(1),
      lockedDecisionRef: z.string().optional(),
    },
    async (args) => jsonResult(service.reviewDismiss(args)),
  );

  server.tool(
    "codex_thread_list",
    "List Codex threads linked to a workspace (AGY-managed registry by default, or live Codex App-Server threads).",
    {
      workspacePath: z.string().optional(),
      agyConversationId: z.string().optional(),
      agyOnly: z.boolean().optional(),
      limit: z.number().int().min(1).max(100).optional(),
    },
    async (args) => jsonResult(await service.threadList(args)),
  );

  server.tool(
    "codex_thread_release",
    "Explicitly release the active writer lock (thread/unsubscribe) for a Codex thread and optionally open it in Codex Desktop App.",
    {
      threadId: z.string().min(1),
      openInApp: z.boolean().optional(),
    },
    async (args) => jsonResult(await service.threadRelease(args)),
  );

  return server;
}

async function main(): Promise<void> {
  const config = loadConfig();
  const client = new CodexAppServerClient(config);
  const registry = new SessionRegistry(config.dataDir);
  const monitor = new ThreadMonitor(client, registry, config);
  const service = new BridgeService({ config, client, registry, monitor });
  const server = createMcpServer(service);

  const shutdown = async () => {
    monitor.dispose();
    await client.close();
    process.exit(0);
  };
  process.once("SIGINT", () => void shutdown());
  process.once("SIGTERM", () => void shutdown());

  const transport = new StdioServerTransport();
  await server.connect(transport);
}

const isDirectExecution = (() => {
  if (!process.argv[1]) return false;
  try {
    return pathToFileURL(fs.realpathSync(process.argv[1])).href === import.meta.url;
  } catch {
    return false;
  }
})();

if (isDirectExecution) {
  main().catch((err) => {
    console.error("[agy-codex-bridge] Fatal error:", err);
    process.exit(1);
  });
}
