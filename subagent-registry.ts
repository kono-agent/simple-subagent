// simple-subagent — the live child-run registry for background subagents.
//
// Owns the map of live child runs and nothing else. Collected entries stay
// (metadata only, result dropped) so a settled child can be resumed by id;
// rehydrated records from session custom entries cover post-restart resume.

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

/** A record persisted for post-restart resume (rehydrated from session
 *  custom entries by index.ts). */
export interface ResumeRecord {
	id: string;
	sessionId?: string;
	cwd: string;
	childArgs: string[];
	status: string;
	startedAt: number;
}

/** The persisted run record fired to onEntry at launch and at settle. */
export interface EntryRecord {
	id: string;
	sessionId?: string;
	cwd: string;
	childArgs: string[];
	status: string;
	startedAt: number;
}

export interface RegistryOpts {
	/** Fired at launch and at settle (and resume start) with the run record. */
	onEntry?: (record: EntryRecord) => void;
}

export interface LaunchOpts {
	/** Called once when the child's run reports its session id. */
	onSessionId?: (sessionId: string) => void;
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
		opts?: LaunchOpts,
	): ChildHandle;
	/** Re-arm a settled (or collected) entry under the same id with a
	 *  follow-up prompt, relaunching with --session prepended to the stored
	 *  childArgs. Falls back to rehydrated records. Throws for unknown,
	 *  still-running, or session-id-less ids. */
	resume(
		id: string,
		prompt: string,
		release: () => void,
		onUpdate: AgentToolUpdateCallback<SubagentDetails> | undefined,
		ctx: ExtensionToolContext | undefined,
	): ChildHandle;
	/** Set a live entry's session id (the onSessionId hook and tests use it). */
	setSessionId(id: string, sessionId: string): void;
	/** True when the id is live or rehydrated (resumable). */
	has(id: string): boolean;
	/** Live and rehydrated ids, for error hints. */
	resumableIds(): string[];
	/** Store rehydrated records for post-restart resume. */
	hydrate(records: ResumeRecord[]): void;
	get(id: string): ChildHandle | undefined;
	list(): ChildHandle[];
	/** undefined id collects the first settled child in launch order, else
	 *  waits for the first child to finish. The abort signal unblocks the wait
	 *  without killing the child. A collected entry is never handed out
	 *  twice. */
	wait(id: string | undefined, signal?: AbortSignal): Promise<AgentToolResult<SubagentDetails>>;
	/** Abort a running child by id; false when the id is unknown or settled. */
	kill(id: string): boolean;
	killAll(): void;
}

interface Entry {
	handle: ChildHandle;
	controller: AbortController;
	status: ChildStatus;
	/** The live run's result; dropped on collect. */
	result: Promise<AgentToolResult<SubagentDetails>> | undefined;
	/** True once the run promise settled; the entry stays until collected. */
	settled: boolean;
	/** True once a wait handed the result out. */
	collected: boolean;
	prompt: string;
	sessionId?: string;
	cwd: string;
	childArgs: string[];
	startedAt: number;
}

const errorResult = (text: string): AgentToolResult<SubagentDetails> => ({
	content: [{ type: "text", text }],
	details: notSpawnedDetails(""),
	isError: true,
});

export function createRegistry(
	run: typeof runSubagent = runSubagent,
	opts: RegistryOpts = {},
): SubagentRegistry {
	const live = new Map<string, Entry>();
	const persisted = new Map<string, ResumeRecord>();
	let counter = 0;

	function arm(
		id: string,
		prompt: string,
		cwd: string,
		childArgs: string[],
		sessionId: string | undefined,
		release: () => void,
		onUpdate: AgentToolUpdateCallback<SubagentDetails> | undefined,
		ctx: ExtensionToolContext | undefined,
		onSessionId?: (sessionId: string) => void,
	): { entry: Entry; handle: ChildHandle } {
		const entry: Entry = {
			handle: undefined as unknown as ChildHandle,
			controller: new AbortController(),
			status: "running",
			result: undefined,
			settled: false,
			collected: false,
			prompt,
			sessionId,
			cwd,
			childArgs,
			startedAt: Date.now(),
		};
		const handle: ChildHandle = {
			id,
			get prompt() {
				return entry.prompt;
			},
			startedAt: Date.now(),
			get result() {
				return entry.result as Promise<AgentToolResult<SubagentDetails>>;
			},
			status: () => entry.status,
		};
		entry.handle = handle;
		live.set(id, entry);
		const runArgs = sessionId ? ["--session", sessionId, ...childArgs] : childArgs;
		opts.onEntry?.({
			id,
			sessionId,
			cwd,
			childArgs,
			status: "running",
			startedAt: entry.startedAt,
		});
		// settle releases the gate slot and marks the run settled but keeps the
		// entry, so a wait that arrives after settle still collects the result
		// and a resume can re-arm it.
		const settle = () => {
			release();
			entry.settled = true;
			opts.onEntry?.({
				id,
				sessionId: entry.sessionId,
				cwd: entry.cwd,
				childArgs: entry.childArgs,
				status: entry.status,
				startedAt: entry.startedAt,
			});
		};
		entry.result = run(
			prompt,
			cwd,
			runArgs,
			entry.controller.signal,
			onUpdate,
			ctx,
			onSessionId
				? (sid) => {
						entry.sessionId = sid;
						onSessionId(sid);
					}
				: undefined,
		);
		entry.result.then(
			(r) => {
				entry.status = r.isError ? "failed" : "done";
				settle();
			},
			() => {
				entry.status = "aborted";
				settle();
			},
		);
		return { entry, handle };
	}

	function launch(
		prompt: string,
		cwd: string,
		childArgs: string[],
		release: () => void,
		onUpdate: AgentToolUpdateCallback<SubagentDetails> | undefined,
		ctx: ExtensionToolContext | undefined,
		opts?: LaunchOpts,
	): ChildHandle {
		return arm(
			`sub-${++counter}-${Date.now()}`,
			prompt,
			cwd,
			childArgs,
			undefined,
			release,
			onUpdate,
			ctx,
			opts?.onSessionId,
		).handle;
	}

	function resume(
		id: string,
		prompt: string,
		release: () => void,
		onUpdate: AgentToolUpdateCallback<SubagentDetails> | undefined,
		ctx: ExtensionToolContext | undefined,
	): ChildHandle {
		const entry = live.get(id);
		if (entry) {
			if (!entry.settled) {
				throw new Error(`Subagent '${id}' is still running; wait or kill it first.`);
			}
			if (!entry.sessionId) {
				throw new Error(`Subagent '${id}' has no session id; it cannot be resumed.`);
			}
			entry.prompt = prompt;
			entry.controller = new AbortController();
			entry.status = "running";
			entry.settled = false;
			entry.collected = false;
			opts.onEntry?.({
				id,
				sessionId: entry.sessionId,
				cwd: entry.cwd,
				childArgs: entry.childArgs,
				status: "running",
				startedAt: entry.startedAt,
			});
			const childArgs = ["--session", entry.sessionId, ...entry.childArgs];
			const settle = () => {
				release();
				entry.settled = true;
				opts.onEntry?.({
					id,
					sessionId: entry.sessionId,
					cwd: entry.cwd,
					childArgs: entry.childArgs,
					status: entry.status,
					startedAt: entry.startedAt,
				});
			};
			entry.result = run(prompt, entry.cwd, childArgs, entry.controller.signal, onUpdate, ctx);
			entry.result.then(
				(r) => {
					entry.status = r.isError ? "failed" : "done";
					settle();
				},
				() => {
					entry.status = "aborted";
					settle();
				},
			);
			return entry.handle;
		}
		const record = persisted.get(id);
		if (record) {
			if (!record.sessionId) {
				throw new Error(`Subagent '${id}' has no session id; it cannot be resumed.`);
			}
			return arm(
				id,
				prompt,
				record.cwd,
				record.childArgs,
				record.sessionId,
				release,
				onUpdate,
				ctx,
			).handle;
		}
		const ids = resumableIds().join(", ");
		throw new Error(`No subagent '${id}'. Live ids: ${ids || "(none)"}.`);
	}

	const has = (id: string): boolean => live.has(id) || persisted.has(id);

	const setSessionId = (id: string, sessionId: string): void => {
		const entry = live.get(id);
		if (entry) entry.sessionId = sessionId;
	};

	const hydrate = (records: ResumeRecord[]): void => {
		persisted.clear();
		for (const record of records) persisted.set(record.id, record);
	};

	const resumableIds = (): string[] => [...live.keys(), ...persisted.keys()];

	const get = (id: string): ChildHandle | undefined => live.get(id)?.handle;
	const list = (): ChildHandle[] => [...live.values()].map((e) => e.handle);

	async function wait(
		id: string | undefined,
		signal?: AbortSignal,
	): Promise<AgentToolResult<SubagentDetails>> {
		let promise: Promise<AgentToolResult<SubagentDetails>>;
		// Runs once the wait delivers a result, marking the entry collected and
		// dropping its result so the same result is never handed out twice.
		let collect: (() => void) | undefined;
		if (id !== undefined) {
			const entry = live.get(id);
			if (!entry) {
				const ids = list()
					.map((h) => h.id)
					.join(", ");
				return errorResult(`No subagent '${id}'. Live ids: ${ids || "(none)"}.`);
			}
			if (entry.collected) {
				return errorResult(`Subagent '${id}' is already collected; resume it instead.`);
			}
			if (entry.settled) {
				const result = entry.result as Promise<AgentToolResult<SubagentDetails>>;
				entry.collected = true;
				entry.result = undefined;
				return result;
			}
			promise = entry.result as Promise<AgentToolResult<SubagentDetails>>;
			collect = () => {
				entry.collected = true;
				entry.result = undefined;
			};
		} else {
			const entries = [...live.values()].filter((e) => !e.collected);
			// A child that settled before this wait arrived is collected first,
			// in launch order, so a finished child is never skipped.
			const done = entries.find((e) => e.settled);
			if (done) {
				const result = done.result as Promise<AgentToolResult<SubagentDetails>>;
				done.collected = true;
				done.result = undefined;
				return result;
			}
			if (entries.length === 0) return errorResult("No subagents are running.");
			const race = Promise.race(
				entries.map((e) => e.result!.then((r) => ({ entry: e, result: r }))),
			);
			promise = race.then(({ entry, result }) => {
				collect = () => {
					entry.collected = true;
					entry.result = undefined;
				};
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
		entry.status = "aborted";
		entry.controller.abort();
		return true;
	}

	function killAll(): void {
		for (const entry of live.values()) {
			if (entry.settled) continue;
			entry.status = "aborted";
			entry.controller.abort();
		}
	}

	return { launch, resume, setSessionId, hydrate, has, resumableIds, get, list, wait, kill, killAll };
}