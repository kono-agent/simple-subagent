// simple-subagent extension — agent-dir governance config.
//
// Reads the agent dir's settings.json and models.json and turns them into
// the model policy the subagent tool validates against; writes back the
// cloud-parent toggle. No pi process state.

import * as fs from "node:fs";
import * as path from "node:path";
import { getSupportedThinkingLevels, type Model } from "@earendil-works/pi-ai";
import {
	getAgentDir,
	type ExtensionToolContext,
} from "@earendil-works/pi-coding-agent";

export interface AgentConfig {
	enabledModels: string[];
	availableModels: string[];
	/** The model's supported thinking levels, or null only when the model is
	 *  unknown to this config; every model in availableModels carries an
	 *  array. */
	levelsFor: (modelId: string) => string[] | null;
	/** Non-null when an agent-dir config file could not be read or parsed:
	 *  an actionable message naming the file and the failure, the way pi's
	 *  ModelConfig.load surfaces a broken models.json. Governance fails
	 *  closed on it (interrogate finding 13). */
	configError: string | null;
}

/** The agent dir the glue reads governance from. Test seam: SIMPLE_SUBAGENT_AGENT_DIR. */
export function agentDir(): string {
	return process.env.SIMPLE_SUBAGENT_AGENT_DIR ?? getAgentDir();
}

type JsonFileRead =
	| { status: "ok"; value: unknown }
	| { status: "missing" }
	| { status: "error"; message: string };

export function readJsonFile(file: string): JsonFileRead {
	const name = path.basename(file);
	let content: string;
	try {
		content = fs.readFileSync(file, "utf8");
	} catch (err) {
		if ((err as { code?: unknown }).code === "ENOENT") return { status: "missing" };
		return {
			status: "error",
			message: `Failed to load ${name}: ${err instanceof Error ? err.message : String(err)}\n\nFile: ${file}`,
		};
	}
	try {
		return { status: "ok", value: JSON.parse(content) };
	} catch (err) {
		return {
			status: "error",
			message: `Failed to parse ${name}: ${err instanceof Error ? err.message : String(err)}\n\nFile: ${file}`,
		};
	}
}

function stringArray(value: unknown): string[] {
	return Array.isArray(value)
		? value.filter((entry): entry is string => typeof entry === "string" && entry !== "")
		: [];
}

// Whether the parent session is considered cloud: the
// `subagentCloudParent` toggle in settings.json, the sole source of truth
// (nothing is inferred from the provider or baseUrl). Strictly a literal
// true; missing, unreadable, unparsable, or any other value is false, so a
// broken file fails closed to the default: the cap counts the parent.
export function readCloudParent(): boolean {
	const settings = readJsonFile(path.join(agentDir(), "settings.json"));
	if (settings.status !== "ok") return false;
	const value = settings.value;
	if (typeof value !== "object" || value === null) return false;
	return (value as { subagentCloudParent?: unknown }).subagentCloudParent === true;
}

// Writes the cloud-parent toggle back to settings.json, merging into the
// existing file so pi's own settings keys survive (pi merge-preserves
// unknown keys on its own writes, and this write preserves pi's keys).
// Refuses, naming the file, when settings.json cannot be merged: an
// unparsable file or a non-object JSON value. The toggle never overwrites
// a file it cannot merge.
export function writeCloudParent(
	value: boolean,
): { ok: true } | { ok: false; error: string } {
	const file = path.join(agentDir(), "settings.json");
	const current = readJsonFile(file);
	if (current.status === "error") {
		return { ok: false, error: `subagentCloudParent is unchanged: ${current.message}` };
	}
	let base: Record<string, unknown> = {};
	if (current.status === "ok") {
		// Arrays are objects too, but spreading one would turn indices into
		// keys; settings.json is a JSON object or nothing.
		if (
			typeof current.value !== "object" ||
			current.value === null ||
			Array.isArray(current.value)
		) {
			return {
				ok: false,
				error: `subagentCloudParent is unchanged: settings.json is not a JSON object.\n\nFile: ${file}`,
			};
		}
		base = current.value as Record<string, unknown>;
	}
	fs.writeFileSync(file, JSON.stringify({ ...base, subagentCloudParent: value }, null, 2));
	return { ok: true };
}

// Documented limitation: availableModels covers only the providers declared in
// the agent dir's models.json — built-in providers are out of scope by design;
// the container configures its provider there.
export function readAgentConfig(): AgentConfig {
	const dir = agentDir();
	const settings = readJsonFile(path.join(dir, "settings.json"));
	const modelsJson = readJsonFile(path.join(dir, "models.json"));

	const configErrors: string[] = [];
	if (settings.status === "error") configErrors.push(settings.message);
	if (modelsJson.status === "error") configErrors.push(modelsJson.message);

	const settingsValue = settings.status === "ok" ? settings.value : null;
	const settingsObj =
		settingsValue !== null && typeof settingsValue === "object"
			? (settingsValue as { enabledModels?: unknown })
			: {};

	const availableModels: string[] = [];
	const thinkingLevels = new Map<string, string[] | null>();
	const modelsValue = modelsJson.status === "ok" ? modelsJson.value : null;
	const modelsObj =
		modelsValue !== null && typeof modelsValue === "object"
			? (modelsValue as { providers?: Record<string, { models?: unknown }> })
			: {};
	for (const [providerId, provider] of Object.entries(modelsObj.providers ?? {})) {
		const models = Array.isArray(provider?.models) ? provider.models : [];
		for (const model of models) {
			const entry = (model ?? {}) as {
				id?: unknown;
				reasoning?: unknown;
				thinkingLevelMap?: unknown;
			};
			if (typeof entry.id !== "string" || entry.id === "") continue;
			const fullId = `${providerId}/${entry.id}`;
			availableModels.push(fullId);
			// Levels track pi's own semantics (getSupportedThinkingLevels): a null
			// value hides the level, off..high fall back to the provider default
			// when left out, xhigh/max are opt-in, and a model without
			// reasoning: true declares only off.
			const levelMap =
				entry.thinkingLevelMap !== null && typeof entry.thinkingLevelMap === "object"
					? (entry.thinkingLevelMap as Record<string, string | null>)
					: undefined;
			thinkingLevels.set(
				fullId,
				getSupportedThinkingLevels({
					reasoning: entry.reasoning === true,
					thinkingLevelMap: levelMap,
				} as unknown as Model<any>),
			);
		}
	}

	return {
		enabledModels: stringArray(settingsObj.enabledModels),
		availableModels,
		levelsFor: (modelId: string) => thinkingLevels.get(modelId) ?? null,
		configError:
			configErrors.length > 0
				? `Subagent governance could not read the agent-dir config; model policy cannot be enforced until it is fixed.\n\n${configErrors.join("\n\n")}`
				: null,
	};
}

export function sessionScope(ctx: ExtensionToolContext | undefined): string[] {
	return (ctx?.scopedModels ?? []).map(
		(scoped) => `${scoped.model.provider}/${scoped.model.id}`,
	);
}