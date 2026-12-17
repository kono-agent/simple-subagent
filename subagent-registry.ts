// simple-subagent — the live child-run registry for background subagents.
//
// Owns the map of live child runs and nothing else.

import type {
	AgentToolResult,
	AgentToolUpdateCallback,
	ExtensionToolContext,
} from "@earendil-works/pi-coding-agent";

import { notSpawnedDetails, runSubagent, type SubagentDetails } from "./child-run.ts";

export type ChildStatus = "running" | "done" | "failed" | "aborted";

export interface ChildHandle {
	readonly id: string;
	readonly prompt: string;
	readonly startedAt: number;
	/** Settles exactly once with the same AgentToolResult the blocking path returns. */
	readonly result: Promise<AgentToolResult<SubagentDetails>>;
	status(): ChildStatus;
}

export interface SubagentRegistry {
	/** Caller acquires the gate slot first and passes the release closure. */
	launch(
		prompt: string,
		cwd: string,
		childArgs: string[],
		release: () => void,
		onUpdate: AgentToolUpdateCallback<SubagentDetails> | undefined,
		ctx: ExtensionToolContext | undefined,
	): ChildHandle;
	get(id: string): ChildHandle | undefined;
	list(): ChildHandle[];
	/** undefined id collects the first settled child in launch order, else
	 *  waits for the first child to finish. The abort signal unblocks the wait
	 *  without killing the child. */
	wait(id: string | undefined, signal?: AbortSignal): Promise<AgentToolResult<SubagentDetails>>;
	/** Abort a running child by id; false when the id is unknown or settled. */
	kill(id: string): boolean;
	killAll(): void;
}

interface Entry {
	handle: ChildHandle;
	controller: AbortController;
	mark(status: ChildStatus): void;
	/** True once the run promise settled; the entry stays until collected. */
	settled: boolean;
}

const errorResult = (text: string): AgentToolResult<SubagentDetails> => ({
	content: [{ type: "text", text }],
	details: notSpawnedDetails(""),
	isError: true,
});

export function createRegistry(run: typeof runSubagent = runSubagent): SubagentRegistry {
	const live = new Map<string, Entry>();
	let counter = 0;

	function launch(
		prompt: string,
		cwd: string,
		childArgs: string[],
		release: () => void,
		onUpdate: AgentToolUpdateCallback<SubagentDetails> | undefined,
		ctx: ExtensionToolContext | undefined,
	): ChildHandle {
		const id = `sub-${++counter}-${Date.now()}`;
		const controller = new AbortController();
		const startedAt = Date.now();
		let status: ChildStatus = "running";
		const result = run(prompt, cwd, childArgs, controller.signal, onUpdate, ctx);
		const handle: ChildHandle = { id, prompt, startedAt, result, status: () => status };
		const entry: Entry = {
			handle,
			controller,
			mark: (next) => {
				status = next;
			},
			settled: false,
		};
		live.set(id, entry);
		// settle sets status and releases the gate slot but keeps the entry, so
		// a wait that arrives after settle still collects the result.
		const settle = () => {
			release();
			entry.settled = true;
		};
		result.then(
			(r) => {
				entry.mark(r.isError ? "failed" : "done");
				settle();
			},
			() => {
				entry.mark("aborted");
				settle();
			},
		);
		return handle;
	}

	const get = (id: string): ChildHandle | undefined => live.get(id)?.handle;
	const list = (): ChildHandle[] => [...live.values()].map((e) => e.handle);

	async function wait(
		id: string | undefined,
		signal?: AbortSignal,
	): Promise<AgentToolResult<SubagentDetails>> {
		let promise: Promise<AgentToolResult<SubagentDetails>>;
		// Runs once the wait delivers a result, collecting the entry so the same
		// result is never handed out twice.
		let collect: (() => void) | undefined;
		if (id !== undefined) {
			const entry = live.get(id);
			if (!entry) {
				const ids = list()
					.map((h) => h.id)
					.join(", ");
				return errorResult(`No subagent '${id}'. Live ids: ${ids || "(none)"}.`);
			}
			if (entry.settled) {
				live.delete(id);
				return entry.handle.result;
			}
			promise = entry.handle.result;
			collect = () => live.delete(id);
		} else {
			const entries = [...live.values()];
			// A child that settled before this wait arrived is collected first,
			// in launch order, so a finished child is never skipped.
			const done = entries.find((e) => e.settled);
			if (done) {
				live.delete(done.handle.id);
				return done.handle.result;
			}
			if (entries.length === 0) return errorResult("No subagents are running.");
			const race = Promise.race(
				entries.map((e) => e.handle.result.then((r) => ({ entry: e, result: r }))),
			);
			promise = race.then(({ entry, result }) => {
				collect = () => live.delete(entry.handle.id);
				return result;
			});
		}
		if (!signal) {
			const result = await promise;
			collect?.();
			return result;
		}
		if (signal.aborted) throw new Error("subagent_wait aborted");
		return new Promise((resolve, reject) => {
			const onAbort = () => reject(new Error("subagent_wait aborted"));
			signal.addEventListener("abort", onAbort, { once: true });
			promise.then(
				(r) => {
					signal.removeEventListener("abort", onAbort);
					collect?.();
					resolve(r);
				},
				(e) => {
					signal.removeEventListener("abort", onAbort);
					reject(e);
				},
			);
		});
	}

	function kill(id: string): boolean {
		const entry = live.get(id);
		if (!entry || entry.settled) return false;
		entry.mark("aborted");
		entry.controller.abort();
		return true;
	}

	function killAll(): void {
		for (const entry of live.values()) {
			if (entry.settled) continue;
			entry.mark("aborted");
			entry.controller.abort();
		}
	}

	return { launch, get, list, wait, kill, killAll };
}