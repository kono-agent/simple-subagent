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
const { readCloudParent, writeCloudParent } = await jiti.import("./agent-config.ts");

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

// --- readCloudParent (the settings.json toggle) ----------------------------------

test("readCloudParent: only a literal true turns the cloud-parent exemption on", () => {
  const dir = makeAgentDir();
  const settings = path.join(dir, "settings.json");
  assert.equal(readCloudParent(), false, "a missing settings.json is off");
  const write = (value) =>
    fs.writeFileSync(settings, typeof value === "string" ? value : JSON.stringify(value));
  write({});
  assert.equal(readCloudParent(), false, "a missing key is off");
  write({ subagentCloudParent: false });
  assert.equal(readCloudParent(), false, "an explicit false is off");
  write({ subagentCloudParent: true });
  assert.equal(readCloudParent(), true, "a literal true is on");
  write({ subagentCloudParent: "true" });
  assert.equal(readCloudParent(), false, "the string 'true' is not a literal true");
  write({ subagentCloudParent: 1 });
  assert.equal(readCloudParent(), false, "1 is not a literal true");
  write("{ subagentCloudParent: oops");
  assert.equal(readCloudParent(), false, "an unparsable file fails closed to off");
});

// --- writeCloudParent (the settings.json write side) -----------------------------

test("writeCloudParent: round trip against a missing file, toggling on and back off", () => {
  const dir = makeAgentDir();
  const settings = path.join(dir, "settings.json");
  assert.equal(readCloudParent(), false, "off before any write");
  const written = writeCloudParent(true);
  assert.deepEqual(written, { ok: true }, "the write reports success");
  assert.deepEqual(JSON.parse(fs.readFileSync(settings, "utf8")), {
    subagentCloudParent: true,
  });
  assert.equal(readCloudParent(), true, "the read sees the write");
  writeCloudParent(false);
  assert.equal(readCloudParent(), false, "toggling back off");
  assert.deepEqual(JSON.parse(fs.readFileSync(settings, "utf8")), {
    subagentCloudParent: false,
  });
});

test("writeCloudParent: merges into the existing settings.json, preserving pi's keys", () => {
  const dir = makeAgentDir();
  const settings = path.join(dir, "settings.json");
  fs.writeFileSync(
    settings,
    JSON.stringify({ enabledModels: ["local-llm/*"], compaction: { enabled: true } }),
  );
  const written = writeCloudParent(true);
  assert.deepEqual(written, { ok: true });
  assert.deepEqual(JSON.parse(fs.readFileSync(settings, "utf8")), {
    enabledModels: ["local-llm/*"],
    compaction: { enabled: true },
    subagentCloudParent: true,
  });
});

test("writeCloudParent: refuses an unparsable or non-object settings.json and leaves it untouched", () => {
  const dir = makeAgentDir();
  const settings = path.join(dir, "settings.json");
  fs.writeFileSync(settings, "{ oops");
  let written = writeCloudParent(true);
  assert.equal(written.ok, false, "unparsable");
  assert.match(written.error, /settings\.json/, "the error names the file");
  assert.equal(fs.readFileSync(settings, "utf8"), "{ oops", "untouched");
  fs.writeFileSync(settings, "[1, 2]");
  written = writeCloudParent(true);
  assert.equal(written.ok, false, "array");
  assert.equal(fs.readFileSync(settings, "utf8"), "[1, 2]", "untouched");
  fs.writeFileSync(settings, "42");
  written = writeCloudParent(true);
  assert.equal(written.ok, false, "primitive");
  assert.equal(fs.readFileSync(settings, "utf8"), "42", "untouched");
  assert.equal(readCloudParent(), false, "still off");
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

test("gate: a parent that does not count holds no slot — cap 2 admits two children with an active parent; the third parks", async () => {
  const gate = createParallelismGate(() => 2, () => false);
  gate.setParentActive(true);
  assert.equal(gate.used(), 0, "the non-counting parent holds nothing while its turn is active");
  const a = (await gate.acquire()).release;
  const b = (await gate.acquire()).release;
  assert.equal(gate.used(), 2, "two children fill the cap");
  let thirdStarted = false;
  const third = gate.acquire().then((acq) => {
    thirdStarted = true;
    return acq.release;
  });
  await flush();
  assert.equal(thirdStarted, false, "the third parks at the cap");
  a();
  const c = await third;
  assert.equal(thirdStarted, true, "a freed child slot admits the parked dispatch");
  c();
  b();
});

test("gate: a non-counting parent never yields — an admitted dispatch resumes immediately", async () => {
  const gate = createParallelismGate(() => 1, () => false);
  gate.setParentActive(true);
  const first = await gate.acquire();
  let resumed = false;
  first.resume.then(() => {
    resumed = true;
  });
  let secondStarted = false;
  const second = gate.acquire().then((acq) => {
    secondStarted = true;
    return acq;
  });
  await flush();
  assert.equal(resumed, true, "an admitted acquire resumes immediately — no yield pause");
  assert.equal(
    secondStarted,
    false,
    "with the cap full the dispatch parks; it does not make the parent yield",
  );
  first.release();
  const secondAcq = await second;
  assert.equal(secondStarted, true, "the release admits the parked dispatch");
  let secondResumed = false;
  secondAcq.resume.then(() => {
    secondResumed = true;
  });
  await flush();
  assert.equal(secondResumed, true, "the admitted dispatch resumes immediately");
  secondAcq.release();
});

test("gate: flipping parentCounts mid-session moves the parent's slot in and out of used()", () => {
  let counts = true;
  const gate = createParallelismGate(() => 4, () => counts);
  gate.setParentActive(true);
  assert.equal(gate.used(), 1, "the active, counting parent holds a slot");
  counts = false;
  assert.equal(gate.used(), 0, "a non-counting parent holds none");
  counts = true;
  assert.equal(gate.used(), 1, "counting again restores the slot");
  gate.setParentActive(false);
  assert.equal(gate.used(), 0, "an idle parent holds none");
});

test("gate: a yield survives a flip to non-counting — the release still resolves resume, and a parked dispatch goes first", async () => {
  let counts = true;
  const gate = createParallelismGate(() => 2, () => counts);
  gate.setParentActive(true);
  const a = (await gate.acquire()).release;
  const yielding = await gate.acquire();
  let resumed = false;
  yielding.resume.then(() => {
    resumed = true;
  });
  await flush();
  assert.equal(resumed, false, "the yielding dispatch keeps the parent paused");
  // The parent stops counting while the yield is pending.
  counts = false;
  let parkedStarted = false;
  const parked = gate.acquire().then((acq) => {
    parkedStarted = true;
    return acq;
  });
  await flush();
  assert.equal(parkedStarted, false, "two children hold the cap; the dispatch parks");
  a();
  await flush();
  assert.equal(parkedStarted, true, "the freed slot goes to the parked dispatch first");
  assert.equal(resumed, false, "the parent stays paused while the slot is taken");
  const parkedAcq = await parked;
  parkedAcq.release();
  await flush();
  assert.equal(resumed, true, "with no waiters left, the release resumes the parent");
  yielding.release();
});

// Wired exactly as index.ts wires it (capacity from the session cap,
// parentCounts from the settings toggle). If the real wiring drifts, this
// test must drift with it.
test("composition: the index.ts wiring — with the toggle on an active parent holds no slot; off, it counts again", async () => {
  const dir = makeAgentDir();
  const settings = path.join(dir, "settings.json");
  fs.writeFileSync(settings, JSON.stringify({ subagentCloudParent: true }));
  const sessionCap = createSessionCap();
  const gate = createParallelismGate(
    () => effectiveParallelism(sessionCap),
    () => !readCloudParent(),
  );
  gate.setParentActive(true);
  assert.equal(gate.used(), 0, "the cloud parent holds no slot");
  const { release } = await gate.acquire();
  assert.equal(gate.used(), 1, "the child holds the cap");
  fs.writeFileSync(settings, JSON.stringify({}));
  assert.equal(gate.used(), 2, "toggle off: the parent counts again beside the child");
  release();
  assert.equal(gate.used(), 1, "the freed child leaves only the parent");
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

test("command: the description names the dispatch-mode and cloud-parent toggles", () => {
  const h = makeCommandHarness();
  assert.match(
    h.command.description,
    /dispatch mode/i,
    `the user-visible description names the toggle; got: ${h.command.description}`,
  );
  assert.match(
    h.command.description,
    /cloud-parent/i,
    `the user-visible description names the cloud toggle; got: ${h.command.description}`,
  );
});

test("command: with subagentCloudParent on, the notifies note the subagents-only cap; off, they say nothing", async () => {
  const dir = makeAgentDir();
  fs.writeFileSync(
    path.join(dir, "settings.json"),
    JSON.stringify({ subagentCloudParent: true }),
  );
  const h = makeCommandHarness();
  const ctx = makeCommandCtx({ hasUI: false, selectIndex: 0, inputValue: "3", ...h });
  await h.command.handler("", ctx);
  assert.ok(
    h.notes.some(
      (n) =>
        n.message.includes("cloud parent") &&
        n.message.includes("counts subagents only"),
    ),
    `the no-UI notify notes the exemption; got: ${JSON.stringify(h.notes)}`,
  );
  const h2 = makeCommandHarness();
  const ctx2 = makeCommandCtx({ hasUI: true, selectIndex: 1, inputValue: "3", ...h2 });
  await h2.command.handler("", ctx2);
  assert.ok(
    h2.notes.some((n) => n.message.includes("cloud parent")),
    `the cap-set notify notes the exemption; got: ${JSON.stringify(h2.notes)}`,
  );
  makeAgentDir();
  const h3 = makeCommandHarness();
  const ctx3 = makeCommandCtx({ hasUI: false, selectIndex: 0, inputValue: "3", ...h3 });
  await h3.command.handler("", ctx3);
  assert.ok(
    !h3.notes.some((n) => n.message.includes("cloud parent")),
    `the toggle off adds no clause; got: ${JSON.stringify(h3.notes)}`,
  );
});

test("command: item 4 toggles subagentCloudParent in settings.json and notifies the effect", async () => {
  const dir = makeAgentDir();
  const settings = path.join(dir, "settings.json");
  fs.writeFileSync(settings, JSON.stringify({ enabledModels: ["local-llm/*"] }));
  const h = makeCommandHarness();
  const ctx = makeCommandCtx({ hasUI: true, selectIndex: 3, inputValue: "x", ...h });
  await h.command.handler("", ctx);
  assert.equal(readCloudParent(), true, "the toggle is written on");
  assert.deepEqual(JSON.parse(fs.readFileSync(settings, "utf8")), {
    enabledModels: ["local-llm/*"],
    subagentCloudParent: true,
  }, "pi's keys survive the merge");
  assert.ok(
    h.notes.some(
      (n) => n.level !== "error" && n.message.includes("treated as cloud"),
    ),
    `the notify names the new state; got: ${JSON.stringify(h.notes)}`,
  );
  const h2 = makeCommandHarness();
  const ctx2 = makeCommandCtx({ hasUI: true, selectIndex: 3, inputValue: "x", ...h2 });
  await h2.command.handler("", ctx2);
  assert.equal(readCloudParent(), false, "the second toggle writes off");
  assert.ok(
    h2.notes.some((n) => n.message.includes("counted by the cap")),
    `the notify names the return to the default; got: ${JSON.stringify(h2.notes)}`,
  );
});

test("command: item 4 on an unparsable settings.json notifies an error and writes nothing", async () => {
  const dir = makeAgentDir();
  const settings = path.join(dir, "settings.json");
  fs.writeFileSync(settings, "{ oops");
  const h = makeCommandHarness();
  const ctx = makeCommandCtx({ hasUI: true, selectIndex: 3, inputValue: "x", ...h });
  await h.command.handler("", ctx);
  assert.ok(
    h.notes.some(
      (n) => n.level === "error" && n.message.includes("settings.json"),
    ),
    `the error names the file; got: ${JSON.stringify(h.notes)}`,
  );
  assert.equal(fs.readFileSync(settings, "utf8"), "{ oops", "the file is untouched");
  assert.equal(readCloudParent(), false, "still off");
});