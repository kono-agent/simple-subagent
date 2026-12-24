// simple-subagent — bash guardrail: nested pi runs must go through the
// subagent tool. It applies inside children too, since every pi process
// loads this extension.

import { isToolCallEventType, type ToolCallEvent, type ToolCallEventResult } from "@earendil-works/pi-coding-agent";

/**
 * True when any `&&`/`||`/`|`/`;` segment of the command starts a nested pi in
 * print mode, e.g. `pi -p "..."`, `timeout 3600 pi -p ...`, `nohup pi -p ... &`,
 * `FOO=1 pi --print ...`.
 */
function looksLikeNestedPiRun(command: string): boolean {
	for (const rawSegment of command.split(/&&|\|\||\||;/)) {
		let tokens = rawSegment.trim().split(/\s+/).filter(Boolean);
		while (tokens.length > 0) {
			const head = tokens[0];
			if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(head)) {
				tokens = tokens.slice(1);
				continue;
			}
			if (head === "nohup" || head === "exec" || head === "nice" || head === "ionice" || head === "time") {
				tokens = tokens.slice(1);
				continue;
			}
			if (head === "timeout") {
				tokens = tokens[1] && !tokens[1].startsWith("-") ? tokens.slice(2) : tokens.slice(1);
				continue;
			}
			break;
		}
		if (tokens[0] === "pi" && tokens.slice(1).some((a) => a === "-p" || a === "--print")) {
			return true;
		}
	}
	return false;
}

// The block reason names the tool only where the session actually has it:
// a child never receives the subagent tools (buildChildArgs excludes them),
// so pointing a child at the tool would send it looking for something that
// is not there. The probe answers "can this session dispatch right now?"
// against the live active set, which covers children and any session whose
// dispatch tools were excluded or toggled off.
export function nestedPiGuard(
	event: ToolCallEvent,
	isDispatchAvailable: () => boolean,
): ToolCallEventResult | undefined {
	if (!isToolCallEventType("bash", event)) return;
	if (!looksLikeNestedPiRun(event.input.command)) return;
	return {
		block: true,
		reason: isDispatchAvailable()
			? "Nested pi runs (`pi -p` / `pi --print`) must use the subagent tool, not bash. " +
				"It blocks until the subagent exits, never applies a timeout, and runs one subagent at a time. " +
				"Re-issue the task as a subagent tool call — no backgrounding, no timeout."
			: "Nested pi runs (`pi -p` / `pi --print`) are blocked: this session has no subagent tool, " +
				"so it cannot dispatch subagents. Do not work around it by shelling out to pi; " +
				"finish the task with this session's own tools.",
	};
}