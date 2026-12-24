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
import type { DispatchMode } from "./dispatch-mode.ts";
import { readCloudParent } from "./agent-config.ts";

export function createSubagentsCommand(gate: ParallelismGate, sessionCap: SessionCap, dispatchMode: DispatchMode) {
	return {
		description: "Set subagent parallelism and the session's default dispatch mode.",
		async handler(_args: string, ctx: ExtensionCommandContext): Promise<void> {
			const effective = effectiveParallelism(sessionCap);
			const persisted = readParallelism();
			const currentMode = dispatchMode.get() ?? false;
			// The cloud-parent toggle changes what the cap counts, so the
			// notifies say so; the toggle itself stays config-only.
			const cloudNote = readCloudParent()
				? " (cloud parent: the cap counts subagents only)"
				: "";
			if (!ctx.hasUI) {
				ctx.ui.notify(
					`Subagents run ${effective} at a time${cloudNote}; dispatches default to ${currentMode ? "background" : "foreground"}.`,
					"info",
				);
				return;
			}
			const currentLabel = `Set current-session parallel agents (current ${effective})`;
			const defaultLabel = `Set default parallel agents (current ${persisted})`;
			const modeLabel = `Default dispatch mode (current: ${currentMode ? "background" : "foreground"})`;
			const choice = await ctx.ui.select("Subagent parallelism:", [currentLabel, defaultLabel, modeLabel]);
			if (choice === undefined) return;
			if (choice === modeLabel) {
				const next = !currentMode;
				dispatchMode.set(next);
				ctx.ui.notify(
					`Subagent dispatches now default to ${next ? "background" : "foreground"}.`,
					"info",
				);
				return;
			}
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
					`This session runs ${value} at a time${cloudNote}; new sessions use the default.`,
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
			ctx.ui.notify(`Subagents will run ${value} at a time${cloudNote}.`, "info");
		},
	};
}
