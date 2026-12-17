// simple-subagent: the /parallel-subagents config command.

import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";

import {
	normalizeParallelism,
	readParallelism,
	writeParallelism,
	effectiveParallelism,
	type ParallelismGate,
	type SessionCap,
} from "./subagent-parallelism.ts";

export function createSubagentsCommand(gate: ParallelismGate, sessionCap: SessionCap) {
	return {
		description: "Set how many subagents run at once (1 = sequential).",
		async handler(_args: string, ctx: ExtensionCommandContext): Promise<void> {
			const effective = effectiveParallelism(sessionCap);
			const persisted = readParallelism();
			if (!ctx.hasUI) {
				ctx.ui.notify(`Subagents run ${effective} at a time.`, "info");
				return;
			}
			const currentLabel = `Set current-session parallel agents (current ${effective})`;
			const defaultLabel = `Set default parallel agents (current ${persisted})`;
			const choice = await ctx.ui.select("Subagent parallelism:", [currentLabel, defaultLabel]);
			if (choice === undefined) return;
			if (choice === currentLabel) {
				const input = await ctx.ui.input(
					"Current-session parallels (integer >= 1):",
					String(effective),
				);
				if (input === undefined) return;
				const value = normalizeParallelism(input);
				if (value === null) {
					ctx.ui.notify(
						`Current-session parallels must be an integer >= 1; '${input}' is not.`,
						"error",
					);
					return;
				}
				sessionCap.set(value);
				gate.wake();
				ctx.ui.notify(
					`This session runs ${value} at a time; new sessions use the default.`,
					"info",
				);
				return;
			}
			const input = await ctx.ui.input("Default parallels (integer >= 1):", String(persisted));
			if (input === undefined) return;
			const value = normalizeParallelism(input);
			if (value === null) {
				ctx.ui.notify(`Default parallels must be an integer >= 1; '${input}' is not.`, "error");
				return;
			}
			writeParallelism(value);
			gate.wake();
			ctx.ui.notify(`Subagents will run ${value} at a time.`, "info");
		},
	};
}