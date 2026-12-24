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
import { createDispatchModel, type DispatchModel } from "./dispatch-model.ts";
import { readCloudParent, writeCloudParent, readAgentConfig, sessionScope } from "./agent-config.ts";
import { validateModel } from "./lib.ts";

export function createSubagentsCommand(
	gate: ParallelismGate,
	sessionCap: SessionCap,
	dispatchMode: DispatchMode,
	dispatchModel: DispatchModel = createDispatchModel(),
) {
	return {
		description:
			"Set subagent parallelism, the session's default dispatch mode, the cloud-parent toggle, and the session dispatch model.",
		async handler(_args: string, ctx: ExtensionCommandContext): Promise<void> {
			const effective = effectiveParallelism(sessionCap);
			const persisted = readParallelism();
			const currentMode = dispatchMode.get() ?? false;
			const cloudParent = readCloudParent();
			const pinnedModel = dispatchModel.get();
			// The cloud-parent toggle changes what the cap counts, so the
			// notifies say so.
			const cloudNote = cloudParent
				? " (cloud parent: the cap counts subagents only)"
				: "";
			if (!ctx.hasUI) {
				ctx.ui.notify(
					`Subagents run ${effective} at a time${cloudNote}; dispatches default to ${currentMode ? "background" : "foreground"}; dispatch model: ${pinnedModel ?? "model chooses"}.`,
					"info",
				);
				return;
			}
			const currentLabel = `Set current-session parallel agents (current ${effective})`;
			const defaultLabel = `Set default parallel agents (current ${persisted})`;
			const modeLabel = `Default dispatch mode (current: ${currentMode ? "background" : "foreground"})`;
			const cloudLabel = `Treat the parent session as cloud (current: ${cloudParent ? "on" : "off"})`;
			const modelLabel = `Dispatch model (current: ${pinnedModel ?? "model chooses"})`;
			const choice = await ctx.ui.select("Subagent settings:", [
				currentLabel,
				defaultLabel,
				modeLabel,
				cloudLabel,
				modelLabel,
			]);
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
			if (choice === cloudLabel) {
				const next = !cloudParent;
				// No gate.wake() here: a parked dispatch can never become
				// admissible by a toggle flip alone — a full cap with a counting
				// parent yields rather than parks — and the gate reads the toggle
				// live at every attempt.
				const written = writeCloudParent(next);
				if (!written.ok) {
					ctx.ui.notify(written.error, "error");
					return;
				}
				ctx.ui.notify(
					next
						? "Parent session is now treated as cloud: the cap counts subagents only; the parent holds no slot."
						: "Parent session is now counted by the cap: it holds one slot while its turn is active.",
					"info",
				);
				return;
			}
			if (choice === modelLabel) {
				await pickDispatchModel(ctx, dispatchModel);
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

// The dispatch-model picker: a second select over the clear entry plus the
// models the dispatch validator accepts — the session scope when pi resolved
// one, else the agent config's catalog. A picked model is validated before
// the pin is set; a config error opens no picker.
async function pickDispatchModel(
	ctx: ExtensionCommandContext,
	dispatchModel: DispatchModel,
): Promise<void> {
	const config = readAgentConfig();
	if (config.configError !== null) {
		ctx.ui.notify(config.configError, "error");
		return;
	}
	const scoped = sessionScope(ctx);
	const candidates = scoped.length > 0 ? scoped : config.availableModels;
	const clearLabel = "Let the model choose (no pin)";
	const choice = await ctx.ui.select("Dispatch model:", [clearLabel, ...candidates]);
	if (choice === undefined) return;
	if (choice === clearLabel) {
		dispatchModel.set(null);
		ctx.ui.notify(
			"Dispatch model pin cleared: this session's dispatches follow the model argument (or the session default).",
			"info",
		);
		return;
	}
	const validated = validateModel(choice, {
		availableModels: config.availableModels,
		enabledModels: config.enabledModels,
		levelsFor: config.levelsFor,
		scopedModels: scoped,
	});
	if (!validated.ok) {
		ctx.ui.notify(validated.error, "error");
		return;
	}
	dispatchModel.set(validated.childModel);
	ctx.ui.notify(
		`This session now dispatches subagents on '${validated.childModel}'. A model argument is overridden while the pin is set; the dispatcher is noted when that happens.`,
		"info",
	);
}
