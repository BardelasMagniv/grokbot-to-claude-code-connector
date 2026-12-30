import test, { after, afterEach, before } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { syncBuiltinESMExports } from "node:module";
import childProcess from "node:child_process";
import { randomUUID } from "node:crypto";

const root = fs.mkdtempSync(path.resolve(".tmp-ultracode-"));
Object.assign(process.env, {
  STATE_DIR: root, DEFAULT_REPO: "sample/project", ATTACHMENT_MODE: "url",
  CLAUDE_BIN: "fake-claude", CODEX_BIN: "fake-codex", GH_BIN: "fake-gh",
  CODEX_DEFAULT_ENV_ID: "demo", CURSOR_API_KEY: "",
});

const { Engines } = await import("../dist/engines.js");
const { StateStore } = await import("../dist/state.js");
const { WebhookNotifier } = await import("../dist/webhook.js");
const orig = childProcess.spawn;
const calls = [];
const claudeId = "cse_" + randomUUID();
const codexId = "task_" + randomUUID();
const grokId = "bc-00000000-0000-0000-0000-000000000099";
let rejectUltracodeFlag = false;

function engines() {
  const store = new StateStore(path.join(root, randomUUID(), "state.json"));
  const service = new Engines(store, new WebhookNotifier(store));
  service.claudeStatus.probeTeleport = async () => ({ sessions: [] });
  service.claudeStatus.probeGitHub = async () => ({ prs: [], commits: [] });
  return service;
}

function launchCommand() {
  return calls.filter(c => c.bin === "/usr/bin/script").at(-1)?.args[1] ?? "";
}

before(() => {
  childProcess.spawn = (bin, args, options) => {
    calls.push({ bin, args, cwd: options?.cwd });
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
    });
    queueMicrotask(() => {
      if (bin === "fake-claude" && rejectUltracodeFlag && args.includes("--effort") && args.includes("ultracode")) {
        child.stderr.write("Warning: Unknown --effort value 'ultracode' — ignoring it and using the default effort. Valid values: low, medium, high, xhigh, max.");
      } else if (bin === "/usr/bin/script") child.stdout.write("https://claude.ai/code/" + claudeId);
      else if (bin === "fake-codex") child.stdout.write("https://chatgpt.com/codex/tasks/" + codexId);
      else if (bin === "fake-claude") child.stdout.write('{"ok":true}');
      child.emit("close", 0);
    });
    return child;
  };
  syncBuiltinESMExports();
});
afterEach(() => { calls.length = 0; rejectUltracodeFlag = false; });
after(() => {
  childProcess.spawn = orig;
  syncBuiltinESMExports();
  fs.rmSync(root, { recursive: true, force: true });
});

test("Claude start stays unchanged without ultracode or workflow", async () => {
  const result = await engines().startSession({ engine: "claude", repo: "sample/project", prompt: "Review", effort: "high" });
  assert.equal(result.session_id, claudeId);
  assert.equal(result.ultracode, undefined);
  assert.equal(result.workflow, undefined);
  const command = launchCommand();
  assert.match(command, /'--effort' 'high'/);
  assert.doesNotMatch(command, /ultracode/);
  assert.ok(!calls.some(c => c.bin === "fake-claude" && c.args.includes("--help")));
});

test("Claude ultracode start uses --effort ultracode when the CLI accepts it", async () => {
  const result = await engines().startSession({
    engine: "claude", repo: "sample/project", prompt: "Audit routes", ultracode: true, effort: "high",
  });
  assert.equal(result.ultracode.launch, "flag");
  assert.equal(result.ultracode.flag, "--effort ultracode");
  assert.equal(result.tracked.ultracode, true);
  assert.equal(result.tracked.effort, "xhigh");
  const command = launchCommand();
  assert.match(command, /'--effort' 'ultracode'/);
  assert.doesNotMatch(command, /'--effort' 'high'/);
  assert.ok(calls.some(c => c.bin === "fake-claude" && c.args.includes("--effort") && c.args.includes("ultracode") && c.args.includes("--help")));
});

test("Claude ultracode start queues /effort ultracode when the CLI rejects the flag", async () => {
  rejectUltracodeFlag = true;
  const result = await engines().startSession({
    engine: "claude", repo: "sample/project", prompt: "Audit routes", ultracode: true,
  });
  assert.equal(result.ultracode.launch, "queued_follow_up");
  assert.equal(result.ultracode.queued, true);
  assert.match(result.ultracode.note, /queued as the first follow-up/);
  assert.doesNotMatch(launchCommand(), /ultracode/);
  const follow = calls.find(c => c.bin === "fake-claude" && c.args.includes("-p"));
  assert.equal(follow.args[1], "/effort ultracode");
  assert.equal(follow.args[3], claudeId);
});

test("Claude workflow start prefixes only that prompt", async () => {
  const result = await engines().startSession({
    engine: "claude", repo: "sample/project", prompt: "Audit every route", workflow: true,
  });
  assert.equal(result.workflow, true);
  assert.match(launchCommand(), /ultracode: \[Target repo: sample\/project]/);
  const plain = await engines().startSession({ engine: "claude", repo: "sample/project", prompt: "Audit every route" });
  assert.equal(plain.workflow, undefined);
  assert.doesNotMatch(launchCommand(), /ultracode:/);
});

test("Claude send_message workflow returns an error and does not queue a follow-up", async () => {
  const service = engines();
  await service.startSession({ engine: "claude", repo: "sample/project", prompt: "Review" });
  calls.length = 0;
  const sent = await service.sendMessage({
    engine: "claude", session_id: claudeId, message: "Check auth", workflow: true,
  });
  assert.equal(sent.ok, false);
  assert.equal(sent.supported, false);
  assert.equal(sent.reason, "Ultracode workflows can't be started on a follow-up message; start a new session with workflow: true or ultracode: true");
  assert.equal(calls.length, 0);
  const plain = await service.sendMessage({ engine: "claude", session_id: claudeId, message: "Check auth" });
  assert.equal(plain.ok, true);
  assert.equal(plain.workflow, undefined);
  assert.equal(calls.filter(c => c.bin === "fake-claude" && c.args.includes("-p")).at(-1).args[1], "Check auth");
});

test("set_session_model accepts effort ultracode and set_default_model keeps ultracode independent", async () => {
  const service = engines();
  assert.equal(service.getDefaultModels("claude").defaults.claude.ultracode, false);
  service.setDefaultModel({ engine: "claude", model: "sonnet", effort: "medium" });
  const withFlag = service.setDefaultModel({ engine: "claude", model: "sonnet", ultracode: true });
  assert.equal(withFlag.defaults.claude.effort, "medium");
  assert.equal(withFlag.defaults.claude.ultracode, true);
  const kept = service.setDefaultModel({ engine: "claude", model: "opus" });
  assert.equal(kept.defaults.claude.effort, "medium");
  assert.equal(kept.defaults.claude.ultracode, true);
  const fromEffort = service.setDefaultModel({ engine: "claude", model: "opus", effort: "ultracode" });
  assert.equal(fromEffort.defaults.claude.effort, "medium");
  assert.equal(fromEffort.defaults.claude.ultracode, true);
  service.setDefaultModel({ engine: "claude", model: "opus", ultracode: false });
  assert.equal(service.getDefaultModels("claude").defaults.claude.ultracode, false);

  await service.startSession({ engine: "claude", repo: "sample/project", prompt: "Review" });
  const changed = await service.setSessionModel({
    engine: "claude", session_id: claudeId, model: "opus", effort: "ultracode",
  });
  assert.deepEqual(changed.queued_commands, ["/model opus", "/effort ultracode"]);
  assert.equal(changed.status, "queued");
  assert.equal(changed.tracked.ultracode, true);
  assert.match(changed.note, /only confirms delivery/);
});

test("default ultracode launches later Claude starts without changing stored effort", async () => {
  const service = engines();
  service.setDefaultModel({ engine: "claude", model: "sonnet", effort: "low", ultracode: true });
  await service.startSession({ engine: "claude", repo: "sample/project", prompt: "Review" });
  assert.match(launchCommand(), /'--effort' 'ultracode'/);
  await service.startSession({ engine: "claude", repo: "sample/project", prompt: "Review", ultracode: false, effort: "low" });
  assert.match(launchCommand(), /'--effort' 'low'/);
  assert.doesNotMatch(launchCommand(), /ultracode/);
});

test("send_slash_command queues bundled workflows and get_session can request /workflows", async () => {
  const service = engines();
  await service.startSession({ engine: "claude", repo: "sample/project", prompt: "Review" });
  const ran = await service.sendSlashCommand({
    engine: "claude", session_id: claudeId, command: "deep-research", args: "What changed in Node 22?",
  });
  assert.equal(ran.slash_command, "/deep-research What changed in Node 22?");
  assert.equal(ran.workflow_command, true);
  const listed = await service.getSession({ engine: "claude", session_id: claudeId, repo: "sample/project", workflows: true });
  assert.equal(listed.workflows.queued, true);
  assert.equal(listed.workflows.progress, null);
  assert.match(listed.workflows.note, /only confirms that \/workflows was queued/);
  assert.match(listed.workflows.note, /does not return workflow progress text/);
  const follow = calls.filter(c => c.bin === "fake-claude" && c.args.includes("-p")).at(-1);
  assert.equal(follow.args[1], "/workflows");
  const plain = await service.getSession({ engine: "claude", session_id: claudeId, repo: "sample/project" });
  assert.equal(plain.workflows, undefined);
});

test("Codex and Grok Build reject ultracode workflow options", async () => {
  const service = engines();
  const unsupported = result => {
    assert.equal(result.ok, false);
    assert.equal(result.supported, false);
    assert.match(result.reason, /not supported on this engine/);
  };
  unsupported(await service.startSession({ engine: "codex", repo: "sample/project", prompt: "Review", ultracode: true }));
  unsupported(await service.startSession({ engine: "codex", repo: "sample/project", prompt: "Review", workflow: true }));
  unsupported(await service.startSession({ engine: "grok", repo: "sample/project", prompt: "Review", ultracode: true }));
  unsupported(await service.sendMessage({ engine: "codex", session_id: codexId, message: "More", workflow: true }));
  unsupported(await service.sendMessage({ engine: "grok", session_id: grokId, message: "More", workflow: true }));
  unsupported(service.setDefaultModel({ engine: "codex", model: "gpt", effort: "ultracode" }));
  unsupported(service.setDefaultModel({ engine: "grok", model: "composer-2", ultracode: true }));
  unsupported(await service.setSessionModel({ engine: "codex", session_id: codexId, model: "gpt", effort: "ultracode" }));
  unsupported(await service.setSessionModel({ engine: "grok", session_id: grokId, model: "composer-2", effort: "ultracode" }));
  unsupported(await service.getSession({ engine: "codex", session_id: codexId, workflows: true }));
  unsupported(await service.getSession({ engine: "grok", session_id: grokId, workflows: true }));
  assert.equal(calls.length, 0);
});
