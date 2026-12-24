/**
 * simple-subagent — a standalone pi extension: the subagent tool.
 *
 * Extracted from the pstack fork's extension. Wires the modules below:
 * subagent-tool.ts (tool schema + governance execute, plus subagent_wait and
 * subagent_kill), subagent-registry.ts (the live background child map),
 * subagent-parallelism.ts (the cap read/write + gate), dispatch-mode.ts (the
 * session dispatch-mode toggle), dispatch-model.ts (the session
 * dispatch-model pin), subagents-command.ts (/parallel-subagents), child-run.ts
 * (the blocking spawn), nested-pi-guard.ts (bash guardrail), agent-config.ts
 * (governance config reads), lib.ts (pure logic).
 *
 * Test seams: `SIMPLE_SUBAGENT_AGENT_DIR` overrides the agent dir (defaults
 * to pi's agent dir via getAgentDir()), so offline tests run against a
 * fixture dir. `SIMPLE_SUBAGENT_OFFLINE_NO_SPAWN` makes execute() refuse to
 * spawn a child, so a broken validation path fails the offline suite cleanly
 * instead of running a real nested pi. Both are set only by the offline
 * harness.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { createSubagentTool, createSubagentWaitTool, createSubagentKillTool } from "./subagent-tool.ts";
import { nestedPiGuard } from "./nested-pi-guard.ts";
import { DISPATCH_TOOLS } from "./lib.ts";
import {
	createParallelismGate,
	createSessionCap,
	effectiveParallelism,
} from "./subagent-parallelism.ts";
import { createRegistry, type ResumeRecord } from "./subagent-registry.ts";
import { createDispatchMode } from "./dispatch-mode.ts";
import { createDispatchModel } from "./dispatch-model.ts";
import { readCloudParent } from "./agent-config.ts";
import { runSubagent } from "./child-run.ts";
import { createSubagentsCommand } from "./subagents-command.ts";

export default function simpleSubagent(pi: ExtensionAPI): void {
	const sessionCap = createSessionCap();
	const dispatchMode = createDispatchMode();
	const dispatchModel = createDispatchModel();
	const registry = createRegistry(runSubagent, {
		onEntry: (record) => pi.appendEntry("simple-subagent", record),
	});
	// The cap counts the parent as one slot — unless the session's parent is
	// a cloud model (the `subagentCloudParent` toggle in settings.json, the
	// sole source of truth), in which case the parent holds no slot and the
	// cap limits subagents alone. A dispatch that finds the cap full makes
	// the parent yield its slot to the child; with a non-counting parent it
	// parks instead.
	const gate = createParallelismGate(
		() => effectiveParallelism(sessionCap),
		() => !readCloudParent(),
	);

	pi.on("agent_start", () => gate.setParentActive(true));
	// An aborted run (Esc) kills the background children too; quit reaches
	// the same children through session_shutdown below.
	pi.on("agent_settled", (event) => {
		gate.setParentActive(false);
		if (event.aborted) registry.killAll();
	});

	pi.registerTool(createSubagentTool(gate, registry, dispatchMode, dispatchModel));
	pi.registerTool(createSubagentWaitTool(registry));
	pi.registerTool(createSubagentKillTool(registry));
	pi.registerCommand("parallel-subagents", createSubagentsCommand(gate, sessionCap, dispatchMode, dispatchModel));

	// The guard's advice depends on what this session can actually do: a
	// child's active set never carries the dispatch tools (buildChildArgs
	// excludes them), and a session whose dispatch tools were excluded or
	// toggled off is in the same situation. Probe the live active set at
	// block time rather than guessing from load-time state.
	pi.on("tool_call", (event) =>
		nestedPiGuard(event, () => pi.getActiveTools().includes(DISPATCH_TOOLS.subagent)),
	);

	pi.on("session_shutdown", () => {
		registry.killAll();
	});

	// Rehydrate resume records from the session's custom entries so resume
	// works after a pi restart. Latest entry per id wins (branch order).
	pi.on("session_start", (_event, ctx) => {
		const records: ResumeRecord[] = [];
		for (const entry of ctx?.sessionManager?.getBranch() ?? []) {
			if (entry.type === "custom" && entry.customType === "simple-subagent") {
				records.push(entry.data as ResumeRecord);
			}
		}
		registry.hydrate(records);
	});
}