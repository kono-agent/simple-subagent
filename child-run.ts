// simple-subagent — the blocking, no-timeout subagent run.
//
// Spawns a nested pi in --mode json, streams its event lines, folds usage,
// and caps model-facing output at MAX_OUTPUT_CHARS (full text spilled to a
// temp file).

import { spawn, type ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Usage } from "@earendil-works/pi-ai";
import type {
	AgentToolResult,
	AgentToolUpdateCallback,
	ExtensionToolContext,
} from "@earendil-works/pi-coding-agent";

import { toPromptArg } from "./lib.ts";

/** Cap for model-facing output; anything larger is spilled to a file. */
const MAX_OUTPUT_CHARS = 50_000;

/**
 * Resolve how to invoke the same pi installation this extension runs in.
 * (Same logic as the official subagent example.)
 */
function getPiInvocation(args: string[]): { command: string; args: string[] } {
	const currentScript = process.argv[1];
	const isBunVirtualScript = currentScript?.startsWith("/$bunfs/root/");
	if (currentScript && !isBunVirtualScript && fs.existsSync(currentScript)) {
		return { command: process.execPath, args: [currentScript, ...args] };
	}
	const execName = path.basename(process.execPath).toLowerCase();
	if (!/^(node|bun)(\.exe)?$/.test(execName)) {
		return { command: process.execPath, args };
	}
	return { command: "pi", args };
}

interface AssistantMsg {
	role: string;
	content: { type: string; text?: string }[];
	usage?: Usage;
	stopReason?: string;
	errorMessage?: string;
}

function getFinalOutput(messages: AssistantMsg[]): string {
	for (let i = messages.length - 1; i >= 0; i--) {
		for (const part of messages[i].content) {
			if (part.type === "text" && part.text) return part.text;
		}
	}
	return "";
}

function sumUsage(messages: AssistantMsg[]): Usage {
	const usage: Usage = {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
	for (const msg of messages) {
		const u = msg.usage;
		if (!u) continue;
		usage.input += u.input ?? 0;
		usage.output += u.output ?? 0;
		usage.cacheRead += u.cacheRead ?? 0;
		usage.cacheWrite += u.cacheWrite ?? 0;
		usage.totalTokens += u.totalTokens ?? 0;
		usage.cost.input += u.cost?.input ?? 0;
		usage.cost.output += u.cost?.output ?? 0;
		usage.cost.cacheRead += u.cost?.cacheRead ?? 0;
		usage.cost.cacheWrite += u.cost?.cacheWrite ?? 0;
		usage.cost.total += u.cost?.total ?? 0;
	}
	return usage;
}

// Footer status for running children: one summary line. One line per child
// overflows narrow footers, so the status shows how many children are running
// and the elapsed time of the longest-running one.
const runningChildren = new Map<number, number>(); // id -> startedAt
let nextFooterId = 0;

export function footerStatusText(): string | undefined {
	if (runningChildren.size === 0) return undefined;
	const now = Date.now();
	let longestMs = 0;
	for (const startedAt of runningChildren.values()) longestMs = Math.max(longestMs, now - startedAt);
	const count = runningChildren.size;
	return `${count} subagent${count === 1 ? "" : "s"} running, longest ${Math.round(longestMs / 1000)}s`;
}

export function addFooterLine(startedAt: number = Date.now()): number {
	const id = nextFooterId++;
	runningChildren.set(id, startedAt);
	return id;
}

export function removeFooterLine(id: number): void {
	runningChildren.delete(id);
}

export function publishFooterStatus(ctx: ExtensionToolContext | undefined): void {
	if (!ctx?.hasUI) return;
	try {
		ctx.ui.setStatus("subagent", footerStatusText());
	} catch {
		// UI is optional; never fail the run because of it.
	}
}

export interface SubagentDetails {
	/** The child's dispatch id; set on dispatch acks and foreground results. */
	id?: string;
	/** True while the subagent is still running (partial results). */
	running?: boolean;
	/** The prompt given to the subagent. */
	prompt: string;
	/** The subagent's final answer so far (full, untruncated). */
	output: string;
	/** Child exit code; null while running. */
	exitCode: number | null;
	durationMs: number;
	/** Number of assistant turns the subagent used. */
	turns: number;
	stopReason?: string;
	/** Set when model-facing text was truncated; full output lives here. */
	outputFile?: string;
	/** The child's pi session id, captured from the JSON session header. */
	sessionId?: string;
}

/** Sentinel details for results returned before any child was spawned. */
export function notSpawnedDetails(prompt: string): SubagentDetails {
	return { prompt, output: "", exitCode: null, durationMs: 0, turns: 0 };
}

/** SIGTERM-then-SIGKILL escalation for a child process. Node sets
 *  proc.killed when the signal is SENT, not when the process dies
 *  (interrogate finding 10), so the escalation tracks real exit instead. */
export function killProc(proc: ChildProcess): void {
	let exited = false;
	proc.once("exit", () => {
		exited = true;
	});
	try {
		proc.kill("SIGTERM");
	} catch {}
	setTimeout(() => {
		try {
			if (!exited) proc.kill("SIGKILL");
		} catch {}
	}, 3000).unref();
}

/** Resolves true when `signal` aborts before `wait` settles, else waits for
 *  `wait` and resolves false. A pre-aborted signal resolves true at once.
 *  Used to keep the parallelism gate's resume pause from outliving a
 *  cancellation. */
export async function abortRace(signal: AbortSignal | undefined, wait: Promise<unknown>): Promise<boolean> {
	if (!signal) {
		await wait;
		return false;
	}
	if (signal.aborted) return true;
	return await new Promise<boolean>((resolve) => {
		const onAbort = () => resolve(true);
		signal.addEventListener("abort", onAbort, { once: true });
		const settle = () => {
			signal.removeEventListener("abort", onAbort);
			resolve(false);
		};
		wait.then(settle, settle);
	});
}

export async function runSubagent(
	prompt: string,
	cwd: string,
	childArgs: string[],
	signal: AbortSignal | undefined,
	onUpdate: AgentToolUpdateCallback<SubagentDetails> | undefined,
	ctx: ExtensionToolContext | undefined,
	onSessionId: ((sessionId: string) => void) | undefined,
	id: string,
): Promise<AgentToolResult<SubagentDetails>> {
	const startedAt = Date.now();
	const assistantMessages: AssistantMsg[] = [];
	let stderr = "";
	let wasAborted = false;
	let lastTick = startedAt;
	let sessionId: string | undefined;

	const elapsedSeconds = () => Math.round((Date.now() - startedAt) / 1000);

	const footerId = addFooterLine();
	publishFooterStatus(ctx);

	const emit = () => {
		if (!onUpdate) return;
		const output = getFinalOutput(assistantMessages);
		onUpdate({
			content: [{ type: "text", text: output || `Subagent running… (${elapsedSeconds()}s)` }],
			details: {
				running: true,
				prompt,
				output,
				exitCode: null,
				durationMs: Date.now() - startedAt,
				turns: assistantMessages.length,
			},
		});
	};

	const tick = setInterval(() => {
		lastTick = Date.now();
		publishFooterStatus(ctx);
		emit();
	}, 2000);
	tick.unref?.();

	try {
		// Governance flags (buildChildArgs) go between --mode and the prompt;
		// the prompt stays the final single argv element (no shell).
		// toPromptArg keeps an @-prefixed prompt from being parsed as a file
		// argument instead of the task message (interrogate finding 2).
		const invocation = getPiInvocation(["--mode", "json", ...childArgs, "-p", toPromptArg(prompt)]);
		const proc = spawn(invocation.command, invocation.args, {
			cwd,
			shell: false,
			stdio: ["ignore", "pipe", "pipe"],
			env: process.env,
		});
		// Deliberately no timeout and no maxBuffer: the subagent runs to
		// completion. The only kill path is an explicit user cancellation.

		const killOnAbort = () => {
			if (wasAborted) return;
			wasAborted = true;
			killProc(proc);
		};
		if (signal) {
			if (signal.aborted) killOnAbort();
			else signal.addEventListener("abort", killOnAbort, { once: true });
		}

		let buffer = "";
		const processLine = (line: string) => {
			if (!line.trim()) return;
			let event: { type?: string; id?: string; message?: AssistantMsg };
			try {
				event = JSON.parse(line);
			} catch {
				return;
			}
			if (event.type === "session" && typeof event.id === "string" && !sessionId) {
				sessionId = event.id;
				onSessionId?.(sessionId);
			}
			if (event.type === "message_end" && event.message?.role === "assistant") {
				assistantMessages.push(event.message);
				if (Date.now() - lastTick >= 2000) {
					lastTick = Date.now();
					publishFooterStatus(ctx);
					emit();
				}
			}
		};

		let spawnError: Error | undefined;
		const exitCode = await new Promise<number>((resolve) => {
			proc.stdout?.on("data", (data: Buffer) => {
				buffer += data.toString("utf8");
				const lines = buffer.split("\n");
				buffer = lines.pop() ?? "";
				for (const line of lines) processLine(line);
			});
			proc.stderr?.on("data", (data: Buffer) => {
				stderr += data.toString("utf8");
			});
			proc.on("error", (err) => {
				spawnError = err;
				resolve(127);
			});
			proc.on("close", (code) => {
				if (buffer.trim()) processLine(buffer);
				resolve(code ?? 0);
			});
		});

		if (wasAborted || signal?.aborted) {
			throw new Error(`Subagent ${id} aborted: the turn was cancelled and the subagent was killed.`);
		}

		const turns = assistantMessages.length;
		const usage = sumUsage(assistantMessages);
		const last = assistantMessages[turns - 1];
		const stopReason = last?.stopReason;
		const fullOutput = getFinalOutput(assistantMessages);
		const durationMs = Date.now() - startedAt;
		const seconds = Math.round(durationMs / 1000);

		let outputFile: string | undefined;
		let output = fullOutput;
		if (output.length > MAX_OUTPUT_CHARS) {
			outputFile = path.join(os.tmpdir(), `pi-subagent-${Date.now()}.txt`);
			fs.writeFileSync(outputFile, output, "utf8");
			output = `${output.slice(0, MAX_OUTPUT_CHARS)}\n\n[Output truncated: full output written to ${outputFile}]`;
		}

		const details: SubagentDetails = {
			prompt,
			output: fullOutput,
			exitCode,
			durationMs,
			turns,
			...(stopReason ? { stopReason } : {}),
			...(outputFile ? { outputFile } : {}),
			...(sessionId ? { sessionId } : {}),
		};

		if (spawnError) {
			return {
				content: [{ type: "text", text: `Failed to start subagent ${id}: ${spawnError.message}` }],
				details,
				isError: true,
				usage,
			};
		}
		if (stopReason === "error" || exitCode !== 0) {
			const problem = last?.errorMessage || stderr.trim() || fullOutput || "(no output)";
			return {
				content: [
					{
						type: "text",
						text: `Subagent ${id} failed (exit ${exitCode}, ${seconds}s, ${turns} turns):\n${problem}`,
					},
				],
				details,
				isError: true,
				usage,
			};
		}
		const header = `Subagent ${id} completed in ${seconds}s (${turns} turns, exit 0).`;
		return {
			content: [{ type: "text", text: fullOutput ? `${header}\n\n${output}` : `${header}\n\n(no output)` }],
			details,
			usage,
		};
	} finally {
		clearInterval(tick);
		removeFooterLine(footerId);
		publishFooterStatus(ctx);
	}
}