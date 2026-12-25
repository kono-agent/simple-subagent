/**
 * Offline behavior tests for extensions/subagent-registry.ts.
 *
 * Loads the module through jiti with the same aliases as
 * index.test.mjs. The run function is injected as a fake so no
 * real pi is ever spawned: each launch records the AbortSignal it was handed
 * and a promise the test settles by hand. Assertions are on observable
 * behavior (status, release, wait results), not internals.
 *
 * Run from the simple-subagent directory:
 *   node --test extensions/subagent-registry.test.mjs
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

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

const { createRegistry } = await jiti.import("./subagent-registry.ts");
const { createParallelismGate } = await jiti.import("./subagent-parallelism.ts");

// Lets settle hooks and gate drains run on real microtasks.
const flush = () => new Promise((resolve) => setImmediate(resolve));

// A fake runSubagent: each call returns a promise the test settles by hand and
// records the AbortSignal it was handed.
function fakeRun() {
  const calls = [];
  const run = (prompt, cwd, childArgs, signal, onUpdate, ctx, onSessionId, id) => {
    let resolve;
    let reject;
    const promise = new Promise((res, rej) => {
      resolve = res;
      reject = rej;
    });
    calls.push({ prompt, cwd, childArgs, signal, id, promise, resolve, reject });
    return promise;
  };
  return { run, calls };
}

const okResult = (text) => ({
  content: [{ type: "text", text }],
  details: { prompt: "", output: text, exitCode: 0, durationMs: 1, turns: 1 },
});

test("launch returns a handle before the child settles; settle marks done and releases", async () => {
  const { run, calls } = fakeRun();
  const registry = createRegistry(run);
  let released = 0;
  const handle = registry.launch("p", "/cwd", [], () => released++, undefined, undefined);
  assert.equal(handle.status(), "running", "the child starts running");
  assert.equal(calls.length, 1, "the run function was called once");
  assert.equal(released, 0, "the gate slot is held until settle");
  calls[0].resolve(okResult("done"));
  await flush();
  assert.equal(handle.status(), "done", "a non-error result settles as done");
  assert.equal(released, 1, "settle released the slot");
});

test("wait(id) returns the child's result once it settles", async () => {
  const { run, calls } = fakeRun();
  const registry = createRegistry(run);
  const handle = registry.launch("p", "/cwd", [], () => {}, undefined, undefined);
  const result = okResult("the answer");
  calls[0].resolve(result);
  const waited = await registry.wait(handle.id);
  assert.equal(waited, result, "wait returns the child's full result");
});

test("the run function receives the dispatch id (launch and resume re-arm)", async () => {
  const { run, calls } = fakeRun();
  const registry = createRegistry(run);
  const handle = registry.launch("p", "/cwd", [], () => {}, undefined, undefined);
  assert.equal(calls[0].id, handle.id, "launch hands the child id to the run function");
  registry.setSessionId(handle.id, "sess-1");
  calls[0].resolve(okResult("done"));
  await flush();
  registry.resume(handle.id, "follow-up", () => {}, undefined, undefined);
  assert.equal(calls.length, 2, "the resume re-armed the run");
  assert.equal(calls[1].id, handle.id, "the re-armed run keeps the same id");
  assert.deepEqual(calls[1].childArgs, ["--session", "sess-1"], "the re-armed run resumes the session");
});

test("settle releases the gate slot and wakes a parked dispatch", async () => {
  const { run, calls } = fakeRun();
  const registry = createRegistry(run);
  const gate = createParallelismGate(() => 1);
  const { release } = await gate.acquire();
  let parkedStarted = false;
  const parked = gate.acquire().then((r) => {
    parkedStarted = true;
    r.release();
  });
  registry.launch("p", "/cwd", [], release, undefined, undefined);
  await flush();
  assert.equal(parkedStarted, false, "the second acquire parks at capacity 1");
  calls[0].resolve(okResult("done"));
  await parked;
  assert.equal(parkedStarted, true, "settle released the slot and woke the parked acquire");
});

test("wait with no id returns the first child to finish", async () => {
  const { run, calls } = fakeRun();
  const registry = createRegistry(run);
  const a = registry.launch("a", "/cwd", [], () => {}, undefined, undefined);
  const b = registry.launch("b", "/cwd", [], () => {}, undefined, undefined);
  const first = okResult("b wins");
  calls[1].resolve(first);
  const waited = await registry.wait(undefined);
  assert.equal(waited, first, "wait-any returns the first finisher");
  assert.notEqual(a.id, b.id, "ids are distinct");
});

test("wait with no id collects a child that finished before the wait arrived", async () => {
  const { run, calls } = fakeRun();
  const registry = createRegistry(run);
  registry.launch("a", "/cwd", [], () => {}, undefined, undefined);
  const result = okResult("finished early");
  calls[0].resolve(result);
  await flush();
  const waited = await registry.wait(undefined);
  assert.equal(waited, result, "an id-less wait picks up an already-finished child");
  const second = await registry.wait(undefined);
  assert.equal(second.isError, true, "the finished child is collected once");
});

test("wait with no id hands each finisher out once across races", async () => {
  const { run, calls } = fakeRun();
  const registry = createRegistry(run);
  registry.launch("a", "/cwd", [], () => {}, undefined, undefined);
  registry.launch("b", "/cwd", [], () => {}, undefined, undefined);
  const first = okResult("b wins");
  calls[1].resolve(first);
  const waited = await registry.wait(undefined);
  assert.equal(waited, first, "the race delivers the first finisher");
  const secondResult = okResult("a finishes");
  calls[0].resolve(secondResult);
  await flush();
  const second = await registry.wait(undefined);
  assert.equal(second, secondResult, "the next wait collects the other finisher, not a repeat");
});

test("kill(id) aborts a running child and leaves a settled child alone", async () => {
  const { run, calls } = fakeRun();
  const registry = createRegistry(run);
  const a = registry.launch("a", "/cwd", [], () => {}, undefined, undefined);
  const b = registry.launch("b", "/cwd", [], () => {}, undefined, undefined);
  calls[1].resolve(okResult("b done"));
  await flush();
  assert.equal(registry.kill(a.id), true, "a is killed");
  assert.equal(calls[0].signal.aborted, true, "a's signal was aborted");
  assert.equal(a.status(), "aborted", "a is marked aborted");
  assert.equal(registry.kill(b.id), false, "a settled child is not killed");
  assert.equal(registry.kill("nope"), false, "an unknown id is false");
});

test("killAll aborts every running child and marks them aborted", async () => {
  const { run, calls } = fakeRun();
  const registry = createRegistry(run);
  const a = registry.launch("a", "/cwd", [], () => {}, undefined, undefined);
  const b = registry.launch("b", "/cwd", [], () => {}, undefined, undefined);
  registry.killAll();
  assert.equal(a.status(), "aborted", "a is marked aborted");
  assert.equal(b.status(), "aborted", "b is marked aborted");
  assert.equal(calls[0].signal.aborted, true, "the child's signal was aborted");
  assert.equal(calls[1].signal.aborted, true, "the second child's signal was aborted");
});

test("wait with an unknown id returns an error naming the live ids", async () => {
  const { run } = fakeRun();
  const registry = createRegistry(run);
  const handle = registry.launch("p", "/cwd", [], () => {}, undefined, undefined);
  const r = await registry.wait("nope");
  assert.equal(r.isError, true, "an unknown id is an error");
  const text = r.content.map((p) => p.text).join("");
  assert.ok(text.includes(handle.id), `error names the live id: ${text}`);
});

test("wait after settle collects the stored result once", async () => {
  const { run, calls } = fakeRun();
  const registry = createRegistry(run);
  const handle = registry.launch("p", "/cwd", [], () => {}, undefined, undefined);
  const result = okResult("late answer");
  calls[0].resolve(result);
  await flush();
  const waited = await registry.wait(handle.id);
  assert.equal(waited, result, "a wait after settle collects the stored result");
  const second = await registry.wait(handle.id);
  assert.equal(second.isError, true, "the result is collected once");
});

test("wait with no id and no children returns an error", async () => {
  const registry = createRegistry(fakeRun().run);
  const r = await registry.wait(undefined);
  assert.equal(r.isError, true, "no running children is an error");
});

test("aborting the wait signal unblocks wait without killing the child", async () => {
  const { run, calls } = fakeRun();
  const registry = createRegistry(run);
  const handle = registry.launch("p", "/cwd", [], () => {}, undefined, undefined);
  const ctrl = new AbortController();
  const waited = registry.wait(handle.id, ctrl.signal);
  ctrl.abort();
  await assert.rejects(waited, /aborted/, "the wait unblocks on abort");
  assert.equal(calls[0].signal.aborted, false, "the child was not killed");
  assert.equal(handle.status(), "running", "the child is still running");
});
test("resume re-arms a settled entry under the same id with --session prepended", async () => {
  const { run, calls } = fakeRun();
  const registry = createRegistry(run);
  const handle = registry.launch("p", "/cwd", ["--tools", "read"], () => {}, undefined, undefined);
  registry.setSessionId(handle.id, "sess-1");
  calls[0].resolve(okResult("first"));
  await flush();
  const resumed = registry.resume(handle.id, "more", () => {}, undefined, undefined);
  assert.equal(resumed.id, handle.id, "the id is reused");
  assert.deepEqual(calls[1].childArgs, ["--session", "sess-1", "--tools", "read"], "--session is prepended to the original args");
  assert.equal(resumed.status(), "running", "the entry is running again");
  calls[1].resolve(okResult("second"));
  const waited = await registry.wait(handle.id);
  assert.equal(waited.content[0].text.includes("second"), true, "wait collects the resumed result");
});

test("resume of a running child errors", async () => {
  const { run } = fakeRun();
  const registry = createRegistry(run);
  const handle = registry.launch("p", "/cwd", [], () => {}, undefined, undefined, { onSessionId: undefined });
  // set a session id so the only blocker is the running state
  registry.setSessionId(handle.id, "sess-1");
  assert.throws(() => registry.resume(handle.id, "more", () => {}, undefined, undefined), /still running/);
});

test("resume of an unknown id errors naming the live ids", async () => {
  const { run } = fakeRun();
  const registry = createRegistry(run);
  const handle = registry.launch("p", "/cwd", [], () => {}, undefined, undefined);
  assert.throws(() => registry.resume("nope", "more", () => {}, undefined, undefined), new RegExp(handle.id));
});

test("resume of a child with no session id errors cleanly", async () => {
  const { run, calls } = fakeRun();
  const registry = createRegistry(run);
  const handle = registry.launch("p", "/cwd", [], () => {}, undefined, undefined);
  calls[0].resolve(okResult("first"));
  await flush();
  assert.throws(() => registry.resume(handle.id, "more", () => {}, undefined, undefined), /no session id/);
});

test("wait on a collected entry errors already collected", async () => {
  const { run, calls } = fakeRun();
  const registry = createRegistry(run);
  const handle = registry.launch("p", "/cwd", [], () => {}, undefined, undefined);
  calls[0].resolve(okResult("done"));
  await flush();
  await registry.wait(handle.id); // collects
  const second = await registry.wait(handle.id);
  assert.equal(second.isError, true);
  assert.match(second.content[0].text, /already collected/);
});

test("onEntry fires at launch and at settle with the run record", async () => {
  const { run, calls } = fakeRun();
  const records = [];
  const registry = createRegistry(run, { onEntry: (r) => records.push(r) });
  const handle = registry.launch("p", "/cwd", ["--tools", "read"], () => {}, undefined, undefined);
  assert.equal(records.length, 1, "launch fires one record");
  assert.equal(records[0].id, handle.id);
  assert.equal(records[0].status, "running");
  assert.deepEqual(records[0].childArgs, ["--tools", "read"]);
  calls[0].resolve(okResult("done"));
  await flush();
  assert.equal(records.length, 2, "settle fires an updated record");
  assert.equal(records[1].status, "done");
});

test("resume from a hydrated record uses the original cwd and childArgs with one --session", async () => {
  const { run, calls } = fakeRun();
  const registry = createRegistry(run);
  registry.hydrate([{ id: "sub-9", sessionId: "sess-9", cwd: "/elsewhere", childArgs: ["--tools", "read"], status: "done", startedAt: 1 }]);
  const handle = registry.resume("sub-9", "more", () => {}, undefined, undefined);
  assert.equal(calls[0].cwd, "/elsewhere", "the hydrated cwd is used");
  assert.deepEqual(calls[0].childArgs, ["--session", "sess-9", "--tools", "read"], "one --session over the original args");
  calls[0].resolve(okResult("second"));
  await flush();
  const again = registry.resume("sub-9", "more2", () => {}, undefined, undefined);
  assert.deepEqual(calls[1].childArgs, ["--session", "sess-9", "--tools", "read"], "no duplicate --session on a second resume");
  assert.equal(again.id, "sub-9", "the id is reused");
});

test("resume of a hydrated record with no session id errors cleanly", async () => {
  const registry = createRegistry(fakeRun().run);
  registry.hydrate([{ id: "sub-9", cwd: "/c", childArgs: [], status: "done", startedAt: 1 }]);
  assert.throws(() => registry.resume("sub-9", "more", () => {}, undefined, undefined), /no session id/);
});

test("unknown-id resume error names rehydrated ids too", async () => {
  const registry = createRegistry(fakeRun().run);
  registry.hydrate([{ id: "sub-9", sessionId: "s", cwd: "/c", childArgs: [], status: "done", startedAt: 1 }]);
  assert.throws(() => registry.resume("nope", "more", () => {}, undefined, undefined), /sub-9/);
});

test("a live resume's settle fires an updated onEntry record", async () => {
  const { run, calls } = fakeRun();
  const records = [];
  const registry = createRegistry(run, { onEntry: (r) => records.push(r) });
  const handle = registry.launch("p", "/cwd", [], () => {}, undefined, undefined);
  registry.setSessionId(handle.id, "sess-1");
  calls[0].resolve(okResult("first"));
  await flush();
  registry.resume(handle.id, "more", () => {}, undefined, undefined);
  calls[1].resolve(okResult("second"));
  await flush();
  const last = records[records.length - 1];
  assert.equal(last.status, "done", "the resumed run's settle record is done");
  assert.equal(last.id, handle.id);
});

test("hydrate replaces the persisted map (per-session decision)", async () => {
  const { run } = fakeRun();
  const registry = createRegistry(run);
  registry.hydrate([{ id: "a", sessionId: "s1", cwd: "/c", childArgs: [], status: "done", startedAt: 1 }]);
  registry.hydrate([{ id: "b", sessionId: "s2", cwd: "/c", childArgs: [], status: "done", startedAt: 2 }]);
  assert.throws(() => registry.resume("a", "x", () => {}, undefined, undefined), /No subagent/);
  assert.doesNotThrow(() => registry.resume("b", "x", () => {}, undefined, undefined));
});

test("launch wires the run's session id into the entry without opts", async () => {
  const calls = [];
  const run = (prompt, cwd, childArgs, signal, onUpdate, ctx, onSessionId) => {
    let resolve;
    const promise = new Promise((r) => (resolve = r));
    calls.push({ childArgs, promise, resolve });
    onSessionId?.("sess-wired");
    return promise;
  };
  const registry = createRegistry(run);
  const handle = registry.launch("p", "/cwd", [], () => {}, undefined, undefined);
  calls[0].resolve(okResult("done"));
  await flush();
  const resumed = registry.resume(handle.id, "more", () => {}, undefined, undefined);
  assert.deepEqual(calls[1].childArgs, ["--session", "sess-wired"], "the entry carries the session id the run reported");
});
