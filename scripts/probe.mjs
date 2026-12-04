#!/usr/bin/env node
// Probe: spawn the zcode app-server, drive one turn, record every wire line.
// Usage: node scripts/probe.mjs

import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync, appendFileSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const FIXTURES = path.join(ROOT, "fixtures");
const TURN_LOG = path.join(FIXTURES, "turn.jsonl");
const WORKSPACE = process.env.ZCODE_ACP_WORKSPACE ?? ROOT;
const PROMPT = "Reply with exactly: PONG";

const ELECTRON = "/Applications/ZCode.app/Contents/MacOS/ZCode";
const BUNDLE = "/Applications/ZCode.app/Contents/Resources/glm/zcode.cjs";

const REQUEST_TIMEOUT_MS = 30000;
const TURN_TIMEOUT_MS = 150000;

mkdirSync(FIXTURES, { recursive: true });
writeFileSync(TURN_LOG, "");

const child = spawn(ELECTRON, [BUNDLE, "app-server"], {
  env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
  stdio: ["pipe", "pipe", "pipe"],
});

const stderrTail = [];
child.stderr.on("data", (chunk) => {
  for (const line of chunk.toString().split("\n")) {
    if (!line.trim()) continue;
    stderrTail.push(line);
    if (stderrTail.length > 300) stderrTail.shift();
  }
});

let nextId = 1;
const pending = new Map();
const eventParams = [];

function writeLine(line) {
  appendFileSync(TURN_LOG, line + "\n");
}

function send(message) {
  const line = JSON.stringify(message);
  writeLine(line);
  child.stdin.write(line + "\n");
}

function request(method, params, timeoutMs = REQUEST_TIMEOUT_MS) {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`timeout after ${timeoutMs}ms waiting for ${method} id=${id}`));
    }, timeoutMs);
    pending.set(id, { method, resolve, timer });
    send({ id, method, params });
  });
}

function answerServerRequest(message) {
  const result =
    message.method === "session/requestRuntimePreferences"
      ? {
          nativeSearchEnhancementsEnabled: false,
          toolSearchMode: "off",
          memoryEnabled: false,
          askUserQuestionAutoResolutionEnabled: true,
          modelContextBudgetStrategy: "preflight-v1",
        }
      : {};
  send({ id: message.id, result });
}

function containsType(value, type) {
  if (!value || typeof value !== "object") return false;
  if (value.type === type) return true;
  return Object.values(value).some((entry) => containsType(entry, type));
}

function waitEventType(type, deadline) {
  return new Promise((resolve, reject) => {
    const poll = () => {
      if (eventParams.some((params) => containsType(params, type))) {
        resolve();
        return;
      }
      if (Date.now() > deadline) {
        reject(new Error(`timeout waiting for event type ${type}`));
        return;
      }
      setTimeout(poll, 100);
    };
    poll();
  });
}

let stdoutBuffer = "";
child.stdout.on("data", (chunk) => {
  stdoutBuffer += chunk.toString();
  for (;;) {
    const at = stdoutBuffer.indexOf("\n");
    if (at < 0) break;
    const line = stdoutBuffer.slice(0, at).replace(/\r$/, "");
    stdoutBuffer = stdoutBuffer.slice(at + 1);
    if (!line.trim()) continue;
    writeLine(line);
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      continue;
    }
    handleMessage(message);
  }
});

function handleMessage(message) {
  if (typeof message.id === "string" && typeof message.method === "string") {
    answerServerRequest(message);
    return;
  }
  if (typeof message.id === "number" && message.method === undefined) {
    const entry = pending.get(message.id);
    if (entry) {
      clearTimeout(entry.timer);
      pending.delete(message.id);
      entry.resolve(message);
    }
    return;
  }
  if (message.method === "session/event" && message.params) {
    eventParams.push(message.params);
  }
}

function killChild() {
  try {
    child.kill("SIGKILL");
  } catch {}
}

function summary(label, message) {
  const body = message.result ?? message.error ?? {};
  const text = JSON.stringify(body);
  console.log(`${label}: ${text.length > 400 ? text.slice(0, 400) + " ..." : text}`);
}

async function main() {
  const deadline = Date.now() + TURN_TIMEOUT_MS;
  try {
    const created = await request("session/create", {
      workspace: { workspacePath: WORKSPACE, workspaceKey: WORKSPACE },
    });
    summary("session/create", created);
    const sessionId = created.result?.session?.sessionId ?? created.result?.sessionId;
    if (!sessionId) throw new Error(`no sessionId in session/create result`);

    const subscribed = await request("session/subscribe", {
      sessionId,
      deliveryKind: "desktop-continuous",
    });
    summary("session/subscribe", subscribed);

    const model = process.env.ZCODE_ACP_MODEL;
    if (model) {
      const [providerId, modelId] = model.split("/");
      const setModel = await request("session/setModel", {
        sessionId,
        model: { providerId, modelId },
      });
      summary("session/setModel", setModel);
    }

    const sent = await request("session/send", { sessionId, content: PROMPT });
    summary("session/send", sent);

    let ended = "completed";
    try {
      await waitEventType("turn.completed", deadline);
    } catch {
      await waitEventType("turn.failed", Math.min(deadline, Date.now() + 5000));
      ended = "failed";
    }

    const stopped = await request("session/stop", { sessionId });
    summary(`session/stop (after turn ${ended})`, stopped);

    await new Promise((resolve) => setTimeout(resolve, 500));

    const log = readFileSync(TURN_LOG, "utf8");
    const hasSend = log.includes('"method":"session/send"');
    const hasDelta = log.includes('"type":"part.delta"');
    console.log(`turn ended: ${ended}`);
    console.log(`lines recorded: ${log.trimEnd().split("\n").length}`);
    console.log(`has session/send line: ${hasSend}`);
    console.log(`has part.delta line: ${hasDelta}`);
    if (!hasSend || !hasDelta) {
      throw new Error("fixture incomplete: missing session/send or part.delta line");
    }
    console.log("PROBE OK");
  } catch (error) {
    console.error(`PROBE FAILED: ${error.message}`);
    if (stderrTail.length) {
      console.error("--- stderr tail ---");
      for (const line of stderrTail.slice(-20)) console.error(line);
    }
    process.exitCode = 1;
  } finally {
    killChild();
  }
}

child.on("exit", (code, signal) => {
  if (code !== 0 && code !== null) {
    console.error(`zcode exited with code ${code}`);
  }
});

process.on("SIGINT", () => {
  killChild();
  process.exit(130);
});

main();
