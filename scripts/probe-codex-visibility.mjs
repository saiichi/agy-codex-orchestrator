#!/usr/bin/env node
/**
 * Phase 0 Visibility Probe:
 * Verifies official `codex app-server --stdio` project binding, thread creation,
 * naming, read-only turn execution, and writer-lock release (`thread/unsubscribe`).
 */
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";

const DEFAULT_BUNDLED_CODEX =
  "/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex";

function resolveCodexBin() {
  if (process.env.AGY_CODEX_BIN && fs.existsSync(process.env.AGY_CODEX_BIN)) {
    return process.env.AGY_CODEX_BIN;
  }
  if (fs.existsSync(DEFAULT_BUNDLED_CODEX)) {
    return DEFAULT_BUNDLED_CODEX;
  }
  return "codex";
}

function parseArgs(argv) {
  const args = {
    workspace: process.cwd(),
    clientName: "agy-codex-orchestrator",
    title: "[AGY][Probe] Workspace Visibility Check",
    openInApp: false,
    skipTurn: false,
  };
  for (let i = 2; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--workspace" && argv[i + 1]) {
      args.workspace = argv[++i];
    } else if (token === "--client-name" && argv[i + 1]) {
      args.clientName = argv[++i];
    } else if (token === "--title" && argv[i + 1]) {
      args.title = argv[++i];
    } else if (token === "--assign-existing") {
      const threadId = argv[++i];
      const projectId = argv[++i];
      if (!threadId || !projectId || threadId.startsWith("--") || projectId.startsWith("--")) {
        throw new Error("Expected --assign-existing <threadId> <projectId>");
      }
      args.existing = { threadId, projectId };
    } else if (token === "--open") {
      args.openInApp = true;
    } else if (token === "--skip-turn") {
      args.skipTurn = true;
    }
  }
  return args;
}

class SimpleAppServerClient {
  constructor(codexBin) {
    this.codexBin = codexBin;
    this.nextId = 1;
    this.pending = new Map();
    this.notificationListeners = [];
    this.proc = spawn(codexBin, ["app-server", "--stdio"], {
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.stderrLines = [];

    this.proc.stderr.on("data", (chunk) => {
      const text = chunk.toString("utf8").trim();
      if (text) this.stderrLines.push(text);
    });

    const rl = readline.createInterface({ input: this.proc.stdout });
    rl.on("line", (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let msg;
      try {
        msg = JSON.parse(trimmed);
      } catch {
        return;
      }

      if (msg.id !== undefined && msg.method === undefined) {
        const entry = this.pending.get(msg.id);
        if (!entry) return;
        this.pending.delete(msg.id);
        if (msg.error) {
          entry.reject(new Error(`RPC ${entry.method} failed: ${JSON.stringify(msg.error)}`));
        } else {
          entry.resolve(msg.result);
        }
        return;
      }

      if (msg.method && msg.id !== undefined) {
        // Server request (e.g. approval) - decline safely in read-only probe
        this.sendRaw({
          jsonrpc: "2.0",
          id: msg.id,
          result: { decision: "decline" },
        });
        return;
      }

      if (msg.method) {
        for (const listener of this.notificationListeners) {
          listener(msg.method, msg.params);
        }
      }
    });
  }

  sendRaw(payload) {
    this.proc.stdin.write(`${JSON.stringify(payload)}\n`);
  }

  request(method, params) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`RPC timeout for ${method}`));
      }, 60_000);
      this.pending.set(id, {
        method,
        resolve: (val) => {
          clearTimeout(timer);
          resolve(val);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });
      this.sendRaw({ jsonrpc: "2.0", id, method, params });
    });
  }

  notify(method, params) {
    this.sendRaw({ jsonrpc: "2.0", method, params });
  }

  onNotification(fn) {
    this.notificationListeners.push(fn);
  }

  async close() {
    this.proc.stdin.end();
    await new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.proc.kill("SIGTERM");
        resolve();
      }, 2000);
      this.proc.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }
}

function safeRealpath(p) {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

// Keep the probe runnable before build and aligned with desktop-project-sync.ts.
function syncDesktopProjectIndex(workspacePath, projectName, appServerProjectId, threadId) {
  if (process.env.AGY_CODEX_SYNC_DESKTOP_INDEX === "false") {
    return { synced: false, reason: "sync_disabled" };
  }
  const codexHome = process.env.CODEX_HOME?.trim() || path.join(os.homedir(), ".codex");
  const dbPath = path.join(codexHome, ".codex-global-state.sqlite");
  if (!fs.existsSync(dbPath)) return { synced: false, reason: "global_state_db_not_found" };

  let sqlite;
  try {
    sqlite = createRequire(import.meta.url)("node:sqlite");
  } catch {
    return { synced: false, reason: "sqlite_unavailable" };
  }

  let db;
  let inTransaction = false;
  try {
    db = new sqlite.DatabaseSync(dbPath);
    db.exec("PRAGMA busy_timeout = 5000; BEGIN IMMEDIATE");
    inTransaction = true;
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='settings'").get()) {
      db.exec("COMMIT");
      return { synced: false, reason: "settings_table_missing" };
    }

    const select = db.prepare("SELECT value FROM settings WHERE scope='global' AND key=?");
    const upsert = db.prepare(
      "INSERT INTO settings(scope, key, value) VALUES ('global', ?, ?) " +
      "ON CONFLICT(scope, key) DO UPDATE SET value=excluded.value",
    );
    function read(key, fallback) {
      const row = select.get(key);
      return row ? JSON.parse(row.value) : fallback;
    }
    function write(key, value) {
      upsert.run(key, JSON.stringify(value));
    }

    const projects = read("local-projects", {});
    const hostKey = "app-server-project-id-by-legacy-project-id-by-host";
    const byHost = read(hostKey, {});
    const mapping = (byHost[`local:${codexHome}`] ??= {});
    const root = safeRealpath(workspacePath);
    const existing = Object.values(projects).find((project) =>
      project.rootPaths.some((p) => safeRealpath(p) === root),
    ) ?? Object.values(projects).find((project) => mapping[project.id] === appServerProjectId);

    const legacyProjectId = existing?.id ?? crypto.randomUUID();
    if (!existing) {
      const now = Date.now();
      projects[legacyProjectId] = {
        id: legacyProjectId, name: projectName, rootPaths: [workspacePath], createdAt: now, updatedAt: now,
      };
      write("local-projects", projects);
      const order = read("project-order", []);
      if (!order.includes(legacyProjectId)) write("project-order", [legacyProjectId, ...order]);
    }

    mapping[legacyProjectId] = appServerProjectId;
    write(hostKey, byHost);
    if (threadId) {
      const assignments = read("thread-project-assignments", {});
      assignments[threadId] = { projectKind: "local", projectId: legacyProjectId };
      write("thread-project-assignments", assignments);
      const hosts = read("thread-project-membership-host-ids", {});
      hosts[threadId] = "local";
      write("thread-project-membership-host-ids", hosts);
      const projectless = read("projectless-thread-ids", []);
      if (Array.isArray(projectless) && projectless.includes(threadId)) {
        write("projectless-thread-ids", projectless.filter((id) => id !== threadId));
      }
    }

    db.exec("COMMIT");
    return { synced: true, legacyProjectId, createdLocalProject: !existing, threadAssigned: Boolean(threadId) };
  } catch (error) {
    if (inTransaction) db.exec("ROLLBACK");
    return { synced: false, reason: "sync_failed", error: String(error) };
  } finally {
    db?.close();
  }
}

async function main() {
  const args = parseArgs(process.argv);
  const codexBin = resolveCodexBin();
  const workspacePath = fs.realpathSync(args.workspace);
  const projectName = path.basename(workspacePath);

  if (args.existing) {
    const result = syncDesktopProjectIndex(
      workspacePath, projectName, args.existing.projectId, args.existing.threadId,
    );
    console.log("[Probe] desktop index:", JSON.stringify(result));
    return;
  }

  const idempotencyKey = `agy-ws:${crypto.createHash("sha256").update(workspacePath).digest("hex").slice(0, 16)}`;

  console.log(`[Probe] codexBin: ${codexBin}`);
  console.log(`[Probe] workspacePath: ${workspacePath}`);
  console.log(`[Probe] clientInfo.name: ${args.clientName}`);

  const client = new SimpleAppServerClient(codexBin);
  try {
    const initRes = await client.request("initialize", {
      clientInfo: {
        name: args.clientName,
        title: "AGY Codex Orchestrator",
        version: "0.1.0",
      },
      capabilities: {
        experimentalApi: true,
      },
    });
    client.notify("initialized", {});
    console.log("[Probe] initialized:", JSON.stringify(initRes));

    // 1. Resolve or create project
    const projList = await client.request("project/list", { limit: 100 });
    let matchedProject = (projList.data || []).find((p) =>
      (p.roots || []).some((r) => {
        try {
          return fs.realpathSync(r.path) === workspacePath;
        } catch {
          return r.path === workspacePath;
        }
      }),
    );

    let createdProject = false;
    if (!matchedProject) {
      const created = await client.request("project/create", {
        name: projectName,
        roots: [{ path: workspacePath }],
        metadata: { managed_by: "agy-codex-orchestrator" },
        idempotencyKey,
      });
      matchedProject = created.project || created;
      createdProject = true;
    }
    const projectId = matchedProject.id;
    console.log(
      `[Probe] project resolved: id=${projectId}, name=${matchedProject.name}, created=${createdProject}`,
    );

    // 2. Start durable thread bound to workspace & project
    const threadRes = await client.request("thread/start", {
      cwd: workspacePath,
      projectId,
      threadSource: "user",
      ephemeral: false,
      sandbox: "read-only",
      approvalPolicy: "never",
    });
    const threadId = threadRes.thread.id;
    console.log(
      `[Probe] thread started: id=${threadId}, projectId=${threadRes.thread.projectId}, source=${JSON.stringify(threadRes.thread.source)}`,
    );

    const result = syncDesktopProjectIndex(workspacePath, matchedProject.name, projectId, threadId);
    console.log("[Probe] desktop index:", JSON.stringify(result));

    // 3. Name the thread
    await client.request("thread/name/set", {
      threadId,
      name: args.title,
    });
    console.log(`[Probe] thread named: ${args.title}`);

    // 4. Execute a tiny read-only turn
    if (!args.skipTurn) {
      let lastAgentText = "";
      const completedPromise = new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("Turn timed out after 120s")), 120_000);
        client.onNotification((method, params) => {
          if (method === "item/completed" && params?.item?.type === "agentMessage") {
            lastAgentText = params.item.text || lastAgentText;
          }
          if (method === "turn/completed" && params?.threadId === threadId) {
            clearTimeout(timer);
            resolve(params.turn);
          }
        });
      });

      const turnRes = await client.request("turn/start", {
        threadId,
        input: [
          {
            type: "text",
            text: "Phase 0 visibility probe from AGY Codex Orchestrator. Reply with one concise sentence confirming you see SPEC.md in this workspace. Do not edit any files.",
          },
        ],
        effort: "low",
      });
      console.log(`[Probe] turn started: turnId=${turnRes.turn.id}`);

      const finalTurn = await completedPromise;
      console.log(`[Probe] turn completed: status=${finalTurn.status}`);
      console.log(`[Probe] agent response: ${lastAgentText}`);
    }

    // 5. Release writer lock so Codex Desktop App can take over cleanly
    const unsubRes = await client.request("thread/unsubscribe", { threadId });
    console.log("[Probe] thread/unsubscribe:", JSON.stringify(unsubRes));

    // 6. Verify thread/read works after unsubscribe
    const readRes = await client.request("thread/read", {
      threadId,
      includeTurns: false,
    });
    console.log(
      `[Probe] thread/read verified: id=${readRes.thread.id}, name=${readRes.thread.name}, projectId=${readRes.thread.projectId}, cwd=${readRes.thread.cwd}`,
    );

    console.log("");
    console.log("=== PROBE SUMMARY ===");
    console.log(`Workspace : ${workspacePath}`);
    console.log(`Project ID: ${projectId}`);
    console.log(`Thread ID : ${threadId}`);
    console.log(`Deep Link : codex://threads/${threadId}`);
  } finally {
    await client.close();
  }
}

main().catch((err) => {
  console.error("[Probe] FAILED:", err);
  process.exit(1);
});
