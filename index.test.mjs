/**
 * Offline test for index.ts — the simple-subagent pi extension glue.
 *
 * Loads the extension through jiti with a fake ExtensionAPI and asserts
 * registration, the model-validation rejection paths, the no-spawn guard,
 * the bash guardrail, and the thinking-level validation. NO real child is
 * ever spawned: SIMPLE_SUBAGENT_OFFLINE_NO_SPAWN is set for every fixture,
 * so the glue's no-spawn guard refuses even a validation bug that would
 * reach runSubagent — the suite fails cleanly instead of hanging on a live
 * child. Good-model acceptance is covered by lib.test.ts and the
 * subagent-foreground regression.
 *
 * Run from the simple-subagent directory: node --test index.test.mjs
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Hermeticity: while this is set, the glue's execute() refuses to spawn a
// child (the no-spawn guard seam in subagent-tool.ts), so even a future
// broken validation fails this suite cleanly instead of running a real
// nested pi.
process.env.SIMPLE_SUBAGENT_OFFLINE_NO_SPAWN = "1";

// Load jiti from pi's own in-tree node_modules and alias the host-provided
// packages to the in-tree build.
const requirePi = createRequire(
  "/opt/node/lib/node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/jiti-loader.js",
);
const { createJiti } = requirePi("jiti");
const jiti = createJiti(import.meta.url, {
  alias: {
    "@earendil-works/pi-coding-agent": "/opt/node/lib/node_modules/@earendil-works/pi-coding-agent/dist/index.js",
    "@earendil-works/pi-ai": "/opt/node/lib/node_modules/@earendil-works/pi-coding-agent/node_modules/@earendil-works/pi-ai/dist/index.js",
    typebox: "/opt/node/lib/node_modules/@earendil-works/pi-coding-agent/node_modules/typebox/build/index.mjs",
  },
});

let extModulePromise;
function loadExtension() {
  if (!extModulePromise) extModulePromise = jiti.import("./index.ts", { default: true });
  return extModulePromise;
}

// --- fixtures ----------------------------------------------------------------

const createdDirs = [];
function cleanupDirs() {
  for (const dir of createdDirs) fs.rmSync(dir, { recursive: true, force: true });
}
process.on("exit", cleanupDirs);

// The fixture models.json: provider local-llm with the two models, each
// declaring thinking levels xhigh/high (matches the real container config's
// shape), plus hidden-high (its map hides high) and plain-noreason (no
// reasoning flag, no map) for the findings 3/4 pins.
const FIXTURE_MODELS_JSON = {
  providers: {
    "local-llm": {
      baseUrl: "http://127.0.0.1:8080/v1",
      api: "openai-completions",
      apiKey: "local",
      models: [
        {
          id: "qwen4-35b-a3b",
          reasoning: true,
          thinkingLevelMap: { xhigh: "xhigh", high: "high" },
          maxTokens: 250000,
          contextWindow: 800000,
          input: ["text"],
        },
        {
          id: "qwen3.8-27b",
          reasoning: true,
          thinkingLevelMap: { xhigh: "xhigh", high: "high" },
          maxTokens: 200000,
          contextWindow: 240000,
          input: ["text"],
        },
        {
          id: "hidden-high",
          reasoning: true,
          thinkingLevelMap: { xhigh: "xhigh", high: null },
          maxTokens: 250000,
          contextWindow: 800000,
          input: ["text"],
        },
        {
          id: "plain-noreason",
          maxTokens: 200000,
          contextWindow: 240000,
          input: ["text"],
        },
      ],
    },
  },
};

// Session model constant for the bare-thinking pins (only the fields
// getSupportedThinkingLevels reads, plus provider/id for the error).
const SESSION_MODEL = {
  provider: "local-llm",
  id: "qwen4-35b-a3b",
  reasoning: true,
  thinkingLevelMap: { xhigh: "xhigh", high: "high" },
};

// What pi resolves the fixture catalog's enabledModels ("local-llm/*") to:
// every fixture model, as ScopedModel shapes. The finding-6 gate consumes
// pi's resolved session scope (ctx.scopedModels), so the offline fake ctx
// carries the scope pi would compute.
const FIXTURE_SCOPE = [
  { model: { provider: "local-llm", id: "qwen4-35b-a3b" } },
  { model: { provider: "local-llm", id: "qwen3.8-27b" } },
  { model: { provider: "local-llm", id: "hidden-high" } },
  { model: { provider: "local-llm", id: "plain-noreason" } },
];

// Creates a fixture agent dir (settings.json + models.json) and points the
// glue's test seam at it.
function makeAgentDir({ packages = [], enabledModels = ["local-llm/*"] } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "simple-subagent-agent-"));
  createdDirs.push(dir);
  fs.writeFileSync(
    path.join(dir, "settings.json"),
    JSON.stringify({ packages, enabledModels }, null, 2),
  );
  fs.writeFileSync(
    path.join(dir, "models.json"),
    JSON.stringify(FIXTURE_MODELS_JSON, null, 2),
  );
  process.env.SIMPLE_SUBAGENT_AGENT_DIR = dir;
  return dir;
}

// --- fake ExtensionAPI ---------------------------------------------------------

function makeFakePi() {
  const registered = { tools: [], commands: [], handlers: {}, activeTools: undefined };
  const entries = [];
  const fakePi = {
    registerTool: (tool) => registered.tools.push(tool),
    registerCommand: (name, options) => registered.commands.push({ name, ...options }),
    on: (event, handler) => {
      registered.handlers[event] = handler;
    },
    appendEntry: (customType, data) => entries.push({ customType, data }),
    // Defaults to every registered tool (pi activates direct tools on
    // registration); tests override activeTools to simulate sessions whose
    // active set differs, like a child with the dispatch tools excluded.
    getActiveTools: () => registered.activeTools ?? registered.tools.map((t) => t.name),
  };
  return { fakePi, registered, entries };
}

// Loads the extension fresh (new factory invocation -> fresh closure state)
// against the current SIMPLE_SUBAGENT_AGENT_DIR fixture.
async function loadFresh() {
  const ext = await loadExtension();
  const { fakePi, registered } = makeFakePi();
  ext(fakePi);
  return registered;
}

function makeCtx(overrides = {}) {
  return {
    cwd: os.tmpdir(),
    hasUI: false,
    mode: "json",
    isIdle: () => true,
    isProjectTrusted: () => true,
    ui: { notify: () => {}, setStatus: () => {} },
    ...overrides,
  };
}

const textOf = (result) => result.content.map((part) => part.text ?? "").join("");

// --- 1. registration ------------------------------------------------------------

test("registers the subagent tool (cap enforced in-tool, exact six-property schema), subagent_wait, subagent_kill, /parallel-subagents, and the event handlers", async () => {
  makeAgentDir();
  const { tools, commands, handlers } = await loadFresh();

  const subagent = tools.find((t) => t.name === "subagent");
  assert.ok(subagent, "subagent tool registered");
  assert.notEqual(
    subagent.executionMode,
    "sequential",
    "the cap is enforced inside the tool, not by executionMode",
  );
  const props = Object.keys(subagent.parameters.properties ?? {});
  assert.deepEqual(
    [...props].sort(),
    ["background", "model", "prompt", "prompt_file", "resume", "thinking", "tools"],
    "schema has exactly the seven properties",
  );
  assert.ok(!props.includes("timeout"), "no timeout property");

  assert.ok(
    tools.some((t) => t.name === "subagent_wait"),
    "subagent_wait tool registered",
  );
  assert.ok(
    tools.some((t) => t.name === "subagent_kill"),
    "subagent_kill tool registered",
  );
  assert.ok(
    commands.some((c) => c.name === "parallel-subagents"),
    "parallel-subagents command registered",
  );
  for (const event of ["agent_start", "agent_settled", "tool_call", "session_shutdown", "session_start"]) {
    assert.equal(typeof handlers[event], "function", `${event} handler registered`);
  }
});

// --- 2. model validation (rejection paths only; no real child is spawned) ---------

test("subagent: rejects an unconfigured model ('not available') and a double thinking-level spec ('one place') before spawning", async () => {
  const dir = makeAgentDir();
  const { tools } = await loadFresh();
  const subagent = tools.find((t) => t.name === "subagent");
  const ctx = makeCtx({ cwd: dir });

  // Unconfigured model: rejection happens before any spawn (the offline
  // harness never spawns; if the glue spawned here, this test would hang or
  // fail on the child's output instead of returning the pinned result).
  const r1 = await subagent.execute(
    "call-1",
    { prompt: "do the thing", model: "claude-opus-5-5-xhigh-fast" },
    undefined,
    undefined,
    ctx,
  );
  assert.equal(r1.isError, true, "unconfigured model must return an error result");
  const text1 = textOf(r1);
  assert.ok(text1.includes("not available"), text1);
  assert.ok(text1.includes("claude-opus-5-5-xhigh-fast"), `error names the spec: ${text1}`);

  // Level in the model spec AND a separate thinking: must be rejected as a
  // single-place violation, again without spawning.
  const r2 = await subagent.execute(
    "call-2",
    { prompt: "do the thing", model: "local-llm/qwen4-35b-a3b:xhigh", thinking: "high" },
    undefined,
    undefined,
    ctx,
  );
  assert.equal(r2.isError, true, "double level spec must return an error result");
  const text2 = textOf(r2);
  assert.ok(text2.includes("one place"), text2);
});

// Interrogate finding 6 (2026-12-08): the enabledModels gate decides
// membership against pi's resolved session scope (ctx.scopedModels), not
// against a re-match of the configured patterns. A pi-valid pattern the
// narrow dialect rejected (a case-differing glob) must enable the model
// pi scopes under it.
test("subagent: the enabledModels gate honors pi's resolved session scope", async () => {
  const dir = makeAgentDir({ enabledModels: ["Local-LLM/*"] });
  const { tools } = await loadFresh();
  const subagent = tools.find((t) => t.name === "subagent");
  const r = await subagent.execute(
    "call-1",
    { prompt: "do the thing", model: "local-llm/qwen4-35b-a3b" },
    undefined,
    undefined,
    makeCtx({ cwd: dir, scopedModels: FIXTURE_SCOPE }),
  );
  assert.ok(textOf(r).includes("spawn refused"), `governance must pass: ${textOf(r)}`);
});

test("subagent: configured enabledModels with an empty session scope fails closed", async () => {
  const dir = makeAgentDir(); // default enabledModels ["local-llm/*"]
  const { tools } = await loadFresh();
  const subagent = tools.find((t) => t.name === "subagent");
  // No scopedModels on the ctx: pi resolved no models for the session
  // (zero-match patterns, or a runtime that wires no scope).
  const r = await subagent.execute(
    "call-1",
    { prompt: "do the thing", model: "local-llm/qwen4-35b-a3b" },
    undefined,
    undefined,
    makeCtx({ cwd: dir }),
  );
  assert.equal(r.isError, true, "an empty scope under configured patterns must reject");
  const text = textOf(r);
  assert.ok(text.includes("local-llm/*"), text);
  assert.ok(text.includes("session scope is empty"), text);
  assert.ok(!text.includes("spawn refused"), `rejected before the spawn guard: ${text}`);
});

// Interrogate finding 13 (2026-12-08): readJsonFile collapsed a missing file
// and a parse failure into the same empty config, so a one-character
// models.json typo rejected every delegation with a dangling empty
// "Allowed models: " and no way to locate the cause. The fix mirrors pi's
// ModelConfig.load: ENOENT stays a legitimately empty config; a read/parse
// failure fails closed with a loud, actionable error naming the file.
test("subagent: an unparsable models.json fails closed with an actionable error naming the file", async () => {
  const dir = makeAgentDir();
  // The finding's PROBE E fixture, verbatim.
  fs.writeFileSync(path.join(dir, "models.json"), "{ providers: oops");
  const { tools } = await loadFresh();
  const subagent = tools.find((t) => t.name === "subagent");
  const r = await subagent.execute(
    "call-1",
    { prompt: "do the thing", model: "local-llm/qwen4-35b-a3b" },
    undefined,
    undefined,
    makeCtx({ cwd: dir, scopedModels: FIXTURE_SCOPE }),
  );
  assert.equal(r.isError, true, "an unreadable catalog must return an error result");
  const text = textOf(r);
  assert.ok(text.includes("models.json"), `error names the file: ${text}`);
  assert.ok(text.includes("File: "), `error carries the path: ${text}`);
  assert.match(text, /failed to parse models\.json/i, `error mirrors pi's loader: ${text}`);
  assert.ok(!text.includes("Allowed models:"), `no dangling empty allowlist: ${text}`);
  assert.ok(!text.includes("spawn refused"), `rejected before the spawn guard: ${text}`);
});

test("subagent: an unparsable settings.json fails closed the same way (shared read path)", async () => {
  const dir = makeAgentDir();
  fs.writeFileSync(path.join(dir, "settings.json"), "{ enabledModels: oops");
  const { tools } = await loadFresh();
  const subagent = tools.find((t) => t.name === "subagent");
  const r = await subagent.execute(
    "call-1",
    { prompt: "do the thing", model: "local-llm/qwen4-35b-a3b" },
    undefined,
    undefined,
    makeCtx({ cwd: dir, scopedModels: FIXTURE_SCOPE }),
  );
  assert.equal(r.isError, true, "an unreadable settings file must return an error result");
  const text = textOf(r);
  assert.ok(text.includes("settings.json"), `error names the file: ${text}`);
  assert.match(text, /failed to parse settings\.json/i, `error mirrors pi's loader: ${text}`);
  assert.ok(!text.includes("spawn refused"), `rejected before the spawn guard: ${text}`);
});

test("subagent: a missing models.json stays a legitimately empty config, not a config error", async () => {
  const dir = makeAgentDir();
  // ENOENT: pi treats a missing models.json as an empty provider map; that is
  // a legitimately empty catalog, not a config error.
  fs.rmSync(path.join(dir, "models.json"));
  const { tools } = await loadFresh();
  const subagent = tools.find((t) => t.name === "subagent");
  const r = await subagent.execute(
    "call-1",
    { prompt: "do the thing", model: "local-llm/qwen4-35b-a3b" },
    undefined,
    undefined,
    makeCtx({ cwd: dir, scopedModels: FIXTURE_SCOPE }),
  );
  assert.equal(r.isError, true, "an empty catalog rejects any model");
  const text = textOf(r);
  assert.ok(text.includes("not available"), `ordinary gate rejection: ${text}`);
  assert.ok(!/failed to (parse|load)/i.test(text), `missing is not a config error: ${text}`);
});

// --- 3. no-spawn guard (hermeticity seam) -----------------------------------------

test("guard: SIMPLE_SUBAGENT_OFFLINE_NO_SPAWN refuses the spawn even for a valid model", async () => {
  const dir = makeAgentDir();
  const { tools } = await loadFresh();
  const subagent = tools.find((t) => t.name === "subagent");
  // A fully valid model spec: without the guard this would spawn a real
  // child; with it, execute() must return the guard's error instead.
  const r = await subagent.execute(
    "call-1",
    { prompt: "do the thing", model: "local-llm/qwen4-35b-a3b" },
    undefined,
    undefined,
    makeCtx({ cwd: dir, scopedModels: FIXTURE_SCOPE }),
  );
  assert.equal(r.isError, true, "the guard must refuse, not spawn");
  assert.ok(textOf(r).includes("spawn refused"), textOf(r));
});

// --- 4. bash guardrail -------------------------------------------------------------

test("guardrail: blocks nested pi runs in bash, passes everything else", async () => {
  makeAgentDir();
  const { handlers } = await loadFresh();
  const bashHandler = handlers["tool_call"];
  const tryBash = (command) =>
    bashHandler(
      { type: "tool_call", toolCallId: "t1", toolName: "bash", input: { command } },
      makeCtx(),
    );

  const blocked = [
    'pi -p "$(cat prompt.md)"',
    "timeout 3600 pi -p \"hi\"",
    "nohup pi -p 'x' > out.log 2>&1 &",
    "echo start && pi -p 'task' && echo done",
    "pi --mode json -p task",
  ];
  const allowed = [
    "echo pi -p is just text",
    "pi --version",
    "grep -r 'pi -p' .",
    "cargo build && rustc main.rs",
  ];
  for (const c of blocked) {
    const r = await tryBash(c);
    assert(r?.block === true, `should BLOCK: ${c} -> ${JSON.stringify(r)}`);
    assert.ok(
      r.reason.includes("must use the subagent tool"),
      `a dispatch-capable session is pointed at the tool: ${c} -> ${r.reason}`,
    );
  }
  for (const c of allowed) {
    const r = await tryBash(c);
    assert(!r?.block, `should ALLOW: ${c} -> ${JSON.stringify(r)}`);
  }
  const notBash = await bashHandler(
    { type: "tool_call", toolCallId: "t1", toolName: "read", input: {} },
    makeCtx(),
  );
  assert(!notBash?.block, "non-bash events pass through");
});

test("guardrail: the block reason adapts to dispatch availability", async () => {
  makeAgentDir();
  const registered = await loadFresh();
  const bashHandler = registered.handlers["tool_call"];
  const block = () =>
    bashHandler(
      { type: "tool_call", toolCallId: "t1", toolName: "bash", input: { command: "pi -p task" } },
      makeCtx(),
    );

  // A session with the subagent tool active is pointed at the tool.
  const parentReason = block()?.reason;
  assert.ok(parentReason?.includes("must use the subagent tool"), parentReason);

  // A child's active set never carries the dispatch tools (buildChildArgs
  // excludes them): the reason says the session cannot dispatch instead of
  // naming an absent tool, and the block still fires.
  registered.activeTools = ["read", "bash"];
  const childReason = block()?.reason;
  assert.ok(childReason?.includes("no subagent tool"), childReason);
  assert.ok(!childReason?.includes("must use the subagent tool"), childReason);
});

// --- 5. thinking level validation (interrogate findings 3 and 4) -------------------

test("subagent: bare thinking 'max' on the session model is rejected, naming the available set", async () => {
  makeAgentDir();
  const { tools } = await loadFresh();
  const subagent = tools.find((t) => t.name === "subagent");
  const r = await subagent.execute(
    "call-1",
    { prompt: "do the thing", thinking: "max" },
    undefined,
    undefined,
    makeCtx({ model: SESSION_MODEL }),
  );
  assert.equal(r.isError, true, "an undeclared bare thinking level must be rejected");
  const text = textOf(r);
  assert.ok(text.includes("'max'"), text);
  assert.ok(
    text.includes("Available levels: off, minimal, low, medium, high, xhigh"),
    text,
  );
  assert.ok(!text.includes("spawn refused"), `rejected before the spawn guard: ${text}`);
});

test("subagent: bare thinking 'xhigh' on the session model passes governance", async () => {
  makeAgentDir();
  const { tools } = await loadFresh();
  const subagent = tools.find((t) => t.name === "subagent");
  const r = await subagent.execute(
    "call-1",
    { prompt: "do the thing", thinking: "xhigh" },
    undefined,
    undefined,
    makeCtx({ model: SESSION_MODEL }),
  );
  assert.ok(textOf(r).includes("spawn refused"), textOf(r));
});

test("subagent: bare thinking with no session model fails closed, naming the cause", async () => {
  const dir = makeAgentDir();
  const { tools } = await loadFresh();
  const subagent = tools.find((t) => t.name === "subagent");
  const r = await subagent.execute(
    "call-1",
    { prompt: "do the thing", thinking: "high" },
    undefined,
    undefined,
    makeCtx({ cwd: dir }),
  );
  assert.equal(r.isError, true, "a bare thinking level must fail closed without a session model");
  assert.ok(textOf(r).includes("no current model"), textOf(r));
});

test("subagent: a model without :level plus a provider-default thinking level passes governance", async () => {
  makeAgentDir();
  const { tools } = await loadFresh();
  const subagent = tools.find((t) => t.name === "subagent");
  const r = await subagent.execute(
    "call-1",
    { prompt: "do the thing", model: "local-llm/qwen4-35b-a3b", thinking: "medium" },
    undefined,
    undefined,
    makeCtx({ scopedModels: FIXTURE_SCOPE }),
  );
  assert.ok(textOf(r).includes("spawn refused"), textOf(r));
});

test("subagent: a bare model plus thinking 'max' is rejected; xhigh/max are opt-in", async () => {
  makeAgentDir();
  const { tools } = await loadFresh();
  const subagent = tools.find((t) => t.name === "subagent");
  const r = await subagent.execute(
    "call-1",
    { prompt: "do the thing", model: "local-llm/qwen4-35b-a3b", thinking: "max" },
    undefined,
    undefined,
    makeCtx({ scopedModels: FIXTURE_SCOPE }),
  );
  assert.equal(r.isError, true, "an opt-in level the model does not declare must be rejected");
  const text = textOf(r);
  assert.ok(text.includes("'max'"), text);
  assert.ok(
    text.includes("Available levels: off, minimal, low, medium, high, xhigh"),
    text,
  );
  assert.ok(!text.includes("spawn refused"), `rejected before the spawn guard: ${text}`);
});

test("subagent: a hidden level is rejected and never offered in the available list", async () => {
  makeAgentDir();
  const { tools } = await loadFresh();
  const subagent = tools.find((t) => t.name === "subagent");
  const r = await subagent.execute(
    "call-1",
    { prompt: "do the thing", model: "local-llm/hidden-high:high" },
    undefined,
    undefined,
    makeCtx({ scopedModels: FIXTURE_SCOPE }),
  );
  assert.equal(r.isError, true, "a hidden level must not be delegatable");
  assert.equal(
    textOf(r),
    "Model 'local-llm/hidden-high' does not declare thinking level 'high'. Available levels: off, minimal, low, medium, xhigh",
  );
});

test("subagent: a map-omitted level is delegatable on a reasoning model", async () => {
  makeAgentDir();
  const { tools } = await loadFresh();
  const subagent = tools.find((t) => t.name === "subagent");
  const r = await subagent.execute(
    "call-1",
    { prompt: "do the thing", model: "local-llm/hidden-high:low" },
    undefined,
    undefined,
    makeCtx({ scopedModels: FIXTURE_SCOPE }),
  );
  assert.ok(textOf(r).includes("spawn refused"), textOf(r));
});

test("subagent: a non-reasoning model declares only off", async () => {
  makeAgentDir();
  const { tools } = await loadFresh();
  const subagent = tools.find((t) => t.name === "subagent");
  const pass = await subagent.execute(
    "call-1",
    { prompt: "do the thing", model: "local-llm/plain-noreason:off" },
    undefined,
    undefined,
    makeCtx({ scopedModels: FIXTURE_SCOPE }),
  );
  assert.ok(textOf(pass).includes("spawn refused"), textOf(pass));
  const reject = await subagent.execute(
    "call-2",
    { prompt: "do the thing", model: "local-llm/plain-noreason:low" },
    undefined,
    undefined,
    makeCtx({ scopedModels: FIXTURE_SCOPE }),
  );
  assert.equal(reject.isError, true, "a level outside 'off' must be rejected on a non-reasoning model");
  assert.ok(
    textOf(reject).includes("Available levels: off"),
    textOf(reject),
  );
});
// --- resume argument ------------------------------------------------------------

test("subagent: resume combined with model or tools errors before spawning", async () => {
  makeAgentDir();
  const { tools } = await loadFresh();
  const subagent = tools.find((t) => t.name === "subagent");
  const r = await subagent.execute(
    "c1",
    { prompt: "go", resume: "sub-1", model: "local-llm/qwen4-35b-a3b" },
    undefined,
    undefined,
    makeCtx(),
  );
  assert.equal(r.isError, true, "resume + model must error");
  assert.match(textOf(r), /resume/);
});

test("subagent: resume of an unknown id errors naming the live ids", async () => {
  makeAgentDir();
  const { tools } = await loadFresh();
  const subagent = tools.find((t) => t.name === "subagent");
  const r = await subagent.execute("c1", { prompt: "go", resume: "nope" }, undefined, undefined, makeCtx());
  assert.equal(r.isError, true, "unknown resume id must error");
  assert.match(textOf(r), /No subagent/);
});

test("subagent: session_start rehydrates resume records from session custom entries", async () => {
  makeAgentDir();
  const { tools, handlers } = await loadFresh();
  const subagent = tools.find((t) => t.name === "subagent");
  handlers.session_start({}, {
    sessionManager: {
      getBranch: () => [
        {
          type: "custom",
          customType: "simple-subagent",
          data: { id: "sub-9", sessionId: "sess-9", cwd: "/cwd", childArgs: [], status: "done", startedAt: 1 },
        },
      ],
    },
  });
  const r = await subagent.execute("c1", { prompt: "go", resume: "sub-9" }, undefined, undefined, makeCtx());
  assert.ok(!textOf(r).includes("No subagent"), `rehydrated id must resolve: ${textOf(r)}`);
  assert.match(textOf(r), /spawn refused/, "the resumed run reaches the offline spawn guard");
});
