/**
 * Offline tests for extensions/subagent-parallelism.ts (the cap module) and
 * subagents-command.ts (the /subagents command).
 *
 * Loads the module through jiti with the same aliases as
 * index.test.mjs: subagent-parallelism.ts reaches agentDir()
 * through agent-config.ts, which imports pi's packages.
 *
 * Run from the simple-subagent directory:
 *   node --test extensions/subagent-parallelism.test.mjs
 */

import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const requirePi = createRequire(
  "/opt/node/lib/node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/jiti-loader.js",
);
const { createJiti } = requirePi("jiti");
const jiti = createJiti(import.meta.url, {
  alias: {
    "@earendil-works/pi-coding-agent": "/opt/node/lib/node_modules/@earendil-works/pi-coding-agent/dist/index.js",
    "@earendil-works/pi-ai": "/opt/node/lib/node_modules/@earendil-works/pi-coding-agent/node_modules/@earendil-works/pi-ai/dist/index.js",
  },
});

const {
  DEFAULT_PARALLELISM,
  normalizeParallelism,
  readParallelism,
  writeParallelism,
  createSessionCap,
  effectiveParallelism,
  createParallelismGate,
} = await jiti.import("./subagent-parallelism.ts");
const { createSubagentsCommand } = await jiti.import("./subagents-command.ts");
const { createDispatchMode } = await jiti.import("./dispatch-mode.ts");

// --- fixtures ----------------------------------------------------------------

const createdDirs = [];
after(() => {
  for (const dir of createdDirs) fs.rmSync(dir, { recursive: true, force: true });
});

// A fresh fixture agent dir pointed at by the glue's test seam.
function makeAgentDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "simple-subagent-agents-"));
  createdDirs.push(dir);
  process.env.SIMPLE_SUBAGENT_AGENT_DIR = dir;
  return dir;
}

// Lets parked gate acquires settle on real microtasks; the gate has no timers.
const flush = () => new Promise((resolve) => setImmediate(resolve));

// --- normalizeParallelism ------------------------------------------------------

test("normalizeParallelism accepts an integer >= 1 as a number or numeric string", () => {
  assert.equal(normalizeParallelism(1), 1);
  assert.equal(normalizeParallelism(3), 3);
  assert.equal(normalizeParallelism("3"), 3);
});

test("normalizeParallelism rejects everything else", () => {
  for (const bad of [0, -1, 2.5, "abc", null, undefined, "", " ", NaN, Infinity, true, {}]) {
    assert.equal(normalizeParallelism(bad), null, `rejects ${String(bad)}`);
  }
});

// --- read/write round trip ------------------------------------------------------

test("readParallelism/writeParallelism round trip against a fixture agent dir", () => {
  const dir = makeAgentDir();
  assert.equal(readParallelism(), DEFAULT_PARALLELISM, "a missing file is the default");
  writeParallelism(3);
  assert.equal(readParallelism(), 3);
  assert.deepEqual(
    JSON.parse(fs.readFileSync(path.join(dir, "subagents.json"), "utf8")),
    { parallelism: 3 },
    "the file holds the cap",
  );
});

test("an unparsable or invalid subagents.json falls back to the default", () => {
  const dir = makeAgentDir();
  fs.writeFileSync(path.join(dir, "subagents.json"), "{ parallelism: oops");
  assert.equal(readParallelism(), DEFAULT_PARALLELISM, "corrupt file");
  fs.writeFileSync(path.join(dir, "subagents.json"), JSON.stringify({ parallelism: 0 }));
  assert.equal(readParallelism(), DEFAULT_PARALLELISM, "invalid value");
  fs.writeFileSync(path.join(dir, "subagents.json"), JSON.stringify({}));
  assert.equal(readParallelism(), DEFAULT_PARALLELISM, "missing field");
});

// --- gate semantics (real microtasks) -------------------------------------------

test("gate: capacity 1 runs concurrent acquires exactly one at a time", async () => {
  const gate = createParallelismGate(() => 1);
  let active = 0;
  let maxActive = 0;
  const run = async () => {
    const { release } = await gate.acquire();
    active += 1;
    maxActive = Math.max(maxActive, active);
    await flush();
    active -= 1;
    release();
  };
  await Promise.all([run(), run(), run()]);
  assert.equal(maxActive, 1, "exactly one at a time");
});

test("gate: capacity 3 allows three concurrent; the fourth starts only after the first release", async () => {
  const gate = createParallelismGate(() => 3);
  const releases = [];
  for (let i = 0; i < 3; i++) releases.push((await gate.acquire()).release);
  let fourthStarted = false;
  const fourth = gate.acquire().then((a) => {
    fourthStarted = true;
    a.release();
  });
  await flush();
  assert.equal(fourthStarted, false, "the fourth parks at capacity 3");
  releases[0]();
  await fourth;
  assert.equal(fourthStarted, true, "the fourth starts after the first release");
});

test("gate: a capacity bump via wake() unblocks a parked acquire", async () => {
  let cap = 1;
  const gate = createParallelismGate(() => cap);
  const { release } = await gate.acquire();
  let parkedStarted = false;
  const parked = gate.acquire().then((a) => {
    parkedStarted = true;
    a.release();
  });
  await flush();
  assert.equal(parkedStarted, false, "the acquire parks at capacity 1");
  cap = 2;
  gate.wake();
  await parked;
  assert.equal(parkedStarted, true, "the bump unblocks the parked acquire");
  release();
});

test("gate: cap 2 with an active parent admits two children (parent yields); the third parks; a freed slot goes to the parked dispatch, then back to the parent", async () => {
  const gate = createParallelismGate(() => 2);
  gate.setParentActive(true);
  const a = (await gate.acquire()).release;
  const bAcq = await gate.acquire();
  const b = bAcq.release;
  let thirdStarted = false;
  const third = gate.acquire().then((r) => {
    thirdStarted = true;
    return r.release;
  });
  await flush();
  assert.equal(thirdStarted, false, "the third parks at cap 2");
  a();
  const c = await third;
  assert.equal(thirdStarted, true, "the freed slot goes to the parked dispatch");
  b();
  assert.equal(gate.used(), 2, "the resumed parent holds the other slot beside the running child");
  const d = (await gate.acquire()).release;
  assert.equal(gate.used(), 2, "the new dispatch made the parent yield again");
  c();
  d();
});

test("gate: a yielding dispatch keeps the parent paused until a child finishes", async () => {
  const gate = createParallelismGate(() => 2);
  gate.setParentActive(true);
  (await gate.acquire()).release; // child 1
  const yielding = await gate.acquire(); // child 2, parent yields
  let resumed = false;
  yielding.resume.then(() => {
    resumed = true;
  });
  await flush();
  assert.equal(resumed, false, "the parent stays paused while both children run");
  assert.equal(gate.used(), 2, "two children occupy the cap");
});

test("gate: cap 1 with an active parent keeps dispatches sequential", async () => {
  const gate = createParallelismGate(() => 1);
  gate.setParentActive(true);
  const a = (await gate.acquire()).release;
  let secondStarted = false;
  const second = gate.acquire().then((r) => {
    secondStarted = true;
    return r.release;
  });
  await flush();
  assert.equal(secondStarted, false, "the second parks while the parent or child holds the slot");
  a();
  const b = await second;
  b();
});

// --- createSessionCap / effectiveParallelism ------------------------------------

test("createSessionCap starts null; set/get round trip; set(null) clears", () => {
  const cap = createSessionCap();
  assert.equal(cap.get(), null, "starts null");
  cap.set(3);
  assert.equal(cap.get(), 3, "round trip");
  cap.set(null);
  assert.equal(cap.get(), null, "set(null) clears");
});

test("effectiveParallelism: a null cap falls back to readParallelism(); a set cap wins over the file", () => {
  makeAgentDir();
  const cap = createSessionCap();
  assert.equal(
    effectiveParallelism(cap),
    readParallelism(),
    "null falls back to the persisted default",
  );
  writeParallelism(5);
  assert.equal(effectiveParallelism(cap), 5, "null still reads the file");
  cap.set(3);
  assert.equal(effectiveParallelism(cap), 3, "a set cap wins regardless of the file");
  assert.equal(readParallelism(), 5, "the file is untouched by the session cap");
});

// --- the /subagents command (fake ctx) ------------------------------------

// A fake ExtensionCommandContext whose select echoes back one of the options
// the command offered (by index), so the test does not pin the label text.
function makeCommandCtx({ hasUI, selectIndex, inputValue, notes, calls }) {
  return {
    hasUI,
    ui: {
      select: async (_title, options) => {
        calls.select.push(options);
        return selectIndex === null ? undefined : options[selectIndex];
      },
      input: async (_title, _placeholder) => {
        calls.input.push(true);
        return inputValue;
      },
      notify: (message, level) => notes.push({ message, level }),
    },
  };
}

function makeCommandHarness() {
  const notes = [];
  const calls = { select: [], input: [] };
  const sessionCap = createSessionCap();
  const dispatchMode = createDispatchMode();
  const gate = createParallelismGate(() => effectiveParallelism(sessionCap));
  return { notes, calls, gate, sessionCap, dispatchMode, command: createSubagentsCommand(gate, sessionCap, dispatchMode) };
}

test("command: item 2 with input '3' writes 3 and notifies the new value", async () => {
  makeAgentDir();
  const h = makeCommandHarness();
  const ctx = makeCommandCtx({ hasUI: true, selectIndex: 1, inputValue: "3", ...h });
  await h.command.handler("", ctx);
  assert.equal(readParallelism(), 3, "the cap is persisted");
  assert.ok(
    h.notes.some((n) => n.level !== "error" && n.message.includes("3")),
    `notifies the new value; got: ${JSON.stringify(h.notes)}`,
  );
});

test("command: item 2 writes the file and leaves the session cap untouched", async () => {
  const dir = makeAgentDir();
  const h = makeCommandHarness();
  const ctx = makeCommandCtx({ hasUI: true, selectIndex: 1, inputValue: "3", ...h });
  await h.command.handler("", ctx);
  assert.ok(fs.existsSync(path.join(dir, "subagents.json")), "the file is written");
  assert.equal(readParallelism(), 3, "the cap is persisted");
  assert.equal(h.sessionCap.get(), null, "item 2 does not touch the session cap");
});

test("command: input '0' notifies an error naming the rule and writes nothing", async () => {
  const dir = makeAgentDir();
  const h = makeCommandHarness();
  const ctx = makeCommandCtx({ hasUI: true, selectIndex: 1, inputValue: "0", ...h });
  await h.command.handler("", ctx);
  assert.ok(
    h.notes.some((n) => n.level === "error" && n.message.includes("integer >= 1")),
    `error names the rule; got: ${JSON.stringify(h.notes)}`,
  );
  assert.ok(!fs.existsSync(path.join(dir, "subagents.json")), "writes nothing");
});

test("command: cancel at the select or the input writes nothing", async () => {
  const dir = makeAgentDir();
  {
    const h = makeCommandHarness();
    const ctx = makeCommandCtx({ hasUI: true, selectIndex: null, inputValue: "3", ...h });
    await h.command.handler("", ctx);
    assert.equal(h.calls.input.length, 0, "a select cancel opens no input");
    assert.ok(!fs.existsSync(path.join(dir, "subagents.json")), "select cancel writes nothing");
  }
  {
    const h = makeCommandHarness();
    const ctx = makeCommandCtx({ hasUI: true, selectIndex: 1, inputValue: undefined, ...h });
    await h.command.handler("", ctx);
    assert.ok(!fs.existsSync(path.join(dir, "subagents.json")), "input cancel writes nothing");
  }
});

test("command: item 1 with input '3' sets the session cap, writes no file, and says new sessions use the default", async () => {
  const dir = makeAgentDir();
  const h = makeCommandHarness();
  const ctx = makeCommandCtx({ hasUI: true, selectIndex: 0, inputValue: "3", ...h });
  await h.command.handler("", ctx);
  assert.equal(h.sessionCap.get(), 3, "the session cap is set");
  assert.ok(!fs.existsSync(path.join(dir, "subagents.json")), "item 1 writes no file");
  assert.ok(
    h.notes.some((n) => n.level !== "error" && n.message.includes("new sessions use the default")),
    `notify says new sessions use the default; got: ${JSON.stringify(h.notes)}`,
  );
});

test("command: item 1 with input '0' notifies an error and leaves the session cap unchanged", async () => {
  makeAgentDir();
  const h = makeCommandHarness();
  const ctx = makeCommandCtx({ hasUI: true, selectIndex: 0, inputValue: "0", ...h });
  await h.command.handler("", ctx);
  assert.ok(
    h.notes.some((n) => n.level === "error" && n.message.includes("integer >= 1")),
    `error names the rule; got: ${JSON.stringify(h.notes)}`,
  );
  assert.equal(h.sessionCap.get(), null, "session cap unchanged");
});

test("command: without a UI, notifies the current value and touches nothing", async () => {
  const dir = makeAgentDir();
  writeParallelism(2);
  const h = makeCommandHarness();
  const ctx = makeCommandCtx({ hasUI: false, selectIndex: 0, inputValue: "3", ...h });
  await h.command.handler("", ctx);
  assert.ok(
    h.notes.some((n) => n.message.includes("2")),
    `notifies the current value; got: ${JSON.stringify(h.notes)}`,
  );
  assert.equal(h.calls.select.length, 0, "no select without a UI");
  assert.equal(h.calls.input.length, 0, "no input without a UI");
  assert.equal(readParallelism(), 2, "nothing written");
});

test("command: item 3 toggles the dispatch mode, writes no file, and opens no input", async () => {
  const dir = makeAgentDir();
  const h = makeCommandHarness();
  const ctx = makeCommandCtx({ hasUI: true, selectIndex: 2, inputValue: "x", ...h });
  await h.command.handler("", ctx);
  assert.equal(h.dispatchMode.get(), true, "the first toggle sets background");
  assert.ok(
    h.notes.some((n) => n.level !== "error" && n.message.includes("background")),
    `notifies the new mode; got: ${JSON.stringify(h.notes)}`,
  );
  assert.equal(h.calls.input.length, 0, "the toggle opens no input");
  assert.ok(!fs.existsSync(path.join(dir, "subagents.json")), "the toggle writes no file");
  const ctx2 = makeCommandCtx({ hasUI: true, selectIndex: 2, inputValue: "x", ...h });
  await h.command.handler("", ctx2);
  assert.equal(h.dispatchMode.get(), false, "the second toggle returns to foreground");
});

test("command: without a UI, notifies the dispatch mode", async () => {
  makeAgentDir();
  const h = makeCommandHarness();
  const ctx = makeCommandCtx({ hasUI: false, selectIndex: 0, inputValue: "3", ...h });
  await h.command.handler("", ctx);
  assert.ok(
    h.notes.some((n) => n.message.includes("foreground")),
    `notifies the dispatch mode; got: ${JSON.stringify(h.notes)}`,
  );
});

test("command: the description mentions the dispatch-mode toggle", () => {
  const h = makeCommandHarness();
  assert.match(
    h.command.description,
    /dispatch mode/i,
    `the user-visible description names the toggle; got: ${h.command.description}`,
  );
});