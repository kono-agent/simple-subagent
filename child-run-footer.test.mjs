/**
 * Offline behavior tests for the child-run footer summary.
 *
 * Parallel subagents publish one summary line: how many are running and the
 * elapsed time of the longest-running one. Loads the module through jiti with
 * the same aliases as index.test.mjs. No real child is spawned.
 *
 * Run from the simple-subagent directory:
 *   node --test extensions/child-run-footer.test.mjs
 */

import { test, mock } from "node:test";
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

const { addFooterLine, removeFooterLine, footerStatusText, publishFooterStatus } =
  await jiti.import("./child-run.ts");

const NOW = 1_000_000;
mock.timers.enable({ apis: ["Date"], now: NOW });

test("footer: one summary line with the count and the longest runtime", () => {
  const a = addFooterLine(NOW - 5_000);
  const b = addFooterLine(NOW - 2_000);
  assert.equal(footerStatusText(), "2 subagents running, longest 5s");

  const c = addFooterLine(NOW - 9_000);
  assert.equal(footerStatusText(), "3 subagents running, longest 9s");

  removeFooterLine(c);
  assert.equal(footerStatusText(), "2 subagents running, longest 5s");

  removeFooterLine(a);
  removeFooterLine(b);
  assert.equal(footerStatusText(), undefined);
});

test("footer: a single child is singular", () => {
  const only = addFooterLine(NOW - 1_500);
  assert.equal(footerStatusText(), "1 subagent running, longest 2s");
  removeFooterLine(only);
  assert.equal(footerStatusText(), undefined);
});

test("footer: publish goes to ui.setStatus under the shared key, cleared when empty", () => {
  const calls = [];
  const ctx = { hasUI: true, ui: { setStatus: (key, text) => calls.push([key, text]) } };

  const a = addFooterLine(NOW - 4_000);
  const b = addFooterLine(NOW - 1_000);
  publishFooterStatus(ctx);
  assert.deepEqual(calls.at(-1), ["subagent", "2 subagents running, longest 4s"]);

  removeFooterLine(a);
  removeFooterLine(b);
  publishFooterStatus(ctx);
  assert.deepEqual(calls.at(-1), ["subagent", undefined], "an empty registry clears the status");

  publishFooterStatus(undefined);
  assert.equal(calls.length, 2, "no UI context must not touch setStatus");
});