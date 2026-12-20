/**
 * Regression: a foreground subagent dispatch must return the child's result
 * once the child finishes. At the default cap of 1 the dispatch makes the
 * parent yield its gate slot, and the path used to await the gate's resume
 * promise before returning; only the path's own release() resolves that
 * promise, so the call never returned.
 *
 * The child is a re-exec of this file: getPiInvocation re-execs argv[1], so
 * the spawned child lands in runAsFakeChild(), emits one pi event line, and
 * exits 0. No LLM, no nested pi.
 *
 * Run from the simple-subagent directory:
 *   node --test extensions/subagent-foreground.test.mjs
 */

function runAsFakeChild() {
	process.stdout.write(
		JSON.stringify({
			type: "session",
			version: 3,
			id: "sess-abc",
			timestamp: "2026-12-20T00:00:00.000Z",
			cwd: "/tmp",
		}) + "\n",
	);
	process.stdout.write(
		JSON.stringify({
			type: "message_end",
			message: {
				role: "assistant",
				content: [{ type: "text", text: "child done" }],
				stopReason: "stop",
			},
		}) + "\n",
	);
	process.exit(0);
}

if (process.argv.includes("--mode")) runAsFakeChild();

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
		typebox: "/opt/node/lib/node_modules/@earendil-works/pi-coding-agent/node_modules/typebox/build/index.mjs",
	},
});

const { createSubagentTool } = await jiti.import("./subagent-tool.ts");
const { createParallelismGate } = await jiti.import("./subagent-parallelism.ts");
const { createRegistry } = await jiti.import("./subagent-registry.ts");

test("subagent: a foreground dispatch returns when the child finishes at cap 1", async () => {
	const gate = createParallelismGate(() => 1);
	gate.setParentActive(true);
	const tool = createSubagentTool(gate, createRegistry());
	const ctx = {
		cwd: "/tmp",
		hasUI: false,
		mode: "json",
		isIdle: () => true,
		isProjectTrusted: () => true,
		ui: { notify: () => {}, setStatus: () => {} },
	};

	const result = await Promise.race([
		tool.execute("call-1", { prompt: "say hi" }, undefined, undefined, ctx),
		new Promise((_, reject) =>
			setTimeout(() => reject(new Error("hang: execute() never returned")), 15_000).unref(),
		),
	]);

	assert.equal(result.isError, undefined, "a clean child is not an error");
	assert.match(result.content[0].text, /child done/, "the child's output is returned");
	assert.equal(result.details.exitCode, 0, "the child exited 0");
	assert.equal(result.details.sessionId, "sess-abc", "the child's session id is captured");
	assert.ok(typeof result.details.id === "string" && result.details.id.length > 0, "the foreground result carries an id");
	assert.equal(gate.used(), 1, "after release the parent holds its slot again");
});
test("subagent: a foreground resume wires abort to kill", async () => {
	const gate = createParallelismGate(() => 1);
	gate.setParentActive(true);
	const killed = [];
	const fakeReg = {
		has: () => true,
		resumableIds: () => [],
		resume: () => ({
			id: "sub-1",
			result: new Promise((r) => setTimeout(() => r({ content: [{ type: "text", text: "x" }], details: {} }), 50)),
		}),
		kill: (id) => killed.push(id),
		list: () => [],
	};
	const tool = createSubagentTool(gate, fakeReg);
	const ctrl = new AbortController();
	const p = tool.execute("c1", { prompt: "go", resume: "sub-1" }, ctrl.signal, undefined, {
		cwd: "/tmp",
		hasUI: false,
		mode: "json",
		isIdle: () => true,
		isProjectTrusted: () => true,
		ui: { notify: () => {}, setStatus: () => {} },
	});
	ctrl.abort();
	await p;
	assert.deepEqual(killed, ["sub-1"], "abort kills the resumed child");
});
