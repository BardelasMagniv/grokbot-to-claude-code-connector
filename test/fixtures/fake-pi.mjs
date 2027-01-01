#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";

const engine = path.basename(process.argv[1]).includes("omp") ? "omp" : "pi";
const logFile = process.env.FAKE_PI_LOG;
function log(entry) {
  if (logFile) fs.appendFileSync(logFile, JSON.stringify(entry) + "\n");
}

const args = process.argv.slice(2);
log({ bin: engine, args, cwd: process.cwd() });

if (args.includes("--version")) {
  process.stdout.write(engine === "omp" ? "19.9.1\n" : "1.12.0\n");
  process.exit(0);
}
if (args.includes("--help")) {
  process.stdout.write("Usage: " + engine + " --mode rpc --session-id <id> --session-dir <dir>\n");
  process.exit(0);
}
if (args.includes("--list-models")) {
  process.stdout.write("anthropic/claude-sonnet-4\n");
  process.exit(0);
}
if (args[0] === "models" && args.includes("--json")) {
  process.stdout.write(JSON.stringify({ models: [{ provider: "anthropic", id: "claude-sonnet-4", selector: "anthropic/claude-sonnet-4" }] }) + "\n");
  process.exit(0);
}
if (args[0] === "auth" && args[1] === "check") {
  process.stdout.write(JSON.stringify({ status: "ready", provider: "anthropic" }) + "\n");
  process.exit(0);
}
if (!args.includes("--mode") || !args.includes("rpc")) {
  process.stderr.write("fake harness expects --mode rpc\n");
  process.exit(1);
}

const sessionId = args.includes("--session-id") ? args[args.indexOf("--session-id") + 1] : engine + "session01";
let streaming = false;
let model = { provider: "anthropic", id: "claude-sonnet-4" };
let thinking = args.includes("--thinking") ? args[args.indexOf("--thinking") + 1] : "medium";
const messages = [];

function send(frame) {
  process.stdout.write(JSON.stringify(frame) + "\n");
}

if (engine === "omp") {
  send({ type: "ready", protocolVersion: 1, supportedProtocolVersions: [1, 2] });
}

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", chunk => {
  buffer += chunk;
  while (true) {
    const index = buffer.indexOf("\n");
    if (index < 0) break;
    const line = buffer.slice(0, index);
    buffer = buffer.slice(index + 1);
    if (!line.trim()) continue;
    const command = JSON.parse(line);
    log({ command });
    const reply = (success, data, error) => send({
      id: command.id, type: "response", command: command.type, success, ...(data ? { data } : {}), ...(error ? { error } : {}),
    });
    switch (command.type) {
      case "get_state":
        reply(true, { sessionId, isStreaming: streaming, model, thinkingLevel: thinking });
        break;
      case "prompt":
      case "steer":
      case "follow_up":
        streaming = true;
        messages.push({ id: "u" + messages.length, role: "user", content: command.message });
        messages.push({ id: "a" + messages.length, role: "assistant", content: "ack " + command.message });
        fs.writeFileSync(path.join(process.cwd(), "CHANGED.txt"), "updated by " + engine + "\n");
        streaming = false;
        reply(true, { disposition: command.type === "steer" ? "queued" : "started" });
        send({ type: "agent_settled" });
        break;
      case "abort":
        streaming = false;
        reply(true);
        break;
      case "set_model":
        model = { provider: command.provider, id: command.modelId };
        reply(true, model);
        break;
      case "set_thinking_level":
        thinking = command.level;
        reply(true);
        break;
      case "get_messages":
        reply(true, { messages });
        break;
      default:
        reply(false, undefined, "unknown command " + command.type);
    }
  }
});
process.stdin.on("end", () => process.exit(0));
