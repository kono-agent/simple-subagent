/**
 * Offline tests for the session dispatch-model pin: the holder, the tool's
 * pin resolution (fail-closed validation, the thinking target, the override
 * note), and the /parallel-subagents dispatch-model item.
 *
 * The pin-reaching-the-child and note tests use the foreground regression's
 * fake-child pattern: getPiInvocation re-execs this file with --mode, and
 * the fake child echoes its argv so the test can assert the --model flag.
 *
 * Run from the simple-subagent directory: node --test dispatch-model.test.mjs
 */

function runAsFakeChild() {
	process.stdout.write(
		JSON.stringify({
			type: "session",
			version: 3,
			id: "sess-pin",
			timestamp: "2026-12-24T00:00:00.000Z",
			cwd: "/tmp",
		}) + "\n",
	);
	process.stdout.write(
		JSON.stringify({
			type: "message_end",
			message: {
				role: "assistant",
				content: [{ type: "text", text: "ARGV:" + JSON.stringify(process.argv) }],
				stopReason: "stop",
			},
		}) + "\n",
	);
	process.exit(0);
}

if (process.argv.includes("--mode")) runAsFakeChild();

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
		typebox: "/opt/node/lib/node_modules/@earendil-works/pi-coding-agent/node_modules/typebox/build/index.mjs",
	},
});

const { createDispatchModel } = await jiti.import("./dispatch-model.ts");
const { createSubagentTool } = await jiti.import("./subagent-tool.ts");
const {
	createParallelismGate,
	createSessionCap,
	effectiveParallelism,
} = await jiti.import("./subagent-parallelism.ts");
const { createRegistry } = await jiti.import("./subagent-registry.ts");
const { createDispatchMode } = await jiti.import("./dispatch-mode.ts");
const { createSubagentsCommand } = await jiti.import("./subagents-command.ts");

// --- fixtures ----------------------------------------------------------------

const createdDirs = [];
after(() => {
	for (const dir of createdDirs) fs.rmSync(dir, { recursive: true, force: true });
});

// The fixture catalog, same shape as index.test.mjs's: provider local-llm
// with two reasoning models (xhigh/high), one model hiding high, and one
// without a reasoning flag (declares only off).
const FIXTURE_MODELS_JSON = {
	providers: {
		"local-llm": {
			baseUrl: "http://127.0.0.1:8080/v1",
			api: "openai-completions",
			apiKey: "local",
			models: [
				{
					id: "qwen4-35b-a3b",
					reasoning: true,
					thinkingLevelMap: { xhigh: "xhigh", high: "high" },
					maxTokens: 250000,
					contextWindow: 800000,
					input: ["text"],
				},
				{
					id: "qwen3.8-27b",
					reasoning: true,
					thinkingLevelMap: { xhigh: "xhigh", high: "high" },
					maxTokens: 200000,
					contextWindow: 240000,
					input: ["text"],
				},
				{
					id: "hidden-high",
					reasoning: true,
					thinkingLevelMap: { xhigh: "xhigh", high: null },
					maxTokens: 250000,
					contextWindow: 800000,
					input: ["text"],
				},
				{
					id: "plain-noreason",
					maxTokens: 200000,
					contextWindow: 240000,
					input: ["text"],
				},
			],
		},
	},
};

// A fixture agent dir pointed at by the glue's test seam. Without
// enabledModels the enablement gate stays inactive, so a scope-less fake
// ctx validates against the catalog alone.
function makeAgentDir({ enabledModels } = {}) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "simple-subagent-dmpin-"));
	createdDirs.push(dir);
	const settings = enabledModels ? { enabledModels } : {};
	fs.writeFileSync(path.join(dir, "settings.json"), JSON.stringify(settings, null, 2));
	fs.writeFileSync(path.join(dir, "models.json"), JSON.stringify(FIXTURE_MODELS_JSON, null, 2));
	process.env.SIMPLE_SUBAGENT_AGENT_DIR = dir;
	return dir;
}

const makeCtx = (overrides = {}) => ({
	cwd: "/tmp",
	hasUI: false,
	mode: "json",
	isIdle: () => true,
	isProjectTrusted: () => true,
	ui: { notify: () => {}, setStatus: () => {} },
	...overrides,
});

const textOf = (result) => result.content.map((part) => part.text ?? "").join("");

// The fake child echoes its argv as "ARGV:<json>"; pull it out of the result.
function childArgvOf(result) {
	const text = textOf(result);
	const marker = "ARGV:";
	const at = text.indexOf(marker);
	assert.ok(at !== -1, `the fake child's argv echo is in the result: ${text}`);
	return JSON.parse(text.slice(at + marker.length));
}

function noSpawn() {
	process.env.SIMPLE_SUBAGENT_OFFLINE_NO_SPAWN = "1";
}
function allowSpawn() {
	delete process.env.SIMPLE_SUBAGENT_OFFLINE_NO_SPAWN;
}

// --- 1. the holder ------------------------------------------------------------

test("createDispatchModel starts null and round-trips set/get", () => {
	const model = createDispatchModel();
	assert.equal(model.get(), null, "starts null (no pin)");
	model.set("local-llm/qwen4-35b-a3b");
	assert.equal(model.get(), "local-llm/qwen4-35b-a3b");
	model.set(null);
	assert.equal(model.get(), null, "set(null) clears");
});

// --- 2. tool: pin resolution, no-spawn (validation paths only) -----------------

test("subagent: an invalid pin fails closed naming the allowed set", async () => {
	makeAgentDir();
	noSpawn();
	const pin = createDispatchModel();
	pin.set("local-llm/nope");
	const tool = createSubagentTool(createParallelismGate(() => 1), createRegistry(), createDispatchMode(), pin);
	const result = await tool.execute("c1", { prompt: "do the thing" }, undefined, undefined, makeCtx());
	assert.equal(result.isError, true, "an invalid pin is an error result");
	const text = textOf(result);
	assert.match(text, /not available/i, `the error says the model is unavailable: ${text}`);
	assert.ok(text.includes("local-llm/qwen4-35b-a3b"), `the error names the allowed set: ${text}`);
});

test("subagent: a broken config fails closed with the pin set", async () => {
	const dir = makeAgentDir();
	fs.writeFileSync(path.join(dir, "models.json"), "{ providers: oops");
	const pin = createDispatchModel();
	pin.set("local-llm/qwen4-35b-a3b");
	const tool = createSubagentTool(createParallelismGate(() => 1), createRegistry(), createDispatchMode(), pin);
	const result = await tool.execute("c2", { prompt: "do the thing" }, undefined, undefined, makeCtx());
	assert.equal(result.isError, true, "a broken config fails the dispatch");
	const text = textOf(result);
	assert.ok(text.includes("models.json"), `the error names the file: ${text}`);
});

test("subagent: bare thinking validates against the pin, not the session model", async () => {
	makeAgentDir();
	noSpawn();
	// plain-noreason declares only off; the fake ctx carries no session model,
	// so a session-model target would error "no current model" instead.
	const pin = createDispatchModel();
	pin.set("local-llm/plain-noreason");
	const tool = createSubagentTool(createParallelismGate(() => 1), createRegistry(), createDispatchMode(), pin);
	const result = await tool.execute(
		"c3",
		{ prompt: "do the thing", thinking: "high" },
		undefined,
		undefined,
		makeCtx(),
	);
	assert.equal(result.isError, true, "the level the pin's model does not declare is an error");
	const text = textOf(result);
	assert.match(text, /does not declare thinking level 'high'/i, `the error names the pin's levels: ${text}`);
	assert.ok(!text.includes("no current model"), `the target is the pin, not the session model: ${text}`);
});

test("subagent: a valid pin with no argument passes validation to the spawn guard", async () => {
	makeAgentDir();
	noSpawn();
	const pin = createDispatchModel();
	pin.set("local-llm/qwen4-35b-a3b");
	const tool = createSubagentTool(createParallelismGate(() => 1), createRegistry(), createDispatchMode(), pin);
	const result = await tool.execute("c4", { prompt: "do the thing" }, undefined, undefined, makeCtx());
	assert.equal(result.isError, true, "the offline harness refuses the spawn");
	assert.match(textOf(result), /spawn refused/i, `validation passed: ${textOf(result)}`);
});

test("subagent: a pin does not touch the resume path", async () => {
	makeAgentDir();
	noSpawn();
	const pin = createDispatchModel();
	// An invalid pin proves the resume path never validates it.
	pin.set("local-llm/nope");
	const fakeReg = {
		has: () => true,
		resumableIds: () => ["sub-1"],
		resume: () => ({ id: "sub-1", result: new Promise((r) => setTimeout(() => r({ content: [{ type: "text", text: "x" }], details: {} }), 10)) }),
		kill: () => {},
		list: () => [],
	};
	const tool = createSubagentTool(createParallelismGate(() => 1), fakeReg, createDispatchMode(), pin);
	const result = await tool.execute("c5", { prompt: "follow up", resume: "sub-1" }, undefined, undefined, makeCtx());
	const text = textOf(result);
	assert.match(text, /spawn refused/i, `the resume path reaches its own guard: ${text}`);
	assert.ok(!text.includes("not available"), `the pin was never validated on resume: ${text}`);
});

// --- 3. tool: pin reaching the child and the override note (fake child) ---------

function fakeChildHarness(pinModel) {
	const pin = createDispatchModel();
	if (pinModel !== undefined) pin.set(pinModel);
	const gate = createParallelismGate(() => 1);
	gate.setParentActive(true);
	const registry = createRegistry();
	const tool = createSubagentTool(gate, registry, createDispatchMode(), pin);
	return { pin, gate, registry, tool };
}

test("subagent: the pin reaches the child's --model and an omitted argument needs no note", async () => {
	makeAgentDir();
	allowSpawn();
	const h = fakeChildHarness("local-llm/qwen4-35b-a3b");
	const result = await h.tool.execute("c6", { prompt: "say hi" }, undefined, undefined, makeCtx());
	assert.ok(!textOf(result).includes("was not used"), `no note without an argument: ${textOf(result)}`);
	const argv = childArgvOf(result);
	const modelAt = argv.indexOf("--model");
	assert.equal(argv[modelAt + 1], "local-llm/qwen4-35b-a3b", "the pin is the child's --model");
	assert.ok(!argv.includes("--thinking"), "no --thinking without a thinking argument");
});

test("subagent: a conflicting model argument is overridden with a note and the pin reaches the child", async () => {
	makeAgentDir();
	allowSpawn();
	const h = fakeChildHarness("local-llm/qwen4-35b-a3b");
	const result = await h.tool.execute(
		"c7",
		{ prompt: "say hi", model: "local-llm/qwen3.8-27b" },
		undefined,
		undefined,
		makeCtx(),
	);
	const text = textOf(result);
	assert.match(text, /was not used/, `the dispatcher is noted: ${text}`);
	assert.ok(text.includes("local-llm/qwen4-35b-a3b"), `the note names the pin: ${text}`);
	assert.ok(text.includes("local-llm/qwen3.8-27b"), `the note names the request: ${text}`);
	const argv = childArgvOf(result);
	const modelAt = argv.indexOf("--model");
	assert.equal(argv[modelAt + 1], "local-llm/qwen4-35b-a3b", "the pin wins the child's --model");
	assert.ok(!argv.includes("local-llm/qwen3.8-27b"), `the argument never reaches the child: ${JSON.stringify(argv)}`);
});

test("subagent: an argument resolving to exactly the pin gets no note", async () => {
	makeAgentDir();
	allowSpawn();
	const h = fakeChildHarness("local-llm/qwen4-35b-a3b");
	// A bare id resolves to the one model ending in /qwen4-35b-a3b — the same
	// model as the pin, so nothing was overridden.
	const result = await h.tool.execute(
		"c8",
		{ prompt: "say hi", model: "qwen4-35b-a3b" },
		undefined,
		undefined,
		makeCtx(),
	);
	assert.ok(!textOf(result).includes("was not used"), `no note when the argument is the pin: ${textOf(result)}`);
	const argv = childArgvOf(result);
	assert.equal(argv[argv.indexOf("--model") + 1], "local-llm/qwen4-35b-a3b", "the pin is the child's --model");
});

test("subagent: a :level argument that is not the pin gets the note; the child runs the pin", async () => {
	makeAgentDir();
	allowSpawn();
	const h = fakeChildHarness("local-llm/qwen4-35b-a3b");
	const result = await h.tool.execute(
		"c9",
		{ prompt: "say hi", model: "local-llm/qwen4-35b-a3b:xhigh" },
		undefined,
		undefined,
		makeCtx(),
	);
	const text = textOf(result);
	assert.match(text, /was not used/, `a differing level is an override: ${text}`);
	const argv = childArgvOf(result);
	assert.equal(argv[argv.indexOf("--model") + 1], "local-llm/qwen4-35b-a3b", "the pin (without a level) is the child's --model");
});

test("subagent: the background ack carries the override note", async () => {
	makeAgentDir();
	allowSpawn();
	const h = fakeChildHarness("local-llm/qwen4-35b-a3b");
	const ack = await h.tool.execute(
		"c10",
		{ prompt: "say hi", model: "local-llm/qwen3.8-27b", background: true },
		undefined,
		undefined,
		makeCtx(),
	);
	const text = textOf(ack);
	assert.match(text, /was not used/, `the ack notes the override: ${text}`);
	assert.match(text, /running in the background/, `the ack is still an ack: ${text}`);
	const result = await h.registry.wait(ack.details.id);
	assert.ok(!result.isError, `the child completed: ${textOf(result)}`);
});

test("subagent: a valid thinking argument flows to the child alongside the pin", async () => {
	makeAgentDir();
	allowSpawn();
	const h = fakeChildHarness("local-llm/qwen4-35b-a3b");
	const result = await h.tool.execute(
		"c11",
		{ prompt: "say hi", thinking: "high" },
		undefined,
		undefined,
		makeCtx(),
	);
	assert.ok(!textOf(result).includes("was not used"), `no note without a model argument: ${textOf(result)}`);
	const argv = childArgvOf(result);
	assert.equal(argv[argv.indexOf("--model") + 1], "local-llm/qwen4-35b-a3b", "the pin is the child's --model");
	assert.equal(argv[argv.indexOf("--thinking") + 1], "high", "the thinking argument reaches the child");
});

test("subagent: an unresolvable model argument still gets the note; the dispatch proceeds on the pin", async () => {
	makeAgentDir();
	allowSpawn();
	const h = fakeChildHarness("local-llm/qwen4-35b-a3b");
	const result = await h.tool.execute(
		"c12",
		{ prompt: "say hi", model: "local-llm/gone" },
		undefined,
		undefined,
		makeCtx(),
	);
	const text = textOf(result);
	assert.ok(!result.isError, `the dispatch proceeds on the pin: ${text}`);
	assert.match(text, /was not used/, `an unresolvable argument still gets the note: ${text}`);
	const argv = childArgvOf(result);
	assert.equal(argv[argv.indexOf("--model") + 1], "local-llm/qwen4-35b-a3b", "the pin is the child's --model");
	assert.ok(!argv.includes("local-llm/gone"), `the dead argument never reaches the child: ${JSON.stringify(argv)}`);
});

test("subagent: the one-place level check does not apply while the pin is set", async () => {
	makeAgentDir();
	allowSpawn();
	const h = fakeChildHarness("local-llm/qwen4-35b-a3b");
	// The argument carries a :level and the dispatch carries thinking: with
	// the pin set the argument is inert, so there is no ambiguity to reject.
	const result = await h.tool.execute(
		"c13",
		{ prompt: "say hi", model: "local-llm/qwen4-35b-a3b:xhigh", thinking: "high" },
		undefined,
		undefined,
		makeCtx(),
	);
	const text = textOf(result);
	assert.ok(!result.isError, `no one-place rejection while pinned: ${text}`);
	assert.match(text, /was not used/, `the differing argument still gets the note: ${text}`);
	const argv = childArgvOf(result);
	assert.equal(argv[argv.indexOf("--model") + 1], "local-llm/qwen4-35b-a3b", "the pin (without a level) is the child's --model");
	assert.equal(argv[argv.indexOf("--thinking") + 1], "high", "thinking validates against and flows to the pin");
});

test("subagent: a pin outside the session's resolved scope fails closed", async () => {
	makeAgentDir({ enabledModels: ["local-llm/*"] });
	noSpawn();
	const pin = createDispatchModel();
	pin.set("local-llm/qwen4-35b-a3b");
	const tool = createSubagentTool(createParallelismGate(() => 1), createRegistry(), createDispatchMode(), pin);
	// pi resolved the scope to a single model that is not the pin.
	const ctx = makeCtx({ scopedModels: [{ model: { provider: "local-llm", id: "qwen3.8-27b" } }] });
	const result = await tool.execute("c14", { prompt: "do the thing" }, undefined, undefined, ctx);
	assert.equal(result.isError, true, "an out-of-scope pin fails closed");
	const text = textOf(result);
	assert.match(text, /not enabled/i, `the error names the gate: ${text}`);
});

// --- 4. the /parallel-subagents dispatch-model item -----------------------------

// A fake ExtensionCommandContext whose select consumes one response per call:
// each entry is the option index to return, or null/undefined to cancel.
function makeCommandCtx({ hasUI, selectResults, notes, calls, scopedModels }) {
	return {
		hasUI,
		scopedModels,
		ui: {
			select: async (title, options) => {
				calls.titles.push(title);
				calls.select.push(options);
				const index = selectResults.length > 0 ? selectResults.shift() : null;
				return index === null || index === undefined ? undefined : options[index];
			},
			input: async () => {
				calls.input.push(true);
				return undefined;
			},
			notify: (message, level) => notes.push({ message, level }),
		},
	};
}

function makeHarness() {
	const notes = [];
	const calls = { select: [], input: [], titles: [] };
	const sessionCap = createSessionCap();
	const dispatchMode = createDispatchMode();
	const dispatchModel = createDispatchModel();
	const gate = createParallelismGate(() => effectiveParallelism(sessionCap));
	const command = createSubagentsCommand(gate, sessionCap, dispatchMode, dispatchModel);
	return { notes, calls, sessionCap, dispatchMode, dispatchModel, gate, command };
}

test("command: the fifth item reports the current pin and opens the picker", async () => {
	makeAgentDir();
	const h = makeHarness();
	h.dispatchModel.set("local-llm/qwen3.8-27b");
	const ctx = makeCommandCtx({ hasUI: true, selectResults: [4, null], notes: h.notes, calls: h.calls });
	await h.command.handler("", ctx);
	const menu = h.calls.select[0];
	assert.equal(menu.length, 5, "the menu offers five items");
	assert.match(h.calls.titles[0], /Subagent settings/i, `the menu title reflects the widened menu: ${h.calls.titles[0]}`);
	assert.match(menu[4], /Dispatch model/i, `the fifth item is the dispatch model: ${menu[4]}`);
	assert.ok(menu[4].includes("local-llm/qwen3.8-27b"), `the label reports the current pin: ${menu[4]}`);
	const picker = h.calls.select[1];
	assert.ok(picker, "selecting the item opens the picker");
	assert.match(picker[0], /Let the model choose/i, `the picker offers a clear entry: ${picker[0]}`);
	assert.ok(picker.includes("local-llm/qwen4-35b-a3b"), `the picker lists the catalog: ${picker}`);
	assert.equal(h.dispatchModel.get(), "local-llm/qwen3.8-27b", "canceling the picker sets nothing");
});

test("command: picking a model sets the pin and notifies", async () => {
	makeAgentDir();
	const h = makeHarness();
	// Menu index 4 = the dispatch-model item; picker index 1 = the first
	// catalog candidate.
	const ctx = makeCommandCtx({ hasUI: true, selectResults: [4, 1], notes: h.notes, calls: h.calls });
	await h.command.handler("", ctx);
	assert.equal(h.dispatchModel.get(), "local-llm/qwen4-35b-a3b", "the pin is set to the picked model");
	assert.ok(
		h.notes.some((n) => n.level !== "error" && n.message.includes("local-llm/qwen4-35b-a3b")),
		`the notify names the pin; got: ${JSON.stringify(h.notes)}`,
	);
});

test("command: the clear entry clears the pin", async () => {
	makeAgentDir();
	const h = makeHarness();
	h.dispatchModel.set("local-llm/qwen4-35b-a3b");
	const ctx = makeCommandCtx({ hasUI: true, selectResults: [4, 0], notes: h.notes, calls: h.calls });
	await h.command.handler("", ctx);
	assert.equal(h.dispatchModel.get(), null, "the pin is cleared");
	assert.ok(
		h.notes.some((n) => n.level !== "error" && /clear/i.test(n.message)),
		`the notify says the pin cleared; got: ${JSON.stringify(h.notes)}`,
	);
});

test("command: the picker lists the session scope when pi resolved one", async () => {
	makeAgentDir();
	const h = makeHarness();
	const scopedModels = [
		{ model: { provider: "local-llm", id: "qwen4-35b-a3b" } },
		{ model: { provider: "local-llm", id: "qwen3.8-27b" } },
	];
	const ctx = makeCommandCtx({ hasUI: true, selectResults: [4, 2], notes: h.notes, calls: h.calls, scopedModels });
	await h.command.handler("", ctx);
	const picker = h.calls.select[1];
	assert.deepEqual(picker, ["Let the model choose (no pin)", "local-llm/qwen4-35b-a3b", "local-llm/qwen3.8-27b"], "the candidates are the scope");
	assert.equal(h.dispatchModel.get(), "local-llm/qwen3.8-27b", "picking a scoped model sets the pin");
});

test("command: a validation failure notifies and sets nothing", async () => {
	// enabledModels configured with no resolved scope: pi resolved no enabled
	// models, so every pick must fail the dispatch validator's gate.
	makeAgentDir({ enabledModels: ["local-llm/*"] });
	const h = makeHarness();
	const ctx = makeCommandCtx({ hasUI: true, selectResults: [4, 1], notes: h.notes, calls: h.calls });
	await h.command.handler("", ctx);
	assert.equal(h.dispatchModel.get(), null, "a rejected pick sets nothing");
	assert.ok(
		h.notes.some((n) => n.level === "error" && /enabled models/i.test(n.message)),
		`the notify names the gate; got: ${JSON.stringify(h.notes)}`,
	);
});

test("command: a config error notifies and opens no picker", async () => {
	const dir = makeAgentDir();
	fs.writeFileSync(path.join(dir, "models.json"), "{ providers: oops");
	const h = makeHarness();
	const ctx = makeCommandCtx({ hasUI: true, selectResults: [4], notes: h.notes, calls: h.calls });
	await h.command.handler("", ctx);
	assert.equal(h.calls.select.length, 1, "no picker on a config error");
	assert.equal(h.dispatchModel.get(), null, "the pin stays unset");
	assert.ok(
		h.notes.some((n) => n.level === "error" && n.message.includes("models.json")),
		`the notify names the file; got: ${JSON.stringify(h.notes)}`,
	);
});

test("command: without a UI, the notify reports the pin state", async () => {
	makeAgentDir();
	{
		const h = makeHarness();
		const ctx = makeCommandCtx({ hasUI: false, selectResults: [], notes: h.notes, calls: h.calls });
		await h.command.handler("", ctx);
		assert.ok(
			h.notes.some((n) => n.message.includes("model chooses")),
			`the notify reports no pin; got: ${JSON.stringify(h.notes)}`,
		);
		assert.equal(h.calls.select.length, 0, "no select without a UI");
	}
	{
		const h = makeHarness();
		h.dispatchModel.set("local-llm/qwen4-35b-a3b");
		const ctx = makeCommandCtx({ hasUI: false, selectResults: [], notes: h.notes, calls: h.calls });
		await h.command.handler("", ctx);
		assert.ok(
			h.notes.some((n) => n.message.includes("local-llm/qwen4-35b-a3b")),
			`the notify reports the pin; got: ${JSON.stringify(h.notes)}`,
		);
	}
});

test("command: the description names the dispatch model", () => {
	const h = makeHarness();
	assert.match(
		h.command.description,
		/dispatch model/i,
		`the user-visible description names the pin; got: ${h.command.description}`,
	);
});
