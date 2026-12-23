import crypto from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";

export type DesktopSyncResult =
  | { synced: false; reason: "global_state_db_not_found" | "settings_table_missing" | "sqlite_unavailable" }
  | { synced: false; reason: "sync_failed"; error: string }
  | { synced: true; legacyProjectId: string; createdLocalProject: boolean; threadAssigned: boolean };

interface LocalProject {
  id: string;
  name: string;
  rootPaths: string[];
  createdAt: number;
  updatedAt: number;
}

export function resolveCodexHome(env: NodeJS.ProcessEnv = process.env): string {
  return env.CODEX_HOME?.trim() || path.join(os.homedir(), ".codex");
}

export function safeRealpath(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

interface DesktopSyncParams {
  codexHome?: string;
  workspacePath: string;
  projectName: string;
  appServerProjectId: string;
  threadId?: string;
}

export function syncCodexDesktopProjectIndex(params: DesktopSyncParams): DesktopSyncResult {
  const codexHome = params.codexHome ?? resolveCodexHome();
  const dbPath = path.join(codexHome, ".codex-global-state.sqlite");
  if (!fs.existsSync(dbPath)) return { synced: false, reason: "global_state_db_not_found" };

  let sqlite: typeof import("node:sqlite");
  try {
    sqlite = createRequire(import.meta.url)("node:sqlite");
  } catch {
    return { synced: false, reason: "sqlite_unavailable" };
  }

  try {
    return updateIndex(new sqlite.DatabaseSync(dbPath), codexHome, params);
  } catch (error) {
    return { synced: false, reason: "sync_failed", error: String(error) };
  }
}

function updateIndex(
  db: import("node:sqlite").DatabaseSync,
  codexHome: string,
  { workspacePath, projectName, appServerProjectId, threadId }: DesktopSyncParams,
): DesktopSyncResult {
  try {
    db.exec("PRAGMA busy_timeout = 5000; BEGIN IMMEDIATE");
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='settings'").get()) {
      db.exec("COMMIT");
      return { synced: false, reason: "settings_table_missing" };
    }

    const select = db.prepare("SELECT value FROM settings WHERE scope='global' AND key=?");
    const upsert = db.prepare(
      "INSERT INTO settings(scope, key, value) VALUES ('global', ?, ?) " +
      "ON CONFLICT(scope, key) DO UPDATE SET value=excluded.value",
    );
    function read<T>(key: string, fallback: T): T {
      const row = select.get(key);
      return row ? JSON.parse(row.value as string) : fallback;
    }
    function write(key: string, value: unknown): void {
      upsert.run(key, JSON.stringify(value));
    }

    const projects = read<Record<string, LocalProject>>("local-projects", {});
    const hostKey = "app-server-project-id-by-legacy-project-id-by-host";
    const byHost = read<Record<string, Record<string, string>>>(hostKey, {});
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
      const order = read<string[]>("project-order", []);
      if (!order.includes(legacyProjectId)) write("project-order", [legacyProjectId, ...order]);
    }

    mapping[legacyProjectId] = appServerProjectId;
    write(hostKey, byHost);
    if (threadId) {
      const assignments = read<Record<string, unknown>>("thread-project-assignments", {});
      assignments[threadId] = { projectKind: "local", projectId: legacyProjectId };
      write("thread-project-assignments", assignments);
      const hosts = read<Record<string, string>>("thread-project-membership-host-ids", {});
      hosts[threadId] = "local";
      write("thread-project-membership-host-ids", hosts);
      const projectless = read<unknown>("projectless-thread-ids", []);
      if (Array.isArray(projectless) && projectless.includes(threadId)) {
        write("projectless-thread-ids", projectless.filter((id) => id !== threadId));
      }
    }

    db.exec("COMMIT");
    return { synced: true, legacyProjectId, createdLocalProject: !existing, threadAssigned: Boolean(threadId) };
  } catch (error) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw error;
  } finally {
    db.close();
  }
}
