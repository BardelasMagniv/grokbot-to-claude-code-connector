import test, { after, before, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { syncBuiltinESMExports } from "node:module";
import childProcess from "node:child_process";
import { randomUUID, createHmac } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";

const root = fs.mkdtempSync(path.resolve(".tmp-tests-"));
const files = path.join(root, "input");
fs.mkdirSync(files);
Object.assign(process.env, {
  STATE_DIR: root, ATTACHMENT_MODE: "git", MAX_ATTACHMENT_MB: "1", ATTACHMENT_ALLOWED_DIRS: files,
  WEBHOOK_URL: "", WEBHOOK_SECRET: "", DEFAULT_REPO: "", CODEX_DEFAULT_ENV_ID: "",
  ENGINE_ORDER: "claude,codex", ENGINE_FALLBACK: "unavailable,exhausted,quota_low", SIMPLE_TASK_ENGINE: "",
  CLAUDE_PERMISSION_MODE: "",
  QUOTA_LOW_PCT: "10", CLAUDE_BIN: "fake-claude", CODEX_BIN: "fake-codex", GH_BIN: "fake-gh",
});
const { Engines } = await import("../dist/engines.js");
const { StateStore } = await import("../dist/state.js");
const { WebhookNotifier } = await import("../dist/webhook.js");
const { prepareAttachments, attachments } = await import("../dist/attachments.js");
const { selectEngine, policy, repository, httpConfig } = await import("../dist/config.js");
const { parseTeleportOutput, ClaudeStatusMonitor } = await import("../dist/claude-status.js");
const { runCli } = await import("../dist/cli.js");
const { Poller } = await import("../dist/poller.js");
const orig = childProcess.spawn;
const calls = [];
const staged = [];
let fail = "";
let main = "main";
const claudeId = "cse_" + randomUUID();
const codexId = "task_" + randomUUID();
const codexThread = randomUUID();
const repo = "sample/project";
const video = { data_base64: "AQID", filename: "clip (!) 2.mp4", mime_type: "video/mp4" };
const url = { url: "https://example.org/input.png" };
const stateFile = () => path.join(root, randomUUID(), "state.json");
function engines() {
  const store = new StateStore(stateFile());
  return new Engines(store, new WebhookNotifier(store));
}

before(() => {
  // Intercept every child, including the PTY launcher and Git, without executable fixtures.
  childProcess.spawn = (bin, args, options) => {
    calls.push({ bin, args, cwd: options.cwd });
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
    });
    if (bin === "git" && args.includes("add")) {
      for (const file of args.slice(args.indexOf("--") + 1)) staged.push(fs.readFileSync(path.join(options.cwd, file)));
    }
    if (bin === "hang") return Object.assign(child, { pid: 123456 });
    queueMicrotask(() => {
      const failed = fail && (args.includes(fail) || fail === bin);
      if (failed) child.stderr.write("network timeout");
      else if (args.includes("ls-remote") && main) child.stdout.write("ref: refs/heads/" + main + "\tHEAD\n");
      else if (bin === "fake-codex") {
        const line = JSON.stringify({ type: "thread.started", thread_id: codexThread }) + "\n";
        if (Array.isArray(options?.stdio) && typeof options.stdio[1] === "number") fs.writeSync(options.stdio[1], line);
        else child.stdout.write("https://chatgpt.com/codex/tasks/" + codexId);
      }
      else if (bin === "/usr/bin/script") child.stdout.write("https://claude.ai/code/" + claudeId);
      else if (bin === "fake-claude") child.stdout.write('{"ok":true}');
      child.emit("close", failed ? 1 : 0);
    });
    return child;
  };
  syncBuiltinESMExports();
});
afterEach(() => { calls.length = staged.length = 0; fail = ""; main = "main"; });
after(() => {
  childProcess.spawn = orig;
  syncBuiltinESMExports();
  fs.rmSync(root, { recursive: true, force: true });
});

test("neutral policy, simple preference, fallback controls and exhaustion", () => {
  assert.equal(selectEngine({ simple_task: true }).recommended_engine, "claude");
  assert.equal(selectEngine({ simple_task: true }, { ...policy, simple: "codex" }).recommended_engine, "codex");
  assert.equal(selectEngine({ claude_remaining_pct: 5 }).recommended_engine, "codex");
  assert.equal(selectEngine({ claude_remaining_pct: 5 }, { ...policy, fallback: [] }).recommended_engine, "claude");
  assert.throws(() => selectEngine({ claude_exhausted: true, codex_available: false }), { code: "NO_ENGINE" });
  assert.throws(() => repository("../bad"), { code: "INVALID_REPO" });
  assert.throws(() => repository(), { code: "REPO_REQUIRED" });
  Object.assign(process.env, { MCP_HOST: "0.0.0.0", MCP_AUTH_TOKEN: "", MCP_TOKEN_FILE: "" });
  assert.throws(httpConfig, /MCP_AUTH_TOKEN/);
});

test("Codex start delivers a URL, image path and video bytes on one branch", async () => {
  const image = path.join(files, "screen.png");
  fs.writeFileSync(image, Buffer.from([4, 5]));
  const result = await engines().startSession({
    repo, engine: "codex", environment_id: "demo", prompt: "Review", attachments: [url, { path: image }, video],
  });
  assert.equal(result.session_id, codexThread);
  assert.equal(result.runtime, "local");
  assert.deepEqual(staged, [Buffer.from([4, 5]), Buffer.from([1, 2, 3])]);
  const [link, photo, clip] = result.attachments;
  assert.equal(link.method, "url");
  assert.match(clip.path, /^attachments\/3-[\w.-]+\.mp4$/);
  assert.equal(photo.branch, clip.branch);
  assert.match(photo.branch, /^connector-attachments\/[\da-f-]+$/);
  const pushes = calls.filter(c => c.args.includes("push"));
  assert.equal(pushes.length, 1);
  assert.equal(pushes[0].args.at(-1), "HEAD:refs/heads/" + photo.branch);
  assert.ok(!pushes[0].args.some(a => a.includes("force") || a.startsWith("+")));
  assert.ok(!fs.existsSync(pushes[0].cwd));
  const launch = calls.at(-1);
  assert.equal(launch.bin, "fake-codex");
  assert.equal(launch.args[0], "exec");
  assert.ok(launch.args.at(-1).includes(url.url) && launch.args.at(-1).includes(clip.path));
  assert.ok(!launch.args.includes("--image"));
});

test("Claude PTY start and tracked follow-up include references", async () => {
  const service = engines();
  const result = await service.startSession({ engine: "claude", repo, prompt: "Review", attachments: [url] });
  assert.equal(result.session_id, claudeId);
  assert.ok(calls.at(-1).args[1].includes(url.url));
  const sent = await service.sendMessage({ engine: "claude", session_id: claudeId, message: "More", attachments: [video] });
  assert.ok(sent.ok);
  assert.equal(sent.attachments[0].repo, repo);
  assert.ok(calls.at(-1).args[1].includes(sent.attachments[0].branch));
});

test("unsupported steering, invalid IDs and missing environment never publish files", async () => {
  const service = engines();
  const args = { engine: "codex", session_id: codexId, message: "More", attachments: [video], repo };
  assert.equal((await service.sendMessage(args)).supported, false);
  await assert.rejects(service.sendMessage({ ...args, engine: "claude" }), { code: "INVALID_SESSION" });
  // Codex no longer needs a cloud environment; legacy Codex task ids still cannot take follow-ups.
  assert.equal(calls.length, 0);
});

test("batch validation rejects traversal, oversize, malformed and ambiguous data before Git", async () => {
  assert.equal(attachments.safeParse([{ ...url, path: "extra" }]).success, false);
  for (const item of [
    { ...video, filename: "../bad" }, { ...video, filename: "dir\\bad" },
    { ...video, data_base64: "123!" }, { ...video, data_base64: "AAAA".repeat(350000) },
    { path: files + "/../input/secret" }, { path: path.resolve("package.json") }, { url: "file:///secret" },
  ]) await assert.rejects(prepareAttachments([video, item], repo), err => err.details.index === 1);
  assert.equal(calls.length, 0);
});

test("a symlink resolving beyond the allowed root is denied", async t => {
  const realpath = fs.realpathSync;
  const link = path.join(files, "link");
  t.mock.method(fs, "realpathSync", value => value === link ? path.resolve("package.json") : realpath(value));
  await assert.rejects(prepareAttachments([{ path: link }], repo), { code: "PATH_DENIED" });
  assert.equal(calls.length, 0);
});

test("unknown remote HEAD fails closed and a rejected push is never retried", async () => {
  main = "";
  await assert.rejects(prepareAttachments([video], repo), /default branch/);
  assert.ok(!calls.some(c => c.args.includes("push")));
  main = "trunk";
  fail = "push";
  await assert.rejects(prepareAttachments([video], repo), { code: "CLI_FAILED" });
  assert.equal(calls.filter(c => c.args.includes("push")).length, 1);
});

test("only transient reads retry, launches run once and timeouts kill the process group", async t => {
  fail = "fake-codex";
  const failedStart = await engines().startSession({ engine: "codex", repo, prompt: "Review" });
  assert.equal(failedStart.ok, false);
  assert.equal(calls.filter(c => c.bin === "fake-codex").length, 1);
  const before = calls.length;
  await runCli(fail, ["cloud", "list"], { readOnly: true });
  assert.equal(calls.length - before, 3);
  const kill = t.mock.method(process, "kill", () => true);
  assert.equal((await runCli("hang", [], { timeoutMs: 20 })).exitCode, 124);
  assert.deepEqual(kill.mock.calls[0].arguments, [-123456, "SIGKILL"]);
});

test("corrupt primary state and model defaults recover from fsynced backups", () => {
  const file = stateFile();
  const store = new StateStore(file);
  store.setLastPollAt("now");
  store.modelDefaults.set("claude", "sonnet", "high");
  fs.writeFileSync(file, "{");
  fs.writeFileSync(store.modelDefaults.filePath, "[]");
  const recovered = new StateStore(file);
  assert.equal(recovered.getLastPollAt(), "now");
  assert.equal(recovered.modelDefaults.get().claude.model, "sonnet");
  assert.equal(JSON.parse(fs.readFileSync(file)).last_poll_at, "now");
});

test("signed webhook retries survive restart and all delivered keys stay deduplicated", async t => {
  const file = stateFile();
  const posts = [];
  const secret = randomUUID();
  const endpoint = "https://example.org/receive";
  t.mock.method(globalThis, "fetch", async (_, options) => {
    posts.push(options);
    return new Response(null, { status: posts.length === 1 ? 503 : 204 });
  });
  const event = { engine: "claude", session_id: claudeId, session_url: "https://claude.ai/code/" + claudeId,
    event: "finished", timestamp: new Date().toISOString(), dedupe_key: "first", summary: "Ready" };
  const store = new StateStore(file);
  assert.equal(new WebhookNotifier(store).enqueue(event), false);
  const hook = new WebhookNotifier(store, endpoint, secret);
  assert.ok(hook.enqueue(event));
  assert.ok(!hook.enqueue(event));
  await sleep(80);
  await hook.stop();
  assert.equal(store.pending()[0][1].attempts, 1);
  const next = new WebhookNotifier(new StateStore(file), endpoint, secret);
  assert.ok(next.enqueue({ ...event, dedupe_key: "second" }));
  for (let i = 0; i < 100 && next.getStatus().pending_count; i++) await sleep(50);
  await next.stop();
  assert.equal(posts.length, 3);
  const id = p => p.headers["Idempotency-Key"];
  assert.equal(posts.filter(p => id(p) === id(posts[0])).length, 2);
  for (const { headers, body } of posts) {
    assert.equal(headers["X-Connector-Signature"], "sha256=" + createHmac("sha256", secret).update(body).digest("hex"));
    assert.equal(headers["X-Connector-Timestamp"], JSON.parse(body).sent_at);
  }
  const restarted = new WebhookNotifier(new StateStore(file), endpoint, secret);
  assert.equal(restarted.enqueue(event), false);
  await restarted.stop();
});

test("picker parsing, PR correlation and polling use the tracked repository", async () => {
  const sessions = parseTeleportOutput("❯ 1. 12m ago\nUpdate docs\n↑/↓ to navigate");
  assert.equal(sessions[0].idle_minutes, 12);
  const monitor = new ClaudeStatusMonitor();
  const service = engines();
  service.trackSession({ engine: "claude", session_id: claudeId, repo, title: "Update docs", branch: "docs" });
  monitor.probeTeleport = async () => ({ sessions });
  monitor.probeGitHub = async target => {
    assert.equal(target, repo);
    return { prs: [{ number: 2, head: "docs", updated_at: new Date().toISOString() }], commits: [] };
  };
  service.claudeStatus = monitor;
  const events = [];
  await new Poller(service.store, service, { enqueue: event => events.push(event) }).pollOnce();
  assert.equal(events[0].event, "finished");
  assert.equal(calls.length, 0);
});

test("polling follows Codex pages, queues the terminal event and stops polling that task", async () => {
  const store = new StateStore(stateFile());
  const service = new Engines(store, new WebhookNotifier(store));
  service.trackSession({ engine: "codex", session_id: codexId, repo, label: "docs" });
  const cursors = [];
  service.listCodexCloudTasks = async ({ cursor }) => {
    cursors.push(cursor);
    return cursor ? { tasks: [{ id: codexId, status: "ready", updated_at: "now" }] }
      : { tasks: [], cursor: "page-two" };
  };
  const events = [];
  const poller = new Poller(store, service, { enqueue: event => events.push(event) });
  await poller.pollOnce();
  await poller.pollOnce();
  assert.deepEqual(cursors, [undefined, "page-two"]);
  assert.equal(events.length, 1);
  assert.equal(events[0].event, "finished");
  assert.equal(events[0].label, "docs");
});

test("Claude sessions default to auto and support per-call permission modes", async () => {
  const service = engines();
  const launch = async (extra = {}) => {
    await service.startSession({ engine: "claude", repo, prompt: "Review", ...extra });
    return calls.filter(c => c.bin === "/usr/bin/script").at(-1).args[1];
  };
  assert.ok((await launch()).endsWith("'--permission-mode' 'auto'"));
  for (const mode of ["auto", "acceptEdits", "default", "dontAsk", "plan"]) {
    assert.ok((await launch({ permission_mode: mode })).endsWith("'--permission-mode' '" + mode + "'"));
  }
  assert.ok((await launch()).endsWith("'--permission-mode' 'auto'"));
  assert.equal(service.getDefaultModels("claude").defaults.claude.permission_mode, "auto");
  assert.equal((await service.getEngineStatus()).default_models.claude.permission_mode, "auto");

  calls.length = 0;
  await assert.rejects(service.startSession({ engine: "claude", repo, prompt: "Review", permission_mode: "bypassPermissions" }),
    { code: "INVALID_ARGUMENT" });
  assert.equal(calls.length, 0);

  await service.startSession({ engine: "codex", repo, environment_id: "demo", prompt: "Review" });
  assert.ok(!calls.at(-1).args.includes("--permission-mode"));
});

test("CLAUDE_PERMISSION_MODE configures Claude launches and rejects unsupported values", async () => {
  const code = [
    "import childProcess from \"node:child_process\";",
    "import { syncBuiltinESMExports } from \"node:module\";",
    "import { EventEmitter } from \"node:events\";",
    "import { PassThrough } from \"node:stream\";",
    "import { pathToFileURL } from \"node:url\";",
    "const launches = [];",
    "childProcess.spawn = (bin, args) => {",
    "  launches.push({ bin, args });",
    "  const child = Object.assign(new EventEmitter(), {",
    "    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough()",
    "  });",
    "  queueMicrotask(() => {",
    "    if (args.includes(\"ls-remote\")) child.stdout.write(\"ref: refs/heads/main\\tHEAD\\n\");",
    "    if (bin === \"/usr/bin/script\") child.stdout.write(\"https://claude.ai/code/cse_permissiontest12345\");",
    "    child.emit(\"close\", 0);",
    "  });",
    "  return child;",
    "};",
    "syncBuiltinESMExports();",
    "const load = name => import(pathToFileURL(process.cwd() + \"/dist/\" + name + \".js\").href);",
    "const { Engines } = await load(\"engines\");",
    "const { StateStore } = await load(\"state\");",
    "const { WebhookNotifier } = await load(\"webhook\");",
    "const { createServer } = await load(\"server\");",
    "const store = new StateStore(process.env.TEST_STATE_FILE);",
    "const service = new Engines(store, new WebhookNotifier(store));",
    "const commands = [];",
    "for (const extra of [{}, { permission_mode: \"auto\" }]) {",
    "  await service.startSession({ engine: \"claude\", repo: \"sample/project\", prompt: \"Review\", ...extra });",
    "  commands.push(launches.filter(c => c.bin === \"/usr/bin/script\").at(-1).args[1]);",
    "}",
    "console.log(JSON.stringify({",
    "  commands,",
    "  defaults: service.getDefaultModels().defaults,",
    "  status: (await service.getEngineStatus()).default_models",
    "}));"
  ].join("\n");
  const run = mode => new Promise((resolve, reject) => {
    const child = orig(process.execPath, ["--input-type=module", "-e", code], {
      env: { ...process.env, CLAUDE_PERMISSION_MODE: mode, TEST_STATE_FILE: stateFile() },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "", err = "";
    child.stdout.on("data", d => out += d);
    child.stderr.on("data", d => err += d);
    child.on("error", reject);
    child.on("close", status => resolve({ status, out, err }));
  });

  const configured = await run("plan");
  assert.equal(configured.status, 0, configured.err);
  const result = JSON.parse(configured.out);
  assert.ok(result.commands[0].endsWith("'--permission-mode' 'plan'"));
  assert.ok(result.commands[1].endsWith("'--permission-mode' 'auto'"));
  assert.equal(result.defaults.claude.permission_mode, "plan");
  assert.equal(result.status.claude.permission_mode, "plan");
  assert.equal(result.defaults.codex.permission_mode, undefined);

  const invalid = await run("bypassPermissions");
  assert.notEqual(invalid.status, 0);
  assert.match(invalid.err, /Invalid CLAUDE_PERMISSION_MODE/);
});
