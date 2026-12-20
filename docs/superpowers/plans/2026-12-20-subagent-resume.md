# Subagent Resume Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A stopped background (or foreground) subagent can be resumed with a follow-up prompt via an optional `resume: <id>` argument on the `subagent` tool, relaunching the child with `--session <sessionId>` so it continues with full history; dispatch ids survive pi restarts via session custom entries.

**Architecture:** `child-run.ts` captures the child's session id from the first JSON record; `subagent-registry.ts` gains entry retention (collected entries keep metadata) and a `resume` that re-arms an entry under the same id; `subagent-tool.ts` adds the `resume` arg and routes foreground dispatches through the registry so every dispatch carries an id; `index.ts` persists id→session records with `pi.appendEntry` and rehydrates them from `getBranch()` on `session_start`.

**Tech Stack:** TypeScript (erasable syntax, jiti-aliased imports), node:test offline suites, pi ExtensionAPI (`pi.appendEntry`, `ctx.sessionManager.getBranch()`).

**Spec:** `docs/superpowers/specs/2026-12-20-subagent-resume-design.md`

## Global Constraints

- Tests are offline: no real nested pi except the existing re-exec fake-child trick in `subagent-foreground.test.mjs`. Run with `node --test` from the extension directory.
- No new dependencies. New TS files follow existing module style (jiti-aliased imports, erasable syntax).
- Custom entry type string is exactly `"simple-subagent"`.
- Resume reuses the original `childArgs` verbatim; `--session <sessionId>` is prepended.
- `resume` may not be combined with `model`, `thinking`, or `tools`.

## Review Focus

- Resuming a still-running child must error and point at wait/kill, never double-run it. (Task 2 test)
- Resuming after a pi restart must work from rehydrated records with the original cwd and childArgs. (Task 4 test)
- A collected result is never handed out twice; `wait` on a collected entry errors "already collected". (Task 2 test)
- `resume` combined with model/thinking/tools errors before any spawn. (Task 3 test)
- A child that never emitted a session header (spawn failure) leaves no session id; resuming it errors cleanly. (Task 2 test)

---

### Task 1: Capture the child's session id in child-run.ts

**Files:**
- Modify: `child-run.ts`
- Test: `subagent-foreground.test.mjs`

**Interfaces:**
- Consumes: nothing.
- Produces: `runSubagent(prompt, cwd, childArgs, signal, onUpdate, ctx, onSessionId?: (sessionId: string) => void)` — seventh positional param, called once when the first `{"type":"session"}` record is parsed. `SubagentDetails.sessionId?: string` — set on the final result when captured.

- [ ] **Step 1: Write the failing test**

In `subagent-foreground.test.mjs`, extend `runAsFakeChild()` to emit a session header before the message line:

```js
process.stdout.write(
  JSON.stringify({ type: "session", version: 3, id: "sess-abc", timestamp: "2026-12-20T00:00:00.000Z", cwd: "/tmp" }) + "\n",
);
```

Add to the existing test's assertions:

```js
assert.equal(result.details.sessionId, "sess-abc", "the child's session id is captured");
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test subagent-foreground.test.mjs`
Expected: FAIL — `details.sessionId` is undefined.

- [ ] **Step 3: Implement**

In `child-run.ts`: add the `onSessionId` param to `runSubagent`; in `processLine`, before the `message_end` branch, handle `event.type === "session"` with a string `event.id`: store it in a local `sessionId` and call `onSessionId?.(sessionId)` once. Include `...(sessionId ? { sessionId } : {})` in the final `details`. Add `sessionId?: string` to `SubagentDetails`.

- [ ] **Step 4: Run test to verify it passes**

Run: `node --test subagent-foreground.test.mjs`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add child-run.ts subagent-foreground.test.mjs
git commit -m "feat: capture the subagent session id from the JSON session header"
```

---

### Task 2: Registry retention and resume

**Files:**
- Modify: `subagent-registry.ts`
- Test: `subagent-registry.test.mjs`

**Interfaces:**
- Consumes: `runSubagent`'s seventh param `onSessionId` (Task 1).
- Produces:
  - `launch(prompt, cwd, childArgs, release, onUpdate, ctx, opts?: { onSessionId?: (sessionId: string) => void })` — passes `opts.onSessionId` through to run; entry stores `sessionId`, `cwd`, `childArgs`.
  - `resume(id: string, prompt: string, release: () => void, onUpdate, ctx): ChildHandle` — throws `Error` when the id is unknown (`No subagent '<id>'. Live ids: …`), still running (`Subagent '<id>' is still running; wait or kill it first.`), or has no session id (`Subagent '<id>' has no session id; it cannot be resumed.`); otherwise re-arms the entry under the same id (status `running`, settled/collected cleared, fresh AbortController, new run with `["--session", sessionId, ...childArgs]`). Falls back to the hydrated persisted map (Task 4 adds `hydrate`; here it is an empty map the method already consults).
  - `hydrate(records: Array<{ id: string; sessionId: string; cwd: string; childArgs: string[]; status: string; startedAt: number }>): void` — stores records in the persisted map for post-restart resume.
  - `wait(id)` on a collected entry returns an error result containing "already collected".
  - Entry gains `collected: boolean`; on collect the entry stays in `live` with its result promise dropped.

- [ ] **Step 1: Write the failing tests**

In `subagent-registry.test.mjs`, add:

```js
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
```

Note for the implementer: `setSessionId(id, sessionId)` is a small registry method (also the hook `launch`'s `onSessionId` wires to) so tests and the persisted-record path can set it; `launch` with an `onSessionId` opts calls it internally when the run reports one.

- [ ] **Step 2: Run tests to verify they fail**

Run: `node --test subagent-registry.test.mjs`
Expected: FAIL — `resume`/`setSessionId` not defined; collected-wait returns the result again.

- [ ] **Step 3: Implement**

In `subagent-registry.ts`: add `sessionId?`, `collected` to Entry; `setSessionId(id, sessionId)`; on collect set `collected = true` and drop the stored result reference; `wait(id)` on a collected entry returns `errorResult("Subagent '<id>' is already collected; resume it instead.")`; `resume` as specified (consult live map, then persisted map; re-arm by starting a fresh run through the same internal start path `launch` uses); `hydrate` fills the persisted map. Keep `killAll`/`wait`-any semantics unchanged except collected entries are skipped by wait-any.

- [ ] **Step 4: Run tests to verify they pass**

Run: `node --test subagent-registry.test.mjs`
Expected: PASS (all pre-existing registry tests still pass).

- [ ] **Step 5: Commit**

```bash
git add subagent-registry.ts subagent-registry.test.mjs
git commit -m "feat: registry keeps collected entries and resumes them by id"
```

---

### Task 3: `resume` argument on the subagent tool; foreground ids

**Files:**
- Modify: `subagent-tool.ts`, `index.test.mjs`, `README.md`
- Test: `index.test.mjs`

**Interfaces:**
- Consumes: `registry.resume` and `registry.launch(..., opts)` (Task 2).
- Produces: `subagent` schema gains `resume: Type.Optional(Type.String(...))` (7th property). Foreground dispatch registers through `registry.launch` and its result details carry `id`. Resume path: errors when combined with `model`/`thinking`/`tools`; acquires a gate slot; supports `background` like dispatch; maps `registry.resume` throws to `isError` results.

- [ ] **Step 1: Write the failing tests**

In `index.test.mjs`: update the schema pin to seven properties:

```js
assert.deepEqual([...props].sort(), ["background", "model", "prompt", "prompt_file", "resume", "thinking", "tools"]);
```

Add:

```js
test("subagent: resume combined with model or tools errors before spawning", async () => {
  makeAgentDir();
  const { tools } = await loadFresh();
  const subagent = tools.find((t) => t.name === "subagent");
  const r = await subagent.execute("c1", { prompt: "go", resume: "sub-1", model: "local-llm/qwen4-35b-a3b" }, undefined, undefined, makeCtx());
  assert.equal(r.isError, true);
  assert.match(textOf(r), /resume/);
});

test("subagent: resume of an unknown id errors naming the live ids", async () => {
  makeAgentDir();
  const { tools } = await loadFresh();
  const subagent = tools.find((t) => t.name === "subagent");
  const r = await subagent.execute("c1", { prompt: "go", resume: "nope" }, undefined, undefined, makeCtx());
  assert.equal(r.isError, true);
});
```

In `subagent-foreground.test.mjs`: replace `createSubagentTool(gate, {})` with a real registry (`createRegistry()` from `./subagent-registry.ts`) and assert `result.details.id` is a non-empty string.

- [ ] **Step 2: Run tests to verify they fail**

Run: `node --test index.test.mjs subagent-foreground.test.mjs`
Expected: schema pin FAIL (six props); resume tests FAIL (unknown property ignored → spawn-refused path or no error); foreground id FAIL.

- [ ] **Step 3: Implement**

In `subagent-tool.ts`: add the `resume` schema property; in `execute`, when `params.resume` is set: require prompt (existing check), reject combination with model/thinking/tools with an error result, `await gate.acquire()`, then `registry.resume(...)` inside try/catch mapping throws to `isError` results, honoring `background` exactly like dispatch (ack text says "resumed"). Route the foreground path through `registry.launch` (wiring the tool's abort signal to `registry.kill` on abort, same semantics as today) and include `id` in the returned details. Extract the prompt/prompt_file extraction into a shared helper used by both paths.

In `README.md`: document the `resume` argument in the `subagent` parameter table and a line on persistence.

- [ ] **Step 4: Run tests to verify they pass**

Run: `node --test index.test.mjs subagent-foreground.test.mjs`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add subagent-tool.ts index.test.mjs subagent-foreground.test.mjs README.md
git commit -m "feat: resume argument on the subagent tool; foreground dispatches carry an id"
```

---

### Task 4: Persistence across pi restarts

**Files:**
- Modify: `index.ts`
- Test: `index.test.mjs`

**Interfaces:**
- Consumes: `registry.hydrate` and the launch/settle events (Task 2).
- Produces: `index.ts` wires `pi.appendEntry("simple-subagent", record)` at launch and settle via a registry `onEntry` hook, and rehydrates on `session_start` from `ctx.sessionManager.getBranch()` entries with `customType === "simple-subagent"` (latest per id wins). Registry gains an optional `onEntry?: (record: { id: string; sessionId?: string; cwd: string; childArgs: string[]; status: string; startedAt: number }) => void` constructor option.

- [ ] **Step 1: Write the failing tests**

In `index.test.mjs`, extend `makeFakePi()` with `appendEntry: (customType, data) => entries.push({ customType, data })` (entries array returned from `makeFakePi`) and give `loadFresh` a fake session ctx. Add:

```js
test("subagent: dispatch appends a simple-subagent entry and session_start rehydrates it", async () => {
  makeAgentDir();
  const { fakePi, registered, entries } = await loadFresh();
  // dispatch once (offline no-spawn still fires the launch record), then
  // re-run the factory with a session_start event whose getBranch() yields
  // the recorded entry; resume by that id must reach the resume path, not
  // "No subagent".
});
```

(The implementer writes the exact body against the fakes above; the assertions are: an entry with `customType === "simple-subagent"` was appended at launch; after rehydration, `subagent.execute(..., { prompt: "go", resume: <id> })` does not error with "No subagent".)

- [ ] **Step 2: Run tests to verify they fail**

Run: `node --test index.test.mjs`
Expected: FAIL — no appendEntry call; rehydrated resume errors "No subagent".

- [ ] **Step 3: Implement**

In `index.ts`: create the registry with an `onEntry` that calls `pi.appendEntry("simple-subagent", record)`; register the launch record at dispatch and the settle record (with sessionId and final status) at settle; add a `session_start` handler that walks `ctx.sessionManager.getBranch()`, filters `type === "custom" && customType === "simple-subagent"`, reduces to latest-per-id, and calls `registry.hydrate`.

- [ ] **Step 4: Run tests to verify they pass**

Run: `node --test index.test.mjs subagent-registry.test.mjs subagent-foreground.test.mjs subagent-parallelism.test.mjs child-run-footer.test.mjs abort-race.test.mjs lib.test.ts`
Expected: all PASS.

- [ ] **Step 5: Commit**

```bash
git add index.ts index.test.mjs
git commit -m "feat: persist subagent resume records as session custom entries"
```