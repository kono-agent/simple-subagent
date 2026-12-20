// simple-subagent: the session-scoped default dispatch mode.

/** A per-session in-memory dispatch-mode override. get() returns null when
 *  the session has not set one (foreground); set(null) clears it. No file I/O. */
export interface DispatchMode {
	get(): boolean | null;
	set(background: boolean | null): void;
}

/** A fresh in-memory DispatchMode, starting null (foreground). */
export function createDispatchMode(): DispatchMode {
	let value: boolean | null = null;
	return {
		get: () => value,
		set: (background) => {
			value = background;
		},
	};
}