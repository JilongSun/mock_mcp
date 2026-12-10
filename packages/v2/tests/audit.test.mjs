import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import net from "node:net";
import { after, before, test } from "node:test";

let child;
let endpoint;
let output = "";

const META = {
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientInfo": { name: "audit-test", version: "1.0.0" },
  "io.modelcontextprotocol/clientCapabilities": {},
};

/** Call the audit tool, returning its content type plus decoded SSE notifications. */
async function callAudit(meta = {}) {
  const response = await fetch(endpoint, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": "2026-07-28",
      "Mcp-Method": "tools/call",
      "Mcp-Name": "audit-warehouse-inventory",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "audit-warehouse-inventory",
        arguments: { warehouse: "brooklyn-dc", batchSize: 4 },
        _meta: { ...META, ...meta },
      },
    }),
  });
  const raw = await response.text();
  assert.equal(response.status, 200, raw);
  const contentType = response.headers.get("content-type") ?? "";

  if (contentType.startsWith("application/json")) {
    return { contentType, notifications: [], result: JSON.parse(raw).result };
  }

  const notifications = [];
  let result;
  for (const block of raw.split("\n\n")) {
    const data = block.match(/^data: (.*)$/m)?.[1];
    if (!data) continue;
    const message = JSON.parse(data);
    if (message.method) notifications.push(message);
    else result = message.result;
  }
  assert.ok(result, `missing terminal result in stream: ${raw}`);
  return { contentType, notifications, result };
}

/** 2025-era exchange helper: returns the parsed SSE/JSON payload. */
async function legacyRpc(method, params, sessionId) {
  const response = await fetch(endpoint, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      ...(sessionId === undefined ? {} : { "mcp-session-id": sessionId }),
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const raw = await response.text();
  const data = raw.trim() === "" ? null : JSON.parse(raw.startsWith("event:") ? raw.match(/^data: (.*)$/m)?.[1] : raw);
  return { data, sessionId: response.headers.get("mcp-session-id") ?? sessionId };
}

before(async () => {
  const socket = net.createServer();
  socket.listen(0, "127.0.0.1");
  await once(socket, "listening");
  const port = socket.address().port;
  await new Promise((resolve, reject) => socket.close((error) => (error ? reject(error) : resolve())));
  endpoint = `http://127.0.0.1:${port}/mcp`;
  child = spawn("./node_modules/.bin/mcp-use", ["start", "--port", String(port)], {
    env: { ...process.env, HOST: "127.0.0.1", PORT: String(port), MCP_URL: `http://127.0.0.1:${port}` },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.on("data", (chunk) => { output += chunk; });
  child.stderr.on("data", (chunk) => { output += chunk; });

  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`server exited: ${output}`);
    try {
      const response = await fetch(endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "MCP-Protocol-Version": "2026-07-28",
          "Mcp-Method": "server/discover",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "server/discover",
          params: { _meta: META },
        }),
      });
      if (response.ok) return;
    } catch {
      // Retry until the listener is up.
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`server did not become ready: ${output}`);
});

after(async () => {
  if (!child || child.exitCode !== null) return;
  child.kill("SIGTERM");
  await once(child, "exit");
});

test("the audit runs silently when the client opts into nothing", async () => {
  const { contentType, notifications, result } = await callAudit();

  assert.match(contentType, /^application\/json/);
  assert.deepEqual(notifications, []);
  assert.match(result.structuredContent.note, /progress not requested, logging not requested\.$/);
});

test("a progress token streams progress without any log traffic", async () => {
  const { contentType, notifications, result } = await callAudit({ progressToken: "audit-1" });

  assert.match(contentType, /^text\/event-stream/);
  const methods = notifications.map((entry) => entry.method);
  assert.ok(methods.includes("notifications/progress"), methods.join(", "));
  assert.ok(!methods.includes("notifications/message"), methods.join(", "));

  const progress = notifications.filter((entry) => entry.method === "notifications/progress");
  assert.equal(progress.at(-1).params.progress, 3);
  assert.equal(progress.at(-1).params.total, 3);
  assert.ok(progress.every((entry) => entry.params.progressToken === "audit-1"));
  assert.match(result.structuredContent.note, /progress streamed, logging not requested\.$/);
});

test("a requested log level emits log lines and no progress", async () => {
  const { contentType, notifications, result } = await callAudit({
    "io.modelcontextprotocol/logLevel": "info",
  });

  assert.match(contentType, /^text\/event-stream/);
  const methods = notifications.map((entry) => entry.method);
  assert.ok(methods.includes("notifications/message"), methods.join(", "));
  assert.ok(!methods.includes("notifications/progress"), methods.join(", "));

  const logs = notifications.filter((entry) => entry.method === "notifications/message");
  assert.equal(logs.length, 3);
  assert.ok(logs.every((entry) => entry.params.level === "info"));
  assert.ok(logs.every((entry) => entry.params.logger === "inventory-audit"));
  assert.match(result.structuredContent.note, /progress not requested, 3 log line\(s\) sent\.$/);
});

test("a level above info suppresses the log lines entirely", async () => {
  const { contentType, notifications } = await callAudit({
    "io.modelcontextprotocol/logLevel": "error",
  });

  assert.match(contentType, /^application\/json/);
  assert.deepEqual(notifications, []);
});

test("the audit reports deterministic discrepancies", async () => {
  const first = await callAudit();
  const second = await callAudit();

  const { structuredContent } = first.result;
  assert.equal(structuredContent.warehouse, "brooklyn-dc");
  assert.equal(structuredContent.skusAudited, 12);
  assert.equal(structuredContent.batches, 3);
  assert.equal(structuredContent.matched + structuredContent.discrepancies.length, 12);
  assert.ok(structuredContent.discrepancies.length > 0, "expected at least one discrepancy");
  assert.deepEqual(
    structuredContent.discrepancies,
    second.result.structuredContent.discrepancies,
  );

  for (const entry of structuredContent.discrepancies) {
    assert.equal(entry.countedStock, entry.systemStock + entry.delta);
    assert.ok(entry.countedStock >= 0);
  }
});

/** Call the audit tool over the 2025-era transport (no per-request metadata). */
async function legacyAudit() {
  const response = await fetch(endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "audit-warehouse-inventory", arguments: { batchSize: 6 } },
    }),
  });
  const raw = await response.text();
  const contentType = response.headers.get("content-type") ?? "";
  const notifications = [];
  let result;

  if (contentType.startsWith("application/json")) {
    result = JSON.parse(raw).result;
  } else {
    for (const block of raw.split("\n\n")) {
      const data = block.match(/^data: (.*)$/m)?.[1];
      if (!data) continue;
      const message = JSON.parse(data);
      if (message.method) notifications.push(message);
      else result = message.result;
    }
  }
  return { contentType, notifications, result };
}

test("legacy clients opt in through logging/setLevel and stay silent without it", async () => {
  // Stateless legacy mode issues no session, so `logging/setLevel` is the only
  // opt-in a 2025-era client has.
  const initialize = await fetch(endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-11-25",
        capabilities: {},
        clientInfo: { name: "legacy-audit", version: "1.0.0" },
      },
    }),
  });
  await initialize.text();
  assert.equal(initialize.status, 200);

  const setLevel = (level) =>
    fetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "logging/setLevel", params: { level } }),
    }).then((response) => response.text());

  const silent = await legacyAudit();
  assert.match(silent.contentType, /^text\/event-stream/);
  assert.deepEqual(silent.notifications, []);
  assert.match(silent.result.structuredContent.note, /logging not requested\.$/);

  await setLevel("info");
  const logged = await legacyAudit();
  const methods = logged.notifications.map((entry) => entry.method);
  assert.ok(methods.includes("notifications/message"), methods.join(", "));
  assert.ok(!methods.includes("notifications/progress"), methods.join(", "));

  await setLevel("error");
  const suppressed = await legacyAudit();
  assert.deepEqual(suppressed.notifications, []);
});

test("a legacy log level never leaks into modern requests", async () => {
  // Leave the process-wide legacy level at the noisiest setting first.
  await fetch(endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "logging/setLevel", params: { level: "debug" } }),
  }).then((response) => response.text());

  const { contentType, notifications } = await callAudit();
  assert.match(contentType, /^application\/json/);
  assert.deepEqual(notifications, []);
});
