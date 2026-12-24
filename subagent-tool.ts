// simple-subagent extension: the subagent tool.

import * as fs from "node:fs";
import { getSupportedThinkingLevels } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { defineTool } from "@earendil-works/pi-coding-agent";

import {
	buildChildArgs,
	checkThinkingLevel,
	parseModelSpec,
	validateModel,
	DISPATCH_TOOLS,
} from "./lib.ts";
import { readAgentConfig, sessionScope } from "./agent-config.ts";
import { notSpawnedDetails, abortRace } from "./child-run.ts";
import type { ParallelismGate } from "./subagent-parallelism.ts";
import type { SubagentRegistry } from "./subagent-registry.ts";
import type { DispatchMode } from "./dispatch-mode.ts";

export function createSubagentTool(gate: ParallelismGate, registry: SubagentRegistry, dispatchMode: DispatchMode) {
	return defineTool({
		name: DISPATCH_TOOLS.subagent,
		label: "Subagent",
		description: [
			"Run a subagent: a fresh, nested pi process that receives a task prompt and works autonomously until it is done.",
			"The subagent sees the working directory (including AGENTS.md) but not this conversation.",
			"The model argument is validated against the configured models before the child is spawned; omitted means the session default.",
			"Children never receive the subagent tools: the hierarchy is exactly one level deep.",
		].join("\n"),
		parameters: Type.Object({
			prompt: Type.Optional(
				Type.String({
					description: "Task for the subagent.",
				}),
			),
			prompt_file: Type.Optional(
				Type.String({
					description: "Alternative to `prompt`: path of a file whose contents are used as the task prompt.",
				}),
			),
			model: Type.Optional(
				Type.String({
					description:
						"Model for the subagent, e.g. 'local-llm/qwen4-35b-a3b' or with a pinned thinking level 'local-llm/qwen4-35b-a3b:xhigh'. Must be within the configured models; omitted means the session default.",
				}),
			),
			thinking: Type.Optional(
				Type.String({
					description:
						"Thinking level for the subagent; must be a level the target model declares. With `model`, the target is the resolved model; without it, the session model. Cannot be combined with a :level suffix in `model`.",
				}),
			),
			tools: Type.Optional(
				Type.String({
					description:
						"Comma-separated tool allowlist for the child (e.g. 'read,bash,edit,write'). grep/find are always stripped and the child never receives the subagent tools; omitted means the child's default tool set.",
				}),
			),
			background: Type.Optional(
				Type.Boolean({
					description:
						"True returns immediately with the child's id while it runs in the background; collect the result with subagent_wait. False blocks until the child finishes; omitted follows the session default (foreground unless /parallel-subagents toggled it).",
				}),
			),
			resume: Type.Optional(
				Type.String({
					description:
						"Resume a stopped subagent by id: relaunches it with its pi session reopened, so it continues with its full history. The prompt is the follow-up task. Cannot be combined with model, thinking, or tools; the resumed child reuses its original configuration.",
				}),
			),
		}),

		async execute(_toolCallId, params, signal, onUpdate, ctx) {
			// An explicit background argument always wins; omitted follows the
			// session dispatch mode, which defaults to foreground.
			const background = params.background ?? dispatchMode.get() ?? false;
			let prompt = params.prompt?.trim() ?? "";
			if (!prompt && params.prompt_file) {
				try {
					prompt = fs.readFileSync(params.prompt_file, "utf8");
				} catch (err) {
					throw new Error(`Cannot read prompt_file ${params.prompt_file}: ${String(err)}`);
				}
			}
			if (!prompt.trim()) {
				throw new Error("Provide either `prompt` or `prompt_file`.");
			}

			if (params.resume) {
				if (params.model || params.thinking || params.tools) {
					return {
						content: [
							{
								type: "text",
								text: "resume cannot be combined with model, thinking, or tools: the resumed child reuses its original configuration.",
							},
						],
						details: notSpawnedDetails(prompt),
						isError: true,
					};
				}
				if (!registry.has(params.resume)) {
					const ids = registry.resumableIds().join(", ");
					return {
						content: [
							{ type: "text", text: `No subagent '${params.resume}'. Live ids: ${ids || "(none)"}.` },
						],
						details: notSpawnedDetails(prompt),
						isError: true,
					};
				}
				if (process.env.SIMPLE_SUBAGENT_OFFLINE_NO_SPAWN) {
					return {
						content: [
							{
								type: "text",
								text: "offline harness: spawn refused (SIMPLE_SUBAGENT_OFFLINE_NO_SPAWN is set); no child process was started.",
							},
						],
						details: notSpawnedDetails(prompt),
						isError: true,
					};
				}
				const { release, resume: gateResume } = await gate.acquire();
				let handle;
				try {
					handle = registry.resume(params.resume, prompt, release, onUpdate, ctx);
				} catch (err) {
					release();
					return {
						content: [{ type: "text", text: err instanceof Error ? err.message : String(err) }],
						details: notSpawnedDetails(prompt),
						isError: true,
					};
				}
				if (background) {
					if (await abortRace(signal, gateResume)) {
						registry.kill(handle.id);
						throw new Error("Subagent aborted: the turn was cancelled and the background subagent was killed.");
					}
					return {
						content: [
							{
								type: "text",
								text: `Subagent ${handle.id} resumed in the background. Use subagent_wait to collect its result.`,
							},
						],
						details: { ...notSpawnedDetails(prompt), id: handle.id, running: true },
					};
				}
				killOnAbort(signal, handle.id, registry);
				const result = await handle.result;
				return { ...result, details: { ...result.details, id: handle.id } };
			}

			let childModel: string | undefined;
			if (params.model) {
				const spec = parseModelSpec(params.model);
				if (spec.level !== null && params.thinking) {
					return {
						content: [
							{
								type: "text",
								text: `Pass the thinking level in one place: either model '${params.model}' (with its :level) or thinking '${params.thinking}', not both.`,
							},
						],
						details: notSpawnedDetails(prompt),
						isError: true,
					};
				}
				const config = readAgentConfig();
				if (config.configError !== null) {
					return {
						content: [{ type: "text", text: config.configError }],
						details: notSpawnedDetails(prompt),
						isError: true,
					};
				}
				const validated = validateModel(params.model, {
					availableModels: config.availableModels,
					enabledModels: config.enabledModels,
					levelsFor: config.levelsFor,
					scopedModels: sessionScope(ctx),
				});
				if (!validated.ok) {
					return {
						content: [{ type: "text", text: validated.error }],
						details: notSpawnedDetails(prompt),
						isError: true,
					};
				}
				childModel = validated.childModel;
				if (params.thinking && spec.level === null) {
					const checked = checkThinkingLevel(
						params.thinking,
						config.levelsFor(validated.childModel),
						validated.childModel,
					);
					if (!checked.ok) {
						return {
							content: [{ type: "text", text: checked.error }],
							details: notSpawnedDetails(prompt),
							isError: true,
						};
					}
				}
			} else if (params.thinking) {
				// Bare thinking: the target is the session model (a dispatch
				// with no model argument). pi never rejects a level itself
				// (args.ts warns and drops, undeclared levels clamp silently),
				// so validate here against the session model's supported levels.
				const target = ctx?.model;
				if (!target) {
					return {
						content: [
							{
								type: "text",
								text: `Cannot validate thinking level '${params.thinking}': the session has no current model to resolve levels against. Pass \`model\` with a :level suffix instead.`,
							},
						],
						details: notSpawnedDetails(prompt),
						isError: true,
					};
				}
				const checked = checkThinkingLevel(
					params.thinking,
					getSupportedThinkingLevels(target),
					`${target.provider}/${target.id}`,
				);
				if (!checked.ok) {
					return {
						content: [{ type: "text", text: checked.error }],
						details: notSpawnedDetails(prompt),
						isError: true,
					};
				}
			}

			const childArgs = buildChildArgs({
				model: childModel,
				thinking: params.thinking,
				tools: params.tools,
			});
			if (process.env.SIMPLE_SUBAGENT_OFFLINE_NO_SPAWN) {
				return {
					content: [
						{
							type: "text",
							text: "offline harness: spawn refused (SIMPLE_SUBAGENT_OFFLINE_NO_SPAWN is set); no child process was started.",
						},
					],
					details: notSpawnedDetails(prompt),
					isError: true,
				};
			}
			const cwd = ctx?.cwd ?? process.cwd();
			if (background) {
				const { release, resume } = await gate.acquire();
				const handle = registry.launch(prompt, cwd, childArgs, release, onUpdate, ctx);
				// The gate pause must not outlive a cancellation: race the resume
				// against the run's abort signal and kill the child on abort, the same
				// semantics as the blocking path.
				if (await abortRace(signal, resume)) {
					registry.kill(handle.id);
					throw new Error("Subagent aborted: the turn was cancelled and the background subagent was killed.");
				}
				return {
					content: [
						{
							type: "text",
							text: `Subagent ${handle.id} is running in the background. Use subagent_wait to collect its result.`,
						},
					],
					details: { ...notSpawnedDetails(prompt), id: handle.id, running: true },
				};
			}
			const { release } = await gate.acquire();
			// Foreground dispatches go through the registry too, so every dispatch
			// carries an id and the result stays resumable in-session.
			const handle = registry.launch(prompt, cwd, childArgs, release, onUpdate, ctx);
			killOnAbort(signal, handle.id, registry);
			const result = await handle.result;
			return { ...result, details: { ...result.details, id: handle.id } };
		},
	});
}

/** Wires a turn's abort signal to kill a foreground child, so Esc ends the
 *  run instead of leaving it invisible. */
function killOnAbort(
	signal: AbortSignal | undefined,
	id: string,
	registry: SubagentRegistry,
): void {
	if (!signal) return;
	if (signal.aborted) registry.kill(id);
	else signal.addEventListener("abort", () => registry.kill(id), { once: true });
}

export function createSubagentWaitTool(registry: SubagentRegistry) {
	return defineTool({
		name: DISPATCH_TOOLS.wait,
		label: "Subagent wait",
		description: [
			"Wait for a background subagent to finish and return its full result.",
			"Omit id to collect the first finished child, else wait for the first running child to finish; pass id to wait for that one.",
			"Aborting the wait unblocks it without killing the child.",
		].join("\n"),
		parameters: Type.Object({
			id: Type.Optional(
				Type.String({
					description: "The child id to wait for; omitted collects the first finished child or waits for the first running one.",
				}),
			),
		}),
		async execute(_toolCallId, params, signal) {
			try {
				return await registry.wait(params.id, signal);
			} catch (err) {
				return {
					content: [
						{
							type: "text",
							text: `Wait aborted: ${err instanceof Error ? err.message : String(err)}. The subagent keeps running.`,
						},
					],
					details: notSpawnedDetails(""),
					isError: true,
				};
			}
		},
	});
}

export function createSubagentKillTool(registry: SubagentRegistry) {
	return defineTool({
		name: DISPATCH_TOOLS.kill,
		label: "Subagent kill",
		description:
			"Kill a running background subagent by id. A settled child is not killed; collect it with subagent_wait instead.",
		parameters: Type.Object({
			id: Type.String({
				description: "The child id from the background dispatch ack.",
			}),
		}),
		async execute(_toolCallId, params) {
			if (!registry.kill(params.id)) {
				const ids = registry.list()
					.map((h) => h.id)
					.join(", ");
				return {
					content: [
						{
							type: "text",
							text: `No running subagent '${params.id}'. Live ids: ${ids || "(none)"}.`,
						},
					],
					details: notSpawnedDetails(""),
					isError: true,
				};
			}
			return {
				content: [{ type: "text", text: `Subagent ${params.id} killed.` }],
				details: notSpawnedDetails(""),
			};
		},
	});
}