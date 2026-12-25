import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export type ThreadRole = "executor" | "reviewer" | "monitor";
export type IssueStatus = "open" | "fixed" | "dismissed_by_architect";
export type FindingSeverity = "P0" | "P1" | "P2" | "NIT";

export interface LedgerEntry {
  fingerprint: string;
  id: string;
  severity: FindingSeverity;
  category: string;
  file: string;
  line: number | null;
  description: string;
  status: IssueStatus;
  firstRound: number;
  lastRound: number;
  occurrences: number;
  dismissRationale?: string;
  lockedDecisionRef?: string;
}

export interface ThreadRecord {
  threadId: string;
  workspacePath: string;
  projectId: string;
  role: ThreadRole;
  title: string;
  agyConversationId?: string;
  executorThreadId?: string;
  worktreePath?: string;
  receiptHash?: string;
  status: string;
  lastTurnId?: string;
  lastKnownTurnCount: number;
  fixRounds: number;
  reviewRounds: number;
  dismissedP1Count: number;
  diffHashes: string[];
  lockedDecisions: string[];
  scopeIn: string[];
  scopeOut: string[];
  issueLedger: Record<string, LedgerEntry>;
  createdAt: string;
  updatedAt: string;
}

export interface WorkspaceRecord {
  workspacePath: string;
  codexProjectId: string;
  projectName: string;
  lastSyncedAt: string;
}

export interface RegistrySnapshot {
  version: 1;
  workspaces: Record<string, WorkspaceRecord>;
  threads: Record<string, ThreadRecord>;
}

function emptySnapshot(): RegistrySnapshot {
  return {
    version: 1,
    workspaces: {},
    threads: {},
  };
}

export function computeReceiptHash(payload: unknown): string {
  return crypto
    .createHash("sha256")
    .update(JSON.stringify(payload))
    .digest("hex")
    .slice(0, 20);
}

export class SessionRegistry {
  private readonly filePath: string;
  private state: RegistrySnapshot;

  constructor(dataDir: string) {
    this.filePath = path.join(dataDir, "registry.json");
    this.state = this.loadFromDisk();
  }

  private loadFromDisk(): RegistrySnapshot {
    if (!fs.existsSync(this.filePath)) {
      return emptySnapshot();
    }
    const raw = fs.readFileSync(this.filePath, "utf8");
    const parsed = JSON.parse(raw) as Partial<RegistrySnapshot>;
    return {
      version: 1,
      workspaces: parsed.workspaces ?? {},
      threads: parsed.threads ?? {},
    };
  }

  private persist(): void {
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    const tmpPath = `${this.filePath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(this.state, null, 2), "utf8");
    fs.renameSync(tmpPath, this.filePath);
  }

  getWorkspace(workspacePath: string): WorkspaceRecord | undefined {
    return this.state.workspaces[workspacePath];
  }

  upsertWorkspace(record: WorkspaceRecord): void {
    this.state.workspaces[record.workspacePath] = record;
    this.persist();
  }

  getThread(threadId: string): ThreadRecord | undefined {
    return this.state.threads[threadId];
  }

  upsertThread(record: ThreadRecord): void {
    this.state.threads[record.threadId] = {
      ...record,
      updatedAt: new Date().toISOString(),
    };
    this.persist();
  }

  updateThread(
    threadId: string,
    updater: (current: ThreadRecord) => ThreadRecord,
  ): ThreadRecord | undefined {
    const current = this.state.threads[threadId];
    if (!current) return undefined;
    const next = {
      ...updater(current),
      updatedAt: new Date().toISOString(),
    };
    this.state.threads[threadId] = next;
    this.persist();
    return next;
  }

  findByReceiptHash(workspacePath: string, receiptHash: string): ThreadRecord | undefined {
    return Object.values(this.state.threads).find(
      (t) => t.workspacePath === workspacePath && t.receiptHash === receiptHash,
    );
  }

  findLatestThreadByConversation(
    workspacePath: string,
    agyConversationId: string,
    role?: ThreadRole,
  ): ThreadRecord | undefined {
    let latest: ThreadRecord | undefined;
    for (const t of Object.values(this.state.threads)) {
      if (t.workspacePath !== workspacePath || t.agyConversationId !== agyConversationId) continue;
      if (role !== undefined && t.role !== role) continue;
      if (!latest || t.updatedAt >= latest.updatedAt) latest = t;
    }
    return latest;
  }

  listThreads(workspacePath?: string, limit = 50, agyConversationId?: string): ThreadRecord[] {
    const rows = Object.values(this.state.threads).filter(
      (t) => (!workspacePath || t.workspacePath === workspacePath) &&
        (agyConversationId === undefined || t.agyConversationId === agyConversationId),
    );
    rows.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    return rows.slice(0, limit);
  }
}
