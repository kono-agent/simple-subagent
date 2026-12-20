/**
 * Offline tests for dispatch-mode.ts (the session dispatch-mode holder).
 *
 * The module imports nothing, so jiti runs without aliases.
 *
 * Run from the simple-subagent directory: node --test dispatch-mode.test.mjs
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const requirePi = createRequire(
  "/opt/node/lib/node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/jiti-loader.js",
);
const { createJiti } = requirePi("jiti");
const jiti = createJiti(import.meta.url, {});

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