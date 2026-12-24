// simple-subagent: the session-scoped dispatch-model pin.

/** A per-session in-memory dispatch-model pin. get() returns null when the
 *  session has not pinned one (the model selects per dispatch); set(null)
 *  clears it. No file I/O. */
export interface DispatchModel {
	get(): string | null;
	set(model: string | null): void;
}

/** A fresh in-memory DispatchModel, starting null (no pin). */
export function createDispatchModel(): DispatchModel {
	let value: string | null = null;
	return {
		get: () => value,
		set: (model) => {
			value = model;
		},
	};
}
