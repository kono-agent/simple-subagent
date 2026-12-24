// simple-subagent: the subagent parallelism cap and its gate.

import * as fs from "node:fs";
import * as path from "node:path";

import { agentDir } from "./agent-config.ts";

/** The cap when subagents.json is missing, unreadable, or invalid. */
export const DEFAULT_PARALLELISM = 1;

const PARALLELISM_FILE = "subagents.json";

/** An integer >= 1 from a number or numeric string; null otherwise. */
export function normalizeParallelism(raw: unknown): number | null {
	let value: number;
	if (typeof raw === "number") value = raw;
	else if (typeof raw === "string" && raw.trim() !== "") value = Number(raw);
	else return null;
	return Number.isInteger(value) && value >= 1 ? value : null;
}

/** The configured cap; DEFAULT_PARALLELISM on any read, parse, or validate failure. */
export function readParallelism(): number {
	try {
		const raw = fs.readFileSync(path.join(agentDir(), PARALLELISM_FILE), "utf8");
		const parsed: unknown = JSON.parse(raw);
		const value =
			typeof parsed === "object" && parsed !== null
				? normalizeParallelism((parsed as { parallelism?: unknown }).parallelism)
				: null;
		return value ?? DEFAULT_PARALLELISM;
	} catch {
		return DEFAULT_PARALLELISM;
	}
}

/** Persist the cap to <agentDir()>/subagents.json. */
export function writeParallelism(n: number): void {
	fs.writeFileSync(
		path.join(agentDir(), PARALLELISM_FILE),
		JSON.stringify({ parallelism: n }, null, 2),
	);
}

/** A per-session in-memory cap override. get() returns null when the session
 *  has not set one; set(null) clears it. No file I/O. */
export interface SessionCap {
	get(): number | null;
	set(n: number | null): void;
}

/** A fresh in-memory SessionCap, starting null. */
export function createSessionCap(): SessionCap {
	let value: number | null = null;
	return {
		get: () => value,
		set: (n) => {
			value = n;
		},
	};
}

/** The cap this instance runs at: the session override when set, else the
 *  persisted default. */
export function effectiveParallelism(sessionCap: SessionCap): number {
	return sessionCap.get() ?? readParallelism();
}

export interface GateAcquire {
	/** Idempotent release closure for the admitted child. */
	release: () => void;
	/** Resolves when the parent may act again: immediately for a normal
	 *  admission, when a child finishes for a yielding one, on admission for a
	 *  parked one. */
	resume: Promise<void>;
}

export interface ParallelismGate {
	acquire(): Promise<GateAcquire>;
	/** Wakes all parked acquires so a capacity increase can take effect. */
	wake(): void;
	/** Slots currently occupied: running children plus the parent while it
	 *  holds a slot (its turn active, un-yielded, and counting). */
	used(): number;
	/** The parent's turn is active. The parent holds a slot only while
	 *  active, un-yielded, and counting (the gate's parentCounts). */
	setParentActive(active: boolean): void;
}

/** Counting semaphore over capacity() with a yieldable parent. When
 *  parentCounts() holds, the parent occupies one slot while its turn is
 *  active, and a dispatch that arrives with the cap full makes the parent
 *  yield its slot so the child activates. A parent that does not count (a
 *  cloud parent) holds no slot and never yields: the cap limits children
 *  alone, and a dispatch that arrives with the cap full parks. A yielding
 *  dispatch keeps the parent paused (its `resume` pending) until a child
 *  finishes. A freed child slot goes to a parked dispatch first, else back
 *  to the parent. */
export function createParallelismGate(
	capacity: () => number,
	parentCounts: () => boolean = () => true,
): ParallelismGate {
	let active = 0;
	let parentActive = false;
	let parentYielded = false;
	const waiters: Array<() => void> = [];
	const resumers: Array<() => void> = [];

	// The parent holds a slot — and is the one a full cap can take from —
	// exactly while its turn is active, it has not yielded, and it counts.
	const parentHolds = (counts: boolean) => parentActive && !parentYielded && counts;
	// Slots occupied: active children plus the parent while it holds a slot.
	const occupiedBy = (counts: boolean) => active + (parentHolds(counts) ? 1 : 0);
	const used = () => occupiedBy(parentCounts());

	const drain = () => {
		const parked = waiters.splice(0, waiters.length);
		for (const recheck of parked) recheck();
	};

	const resumeParent = () => {
		parentYielded = false;
		const pending = resumers.splice(0, resumers.length);
		for (const resolve of pending) resolve();
	};

	function admit(): GateAcquire {
		active += 1;
		let released = false;
		return {
			release: () => {
				if (released) return;
				released = true;
				active -= 1;
				if (waiters.length) drain();
				else if (parentYielded) resumeParent();
			},
			resume: Promise.resolve(),
		};
	}

	function acquire(): Promise<GateAcquire> {
		return new Promise((resolve) => {
			const tryAcquire = () => {
				// One snapshot per attempt: whether the parent counts is a
				// single fact for this decision, so a settings flip between the
				// admit check and the yield check cannot make them disagree.
				const counts = parentCounts();
				if (occupiedBy(counts) < capacity()) {
					resolve(admit());
					return;
				}
				if (parentHolds(counts)) {
					parentYielded = true;
					active += 1;
					let released = false;
					resolve({
						release: () => {
							if (released) return;
							released = true;
							active -= 1;
							if (waiters.length) drain();
							else if (parentYielded) resumeParent();
						},
						resume: new Promise((r) => resumers.push(r)),
					});
					return;
				}
				waiters.push(tryAcquire);
			};
			tryAcquire();
		});
	}

	return {
		acquire,
		wake: drain,
		used,
		setParentActive(active: boolean) {
			parentActive = active;
			parentYielded = false;
		},
	};
}