/**
 * Regression pin for the background-dispatch cancellation gap: the
 * parallelism gate's `resume` pause blocked the subagent tool call with no
 * abort wiring, so Esc could not cancel a background dispatch until the
 * child finished on its own. The fix races the resume against the run's
 * abort signal via abortRace in extensions/child-run.ts.
 *
 * Run from the simple-subagent directory:
 * node --test test/abort-race.test.mjs
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const EXT = path.join(HERE, "child-run.ts");

// Eval the extracted abortRace as a plain function (annotations stripped,
// body verbatim), the same surface style as subagent-abort-kill.test.mjs.
function makeAbortRace() {
  const src = readFileSync(EXT, "utf8");
  const m = src.match(
    /export async function abortRace\(signal: AbortSignal \| undefined, wait: Promise<unknown>\): Promise<boolean> \{[\s\S]*?\n\}/,
  );
  assert.ok(m !== null, "abortRace not found in child-run.ts; re-point this pin");
  // eslint-disable-next-line no-eval
  const abortRace = eval(
    `(${m[0]
      .replace(/^export async function /, "async function ")
      .replace("signal: AbortSignal | undefined", "signal")
      .replace("wait: Promise<unknown>", "wait")
      .replace("new Promise<boolean>(", "new Promise(")
      .replace("): Promise<boolean>", ")")})`
  );
  assert.equal(typeof abortRace, "function");
  return abortRace;
}

function sleep(ms) {
  return new Promise((res) => setTimeout(res, ms));
}

test("abortRace: a pre-aborted signal resolves true without waiting", async () => {
  const abortRace = makeAbortRace();
  const controller = new AbortController();
  controller.abort();
  const result = await abortRace(controller.signal, sleep(5000));
  assert.equal(result, true);
});

test("abortRace: an abort before the wait settles resolves true", async () => {
  const abortRace = makeAbortRace();
  const controller = new AbortController();
  const pending = sleep(5000);
  setTimeout(() => controller.abort(), 50);
  const result = await abortRace(controller.signal, pending);
  assert.equal(result, true);
});

test("abortRace: a wait that settles first resolves false", async () => {
  const abortRace = makeAbortRace();
  const controller = new AbortController();
  const result = await abortRace(controller.signal, sleep(50));
  assert.equal(result, false);
});

test("abortRace: no signal waits for the settle and resolves false", async () => {
  const abortRace = makeAbortRace();
  const result = await abortRace(undefined, sleep(50));
  assert.equal(result, false);
});

test("abortRace: a rejecting wait resolves false instead of throwing", async () => {
  const abortRace = makeAbortRace();
  const controller = new AbortController();
  const failing = sleep(50).then(() => {
    throw new Error("boom");
  });
  const result = await abortRace(controller.signal, failing);
  assert.equal(result, false);
});