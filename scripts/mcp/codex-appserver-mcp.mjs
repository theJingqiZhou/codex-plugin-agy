#!/usr/bin/env node
// MCP (stdio) server that re-creates the tool surface of the removed `codex mcp-server`
// (openai/codex, removed in #42993, 2026-09-05) on top of `codex app-server`.
//
// Tools (schemas mirror codex-rs/mcp-server/src/codex_tool_config.rs at 531f3836a1~1):
//   codex        { prompt, model?, cwd?, approval-policy?, sandbox?, config?,
//                  base-instructions?, developer-instructions?, compact-prompt? }
//   codex-reply  { prompt, threadId?, conversationId? (deprecated) }
// Both return content + structuredContent { threadId, content }.
//
// Approvals: the original server forwarded approvals to the MCP client via elicitation.
// This bridge auto-accepts them instead (CODEX_APPROVAL=never to auto-decline).
// When `approval-policy` is omitted it defaults to `on-request`.
import { spawn } from "node:child_process";
import path from "node:path";
import readline from "node:readline";

const VERSION = "0.2.0";
const CODEX_BIN = process.env.CODEX_BIN || "codex";
const TURN_TIMEOUT_MS = Number(process.env.CODEX_TURN_TIMEOUT_MS || 30 * 60 * 1000);
const AUTO_APPROVE = process.env.CODEX_APPROVAL !== "never";
const log = (...a) => console.error("[codex-appserver-mcp]", ...a);

// ---------------- app-server client ----------------
let proc = null;
let readyPromise = null;
let nextId = 1;
const pending = new Map();       // rpc id -> {resolve, reject}
const turnWaiters = new Map();   // threadId -> {items, resolve, reject, timer}
const loadedThreads = new Set(); // threads loaded in the current app-server process

const send = (msg) => proc.stdin.write(JSON.stringify(msg) + "\n");

function rpc(method, params) {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    send({ method, id, params });
  });
}

function failAll(err) {
  for (const p of pending.values()) p.reject(err);
  pending.clear();
  for (const w of turnWaiters.values()) { clearTimeout(w.timer); w.reject(err); }
  turnWaiters.clear();
  loadedThreads.clear();
  proc = null;
  readyPromise = null;
}

function answerServerRequest(msg) {
  const { method, id, params = {} } = msg;
  if (method === "item/permissions/requestApproval") {
    return send({ id, result: { permissions: AUTO_APPROVE ? params.permissions || {} : {} } });
  }
  if (method === "item/commandExecution/requestApproval" || method === "item/fileChange/requestApproval") {
    return send({ id, result: { decision: AUTO_APPROVE ? "accept" : "decline" } });
  }
  // Legacy v1 approval shapes.
  if (method === "execCommandApproval" || method === "applyPatchApproval") {
    return send({ id, result: { decision: AUTO_APPROVE ? "approved" : "denied" } });
  }
  send({ id, error: { code: -32601, message: `Unsupported server request: ${method}` } });
}

function handleMessage(msg) {
  if (msg.method === undefined && msg.id !== undefined) {
    const p = pending.get(msg.id);
    if (!p) return;
    pending.delete(msg.id);
    return msg.error ? p.reject(new Error(`${msg.error.message} (code ${msg.error.code})`)) : p.resolve(msg.result);
  }
  if (msg.id !== undefined) return answerServerRequest(msg);

  const p = msg.params || {};
  const threadId = p.threadId ?? p.turn?.threadId;
  const w = threadId && turnWaiters.get(threadId);
  if (!w) return;
  if (msg.method === "item/completed" && p.item) w.items.push(p.item);
  if (msg.method === "turn/completed") {
    clearTimeout(w.timer);
    turnWaiters.delete(threadId);
    w.resolve({ turn: p.turn, items: w.items });
  }
}

function ensureServer() {
  if (readyPromise) return readyPromise;
  readyPromise = (async () => {
    proc = spawn(CODEX_BIN, ["app-server"], { stdio: ["pipe", "pipe", "inherit"] });
    proc.on("error", (e) => failAll(new Error(
      `Failed to start codex app-server: ${e.message}. Install Codex with ` +
      "`curl -fsSL https://chatgpt.com/codex/install.sh | sh`, then run `codex login`."
    )));
    proc.on("exit", (c) => failAll(new Error(`codex app-server exited (code ${c})`)));
    readline.createInterface({ input: proc.stdout }).on("line", (line) => {
      try { handleMessage(JSON.parse(line)); } catch { log("unparseable line:", line.slice(0, 200)); }
    });
    await rpc("initialize", {
      clientInfo: { name: "antigravity_codex_mcp", title: "Antigravity Codex MCP bridge", version: VERSION },
      capabilities: {
        optOutNotificationMethods: [
          "item/agentMessage/delta", "item/reasoning/summaryTextDelta", "item/reasoning/summaryPartAdded",
          "item/reasoning/textDelta", "item/commandExecution/outputDelta", "item/plan/delta"
        ]
      }
    });
    send({ method: "initialized", params: {} });
  })();
  readyPromise.catch(() => { readyPromise = null; });
  return readyPromise;
}

async function runTurn(threadId, prompt) {
  const done = new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      turnWaiters.delete(threadId);
      reject(new Error(`Timed out after ${TURN_TIMEOUT_MS} ms waiting for the Codex turn`));
    }, TURN_TIMEOUT_MS);
    turnWaiters.set(threadId, { items: [], resolve, reject, timer });
  });
  done.catch(() => {});
  try {
    await rpc("turn/start", { threadId, input: [{ type: "text", text: prompt }] });
  } catch (e) {
    clearTimeout(turnWaiters.get(threadId)?.timer);
    turnWaiters.delete(threadId);
    throw e;
  }
  const { turn, items } = await done;
  const messages = items.filter((i) => i.type === "agentMessage" && i.text);
  let content = messages.length ? messages[messages.length - 1].text : "";
  if (turn?.status && turn.status !== "completed") {
    const err = turn.error ? `: ${turn.error.message ?? JSON.stringify(turn.error)}` : "";
    content = `${content}${content ? "\n\n" : ""}[Codex turn ${turn.status}${err}]`;
  }
  return { threadId, content, isError: turn?.status === "failed" };
}

// ---------------- tools (historical `codex mcp-server` surface) ----------------
const SANDBOX = ["read-only", "workspace-write", "danger-full-access"];
const APPROVAL = ["on-request", "never"];
const OUTPUT_SCHEMA = {
  type: "object",
  properties: { threadId: { type: "string" }, content: { type: "string" } },
  required: ["threadId", "content"]
};

const TOOLS = [
  {
    name: "codex",
    title: "Codex",
    description: "Run a Codex session. Accepts configuration parameters matching the Codex Config struct.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["prompt"],
      properties: {
        prompt: { type: "string", description: "The *initial user prompt* to start the Codex conversation." },
        model: { type: "string", description: "Optional override for the model name (e.g. 'gpt-6.3-astra'). Omit to use the Codex default." },
        cwd: { type: "string", description: "Working directory for the session. If relative, it is resolved against the server process's current working directory." },
        "approval-policy": { type: "string", enum: APPROVAL, description: "Approval policy for shell commands generated by the model: `on-request`, `never`. This bridge auto-approves requests (default `on-request`)." },
        sandbox: { type: "string", enum: SANDBOX, description: "Sandbox mode: `read-only`, `workspace-write`, or `danger-full-access`." },
        config: { type: "object", additionalProperties: true, description: "Individual config settings that will override what is in CODEX_HOME/config.toml." },
        "base-instructions": { type: "string", description: "The set of instructions to use instead of the default ones." },
        "developer-instructions": { type: "string", description: "Developer instructions that should be injected as a developer role message." },
        "compact-prompt": { type: "string", description: "Prompt used when compacting the conversation." }
      }
    },
    outputSchema: OUTPUT_SCHEMA
  },
  {
    name: "codex-reply",
    title: "Codex Reply",
    description: "Continue a Codex conversation by providing the thread id and prompt.",
    inputSchema: {
      type: "object",
      required: ["prompt"],
      properties: {
        threadId: { type: "string", description: "The thread id for this Codex session. This field is required, but we keep it optional here for backward compatibility for clients that still use conversationId." },
        conversationId: { type: "string", description: "DEPRECATED: use threadId instead." },
        prompt: { type: "string", description: "The *next user prompt* to continue the Codex conversation." }
      }
    },
    outputSchema: OUTPUT_SCHEMA
  }
];

const KNOWN_CODEX_ARGS = new Set(Object.keys(TOOLS[0].inputSchema.properties));

async function callCodex(a) {
  if (typeof a.prompt !== "string" || !a.prompt) throw new Error("`prompt` is required");
  const unknown = Object.keys(a).filter((k) => !KNOWN_CODEX_ARGS.has(k));
  if (unknown.length) throw new Error(`unknown field(s): ${unknown.join(", ")}`);
  if (a.sandbox && !SANDBOX.includes(a.sandbox)) throw new Error(`invalid sandbox: ${a.sandbox}`);
  if (a["approval-policy"] && !APPROVAL.includes(a["approval-policy"])) throw new Error(`invalid approval-policy: ${a["approval-policy"]}`);

  const config = { ...(a.config || {}) };
  if (a["compact-prompt"]) config.compact_prompt = a["compact-prompt"];
  const params = {
    cwd: path.resolve(process.cwd(), a.cwd || "."),
    approvalPolicy: a["approval-policy"] || "on-request",
    serviceName: "antigravity_codex_mcp"
  };
  if (a.model) params.model = a.model;
  if (a.sandbox) params.sandbox = a.sandbox;
  if (Object.keys(config).length) params.config = config;
  if (a["base-instructions"]) params.baseInstructions = a["base-instructions"];
  if (a["developer-instructions"]) params.developerInstructions = a["developer-instructions"];

  const { thread } = await rpc("thread/start", params);
  loadedThreads.add(thread.id);
  return runTurn(thread.id, a.prompt);
}

async function callCodexReply(a) {
  const threadId = a.threadId || a.conversationId;
  if (!threadId) throw new Error("`threadId` is required");
  if (typeof a.prompt !== "string" || !a.prompt) throw new Error("`prompt` is required");
  if (!loadedThreads.has(threadId)) {
    await rpc("thread/resume", { threadId });
    loadedThreads.add(threadId);
  }
  return runTurn(threadId, a.prompt);
}

// ---------------- MCP stdio server ----------------
const write = (obj) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...obj }) + "\n");
// Some MCP clients (including Antigravity) surface only text content, so the
// threadId is also appended to the text block; structuredContent stays exact.
const toolResult = (r) => ({
  content: [{ type: "text", text: `${r.content}\n\n[threadId: ${r.threadId}]` }],
  structuredContent: { threadId: r.threadId, content: r.content },
  isError: !!r.isError
});

readline.createInterface({ input: process.stdin }).on("line", async (line) => {
  let m;
  try { m = JSON.parse(line); } catch { return; }
  if (m.id === undefined) return; // notifications
  try {
    switch (m.method) {
      case "initialize":
        return write({ id: m.id, result: {
          protocolVersion: m.params?.protocolVersion || "2025-06-18",
          capabilities: { tools: {} },
          serverInfo: { name: "codex-appserver", title: "Codex (via app-server)", version: VERSION }
        } });
      case "ping":
        return write({ id: m.id, result: {} });
      case "tools/list":
        return write({ id: m.id, result: { tools: TOOLS } });
      case "tools/call": {
        const name = m.params?.name;
        const args = m.params?.arguments || {};
        const fn = name === "codex" ? callCodex : name === "codex-reply" ? callCodexReply : null;
        if (!fn) return write({ id: m.id, error: { code: -32602, message: `Unknown tool: ${name}` } });
        try {
          await ensureServer();
          return write({ id: m.id, result: toolResult(await fn(args)) });
        } catch (e) {
          return write({ id: m.id, result: { content: [{ type: "text", text: `Codex error: ${e.message}` }], isError: true } });
        }
      }
      default:
        return write({ id: m.id, error: { code: -32601, message: `Method not found: ${m.method}` } });
    }
  } catch (e) {
    write({ id: m.id, error: { code: -32603, message: e.message } });
  }
});

process.on("exit", () => { try { proc?.kill(); } catch {} });
