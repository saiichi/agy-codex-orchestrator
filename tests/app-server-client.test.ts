import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CodexAppServerClient } from "../src/codex/app-server-client.js";
import { loadConfig } from "../src/config.js";

describe("CodexAppServerClient stdio JSON-RPC framing & idle lifecycle", () => {
  let tmpDir: string | undefined;

  afterEach(() => {
    vi.useRealTimers();
    if (tmpDir) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
      tmpDir = undefined;
    }
  });

  function createMockBin() {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-mock-codex-"));
    const mockBin = path.join(tmpDir, "mock-codex.mjs");
    fs.writeFileSync(
      mockBin,
      `#!/usr/bin/env node
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: { userAgent: "mock-codex/0.180", experimental: msg.params?.capabilities?.experimentalApi === true }
    }) + "\\n");
    return;
  }
  if (msg.method === "project/list") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: { data: [{ id: "p-1", name: "demo", roots: [{ path: "/tmp/demo" }] }] }
    }) + "\\n");
    // Also emit a notification & server request to verify bidirectional framing
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      method: "thread/status/changed",
      params: { threadId: "t-1", status: "ok" }
    }) + "\\n");
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: "srv-req-1",
      method: "item/commandExecution/requestApproval",
      params: { threadId: "t-1", command: "npm test" }
    }) + "\\n");
    return;
  }
});
`,
      { mode: 0o755 },
    );
    return mockBin;
  }

  it("defaults to four hours of Monitor retention and clamps configured TTLs", () => {
    expect(loadConfig({})).toMatchObject({ monitorHoldLock: true, monitorIdleTtlMs: 14_400_000 });
    expect(loadConfig({ AGY_CODEX_MONITOR_HOLD_LOCK: "false", AGY_CODEX_MONITOR_IDLE_TTL_MS: "1" }))
      .toMatchObject({ monitorHoldLock: false, monitorIdleTtlMs: 60_000 });
    expect(loadConfig({ AGY_CODEX_MONITOR_HOLD_LOCK: "0", AGY_CODEX_MONITOR_IDLE_TTL_MS: "90000000" }))
      .toMatchObject({ monitorHoldLock: true, monitorIdleTtlMs: 86_400_000 });
  });

  it.each([
    { monitorIdleTtlMs: 100, releaseLast: false, expected: 100 },
    { monitorIdleTtlMs: 100, releaseLast: true, expected: 20 },
    { monitorIdleTtlMs: 10, releaseLast: false, expected: 20 },
  ])("recycles after $expected ms with monitorIdleTtlMs=$monitorIdleTtlMs and releaseLast=$releaseLast",
    async ({ monitorIdleTtlMs, releaseLast, expected }) => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const client = new CodexAppServerClient({
        ...loadConfig({ AGY_CODEX_BIN: createMockBin() }), idleTtlMs: 20, monitorIdleTtlMs,
      });
      const close = vi.spyOn(client, "close");
      await client.projectList();
      client.markTurnActive(1);
      client.retainThread("a");
      client.retainThread("b");
      vi.advanceTimersByTime(200);
      expect(client.getServerInfo().running).toBe(true);
      client.markTurnActive(-1);
      client.releaseRetainedThread("a");
      if (releaseLast) client.releaseRetainedThread("b");
      vi.advanceTimersByTime(expected - 1);
      expect(client.getServerInfo().running).toBe(true);
      vi.advanceTimersByTime(1);
      expect(client.getServerInfo().running).toBe(false);
      await close.mock.results[0]!.value;

      await client.projectList();
      vi.advanceTimersByTime(20);
      expect(client.getServerInfo().running).toBe(false);
      await close.mock.results[1]!.value;
    },
  );

  it("initializes with experimentalApi, routes notifications & server requests, and recycles cleanly", async () => {
    const config = loadConfig({
      AGY_CODEX_BIN: createMockBin(),
      AGY_CODEX_IDLE_TTL_MS: "10000",
    });
    const client = new CodexAppServerClient(config);

    const seenNotifs: string[] = [];
    const seenServerReqs: string[] = [];
    client.onNotification((m) => seenNotifs.push(m));
    client.onServerRequest((id, m) => {
      seenServerReqs.push(m);
      client.respondToServerRequest(id, { decision: "accept" });
    });

    const list = await client.projectList();
    expect(list.data).toHaveLength(1);
    expect(list.data[0]?.id).toBe("p-1");
    expect(client.getServerInfo().running).toBe(true);

    await new Promise((r) => setTimeout(r, 50));
    expect(seenNotifs).toContain("thread/status/changed");
    expect(seenServerReqs).toContain("item/commandExecution/requestApproval");

    await client.close();
    expect(client.getServerInfo().running).toBe(false);
  });
});
