# Dispatch-Mode Toggle Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add a session-scoped toggle in `/parallel-subagents` that makes omitted-`background` subagent dispatches default to background instead of foreground.

**Architecture:** A tiny in-memory `DispatchMode` holder (mirrors the existing `SessionCap` pattern) is created in `index.ts` and passed to the tool and the command. The tool computes `params.background ?? dispatchMode.get() ?? false` so an explicit argument always wins. The command's third menu item flips the holder; nothing is persisted.

**Tech Stack:** TypeScript ESM loaded through pi's jiti harness in offline `node --test` suites; no new dependencies.

**Spec:** `docs/superpowers/specs/2026-12-20-dispatch-mode-design.md`

## Global Constraints

- Tests are offline: no real nested pi except the re-exec fake-child trick already used by `subagent-foreground.test.mjs` (`--mode` argv re-exec).
- Test harness: jiti loaded from `/opt/node/lib/node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/jiti-loader.js` with the same aliases as the existing suites; run suites from the repo root with `node --test`.
- Default behavior unchanged: omitted `background` with no session mode means foreground.
- Nothing is persisted: the toggle never writes `subagents.json`.
- Commit after every task, one commit per task.

## Review Focus

- Explicit `background: false` with the mode set to background must still block for the result (Task 2 test).
- Explicit `background: true` with no session mode must return the background ack (Task 2 test).
- Resume dispatches with omitted `background` must follow the session mode (Task 2 test).
- Toggling twice must return to foreground, and the toggle must open no input prompt (Task 3 test).
- The no-UI branch must report the dispatch mode alongside the parallelism cap (Task 3 test).
- The toggle must not write `subagents.json` (Task 3 test).

---

### Task 1: DispatchMode holder

**Files:**
- Create: `dispatch-mode.ts`
- Test: `dispatch-mode.test.mjs`

**Interfaces:**
- Consumes: nothing.
- Produces: `interface DispatchMode { get(): boolean | null; set(background: boolean | null): void }` and `createDispatchMode(): DispatchMode` starting null. Used by Tasks 2 and 3.

- [ ] **Step 1: Write the failing test**

```js
// dispatch-mode.test.mjs — jiti harness with no aliases (the module imports nothing).
const { createDispatchMode } = await jiti.import("./dispatch-mode.ts");

test("createDispatchMode starts null and round-trips set/get", () => {
  const mode = createDispatchMode();
  assert.equal(mode.get(), null, "starts null (foreground)");
  mode.set(true);
  assert.equal(mode.get(), true);
  mode.set(false);
  assert.equal(mode.get(), false);
  mode.set(null);
  assert.equal(mode.get(), null, "set(null) clears");
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test dispatch-mode.test.mjs`
Expected: FAIL — `./dispatch-mode.ts` does not exist.

- [ ] **Step 3: Implement `dispatch-mode.ts`**

A module comment plus the `DispatchMode` interface and `createDispatchMode()` exactly as in the Interfaces block, body mirroring `createSessionCap()` in `subagent-parallelism.ts` (closure over `let value: boolean | null = null`).

- [ ] **Step 4: Run test to verify it passes**

Run: `node --test dispatch-mode.test.mjs`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add dispatch-mode.ts dispatch-mode.test.mjs
git commit -m "feat: session dispatch-mode holder"
```

### Task 2: Tool honors the session mode

**Files:**
- Modify: `subagent-tool.ts`
- Modify: `index.ts`
- Test: `subagent-foreground.test.mjs`

**Interfaces:**
- Consumes: `createDispatchMode(): DispatchMode` from Task 1.
- Produces: `createSubagentTool(gate: ParallelismGate, registry: SubagentRegistry, dispatchMode: DispatchMode)` — third positional parameter.

- [ ] **Step 1: Write the failing tests**

Append to `subagent-foreground.test.mjs` (import `createDispatchMode` from `./dispatch-mode.ts` via jiti). Update the two existing tests to pass a fresh unset `createDispatchMode()` as the new third argument. Shared ctx object as in the existing tests. Four tests:

1. "omitted background follows the session mode": `mode.set(true)`; `tool.execute("c1", { prompt: "say hi" }, undefined, undefined, ctx)`; assert `content[0].text` matches `/running in the background/`, `details.running === true`, `typeof details.id === "string"`; then `const result = await registry.wait(details.id)` and assert its text matches `/child done/`.
2. "explicit background false overrides a background default": `mode.set(true)`; params `{ prompt: "say hi", background: false }`; assert text matches `/child done/` and `details.id` is a string (foreground result, not an ack).
3. "explicit background true with no session mode returns the ack": mode untouched (null); params `{ prompt: "say hi", background: true }`; assert ack text matches `/running in the background/`.
4. "resume with omitted background follows the session mode": `mode.set(true)`; the existing fake-reg resume test's registry; params `{ prompt: "go", resume: "sub-1" }`; assert text matches `/resumed in the background/`.

- [ ] **Step 2: Run tests to verify they fail**

Run: `node --test subagent-foreground.test.mjs`
Expected: the new tests FAIL on their assertions (the tool ignores the mode, so tests 1 and 4 get foreground results where an ack is expected).

- [ ] **Step 3: Implement in `subagent-tool.ts` and `index.ts`**

- `createSubagentTool(gate, registry, dispatchMode)`.
- In `execute`, after prompt resolution: `const background = params.background ?? dispatchMode.get() ?? false;` and replace both `if (params.background)` checks (new dispatch and resume) with `if (background)`.
- Update the `background` parameter description: true returns the ack; false blocks; omitted follows the session default (foreground unless `/parallel-subagents` toggled it).
- `index.ts`: `const dispatchMode = createDispatchMode();` and pass it as the third argument to `createSubagentTool`.

- [ ] **Step 4: Run tests to verify they pass**

Run: `node --test subagent-foreground.test.mjs`
Expected: PASS, including the two pre-existing tests.

- [ ] **Step 5: Commit**

```bash
git add subagent-tool.ts index.ts subagent-foreground.test.mjs
git commit -m "feat: subagent dispatches follow the session dispatch mode"
```

### Task 3: Command toggle

**Files:**
- Modify: `subagents-command.ts`
- Modify: `index.ts`
- Test: `subagent-parallelism.test.mjs`

**Interfaces:**
- Consumes: `DispatchMode` from Task 1.
- Produces: `createSubagentsCommand(gate: ParallelismGate, sessionCap: SessionCap, dispatchMode: DispatchMode)` — third positional parameter.

- [ ] **Step 1: Write the failing tests**

In `subagent-parallelism.test.mjs`, extend `makeCommandHarness()` to create `const dispatchMode = createDispatchMode();` (jiti import) and pass it to `createSubagentsCommand`. Two new tests:

1. "item 3 toggles the dispatch mode, writes no file, and opens no input": `makeAgentDir()`; `selectIndex: 2`; assert `h.dispatchMode.get() === true`, a non-error note containing `background`, `h.calls.input.length === 0`, and no `subagents.json`; then run the handler again with `selectIndex: 2` and assert `get() === false`.
2. "without a UI, notifies the dispatch mode": default mode; assert a note containing `foreground`.

- [ ] **Step 2: Run tests to verify they fail**

Run: `node --test subagent-parallelism.test.mjs`
Expected: the new tests FAIL (only two menu items exist; selectIndex 2 returns undefined).

- [ ] **Step 3: Implement in `subagents-command.ts` and `index.ts`**

- Compute `const currentMode = dispatchMode.get() ?? false;` before the `hasUI` branch.
- No-UI notify: `` `Subagents run ${effective} at a time; dispatches default to ${currentMode ? "background" : "foreground"}.` ``
- Add a third select option: `` `Default dispatch mode (current: ${currentMode ? "background" : "foreground"})` ``.
- On that choice: `const next = !currentMode; dispatchMode.set(next);` then notify `` `Subagent dispatches now default to ${next ? "background" : "foreground"}.` ``. No input prompt, no file write.
- `index.ts`: pass `dispatchMode` as the third argument to `createSubagentsCommand`.

- [ ] **Step 4: Run tests to verify they pass**

Run: `node --test subagent-parallelism.test.mjs`
Expected: PASS, including all pre-existing command tests.

- [ ] **Step 5: Commit**

```bash
git add subagents-command.ts index.ts subagent-parallelism.test.mjs
git commit -m "feat: /parallel-subagents toggles the session dispatch mode"
```

### Task 4: README and full suite

**Files:**
- Modify: `README.md`

**Interfaces:**
- Consumes: Tasks 1–3.

- [ ] **Step 1: Update README**

- `background` row of the tool table: omitted follows the session default (foreground unless `/parallel-subagents` toggled it).
- Command section: the third menu item toggles the session's default dispatch mode between foreground and background; session-scoped, not persisted.
- Tests section: add `dispatch-mode.test.mjs` to the `node --test` list.

- [ ] **Step 2: Run the full suite**

Run: `node --test index.test.mjs subagent-registry.test.mjs subagent-parallelism.test.mjs subagent-foreground.test.mjs child-run-footer.test.mjs abort-race.test.mjs dispatch-mode.test.mjs lib.test.ts`
Expected: all PASS.

- [ ] **Step 3: Commit**

```bash
git add README.md
git commit -m "docs: dispatch-mode toggle in README"
```