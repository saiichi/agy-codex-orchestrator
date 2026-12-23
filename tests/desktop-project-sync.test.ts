import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, onTestFinished } from "vitest";
import { syncCodexDesktopProjectIndex } from "../src/codex/desktop-project-sync.js";

describe("Desktop project index", () => {
  let codexHome: string;
  let dbPath: string;
  let db: DatabaseSync;
  const hostKey = "app-server-project-id-by-legacy-project-id-by-host";

  beforeEach(() => {
    codexHome = fs.mkdtempSync(path.join(os.tmpdir(), "agy-desktop-"));
    dbPath = path.join(codexHome, ".codex-global-state.sqlite");
  });

  afterEach(() => {
    fs.rmSync(codexHome, { recursive: true, force: true });
  });

  function setup() {
    db = new DatabaseSync(dbPath);
    onTestFinished(() => db.close());
    db.exec("CREATE TABLE settings(scope TEXT, key TEXT, value TEXT, PRIMARY KEY(scope, key))");
  }

  function seed(key: string, value: unknown) {
    db.prepare("INSERT INTO settings VALUES ('global', ?, ?)").run(key, JSON.stringify(value));
  }

  function read(key: string) {
    const row = db.prepare("SELECT value FROM settings WHERE scope='global' AND key=?").get(key);
    return JSON.parse(row!.value as string);
  }

  function sync(threadId?: string, workspacePath = codexHome) {
    return syncCodexDesktopProjectIndex({
      codexHome, workspacePath, projectName: "Repo", appServerProjectId: "server", threadId,
    });
  }

  function probe(enabled = true, flags: string[] = []) {
    const script = path.join(codexHome, "probe-codex-visibility.mjs");
    fs.copyFileSync("scripts/probe-codex-visibility.mjs", script);
    const output = execFileSync(process.execPath, [
      ...flags, script, "--assign-existing", "thread", "server",
    ], {
      cwd: codexHome,
      encoding: "utf8",
      env: { ...process.env, CODEX_HOME: codexHome, AGY_CODEX_SYNC_DESKTOP_INDEX: String(enabled) },
    });
    return JSON.parse(output.replace("[Probe] desktop index: ", ""));
  }

  it("assigns an existing thread idempotently through the standalone probe", () => {
    setup();
    seed("projectless-thread-ids", ["thread", "keep"]);
    const first = probe();
    expect(first).toMatchObject({ synced: true, createdLocalProject: true, threadAssigned: true });
    const id = first.legacyProjectId;
    expect(read("project-order")).toEqual([id]);
    expect(read("local-projects")[id].rootPaths).toEqual([fs.realpathSync(codexHome)]);
    expect(read("thread-project-membership-host-ids")).toEqual({ thread: "local" });
    expect(read("projectless-thread-ids")).toEqual(["keep"]);
    expect(read("thread-project-assignments")).toEqual({ thread: { projectKind: "local", projectId: id } });
    expect(read(hostKey)).toEqual({ [`local:${codexHome}`]: { [id]: "server" } });
    const rows = db.prepare("SELECT * FROM settings ORDER BY key");
    const before = rows.all();
    expect(probe()).toEqual({ ...first, createdLocalProject: false });
    expect(rows.all()).toEqual(before);
  });

  it("leaves the database untouched when probe sync is disabled", () => {
    setup();
    seed("projectless-thread-ids", ["thread"]);
    const before = fs.readFileSync(dbPath);
    expect(probe(false)).toEqual({ synced: false, reason: "sync_disabled" });
    expect(fs.readFileSync(dbPath)).toEqual(before);
  });

  it("skips probe assignment without a database", () => {
    expect(probe()).toEqual({ synced: false, reason: "global_state_db_not_found" });
    expect(fs.existsSync(dbPath)).toBe(false);
  });

  it("skips probe assignment when SQLite is unavailable", () => {
    setup();
    expect(probe(true, ["--no-experimental-sqlite"])).toEqual({ synced: false, reason: "sqlite_unavailable" });
  });

  it("does not create a missing database", () => {
    expect(sync()).toEqual({ synced: false, reason: "global_state_db_not_found" });
    expect(fs.existsSync(dbPath)).toBe(false);
  });

  it("skips a database without settings", () => {
    db = new DatabaseSync(dbPath);
    onTestFinished(() => db.close());
    expect(sync()).toEqual({ synced: false, reason: "settings_table_missing" });
  });

  it("prepends a local project and moves the thread out of projectless threads", () => {
    setup();
    seed("project-order", ["other"]);
    seed("projectless-thread-ids", ["keep", "thread"]);
    seed(hostKey, { remote: { other: "remote-id" } });
    const result = sync("thread");
    const [id] = read("project-order");
    expect(result).toEqual({ synced: true, legacyProjectId: id, createdLocalProject: true, threadAssigned: true });
    expect(read("project-order")).toEqual([id, "other"]);
    expect(read("local-projects")).toEqual({
      [id]: { id, name: "Repo", rootPaths: [codexHome], createdAt: expect.any(Number), updatedAt: expect.any(Number) },
    });
    expect(read(hostKey)).toEqual({ remote: { other: "remote-id" }, [`local:${codexHome}`]: { [id]: "server" } });
    expect(read("thread-project-assignments")).toEqual({ thread: { projectKind: "local", projectId: id } });
    expect(read("thread-project-membership-host-ids")).toEqual({ thread: "local" });
    expect(read("projectless-thread-ids")).toEqual(["keep"]);
  });

  it("reuses a matching root and then the host mapping without duplicating projects", () => {
    setup();
    const alias = path.join(codexHome, "alias");
    fs.symlinkSync(codexHome, alias, "dir");
    const projects = { existing: { id: "existing", name: "Custom", rootPaths: [path.join(codexHome, "missing"), alias] } };
    seed("local-projects", projects);
    seed("project-order", ["other", "existing"]);
    const expected = { synced: true, legacyProjectId: "existing", createdLocalProject: false, threadAssigned: false };
    expect(sync()).toEqual(expected);
    expect(sync()).toEqual(expected);
    expect(sync(undefined, path.join(codexHome, "moved"))).toEqual(expected);
    expect(read("local-projects")).toEqual(projects);
    expect(read("project-order")).toEqual(["other", "existing"]);
  });

  it("rolls back project and assignment writes on a later failure", () => {
    setup();
    db.exec(`CREATE TRIGGER fail BEFORE INSERT ON settings WHEN NEW.key='thread-project-membership-host-ids'
      BEGIN SELECT RAISE(ABORT, 'membership failed'); END`);
    expect(sync("thread")).toEqual({
      synced: false, reason: "sync_failed", error: expect.stringContaining("membership failed"),
    });
    expect(db.prepare("SELECT * FROM settings").all()).toEqual([]);
  });
});
