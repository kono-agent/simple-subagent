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
	if (process.env.FAKE_SUBAGENT_CHILD_FAIL) {
		process.stderr.write("child blew up\n");
		process.exit(1);
	}
	if (process.env.FAKE_SUBAGENT_CHILD_HANG) {
		// A ref'd timer keeps the child alive so the test can abort mid-run.
		setInterval(() => {}, 60_000);
		return;
	}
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
const { createDispatchMode } = await jiti.import("./dispatch-mode.ts");

test("subagent: a foreground dispatch returns when the child finishes at cap 1", async () => {
	const gate = createParallelismGate(() => 1);
	gate.setParentActive(true);
	const tool = createSubagentTool(gate, createRegistry(), createDispatchMode());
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
	assert.ok(result.content[0].text.includes(result.details.id), "the foreground result text names the child id");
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
	const tool = createSubagentTool(gate, fakeReg, createDispatchMode());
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

const makeCtx = () => ({
	cwd: "/tmp",
	hasUI: false,
	mode: "json",
	isIdle: () => true,
	isProjectTrusted: () => true,
	ui: { notify: () => {}, setStatus: () => {} },
});

test("subagent: omitted background follows the session dispatch mode", async () => {
	const gate = createParallelismGate(() => 1);
	gate.setParentActive(true);
	const registry = createRegistry();
	const mode = createDispatchMode();
	mode.set(true);
	const tool = createSubagentTool(gate, registry, mode);

	const ack = await tool.execute("call-1", { prompt: "say hi" }, undefined, undefined, makeCtx());
	assert.match(ack.content[0].text, /running in the background/, "the ack names the background run");
	assert.equal(ack.details.running, true, "the ack marks the child running");
	assert.ok(typeof ack.details.id === "string" && ack.details.id.length > 0, "the ack carries an id");

	const result = await registry.wait(ack.details.id);
	assert.match(result.content[0].text, /child done/, "the child's output is collectible");
});

test("subagent: explicit background false overrides a background default", async () => {
	const gate = createParallelismGate(() => 1);
	gate.setParentActive(true);
	const mode = createDispatchMode();
	mode.set(true);
	const tool = createSubagentTool(gate, createRegistry(), mode);

	const result = await tool.execute(
		"call-2",
		{ prompt: "say hi", background: false },
		undefined,
		undefined,
		makeCtx(),
	);
	assert.match(result.content[0].text, /child done/, "the explicit false blocks for the result");
	assert.ok(typeof result.details.id === "string" && result.details.id.length > 0, "the foreground result carries an id");
});

test("subagent: explicit background true with no session mode returns the ack", async () => {
	const gate = createParallelismGate(() => 1);
	gate.setParentActive(true);
	const registry = createRegistry();
	const tool = createSubagentTool(gate, registry, createDispatchMode());

	const ack = await tool.execute("call-3", { prompt: "say hi", background: true }, undefined, undefined, makeCtx());
	assert.match(ack.content[0].text, /running in the background/, "the explicit true returns the ack");
	assert.equal(ack.details.running, true);
	registry.kill(ack.details.id);
});

test("subagent: resume with omitted background follows the session mode", async () => {
	// Cap 2 so the dispatch is admitted without yielding: the fake registry
	// never releases the gate, and the mode fallback is what's under test.
	const gate = createParallelismGate(() => 2);
	gate.setParentActive(true);
	const mode = createDispatchMode();
	mode.set(true);
	const fakeReg = {
		has: () => true,
		resumableIds: () => [],
		resume: () => ({
			id: "sub-1",
			result: new Promise((r) => setTimeout(() => r({ content: [{ type: "text", text: "x" }], details: {} }), 50)),
		}),
		kill: () => {},
		list: () => [],
	};
	const tool = createSubagentTool(gate, fakeReg, mode);

	const ack = await tool.execute("c2", { prompt: "go", resume: "sub-1" }, undefined, undefined, makeCtx());
	assert.match(ack.content[0].text, /resumed in the background/, "the resume follows the background default");
});

test("subagent: resume with explicit background false overrides a background default", async () => {
	const gate = createParallelismGate(() => 2);
	gate.setParentActive(true);
	const mode = createDispatchMode();
	mode.set(true);
	const fakeReg = {
		has: () => true,
		resumableIds: () => [],
		resume: () => ({
			id: "sub-1",
			result: new Promise((r) => setTimeout(() => r({ content: [{ type: "text", text: "x" }], details: {} }), 50)),
		}),
		kill: () => {},
		list: () => [],
	};
	const tool = createSubagentTool(gate, fakeReg, mode);

	const result = await tool.execute("c3", { prompt: "go", resume: "sub-1", background: false }, undefined, undefined, makeCtx());
	assert.equal(result.content[0].text, "x", "the explicit false blocks for the resumed result");
});

test("subagent: a failed foreground dispatch names the child id", async () => {
	process.env.FAKE_SUBAGENT_CHILD_FAIL = "1";
	try {
		const gate = createParallelismGate(() => 1);
		gate.setParentActive(true);
		const tool = createSubagentTool(gate, createRegistry(), createDispatchMode());
		const result = await tool.execute("call-f", { prompt: "say hi" }, undefined, undefined, makeCtx());
		assert.equal(result.isError, true, "a failing child is an error result");
		assert.match(result.content[0].text, /failed/);
		assert.ok(result.content[0].text.includes(result.details.id), "the failure text names the child id");
	} finally {
		delete process.env.FAKE_SUBAGENT_CHILD_FAIL;
	}
});

test("subagent: an aborted foreground run names the child id", async () => {
	process.env.FAKE_SUBAGENT_CHILD_HANG = "1";
	try {
		const gate = createParallelismGate(() => 1);
		gate.setParentActive(true);
		const tool = createSubagentTool(gate, createRegistry(), createDispatchMode());
		const ctrl = new AbortController();
		const p = tool.execute("call-a", { prompt: "say hi" }, ctrl.signal, undefined, makeCtx());
		setTimeout(() => ctrl.abort(), 200);
		await assert.rejects(p, (err) => {
			assert.match(err.message, /Subagent sub-1-\d+ aborted/, "the abort throw names the child id");
			return true;
		});
	} finally {
		delete process.env.FAKE_SUBAGENT_CHILD_HANG;
	}
});
