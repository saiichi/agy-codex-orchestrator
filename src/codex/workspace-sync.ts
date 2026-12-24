import { execFileSync, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { SessionRegistry } from "../storage/registry.js";
import type { CodexClient } from "./app-server-client.js";
import { safeRealpath, syncCodexDesktopProjectIndex } from "./desktop-project-sync.js";
import type { Project } from "./protocol.js";

export interface EnsureWorkspaceResult {
  workspacePath: string;
  codexProjectId: string;
  projectName: string;
  created: boolean;
  codexBin: string;
  userAgent?: string;
}

export function normalizeWorkspacePath(inputPath: string): string {
  const resolved = path.resolve(inputPath);
  if (!fs.existsSync(resolved)) {
    throw new Error(`Workspace path does not exist: ${resolved}`);
  }
  return fs.realpathSync(resolved);
}

export function codexDeepLink(threadId: string): string {
  return `codex://threads/${threadId}`;
}

export async function ensureWorkspaceProject(
  client: CodexClient,
  registry: SessionRegistry,
  rawWorkspacePath: string,
  options: { projectName?: string; openInApp?: boolean; codexHome?: string; syncDesktopIndex?: boolean } = {},
): Promise<EnsureWorkspaceResult> {
  const workspacePath = normalizeWorkspacePath(rawWorkspacePath);

  // Page through project/list to match exact workspace root
  const allProjects: Project[] = [];
  let cursor: string | null | undefined = null;
  for (let page = 0; page < 10; page += 1) {
    const res = await client.projectList({ limit: 100, cursor });
    allProjects.push(...(res.data ?? []));
    if (!res.nextCursor) break;
    cursor = res.nextCursor;
  }

  let matched = allProjects.find((p) =>
    (p.roots ?? []).some((root) => safeRealpath(root.path) === workspacePath),
  );
  let created = false;

  if (!matched) {
    const baseName = options.projectName?.trim() || path.basename(workspacePath);
    const idempotencyKey = `agy-ws:${crypto
      .createHash("sha256")
      .update(workspacePath)
      .digest("hex")
      .slice(0, 16)}`;
    const params = {
      name: baseName,
      roots: [{ path: workspacePath }],
      metadata: { managed_by: "agy-codex-orchestrator" },
      idempotencyKey,
    };
    const createRes = await client.projectCreate(params).catch((error: Error) => {
      if (!/idempotency key refers to deleted project/i.test(error.message)) throw error;
      return client.projectCreate({
        ...params,
        idempotencyKey: `${idempotencyKey}-${Date.now().toString(36)}-${crypto.randomBytes(2).toString("hex")}`,
      });
    });
    const projectObj = createRes.project ?? {
      id: createRes.id ?? "",
      name: createRes.name ?? baseName,
      roots: createRes.roots ?? [{ path: workspacePath }],
    };
    if (!projectObj.id) {
      throw new Error("codex project/create did not return a project id");
    }
    matched = projectObj;
    created = true;
  }

  registry.upsertWorkspace({
    workspacePath,
    codexProjectId: matched.id,
    projectName: matched.name,
    lastSyncedAt: new Date().toISOString(),
  });

  if (options.syncDesktopIndex) {
    syncCodexDesktopProjectIndex({
      codexHome: options.codexHome,
      workspacePath,
      projectName: matched.name,
      appServerProjectId: matched.id,
    });
  }

  const info = client.getServerInfo();

  if (options.openInApp) {
    launchCodexAppWorkspace(info.codexBin, workspacePath);
  }

  return {
    workspacePath,
    codexProjectId: matched.id,
    projectName: matched.name,
    created,
    codexBin: info.codexBin,
    userAgent: info.userAgent,
  };
}

export function launchCodexAppWorkspace(codexBin: string, workspacePath: string): void {
  const child = spawn(codexBin, ["app", workspacePath], {
    detached: true,
    stdio: "ignore",
  });
  child.unref();
}

export function openThreadInCodexApp(threadId: string): void {
  if (process.platform !== "darwin") return;
  const child = spawn("open", [codexDeepLink(threadId)], {
    detached: true,
    stdio: "ignore",
  });
  child.unref();
}

export interface GitDiffInfo {
  isGitRepo: boolean;
  changedFiles: string[];
  diffStat: string;
  diffHash: string;
}

export function inspectGitDiff(
  workspacePath: string,
  target: "uncommitted" | "baseBranch" | "commit" | "custom",
  ref?: string,
): GitDiffInfo {
  try {
    execFileSync("git", ["rev-parse", "--is-inside-work-tree"], {
      cwd: workspacePath,
      stdio: ["ignore", "pipe", "ignore"],
    });
  } catch {
    return { isGitRepo: false, changedFiles: [], diffStat: "", diffHash: "" };
  }

  try {
    let diffText = "";
    let filesText = "";
    let statText = "";

    if (target === "baseBranch" && ref) {
      diffText = execFileSync("git", ["diff", `${ref}...HEAD`], {
        cwd: workspacePath,
        encoding: "utf8",
        maxBuffer: 10 * 1024 * 1024,
      });
      filesText = execFileSync("git", ["diff", "--name-only", `${ref}...HEAD`], {
        cwd: workspacePath,
        encoding: "utf8",
      });
      statText = execFileSync("git", ["diff", "--stat", `${ref}...HEAD`], {
        cwd: workspacePath,
        encoding: "utf8",
      });
    } else if (target === "commit" && ref) {
      diffText = execFileSync("git", ["show", "--format=", ref], {
        cwd: workspacePath,
        encoding: "utf8",
        maxBuffer: 10 * 1024 * 1024,
      });
      filesText = execFileSync("git", ["diff-tree", "--no-commit-id", "--name-only", "-r", ref], {
        cwd: workspacePath,
        encoding: "utf8",
      });
      statText = execFileSync("git", ["show", "--stat", "--format=", ref], {
        cwd: workspacePath,
        encoding: "utf8",
      });
    } else {
      // Uncommitted: tracked diff + untracked files
      const trackedDiff = execFileSync("git", ["diff", "HEAD"], {
        cwd: workspacePath,
        encoding: "utf8",
        maxBuffer: 10 * 1024 * 1024,
      });
      const trackedFiles = execFileSync("git", ["diff", "--name-only", "HEAD"], {
        cwd: workspacePath,
        encoding: "utf8",
      });
      const untrackedFiles = execFileSync("git", ["ls-files", "--others", "--exclude-standard"], {
        cwd: workspacePath,
        encoding: "utf8",
      });
      statText = execFileSync("git", ["diff", "--stat", "HEAD"], {
        cwd: workspacePath,
        encoding: "utf8",
      });
      diffText = `${trackedDiff}\n${untrackedFiles}`;
      filesText = `${trackedFiles}\n${untrackedFiles}`;
    }

    const changedFiles = Array.from(
      new Set(
        filesText
          .split(/\r?\n/)
          .map((s) => s.trim())
          .filter(Boolean),
      ),
    );
    const diffHash = diffText.trim()
      ? crypto.createHash("sha256").update(diffText).digest("hex").slice(0, 16)
      : "";

    return {
      isGitRepo: true,
      changedFiles,
      diffStat: statText.trim(),
      diffHash,
    };
  } catch {
    // Handles brand-new git repo without HEAD commit yet
    try {
      const statusOut = execFileSync("git", ["status", "--porcelain"], {
        cwd: workspacePath,
        encoding: "utf8",
      });
      const changedFiles = statusOut
        .split(/\r?\n/)
        .map((line) => line.slice(3).trim())
        .filter(Boolean);
      const diffHash = statusOut.trim()
        ? crypto.createHash("sha256").update(statusOut).digest("hex").slice(0, 16)
        : "";
      return { isGitRepo: true, changedFiles, diffStat: statusOut.trim(), diffHash };
    } catch {
      return { isGitRepo: true, changedFiles: [], diffStat: "", diffHash: "" };
    }
  }
}

export function createIsolatedWorktree(workspacePath: string, slug: string): string {
  const safeSlug = slug
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32) || "task";
  const suffix = crypto.randomBytes(3).toString("hex");
  const repoName = path.basename(workspacePath);
  const worktreeBase = path.join(os.tmpdir(), "agy-codex-worktrees", repoName);
  fs.mkdirSync(worktreeBase, { recursive: true });
  const targetDir = path.join(worktreeBase, `${safeSlug}-${suffix}`);
  const branchName = `agy/${safeSlug}-${suffix}`;

  execFileSync("git", ["worktree", "add", "-b", branchName, targetDir, "HEAD"], {
    cwd: workspacePath,
    stdio: ["ignore", "pipe", "pipe"],
  });

  return fs.realpathSync(targetDir);
}
